"""原生 MaixApp 标准主循环骨架（统一 SIGINT/SIGTERM 优雅退出、硬件释放与刷盘）。"""

from __future__ import annotations

from dataclasses import dataclass
import logging
import signal
import time
from typing import Any, Callable

from pinea_board.canvas import MaixCanvas, SCREEN_H, SCREEN_W
from pinea_board.config_store import sync_filesystem

logger = logging.getLogger("pinea_board.runner")


def close_quietly(obj: Any, label: str) -> None:
    """安全关闭板端硬件句柄，吞掉底层清理异常避免阻断后续释放。"""
    if obj is None or not hasattr(obj, "close"):
        return
    try:
        obj.close()
    except Exception as exc:
        logger.warning("关闭 %s 失败（已忽略）: %s", label, exc)


@dataclass
class BoardAppContext:
    display: Any
    touchscreen: Any
    canvas: MaixCanvas
    maix_app: Any
    key_factory: Callable[[Callable[[int, int], None]], Any]


def run_board_app(
    factory: Callable[[BoardAppContext], Any],
    *,
    width: int = SCREEN_W,
    height: int = SCREEN_H,
) -> int:
    """初始化 MaixPy 屏幕/触控/按键并运行原生应用主循环，退出时严格释放句柄并刷盘。"""
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")

    from maix import app as maix_app, display, key, touchscreen  # type: ignore[import-not-found]

    disp = display.Display()
    ts = touchscreen.TouchScreen()
    canvas = MaixCanvas(width, height)
    ctx = BoardAppContext(
        display=disp,
        touchscreen=ts,
        canvas=canvas,
        maix_app=maix_app,
        key_factory=key.Key,
    )
    app = factory(ctx)

    def _handle_signal(_signum: int, _frame: Any) -> None:
        app.exit_requested = True

    prev_sigterm = signal.getsignal(signal.SIGTERM)
    prev_sigint = signal.getsignal(signal.SIGINT)
    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT, _handle_signal)

    try:
        if hasattr(app, "start"):
            app.start()
        while app.step():
            sleep_s = float(app.loop_sleep_s()) if hasattr(app, "loop_sleep_s") else 0.03
            time.sleep(max(0.005, sleep_s))
        return 0
    finally:
        if hasattr(app, "close"):
            app.close()
        signal.signal(signal.SIGTERM, prev_sigterm)
        signal.signal(signal.SIGINT, prev_sigint)
        sync_filesystem()
