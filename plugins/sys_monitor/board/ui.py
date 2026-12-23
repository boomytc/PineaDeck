"""sys_monitor 2.4″ 640×480 深色概览与极简大时钟视图渲染器（基于 pinea_board SDK）。"""

from __future__ import annotations

from collections import deque
from collections.abc import Sequence
from datetime import datetime
import math
from typing import Any

from client import MonitorSnapshot
from pinea_board.canvas import (
    COLOR_AMBER,
    COLOR_BG,
    COLOR_BORDER,
    COLOR_CARD,
    COLOR_CARD_ELEVATED,
    COLOR_CYAN,
    COLOR_CYAN_BG,
    COLOR_DANGER_BG,
    COLOR_GREEN,
    COLOR_MUTED,
    COLOR_RED,
    COLOR_TEXT,
    COLOR_TOP_BAR,
    COLOR_TRACK,
    DrawCanvas,
    RGB,
    Rect,
    SCREEN_W,
    TOP_BAR_H,
    draw_card,
    draw_gear_icon,
    draw_progress_bar,
    draw_sparkline,
)
from pinea_board.qr_scanner import BTN_QR_CANCEL_BOTTOM, BTN_QR_CANCEL_TOP, draw_qr_overlay

WEEKDAY_ZH: tuple[str, ...] = ("周一", "周二", "周三", "周四", "周五", "周六", "周日")
UI_HISTORY_LEN = 30

TOP_BAR_RECT = Rect(0, 0, SCREEN_W, TOP_BAR_H)
SETTINGS_BTN_RECT = Rect(SCREEN_W - 52, 0, 52, TOP_BAR_H)
TOP_BAR_TOGGLE_RECT = Rect(0, 0, SCREEN_W - 52, TOP_BAR_H)

CARD_GAP = 12
CARD_MARGIN_X = 10
CARD_W = 304
CARD_H = 198
CARD_CPU = Rect(CARD_MARGIN_X, TOP_BAR_H + CARD_GAP, CARD_W, CARD_H)
CARD_MEM = Rect(CARD_MARGIN_X + CARD_W + CARD_GAP, TOP_BAR_H + CARD_GAP, CARD_W, CARD_H)
CARD_NET = Rect(CARD_MARGIN_X, TOP_BAR_H + CARD_GAP * 2 + CARD_H, CARD_W, CARD_H)
CARD_AUX = Rect(CARD_MARGIN_X + CARD_W + CARD_GAP, TOP_BAR_H + CARD_GAP * 2 + CARD_H, CARD_W, CARD_H)
BENTO_CARDS: tuple[Rect, ...] = (CARD_CPU, CARD_MEM, CARD_NET, CARD_AUX)

CLOCK_MAIN_CARD = Rect(16, TOP_BAR_H + 16, SCREEN_W - 32, 286)
CLOCK_METRICS_CARD = Rect(16, TOP_BAR_H + 314, SCREEN_W - 32, 106)

OFFLINE_CARD_RECT = Rect(40, TOP_BAR_H + 32, SCREEN_W - 80, 360)
OFFLINE_SCAN_BTN_RECT = Rect(190, TOP_BAR_H + 308, 260, 54)

SETTINGS_MODAL_RECT = Rect(120, 72, 400, 340)
BTN_SCAN_QR = Rect(160, 162, 320, 58)
BTN_EXIT_DESKTOP = Rect(160, 236, 320, 58)
BTN_CLOSE_MENU = Rect(160, 310, 320, 58)
SETTINGS_BUTTONS: tuple[Rect, ...] = (BTN_SCAN_QR, BTN_EXIT_DESKTOP, BTN_CLOSE_MENU)


def threshold_color(percent: float) -> RGB:
    if math.isnan(percent) or math.isinf(percent):
        return COLOR_MUTED
    if percent >= 85.0:
        return COLOR_RED
    if percent >= 60.0:
        return COLOR_AMBER
    return COLOR_GREEN


def temp_color(celsius: float) -> RGB:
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
    return "…" if max_chars == 1 else text[: max_chars - 1] + "…"


def fit_text_width(canvas: DrawCanvas, text: str, *, size: int, max_width: int) -> str:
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
    return f"{int(round(clamped))}%" if decimals <= 0 else f"{clamped:.{decimals}f}%"


def format_gb_pair(used_bytes: float, total_bytes: float) -> str:
    gb = 1024.0 ** 3
    return f"{max(0.0, float(used_bytes)) / gb:.1f} / {max(0.0, float(total_bytes)) / gb:.1f} GB"


