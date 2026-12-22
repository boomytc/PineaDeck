"""Pinea Deck 板端独立 MaixApp 入口（640×480 深色 Bento 副屏与大时钟）。

真机硬件铁律：
1. 普通监控态绝不打开摄像头，仅扫码改地址时按需开启 320×240 相机并在成功/取消/异常/退出时严格 cam.close()；
2. 接管 maix.key.Key 后保留 Func 短按开关设置菜单、长按 >= 1.5s 退出及触控「返回桌面」退出；
3. 配置写入与退出阶段强制调用 os.sync() 刷盘，防板端掉电丢数据。
"""

from __future__ import annotations

from collections import deque
from datetime import datetime
import logging
import signal
import sys
import threading
import time
from pathlib import Path
from typing import Any, Callable

APP_DIR = Path(__file__).resolve().parent
if str(APP_DIR) not in sys.path:
    sys.path.insert(0, str(APP_DIR))

from deck_client import DeckClient, is_valid_telemetry_url, sync_filesystem  # noqa: E402
from deck_ui import DeckUI, DrawCanvas, MaixCanvas, SCREEN_H, SCREEN_W  # noqa: E402

FUNC_LONG_PRESS_S = 1.5
TOUCH_DEBOUNCE_S = 0.18
NORMAL_LOOP_SLEEP_S = 0.03
QR_LOOP_SLEEP_S = 0.04
QR_CAM_W = 320
QR_CAM_H = 240

logger = logging.getLogger("pinea_deck.board")


def _close_quietly(obj: Any, label: str) -> None:
    if obj is None or not hasattr(obj, "close"):
        return
    try:
        obj.close()
    except Exception as exc:
        logger.warning("关闭 %s 失败（已忽略）: %s", label, exc)


def _extract_qr_payload(frame: Any) -> str:
    """从相机帧中提取二维码文本（优先首个合法 http(s):// 地址，否则返回首个非空文本以便提示）。"""
    find_fn = getattr(frame, "find_qrcodes", None)
    if not callable(find_fn):
        return ""
    codes = find_fn() or []
    first_non_empty = ""
    for code in codes:
        raw_payload = getattr(code, "payload", "")
        text = str(raw_payload() if callable(raw_payload) else raw_payload).strip()
        if not text:
            continue
        if is_valid_telemetry_url(text):
            return text
        if not first_non_empty:
            first_non_empty = text
    return first_non_empty


