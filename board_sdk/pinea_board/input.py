"""板端统一输入抽象：物理 Func 键短按/长按追踪与触摸防抖。"""

from __future__ import annotations

from collections import deque
import logging
import threading
import time
from typing import Any, Callable

FUNC_LONG_PRESS_S = 1.5
TOUCH_DEBOUNCE_S = 0.18

logger = logging.getLogger("pinea_board.input")


class FuncKeyTracker:
    """线程安全的物理 Func 键短按/长按检测器（长按超阈值无需松手即触发）。"""

    def __init__(
        self,
        *,
        long_press_s: float = FUNC_LONG_PRESS_S,
        monotonic_fn: Callable[[], float] = time.monotonic,
    ) -> None:
        self._long_press_s = max(0.3, float(long_press_s))
        self._monotonic = monotonic_fn
        self._lock = threading.Lock()
        self._events: deque[tuple[str, float]] = deque(maxlen=32)
        self._down_ts: float | None = None
        self._long_triggered = False

    def on_key_event(self, _key_id: int, state: int) -> None:
        """作为 maix.key.Key 回调注入：1=按下，0=松开。"""
        ts = self._monotonic()
        with self._lock:
            code = int(state)
            if code == 1:
                self._events.append(("down", ts))
            elif code == 0:
                self._events.append(("up", ts))

    def poll(self) -> list[str]:
        """在主循环中消费按键事件，返回 `["short_press"]` / `["long_press"]` 列表。"""
        with self._lock:
            pending = list(self._events)
            self._events.clear()

        actions: list[str] = []
        for kind, ts in pending:
            if kind == "down":
                if self._down_ts is None:
                    self._down_ts = ts
                    self._long_triggered = False
            elif kind == "up":
                down_ts = self._down_ts
                already_long = self._long_triggered
                self._down_ts = None
                self._long_triggered = False
                if down_ts is None or already_long:
                    continue
                if max(0.0, ts - down_ts) >= self._long_press_s:
                    actions.append("long_press")
                    return actions
                actions.append("short_press")

        if self._down_ts is not None and not self._long_triggered:
            if (self._monotonic() - self._down_ts) >= self._long_press_s:
                self._long_triggered = True
                actions.append("long_press")

        return actions


class TouchDebouncer:
    """触摸屏上升沿防抖读取器。"""

    def __init__(
        self,
        *,
        debounce_s: float = TOUCH_DEBOUNCE_S,
        monotonic_fn: Callable[[], float] = time.monotonic,
    ) -> None:
        self._debounce_s = max(0.02, float(debounce_s))
        self._monotonic = monotonic_fn
        self._last_down = False
        self._last_ts = 0.0

    def read_tap(self, touchscreen: Any) -> tuple[int, int] | None:
        """读取一次有效点击坐标；未按下、持续按住或防抖窗口内返回 None。"""
        if touchscreen is None:
            return None
        try:
            x, y, pressed = touchscreen.read()
        except Exception as exc:
            logger.warning("读取触控失败（已忽略）: %s", exc)
            return None

        pressed_bool = bool(pressed)
        tap: tuple[int, int] | None = None
        if pressed_bool and not self._last_down:
            now_mono = self._monotonic()
            if (now_mono - self._last_ts) >= self._debounce_s:
                self._last_ts = now_mono
                tap = (int(x), int(y))
        self._last_down = pressed_bool
        return tap