def format_storage_size(num_bytes: float) -> str:
    val = max(0.0, float(num_bytes))
    if val >= 1024.0 ** 4:
        return f"{val / (1024.0 ** 4):.2f} TB"
    if val >= 1024.0 ** 3:
        return f"{val / (1024.0 ** 3):.1f} GB"
    if val >= 1024.0 ** 2:
        return f"{val / (1024.0 ** 2):.0f} MB"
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
    return f"{mb / 1024.0:.2f} GB/s"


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
        return "--  --  --"
    padded = [f"{float(load[i]):.2f}" if i < len(load) else "--" for i in range(3)]
    return "  ".join(padded)


def format_vram(mem_used_mb: float, mem_total_mb: float) -> str:
    if mem_total_mb <= 0:
        return "显存 --"
    return f"显存 {max(0.0, mem_used_mb) / 1024.0:.1f} / {mem_total_mb / 1024.0:.1f} GB"


def _to_float_series(values: Sequence[float | int | None]) -> list[float | None]:
    return [None if val is None else float(val) for val in values]


def _max_numeric(values: Sequence[float | int | None], *, default: float = 0.0) -> float:
    nums = [float(val) for val in values if val is not None and math.isfinite(float(val))]
    return max(nums) if nums else default


def select_aux_mode(data: dict[str, Any] | None) -> str:
    if not isinstance(data, dict):
        return "disk_load"
    temp_cpu = (data.get("temp") or {}).get("cpu") or []
    gpu_list = data.get("gpu") or []
    return "temp_gpu" if (len(temp_cpu) > 0 or len(gpu_list) > 0) else "disk_load"