class DeckBoardApp:
    """板端主控循环（硬件可注入以便 Mac 侧单测覆盖全生命周期）。"""

    def __init__(
        self,
        *,
        client: DeckClient,
        ui: DeckUI,
        canvas: DrawCanvas,
        display: Any,
        touchscreen: Any,
        camera_factory: Callable[[int, int], Any] | None = None,
        maix_app: Any = None,
        monotonic_fn: Callable[[], float] = time.monotonic,
        now_fn: Callable[[], datetime] = datetime.now,
    ) -> None:
        self.client = client
        self.ui = ui
        self.canvas = canvas
        self.display = display
        self.touchscreen = touchscreen
        self._camera_factory = camera_factory
        self._maix_app = maix_app
        self._monotonic = monotonic_fn
        self._now = now_fn

        self._cam: Any = None
        self._cam_failed = False
        self._key_obj: Any = None
        self._key_lock = threading.Lock()
        self._key_events: deque[tuple[str, float]] = deque(maxlen=32)
        self._func_down_ts: float | None = None
        self._func_long_triggered = False

        self._last_touch_down = False
        self._last_touch_ts = 0.0
        self._last_render_sig: tuple[Any, ...] | None = None
        self._dirty = True
        self.exit_requested = False

    def attach_key(self, key_factory: Callable[[Callable[[int, int], None]], Any]) -> None:
        """绑定物理 Func 按键回调。"""
        self._key_obj = key_factory(self.on_key_event)

    def on_key_event(self, _key_id: int, state: int) -> None:
        """物理 Func 键中断回调：1=按下，0=松开。"""
        ts = self._monotonic()
        with self._key_lock:
            code = int(state)
            if code == 1:
                self._key_events.append(("down", ts))
            elif code == 0:
                self._key_events.append(("up", ts))

    def _open_camera(self) -> bool:
        if self._cam is not None:
            return True
        factory = self._camera_factory
        if factory is None:
            try:
                from maix import camera as maix_camera  # type: ignore[import-not-found]

                factory = maix_camera.Camera
            except Exception as exc:
                self._cam_failed = True
                self.ui.set_qr_feedback(f"相机模块不可用: {exc}", is_error=True)
                return False
        try:
            self._cam = factory(QR_CAM_W, QR_CAM_H)
            self._cam_failed = False
            return True
        except Exception as exc:
            self._cam = None
            self._cam_failed = True
            logger.warning("按需开启扫码相机失败: %s", exc)
            self.ui.set_qr_feedback("打开摄像头失败，请重试", is_error=True)
            return False

    def _close_camera(self) -> None:
        cam = self._cam
        self._cam = None
        if cam is not None:
            _close_quietly(cam, "camera")

    def _process_key_events(self) -> None:
        with self._key_lock:
            pending = list(self._key_events)
            self._key_events.clear()

        for kind, ts in pending:
            if kind == "down":
                if self._func_down_ts is None:
                    self._func_down_ts = ts
                    self._func_long_triggered = False
            elif kind == "up":
                down_ts = self._func_down_ts
                already_long = self._func_long_triggered
                self._func_down_ts = None
                self._func_long_triggered = False
                if down_ts is None or already_long:
                    continue
                held_s = max(0.0, ts - down_ts)
                if held_s >= FUNC_LONG_PRESS_S:
                    self.exit_requested = True
                    return
                action = self.ui.handle_func_short_press()
                if action == "cancel_qr_scan":
                    self._cam_failed = False
                    self._close_camera()
                self._dirty = True

        # 长按超过 1.5s 立刻响应退出，无需等到松手
        if self._func_down_ts is not None and not self._func_long_triggered:
            if (self._monotonic() - self._func_down_ts) >= FUNC_LONG_PRESS_S:
                self._func_long_triggered = True
                self.exit_requested = True

    def _process_touch(self, snapshot: Any) -> None:
        if self.touchscreen is None:
            return
        try:
            x, y, pressed = self.touchscreen.read()
        except Exception as exc:
            logger.warning("读取触控失败（已忽略）: %s", exc)
            return

        pressed_bool = bool(pressed)
        if pressed_bool and not self._last_touch_down:
            now_mono = self._monotonic()
            if (now_mono - self._last_touch_ts) >= TOUCH_DEBOUNCE_S:
                self._last_touch_ts = now_mono
                action = self.ui.handle_touch(int(x), int(y), snapshot)
                self._apply_ui_action(action)
        self._last_touch_down = pressed_bool

    def _apply_ui_action(self, action: str) -> None:
        if action == "none":
            return
        if action == "toggle_view":
            self.client.toggle_view_mode()
            self._dirty = True
        elif action == "cycle_nic":
            self.client.cycle_nic()
            self._dirty = True
        elif action in ("open_settings", "close_settings"):
            self._dirty = True
        elif action == "start_qr_scan":
            self._cam_failed = False
            self.ui.open_qr_scan()
            self._open_camera()
            self._dirty = True
        elif action == "cancel_qr_scan":
            self._cam_failed = False
            self._close_camera()
            self.ui.close_overlay()
            self._dirty = True
        elif action == "exit_app":
            self._close_camera()
            self.exit_requested = True

    def _present_canvas(self) -> None:
        if self.display is None:
            return
        frame_obj = getattr(self.canvas, "image", self.canvas)
        self.display.show(frame_obj)

    def step(self) -> bool:
        """执行单步事件循环；返回 False 表示应退出主循环。"""
        if self.exit_requested:
            return False
        if self._maix_app is not None and self._maix_app.need_exit():
            self.exit_requested = True
            return False

        self._process_key_events()
        if self.exit_requested:
            return False

        snapshot = self.client.get_snapshot()
        self._process_touch(snapshot)
        if self.exit_requested:
            return False

        # 若已退出扫码态但相机未关，兜底立即关闭
        if self.ui.overlay != "qr_scan" and self._cam is not None:
            self._close_camera()

        if self.ui.overlay == "qr_scan":
            qr_frame = None
            if self._cam is None and not self._cam_failed:
                self._open_camera()
            if self._cam is not None:
                try:
                    qr_frame = self._cam.read()
                except Exception as exc:
                    logger.warning("扫码读帧异常，已关闭相机: %s", exc)
                    self._cam_failed = True
                    self._close_camera()
                    self.ui.set_qr_feedback("摄像头读取失败，请重试", is_error=True)
            if qr_frame is not None:
                payload = _extract_qr_payload(qr_frame)
                if payload:
                    if not is_valid_telemetry_url(payload):
                        self.ui.set_qr_feedback("二维码需为 http(s):// 地址", is_error=True)
                    else:
                        self.client.set_telemetry_url(payload)
                        self.ui.set_qr_feedback("已保存地址", is_success=True)
                        self._close_camera()
                        self.ui.close_overlay()
                        self._dirty = True
                        snapshot = self.client.get_snapshot()
                        self.ui.render(self.canvas, snapshot, now=self._now())
                        self._present_canvas()
                        return True
            self.ui.render(self.canvas, snapshot, now=self._now(), qr_frame=qr_frame)
            self._present_canvas()
            self._dirty = False
            return True

        # 普通监控态：仅数据版本变更、秒级跳变或交互脏标记时重绘，节省 CPU/内存
        snapshot = self.client.get_snapshot()
        now_dt = self._now()
        render_sig = (
            snapshot.version,
            snapshot.view_mode,
            snapshot.status,
            self.ui.overlay,
            now_dt.strftime("%Y%m%d%H%M%S"),
        )
        if self._dirty or render_sig != self._last_render_sig:
            self.ui.render(self.canvas, snapshot, now=now_dt)
            self._present_canvas()
            self._last_render_sig = render_sig
            self._dirty = False

        return True

    def close(self) -> None:
        """按安全顺序释放后台线程与所有板端硬件句柄，并在末尾刷盘。"""
        try:
            self.client.stop()
        except Exception as exc:
            logger.warning("停止遥测客户端失败（已忽略）: %s", exc)
        self._close_camera()
        key_obj, self._key_obj = self._key_obj, None
        ts_obj, self.touchscreen = self.touchscreen, None
        disp_obj, self.display = self.display, None
        _close_quietly(key_obj, "key")
        _close_quietly(ts_obj, "touchscreen")
        _close_quietly(disp_obj, "display")
        sync_filesystem()


