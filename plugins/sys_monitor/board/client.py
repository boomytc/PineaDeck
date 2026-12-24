"""sys_monitor 板端客户端：基于 pinea_board SDK 实现双端点热重载与 30 样本滑动历史。"""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass
import os
from pathlib import Path
import threading
from typing import Any, Callable

from pinea_board.config_store import JsonConfigStore, is_valid_http_url
from pinea_board.http_client import EndpointPoller, REQUEST_TIMEOUT_S

HISTORY_LEN = 30
VALID_VIEW_MODES: tuple[str, ...] = ("bento", "clock")
DEFAULT_CONFIG_REL = Path("data") / "config.json"


@dataclass(frozen=True)
class MonitorConfig:
    endpoint_url: str = ""
    fallback_urls: tuple[str, ...] = ()
    view_mode: str = "bento"
    pinned_nic: str = ""

    def candidate_urls(self) -> tuple[str, ...]:
        ordered: list[str] = []
        for raw in (self.endpoint_url, *self.fallback_urls):
            cleaned = str(raw or "").strip()
            if cleaned and cleaned not in ordered:
                ordered.append(cleaned)
        return tuple(ordered)

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "endpoint_url": self.endpoint_url,
            "view_mode": self.view_mode,
            "pinned_nic": self.pinned_nic,
        }
        if self.fallback_urls:
            payload["fallback_urls"] = list(self.fallback_urls)
        return payload

    @classmethod
    def from_dict(cls, payload: dict[str, Any]) -> MonitorConfig:
        endpoint_url = str(payload.get("endpoint_url") or "").strip()
        if not endpoint_url:
            endpoint_url = os.environ.get("PINEA_SYS_MONITOR_URL", "").strip()
        raw_fallbacks = payload.get("fallback_urls")
        fallbacks: list[str] = []
        if isinstance(raw_fallbacks, list):
            for item in raw_fallbacks:
                u = str(item or "").strip()
                if u and u != endpoint_url and u not in fallbacks:
                    fallbacks.append(u)
        raw_mode = str(payload.get("view_mode") or "bento").strip().lower()
        view_mode = raw_mode if raw_mode in VALID_VIEW_MODES else "bento"
        pinned_nic = str(payload.get("pinned_nic") or "").strip()
        return cls(
            endpoint_url=endpoint_url,
            fallback_urls=tuple(fallbacks),
            view_mode=view_mode,
            pinned_nic=pinned_nic,
        )


@dataclass(frozen=True)
class MonitorSnapshot:
    endpoint_url: str
    view_mode: str
    pinned_nic: str
    status: str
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


