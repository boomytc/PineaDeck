"""跨平台主机遥测后台采集模块（macOS / Linux / Windows）。"""

from __future__ import annotations

import copy
from dataclasses import dataclass, field
import math
import os
import platform
import shutil
import socket
import subprocess
import sys
import threading
import time
from typing import Any

import psutil

CPU_TEMP_SENSOR_KEYS = ("coretemp", "k10temp", "cpu_thermal", "zenpower", "acpitz", "soc_thermal")
DEFAULT_IGNORED_NIC_PREFIXES = (
    "lo",
    "utun",
    "awdl",
    "llw",
    "bridge",
    "anpi",
    "gif",
    "stf",
    "ap",
    "nan",
    "veth",
    "docker",
    "br-",
    "vmnet",
    "vmware",
)
DEFAULT_IGNORED_IP_PREFIXES = ("127.", "169.254.", "10.79.64.", "10.79.63.")
DEFAULT_PREFERRED_NIC_PREFIXES = ("en", "eth", "wlan", "wl")


@dataclass
class CollectorSettings:
    interval_s: float = 1.0
    host_label: str = ""
    ignored_nic_prefixes: tuple[str, ...] = field(default_factory=lambda: DEFAULT_IGNORED_NIC_PREFIXES)
    ignored_ip_prefixes: tuple[str, ...] = field(default_factory=lambda: DEFAULT_IGNORED_IP_PREFIXES)
    preferred_nic_prefixes: tuple[str, ...] = field(default_factory=lambda: DEFAULT_PREFERRED_NIC_PREFIXES)

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> CollectorSettings:
        interval = max(0.5, min(10.0, float(data.get("interval_s", 1.0))))
        host_label = str(data.get("host_label", "")).strip()
        pref_raw = data.get("preferred_nic_prefixes")
        preferred = tuple(str(x).strip() for x in pref_raw if str(x).strip()) if isinstance(pref_raw, list) else DEFAULT_PREFERRED_NIC_PREFIXES
        ign_raw = data.get("ignored_nic_prefixes")
        ignored = tuple(str(x).strip() for x in ign_raw if str(x).strip()) if isinstance(ign_raw, list) else DEFAULT_IGNORED_NIC_PREFIXES
        return cls(
            interval_s=interval,
            host_label=host_label,
            ignored_nic_prefixes=ignored,
            preferred_nic_prefixes=preferred,
        )


def default_disk_mount(platform_name: str | None = None) -> str:
    target = (platform_name or sys.platform).lower()
    if target.startswith("win"):
        return os.path.abspath(os.sep)
    return "/"


def compute_disk_metrics(
    total: int,
    free: int,
    used: int,
    *,
    platform_name: str | None = None,
    mount: str = "/",
) -> dict[str, Any]:
    """计算跨平台磁盘指标，针对 macOS APFS 使用 total - free 还原真实占用。"""
    target = (platform_name or sys.platform).lower()
    total_int = max(0, int(total))
    free_int = max(0, int(free))
    actual_used = max(0, total_int - free_int) if target == "darwin" else max(0, int(used))
    percent = round((actual_used / total_int) * 100.0, 1) if total_int > 0 else 0.0
    return {
        "mount": mount,
        "used": actual_used,
        "free": free_int,
        "total": total_int,
        "percent": percent,
    }


def compute_memory_metrics(
    mem_total: int,
    mem_available: int,
    mem_used: int,
    mem_percent: float | None,
    swap_used: int,
    swap_total: int,
) -> dict[str, Any]:
    total_int = max(0, int(mem_total))
    avail_int = max(0, int(mem_available))
    used_int = max(0, total_int - avail_int) if total_int > 0 and avail_int <= total_int else max(0, int(mem_used))
    pct = round(float(mem_percent), 1) if mem_percent is not None else (round((used_int / total_int) * 100.0, 1) if total_int > 0 else 0.0)
    swap_used_int = max(0, int(swap_used))
    swap_total_int = max(0, int(swap_total))
    swap_pct = round((swap_used_int / swap_total_int) * 100.0, 1) if swap_total_int > 0 else 0.0
    return {
        "used": used_int,
        "total": total_int,
        "percent": pct,
        "swap_used": swap_used_int,
        "swap_total": swap_total_int,
        "swap_percent": swap_pct,
    }


def is_ignored_interface(
    nic_name: str,
    ipv4: str,
    ignored_nic_prefixes: tuple[str, ...] | list[str],
    ignored_ip_prefixes: tuple[str, ...] | list[str],
) -> bool:
    lower_name = nic_name.lower()
    for prefix in ignored_nic_prefixes:
        if prefix and lower_name.startswith(prefix.lower()):
            return True
    if not ipv4:
        return True
    for ip_prefix in ignored_ip_prefixes:
        if ip_prefix and ipv4.startswith(ip_prefix):
            return True
    return False


