"""板端纯标准库 HTTP JSON 轮询器（支持主/备多端点自动回退与指数退避）。"""

from __future__ import annotations

from dataclasses import dataclass
import json
import threading
import time
from typing import Any, Callable
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

REQUEST_TIMEOUT_S = 2.0
BACKOFF_STEPS_S: tuple[float, ...] = (1.0, 2.0, 4.0, 8.0)


def fetch_json(url: str, timeout_s: float = REQUEST_TIMEOUT_S) -> dict[str, Any]:
    """发起短超时 GET 请求并解析顶层 JSON 对象。"""
    req = Request(
        url,
        headers={
            "Accept": "application/json",
            "User-Agent": "PineaBoard-SDK/0.2",
        },
        method="GET",
    )
    with urlopen(req, timeout=timeout_s) as resp:
        raw_bytes = resp.read()
    payload = json.loads(raw_bytes.decode("utf-8"))
    if not isinstance(payload, dict):
        raise ValueError("响应根类型不是 JSON 对象")
    return payload


def format_fetch_error(exc: Exception) -> str:
    """将常见网络异常转为简短中文提示。"""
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


@dataclass(frozen=True)
class PollState:
    active_url: str
    status: str  # "unconfigured" | "connecting" | "online" | "offline"
    connected: bool
    last_error: str
    last_ok_ts: float
    retry_in_s: float
    version: int
    data: dict[str, Any] | None


class EndpointPoller:
    """后台守护线程 HTTP 轮询器：自动尝试主/备端点、指数退避并回调状态更新。"""

    def __init__(
        self,
        *,
        get_candidates: Callable[[], tuple[str, ...]],
        fetcher: Callable[[str, float], dict[str, Any]] | None = None,
        on_before_poll: Callable[[], None] | None = None,
        on_success: Callable[[dict[str, Any], str, float], None] | None = None,
        timeout_s: float = REQUEST_TIMEOUT_S,
        thread_name: str = "pinea-board-poller",
    ) -> None:
        self._get_candidates = get_candidates
        self._fetcher = fetcher or fetch_json
        self._on_before_poll = on_before_poll
        self._on_success = on_success
        self._timeout_s = max(0.2, float(timeout_s))
        self._thread_name = thread_name

        self._lock = threading.RLock()
        self._stop_event = threading.Event()
        self._wake_event = threading.Event()
        self._thread: threading.Thread | None = None

        initial = self._get_candidates()
        self._active_url = initial[0] if initial else ""
        self._status = "connecting" if initial else "unconfigured"
        self._connected = False
        self._last_error = ""
        self._last_ok_ts = 0.0
        self._backoff_index = 0
        self._retry_in_s = BACKOFF_STEPS_S[0]
        self._version = 0
        self._generation = 0
        self._latest_data: dict[str, Any] | None = None

    def start(self) -> None:
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                return
            self._stop_event.clear()
            self._wake_event.clear()
            thread = threading.Thread(target=self._run_loop, name=self._thread_name, daemon=True)
            thread.start()
            self._thread = thread

    def stop(self, timeout_s: float = 2.0) -> None:
        self._stop_event.set()
        self._wake_event.set()
        with self._lock:
            thread = self._thread
            self._thread = None
        if thread is not None and thread.is_alive():
            thread.join(timeout=timeout_s)

    def notify_endpoints_changed(self, *, clear_data: bool = False) -> None:
        """外部或扫码更改候选端点后，重置退避并立即唤醒下一轮拉取。"""
        with self._lock:
            candidates = self._get_candidates()
            self._generation += 1
            self._active_url = candidates[0] if candidates else ""
            self._backoff_index = 0
            self._retry_in_s = BACKOFF_STEPS_S[0]
            self._last_error = ""
            if not candidates:
                self._connected = False
                self._status = "unconfigured"
                self._latest_data = None
            elif clear_data:
                self._connected = False
                self._status = "connecting"
                self._latest_data = None
            else:
                self._status = "connecting"
            self._version += 1
        self._wake_event.set()

    def bump_version(self) -> None:
        with self._lock:
            self._version += 1

    def _run_loop(self) -> None:
        while not self._stop_event.is_set():
            self._wake_event.clear()
            _ok, wait_s = self.poll_once()
            if self._stop_event.is_set():
                break
            self._wake_event.wait(timeout=wait_s)

    def poll_once(self) -> tuple[bool, float]:
        if self._on_before_poll is not None:
            self._on_before_poll()

        with self._lock:
            candidates = self._get_candidates()
            if self._active_url and self._active_url in candidates:
                ordered = (self._active_url, *[u for u in candidates if u != self._active_url])
            else:
                ordered = candidates
            generation = self._generation

        if not ordered:
            with self._lock:
                if self._generation != generation:
                    return False, 0.0
                self._status = "unconfigured"
                self._connected = False
                self._last_error = ""
                self._backoff_index = 0
                self._retry_in_s = BACKOFF_STEPS_S[0]
            return False, BACKOFF_STEPS_S[0]

        payload: dict[str, Any] | None = None
        matched_url = ""
        last_exc: Exception | None = None
        for candidate_url in ordered:
            try:
                raw = self._fetcher(candidate_url, self._timeout_s)
                if not isinstance(raw, dict):
                    raise ValueError("响应根类型不是 JSON 对象")
                payload = raw
                matched_url = candidate_url
                break
            except Exception as exc:
                last_exc = exc

        if payload is None:
            with self._lock:
                if self._generation != generation:
                    return False, 0.0
                wait_s = BACKOFF_STEPS_S[min(self._backoff_index, len(BACKOFF_STEPS_S) - 1)]
                self._backoff_index = min(self._backoff_index + 1, len(BACKOFF_STEPS_S) - 1)
                self._connected = False
                self._status = "offline"
                self._last_error = format_fetch_error(last_exc) if last_exc is not None else "连接失败"
                self._retry_in_s = wait_s
                self._version += 1
            return False, wait_s

        now = time.monotonic()
        with self._lock:
            if self._generation != generation:
                return False, 0.0
            self._active_url = matched_url
            self._latest_data = payload
            self._connected = True
            self._status = "online"
            self._last_error = ""
            self._last_ok_ts = now
            self._backoff_index = 0
            self._retry_in_s = BACKOFF_STEPS_S[0]
            if self._on_success is not None:
                self._on_success(payload, matched_url, now)
            self._version += 1
        return True, BACKOFF_STEPS_S[0]

    def state(self) -> PollState:
        with self._lock:
            candidates = self._get_candidates()
            active = self._active_url or (candidates[0] if candidates else "")
            return PollState(
                active_url=active,
                status=self._status,
                connected=self._connected,
                last_error=self._last_error,
                last_ok_ts=self._last_ok_ts,
                retry_in_s=self._retry_in_s,
                version=self._version,
                data=self._latest_data,
            )