class MonitorClient:
    """sys_monitor 板端状态与历史管理器（直接复用 pinea_board.EndpointPoller 与 JsonConfigStore）。"""

    def __init__(
        self,
        config_path: Path | None = None,
        *,
        fetcher: Callable[[str, float], dict[str, Any]] | None = None,
        timeout_s: float = REQUEST_TIMEOUT_S,
        history_len: int = HISTORY_LEN,
    ) -> None:
        self._store = JsonConfigStore(config_path or (Path(__file__).resolve().parent / DEFAULT_CONFIG_REL))
        self._history_len = max(2, int(history_len))
        self._lock = threading.RLock()
        self._config = MonitorConfig.from_dict(self._store.load())

        self._cpu_history: deque[float] = deque(maxlen=self._history_len)
        self._nic_rx_history: dict[str, deque[int]] = {}
        self._nic_tx_history: dict[str, deque[int]] = {}

        self._poller = EndpointPoller(
            get_candidates=self._get_candidates,
            fetcher=fetcher,
            on_before_poll=self._reload_if_changed,
            on_success=self._record_sample,
            timeout_s=timeout_s,
            thread_name="pinea-sys-monitor-poller",
        )

    @property
    def config_path(self) -> Path:
        return self._store.path

    def _get_candidates(self) -> tuple[str, ...]:
        with self._lock:
            return self._config.candidate_urls()

    def _reload_if_changed(self) -> None:
        changed, raw = self._store.reload_if_changed()
        if not changed:
            return
        reloaded = MonitorConfig.from_dict(raw)
        with self._lock:
            if reloaded == self._config:
                return
            urls_changed = reloaded.candidate_urls() != self._config.candidate_urls()
            self._config = reloaded
        if urls_changed:
            self._poller.notify_endpoints_changed(clear_data=False)
        else:
            self._poller.bump_version()

    def _record_sample(self, payload: dict[str, Any], _url: str, _ts: float) -> None:
        with self._lock:
            cpu_pct = float((payload.get("cpu") or {}).get("percent", 0.0))
            self._cpu_history.append(cpu_pct)

            interfaces: dict[str, dict[str, Any]] = (payload.get("net") or {}).get("interfaces") or {}
            active_set = set(interfaces.keys())
            for nic, info in interfaces.items():
                rx_dq = self._nic_rx_history.setdefault(nic, deque(maxlen=self._history_len))
                tx_dq = self._nic_tx_history.setdefault(nic, deque(maxlen=self._history_len))
                rx_dq.append(int(info.get("speed_rx", 0)))
                tx_dq.append(int(info.get("speed_tx", 0)))

            for stale in list(self._nic_rx_history.keys()):
                if stale not in active_set and stale != self._config.pinned_nic:
                    self._nic_rx_history.pop(stale, None)
                    self._nic_tx_history.pop(stale, None)

    def start(self) -> None:
        self._poller.start()

    def stop(self, timeout_s: float = 2.0) -> None:
        self._poller.stop(timeout_s=timeout_s)

    def poll_once(self) -> tuple[bool, float]:
        return self._poller.poll_once()

    def set_endpoint_url(self, url: str) -> str:
        cleaned = url.strip()
        if cleaned and not is_valid_http_url(cleaned):
            raise ValueError(f"无效的连接地址: {url!r}")
        with self._lock:
            changed = cleaned != self._config.endpoint_url
            prev_urls = [u for u in self._config.candidate_urls() if u and u != cleaned][:2] if cleaned else []
            new_cfg = MonitorConfig(
                endpoint_url=cleaned,
                fallback_urls=tuple(prev_urls),
                view_mode=self._config.view_mode,
                pinned_nic=self._config.pinned_nic,
            )
            self._store.save(new_cfg.to_dict())
            self._config = new_cfg
            if changed:
                self._cpu_history.clear()
                self._nic_rx_history.clear()
                self._nic_tx_history.clear()
        self._poller.notify_endpoints_changed(clear_data=changed)
        return cleaned

    def set_view_mode(self, view_mode: str) -> str:
        mode = view_mode.strip().lower()
        if mode not in VALID_VIEW_MODES:
            raise ValueError(f"不支持的视图模式: {view_mode!r}")
        with self._lock:
            changed = self._config.view_mode != mode
            if changed:
                new_cfg = MonitorConfig(
                    endpoint_url=self._config.endpoint_url,
                    fallback_urls=self._config.fallback_urls,
                    view_mode=mode,
                    pinned_nic=self._config.pinned_nic,
                )
                self._store.save(new_cfg.to_dict())
                self._config = new_cfg
        if changed:
            self._poller.bump_version()
        return mode

    def toggle_view_mode(self) -> str:
        with self._lock:
            next_mode = "clock" if self._config.view_mode == "bento" else "bento"
        return self.set_view_mode(next_mode)

    def cycle_nic(self) -> str:
        poll = self._poller.state()
        with self._lock:
            active_nic, available = self._resolve_active_nic_locked(poll.data)
            if len(available) <= 1:
                return active_nic
            try:
                idx = available.index(active_nic)
                next_nic = available[(idx + 1) % len(available)]
            except ValueError:
                next_nic = available[0]
            new_cfg = MonitorConfig(
                endpoint_url=self._config.endpoint_url,
                fallback_urls=self._config.fallback_urls,
                view_mode=self._config.view_mode,
                pinned_nic=next_nic,
            )
            self._store.save(new_cfg.to_dict())
            self._config = new_cfg
        self._poller.bump_version()
        return next_nic

    def _resolve_active_nic_locked(self, data: dict[str, Any] | None) -> tuple[str, tuple[str, ...]]:
        if not data:
            return self._config.pinned_nic, ()
        net = data.get("net") or {}
        ifaces = net.get("interfaces") or {}
        available = tuple(ifaces.keys())
        pinned = self._config.pinned_nic
        if pinned and pinned in ifaces:
            return pinned, available
        primary = str(net.get("primary") or "")
        if primary and primary in ifaces:
            return primary, available
        return (available[0] if available else ""), available

    def get_snapshot(self) -> MonitorSnapshot:
        poll = self._poller.state()
        with self._lock:
            active_nic, available = self._resolve_active_nic_locked(poll.data)
            rx_hist = tuple(self._nic_rx_history.get(active_nic, ())) if active_nic else ()
            tx_hist = tuple(self._nic_tx_history.get(active_nic, ())) if active_nic else ()
            return MonitorSnapshot(
                endpoint_url=poll.active_url,
                view_mode=self._config.view_mode,
                pinned_nic=self._config.pinned_nic,
                status=poll.status,
                connected=poll.connected,
                last_error=poll.last_error,
                last_ok_ts=poll.last_ok_ts,
                retry_in_s=poll.retry_in_s,
                version=poll.version,
                data=poll.data,
                active_nic=active_nic,
                available_nics=available,
                cpu_history=tuple(self._cpu_history),
                net_rx_history=rx_hist,
                net_tx_history=tx_hist,
            )
