"""按需摄像头扫码配对会话与标准取景覆盖层。"""

from __future__ import annotations

import logging
from typing import Any, Callable

from pinea_board.canvas import (
    COLOR_BG,
    COLOR_BORDER,
    COLOR_CARD,
    COLOR_CYAN,
    COLOR_GREEN,
    COLOR_MUTED,
    COLOR_RED,
    COLOR_TEXT,
    COLOR_TOP_BAR,
    DrawCanvas,
    Rect,
    SCREEN_W,
    TOP_BAR_H,
)
from pinea_board.config_store import is_valid_http_url

QR_CAM_W = 320
QR_CAM_H = 240
QR_VIEW_RECT = Rect(160, 74, 320, 240)
BTN_QR_CANCEL_TOP = Rect(SCREEN_W - 114, 6, 104, 36)
BTN_QR_CANCEL_BOTTOM = Rect(210, 406, 220, 54)

logger = logging.getLogger("pinea_board.qr")


def extract_qr_payload(frame: Any, *, validator: Callable[[str], bool] = is_valid_http_url) -> str:
    """从相机帧中提取二维码文本（优先首个符合 validator 的地址，否则返回首个非空文本以便提示）。"""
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
        if validator(text):
            return text
        if not first_non_empty:
            first_non_empty = text
    return first_non_empty


class QrCameraSession:
    """按需开启 320×240 相机，确保退出扫码或异常时严格关闭释放 CMM。"""

    def __init__(self, camera_factory: Callable[[int, int], Any] | None = None) -> None:
        self._camera_factory = camera_factory
        self._cam: Any = None
        self.failed = False

    @property
    def is_open(self) -> bool:
        return self._cam is not None

    def open(self) -> tuple[bool, str]:
        if self._cam is not None:
            return True, ""
        factory = self._camera_factory
        if factory is None:
            try:
                from maix import camera as maix_camera  # type: ignore[import-not-found]

                factory = maix_camera.Camera
            except Exception as exc:
                self.failed = True
                return False, f"相机模块不可用: {exc}"
        try:
            self._cam = factory(QR_CAM_W, QR_CAM_H)
            self.failed = False
            return True, ""
        except Exception as exc:
            self._cam = None
            self.failed = True
            logger.warning("按需开启扫码相机失败: %s", exc)
            return False, "打开摄像头失败，请重试"

    def read_frame(self) -> tuple[Any | None, str]:
        if self._cam is None:
            return None, ""
        try:
            return self._cam.read(), ""
        except Exception as exc:
            logger.warning("扫码读帧异常，已关闭相机: %s", exc)
            self.failed = True
            self.close()
            return None, "摄像头读取失败，请重试"

    def close(self) -> None:
        cam = self._cam
        self._cam = None
        if cam is not None and hasattr(cam, "close"):
            try:
                cam.close()
            except Exception as exc:
                logger.warning("关闭相机失败（已忽略）: %s", exc)


def draw_qr_overlay(
    canvas: DrawCanvas,
    *,
    qr_frame: Any = None,
    title: str = "扫描配对二维码",
    feedback: str = "请将镜头对准电脑端配对二维码",
    feedback_is_error: bool = False,
    feedback_is_success: bool = False,
) -> None:
    """绘制标准扫码取景界面（带四角青色准星与顶/底双取消按钮）。"""
    canvas.clear(COLOR_BG)
    canvas.draw_rect(0, 0, SCREEN_W, TOP_BAR_H, COLOR_TOP_BAR, fill=True)
    canvas.draw_line(0, TOP_BAR_H - 1, SCREEN_W, TOP_BAR_H - 1, COLOR_BORDER, thickness=1)
    canvas.draw_text(16, 13, title, COLOR_TEXT, size=20, align="left")

    canvas.draw_rect(
        BTN_QR_CANCEL_TOP.x,
        BTN_QR_CANCEL_TOP.y,
        BTN_QR_CANCEL_TOP.w,
        BTN_QR_CANCEL_TOP.h,
        COLOR_CARD,
        fill=True,
        radius=8,
    )
    canvas.draw_text(BTN_QR_CANCEL_TOP.cx, BTN_QR_CANCEL_TOP.y + 8, "取消", COLOR_TEXT, size=18, align="center")

    canvas.draw_rect(
        QR_VIEW_RECT.x - 2,
        QR_VIEW_RECT.y - 2,
        QR_VIEW_RECT.w + 4,
        QR_VIEW_RECT.h + 4,
        COLOR_BORDER,
        fill=False,
        thickness=2,
    )
    if qr_frame is not None:
        canvas.draw_image(QR_VIEW_RECT.x, QR_VIEW_RECT.y, qr_frame)
    else:
        canvas.draw_rect(QR_VIEW_RECT.x, QR_VIEW_RECT.y, QR_VIEW_RECT.w, QR_VIEW_RECT.h, COLOR_CARD, fill=True)
        canvas.draw_text(QR_VIEW_RECT.cx, QR_VIEW_RECT.cy - 10, "正在开启摄像头…", COLOR_MUTED, size=18, align="center")

    corner_len = 22
    corners = (
        (QR_VIEW_RECT.x + 12, QR_VIEW_RECT.y + 12, corner_len, corner_len),
        (QR_VIEW_RECT.right - 12, QR_VIEW_RECT.y + 12, -corner_len, corner_len),
        (QR_VIEW_RECT.x + 12, QR_VIEW_RECT.bottom - 12, corner_len, -corner_len),
        (QR_VIEW_RECT.right - 12, QR_VIEW_RECT.bottom - 12, -corner_len, -corner_len),
    )
    for sx, sy, dx, dy in corners:
        canvas.draw_line(sx, sy, sx + dx, sy, COLOR_CYAN, thickness=3)
        canvas.draw_line(sx, sy, sx, sy + dy, COLOR_CYAN, thickness=3)

    fb_color = COLOR_RED if feedback_is_error else (COLOR_GREEN if feedback_is_success else COLOR_MUTED)
    canvas.draw_text(SCREEN_W // 2, 340, feedback, fb_color, size=18, align="center")
    canvas.draw_text(SCREEN_W // 2, 370, "短按 Func 或点击下方按钮可随时取消", COLOR_MUTED, size=15, align="center")

    canvas.draw_rect(
        BTN_QR_CANCEL_BOTTOM.x,
        BTN_QR_CANCEL_BOTTOM.y,
        BTN_QR_CANCEL_BOTTOM.w,
        BTN_QR_CANCEL_BOTTOM.h,
        COLOR_CARD,
        fill=True,
        radius=10,
    )
    canvas.draw_rect(
        BTN_QR_CANCEL_BOTTOM.x,
        BTN_QR_CANCEL_BOTTOM.y,
        BTN_QR_CANCEL_BOTTOM.w,
        BTN_QR_CANCEL_BOTTOM.h,
        COLOR_BORDER,
        fill=False,
        thickness=1,
        radius=10,
    )
    canvas.draw_text(BTN_QR_CANCEL_BOTTOM.cx, BTN_QR_CANCEL_BOTTOM.y + 16, "取消扫码", COLOR_TEXT, size=20, align="center")
