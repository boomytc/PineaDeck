"""Pinea Deck 板端纯标准库遥测客户端与原子配置持久化。"""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass
import json
import math
import os
from pathlib import Path
import threading
import time
from typing import Any, Callable
from urllib.error import HTTPError, URLError
from urllib.parse import urlparse
from urllib.request import Request, urlopen

HISTORY_LEN = 30
REQUEST_TIMEOUT_S = 2.0
BACKOFF_STEPS_S: tuple[float, ...] = (1.0, 2.0, 4.0, 8.0)
VALID_VIEW_MODES: tuple[str, ...] = ("bento", "clock")
DEFAULT_CONFIG_REL = Path("data") / "config.json"


def sync_filesystem() -> None:
    """跨平台刷盘，防止板端掉电丢失配置文件。"""
    sync_fn = getattr(os, "sync", None)
    if callable(sync_fn):
        try:
            sync_fn()
        except OSError:
            pass


def is_valid_telemetry_url(url: str) -> bool:
    """校验扫码或配置的遥测地址是否为合法 HTTP(S) URL。"""
    cleaned = url.strip()
    if not cleaned:
        return False
    parsed = urlparse(cleaned)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        return False
    try:
        port = parsed.port
    except ValueError:
        return False
    if port is not None and not (1 <= port <= 65535):
        return False
    return True


def _safe_float(value: Any, default: float = 0.0) -> float:
    if value is None or isinstance(value, bool):
        return default
    try:
        num = float(value)
    except (TypeError, ValueError):
        return default
    if math.isnan(num) or math.isinf(num):
        return default
    return num


def _safe_int(value: Any, default: int = 0) -> int:
    return int(round(_safe_float(value, float(default))))


def _clamp_percent(value: float) -> float:
    return max(0.0, min(100.0, value))


def _calc_percent(used: float, total: float) -> float:
    if total <= 0:
        return 0.0
    return round(_clamp_percent(used / total * 100.0), 1)


def _extract_speed_pair(entry: dict[str, Any]) -> tuple[int, int]:
    rx = _safe_int(
        entry.get("speed_rx")
        if "speed_rx" in entry
        else entry.get("rx_speed")
        if "rx_speed" in entry
        else entry.get("recv_speed")
        if "recv_speed" in entry
        else entry.get("rx")
        if "rx" in entry
        else entry.get("download", 0),
        0,
    )
    tx = _safe_int(
        entry.get("speed_tx")
        if "speed_tx" in entry
        else entry.get("tx_speed")
        if "tx_speed" in entry
        else entry.get("sent_speed")
        if "sent_speed" in entry
        else entry.get("tx")
        if "tx" in entry
        else entry.get("upload", 0),
        0,
    )
    return max(0, rx), max(0, tx)


def _normalize_cpu(raw: dict[str, Any]) -> dict[str, Any]:
    cpu_raw = raw.get("cpu")
    if isinstance(cpu_raw, dict):
        cores_raw = cpu_raw.get("cores")
        if not isinstance(cores_raw, list):
            cores_raw = cpu_raw.get("per_cpu")
        cores = [_clamp_percent(_safe_float(c, 0.0)) for c in (cores_raw or [])]
        pct = _clamp_percent(
            _safe_float(
                cpu_raw.get("percent")
                if "percent" in cpu_raw
                else cpu_raw.get("total", cpu_raw.get("usage", 0.0)),
                0.0,
            )
        )
        if pct == 0.0 and cores and "percent" not in cpu_raw and "total" not in cpu_raw:
            pct = round(sum(cores) / len(cores), 1)
        core_count = _safe_int(cpu_raw.get("core_count", cpu_raw.get("count", len(cores))), len(cores))
        if core_count <= 0:
            core_count = len(cores)
        load_raw = cpu_raw.get("load")
        if not isinstance(load_raw, list):
            load_raw = cpu_raw.get("load_avg")
        load = [round(_safe_float(v, 0.0), 2) for v in (load_raw or [])[:3]]
    else:
        pct = _clamp_percent(
            _safe_float(
                cpu_raw
                if cpu_raw is not None
                else raw.get("cpu_percent", raw.get("cpu_usage", 0.0)),
                0.0,
            )
        )
        cores_raw = raw.get("cpu_cores") or raw.get("per_cpu") or []
        cores = [_clamp_percent(_safe_float(c, 0.0)) for c in cores_raw] if isinstance(cores_raw, list) else []
        core_count = _safe_int(raw.get("cpu_count", len(cores)), len(cores))
        load_raw = raw.get("load") or raw.get("load_avg") or []
        load = [round(_safe_float(v, 0.0), 2) for v in load_raw[:3]] if isinstance(load_raw, list) else []

    return {
        "percent": round(pct, 1),
        "cores": cores,
        "core_count": max(0, core_count),
        "load": load,
    }


