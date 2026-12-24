"""sys_monitor 原生 MaixApp 入口（基于 pinea_board SDK 构建）。"""

from __future__ import annotations

from datetime import datetime
from pathlib import Path
import sys
import time
from typing import Any, Callable

APP_DIR = Path(__file__).resolve().parent
if str(APP_DIR) not in sys.path:
    sys.path.insert(0, str(APP_DIR))

from client import MonitorClient  # noqa: E402
from pinea_board.app_runner import BoardAppContext, close_quietly, run_board_app  # noqa: E402
from pinea_board.canvas import DrawCanvas  # noqa: E402
from pinea_board.config_store import is_valid_http_url, sync_filesystem  # noqa: E402
from pinea_board.input import FuncKeyTracker, TouchDebouncer  # noqa: E402
from pinea_board.qr_scanner import QrCameraSession, extract_qr_payload  # noqa: E402
from ui import MonitorUI  # noqa: E402

NORMAL_LOOP_SLEEP_S = 0.03
QR_LOOP_SLEEP_S = 0.04


class SysMonitorBoardApp:
    """sys_monitor 板端主控循环（硬件可注入，桌面单测零依赖覆盖）。"""

    def __init__(
        self,
        *,
        client: MonitorClient,
        ui: MonitorUI,
        canvas: DrawCanvas,
        display: Any,
        touchscreen: Any,
        camera_factory: Callable[[int, int], Any] | None = None,
        maix_app: Any = None,
        owns_hardware: bool = True,
        monotonic_fn: Callable[[], float] = time.monotonic,
        now_fn: Callable[[], datetime] = datetime.now,
    ) -> None:
        self.owns_hardware = owns_hardware
        self.client = client
        self.ui = ui
        self.canvas = canvas
        self.display = display
        self.touchscreen = touchscreen
        self._maix_app = maix_app
        self._now = now_fn

        self._qr_cam = QrCameraSession(camera_factory)
        self._key_tracker = FuncKeyTracker(monotonic_fn=monotonic_fn)
        self._touch = TouchDebouncer(monotonic_fn=monotonic_fn)
        self._key_obj: Any = None

        self._last_render_sig: tuple[Any, ...] | None = None
        self._dirty = True
        self.exit_requested = False

    def attach_key(self, key_factory: Callable[[Callable[[int, int], None]], Any]) -> None:
        self._key_obj = key_factory(self._key_tracker.on_key_event)

    def on_key_event(self, key_id: int, state: int) -> None:
        self._key_tracker.on_key_event(key_id, state)

    def start(self) -> None:
        self.client.start()

    def loop_sleep_s(self) -> float:
        return QR_LOOP_SLEEP_S if self.ui.overlay == "qr_scan" else NORMAL_LOOP_SLEEP_S

    def _present(self) -> None:
        if self.display is not None:
            self.display.show(getattr(self.canvas, "image", self.canvas))

    def _apply_action(self, action: str) -> None:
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
            self._qr_cam.failed = False
            self.ui.open_qr_scan()
            ok, err = self._qr_cam.open()
            if not ok and err:
                self.ui.set_qr_feedback(err, is_error=True)
            self._dirty = True
        elif action == "cancel_qr_scan":
            self._qr_cam.failed = False
            self._qr_cam.close()
            self.ui.close_overlay()
            self._dirty = True
        elif action == "exit_app":
            self._qr_cam.close()
            self.exit_requested = True

    def step(self) -> bool:
        if self.exit_requested:
            return False
        if self._maix_app is not None and self._maix_app.need_exit():
            self.exit_requested = True
            return False

        for key_action in self._key_tracker.poll():
            if key_action == "long_press":
                self.exit_requested = True
                return False
            if key_action == "short_press":
                action = self.ui.handle_func_short_press()
                if action == "cancel_qr_scan":
                    self._qr_cam.failed = False
                    self._qr_cam.close()
                self._dirty = True

        snapshot = self.client.get_snapshot()
        tap = self._touch.read_tap(self.touchscreen)
        if tap is not None:
            action = self.ui.handle_touch(tap[0], tap[1], snapshot)
            self._apply_action(action)
            if self.exit_requested:
                return False

        if self.ui.overlay != "qr_scan" and self._qr_cam.is_open:
            self._qr_cam.close()

        if self.ui.overlay == "qr_scan":
            qr_frame = None
            if not self._qr_cam.is_open and not self._qr_cam.failed:
                ok, err = self._qr_cam.open()
                if not ok and err:
                    self.ui.set_qr_feedback(err, is_error=True)
            if self._qr_cam.is_open:
                qr_frame, err = self._qr_cam.read_frame()
                if err:
                    self.ui.set_qr_feedback(err, is_error=True)
            if qr_frame is not None:
                payload = extract_qr_payload(qr_frame, validator=is_valid_http_url)
                if payload:
                    if not is_valid_http_url(payload):
                        self.ui.set_qr_feedback("二维码需为 http(s):// 地址", is_error=True)
                    else:
                        self.client.set_endpoint_url(payload)
                        self.ui.set_qr_feedback("已保存地址", is_success=True)
                        self._qr_cam.close()
                        self.ui.close_overlay()
                        self._dirty = True
                        self.ui.render(self.canvas, self.client.get_snapshot(), now=self._now())
                        self._present()
                        return True
            self.ui.render(self.canvas, snapshot, now=self._now(), qr_frame=qr_frame)
            self._present()
            self._dirty = False
            return True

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
            self._present()
            self._last_render_sig = render_sig
            self._dirty = False
        return True

    def close(self) -> None:
        try:
            self.client.stop()
        finally:
            close_quietly(self._qr_cam, "camera")
            if self.owns_hardware:
                close_quietly(self._key_obj, "key")
                close_quietly(self.touchscreen, "touchscreen")
                close_quietly(self.display, "display")
                sync_filesystem()
            self._key_obj = self.touchscreen = self.display = None


def _create_app(ctx: BoardAppContext) -> SysMonitorBoardApp:
    app = SysMonitorBoardApp(
        client=MonitorClient(APP_DIR / "data" / "config.json"),
        ui=MonitorUI(),
        canvas=ctx.canvas,
        display=ctx.display,
        touchscreen=ctx.touchscreen,
        maix_app=ctx.maix_app,
        owns_hardware=False,
    )
    app.attach_key(ctx.key_factory)
    return app


def main() -> int:
    return run_board_app(_create_app)


if __name__ == "__main__":
    raise SystemExit(main())