def _nic_priority_key(nic_name: str, preferred_prefixes: tuple[str, ...] | list[str]) -> tuple[int, str]:
    lower_name = nic_name.lower()
    for idx, prefix in enumerate(preferred_prefixes):
        if prefix and lower_name.startswith(prefix.lower()):
            return (idx, lower_name)
    return (len(preferred_prefixes), lower_name)


def select_primary_nic(
    interfaces: dict[str, dict[str, Any]],
    preferred_nic_prefixes: tuple[str, ...] | list[str],
) -> str:
    if not interfaces:
        return ""
    ranked = sorted(
        interfaces.items(),
        key=lambda item: (
            -(int(item[1].get("speed_rx", 0)) + int(item[1].get("speed_tx", 0))),
            _nic_priority_key(item[0], preferred_nic_prefixes),
        ),
    )
    return ranked[0][0]


def _extract_ipv4_map() -> dict[str, str]:
    result: dict[str, str] = {}
    try:
        addrs = psutil.net_if_addrs()
    except OSError:
        return result
    for nic, addr_list in addrs.items():
        for addr in addr_list:
            if addr.family == socket.AF_INET and addr.address:
                result[nic] = addr.address
                break
    return result


def _collect_load_average() -> list[float]:
    try:
        return [round(float(v), 2) for v in psutil.getloadavg()]
    except (AttributeError, OSError):
        return [0.0, 0.0, 0.0]


def _collect_battery() -> dict[str, Any]:
    try:
        batt = psutil.sensors_battery()
    except Exception:
        batt = None
    if batt is None:
        return {"present": False, "percent": None, "plugged": None}
    percent = int(round(float(batt.percent))) if batt.percent is not None else None
    plugged = bool(batt.power_plugged) if batt.power_plugged is not None else None
    return {"present": True, "percent": percent, "plugged": plugged}


def _collect_cpu_temps() -> list[float]:
    if not hasattr(psutil, "sensors_temperatures"):
        return []
    try:
        sensors = psutil.sensors_temperatures() or {}
    except Exception:
        return []
    temps: list[float] = []
    for key in CPU_TEMP_SENSOR_KEYS:
        entries = sensors.get(key)
        if entries:
            for item in entries:
                if item.current is not None and item.current > 0:
                    temps.append(round(float(item.current), 1))
            if temps:
                return temps
    for entries in sensors.values():
        for item in entries:
            if item.current is not None and item.current > 0:
                temps.append(round(float(item.current), 1))
        if temps:
            break
    return temps


def _parse_optional_float(raw: str) -> float | None:
    try:
        val = float(raw)
    except ValueError:
        return None
    return val if math.isfinite(val) else None


def _parse_optional_int(raw: str) -> int | None:
    val = _parse_optional_float(raw)
    return int(round(val)) if val is not None else None