def _normalize_mem(raw: dict[str, Any]) -> dict[str, Any]:
    mem_raw = raw.get("mem")
    if not isinstance(mem_raw, dict):
        mem_raw = raw.get("memory") if isinstance(raw.get("memory"), dict) else {}

    used = max(0, _safe_int(mem_raw.get("used", raw.get("mem_used", raw.get("memory_used", 0))), 0))
    total = max(0, _safe_int(mem_raw.get("total", raw.get("mem_total", raw.get("memory_total", 0))), 0))
    if "percent" in mem_raw or "mem_percent" in raw:
        percent = round(_clamp_percent(_safe_float(mem_raw.get("percent", raw.get("mem_percent", 0.0)), 0.0)), 1)
    else:
        percent = _calc_percent(used, total)

    swap_raw = raw.get("swap") if isinstance(raw.get("swap"), dict) else {}
    swap_used = max(
        0,
        _safe_int(mem_raw.get("swap_used", swap_raw.get("used", raw.get("swap_used", 0))), 0),
    )
    swap_total = max(
        0,
        _safe_int(mem_raw.get("swap_total", swap_raw.get("total", raw.get("swap_total", 0))), 0),
    )
    if "swap_percent" in mem_raw or "percent" in swap_raw:
        swap_percent = round(
            _clamp_percent(_safe_float(mem_raw.get("swap_percent", swap_raw.get("percent", 0.0)), 0.0)),
            1,
        )
    else:
        swap_percent = _calc_percent(swap_used, swap_total)

    return {
        "used": used,
        "total": total,
        "percent": percent,
        "swap_used": swap_used,
        "swap_total": swap_total,
        "swap_percent": swap_percent,
    }


def _normalize_net(raw: dict[str, Any]) -> dict[str, Any]:
    net_raw = raw.get("net")
    if not isinstance(net_raw, dict):
        net_raw = raw.get("network") if isinstance(raw.get("network"), dict) else {}

    interfaces: dict[str, dict[str, Any]] = {}
    primary = str(net_raw.get("primary") or net_raw.get("nic") or "").strip()

    raw_ifaces = net_raw.get("interfaces")
    if isinstance(raw_ifaces, dict):
        for nic_name, info in raw_ifaces.items():
            if not isinstance(info, dict):
                continue
            name = str(nic_name).strip()
            if not name:
                continue
            rx, tx = _extract_speed_pair(info)
            interfaces[name] = {
                "speed_rx": rx,
                "speed_tx": tx,
                "ip": str(info.get("ip") or ""),
            }
    else:
        # 兼容旧版 pc-monitor-server：net 可能直接为 {nic: {rx, tx}} 或扁平 {rx_speed, tx_speed}
        nested_nic_found = False
        for key, val in net_raw.items():
            if isinstance(val, dict):
                nested_nic_found = True
                name = str(key).strip()
                if not name:
                    continue
                rx, tx = _extract_speed_pair(val)
                interfaces[name] = {
                    "speed_rx": rx,
                    "speed_tx": tx,
                    "ip": str(val.get("ip") or ""),
                }
        if not nested_nic_found:
            flat_source = net_raw if net_raw else raw
            rx, tx = _extract_speed_pair(
                {
                    "speed_rx": flat_source.get("speed_rx", flat_source.get("rx_speed", flat_source.get("net_rx", flat_source.get("download", 0)))),
                    "speed_tx": flat_source.get("speed_tx", flat_source.get("tx_speed", flat_source.get("net_tx", flat_source.get("upload", 0)))),
                }
            )
            has_legacy_net = any(
                k in flat_source
                for k in ("speed_rx", "speed_tx", "rx_speed", "tx_speed", "net_rx", "net_tx", "upload", "download")
            )
            if has_legacy_net or primary:
                nic_name = primary or "net0"
                interfaces[nic_name] = {
                    "speed_rx": rx,
                    "speed_tx": tx,
                    "ip": str(net_raw.get("ip") or ""),
                }

    if not primary or primary not in interfaces:
        primary = next(iter(interfaces.keys()), "")

    return {
        "primary": primary,
        "interfaces": interfaces,
    }


