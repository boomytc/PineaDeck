"""Pinea Deck 2.4″ 640×480 深色 Bento 副屏布局、格式化、触控与绘制引擎。

本模块与 Maix 硬件解耦：
- 板端使用 MaixCanvas（基于 maix.image，优先加载 SourceHanSansCN-Regular.otf）；
- 桌面单测使用 RecordingCanvas（纯 Python 零三方依赖），可精确断言坐标不越界、无重叠与交互状态。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
import math
from pathlib import Path
from typing import Any, Protocol

from deck_client import DeckSnapshot

RGB = tuple[int, int, int]

# 2.4″ IPS 屏物理分辨率（48.8 × 36.6 mm，333 PPI）
SCREEN_W = 640
SCREEN_H = 480
TOP_BAR_H = 48

# 深色磨砂 Bento 配色体系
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

WEEKDAY_ZH: tuple[str, ...] = ("周一", "周二", "周三", "周四", "周五", "周六", "周日")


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


# 顶栏与触控热区真源
TOP_BAR_RECT = Rect(0, 0, SCREEN_W, TOP_BAR_H)
SETTINGS_BTN_RECT = Rect(SCREEN_W - 52, 0, 52, TOP_BAR_H)  # 52×48
TOP_BAR_TOGGLE_RECT = Rect(0, 0, SCREEN_W - 52, TOP_BAR_H)

# 视图 A：Bento 2×2 等大卡片（每张 304×198，间距 12px）
CARD_GAP = 12
CARD_MARGIN_X = 10
CARD_W = 304
CARD_H = 198
CARD_CPU = Rect(CARD_MARGIN_X, TOP_BAR_H + CARD_GAP, CARD_W, CARD_H)
CARD_MEM = Rect(CARD_MARGIN_X + CARD_W + CARD_GAP, TOP_BAR_H + CARD_GAP, CARD_W, CARD_H)
CARD_NET = Rect(CARD_MARGIN_X, TOP_BAR_H + CARD_GAP * 2 + CARD_H, CARD_W, CARD_H)
CARD_AUX = Rect(CARD_MARGIN_X + CARD_W + CARD_GAP, TOP_BAR_H + CARD_GAP * 2 + CARD_H, CARD_W, CARD_H)
BENTO_CARDS: tuple[Rect, ...] = (CARD_CPU, CARD_MEM, CARD_NET, CARD_AUX)

# 视图 B：极简大时钟桌摆
CLOCK_MAIN_CARD = Rect(16, TOP_BAR_H + 16, SCREEN_W - 32, 286)
CLOCK_METRICS_CARD = Rect(16, TOP_BAR_H + 314, SCREEN_W - 32, 106)

# 离线/未配置深色卡片
OFFLINE_CARD_RECT = Rect(40, TOP_BAR_H + 32, SCREEN_W - 80, 360)
OFFLINE_SCAN_BTN_RECT = Rect(190, TOP_BAR_H + 308, 260, 54)

# 设置遮罩模态框与 3 个大按钮
SETTINGS_MODAL_RECT = Rect(120, 72, 400, 340)
BTN_SCAN_QR = Rect(160, 162, 320, 58)
BTN_EXIT_DESKTOP = Rect(160, 236, 320, 58)
BTN_CLOSE_MENU = Rect(160, 310, 320, 58)
SETTINGS_BUTTONS: tuple[Rect, ...] = (BTN_SCAN_QR, BTN_EXIT_DESKTOP, BTN_CLOSE_MENU)

# 扫码取景框与取消热区
QR_VIEW_RECT = Rect(160, 74, 320, 240)
BTN_QR_CANCEL_TOP = Rect(SCREEN_W - 114, 6, 104, 36)
BTN_QR_CANCEL_BOTTOM = Rect(210, 406, 220, 54)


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
    """纯 Python 录制画布，供 Mac 侧单测精确校验几何边界、文本与绘制调用。"""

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
    """板端 maix.image 高效原生画布（零 Pillow 开销，优先加载 SourceHanSansCN 字体）。"""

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
            name = f"pinea_deck_{size}"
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
            # 绘制圆角边框：4 条缩进直线边 + 4 段平滑四分之一圆角折线，杜绝直角外溢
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
        """矢量绘制充电闪电图标，防止中文字体缺 Emoji 出现方块。"""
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
            # 缺失中文字体时用 ASCII 安全字符，防止默认点阵字体产生方框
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


# ---------- 阈值配色与纯文本格式化工具（零除安全） ----------


def threshold_color(percent: float) -> RGB:
    """通用资源占用阈值配色：绿 < 60% <= 黄 < 85% <= 红。"""
    if math.isnan(percent) or math.isinf(percent):
        return COLOR_MUTED
    if percent >= 85.0:
        return COLOR_RED
    if percent >= 60.0:
        return COLOR_AMBER
    return COLOR_GREEN


def temp_color(celsius: float) -> RGB:
    """温度阈值配色：绿 < 65°C <= 黄 < 82°C <= 红。"""
    if math.isnan(celsius) or math.isinf(celsius):
        return COLOR_MUTED
    if celsius >= 82.0:
        return COLOR_RED
    if celsius >= 65.0:
        return COLOR_AMBER
    return COLOR_GREEN


def truncate_text(text: str, max_chars: int) -> str:
    if max_chars <= 0:
        return ""
    if len(text) <= max_chars:
        return text
    if max_chars == 1:
        return "…"
    return text[: max_chars - 1] + "…"


def fit_text_width(canvas: DrawCanvas, text: str, *, size: int, max_width: int) -> str:
    """按画布实测像素宽度裁剪文本并追加省略号，防止 CJK 宽字符越界重叠。"""
    if not text or max_width <= 0:
        return ""
    if canvas.measure_text(text, size=size)[0] <= max_width:
        return text
    ellipsis = "…"
    if canvas.measure_text(ellipsis, size=size)[0] > max_width:
        return ""
    lo, hi = 0, len(text)
    best = ellipsis
    while lo <= hi:
        mid = (lo + hi) // 2
        candidate = text[:mid] + ellipsis
        if canvas.measure_text(candidate, size=size)[0] <= max_width:
            best = candidate
            lo = mid + 1
        else:
            hi = mid - 1
    return best


def format_percent(value: float, *, decimals: int = 1) -> str:
    if math.isnan(value) or math.isinf(value):
        return "0%"
    clamped = max(0.0, min(100.0, float(value)))
    if decimals <= 0:
        return f"{int(round(clamped))}%"
    return f"{clamped:.{decimals}f}%"


def format_gb_pair(used_bytes: float, total_bytes: float) -> str:
    gb = 1024.0 ** 3
    used_gb = max(0.0, float(used_bytes)) / gb
    total_gb = max(0.0, float(total_bytes)) / gb
    return f"{used_gb:.1f} / {total_gb:.1f} GB"


def format_storage_size(num_bytes: float) -> str:
    val = max(0.0, float(num_bytes))
    tb = 1024.0 ** 4
    gb = 1024.0 ** 3
    mb = 1024.0 ** 2
    if val >= tb:
        return f"{val / tb:.2f} TB"
    if val >= gb:
        return f"{val / gb:.1f} GB"
    if val >= mb:
        return f"{val / mb:.0f} MB"
    return f"{val / 1024.0:.0f} KB"


def format_speed(bytes_per_sec: float) -> str:
    val = max(0.0, float(bytes_per_sec))
    if val < 1024.0:
        return f"{int(round(val))} B/s"
    kb = val / 1024.0
    if kb < 1024.0:
        return f"{kb:.1f} KB/s" if kb < 100.0 else f"{kb:.0f} KB/s"
    mb = kb / 1024.0
    if mb < 1024.0:
        return f"{mb:.2f} MB/s" if mb < 10.0 else f"{mb:.1f} MB/s"
    gb = mb / 1024.0
    return f"{gb:.2f} GB/s"


def format_short_speed(bytes_per_sec: float) -> str:
    val = max(0.0, float(bytes_per_sec))
    if val < 1024.0:
        return f"{int(round(val))}B"
    kb = val / 1024.0
    if kb < 1024.0:
        return f"{kb:.0f}K"
    mb = kb / 1024.0
    if mb < 1024.0:
        return f"{mb:.1f}M" if mb < 10.0 else f"{mb:.0f}M"
    return f"{mb / 1024.0:.1f}G"


def format_battery(battery: dict[str, Any] | None) -> tuple[str, RGB]:
    """返回顶栏电池标签（如 '41%⚡'）与推荐配色。"""
    if not isinstance(battery, dict) or not battery.get("present"):
        return "", COLOR_MUTED
    pct_raw = battery.get("percent")
    if pct_raw is None:
        return "", COLOR_MUTED
    pct = max(0, min(100, int(round(float(pct_raw)))))
    plugged = bool(battery.get("plugged"))
    label = f"{pct}%⚡" if plugged else f"{pct}%"
    if plugged:
        return label, COLOR_GREEN
    if pct <= 20:
        return label, COLOR_RED
    if pct <= 40:
        return label, COLOR_AMBER
    return label, COLOR_TEXT


def format_load(load: list[float] | tuple[float, ...] | None) -> str:
    if not load:
        return "-- · -- · --"
    padded = [f"{float(load[i]):.2f}" if i < len(load) else "--" for i in range(3)]
    return " · ".join(padded)


def format_vram(mem_used: float, mem_total: float) -> str:
    """兼容字节与 MiB 两种 GPU 显存单位，防零除。"""
    if mem_total <= 0:
        return "VRAM --"
    if mem_total >= 10_000_000:
        used_gb = max(0.0, mem_used) / (1024.0 ** 3)
        total_gb = mem_total / (1024.0 ** 3)
    else:
        used_gb = max(0.0, mem_used) / 1024.0
        total_gb = mem_total / 1024.0
    return f"VRAM {used_gb:.1f} / {total_gb:.1f} GB"


def select_aux_mode(data: dict[str, Any] | None) -> str:
    """右下第 4 卡片自适应判定：有 CPU 温度或 GPU 返回 'temp_gpu'，否则 'disk_load'。"""
    if not isinstance(data, dict):
        return "disk_load"
    temp_cpu = (data.get("temp") or {}).get("cpu") or []
    gpu_list = data.get("gpu") or []
    if len(temp_cpu) > 0 or len(gpu_list) > 0:
        return "temp_gpu"
    return "disk_load"


# ---------- 基础 UI 图元绘制 ----------


def _draw_card(
    canvas: DrawCanvas,
    rect: Rect,
    *,
    fill: RGB = COLOR_CARD,
    border: RGB = COLOR_BORDER,
    radius: int = 10,
) -> None:
    canvas.draw_rect(rect.x, rect.y, rect.w, rect.h, fill, fill=True, radius=radius)
    canvas.draw_rect(rect.x, rect.y, rect.w, rect.h, border, fill=False, thickness=1, radius=radius)


def _draw_progress_bar(
    canvas: DrawCanvas,
    x: int,
    y: int,
    w: int,
    h: int,
    percent: float,
    color: RGB,
    *,
    track: RGB = COLOR_TRACK,
) -> None:
    canvas.draw_rect(x, y, w, h, track, fill=True, radius=min(4, h // 2))
    clamped = max(0.0, min(100.0, float(percent)))
    fill_w = int(round(w * (clamped / 100.0)))
    if fill_w > 0:
        canvas.draw_rect(x, y, max(2, min(w, fill_w)), h, color, fill=True, radius=min(4, h // 2))


def _draw_gear_icon(canvas: DrawCanvas, cx: int, cy: int, color: RGB) -> None:
    """矢量绘制 8 齿齿轮图标，避免依赖字体符号。"""
    outer_r = 9
    inner_r = 4
    tooth_len = 3
    for i in range(8):
        angle = i * (math.pi / 4.0)
        x1 = int(round(cx + math.cos(angle) * (outer_r - 1)))
        y1 = int(round(cy + math.sin(angle) * (outer_r - 1)))
        x2 = int(round(cx + math.cos(angle) * (outer_r + tooth_len)))
        y2 = int(round(cy + math.sin(angle) * (outer_r + tooth_len)))
        canvas.draw_line(x1, y1, x2, y2, color, thickness=2)
    canvas.draw_circle(cx, cy, outer_r, color, fill=False, thickness=2)
    canvas.draw_circle(cx, cy, inner_r, color, fill=False, thickness=2)


def _draw_sparkline(
    canvas: DrawCanvas,
    box: Rect,
    series: list[tuple[tuple[float, ...] | tuple[int, ...], RGB]],
    *,
    max_value: float,
    max_label: str = "",
) -> None:
    canvas.draw_rect(box.x, box.y, box.w, box.h, COLOR_BG, fill=True, radius=6)
    canvas.draw_rect(box.x, box.y, box.w, box.h, COLOR_BORDER, fill=False, thickness=1, radius=6)

    pad_x = 6
    pad_y = 6
    inner_w = max(1, box.w - pad_x * 2)
    inner_h = max(1, box.h - pad_y * 2)
    safe_max = max(1e-6, float(max_value))

    # 中位参考虚线（单条极淡基线）
    mid_y = box.y + pad_y + inner_h // 2
    canvas.draw_line(box.x + pad_x, mid_y, box.right - pad_x, mid_y, COLOR_TRACK, thickness=1)

    for values, color in series:
        n = len(values)
        if n == 0:
            continue
        if n == 1:
            ratio = max(0.0, min(1.0, float(values[0]) / safe_max))
            py = int(round(box.bottom - pad_y - ratio * inner_h))
            canvas.draw_line(box.x + pad_x, py, box.right - pad_x, py, color, thickness=2)
            continue
        pts: list[tuple[int, int]] = []
        denom = max(1, n - 1)
        for idx, val in enumerate(values):
            px = int(round(box.x + pad_x + (idx / float(denom)) * inner_w))
            ratio = max(0.0, min(1.0, float(val) / safe_max))
            py = int(round(box.bottom - pad_y - ratio * inner_h))
            pts.append((px, py))
        for i in range(len(pts) - 1):
            canvas.draw_line(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], color, thickness=2)

    if max_label:
        canvas.draw_text(box.right - 6, box.y + 3, max_label, COLOR_MUTED, size=12, align="right")


# ---------- 核心状态与渲染器 ----------


class DeckUI:
    """Pinea Deck 640×480 状态管理、触控命中判定与全视图渲染器。"""

    def __init__(self) -> None:
        self.overlay: str = "none"  # "none" | "settings" | "qr_scan"
        self.qr_status_text: str = "请对准 http:// 地址二维码"
        self.qr_status_color: RGB = COLOR_TEXT
        self.qr_has_error: bool = False

    def open_settings(self) -> None:
        self.overlay = "settings"

    def close_overlay(self) -> None:
        self.overlay = "none"

    def open_qr_scan(self) -> None:
        self.overlay = "qr_scan"
        self.qr_status_text = "请对准 http:// 地址二维码"
        self.qr_status_color = COLOR_TEXT
        self.qr_has_error = False

    def set_qr_feedback(self, message: str, *, is_error: bool = False, is_success: bool = False) -> None:
        self.qr_status_text = message
        self.qr_has_error = bool(is_error)
        if is_success:
            self.qr_status_color = COLOR_GREEN
        elif is_error:
            self.qr_status_color = COLOR_AMBER
        else:
            self.qr_status_color = COLOR_TEXT

    def handle_func_short_press(self) -> str:
        """处理 Func 短按：扫码中则取消扫码，设置中则关闭，主界面则打开设置。"""
        if self.overlay == "qr_scan":
            self.overlay = "none"
            return "cancel_qr_scan"
        if self.overlay == "settings":
            self.overlay = "none"
            return "close_settings"
        self.overlay = "settings"
        return "open_settings"

    def handle_touch(self, x: int, y: int, snapshot: DeckSnapshot) -> str:
        """根据当前视图与遮罩状态，返回触控动作标识符。"""
        if self.overlay == "qr_scan":
            if BTN_QR_CANCEL_TOP.contains(x, y) or BTN_QR_CANCEL_BOTTOM.contains(x, y):
                self.overlay = "none"
                return "cancel_qr_scan"
            return "none"

        if self.overlay == "settings":
            if BTN_SCAN_QR.contains(x, y):
                self.open_qr_scan()
                return "start_qr_scan"
            if BTN_EXIT_DESKTOP.contains(x, y):
                return "exit_app"
            if BTN_CLOSE_MENU.contains(x, y) or not SETTINGS_MODAL_RECT.contains(x, y):
                self.overlay = "none"
                return "close_settings"
            return "none"

        # 普通监控态（overlay == "none"）
        if SETTINGS_BTN_RECT.contains(x, y):
            self.overlay = "settings"
            return "open_settings"
        if TOP_BAR_TOGGLE_RECT.contains(x, y):
            return "toggle_view"

        if snapshot.view_mode == "bento":
            if not snapshot.connected:
                if OFFLINE_SCAN_BTN_RECT.contains(x, y):
                    self.open_qr_scan()
                    return "start_qr_scan"
                return "none"
            if CARD_NET.contains(x, y):
                return "cycle_nic"
        return "none"

    def render(
        self,
        canvas: DrawCanvas,
        snapshot: DeckSnapshot,
        *,
        now: datetime | None = None,
        qr_frame: Any = None,
    ) -> None:
        """将当前完整画面渲染到目标画布。"""
        current_dt = now or datetime.now()
        canvas.clear(COLOR_BG)

        if self.overlay == "qr_scan":
            self._render_qr_scan(canvas, qr_frame)
            return

        self._render_top_bar(canvas, snapshot, current_dt)
        if snapshot.view_mode == "clock":
            self._render_clock_view(canvas, snapshot, current_dt)
        elif not snapshot.connected or snapshot.data is None:
            self._render_offline_card(canvas, snapshot)
        else:
            self._render_bento_view(canvas, snapshot)

        if self.overlay == "settings":
            self._render_settings_overlay(canvas, snapshot)

    # ---------- 顶栏 ----------

    def _render_top_bar(self, canvas: DrawCanvas, snapshot: DeckSnapshot, now: datetime) -> None:
        canvas.draw_rect(TOP_BAR_RECT.x, TOP_BAR_RECT.y, TOP_BAR_RECT.w, TOP_BAR_RECT.h, COLOR_TOP_BAR, fill=True)
        canvas.draw_line(0, TOP_BAR_H - 1, SCREEN_W, TOP_BAR_H - 1, COLOR_BORDER, thickness=1)

        if snapshot.status == "online" and snapshot.connected:
            dot_color = COLOR_GREEN
            host_label = (snapshot.data or {}).get("host") or "Online"
        elif snapshot.status == "connecting":
            dot_color = COLOR_AMBER
            host_label = "连接中"
        elif snapshot.status == "unconfigured":
            dot_color = COLOR_MUTED
            host_label = "未配置"
        else:
            dot_color = COLOR_RED
            host_label = "已断开"

        canvas.draw_circle(20, TOP_BAR_H // 2, 5, dot_color, fill=True)
        time_str = now.strftime("%m-%d %H:%M:%S")
        clock_w, _ = canvas.measure_text(time_str, size=20)
        clock_left = 312 - clock_w // 2
        host_max_w = min(210, max(60, clock_left - 34 - 8))
        host_display = fit_text_width(canvas, str(host_label), size=18, max_width=host_max_w)
        canvas.draw_text(34, 14, host_display, COLOR_TEXT, size=18, align="left")
        canvas.draw_text(312, 13, time_str, COLOR_TEXT, size=20, align="center")

        battery = (snapshot.data or {}).get("battery") if snapshot.connected else None
        bat_text, bat_color = format_battery(battery)
        if bat_text:
            canvas.draw_text(SETTINGS_BTN_RECT.x - 10, 14, bat_text, bat_color, size=18, align="right")
        else:
            mode_tag = "CLOCK" if snapshot.view_mode == "clock" else "BENTO"
            canvas.draw_text(SETTINGS_BTN_RECT.x - 10, 15, mode_tag, COLOR_MUTED, size=15, align="right")

        gear_color = COLOR_CYAN if self.overlay == "settings" else COLOR_MUTED
        _draw_gear_icon(canvas, SETTINGS_BTN_RECT.cx, SETTINGS_BTN_RECT.cy, gear_color)

    # ---------- 视图 A：Bento 2×2 ----------

    def _render_bento_view(self, canvas: DrawCanvas, snapshot: DeckSnapshot) -> None:
        assert snapshot.data is not None
        self._render_cpu_card(canvas, CARD_CPU, snapshot)
        self._render_mem_card(canvas, CARD_MEM, snapshot.data)
        self._render_net_card(canvas, CARD_NET, snapshot)
        self._render_aux_card(canvas, CARD_AUX, snapshot.data)

    def _render_cpu_card(self, canvas: DrawCanvas, rect: Rect, snapshot: DeckSnapshot) -> None:
        _draw_card(canvas, rect)
        cpu = (snapshot.data or {}).get("cpu") or {}
        pct = float(cpu.get("percent", 0.0))
        cores: list[float] = list(cpu.get("cores") or [])
        core_count = int(cpu.get("core_count") or len(cores))

        pad = 14
        inner_w = rect.w - pad * 2
        canvas.draw_text(rect.x + pad, rect.y + 10, "CPU", COLOR_MUTED, size=15, align="left")
        if core_count > 0:
            canvas.draw_text(rect.right - pad, rect.y + 10, f"{core_count}C", COLOR_MUTED, size=15, align="right")

        canvas.draw_text(
            rect.x + pad,
            rect.y + 30,
            format_percent(pct, decimals=1),
            threshold_color(pct),
            size=38,
            align="left",
        )

        # 全逻辑核等宽迷你柱状图（带满高深色底槽）
        bars_y = rect.y + 82
        bars_h = 44
        if cores:
            display_cores = cores
            if len(display_cores) > 32:
                step = len(display_cores) / 32.0
                display_cores = [
                    max(display_cores[int(i * step) : max(int(i * step) + 1, int((i + 1) * step))])
                    for i in range(32)
                ]
            n = len(display_cores)
            gap = 3 if n <= 20 else 2
            bar_w = max(4, (inner_w - gap * (n - 1)) // n)
            total_w = n * bar_w + (n - 1) * gap
            start_x = rect.x + pad + max(0, (inner_w - total_w) // 2)
            for idx, core_val in enumerate(display_cores):
                bx = start_x + idx * (bar_w + gap)
                canvas.draw_rect(bx, bars_y, bar_w, bars_h, COLOR_TRACK, fill=True, radius=2)
                clamped = max(0.0, min(100.0, float(core_val)))
                fh = int(round(bars_h * (clamped / 100.0)))
                if fh > 0:
                    fh = max(2, min(bars_h, fh))
                    canvas.draw_rect(
                        bx,
                        bars_y + (bars_h - fh),
                        bar_w,
                        fh,
                        threshold_color(clamped),
                        fill=True,
                        radius=2,
                    )
        else:
            _draw_progress_bar(canvas, rect.x + pad, bars_y + 14, inner_w, 16, pct, threshold_color(pct))

        # 底部 30s 趋势折线图
        spark_rect = Rect(rect.x + pad, rect.y + 136, inner_w, 48)
        _draw_sparkline(
            canvas,
            spark_rect,
            [(snapshot.cpu_history, threshold_color(pct))],
            max_value=100.0,
            max_label="30s",
        )

    def _render_mem_card(self, canvas: DrawCanvas, rect: Rect, data: dict[str, Any]) -> None:
        _draw_card(canvas, rect)
        mem = data.get("mem") or {}
        used = float(mem.get("used", 0))
        total = float(mem.get("total", 0))
        pct = float(mem.get("percent", 0.0))
        swap_used = float(mem.get("swap_used", 0))
        swap_total = float(mem.get("swap_total", 0))
        swap_pct = float(mem.get("swap_percent", 0.0))

        pad = 14
        inner_w = rect.w - pad * 2
        canvas.draw_text(rect.x + pad, rect.y + 10, "MEMORY", COLOR_MUTED, size=15, align="left")
        canvas.draw_text(rect.right - pad, rect.y + 10, "RAM", COLOR_MUTED, size=15, align="right")

        canvas.draw_text(
            rect.x + pad,
            rect.y + 30,
            format_percent(pct, decimals=1),
            threshold_color(pct),
            size=38,
            align="left",
        )

        _draw_progress_bar(canvas, rect.x + pad, rect.y + 84, inner_w, 18, pct, threshold_color(pct))
        canvas.draw_text(rect.x + pad, rect.y + 110, format_gb_pair(used, total), COLOR_TEXT, size=19, align="left")

        # 底部紧凑 Swap 副条
        swap_y = rect.y + 146
        canvas.draw_text(rect.x + pad, swap_y, "SWAP", COLOR_MUTED, size=14, align="left")
        if swap_total > 0:
            swap_info = f"{format_gb_pair(swap_used, swap_total)} ({int(round(swap_pct))}%)"
        else:
            swap_info = "未启用"
        canvas.draw_text(rect.right - pad, swap_y, swap_info, COLOR_MUTED, size=14, align="right")
        _draw_progress_bar(
            canvas,
            rect.x + pad,
            rect.y + 170,
            inner_w,
            10,
            swap_pct if swap_total > 0 else 0.0,
            COLOR_CYAN if swap_pct < 60.0 else threshold_color(swap_pct),
        )

    def _render_net_card(self, canvas: DrawCanvas, rect: Rect, snapshot: DeckSnapshot) -> None:
        _draw_card(canvas, rect)
        net = (snapshot.data or {}).get("net") or {}
        ifaces = net.get("interfaces") or {}
        nic = snapshot.active_nic
        info = ifaces.get(nic) or {}
        rx = int(info.get("speed_rx", 0))
        tx = int(info.get("speed_tx", 0))

        pad = 14
        inner_w = rect.w - pad * 2
        title = f"NET · {truncate_text(nic, 10)}" if nic else "NETWORK"
        canvas.draw_text(rect.x + pad, rect.y + 10, title, COLOR_MUTED, size=15, align="left")

        if len(snapshot.available_nics) > 1:
            try:
                cur_idx = snapshot.available_nics.index(nic) + 1
            except ValueError:
                cur_idx = 1
            badge_text = f"切 {cur_idx}/{len(snapshot.available_nics)}"
            badge_w = 56
            badge_rect = Rect(rect.right - pad - badge_w, rect.y + 7, badge_w, 22)
            canvas.draw_rect(badge_rect.x, badge_rect.y, badge_rect.w, badge_rect.h, COLOR_CYAN_BG, fill=True, radius=6)
            canvas.draw_text(badge_rect.cx, badge_rect.y + 3, badge_text, COLOR_CYAN, size=13, align="center")

        canvas.draw_text(rect.x + pad, rect.y + 38, f"↑ {format_speed(tx)}", COLOR_CYAN, size=26, align="left")
        canvas.draw_text(rect.x + pad, rect.y + 74, f"↓ {format_speed(rx)}", COLOR_GREEN, size=26, align="left")

        peak = max(
            1024,
            max(snapshot.net_rx_history, default=0),
            max(snapshot.net_tx_history, default=0),
            rx,
            tx,
        )
        spark_rect = Rect(rect.x + pad, rect.y + 116, inner_w, 68)
        _draw_sparkline(
            canvas,
            spark_rect,
            [
                (snapshot.net_tx_history, COLOR_CYAN),
                (snapshot.net_rx_history, COLOR_GREEN),
            ],
            max_value=float(peak),
            max_label=format_short_speed(peak),
        )

    def _render_aux_card(self, canvas: DrawCanvas, rect: Rect, data: dict[str, Any]) -> None:
        _draw_card(canvas, rect)
        if select_aux_mode(data) == "temp_gpu":
            self._render_temp_gpu_card(canvas, rect, data)
        else:
            self._render_disk_load_card(canvas, rect, data)

    def _render_temp_gpu_card(self, canvas: DrawCanvas, rect: Rect, data: dict[str, Any]) -> None:
        pad = 14
        inner_w = rect.w - pad * 2
        cpu_temps: list[float] = list((data.get("temp") or {}).get("cpu") or [])
        gpus: list[dict[str, Any]] = list(data.get("gpu") or [])
        gpu = gpus[0] if gpus else None

        canvas.draw_text(rect.x + pad, rect.y + 10, "TEMP & GPU", COLOR_MUTED, size=15, align="left")
        right_tag = truncate_text(str(gpu.get("name", "GPU")), 12) if gpu else "CPU"
        canvas.draw_text(rect.right - pad, rect.y + 10, right_tag, COLOR_MUTED, size=14, align="right")

        if cpu_temps and gpu:
            max_temp = max(cpu_temps)
            canvas.draw_text(rect.x + pad, rect.y + 34, f"{max_temp:.0f}°C", temp_color(max_temp), size=34, align="left")
            canvas.draw_text(rect.right - pad, rect.y + 44, "CPU 温度", COLOR_MUTED, size=15, align="right")
            _draw_progress_bar(canvas, rect.x + pad, rect.y + 80, inner_w, 10, min(100.0, max_temp), temp_color(max_temp))

            gpu_load = float(gpu.get("load", 0.0))
            gpu_temp = gpu.get("temp")
            gpu_line = f"GPU {int(round(gpu_load))}%"
            if gpu_temp is not None:
                gpu_line += f" · {float(gpu_temp):.0f}°C"
            canvas.draw_text(rect.x + pad, rect.y + 102, gpu_line, threshold_color(gpu_load), size=22, align="left")
            _draw_progress_bar(canvas, rect.x + pad, rect.y + 136, inner_w, 12, gpu_load, threshold_color(gpu_load))

            vram_text = format_vram(float(gpu.get("mem_used", 0.0)), float(gpu.get("mem_total", 0.0)))
            canvas.draw_text(rect.x + pad, rect.y + 158, vram_text, COLOR_MUTED, size=15, align="left")
            return

        if cpu_temps:
            max_temp = max(cpu_temps)
            avg_temp = sum(cpu_temps) / len(cpu_temps)
            canvas.draw_text(rect.x + pad, rect.y + 34, f"{max_temp:.1f}°C", temp_color(max_temp), size=38, align="left")
            _draw_progress_bar(canvas, rect.x + pad, rect.y + 88, inner_w, 14, min(100.0, max_temp), temp_color(max_temp))
            canvas.draw_text(rect.x + pad, rect.y + 112, f"均温 {avg_temp:.1f}°C · {len(cpu_temps)} 传感器", COLOR_MUTED, size=15, align="left")
            load = (data.get("cpu") or {}).get("load") or []
            canvas.draw_text(rect.x + pad, rect.y + 152, f"LOAD {format_load(load)}", COLOR_TEXT, size=17, align="left")
            return

        assert gpu is not None
        gpu_load = float(gpu.get("load", 0.0))
        canvas.draw_text(rect.x + pad, rect.y + 34, format_percent(gpu_load, decimals=0), threshold_color(gpu_load), size=38, align="left")
        gpu_temp = gpu.get("temp")
        if gpu_temp is not None:
            canvas.draw_text(rect.right - pad, rect.y + 44, f"{float(gpu_temp):.0f}°C", temp_color(float(gpu_temp)), size=22, align="right")
        _draw_progress_bar(canvas, rect.x + pad, rect.y + 88, inner_w, 16, gpu_load, threshold_color(gpu_load))
        vram_text = format_vram(float(gpu.get("mem_used", 0.0)), float(gpu.get("mem_total", 0.0)))
        canvas.draw_text(rect.x + pad, rect.y + 120, vram_text, COLOR_TEXT, size=18, align="left")
        _draw_progress_bar(
            canvas,
            rect.x + pad,
            rect.y + 154,
            inner_w,
            12,
            float(gpu.get("mem_percent", 0.0)),
            COLOR_CYAN,
        )

    def _render_disk_load_card(self, canvas: DrawCanvas, rect: Rect, data: dict[str, Any]) -> None:
        pad = 14
        inner_w = rect.w - pad * 2
        disk = data.get("disk") or {}
        mount = str(disk.get("mount") or "/")
        free = float(disk.get("free", 0))
        used = float(disk.get("used", 0))
        total = float(disk.get("total", 0))
        pct = float(disk.get("percent", 0.0))
        load = (data.get("cpu") or {}).get("load") or []

        canvas.draw_text(rect.x + pad, rect.y + 10, "DISK & LOAD", COLOR_MUTED, size=15, align="left")
        canvas.draw_text(rect.right - pad, rect.y + 10, truncate_text(mount, 10), COLOR_MUTED, size=15, align="right")

        canvas.draw_text(
            rect.x + pad,
            rect.y + 34,
            f"{format_storage_size(free)} 可用",
            COLOR_TEXT,
            size=26,
            align="left",
        )
        canvas.draw_text(
            rect.right - pad,
            rect.y + 38,
            format_percent(pct, decimals=0),
            threshold_color(pct),
            size=24,
            align="right",
        )

        _draw_progress_bar(canvas, rect.x + pad, rect.y + 80, inner_w, 16, pct, threshold_color(pct))
        used_text = f"已用 {format_storage_size(used)} / {format_storage_size(total)}" if total > 0 else "磁盘数据待更新"
        canvas.draw_text(rect.x + pad, rect.y + 104, used_text, COLOR_MUTED, size=14, align="left")

        canvas.draw_text(rect.x + pad, rect.y + 134, "LOAD  1 / 5 / 15m", COLOR_MUTED, size=13, align="left")
        canvas.draw_text(rect.x + pad, rect.y + 156, format_load(load), COLOR_TEXT, size=20, align="left")

    # ---------- 视图 B：极简大时钟桌摆 ----------

    def _render_clock_view(self, canvas: DrawCanvas, snapshot: DeckSnapshot, now: datetime) -> None:
        _draw_card(canvas, CLOCK_MAIN_CARD)
        big_time = now.strftime("%H:%M:%S")
        canvas.draw_text(CLOCK_MAIN_CARD.cx, CLOCK_MAIN_CARD.y + 72, big_time, COLOR_TEXT, size=76, align="center")

        weekday = WEEKDAY_ZH[now.weekday()]
        parts = [f"{now.strftime('%Y-%m-%d')} {weekday}"]
        if snapshot.connected and snapshot.data:
            host = str(snapshot.data.get("host") or "").strip()
            if host:
                parts.append(truncate_text(host, 14))
            bat_text, _ = format_battery(snapshot.data.get("battery"))
            if bat_text:
                parts.append(bat_text)
        else:
            parts.append("离线重连中" if snapshot.telemetry_url else "未配置主机")
        canvas.draw_text(
            CLOCK_MAIN_CARD.cx,
            CLOCK_MAIN_CARD.y + 214,
            "  ·  ".join(parts),
            COLOR_MUTED,
            size=20,
            align="center",
        )

        # 底部 3 条紧凑横向指标条
        _draw_card(canvas, CLOCK_METRICS_CARD)
        pad_x = 18
        bar_x = CLOCK_METRICS_CARD.x + 86
        bar_w = 390
        val_x = CLOCK_METRICS_CARD.right - pad_x

        if snapshot.connected and snapshot.data:
            cpu_pct = float((snapshot.data.get("cpu") or {}).get("percent", 0.0))
            mem_pct = float((snapshot.data.get("mem") or {}).get("percent", 0.0))
            ifaces = (snapshot.data.get("net") or {}).get("interfaces") or {}
            nic_info = ifaces.get(snapshot.active_nic) or {}
            rx = int(nic_info.get("speed_rx", 0))
            tx = int(nic_info.get("speed_tx", 0))

            y1 = CLOCK_METRICS_CARD.y + 12
            canvas.draw_text(CLOCK_METRICS_CARD.x + pad_x, y1, "CPU", COLOR_MUTED, size=16, align="left")
            _draw_progress_bar(canvas, bar_x, y1 + 3, bar_w, 12, cpu_pct, threshold_color(cpu_pct))
            canvas.draw_text(val_x, y1, format_percent(cpu_pct, decimals=1), threshold_color(cpu_pct), size=16, align="right")

            y2 = CLOCK_METRICS_CARD.y + 44
            canvas.draw_text(CLOCK_METRICS_CARD.x + pad_x, y2, "MEM", COLOR_MUTED, size=16, align="left")
            _draw_progress_bar(canvas, bar_x, y2 + 3, bar_w, 12, mem_pct, threshold_color(mem_pct))
            canvas.draw_text(val_x, y2, format_percent(mem_pct, decimals=1), threshold_color(mem_pct), size=16, align="right")

            y3 = CLOCK_METRICS_CARD.y + 76
            canvas.draw_text(CLOCK_METRICS_CARD.x + pad_x, y3, "NET", COLOR_MUTED, size=16, align="left")
            canvas.draw_text(bar_x, y3, f"↑ {format_speed(tx)}", COLOR_CYAN, size=16, align="left")
            canvas.draw_text(bar_x + 196, y3, f"↓ {format_speed(rx)}", COLOR_GREEN, size=16, align="left")
            if snapshot.active_nic:
                canvas.draw_text(val_x, y3, truncate_text(snapshot.active_nic, 10), COLOR_MUTED, size=14, align="right")
        else:
            for idx, label in enumerate(("CPU", "MEM", "NET")):
                row_y = CLOCK_METRICS_CARD.y + 12 + idx * 32
                canvas.draw_text(CLOCK_METRICS_CARD.x + pad_x, row_y, label, COLOR_MUTED, size=16, align="left")
                if idx < 2:
                    _draw_progress_bar(canvas, bar_x, row_y + 3, bar_w, 12, 0.0, COLOR_TRACK)
                canvas.draw_text(val_x, row_y, "--", COLOR_MUTED, size=16, align="right")

    # ---------- 深色离线 / 未配置提示 ----------

    def _render_offline_card(self, canvas: DrawCanvas, snapshot: DeckSnapshot) -> None:
        _draw_card(canvas, OFFLINE_CARD_RECT)
        cx = OFFLINE_CARD_RECT.cx

        if snapshot.status == "unconfigured":
            badge_color = COLOR_MUTED
            title = "尚未配置遥测地址"
            hint = "请扫码配置桌面端 /api/telemetry 地址"
        elif snapshot.status == "connecting":
            badge_color = COLOR_AMBER
            title = "正在连接桌面主机..."
            hint = "请确认桌面端服务已启动且链路畅通"
        else:
            badge_color = COLOR_RED
            title = "主机连接已断开"
            hint = f"自动退避重连中（下次间隔 {int(round(snapshot.retry_in_s))}s）"

        canvas.draw_circle(cx, OFFLINE_CARD_RECT.y + 48, 12, badge_color, fill=True)
        canvas.draw_text(cx, OFFLINE_CARD_RECT.y + 80, title, COLOR_TEXT, size=26, align="center")

        url_display = truncate_text(snapshot.telemetry_url or "未设置目标地址", 42)
        url_box = Rect(OFFLINE_CARD_RECT.x + 32, OFFLINE_CARD_RECT.y + 132, OFFLINE_CARD_RECT.w - 64, 44)
        canvas.draw_rect(url_box.x, url_box.y, url_box.w, url_box.h, COLOR_BG, fill=True, radius=8)
        canvas.draw_rect(url_box.x, url_box.y, url_box.w, url_box.h, COLOR_BORDER, fill=False, thickness=1, radius=8)
        canvas.draw_text(url_box.cx, url_box.y + 12, url_display, COLOR_CYAN, size=16, align="center")

        canvas.draw_text(cx, OFFLINE_CARD_RECT.y + 196, hint, COLOR_MUTED, size=17, align="center")
        if snapshot.last_error:
            canvas.draw_text(
                cx,
                OFFLINE_CARD_RECT.y + 230,
                truncate_text(snapshot.last_error, 38),
                COLOR_AMBER,
                size=15,
                align="center",
            )

        canvas.draw_rect(
            OFFLINE_SCAN_BTN_RECT.x,
            OFFLINE_SCAN_BTN_RECT.y,
            OFFLINE_SCAN_BTN_RECT.w,
            OFFLINE_SCAN_BTN_RECT.h,
            COLOR_CYAN_BG,
            fill=True,
            radius=10,
        )
        canvas.draw_rect(
            OFFLINE_SCAN_BTN_RECT.x,
            OFFLINE_SCAN_BTN_RECT.y,
            OFFLINE_SCAN_BTN_RECT.w,
            OFFLINE_SCAN_BTN_RECT.h,
            COLOR_CYAN,
            fill=False,
            thickness=1,
            radius=10,
        )
        canvas.draw_text(
            OFFLINE_SCAN_BTN_RECT.cx,
            OFFLINE_SCAN_BTN_RECT.y + 15,
            "扫码改地址",
            COLOR_TEXT,
            size=20,
            align="center",
        )

    # ---------- 设置遮罩 ----------

    def _render_settings_overlay(self, canvas: DrawCanvas, snapshot: DeckSnapshot) -> None:
        canvas.darken_overlay()
        _draw_card(canvas, SETTINGS_MODAL_RECT, fill=COLOR_CARD, border=COLOR_BORDER)

        canvas.draw_text(
            SETTINGS_MODAL_RECT.cx,
            SETTINGS_MODAL_RECT.y + 20,
            "Pinea Deck 设置",
            COLOR_TEXT,
            size=22,
            align="center",
        )
        sub = truncate_text(snapshot.telemetry_url or "未配置地址 · 长按 Func 1.5s 退出", 34)
        canvas.draw_text(
            SETTINGS_MODAL_RECT.cx,
            SETTINGS_MODAL_RECT.y + 54,
            sub,
            COLOR_MUTED,
            size=14,
            align="center",
        )

        button_specs = (
            (BTN_SCAN_QR, "扫码改地址", COLOR_CYAN_BG, COLOR_CYAN, COLOR_TEXT),
            (BTN_EXIT_DESKTOP, "返回桌面", COLOR_DANGER_BG, COLOR_RED, COLOR_TEXT),
            (BTN_CLOSE_MENU, "关闭", COLOR_CARD_ELEVATED, COLOR_BORDER, COLOR_TEXT),
        )
        for rect, label, fill_col, border_col, text_col in button_specs:
            canvas.draw_rect(rect.x, rect.y, rect.w, rect.h, fill_col, fill=True, radius=10)
            canvas.draw_rect(rect.x, rect.y, rect.w, rect.h, border_col, fill=False, thickness=1, radius=10)
            canvas.draw_text(rect.cx, rect.y + 16, label, text_col, size=20, align="center")

    # ---------- 扫码取景界面 ----------

    def _render_qr_scan(self, canvas: DrawCanvas, qr_frame: Any) -> None:
        canvas.draw_rect(0, 0, SCREEN_W, TOP_BAR_H, COLOR_TOP_BAR, fill=True)
        canvas.draw_line(0, TOP_BAR_H - 1, SCREEN_W, TOP_BAR_H - 1, COLOR_BORDER, thickness=1)
        canvas.draw_text(18, 13, "扫描主机地址二维码", COLOR_TEXT, size=20, align="left")

        canvas.draw_rect(
            BTN_QR_CANCEL_TOP.x,
            BTN_QR_CANCEL_TOP.y,
            BTN_QR_CANCEL_TOP.w,
            BTN_QR_CANCEL_TOP.h,
            COLOR_CARD_ELEVATED,
            fill=True,
            radius=8,
        )
        canvas.draw_text(BTN_QR_CANCEL_TOP.cx, BTN_QR_CANCEL_TOP.y + 8, "取消", COLOR_TEXT, size=18, align="center")

        # 居中 320×240 相机取景框
        canvas.draw_rect(QR_VIEW_RECT.x - 2, QR_VIEW_RECT.y - 2, QR_VIEW_RECT.w + 4, QR_VIEW_RECT.h + 4, COLOR_BORDER, fill=False, thickness=2)
        if qr_frame is not None:
            canvas.draw_image(QR_VIEW_RECT.x, QR_VIEW_RECT.y, qr_frame)
        else:
            canvas.draw_rect(QR_VIEW_RECT.x, QR_VIEW_RECT.y, QR_VIEW_RECT.w, QR_VIEW_RECT.h, COLOR_CARD, fill=True)
            if self.qr_has_error:
                placeholder = fit_text_width(canvas, self.qr_status_text, size=18, max_width=QR_VIEW_RECT.w - 24)
                placeholder_color = self.qr_status_color
            else:
                placeholder = "正在开启摄像头..."
                placeholder_color = COLOR_MUTED
            canvas.draw_text(QR_VIEW_RECT.cx, QR_VIEW_RECT.cy - 10, placeholder, placeholder_color, size=18, align="center")

        # 青色四角取景准星
        arm = 24
        x1, y1, x2, y2 = QR_VIEW_RECT.x, QR_VIEW_RECT.y, QR_VIEW_RECT.right - 1, QR_VIEW_RECT.bottom - 1
        for sx, sy, dx, dy in (
            (x1, y1, arm, 0),
            (x1, y1, 0, arm),
            (x2, y1, -arm, 0),
            (x2, y1, 0, arm),
            (x1, y2, arm, 0),
            (x1, y2, 0, -arm),
            (x2, y2, -arm, 0),
            (x2, y2, 0, -arm),
        ):
            canvas.draw_line(sx, sy, sx + dx, sy + dy, COLOR_CYAN, thickness=3)

        status_display = fit_text_width(canvas, self.qr_status_text, size=18, max_width=SCREEN_W - 32)
        canvas.draw_text(SCREEN_W // 2, 344, status_display, self.qr_status_color, size=18, align="center")

        canvas.draw_rect(
            BTN_QR_CANCEL_BOTTOM.x,
            BTN_QR_CANCEL_BOTTOM.y,
            BTN_QR_CANCEL_BOTTOM.w,
            BTN_QR_CANCEL_BOTTOM.h,
            COLOR_CARD_ELEVATED,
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
        canvas.draw_text(
            BTN_QR_CANCEL_BOTTOM.cx,
            BTN_QR_CANCEL_BOTTOM.y + 15,
            "取消扫码",
            COLOR_TEXT,
            size=20,
            align="center",
        )
