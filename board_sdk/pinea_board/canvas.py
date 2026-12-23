"""松果 CAM 2.4″ 640×480 原生画布、几何与通用深色组件原语。"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass, field
import math
from pathlib import Path
from typing import Any, Protocol

RGB = tuple[int, int, int]

# 2.4″ IPS 屏物理分辨率（48.8 × 36.6 mm，333 PPI）
SCREEN_W = 640
SCREEN_H = 480
TOP_BAR_H = 48

# 深色磨砂设计色板
COLOR_BG: RGB = (13, 16, 23)             # #0D1017
COLOR_TOP_BAR: RGB = (18, 23, 34)        # #121722
COLOR_CARD: RGB = (23, 28, 38)           # #171C26
COLOR_CARD_ELEVATED: RGB = (30, 37, 50)  # #1E2532
COLOR_BORDER: RGB = (38, 46, 61)         # #262E3D
COLOR_TRACK: RGB = (35, 42, 56)          # #232A38
COLOR_TEXT: RGB = (243, 244, 246)        # #F3F4F6
COLOR_MUTED: RGB = (148, 163, 184)       # #94A3B8
COLOR_GREEN: RGB = (52, 211, 153)        # #34D399
COLOR_AMBER: RGB = (251, 191, 36)        # #FBBF24
COLOR_RED: RGB = (248, 113, 113)         # #F87171
COLOR_CYAN: RGB = (56, 189, 248)         # #38BDF8
COLOR_SCRIM: RGB = (8, 11, 16)           # #080B10
COLOR_DANGER_BG: RGB = (69, 26, 32)      # #451A20
COLOR_CYAN_BG: RGB = (18, 46, 64)        # #122E40

BOARD_FONT_CANDIDATES: tuple[Path, ...] = (
    Path("/maixapp/share/font/SourceHanSansCN-Regular.otf"),
    Path("/maixapp/share/font/SourceHanSansCN-Normal.otf"),
    Path("/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc"),
)
MAIX_FONT_SIZES: tuple[int, ...] = (14, 18, 22, 28, 38, 72)


@dataclass(frozen=True)
class Rect:
    x: int
    y: int
    w: int
    h: int

    @property
    def right(self) -> int:
        return self.x + self.w

    @property
    def bottom(self) -> int:
        return self.y + self.h

    @property
    def cx(self) -> int:
        return self.x + self.w // 2

    @property
    def cy(self) -> int:
        return self.y + self.h // 2

    def contains(self, px: int, py: int) -> bool:
        return self.x <= px < self.right and self.y <= py < self.bottom

    def intersects(self, other: Rect) -> bool:
        return not (
            self.right <= other.x
            or other.right <= self.x
            or self.bottom <= other.y
            or other.bottom <= self.y
        )

    def within(self, width: int = SCREEN_W, height: int = SCREEN_H) -> bool:
        return self.x >= 0 and self.y >= 0 and self.w > 0 and self.h > 0 and self.right <= width and self.bottom <= height


class DrawCanvas(Protocol):
    """与硬件无关的轻量绘制画布接口。"""

    width: int
    height: int

    def clear(self, color: RGB) -> None: ...

    def draw_rect(
        self,
        x: int,
        y: int,
        w: int,
        h: int,
        color: RGB,
        *,
        fill: bool = True,
        thickness: int = 1,
        radius: int = 0,
    ) -> None: ...

    def draw_line(self, x1: int, y1: int, x2: int, y2: int, color: RGB, *, thickness: int = 1) -> None: ...

    def draw_circle(self, cx: int, cy: int, r: int, color: RGB, *, fill: bool = True, thickness: int = 1) -> None: ...

    def draw_text(
        self,
        x: int,
        y: int,
        text: str,
        color: RGB,
        *,
        size: int = 18,
        align: str = "left",
    ) -> None: ...

    def measure_text(self, text: str, *, size: int = 18) -> tuple[int, int]: ...

    def draw_image(self, x: int, y: int, img: Any) -> None: ...

    def darken_overlay(self) -> None: ...


@dataclass
class RecordingCanvas:
    """纯 Python 录制画布，供桌面侧单测精确校验几何边界、文本与绘制调用。"""

    width: int = SCREEN_W
    height: int = SCREEN_H
    cleared_color: RGB | None = None
    rects: list[dict[str, Any]] = field(default_factory=list)
    lines: list[dict[str, Any]] = field(default_factory=list)
    circles: list[dict[str, Any]] = field(default_factory=list)
    texts: list[dict[str, Any]] = field(default_factory=list)
    images: list[dict[str, Any]] = field(default_factory=list)
    overlay_count: int = 0

    def reset(self) -> None:
        self.cleared_color = None
        self.rects.clear()
        self.lines.clear()
        self.circles.clear()
        self.texts.clear()
        self.images.clear()
        self.overlay_count = 0

    def clear(self, color: RGB) -> None:
        self.reset()
        self.cleared_color = color

    def draw_rect(
        self,
        x: int,
        y: int,
        w: int,
        h: int,
        color: RGB,
        *,
        fill: bool = True,
        thickness: int = 1,
        radius: int = 0,
    ) -> None:
        self.rects.append(
            {
                "x": int(x),
                "y": int(y),
                "w": int(w),
                "h": int(h),
                "color": color,
                "fill": fill,
                "thickness": thickness,
                "radius": radius,
            }
        )

    def draw_line(self, x1: int, y1: int, x2: int, y2: int, color: RGB, *, thickness: int = 1) -> None:
        self.lines.append(
            {
                "x1": int(x1),
                "y1": int(y1),
                "x2": int(x2),
                "y2": int(y2),
                "color": color,
                "thickness": thickness,
            }
        )

    def draw_circle(self, cx: int, cy: int, r: int, color: RGB, *, fill: bool = True, thickness: int = 1) -> None:
        self.circles.append(
            {
                "cx": int(cx),
                "cy": int(cy),
                "r": int(r),
                "color": color,
                "fill": fill,
                "thickness": thickness,
            }
        )

    def draw_text(
        self,
        x: int,
        y: int,
        text: str,
        color: RGB,
        *,
        size: int = 18,
        align: str = "left",
    ) -> None:
        self.texts.append(
            {
                "x": int(x),
                "y": int(y),
                "text": str(text),
                "color": color,
                "size": int(size),
                "align": align,
            }
        )

    def measure_text(self, text: str, *, size: int = 18) -> tuple[int, int]:
        units = sum(1.0 if ord(ch) > 127 else 0.56 for ch in text)
        return max(1, int(round(units * size))), max(1, int(round(size * 1.1)))

    def draw_image(self, x: int, y: int, img: Any) -> None:
        self.images.append({"x": int(x), "y": int(y), "img": img})

    def darken_overlay(self) -> None:
        self.overlay_count += 1

    def all_text_strings(self) -> list[str]:
        return [item["text"] for item in self.texts]


class MaixCanvas:
    """板端 maix.image 高效原生画布（零 Pillow 开销，实心字形 thickness=-1，自动加载中文字体）。"""

    def __init__(self, width: int = SCREEN_W, height: int = SCREEN_H, *, image_mod: Any = None) -> None:
        if image_mod is None:
            from maix import image as maix_image  # type: ignore[import-not-found]

            image_mod = maix_image
        self._image_mod = image_mod
        self.width = width
        self.height = height
        self._img = self._create_image(width, height)
        self._color_cache: dict[RGB, Any] = {}
        self._font_map: dict[int, str] = {}
        self._has_cjk_font = False
        self._init_fonts()

    def _create_image(self, width: int, height: int) -> Any:
        fmt = getattr(getattr(self._image_mod, "Format", None), "FMT_RGB888", None)
        if fmt is not None:
            try:
                return self._image_mod.Image(width, height, fmt)
            except TypeError:
                pass
        return self._image_mod.Image(width, height)

    def _init_fonts(self) -> None:
        load_font = getattr(self._image_mod, "load_font", None)
        if not callable(load_font):
            return
        font_path = next((p for p in BOARD_FONT_CANDIDATES if p.is_file()), None)
        if font_path is None:
            return
        loaded_names: set[str] = set()
        fonts_fn = getattr(self._image_mod, "fonts", None)
        if callable(fonts_fn):
            try:
                loaded_names = set(fonts_fn())
            except Exception:
                loaded_names = set()
        for size in MAIX_FONT_SIZES:
            name = f"pinea_board_{size}"
            if name in loaded_names:
                self._font_map[size] = name
                self._has_cjk_font = True
                continue
            try:
                res = load_font(name, str(font_path), size=size)
                if isinstance(res, bool):
                    if not res:
                        continue
                elif res is not None and int(res) != 0:
                    continue
                self._font_map[size] = name
                self._has_cjk_font = True
            except Exception:
                continue

    def _color(self, rgb: RGB) -> Any:
        cached = self._color_cache.get(rgb)
        if cached is not None:
            return cached
        col = self._image_mod.Color.from_rgb(int(rgb[0]), int(rgb[1]), int(rgb[2]))
        self._color_cache[rgb] = col
        return col

    def _select_font(self, size: int) -> tuple[str, float]:
        if not self._font_map:
            return "", max(0.8, round(size / 16.0, 2))
        nearest = min(self._font_map.keys(), key=lambda candidate: abs(candidate - size))
        scale = 1.0 if abs(nearest - size) <= 2 else max(0.65, round(size / float(nearest), 2))
        return self._font_map[nearest], scale

    @property
    def image(self) -> Any:
        return self._img

    def clear(self, color: RGB) -> None:
        self._img.draw_rect(0, 0, self.width, self.height, self._color(color), thickness=-1)

    def draw_rect(
        self,
        x: int,
        y: int,
        w: int,
        h: int,
        color: RGB,
        *,
        fill: bool = True,
        thickness: int = 1,
        radius: int = 0,
    ) -> None:
        if w <= 0 or h <= 0:
            return
        col = self._color(color)
        r = max(0, min(int(radius), (w - 1) // 2, (h - 1) // 2))
        if fill:
            if r <= 1:
                self._img.draw_rect(x, y, w, h, col, thickness=-1)
                return
            self._img.draw_rect(x + r, y, w - 2 * r, h, col, thickness=-1)
            self._img.draw_rect(x, y + r, w, h - 2 * r, col, thickness=-1)
            self._img.draw_circle(x + r, y + r, r, col, thickness=-1)
            self._img.draw_circle(x + w - r - 1, y + r, r, col, thickness=-1)
            self._img.draw_circle(x + r, y + h - r - 1, r, col, thickness=-1)
            self._img.draw_circle(x + w - r - 1, y + h - r - 1, r, col, thickness=-1)
        else:
            t = max(1, int(thickness))
            if r <= 1:
                self._img.draw_rect(x, y, w, h, col, thickness=t)
                return
            x2 = x + w - 1
            y2 = y + h - 1
            self._img.draw_line(x + r, y, x2 - r, y, col, thickness=t)
            self._img.draw_line(x + r, y2, x2 - r, y2, col, thickness=t)
            self._img.draw_line(x, y + r, x, y2 - r, col, thickness=t)
            self._img.draw_line(x2, y + r, x2, y2 - r, col, thickness=t)
            steps = max(3, min(8, r // 2))
            corners = (
                (x + r, y + r, math.pi, 1.5 * math.pi),
                (x2 - r, y + r, 1.5 * math.pi, 2.0 * math.pi),
                (x2 - r, y2 - r, 0.0, 0.5 * math.pi),
                (x + r, y2 - r, 0.5 * math.pi, math.pi),
            )
            for cx, cy, start_a, end_a in corners:
                prev_px = int(round(cx + math.cos(start_a) * r))
                prev_py = int(round(cy + math.sin(start_a) * r))
                for step_idx in range(1, steps + 1):
                    angle = start_a + (end_a - start_a) * (step_idx / float(steps))
                    px = int(round(cx + math.cos(angle) * r))
                    py = int(round(cy + math.sin(angle) * r))
                    self._img.draw_line(prev_px, prev_py, px, py, col, thickness=t)
                    prev_px, prev_py = px, py

    def draw_line(self, x1: int, y1: int, x2: int, y2: int, color: RGB, *, thickness: int = 1) -> None:
        self._img.draw_line(int(x1), int(y1), int(x2), int(y2), self._color(color), thickness=max(1, int(thickness)))

    def draw_circle(self, cx: int, cy: int, r: int, color: RGB, *, fill: bool = True, thickness: int = 1) -> None:
        if r <= 0:
            return
        t = -1 if fill else max(1, int(thickness))
        self._img.draw_circle(int(cx), int(cy), int(r), self._color(color), thickness=t)

    def measure_text(self, text: str, *, size: int = 18) -> tuple[int, int]:
        if not text:
            return 0, size
        font_name, scale = self._select_font(size)
        string_size = getattr(self._image_mod, "string_size", None)
        if callable(string_size):
            try:
                sz = string_size(text, scale=scale, thickness=-1, font=font_name)
                if hasattr(sz, "width") and hasattr(sz, "height"):
                    return int(sz.width()), int(sz.height())
                if isinstance(sz, (tuple, list)) and len(sz) >= 2:
                    return int(sz[0]), int(sz[1])
            except Exception:
                pass
        units = sum(1.0 if ord(ch) > 127 else 0.56 for ch in text)
        return max(1, int(round(units * size))), max(1, int(round(size * 1.1)))

    def _draw_lightning_glyph(self, x: int, y: int, h: int, color: RGB) -> None:
        mid_y = y + h // 2
        self.draw_line(x + 6, y + 1, x + 1, mid_y, color, thickness=2)
        self.draw_line(x + 1, mid_y, x + 7, mid_y, color, thickness=2)
        self.draw_line(x + 7, mid_y, x + 2, y + h - 1, color, thickness=2)

    def draw_text(
        self,
        x: int,
        y: int,
        text: str,
        color: RGB,
        *,
        size: int = 18,
        align: str = "left",
    ) -> None:
        if not text:
            return
        has_bolt = "⚡" in text
        render_text = text.replace("⚡", "") if has_bolt else text
        if not self._has_cjk_font:
            render_text = (
                render_text.replace("↑", "^")
                .replace("↓", "v")
                .replace("·", "-")
                .replace("°", "")
                .replace("…", "...")
            )
            render_text = "".join(ch if 32 <= ord(ch) < 127 else "?" for ch in render_text)

        font_name, scale = self._select_font(size)
        tw, th = self.measure_text(render_text, size=size)
        extra_w = 10 if has_bolt else 0
        total_w = tw + extra_w
        if align == "center":
            draw_x = int(x - total_w // 2)
        elif align == "right":
            draw_x = int(x - total_w)
        else:
            draw_x = int(x)
        draw_y = int(y)

        col = self._color(color)
        try:
            self._img.draw_string(draw_x, draw_y, render_text, col, scale=scale, thickness=-1, font=font_name)
        except TypeError:
            self._img.draw_string(draw_x, draw_y, render_text, col, scale=scale)
        if has_bolt:
            self._draw_lightning_glyph(draw_x + tw + 2, draw_y + 2, max(12, th - 4), COLOR_AMBER)

    def draw_image(self, x: int, y: int, img: Any) -> None:
        if img is not None:
            self._img.draw_image(int(x), int(y), img)

    def darken_overlay(self) -> None:
        self._img.draw_rect(0, 0, self.width, self.height, self._color(COLOR_SCRIM), thickness=-1)


def draw_card(
    canvas: DrawCanvas,
    rect: Rect,
    *,
    bg: RGB = COLOR_CARD,
    border: RGB = COLOR_BORDER,
    radius: int = 12,
) -> None:
    """绘制深色圆角卡片容器。"""
    canvas.draw_rect(rect.x, rect.y, rect.w, rect.h, bg, fill=True, radius=radius)
    canvas.draw_rect(rect.x, rect.y, rect.w, rect.h, border, fill=False, thickness=1, radius=radius)


def draw_progress_bar(
    canvas: DrawCanvas,
    rect: Rect,
    percent: float,
    color: RGB,
    *,
    track: RGB = COLOR_TRACK,
    radius: int = 6,
) -> None:
    """绘制圆角进度条。"""
    canvas.draw_rect(rect.x, rect.y, rect.w, rect.h, track, fill=True, radius=radius)
    clamped = max(0.0, min(100.0, float(percent)))
    fill_w = int(round(rect.w * (clamped / 100.0)))
    if fill_w > 0:
        fill_w = max(min(rect.h, rect.w), fill_w) if clamped >= 1.0 else fill_w
        canvas.draw_rect(rect.x, rect.y, min(rect.w, fill_w), rect.h, color, fill=True, radius=radius)


def draw_gear_icon(canvas: DrawCanvas, cx: int, cy: int, color: RGB = COLOR_MUTED) -> None:
    """绘制设置齿轮矢量图标，避免依赖字体缺字。"""
    outer_r = 8
    inner_r = 4
    tooth_r = 11
    for i in range(8):
        angle = i * (math.pi / 4.0)
        x1 = int(round(cx + math.cos(angle) * (outer_r - 1)))
        y1 = int(round(cy + math.sin(angle) * (outer_r - 1)))
        x2 = int(round(cx + math.cos(angle) * tooth_r))
        y2 = int(round(cy + math.sin(angle) * tooth_r))
        canvas.draw_line(x1, y1, x2, y2, color, thickness=2)
    canvas.draw_circle(cx, cy, outer_r, color, fill=False, thickness=2)
    canvas.draw_circle(cx, cy, inner_r, color, fill=False, thickness=2)


def _draw_square_marker(canvas: DrawCanvas, box: Rect, cx: int, cy: int, *, size: int, color: RGB) -> None:
    """在边界框内绘制实心方形数据点，避免溢出图表区域。"""
    half = size // 2
    x = max(box.x, min(box.right - size, cx - half))
    y = max(box.y, min(box.bottom - size, cy - half))
    canvas.draw_rect(x, y, size, size, color, fill=True, radius=0)


def draw_sparkline(
    canvas: DrawCanvas,
    box: Rect,
    series: Sequence[tuple[Sequence[float | int | None], RGB]],
    *,
    max_value: float,
    right_label: str = "",
) -> None:
    """在指定边界框内绘制 1~2 条历史折线（直线 + 方形数据点，支持 None 空缺与孤立点）。"""
    pad_x = 6
    pad_y = 6
    inner_w = max(1, box.w - pad_x * 2)
    inner_h = max(1, box.h - pad_y * 2)
    ceiling = max(float(max_value), 1.0)

    mid_y = box.y + pad_y + inner_h // 2
    base_y = box.bottom - pad_y
    canvas.draw_line(box.x + pad_x, mid_y, box.right - pad_x, mid_y, COLOR_TRACK, thickness=1)
    canvas.draw_line(box.x + pad_x, base_y, box.right - pad_x, base_y, COLOR_TRACK, thickness=1)

    for values, color in series:
        count = len(values)
        if count == 0:
            continue

        segments: list[list[tuple[int, int]]] = []
        current_seg: list[tuple[int, int]] = []
        for idx, raw_val in enumerate(values):
            if raw_val is None:
                if current_seg:
                    segments.append(current_seg)
                    current_seg = []
                continue
            val = float(raw_val)
            if math.isnan(val) or math.isinf(val):
                if current_seg:
                    segments.append(current_seg)
                    current_seg = []
                continue
            if count == 1:
                px = box.right - pad_x
            else:
                px = box.x + pad_x + int(round((idx / float(count - 1)) * inner_w))
            ratio = max(0.0, min(1.0, val / ceiling))
            py = base_y - int(round(ratio * inner_h))
            current_seg.append((px, py))
        if current_seg:
            segments.append(current_seg)

        step_px = float(inner_w) / float(count - 1) if count > 1 else float(inner_w)
        dot_stride = 1 if step_px >= 6.0 else max(1, int(math.ceil(6.0 / max(step_px, 0.1))))

        for seg in segments:
            if len(seg) == 1:
                px, py = seg[0]
                _draw_square_marker(canvas, box, px, py, size=5, color=color)
                continue

            for i in range(len(seg) - 1):
                canvas.draw_line(seg[i][0], seg[i][1], seg[i + 1][0], seg[i + 1][1], color, thickness=2)

            if dot_stride == 1:
                marker_indices: Sequence[int] = range(len(seg))
            else:
                min_idx = min(range(len(seg)), key=lambda i: seg[i][1])
                max_idx = max(range(len(seg)), key=lambda i: seg[i][1])
                selected = {0, len(seg) - 1, min_idx, max_idx}
                selected.update(range(0, len(seg), dot_stride))
                marker_indices = sorted(selected)

            for i in marker_indices:
                px, py = seg[i]
                _draw_square_marker(canvas, box, px, py, size=4, color=color)

    if right_label:
        canvas.draw_text(box.right - 6, box.y + 2, right_label, COLOR_MUTED, size=14, align="right")