def _normalize_disk(raw: dict[str, Any]) -> dict[str, Any]:
    disk_raw = raw.get("disk")
    if isinstance(disk_raw, list) and disk_raw:
        selected = next((d for d in disk_raw if isinstance(d, dict) and d.get("mount") == "/"), disk_raw[0])
        disk_raw = selected if isinstance(selected, dict) else {}
    elif not isinstance(disk_raw, dict):
        disks = raw.get("disks")
        if isinstance(disks, list) and disks and isinstance(disks[0], dict):
            disk_raw = next((d for d in disks if isinstance(d, dict) and d.get("mount") == "/"), disks[0])
        else:
            disk_raw = {}

    mount = str(disk_raw.get("mount") or "/")
    total = max(0, _safe_int(disk_raw.get("total", raw.get("disk_total", 0)), 0))
    free = max(0, _safe_int(disk_raw.get("free", raw.get("disk_free", 0)), 0))
    used = max(0, _safe_int(disk_raw.get("used", raw.get("disk_used", max(0, total - free))), 0))
    if free == 0 and total > 0 and used <= total and "free" not in disk_raw and "disk_free" not in raw:
        free = max(0, total - used)
    if "percent" in disk_raw or "disk_percent" in raw:
        percent = round(_clamp_percent(_safe_float(disk_raw.get("percent", raw.get("disk_percent", 0.0)), 0.0)), 1)
    else:
        percent = _calc_percent(used, total)

    return {
        "mount": mount,
        "used": used,
        "free": free,
        "total": total,
        "percent": percent,
    }


def _normalize_battery(raw: dict[str, Any]) -> dict[str, Any]:
    bat_raw = raw.get("battery")
    if isinstance(bat_raw, dict):
        raw_pct = bat_raw.get("percent")
        pct = max(0, min(100, _safe_int(raw_pct, 0))) if raw_pct is not None else None
        present = bool(bat_raw.get("present", pct is not None))
        plugged_raw = bat_raw.get("plugged", bat_raw.get("power_plugged"))
        plugged = bool(plugged_raw) if plugged_raw is not None else None
        return {
            "present": present,
            "percent": pct if present else None,
            "plugged": plugged if present else None,
        }
    if isinstance(bat_raw, (int, float)) and not isinstance(bat_raw, bool):
        return {
            "present": True,
            "percent": max(0, min(100, int(round(float(bat_raw))))),
            "plugged": None,
        }
    return {"present": False, "percent": None, "plugged": None}


def _normalize_temp(raw: dict[str, Any]) -> dict[str, Any]:
    temp_raw = raw.get("temp")
    if temp_raw is None:
        temp_raw = raw.get("temperature", raw.get("temperatures"))

    cpu_temps: list[float] = []
    if isinstance(temp_raw, dict):
        val = temp_raw.get("cpu")
        if isinstance(val, list):
            cpu_temps = [round(_safe_float(v), 1) for v in val if v is not None and _safe_float(v, -999.0) > -200.0]
        elif isinstance(val, (int, float)) and not isinstance(val, bool):
            cpu_temps = [round(float(val), 1)]
    elif isinstance(temp_raw, list):
        cpu_temps = [round(_safe_float(v), 1) for v in temp_raw if v is not None]
    elif isinstance(raw.get("cpu_temp"), (int, float)) and not isinstance(raw.get("cpu_temp"), bool):
        cpu_temps = [round(float(raw["cpu_temp"]), 1)]

    return {"cpu": cpu_temps}