def _probe_nvidia_gpu(nvidia_smi_path: str | None) -> list[dict[str, Any]]:
    if not nvidia_smi_path:
        return []
    try:
        proc = subprocess.run(
            [
                nvidia_smi_path,
                "--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu",
                "--format=csv,noheader,nounits",
            ],
            capture_output=True,
            text=True,
            timeout=1.5,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return []
    if proc.returncode != 0 or not proc.stdout.strip():
        return []
    gpus: list[dict[str, Any]] = []
    for line in proc.stdout.strip().splitlines():
        parts = [part.strip() for part in line.rsplit(",", 4)]
        if len(parts) < 5 or not parts[0]:
            continue
        used_mb = _parse_optional_int(parts[2]) or 0
        total_mb = _parse_optional_int(parts[3]) or 0
        mem_pct = round((used_mb / total_mb) * 100.0, 1) if total_mb > 0 else 0.0
        gpus.append(
            {
                "name": parts[0],
                "load": _parse_optional_float(parts[1]) or 0.0,
                "mem_used_mb": used_mb,
                "mem_total_mb": total_mb,
                "mem_percent": mem_pct,
                "temp_c": _parse_optional_float(parts[4]),
            }
        )
    return gpus


class TelemetryCollector:
    """后台线程周期采集主机性能指标，支持运行期热更新采样配置。"""

    def __init__(self, settings: CollectorSettings | None = None) -> None:
        self._settings = settings or CollectorSettings()
        self._lock = threading.Lock()
        self._collect_lock = threading.Lock()
        self._stop_event = threading.Event()
        self._thread: threading.Thread | None = None
        self._latest: dict[str, Any] | None = None
        self._prev_net_counters: dict[str, tuple[int, int]] = {}
        self._prev_net_ts: float | None = None
        self._nvidia_smi_path = shutil.which("nvidia-smi")

    def update_settings(self, settings: CollectorSettings) -> None:
        with self._lock:
            self._settings = settings
            self._latest = None

    def _current_settings(self) -> CollectorSettings:
        with self._lock:
            return self._settings

    def _host_display_name(self, cfg: CollectorSettings) -> str:
        if cfg.host_label:
            return cfg.host_label
        raw_host = socket.gethostname()
        return raw_host[:-6] if raw_host.endswith(".local") else raw_host

    def _collect_network(self, now_monotonic: float, cfg: CollectorSettings) -> dict[str, Any]:
        ipv4_map = _extract_ipv4_map()
        try:
            if_stats = psutil.net_if_stats()
        except OSError:
            if_stats = {}
        try:
            io_map = psutil.net_io_counters(pernic=True) or {}
        except OSError:
            io_map = {}

        dt = (now_monotonic - self._prev_net_ts) if self._prev_net_ts is not None else 0.0
        interfaces: dict[str, dict[str, Any]] = {}
        next_counters: dict[str, tuple[int, int]] = {}

        for nic, ipv4 in ipv4_map.items():
            stats = if_stats.get(nic)
            if stats is not None and not stats.isup:
                continue
            if is_ignored_interface(nic, ipv4, cfg.ignored_nic_prefixes, cfg.ignored_ip_prefixes):
                continue
            counter = io_map.get(nic)
            rx_bytes = int(counter.bytes_recv) if counter is not None else 0
            tx_bytes = int(counter.bytes_sent) if counter is not None else 0
            next_counters[nic] = (rx_bytes, tx_bytes)

            prev = self._prev_net_counters.get(nic)
            if prev is not None and dt > 0:
                speed_rx = max(0, int((rx_bytes - prev[0]) / dt))
                speed_tx = max(0, int((tx_bytes - prev[1]) / dt))
            else:
                speed_rx = 0
                speed_tx = 0

            interfaces[nic] = {
                "speed_rx": speed_rx,
                "speed_tx": speed_tx,
                "ip": ipv4,
            }

        self._prev_net_counters = next_counters
        self._prev_net_ts = now_monotonic
        primary = select_primary_nic(interfaces, cfg.preferred_nic_prefixes)
        return {"primary": primary, "interfaces": interfaces}

    def _collect_once_locked(self) -> dict[str, Any]:
        cfg = self._current_settings()
        now_monotonic = time.monotonic()
        cores = [round(float(v), 1) for v in psutil.cpu_percent(interval=None, percpu=True)]
        core_count = len(cores) or (psutil.cpu_count(logical=True) or 0)
        cpu_percent = (
            round(sum(cores) / len(cores), 1) if cores else round(float(psutil.cpu_percent(interval=None)), 1)
        )

        vm = psutil.virtual_memory()
        try:
            swap = psutil.swap_memory()
            swap_used = int(swap.used)
            swap_total = int(swap.total)
        except Exception:
            swap_used = 0
            swap_total = 0

        mount = default_disk_mount(sys.platform)
        du = psutil.disk_usage(mount)
        disk_info = compute_disk_metrics(
            total=du.total,
            free=du.free,
            used=du.used,
            platform_name=sys.platform,
            mount=mount,
        )

        snapshot = {
            "host": self._host_display_name(cfg),
            "platform": platform.system().lower() or sys.platform,
            "timestamp": round(time.time(), 3),
            "cpu": {
                "percent": cpu_percent,
                "cores": cores,
                "core_count": core_count,
                "load": _collect_load_average(),
            },
            "mem": compute_memory_metrics(
                mem_total=vm.total,
                mem_available=vm.available,
                mem_used=vm.used,
                mem_percent=vm.percent,
                swap_used=swap_used,
                swap_total=swap_total,
            ),
            "net": self._collect_network(now_monotonic, cfg),
            "disk": disk_info,
            "battery": _collect_battery(),
            "temp": {"cpu": _collect_cpu_temps()},
            "gpu": _probe_nvidia_gpu(self._nvidia_smi_path),
        }
        with self._lock:
            self._latest = snapshot
        return copy.deepcopy(snapshot)

    def collect_once(self) -> dict[str, Any]:
        with self._collect_lock:
            return self._collect_once_locked()

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            if self._latest is not None:
                return copy.deepcopy(self._latest)
        with self._collect_lock:
            with self._lock:
                if self._latest is not None:
                    return copy.deepcopy(self._latest)
            return self._collect_once_locked()

    def _run_loop(self) -> None:
        with self._collect_lock:
            psutil.cpu_percent(interval=None, percpu=True)
        self.collect_once()
        while not self._stop_event.wait(self._current_settings().interval_s):
            self.collect_once()

    def start(self) -> None:
        if self._thread is not None and self._thread.is_alive():
            return
        self._stop_event.clear()
        self._thread = threading.Thread(target=self._run_loop, name="pinea-sys-monitor", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop_event.set()
        if self._thread is not None:
            self._thread.join(timeout=2.0)
            self._thread = None