class MonitorUI:
    """sys_monitor 状态管理、触控命中判定与全视图渲染器。"""

    def __init__(self, *, history_len: int = UI_HISTORY_LEN) -> None:
        self.overlay: str = "none"  # "none" | "settings" | "qr_scan"
        self.qr_status_text: str = "请对准配对二维码"
        self.qr_is_error: bool = False
        self.qr_is_success: bool = False
        self._history_len = max(2, int(history_len))
        self._cpu_series: deque[float | None] = deque(maxlen=self._history_len)
        self._net_rx_series: deque[float | None] = deque(maxlen=self._history_len)
        self._net_tx_series: deque[float | None] = deque(maxlen=self._history_len)
        self._last_version: int | None = None
        self._last_endpoint: str = ""
        self._last_nic: str = ""
        self._last_ok_ts: float | None = None
        self._last_view_mode: str = ""
        self._last_pinned_nic: str = ""
        self._last_connected: bool | None = None
        self._last_snap_cpu: tuple[float | None, ...] = ()
        self._last_snap_rx: tuple[float | None, ...] = ()
        self._last_snap_tx: tuple[float | None, ...] = ()

    def _sync_history(self, snapshot: MonitorSnapshot) -> None:
        endpoint_changed = bool(self._last_endpoint and snapshot.endpoint_url != self._last_endpoint)
        nic_changed = snapshot.active_nic != self._last_nic
        version_changed = self._last_version is None or snapshot.version != self._last_version
        ui_pref_changed = (
            snapshot.view_mode != self._last_view_mode or snapshot.pinned_nic != self._last_pinned_nic
        )

        snap_cpu = tuple(_to_float_series(snapshot.cpu_history))
        snap_rx = tuple(_to_float_series(snapshot.net_rx_history))
        snap_tx = tuple(_to_float_series(snapshot.net_tx_history))

        if self._last_version is None or endpoint_changed:
            self._cpu_series = deque(snap_cpu[-self._history_len :], maxlen=self._history_len)
            self._net_rx_series = deque(snap_rx[-self._history_len :], maxlen=self._history_len)
            self._net_tx_series = deque(snap_tx[-self._history_len :], maxlen=self._history_len)
            if not snapshot.connected:
                if self._cpu_series and self._cpu_series[-1] is not None:
                    self._cpu_series.append(None)
                if self._net_rx_series and self._net_rx_series[-1] is not None:
                    self._net_rx_series.append(None)
                if self._net_tx_series and self._net_tx_series[-1] is not None:
                    self._net_tx_series.append(None)
        elif not snapshot.connected:
            just_disconnected = self._last_connected is True
            offline_poll_tick = version_changed and not ui_pref_changed
            if just_disconnected or offline_poll_tick:
                if self._cpu_series:
                    self._cpu_series.append(None)
                if self._net_rx_series:
                    self._net_rx_series.append(None)
                if self._net_tx_series:
                    self._net_tx_series.append(None)
        else:
            ts_advanced = snapshot.last_ok_ts != self._last_ok_ts
            just_reconnected = self._last_connected is False
            cpu_sample_arrived = bool(snap_cpu) and (
                ts_advanced or just_reconnected or snap_cpu != self._last_snap_cpu
            )
            rx_sample_arrived = bool(snap_rx) and (
                ts_advanced or just_reconnected or snap_rx != self._last_snap_rx
            )
            tx_sample_arrived = bool(snap_tx) and (
                ts_advanced or just_reconnected or snap_tx != self._last_snap_tx
            )

            if any(val is None for val in snap_cpu) or not any(val is None for val in self._cpu_series):
                self._cpu_series = deque(snap_cpu[-self._history_len :], maxlen=self._history_len)
            elif cpu_sample_arrived:
                self._cpu_series.append(snap_cpu[-1])

            if nic_changed or any(val is None for val in snap_rx) or not any(val is None for val in self._net_rx_series):
                self._net_rx_series = deque(snap_rx[-self._history_len :], maxlen=self._history_len)
            elif rx_sample_arrived:
                self._net_rx_series.append(snap_rx[-1])

            if nic_changed or any(val is None for val in snap_tx) or not any(val is None for val in self._net_tx_series):
                self._net_tx_series = deque(snap_tx[-self._history_len :], maxlen=self._history_len)
            elif tx_sample_arrived:
                self._net_tx_series.append(snap_tx[-1])

        self._last_version = snapshot.version
        self._last_endpoint = snapshot.endpoint_url
        self._last_nic = snapshot.active_nic
        self._last_ok_ts = snapshot.last_ok_ts
        self._last_view_mode = snapshot.view_mode
        self._last_pinned_nic = snapshot.pinned_nic
        self._last_connected = snapshot.connected
        self._last_snap_cpu = snap_cpu
        self._last_snap_rx = snap_rx
        self._last_snap_tx = snap_tx

    def close_overlay(self) -> None:
        self.overlay = "none"

    def open_qr_scan(self) -> None:
        self.overlay = "qr_scan"
        self.qr_status_text = "请对准电脑端配对二维码"
        self.qr_is_error = False
        self.qr_is_success = False

    def set_qr_feedback(self, message: str, *, is_error: bool = False, is_success: bool = False) -> None:
        self.qr_status_text = message
        self.qr_is_error = bool(is_error)
        self.qr_is_success = bool(is_success)

    def handle_func_short_press(self) -> str:
        if self.overlay == "qr_scan":
            self.overlay = "none"
            return "cancel_qr_scan"
        if self.overlay == "settings":
            self.overlay = "none"
            return "close_settings"
        self.overlay = "settings"
        return "open_settings"

    def handle_touch(self, x: int, y: int, snapshot: MonitorSnapshot) -> str:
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
        snapshot: MonitorSnapshot,
        *,
        now: datetime | None = None,
        qr_frame: Any = None,
    ) -> None:
        current_dt = now or datetime.now()
        self._sync_history(snapshot)
        canvas.clear(COLOR_BG)

        if self.overlay == "qr_scan":
            draw_qr_overlay(
                canvas,
                qr_frame=qr_frame,
                title="扫码连接电脑",
                feedback=self.qr_status_text,
                feedback_is_error=self.qr_is_error,
                feedback_is_success=self.qr_is_success,
            )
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

    def _render_top_bar(self, canvas: DrawCanvas, snapshot: MonitorSnapshot, now: datetime) -> None:
        canvas.draw_rect(TOP_BAR_RECT.x, TOP_BAR_RECT.y, TOP_BAR_RECT.w, TOP_BAR_RECT.h, COLOR_TOP_BAR, fill=True)
        canvas.draw_line(0, TOP_BAR_H - 1, SCREEN_W, TOP_BAR_H - 1, COLOR_BORDER, thickness=1)

        if snapshot.status == "online" and snapshot.connected:
            dot_color, host_label = COLOR_GREEN, (snapshot.data or {}).get("host") or "已连接"
        elif snapshot.status == "connecting":
            dot_color, host_label = COLOR_AMBER, "连接中"
        elif snapshot.status == "unconfigured":
            dot_color, host_label = COLOR_MUTED, "未配置"
        else:
            dot_color, host_label = COLOR_RED, "已断开"

        canvas.draw_circle(20, TOP_BAR_H // 2, 5, dot_color, fill=True)
        time_str = now.strftime("%m-%d %H:%M:%S")
        clock_w, _ = canvas.measure_text(time_str, size=20)
        clock_left = 312 - clock_w // 2
        host_max_w = min(210, max(60, clock_left - 42))
        host_display = fit_text_width(canvas, str(host_label), size=18, max_width=host_max_w)
        canvas.draw_text(34, 14, host_display, COLOR_TEXT, size=18, align="left")
        canvas.draw_text(312, 13, time_str, COLOR_TEXT, size=20, align="center")

        battery = (snapshot.data or {}).get("battery") if snapshot.connected else None
        bat_text, bat_color = format_battery(battery)
        if bat_text:
            canvas.draw_text(SETTINGS_BTN_RECT.x - 10, 14, bat_text, bat_color, size=18, align="right")
        else:
            mode_tag = "时钟" if snapshot.view_mode == "clock" else "概览"
            canvas.draw_text(SETTINGS_BTN_RECT.x - 10, 15, mode_tag, COLOR_MUTED, size=15, align="right")

        gear_color = COLOR_CYAN if self.overlay == "settings" else COLOR_MUTED
        draw_gear_icon(canvas, SETTINGS_BTN_RECT.cx, SETTINGS_BTN_RECT.cy, gear_color)

    def _render_bento_view(self, canvas: DrawCanvas, snapshot: MonitorSnapshot) -> None:
        assert snapshot.data is not None
        self._render_cpu_card(canvas, CARD_CPU, snapshot)
        self._render_mem_card(canvas, CARD_MEM, snapshot.data)
        self._render_net_card(canvas, CARD_NET, snapshot)
        self._render_aux_card(canvas, CARD_AUX, snapshot.data)

    def _render_cpu_card(self, canvas: DrawCanvas, rect: Rect, snapshot: MonitorSnapshot) -> None:
        draw_card(canvas, rect, radius=10)
        cpu = (snapshot.data or {}).get("cpu") or {}
        pct = float(cpu.get("percent", 0.0))
        cores: list[float] = list(cpu.get("cores") or [])
        core_count = int(cpu.get("core_count") or len(cores))

        pad = 14
        inner_w = rect.w - pad * 2
        canvas.draw_text(rect.x + pad, rect.y + 10, "处理器", COLOR_MUTED, size=15, align="left")
        if core_count > 0:
            canvas.draw_text(rect.right - pad, rect.y + 10, f"{core_count} 核", COLOR_MUTED, size=15, align="right")

        canvas.draw_text(rect.x + pad, rect.y + 30, format_percent(pct, decimals=1), threshold_color(pct), size=38)

        bars_y, bars_h = rect.y + 82, 44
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
                    canvas.draw_rect(bx, bars_y + (bars_h - fh), bar_w, fh, threshold_color(clamped), fill=True, radius=2)
        else:
            draw_progress_bar(canvas, Rect(rect.x + pad, bars_y + 14, inner_w, 16), pct, threshold_color(pct), radius=4)

        spark_rect = Rect(rect.x + pad, rect.y + 136, inner_w, 48)
        draw_sparkline(canvas, spark_rect, [(tuple(self._cpu_series), threshold_color(pct))], max_value=100.0, right_label="30s")

    def _render_mem_card(self, canvas: DrawCanvas, rect: Rect, data: dict[str, Any]) -> None:
        draw_card(canvas, rect, radius=10)
        mem = data.get("mem") or {}
        used, total = float(mem.get("used", 0)), float(mem.get("total", 0))
        pct = float(mem.get("percent", 0.0))
        swap_used, swap_total = float(mem.get("swap_used", 0)), float(mem.get("swap_total", 0))
        swap_pct = float(mem.get("swap_percent", 0.0))

        pad = 14
        inner_w = rect.w - pad * 2
        canvas.draw_text(rect.x + pad, rect.y + 10, "内存", COLOR_MUTED, size=15)
        canvas.draw_text(rect.x + pad, rect.y + 30, format_percent(pct, decimals=1), threshold_color(pct), size=38)

        draw_progress_bar(canvas, Rect(rect.x + pad, rect.y + 84, inner_w, 18), pct, threshold_color(pct), radius=4)
        canvas.draw_text(rect.x + pad, rect.y + 110, format_gb_pair(used, total), COLOR_TEXT, size=19)

        if swap_total > 0:
            swap_y = rect.y + 146
            canvas.draw_text(rect.x + pad, swap_y, "交换内存", COLOR_MUTED, size=14)
            swap_info = f"{format_gb_pair(swap_used, swap_total)} ({int(round(swap_pct))}%)"
            canvas.draw_text(rect.right - pad, swap_y, swap_info, COLOR_MUTED, size=14, align="right")
            draw_progress_bar(
                canvas,
                Rect(rect.x + pad, rect.y + 170, inner_w, 10),
                swap_pct,
                COLOR_CYAN if swap_pct < 60.0 else threshold_color(swap_pct),
                radius=4,
            )

    def _render_net_card(self, canvas: DrawCanvas, rect: Rect, snapshot: MonitorSnapshot) -> None:
        draw_card(canvas, rect, radius=10)
        ifaces = ((snapshot.data or {}).get("net") or {}).get("interfaces") or {}
        nic = snapshot.active_nic
        info = ifaces.get(nic) or {}
        rx, tx = int(info.get("speed_rx", 0)), int(info.get("speed_tx", 0))

        pad = 14
        inner_w = rect.w - pad * 2
        title = f"网络  {truncate_text(nic, 10)}" if nic else "网络"
        canvas.draw_text(rect.x + pad, rect.y + 10, title, COLOR_MUTED, size=15)

        if len(snapshot.available_nics) > 1:
            try:
                cur_idx = snapshot.available_nics.index(nic) + 1
            except ValueError:
                cur_idx = 1
            badge_w = 56
            badge_rect = Rect(rect.right - pad - badge_w, rect.y + 7, badge_w, 22)
            canvas.draw_rect(badge_rect.x, badge_rect.y, badge_rect.w, badge_rect.h, COLOR_CYAN_BG, fill=True, radius=6)
            canvas.draw_text(badge_rect.cx, badge_rect.y + 3, f"切 {cur_idx}/{len(snapshot.available_nics)}", COLOR_CYAN, size=13, align="center")

        canvas.draw_text(rect.x + pad, rect.y + 38, f"↑ {format_speed(tx)}", COLOR_CYAN, size=26)
        canvas.draw_text(rect.x + pad, rect.y + 74, f"↓ {format_speed(rx)}", COLOR_GREEN, size=26)

        tx_series = tuple(self._net_tx_series)
        rx_series = tuple(self._net_rx_series)
        peak = max(1024.0, _max_numeric(rx_series), _max_numeric(tx_series), float(rx), float(tx))
        spark_rect = Rect(rect.x + pad, rect.y + 116, inner_w, 68)
        draw_sparkline(
            canvas,
            spark_rect,
            [(tx_series, COLOR_CYAN), (rx_series, COLOR_GREEN)],
            max_value=peak,
            right_label=format_short_speed(peak),
        )

    def _render_aux_card(self, canvas: DrawCanvas, rect: Rect, data: dict[str, Any]) -> None:
        draw_card(canvas, rect, radius=10)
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

        if cpu_temps and gpu:
            card_title = "温度与显卡"
            right_tag = fit_text_width(canvas, str(gpu.get("name", "显卡")), size=14, max_width=inner_w - 92)
        elif cpu_temps:
            card_title = "温度"
            right_tag = "处理器"
        else:
            card_title = "显卡"
            right_tag = fit_text_width(canvas, str((gpu or {}).get("name", "显卡")), size=14, max_width=inner_w - 56)

        canvas.draw_text(rect.x + pad, rect.y + 10, card_title, COLOR_MUTED, size=15)
        canvas.draw_text(rect.right - pad, rect.y + 10, right_tag, COLOR_MUTED, size=14, align="right")

        if cpu_temps and gpu:
            max_temp = max(cpu_temps)
            canvas.draw_text(rect.x + pad, rect.y + 34, f"{max_temp:.0f}°C", temp_color(max_temp), size=34)
            canvas.draw_text(rect.right - pad, rect.y + 44, "处理器温度", COLOR_MUTED, size=15, align="right")
            draw_progress_bar(canvas, Rect(rect.x + pad, rect.y + 80, inner_w, 10), min(100.0, max_temp), temp_color(max_temp), radius=4)

            gpu_load = float(gpu.get("load", 0.0))
            gpu_temp = gpu.get("temp_c")
            canvas.draw_text(rect.x + pad, rect.y + 102, f"显卡 {int(round(gpu_load))}%", threshold_color(gpu_load), size=22)
            if gpu_temp is not None:
                canvas.draw_text(rect.right - pad, rect.y + 104, f"{float(gpu_temp):.0f}°C", temp_color(float(gpu_temp)), size=20, align="right")
            draw_progress_bar(canvas, Rect(rect.x + pad, rect.y + 136, inner_w, 12), gpu_load, threshold_color(gpu_load), radius=4)
            canvas.draw_text(rect.x + pad, rect.y + 158, format_vram(float(gpu.get("mem_used_mb", 0.0)), float(gpu.get("mem_total_mb", 0.0))), COLOR_MUTED, size=15)
            return

        if cpu_temps:
            max_temp = max(cpu_temps)
            avg_temp = sum(cpu_temps) / len(cpu_temps)
            canvas.draw_text(rect.x + pad, rect.y + 34, f"{max_temp:.1f}°C", temp_color(max_temp), size=38)
            draw_progress_bar(canvas, Rect(rect.x + pad, rect.y + 88, inner_w, 14), min(100.0, max_temp), temp_color(max_temp), radius=4)
            canvas.draw_text(rect.x + pad, rect.y + 112, f"均温 {avg_temp:.1f}°C", COLOR_MUTED, size=15)
            canvas.draw_text(rect.right - pad, rect.y + 112, f"{len(cpu_temps)} 个传感器", COLOR_MUTED, size=15, align="right")
            load = (data.get("cpu") or {}).get("load") or []
            canvas.draw_text(rect.x + pad, rect.y + 152, f"负载  {format_load(load)}", COLOR_TEXT, size=17)
            return

        assert gpu is not None
        gpu_load = float(gpu.get("load", 0.0))
        canvas.draw_text(rect.x + pad, rect.y + 34, format_percent(gpu_load, decimals=0), threshold_color(gpu_load), size=38)
        gpu_temp = gpu.get("temp_c")
        if gpu_temp is not None:
            canvas.draw_text(rect.right - pad, rect.y + 44, f"{float(gpu_temp):.0f}°C", temp_color(float(gpu_temp)), size=22, align="right")
        draw_progress_bar(canvas, Rect(rect.x + pad, rect.y + 88, inner_w, 16), gpu_load, threshold_color(gpu_load), radius=4)
        canvas.draw_text(rect.x + pad, rect.y + 120, format_vram(float(gpu.get("mem_used_mb", 0.0)), float(gpu.get("mem_total_mb", 0.0))), COLOR_TEXT, size=18)
        draw_progress_bar(canvas, Rect(rect.x + pad, rect.y + 154, inner_w, 12), float(gpu.get("mem_percent", 0.0)), COLOR_CYAN, radius=4)

    def _render_disk_load_card(self, canvas: DrawCanvas, rect: Rect, data: dict[str, Any]) -> None:
        pad = 14
        inner_w = rect.w - pad * 2
        disk = data.get("disk") or {}
        mount = str(disk.get("mount") or "/")
        free, used, total = float(disk.get("free", 0)), float(disk.get("used", 0)), float(disk.get("total", 0))
        pct = float(disk.get("percent", 0.0))
        load = (data.get("cpu") or {}).get("load") or []

        canvas.draw_text(rect.x + pad, rect.y + 10, "磁盘与负载", COLOR_MUTED, size=15)
        canvas.draw_text(rect.right - pad, rect.y + 10, truncate_text(mount, 10), COLOR_MUTED, size=15, align="right")
        canvas.draw_text(rect.x + pad, rect.y + 34, f"{format_storage_size(free)} 可用", COLOR_TEXT, size=26)
        canvas.draw_text(rect.right - pad, rect.y + 38, format_percent(pct, decimals=0), threshold_color(pct), size=24, align="right")

        draw_progress_bar(canvas, Rect(rect.x + pad, rect.y + 80, inner_w, 16), pct, threshold_color(pct), radius=4)
        used_text = f"已用 {format_storage_size(used)} / {format_storage_size(total)}" if total > 0 else "磁盘数据待更新"
        canvas.draw_text(rect.x + pad, rect.y + 104, used_text, COLOR_MUTED, size=14)
        canvas.draw_text(rect.x + pad, rect.y + 134, "系统负载  1 / 5 / 15 分钟", COLOR_MUTED, size=13)
        canvas.draw_text(rect.x + pad, rect.y + 156, format_load(load), COLOR_TEXT, size=20)

    def _render_clock_view(self, canvas: DrawCanvas, snapshot: MonitorSnapshot, now: datetime) -> None:
        draw_card(canvas, CLOCK_MAIN_CARD, radius=10)
        canvas.draw_text(CLOCK_MAIN_CARD.cx, CLOCK_MAIN_CARD.y + 72, now.strftime("%H:%M:%S"), COLOR_TEXT, size=76, align="center")

        parts = [f"{now.strftime('%Y-%m-%d')} {WEEKDAY_ZH[now.weekday()]}"]
        if snapshot.connected and snapshot.data:
            host = str(snapshot.data.get("host") or "").strip()
            if host:
                parts.append(truncate_text(host, 14))
            bat_text, _ = format_battery(snapshot.data.get("battery"))
            if bat_text:
                parts.append(bat_text)
        else:
            parts.append("正在重连" if snapshot.endpoint_url else "未配置监控服务")
        subline = fit_text_width(canvas, "   ".join(parts), size=20, max_width=CLOCK_MAIN_CARD.w - 32)
        canvas.draw_text(CLOCK_MAIN_CARD.cx, CLOCK_MAIN_CARD.y + 214, subline, COLOR_MUTED, size=20, align="center")

        draw_card(canvas, CLOCK_METRICS_CARD, radius=10)
        pad_x, bar_x, bar_w, val_x = 18, CLOCK_METRICS_CARD.x + 86, 390, CLOCK_METRICS_CARD.right - 18
        if snapshot.connected and snapshot.data:
            cpu_pct = float((snapshot.data.get("cpu") or {}).get("percent", 0.0))
            mem_pct = float((snapshot.data.get("mem") or {}).get("percent", 0.0))
            nic_info = ((snapshot.data.get("net") or {}).get("interfaces") or {}).get(snapshot.active_nic) or {}
            rx, tx = int(nic_info.get("speed_rx", 0)), int(nic_info.get("speed_tx", 0))

            y1 = CLOCK_METRICS_CARD.y + 12
            canvas.draw_text(CLOCK_METRICS_CARD.x + pad_x, y1, "处理器", COLOR_MUTED, size=16)
            draw_progress_bar(canvas, Rect(bar_x, y1 + 3, bar_w, 12), cpu_pct, threshold_color(cpu_pct), radius=4)
            canvas.draw_text(val_x, y1, format_percent(cpu_pct, decimals=1), threshold_color(cpu_pct), size=16, align="right")

            y2 = CLOCK_METRICS_CARD.y + 44
            canvas.draw_text(CLOCK_METRICS_CARD.x + pad_x, y2, "内存", COLOR_MUTED, size=16)
            draw_progress_bar(canvas, Rect(bar_x, y2 + 3, bar_w, 12), mem_pct, threshold_color(mem_pct), radius=4)
            canvas.draw_text(val_x, y2, format_percent(mem_pct, decimals=1), threshold_color(mem_pct), size=16, align="right")

            y3 = CLOCK_METRICS_CARD.y + 76
            canvas.draw_text(CLOCK_METRICS_CARD.x + pad_x, y3, "网络", COLOR_MUTED, size=16)
            canvas.draw_text(bar_x, y3, f"↑ {format_speed(tx)}", COLOR_CYAN, size=16)
            canvas.draw_text(bar_x + 196, y3, f"↓ {format_speed(rx)}", COLOR_GREEN, size=16)
            if snapshot.active_nic:
                canvas.draw_text(val_x, y3, truncate_text(snapshot.active_nic, 10), COLOR_MUTED, size=14, align="right")
        else:
            for idx, label in enumerate(("处理器", "内存", "网络")):
                row_y = CLOCK_METRICS_CARD.y + 12 + idx * 32
                canvas.draw_text(CLOCK_METRICS_CARD.x + pad_x, row_y, label, COLOR_MUTED, size=16)
                if idx < 2:
                    draw_progress_bar(canvas, Rect(bar_x, row_y + 3, bar_w, 12), 0.0, COLOR_TRACK, radius=4)
                canvas.draw_text(val_x, row_y, "--", COLOR_MUTED, size=16, align="right")

    def _render_offline_card(self, canvas: DrawCanvas, snapshot: MonitorSnapshot) -> None:
        draw_card(canvas, OFFLINE_CARD_RECT, radius=10)
        cx = OFFLINE_CARD_RECT.cx
        if snapshot.status == "unconfigured":
            badge_color, title, hint = COLOR_MUTED, "尚未配置监控服务", "请在电脑端安装到设备或扫码连接"
        elif snapshot.status == "connecting":
            badge_color, title, hint = COLOR_AMBER, "正在连接监控服务...", "请确认电脑端 PineaDeck 已启动"
        else:
            badge_color, title, hint = COLOR_RED, "监控服务已断开", f"正在重连（{int(round(snapshot.retry_in_s))}s 后重试）"

        canvas.draw_circle(cx, OFFLINE_CARD_RECT.y + 44, 10, badge_color, fill=True)
        canvas.draw_text(cx, OFFLINE_CARD_RECT.y + 74, title, COLOR_TEXT, size=28, align="center")
        canvas.draw_text(cx, OFFLINE_CARD_RECT.y + 118, hint, COLOR_MUTED, size=18, align="center")

        url_box = Rect(OFFLINE_CARD_RECT.x + 28, OFFLINE_CARD_RECT.y + 162, OFFLINE_CARD_RECT.w - 56, 56)
        canvas.draw_rect(url_box.x, url_box.y, url_box.w, url_box.h, COLOR_BG, fill=True, radius=8)
        url_label = (
            fit_text_width(canvas, snapshot.endpoint_url, size=15, max_width=url_box.w - 24)
            if snapshot.endpoint_url
            else "未设置连接地址"
        )
        canvas.draw_text(url_box.cx, url_box.y + 18, url_label, COLOR_CYAN if snapshot.endpoint_url else COLOR_MUTED, size=15, align="center")

        if snapshot.last_error:
            err_label = fit_text_width(canvas, snapshot.last_error, size=16, max_width=OFFLINE_CARD_RECT.w - 40)
            canvas.draw_text(cx, OFFLINE_CARD_RECT.y + 234, err_label, COLOR_AMBER, size=16, align="center")

        canvas.draw_rect(OFFLINE_SCAN_BTN_RECT.x, OFFLINE_SCAN_BTN_RECT.y, OFFLINE_SCAN_BTN_RECT.w, OFFLINE_SCAN_BTN_RECT.h, COLOR_CYAN_BG, fill=True, radius=10)
        canvas.draw_rect(OFFLINE_SCAN_BTN_RECT.x, OFFLINE_SCAN_BTN_RECT.y, OFFLINE_SCAN_BTN_RECT.w, OFFLINE_SCAN_BTN_RECT.h, COLOR_CYAN, fill=False, thickness=1, radius=10)
        canvas.draw_text(OFFLINE_SCAN_BTN_RECT.cx, OFFLINE_SCAN_BTN_RECT.y + 16, "扫码设置连接地址", COLOR_CYAN, size=20, align="center")

    def _render_settings_overlay(self, canvas: DrawCanvas, snapshot: MonitorSnapshot) -> None:
        canvas.darken_overlay()
        draw_card(canvas, SETTINGS_MODAL_RECT, bg=COLOR_CARD_ELEVATED, border=COLOR_BORDER, radius=14)
        canvas.draw_text(SETTINGS_MODAL_RECT.cx, SETTINGS_MODAL_RECT.y + 20, "系统监控设置", COLOR_TEXT, size=22, align="center")
        url_hint = fit_text_width(
            canvas,
            snapshot.endpoint_url or "未配置连接地址",
            size=14,
            max_width=SETTINGS_MODAL_RECT.w - 40,
        )
        canvas.draw_text(SETTINGS_MODAL_RECT.cx, SETTINGS_MODAL_RECT.y + 54, url_hint, COLOR_MUTED, size=14, align="center")

        buttons = (
            (BTN_SCAN_QR, "扫码修改连接地址", COLOR_CYAN_BG, COLOR_CYAN, COLOR_CYAN),
            (BTN_EXIT_DESKTOP, "返回设备桌面", COLOR_DANGER_BG, COLOR_RED, COLOR_RED),
            (BTN_CLOSE_MENU, "关闭菜单", COLOR_CARD, COLOR_BORDER, COLOR_TEXT),
        )
        for rect, label, bg, border, fg in buttons:
            canvas.draw_rect(rect.x, rect.y, rect.w, rect.h, bg, fill=True, radius=10)
            canvas.draw_rect(rect.x, rect.y, rect.w, rect.h, border, fill=False, thickness=1, radius=10)
            canvas.draw_text(rect.cx, rect.y + 18, label, fg, size=20, align="center")