def _first_non_none(mapping: dict[str, Any], *keys: str) -> Any:
    for key in keys:
        if key in mapping and mapping[key] is not None:
            return mapping[key]
    return None


def _normalize_gpu(raw: dict[str, Any]) -> list[dict[str, Any]]:
    gpu_raw = raw.get("gpu")
    if gpu_raw is None:
        gpu_raw = raw.get("gpus")
    if isinstance(gpu_raw, dict):
        items = [gpu_raw]
    elif isinstance(gpu_raw, list):
        items = [item for item in gpu_raw if isinstance(item, dict)]
    else:
        items = []

    result: list[dict[str, Any]] = []
    for item in items:
        load_val = _first_non_none(item, "util_percent", "load", "percent", "util", "utilization")
        load = _clamp_percent(_safe_float(load_val, 0.0))
        mem_used_val = _first_non_none(item, "mem_used_mb", "mem_used", "memory_used")
        mem_total_val = _first_non_none(item, "mem_total_mb", "mem_total", "memory_total")
        mem_used = max(0.0, _safe_float(mem_used_val, 0.0))
        mem_total = max(0.0, _safe_float(mem_total_val, 0.0))
        mem_pct_val = _first_non_none(item, "mem_percent")
        mem_pct = (
            _clamp_percent(_safe_float(mem_pct_val, 0.0))
            if mem_pct_val is not None
            else _calc_percent(mem_used, mem_total)
        )
        temp_val = _first_non_none(item, "temp_c", "temp", "temperature")
        temp_num = _safe_float(temp_val, math.nan) if temp_val is not None else math.nan
        temp = round(temp_num, 1) if not math.isnan(temp_num) else None
        result.append(
            {
                "name": str(item.get("name") or "GPU"),
                "load": round(load, 1),
                "mem_used": mem_used,
                "mem_total": mem_total,
                "mem_percent": round(mem_pct, 1),
                "temp": temp,
            }
        )
    return result


def normalize_telemetry(raw: dict[str, Any]) -> dict[str, Any]:
    """将新版 /api/telemetry 与旧版 pc-monitor-server 报文统一归一化。"""
    if not isinstance(raw, dict):
        raise ValueError("遥测响应必须为 JSON 对象")

    host = str(raw.get("host") or raw.get("hostname") or "Host").strip() or "Host"
    platform_name = str(raw.get("platform") or raw.get("os") or "").strip()
    timestamp = _safe_float(raw.get("timestamp"), time.time())

    return {
        "host": host,
        "platform": platform_name,
        "timestamp": timestamp,
        "cpu": _normalize_cpu(raw),
        "mem": _normalize_mem(raw),
        "net": _normalize_net(raw),
        "disk": _normalize_disk(raw),
        "battery": _normalize_battery(raw),
        "temp": _normalize_temp(raw),
        "gpu": _normalize_gpu(raw),
    }


@dataclass(frozen=True)
class DeckConfig:
    telemetry_url: str = ""
    fallback_urls: tuple[str, ...] = ()
    view_mode: str = "bento"
    pinned_nic: str = ""

    def candidate_urls(self) -> tuple[str, ...]:
        """返回去重保序的候选采集地址列表（主地址优先，其后为备用地址）。"""
        seen: set[str] = set()
        result: list[str] = []
        for raw in (self.telemetry_url, *self.fallback_urls):
            cleaned = str(raw or "").strip()
            if cleaned and cleaned not in seen:
                seen.add(cleaned)
                result.append(cleaned)
        return tuple(result)

    def to_dict(self) -> dict[str, Any]:
        mode = self.view_mode if self.view_mode in VALID_VIEW_MODES else "bento"
        primary = self.telemetry_url.strip()
        fallbacks = [u for u in self.candidate_urls() if u != primary]
        payload: dict[str, Any] = {
            "telemetry_url": primary,
            "view_mode": mode,
            "pinned_nic": self.pinned_nic.strip(),
        }
        if fallbacks:
            payload["fallback_urls"] = fallbacks
        return payload