def main() -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")

    from maix import app as maix_app, display, key, touchscreen  # type: ignore[import-not-found]

    disp = display.Display()
    ts = touchscreen.TouchScreen()
    canvas = MaixCanvas(SCREEN_W, SCREEN_H)
    client = DeckClient(APP_DIR / "data" / "config.json")
    ui = DeckUI()

    board_app = DeckBoardApp(
        client=client,
        ui=ui,
        canvas=canvas,
        display=disp,
        touchscreen=ts,
        maix_app=maix_app,
    )

    def _handle_signal(_signum: int, _frame: Any) -> None:
        board_app.exit_requested = True

    prev_sigterm = signal.getsignal(signal.SIGTERM)
    prev_sigint = signal.getsignal(signal.SIGINT)
    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT, _handle_signal)

    try:
        board_app.attach_key(key.Key)
        client.start()
        while board_app.step():
            sleep_s = QR_LOOP_SLEEP_S if ui.overlay == "qr_scan" else NORMAL_LOOP_SLEEP_S
            time.sleep(sleep_s)
        return 0
    finally:
        board_app.close()
        signal.signal(signal.SIGTERM, prev_sigterm)
        signal.signal(signal.SIGINT, prev_sigint)


if __name__ == "__main__":
    raise SystemExit(main())