@dataclass(frozen=True)
class DeckSnapshot:
    telemetry_url: str
    view_mode: str
    pinned_nic: str
    status: str  # "online" | "offline" | "unconfigured" | "connecting"
    connected: bool
    last_error: str
    last_ok_ts: float
    retry_in_s: float
    version: int
    data: dict[str, Any] | None
    active_nic: str
    available_nics: tuple[str, ...]
    cpu_history: tuple[float, ...]
    net_rx_history: tuple[int, ...]
    net_tx_history: tuple[int, ...]


def load_config(config_path: Path) -> DeckConfig:
    """读取板端持久化配置，文件缺失或损坏时安全回退默认值。"""
    telemetry_url = ""
    fallback_urls: list[str] = []
    view_mode = "bento"
    pinned_nic = ""

    if config_path.is_file():
        try:
            payload = json.loads(config_path.read_text(encoding="utf-8"))
            if isinstance(payload, dict):
                telemetry_url = str(payload.get("telemetry_url") or "").strip()
                raw_fallbacks = payload.get("fallback_urls")
                if isinstance(raw_fallbacks, list):
                    for item in raw_fallbacks:
                        u = str(item or "").strip()
                        if u and u != telemetry_url and u not in fallback_urls:
                            fallback_urls.append(u)
                raw_mode = str(payload.get("view_mode") or "bento").strip().lower()
                view_mode = raw_mode if raw_mode in VALID_VIEW_MODES else "bento"
                pinned_nic = str(payload.get("pinned_nic") or "").strip()
        except (OSError, ValueError, TypeError):
            pass

    if not telemetry_url:
        env_url = os.environ.get("PINEA_DECK_TELEMETRY_URL", "").strip()
        if env_url:
            telemetry_url = env_url

    return DeckConfig(
        telemetry_url=telemetry_url,
        fallback_urls=tuple(fallback_urls),
        view_mode=view_mode,
        pinned_nic=pinned_nic,
    )


def save_config(config_path: Path, config: DeckConfig) -> None:
    """原子落盘配置：写 .tmp -> flush + fsync -> os.replace -> os.sync()。"""
    config_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = config_path.with_name(f"{config_path.name}.tmp")
    serialized = json.dumps(config.to_dict(), ensure_ascii=False, indent=2) + "\n"
    try:
        with open(tmp_path, "w", encoding="utf-8") as handle:
            handle.write(serialized)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, config_path)
    finally:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass
    sync_filesystem()


def _fetch_json_urllib(url: str, timeout_s: float) -> dict[str, Any]:
    req = Request(
        url,
        headers={
            "Accept": "application/json",
            "User-Agent": "PineaDeck-Board/0.1",
        },
        method="GET",
    )
    with urlopen(req, timeout=timeout_s) as resp:
        raw_bytes = resp.read()
    payload = json.loads(raw_bytes.decode("utf-8"))
    if not isinstance(payload, dict):
        raise ValueError("响应根类型不是 JSON 对象")
    return payload


def _format_fetch_error(exc: Exception) -> str:
    if isinstance(exc, HTTPError):
        return f"HTTP {exc.code}"
    if isinstance(exc, URLError):
        reason = exc.reason
        if isinstance(reason, TimeoutError):
            return "连接超时"
        return f"网络不可达: {reason}"
    if isinstance(exc, TimeoutError):
        return "请求超时"
    return str(exc) or exc.__class__.__name__


class DeckClient:
    """后台守护线程遥测客户端，负责短超时轮询、指数退避与 30 样本滑动历史。"""

    def __init__(
        self,
        config_path: Path | None = None,
        *,
        fetcher: Callable[[str, float], dict[str, Any]] | None = None,
        timeout_s: float = REQUEST_TIMEOUT_S,
        history_len: int = HISTORY_LEN,
    ) -> None:
        self._config_path = config_path or (Path(__file__).resolve().parent / DEFAULT_CONFIG_REL)
        self._fetcher = fetcher or _fetch_json_urllib
        self._timeout_s = max(0.2, float(timeout_s))
        self._history_len = max(2, int(history_len))

        self._lock = threading.RLock()
        self._stop_event = threading.Event()
        self._wake_event = threading.Event()
        self._thread: threading.Thread | None = None

        self._config = load_config(self._config_path)
        self._config_sig = self._stat_config_sig()
        self._active_url = self._config.telemetry_url
        self._status = "connecting" if self._config.candidate_urls() else "unconfigured"
        self._connected = False
        self._last_error = ""
        self._last_ok_ts = 0.0
        self._backoff_index = 0
        self._retry_in_s = BACKOFF_STEPS_S[0]
        self._version = 0
        self._url_generation = 0

        self._latest_data: dict[str, Any] | None = None
        self._cpu_history: deque[float] = deque(maxlen=self._history_len)
        self._nic_rx_history: dict[str, deque[int]] = {}
        self._nic_tx_history: dict[str, deque[int]] = {}

    @property
    def config_path(self) -> Path:
        return self._config_path

    def start(self) -> None:
        """启动后台守护轮询线程。"""
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                return
            self._stop_event.clear()
            self._wake_event.clear()
            thread = threading.Thread(target=self._run_loop, name="pinea-deck-poller", daemon=True)
            thread.start()
            self._thread = thread

    def stop(self, timeout_s: float = 2.0) -> None:
        """停止后台轮询线程。"""
        self._stop_event.set()
        self._wake_event.set()
        with self._lock:
            thread = self._thread
            self._thread = None
        if thread is not None and thread.is_alive():
            thread.join(timeout=timeout_s)

    def _run_loop(self) -> None:
        while not self._stop_event.is_set():
            self._wake_event.clear()
            _ok, wait_s = self.poll_once()
            if self._stop_event.is_set():
                break
            self._wake_event.wait(timeout=wait_s)

    def _resolve_active_nic_locked(self) -> tuple[str, tuple[str, ...]]:
        if not self._latest_data:
            return self._config.pinned_nic, ()
        net = self._latest_data.get("net") or {}
        ifaces = net.get("interfaces") or {}
        available = tuple(ifaces.keys())
        pinned = self._config.pinned_nic
        if pinned and pinned in ifaces:
            return pinned, available
        primary = str(net.get("primary") or "")
        if primary and primary in ifaces:
            return primary, available
        return (available[0] if available else ""), available

    def _stat_config_sig(self) -> tuple[int, int] | None:
        try:
            st = self._config_path.stat()
            return (st.st_mtime_ns, st.st_size)
        except OSError:
            return None

    def _reload_config_if_changed_locked(self) -> None:
        """若外部（如桌面端 SSH）更新了 `data/config.json`，无感热加载最新采集地址。"""
        sig = self._stat_config_sig()
        if sig is None or sig == self._config_sig:
            return
        self._config_sig = sig
        reloaded = load_config(self._config_path)
        if reloaded == self._config:
            return
        old_urls = self._config.candidate_urls()
        new_urls = reloaded.candidate_urls()
        self._config = reloaded
        if new_urls != old_urls:
            self._url_generation += 1
            self._active_url = reloaded.telemetry_url
            self._backoff_index = 0
            self._retry_in_s = BACKOFF_STEPS_S[0]
            self._last_error = ""
            if not new_urls:
                self._connected = False
                self._status = "unconfigured"
                self._latest_data = None
            else:
                self._status = "connecting"
        self._version += 1

    def poll_once(self) -> tuple[bool, float]:
        """执行单次拉取（支持主/备双地址自动回退与配置热重载）并返回 (是否成功, 下次等待秒数)。"""
        with self._lock:
            self._reload_config_if_changed_locked()
            candidates = self._config.candidate_urls()
            if self._active_url and self._active_url in candidates:
                ordered_urls = (self._active_url, *[u for u in candidates if u != self._active_url])
            else:
                ordered_urls = candidates
            generation = self._url_generation

        if not ordered_urls:
            with self._lock:
                if self._url_generation != generation:
                    return False, 0.0
                self._status = "unconfigured"
                self._connected = False
                self._last_error = ""
                self._backoff_index = 0
                self._retry_in_s = BACKOFF_STEPS_S[0]
            return False, BACKOFF_STEPS_S[0]

        normalized: dict[str, Any] | None = None
        matched_url = ""
        last_exc: Exception | None = None
        for candidate_url in ordered_urls:
            try:
                raw = self._fetcher(candidate_url, self._timeout_s)
                normalized = normalize_telemetry(raw)
                matched_url = candidate_url
                break
            except Exception as exc:
                last_exc = exc

        if normalized is None:
            with self._lock:
                if self._url_generation != generation:
                    return False, 0.0
                wait_s = BACKOFF_STEPS_S[min(self._backoff_index, len(BACKOFF_STEPS_S) - 1)]
                self._backoff_index = min(self._backoff_index + 1, len(BACKOFF_STEPS_S) - 1)
                self._connected = False
                self._status = "offline"
                self._last_error = _format_fetch_error(last_exc) if last_exc is not None else "连接失败"
                self._retry_in_s = wait_s
                self._version += 1
            return False, wait_s

        now = time.monotonic()
        with self._lock:
            if self._url_generation != generation:
                return False, 0.0
            self._active_url = matched_url
            self._latest_data = normalized
            self._connected = True
            self._status = "online"
            self._last_error = ""
            self._last_ok_ts = now
            self._backoff_index = 0
            self._retry_in_s = BACKOFF_STEPS_S[0]
            self._cpu_history.append(float(normalized["cpu"]["percent"]))

            interfaces: dict[str, dict[str, Any]] = normalized["net"]["interfaces"]
            active_set = set(interfaces.keys())
            for nic, info in interfaces.items():
                rx_dq = self._nic_rx_history.get(nic)
                if rx_dq is None:
                    rx_dq = deque(maxlen=self._history_len)
                    self._nic_rx_history[nic] = rx_dq
                tx_dq = self._nic_tx_history.get(nic)
                if tx_dq is None:
                    tx_dq = deque(maxlen=self._history_len)
                    self._nic_tx_history[nic] = tx_dq
                rx_dq.append(int(info.get("speed_rx", 0)))
                tx_dq.append(int(info.get("speed_tx", 0)))

            # 清理已消失且非固定的旧网卡历史，避免长期运行内存增长
            for stale_nic in list(self._nic_rx_history.keys()):
                if stale_nic not in active_set and stale_nic != self._config.pinned_nic:
                    self._nic_rx_history.pop(stale_nic, None)
                    self._nic_tx_history.pop(stale_nic, None)

            self._version += 1
        return True, BACKOFF_STEPS_S[0]

    def set_telemetry_url(self, url: str) -> str:
        """更新遥测地址并原子持久化，立刻重置退避并唤醒轮询。"""
        cleaned = url.strip()
        if cleaned and not is_valid_telemetry_url(cleaned):
            raise ValueError(f"无效的遥测地址: {url!r}")

        with self._lock:
            changed = cleaned != self._config.telemetry_url
            # 扫码改地址时将旧地址留作备用，避免 USB/Wi-Fi 切回时丢失
            prev_urls = [u for u in self._config.candidate_urls() if u and u != cleaned][:2] if cleaned else []
            new_config = DeckConfig(
                telemetry_url=cleaned,
                fallback_urls=tuple(prev_urls),
                view_mode=self._config.view_mode,
                pinned_nic=self._config.pinned_nic,
            )
            save_config(self._config_path, new_config)
            self._config_sig = self._stat_config_sig()
            self._config = new_config
            self._active_url = cleaned
            self._backoff_index = 0
            self._retry_in_s = BACKOFF_STEPS_S[0]
            self._last_error = ""
            if changed:
                self._url_generation += 1
                self._connected = False
                self._status = "connecting" if cleaned else "unconfigured"
                self._latest_data = None
                self._cpu_history.clear()
                self._nic_rx_history.clear()
                self._nic_tx_history.clear()
            self._version += 1
        self._wake_event.set()
        return cleaned

    def set_view_mode(self, view_mode: str) -> str:
        """切换视图模式（bento / clock）并原子持久化。"""
        mode = view_mode.strip().lower()
        if mode not in VALID_VIEW_MODES:
            raise ValueError(f"不支持的视图模式: {view_mode!r}")
        with self._lock:
            if self._config.view_mode != mode:
                new_config = DeckConfig(
                    telemetry_url=self._config.telemetry_url,
                    fallback_urls=self._config.fallback_urls,
                    view_mode=mode,
                    pinned_nic=self._config.pinned_nic,
                )
                save_config(self._config_path, new_config)
                self._config_sig = self._stat_config_sig()
                self._config = new_config
                self._version += 1
        return mode

    def toggle_view_mode(self) -> str:
        """在 Bento 2x2 与极简大时钟间一键切换并落盘。"""
        with self._lock:
            next_mode = "clock" if self._config.view_mode == "bento" else "bento"
        return self.set_view_mode(next_mode)

    def set_pinned_nic(self, nic: str) -> str:
        """设置固定网卡（空字符串表示自动主网卡）并原子持久化。"""
        cleaned = nic.strip()
        with self._lock:
            if self._config.pinned_nic != cleaned:
                new_config = DeckConfig(
                    telemetry_url=self._config.telemetry_url,
                    fallback_urls=self._config.fallback_urls,
                    view_mode=self._config.view_mode,
                    pinned_nic=cleaned,
                )
                save_config(self._config_path, new_config)
                self._config_sig = self._stat_config_sig()
                self._config = new_config
                self._version += 1
        return cleaned

    def cycle_nic(self) -> str:
        """循环切换可用物理网卡，并持久化 pinned_nic。"""
        with self._lock:
            active_nic, available = self._resolve_active_nic_locked()
            if len(available) <= 1:
                return active_nic
            try:
                idx = available.index(active_nic)
                next_nic = available[(idx + 1) % len(available)]
            except ValueError:
                next_nic = available[0]
            new_config = DeckConfig(
                telemetry_url=self._config.telemetry_url,
                fallback_urls=self._config.fallback_urls,
                view_mode=self._config.view_mode,
                pinned_nic=next_nic,
            )
            save_config(self._config_path, new_config)
            self._config_sig = self._stat_config_sig()
            self._config = new_config
            self._version += 1
            return next_nic

    def get_snapshot(self) -> DeckSnapshot:
        """返回线程安全的当前状态与滑动历史快照。"""
        with self._lock:
            active_nic, available = self._resolve_active_nic_locked()
            rx_hist = tuple(self._nic_rx_history.get(active_nic, ())) if active_nic else ()
            tx_hist = tuple(self._nic_tx_history.get(active_nic, ())) if active_nic else ()
            return DeckSnapshot(
                telemetry_url=self._active_url or self._config.telemetry_url,
                view_mode=self._config.view_mode,
                pinned_nic=self._config.pinned_nic,
                status=self._status,
                connected=self._connected,
                last_error=self._last_error,
                last_ok_ts=self._last_ok_ts,
                retry_in_s=self._retry_in_s,
                version=self._version,
                data=self._latest_data,
                active_nic=active_nic,
                available_nics=available,
                cpu_history=tuple(self._cpu_history),
                net_rx_history=rx_hist,
                net_tx_history=tx_hist,
            )
