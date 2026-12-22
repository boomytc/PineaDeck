"""Pinea Deck 板端独立 MaixApp 单元测试（DeckClient、DeckUI、DeckBoardApp 与资源校验）。"""

from __future__ import annotations

from datetime import datetime
import builtins
import json
import math
import os
from pathlib import Path
import subprocess
import sys
import threading
from typing import Any

import pytest

from pinea_deck.telemetry import _probe_nvidia_gpu

PRODUCT_ROOT = Path(__file__).resolve().parents[1]
BOARD_DIR = PRODUCT_ROOT / "board"
if str(BOARD_DIR) not in sys.path:
    sys.path.insert(0, str(BOARD_DIR))

import deck_client  # noqa: E402
from deck_client import (  # noqa: E402
    DeckClient,
    DeckConfig,
    DeckSnapshot,
    is_valid_telemetry_url,
    load_config,
    normalize_telemetry,
    save_config,
)
from deck_ui import (  # noqa: E402
    BENTO_CARDS,
    BTN_CLOSE_MENU,
    BTN_EXIT_DESKTOP,
    BTN_QR_CANCEL_BOTTOM,
    BTN_QR_CANCEL_TOP,
    BTN_SCAN_QR,
    CARD_CPU,
    CARD_GAP,
    CARD_MEM,
    CARD_NET,
    CLOCK_MAIN_CARD,
    CLOCK_METRICS_CARD,
    COLOR_AMBER,
    COLOR_BG,
    COLOR_GREEN,
    COLOR_RED,
    DeckUI,
    MaixCanvas,
    OFFLINE_CARD_RECT,
    OFFLINE_SCAN_BTN_RECT,
    QR_VIEW_RECT,
    RecordingCanvas,
    SCREEN_H,
    SCREEN_W,
    SETTINGS_BTN_RECT,
    SETTINGS_BUTTONS,
    SETTINGS_MODAL_RECT,
    TOP_BAR_RECT,
    TOP_BAR_TOGGLE_RECT,
    format_battery,
    format_gb_pair,
    format_load,
    format_percent,
    format_speed,
    format_storage_size,
    format_vram,
    select_aux_mode,
    temp_color,
    threshold_color,
)
from main import DeckBoardApp  # noqa: E402


def _sample_mac_payload(
    *,
    cpu_pct: float = 24.5,
    rx_en8: int = 12_500_000,
    tx_en8: int = 1_500_000,
    rx_en0: int = 200_000,
    tx_en0: int = 50_000,
) -> dict[str, Any]:
    return {
        "host": "Workstation-M",
        "platform": "Darwin",
        "timestamp": 1735000000.0,
        "cpu": {
            "percent": cpu_pct,
            "cores": [10.0, 22.0, 35.0, 48.0, 62.0, 18.0, 9.0, 14.0, 88.0, 33.0, 27.0, 15.0, 41.0, 20.0],
            "core_count": 14,
            "load": [1.82, 2.14, 2.05],
        },
        "mem": {
            "used": int(10.3 * (1024 ** 3)),
            "total": int(24.0 * (1024 ** 3)),
            "percent": 42.9,
            "swap_used": int(0.5 * (1024 ** 3)),
            "swap_total": int(2.0 * (1024 ** 3)),
            "swap_percent": 25.0,
        },
        "net": {
            "primary": "en8",
            "interfaces": {
                "en8": {"speed_rx": rx_en8, "speed_tx": tx_en8, "ip": "192.168.1.20"},
                "en0": {"speed_rx": rx_en0, "speed_tx": tx_en0, "ip": "192.168.1.21"},
            },
        },
        "disk": {
            "mount": "/",
            "used": int(455.0 * (1024 ** 3)),
            "free": int(85.4 * (1024 ** 3)),
            "total": int(540.4 * (1024 ** 3)),
            "percent": 91.0,
        },
        "battery": {"present": True, "percent": 41, "plugged": True},
        "temp": {"cpu": []},
        "gpu": [],
    }


def _sample_linux_gpu_payload() -> dict[str, Any]:
    payload = _sample_mac_payload(cpu_pct=71.2)
    payload["host"] = "Linux-GPU"
    payload["platform"] = "Linux"
    payload["battery"] = {"present": False, "percent": None, "plugged": None}
    payload["temp"] = {"cpu": [67.5, 64.0]}
    payload["gpu"] = [
        {
            "name": "RTX 4090",
            "load": 86.0,
            "mem_used": 12288,
            "mem_total": 24576,
            "mem_percent": 50.0,
            "temp": 73.0,
        }
    ]
    return payload


# ---------- 1. DeckClient 配置、原子落盘与 os.sync() ----------


def test_config_atomic_save_and_os_sync(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    cfg_path = tmp_path / "data" / "config.json"
    fsync_calls: list[int] = []
    replace_calls: list[tuple[Path, Path]] = []
    sync_calls: list[bool] = []

    real_fsync = os.fsync
    real_replace = os.replace

    def fake_fsync(fd: int) -> None:
        fsync_calls.append(fd)
        real_fsync(fd)

    def fake_replace(src: Path, dst: Path) -> None:
        replace_calls.append((Path(src), Path(dst)))
        real_replace(src, dst)

    monkeypatch.setattr(os, "fsync", fake_fsync)
    monkeypatch.setattr(os, "replace", fake_replace)
    monkeypatch.setattr(os, "sync", lambda: sync_calls.append(True), raising=False)

    cfg = DeckConfig(
        telemetry_url="http://10.79.64.2:8895/api/telemetry",
        view_mode="clock",
        pinned_nic="en8",
    )
    save_config(cfg_path, cfg)

    assert cfg_path.is_file()
    assert not cfg_path.with_name("config.json.tmp").exists()
    assert len(fsync_calls) == 1
    assert len(replace_calls) == 1
    assert replace_calls[0][0].name == "config.json.tmp"
    assert replace_calls[0][1] == cfg_path
    assert len(sync_calls) == 1

    loaded = load_config(cfg_path)
    assert loaded == cfg


def test_load_config_handles_missing_and_corrupt_json(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("PINEA_DECK_TELEMETRY_URL", raising=False)
    missing = tmp_path / "data" / "config.json"
    assert load_config(missing) == DeckConfig(telemetry_url="", view_mode="bento", pinned_nic="")

    missing.parent.mkdir(parents=True, exist_ok=True)
    missing.write_text("{broken json", encoding="utf-8")
    assert load_config(missing) == DeckConfig(telemetry_url="", view_mode="bento", pinned_nic="")

    missing.write_text(json.dumps({"telemetry_url": "http://1.2.3.4:8895", "view_mode": "unknown"}), encoding="utf-8")
    loaded = load_config(missing)
    assert loaded.telemetry_url == "http://1.2.3.4:8895"
    assert loaded.view_mode == "bento"


def test_is_valid_telemetry_url() -> None:
    assert is_valid_telemetry_url("http://10.79.64.2:8895/api/telemetry")
    assert is_valid_telemetry_url("https://monitor.local/api/telemetry")
    assert not is_valid_telemetry_url("")
    assert not is_valid_telemetry_url("ftp://10.79.64.2/file")
    assert not is_valid_telemetry_url("10.79.64.2:8895")
    assert not is_valid_telemetry_url("http://:8895/api/telemetry")
    assert not is_valid_telemetry_url("http://127.0.0.1:99999/api/telemetry")
    assert not is_valid_telemetry_url("http://127.0.0.1:0/api/telemetry")


# ---------- 2. DeckClient 退避、历史窗口、网卡切换与新旧 JSON 兼容 ----------


def test_client_backoff_and_instant_recovery(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(deck_client, "sync_filesystem", lambda: None)
    cfg_path = tmp_path / "data" / "config.json"
    save_config(cfg_path, DeckConfig(telemetry_url="http://127.0.0.1:8895/api/telemetry"))

    outcomes: list[Any] = [
        TimeoutError("t1"),
        TimeoutError("t2"),
        TimeoutError("t3"),
        TimeoutError("t4"),
        TimeoutError("t5"),
        _sample_mac_payload(cpu_pct=33.3),
        TimeoutError("t6"),
    ]
    idx = 0

    def fake_fetcher(_url: str, _timeout: float) -> dict[str, Any]:
        nonlocal idx
        item = outcomes[idx]
        idx += 1
        if isinstance(item, Exception):
            raise item
        return item

    client = DeckClient(cfg_path, fetcher=fake_fetcher)
    waits: list[tuple[bool, float]] = [client.poll_once() for _ in range(len(outcomes))]

    assert waits == [
        (False, 1.0),
        (False, 2.0),
        (False, 4.0),
        (False, 8.0),
        (False, 8.0),
        (True, 1.0),
        (False, 1.0),
    ]


def test_client_history_window_and_nic_switching(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    sync_count = 0

    def fake_sync() -> None:
        nonlocal sync_count
        sync_count += 1

    monkeypatch.setattr(deck_client, "sync_filesystem", fake_sync)
    cfg_path = tmp_path / "data" / "config.json"
    save_config(cfg_path, DeckConfig(telemetry_url="http://127.0.0.1:8895/api/telemetry"))

    tick = 0

    def fake_fetcher(_url: str, _timeout: float) -> dict[str, Any]:
        nonlocal tick
        tick += 1
        return _sample_mac_payload(
            cpu_pct=float(tick),
            rx_en8=tick * 1000,
            tx_en8=tick * 500,
            rx_en0=tick * 100,
            tx_en0=tick * 50,
        )

    client = DeckClient(cfg_path, fetcher=fake_fetcher, history_len=30)
    for _ in range(35):
        ok, wait = client.poll_once()
        assert ok is True
        assert wait == 1.0

    snap = client.get_snapshot()
    assert snap.active_nic == "en8"
    assert snap.available_nics == ("en8", "en0")
    assert len(snap.cpu_history) == 30
    assert snap.cpu_history[0] == 6.0
    assert snap.cpu_history[-1] == 35.0
    assert len(snap.net_rx_history) == 30
    assert snap.net_rx_history[-1] == 35_000
    assert snap.net_tx_history[-1] == 17_500

    # 切换网卡到 en0，应直接获得 en0 的滑动历史并持久化 pinned_nic
    next_nic = client.cycle_nic()
    assert next_nic == "en0"
    snap2 = client.get_snapshot()
    assert snap2.active_nic == "en0"
    assert snap2.pinned_nic == "en0"
    assert snap2.net_rx_history[-1] == 3_500
    assert snap2.net_tx_history[-1] == 1_750
    assert load_config(cfg_path).pinned_nic == "en0"
    assert sync_count >= 2


def test_client_dual_endpoint_fallback_and_config_hot_reload(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(deck_client, "sync_filesystem", lambda: None)
    cfg_path = tmp_path / "data" / "config.json"
    save_config(
        cfg_path,
        DeckConfig(
            telemetry_url="http://10.79.64.100:8895/api/telemetry",
            fallback_urls=("http://192.168.1.14:8895/api/telemetry",),
        ),
    )

    attempted: list[str] = []

    def fake_fetcher(url: str, _timeout: float) -> dict[str, Any]:
        attempted.append(url)
        if "10.79.64.100" in url:
            raise TimeoutError("usb unreachable")
        return _sample_mac_payload(cpu_pct=31.0)

    client = DeckClient(cfg_path, fetcher=fake_fetcher)
    ok, _ = client.poll_once()
    assert ok is True
    assert attempted == [
        "http://10.79.64.100:8895/api/telemetry",
        "http://192.168.1.14:8895/api/telemetry",
    ]
    assert client.get_snapshot().telemetry_url == "http://192.168.1.14:8895/api/telemetry"

    # 模拟桌面端经 SSH 外部原子更新 data/config.json -> 下一拍自动热重载新地址
    save_config(cfg_path, DeckConfig(telemetry_url="http://192.168.9.99:8895/api/telemetry"))
    attempted.clear()
    ok2, _ = client.poll_once()
    assert ok2 is True
    assert attempted == ["http://192.168.9.99:8895/api/telemetry"]
    assert client.get_snapshot().telemetry_url == "http://192.168.9.99:8895/api/telemetry"


def test_normalize_legacy_pc_monitor_json() -> None:
    legacy_flat = {
        "hostname": "OldPC",
        "cpu_percent": 55.2,
        "per_cpu": [40.0, 70.4],
        "load_avg": [0.9, 1.1, 1.2],
        "mem_used": 4 * (1024 ** 3),
        "mem_total": 16 * (1024 ** 3),
        "swap_used": 0,
        "swap_total": 0,
        "net_rx": 8192,
        "net_tx": 4096,
        "disk_used": 100 * (1024 ** 3),
        "disk_total": 200 * (1024 ** 3),
        "battery": 78,
        "cpu_temp": 63.5,
    }
    norm = normalize_telemetry(legacy_flat)
    assert norm["host"] == "OldPC"
    assert norm["cpu"]["percent"] == 55.2
    assert norm["cpu"]["core_count"] == 2
    assert norm["mem"]["percent"] == 25.0
    assert norm["mem"]["swap_percent"] == 0.0
    assert norm["net"]["primary"] == "net0"
    assert norm["net"]["interfaces"]["net0"]["speed_rx"] == 8192
    assert norm["net"]["interfaces"]["net0"]["speed_tx"] == 4096
    assert norm["disk"]["free"] == 100 * (1024 ** 3)
    assert norm["disk"]["percent"] == 50.0
    assert norm["battery"] == {"present": True, "percent": 78, "plugged": None}
    assert norm["temp"]["cpu"] == [63.5]

    legacy_nested_net = {
        "host": "LegacyBox",
        "cpu": {"total": 12.0, "cores": [12.0]},
        "memory": {"used": 0, "total": 0},
        "network": {"eth0": {"rx": 1234, "tx": 567, "ip": "10.0.0.5"}},
    }
    norm2 = normalize_telemetry(legacy_nested_net)
    assert norm2["mem"]["percent"] == 0.0
    assert norm2["net"]["primary"] == "eth0"
    assert norm2["net"]["interfaces"]["eth0"]["speed_rx"] == 1234
    assert norm2["net"]["interfaces"]["eth0"]["speed_tx"] == 567


# ---------- 3. DeckUI 几何无重叠、不越界与全视图渲染 ----------


def test_layout_geometry_non_overlapping_and_in_bounds() -> None:
    assert TOP_BAR_RECT.within(SCREEN_W, SCREEN_H)
    assert SETTINGS_BTN_RECT.w == 52 and SETTINGS_BTN_RECT.h == 48
    assert not TOP_BAR_TOGGLE_RECT.intersects(SETTINGS_BTN_RECT)
    assert TOP_BAR_TOGGLE_RECT.w + SETTINGS_BTN_RECT.w == SCREEN_W

    # Bento 2×2 四张等大卡片无重叠、无越界且间距 12px
    for card in BENTO_CARDS:
        assert card.within(SCREEN_W, SCREEN_H)
        assert card.w == 304 and card.h == 198
        assert not card.intersects(TOP_BAR_RECT)
    for i in range(len(BENTO_CARDS)):
        for j in range(i + 1, len(BENTO_CARDS)):
            assert not BENTO_CARDS[i].intersects(BENTO_CARDS[j])
    assert CARD_MEM.x - CARD_CPU.right == CARD_GAP
    assert CARD_NET.y - CARD_CPU.bottom == CARD_GAP

    # 极简大时钟视图无重叠、无越界
    assert CLOCK_MAIN_CARD.within(SCREEN_W, SCREEN_H)
    assert CLOCK_METRICS_CARD.within(SCREEN_W, SCREEN_H)
    assert not CLOCK_MAIN_CARD.intersects(TOP_BAR_RECT)
    assert not CLOCK_MAIN_CARD.intersects(CLOCK_METRICS_CARD)

    # 离线卡片、设置按钮与扫码视图不越界且按钮不重叠
    assert OFFLINE_CARD_RECT.within(SCREEN_W, SCREEN_H)
    assert OFFLINE_SCAN_BTN_RECT.within(SCREEN_W, SCREEN_H)
    assert SETTINGS_MODAL_RECT.within(SCREEN_W, SCREEN_H)
    for btn in SETTINGS_BUTTONS:
        assert btn.within(SCREEN_W, SCREEN_H)
        assert SETTINGS_MODAL_RECT.contains(btn.x, btn.y)
        assert SETTINGS_MODAL_RECT.contains(btn.right - 1, btn.bottom - 1)
    for i in range(len(SETTINGS_BUTTONS)):
        for j in range(i + 1, len(SETTINGS_BUTTONS)):
            assert not SETTINGS_BUTTONS[i].intersects(SETTINGS_BUTTONS[j])
    assert QR_VIEW_RECT.within(SCREEN_W, SCREEN_H)
    assert BTN_QR_CANCEL_TOP.within(SCREEN_W, SCREEN_H)
    assert BTN_QR_CANCEL_BOTTOM.within(SCREEN_W, SCREEN_H)


def _assert_all_primitives_in_bounds(canvas: RecordingCanvas) -> None:
    for r in canvas.rects:
        assert 0 <= r["x"] and 0 <= r["y"], f"rect 越界: {r}"
        assert r["x"] + r["w"] <= SCREEN_W and r["y"] + r["h"] <= SCREEN_H, f"rect 越界: {r}"
    for ln in canvas.lines:
        assert 0 <= ln["x1"] <= SCREEN_W and 0 <= ln["x2"] <= SCREEN_W, f"line 越界: {ln}"
        assert 0 <= ln["y1"] <= SCREEN_H and 0 <= ln["y2"] <= SCREEN_H, f"line 越界: {ln}"


def _make_snapshot(
    *,
    data: dict[str, Any] | None,
    view_mode: str = "bento",
    status: str = "online",
    connected: bool = True,
    telemetry_url: str = "http://10.79.64.2:8895/api/telemetry",
    active_nic: str = "en8",
    available_nics: tuple[str, ...] = ("en8", "en0"),
) -> DeckSnapshot:
    return DeckSnapshot(
        telemetry_url=telemetry_url,
        view_mode=view_mode,
        pinned_nic="",
        status=status,
        connected=connected,
        last_error="" if connected else "连接超时",
        last_ok_ts=100.0 if connected else 0.0,
        retry_in_s=2.0 if not connected else 1.0,
        version=1,
        data=data,
        active_nic=active_nic,
        available_nics=available_nics,
        cpu_history=(15.0, 22.0, 24.5),
        net_rx_history=(1_000_000, 5_000_000, 12_500_000),
        net_tx_history=(500_000, 900_000, 1_500_000),
    )


def test_render_bento_mac_vs_linux_gpu_adaptive_card() -> None:
    ui = DeckUI()
    canvas = RecordingCanvas()
    fixed_dt = datetime(2026, 12, 22, 14, 35, 9)

    mac_data = normalize_telemetry(_sample_mac_payload())
    assert select_aux_mode(mac_data) == "disk_load"
    ui.render(canvas, _make_snapshot(data=mac_data), now=fixed_dt)
    _assert_all_primitives_in_bounds(canvas)

    assert canvas.cleared_color == COLOR_BG
    texts = canvas.all_text_strings()
    assert "Workstation-M" in texts
    assert "12-22 14:35:09" in texts
    assert "41%⚡" in texts
    assert "CPU" in texts and "14C" in texts and "24.5%" in texts
    assert "MEMORY" in texts and "10.3 / 24.0 GB" in texts
    assert "NET · en8" in texts and "切 1/2" in texts
    assert "DISK & LOAD" in texts
    assert "85.4 GB 可用" in texts
    assert "91%" in texts
    assert "1.82 · 2.14 · 2.05" in texts

    # 切换到带温度与 GPU 的 Linux 主机，第 4 卡片自动切换为 TEMP & GPU
    linux_data = normalize_telemetry(_sample_linux_gpu_payload())
    assert select_aux_mode(linux_data) == "temp_gpu"
    ui.render(canvas, _make_snapshot(data=linux_data), now=fixed_dt)
    _assert_all_primitives_in_bounds(canvas)
    texts_gpu = canvas.all_text_strings()
    assert "TEMP & GPU" in texts_gpu
    assert "68°C" in texts_gpu
    assert any("GPU 86%" in t for t in texts_gpu)
    assert "VRAM 12.0 / 24.0 GB" in texts_gpu
    assert "DISK & LOAD" not in texts_gpu


def test_render_clock_offline_settings_and_qr_views() -> None:
    ui = DeckUI()
    canvas = RecordingCanvas()
    fixed_dt = datetime(2026, 12, 22, 14, 35, 9)
    mac_data = normalize_telemetry(_sample_mac_payload())

    # 大时钟视图
    ui.render(canvas, _make_snapshot(data=mac_data, view_mode="clock"), now=fixed_dt)
    _assert_all_primitives_in_bounds(canvas)
    clock_texts = canvas.all_text_strings()
    assert "14:35:09" in clock_texts
    assert any("2026-12-22 周二" in t and "Workstation-M" in t for t in clock_texts)
    assert "CPU" in clock_texts and "MEM" in clock_texts and "NET" in clock_texts

    # 离线深色卡片（绝不白屏）
    offline_snap = _make_snapshot(data=None, status="offline", connected=False)
    ui.render(canvas, offline_snap, now=fixed_dt)
    _assert_all_primitives_in_bounds(canvas)
    assert canvas.cleared_color == COLOR_BG
    off_texts = canvas.all_text_strings()
    assert "主机连接已断开" in off_texts
    assert "http://10.79.64.2:8895/api/telemetry" in off_texts
    assert "扫码改地址" in off_texts

    # 设置遮罩
    ui.open_settings()
    ui.render(canvas, _make_snapshot(data=mac_data), now=fixed_dt)
    _assert_all_primitives_in_bounds(canvas)
    assert canvas.overlay_count == 1
    set_texts = canvas.all_text_strings()
    assert "扫码改地址" in set_texts
    assert "返回桌面" in set_texts
    assert "关闭" in set_texts

    # 扫码视图
    ui.open_qr_scan()
    fake_frame = object()
    ui.render(canvas, offline_snap, now=fixed_dt, qr_frame=fake_frame)
    _assert_all_primitives_in_bounds(canvas)
    assert len(canvas.images) == 1
    assert canvas.images[0]["x"] == QR_VIEW_RECT.x and canvas.images[0]["y"] == QR_VIEW_RECT.y
    assert canvas.images[0]["img"] is fake_frame


def test_touch_hit_testing_all_interactions() -> None:
    ui = DeckUI()
    online_snap = _make_snapshot(data=normalize_telemetry(_sample_mac_payload()), view_mode="bento", connected=True)

    # 顶栏非齿轮区 -> 切换视图
    assert ui.handle_touch(200, 24, online_snap) == "toggle_view"
    # 网络卡片 -> 切换网卡
    assert ui.handle_touch(CARD_NET.cx, CARD_NET.cy, online_snap) == "cycle_nic"
    # 右上齿轮热区 -> 打开设置遮罩
    assert ui.handle_touch(SETTINGS_BTN_RECT.cx, SETTINGS_BTN_RECT.cy, online_snap) == "open_settings"
    assert ui.overlay == "settings"

    # 设置遮罩内 3 按钮
    assert ui.handle_touch(BTN_CLOSE_MENU.cx, BTN_CLOSE_MENU.cy, online_snap) == "close_settings"
    assert ui.overlay == "none"

    ui.open_settings()
    assert ui.handle_touch(10, 10, online_snap) == "close_settings"  # 点弹窗外关闭
    ui.open_settings()
    assert ui.handle_touch(BTN_EXIT_DESKTOP.cx, BTN_EXIT_DESKTOP.cy, online_snap) == "exit_app"
    assert ui.handle_touch(BTN_SCAN_QR.cx, BTN_SCAN_QR.cy, online_snap) == "start_qr_scan"
    assert ui.overlay == "qr_scan"
    assert ui.handle_touch(BTN_QR_CANCEL_BOTTOM.cx, BTN_QR_CANCEL_BOTTOM.cy, online_snap) == "cancel_qr_scan"
    assert ui.overlay == "none"


def test_formatting_and_zero_division_guards() -> None:
    assert threshold_color(20.0) == COLOR_GREEN
    assert threshold_color(60.0) == COLOR_AMBER
    assert threshold_color(85.0) == COLOR_RED
    assert temp_color(55.0) == COLOR_GREEN
    assert temp_color(70.0) == COLOR_AMBER
    assert temp_color(88.0) == COLOR_RED

    assert format_percent(math.nan) == "0%"
    assert format_percent(-5.0) == "0.0%"
    assert format_percent(150.0, decimals=0) == "100%"
    assert format_gb_pair(0, 0) == "0.0 / 0.0 GB"
    assert format_storage_size(0) == "0 KB"
    assert format_speed(0) == "0 B/s"
    assert format_speed(1536) == "1.5 KB/s"
    assert format_speed(12.4 * 1024 * 1024) == "12.4 MB/s"
    assert format_battery({"present": True, "percent": 41, "plugged": True}) == ("41%⚡", COLOR_GREEN)
    assert format_battery({"present": True, "percent": 15, "plugged": False}) == ("15%", COLOR_RED)
    assert format_battery({"present": False, "percent": None, "plugged": None})[0] == ""
    assert format_load([]) == "-- · -- · --"
    assert format_vram(0, 0) == "VRAM --"
    assert format_vram(4096, 24576) == "VRAM 4.0 / 24.0 GB"
    assert format_vram(4 * (1024 ** 3), 24 * (1024 ** 3)) == "VRAM 4.0 / 24.0 GB"


# ---------- 4. DeckBoardApp 相机按需生命周期、Func 按键与资源校验 ----------


class _FakeDisplay:
    def __init__(self) -> None:
        self.frames: list[Any] = []
        self.closed = False

    def show(self, img: Any) -> None:
        self.frames.append(img)

    def close(self) -> None:
        self.closed = True


class _FakeTouch:
    def __init__(self) -> None:
        self.queue: list[tuple[int, int, int]] = []
        self.closed = False

    def read(self) -> tuple[int, int, int]:
        if self.queue:
            return self.queue.pop(0)
        return (0, 0, 0)

    def close(self) -> None:
        self.closed = True


class _FakeQRCode:
    def __init__(self, text: str) -> None:
        self._text = text

    def payload(self) -> str:
        return self._text


class _FakeFrame:
    def __init__(self, codes: list[_FakeQRCode]) -> None:
        self._codes = codes

    def find_qrcodes(self) -> list[_FakeQRCode]:
        return self._codes


class _FakeCamera:
    def __init__(self, frames: list[Any]) -> None:
        self._frames = list(frames)
        self.closed = False

    def read(self) -> Any:
        if not self._frames:
            return _FakeFrame([])
        nxt = self._frames.pop(0)
        if isinstance(nxt, Exception):
            raise nxt
        return nxt

    def close(self) -> None:
        self.closed = True


def test_board_app_camera_on_demand_qr_save_and_func_exit(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    sync_calls: list[bool] = []
    monkeypatch.setattr(os, "sync", lambda: sync_calls.append(True), raising=False)

    cfg_path = tmp_path / "data" / "config.json"
    client = DeckClient(cfg_path, fetcher=lambda _u, _t: _sample_mac_payload())
    ui = DeckUI()
    canvas = RecordingCanvas()
    disp = _FakeDisplay()
    touch = _FakeTouch()
    created_cams: list[_FakeCamera] = []
    now_mono = [10.0]

    def cam_factory(w: int, h: int) -> _FakeCamera:
        assert (w, h) == (320, 240)
        cam = _FakeCamera([_FakeFrame([_FakeQRCode("http://192.168.1.99:8895/api/telemetry")])])
        created_cams.append(cam)
        return cam

    app = DeckBoardApp(
        client=client,
        ui=ui,
        canvas=canvas,
        display=disp,
        touchscreen=touch,
        camera_factory=cam_factory,
        monotonic_fn=lambda: now_mono[0],
        now_fn=lambda: datetime(2026, 12, 22, 14, 35, 9),
    )

    # 普通监控态绝不打开摄像头
    assert app.step() is True
    assert len(created_cams) == 0

    # Func 短按（0.2s）打开设置遮罩，仍不打开摄像头
    app.on_key_event(1, 1)
    now_mono[0] += 0.2
    app.on_key_event(1, 0)
    assert app.step() is True
    assert ui.overlay == "settings"
    assert len(created_cams) == 0

    # 点击「扫码改地址」-> 开启相机并识别到 http:// 二维码 -> 保存配置并立刻关闭相机
    now_mono[0] += 0.3
    touch.queue.append((BTN_SCAN_QR.cx, BTN_SCAN_QR.cy, 1))
    assert app.step() is True
    assert len(created_cams) == 1
    assert created_cams[0].closed is True
    assert ui.overlay == "none"
    assert load_config(cfg_path).telemetry_url == "http://192.168.1.99:8895/api/telemetry"

    # Func 长按 >= 1.5s 立刻触发退出，close() 释放句柄并调用 os.sync()
    now_mono[0] += 0.5
    app.on_key_event(1, 1)
    now_mono[0] += 1.6
    assert app.step() is False
    assert app.exit_requested is True

    sync_before_close = len(sync_calls)
    app.close()
    assert disp.closed is True
    assert touch.closed is True
    assert len(sync_calls) == sync_before_close + 1


def test_board_app_closes_camera_on_read_error(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(deck_client, "sync_filesystem", lambda: None)
    cfg_path = tmp_path / "data" / "config.json"
    client = DeckClient(cfg_path, fetcher=lambda _u, _t: _sample_mac_payload())
    ui = DeckUI()
    canvas = RecordingCanvas()
    disp = _FakeDisplay()
    touch = _FakeTouch()
    created_cams: list[_FakeCamera] = []

    def cam_factory(_w: int, _h: int) -> _FakeCamera:
        cam = _FakeCamera([RuntimeError("AX_POOL timeout")])
        created_cams.append(cam)
        return cam

    app = DeckBoardApp(
        client=client,
        ui=ui,
        canvas=canvas,
        display=disp,
        touchscreen=touch,
        camera_factory=cam_factory,
    )
    ui.open_qr_scan()
    assert app.step() is True
    assert len(created_cams) == 1
    assert created_cams[0].closed is True
    # 读帧失败后不再热循环反复重开相机
    assert app.step() is True
    assert len(created_cams) == 1
    app.close()


def test_maix_canvas_renders_and_avoids_emoji_tofu() -> None:
    class _FakeColor:
        @staticmethod
        def from_rgb(r: int, g: int, b: int) -> tuple[int, int, int]:
            return (r, g, b)

    class _FakeImg:
        def __init__(self, w: int, h: int, _fmt: Any = None) -> None:
            self.size = (w, h)
            self.strings: list[str] = []
            self.string_thicknesses: list[int | None] = []
            self.lines: int = 0
            self.rects: int = 0

        def draw_rect(self, *_args: Any, **_kwargs: Any) -> None:
            self.rects += 1

        def draw_line(self, *_args: Any, **_kwargs: Any) -> None:
            self.lines += 1

        def draw_circle(self, *_args: Any, **_kwargs: Any) -> None:
            pass

        def draw_string(self, _x: int, _y: int, text: str, *_args: Any, **kwargs: Any) -> None:
            self.strings.append(text)
            self.string_thicknesses.append(kwargs.get("thickness"))

        def draw_image(self, *_args: Any, **_kwargs: Any) -> None:
            pass

    measured_thicknesses: list[int | None] = []

    class _FakeMaixImageMod:
        class Format:
            FMT_RGB888 = 1

        Color = _FakeColor
        Image = _FakeImg

        @staticmethod
        def string_size(text: str, **kwargs: Any) -> tuple[int, int]:
            measured_thicknesses.append(kwargs.get("thickness"))
            return (len(text) * 10, 18)

    canvas = MaixCanvas(SCREEN_W, SCREEN_H, image_mod=_FakeMaixImageMod)
    ui = DeckUI()
    snap = _make_snapshot(data=normalize_telemetry(_sample_mac_payload()))
    ui.render(canvas, snap, now=datetime(2026, 12, 22, 14, 35, 9))

    assert canvas.image.rects > 10
    assert canvas.image.lines > 5
    assert all("⚡" not in s for s in canvas.image.strings)
    assert any("41%" in s for s in canvas.image.strings)
    # MaixPy draw_string/string_size 必须使用 thickness=-1 实心填充字形，避免大字号出现镂空描边
    assert canvas.image.string_thicknesses and all(t == -1 for t in canvas.image.string_thicknesses)
    assert measured_thicknesses and all(t == -1 for t in measured_thicknesses)


def test_board_manifest_and_minimalist_icon_assets() -> None:
    app_yaml = BOARD_DIR / "app.yaml"
    icon_svg = BOARD_DIR / "icon.svg"
    icon_png = BOARD_DIR / "icon.png"

    assert app_yaml.is_file()
    manifest_text = app_yaml.read_text(encoding="utf-8")
    for required in (
        "id: pinea_deck",
        "name: Pinea Deck",
        "name[zh]: Pinea Deck 副屏",
        "version: 0.1.0",
        "author: PineaDeck",
        "icon: icon.png",
        "desc[zh]: 深色 Bento 桌面性能副屏与时钟",
    ):
        assert required in manifest_text

    assert icon_svg.is_file()
    svg_text = icon_svg.read_text(encoding="utf-8")
    assert "<svg" in svg_text and svg_text.count("<rect") == 5

    assert icon_png.is_file()
    png_bytes = icon_png.read_bytes()
    assert png_bytes[:8] == b"\x89PNG\r\n\x1a\n"
    # 解析 PNG IHDR 宽高确认 128×128
    width = int.from_bytes(png_bytes[16:20], "big")
    height = int.from_bytes(png_bytes[20:24], "big")
    assert (width, height) == (128, 128)


# ---------- 5. 跨模块契约、竞态与 UI/相机边界回归测试 ----------


def test_telemetry_gpu_schema_contract_into_board_normalize_and_ui(monkeypatch: pytest.MonkeyPatch) -> None:
    csv_stdout = (
        "NVIDIA GeForce RTX 4090, 64.5, 8192, 24576, 68\n"
        "NVIDIA L4, [N/A], 4096, 24576, [N/A]\n"
    )
    monkeypatch.setattr(
        "pinea_deck.telemetry.subprocess.run",
        lambda *_a, **_kw: subprocess.CompletedProcess([], 0, csv_stdout, ""),
    )
    emitted_gpus = _probe_nvidia_gpu("/usr/bin/nvidia-smi")

    raw_payload = _sample_mac_payload()
    raw_payload["gpu"] = emitted_gpus
    norm = normalize_telemetry(raw_payload)

    assert len(norm["gpu"]) == 2
    assert norm["gpu"][0] == {
        "name": "NVIDIA GeForce RTX 4090",
        "load": 64.5,
        "mem_used": 8192.0,
        "mem_total": 24576.0,
        "mem_percent": 33.3,
        "temp": 68.0,
    }
    assert norm["gpu"][1] == {
        "name": "NVIDIA L4",
        "load": 0.0,
        "mem_used": 4096.0,
        "mem_total": 24576.0,
        "mem_percent": 16.7,
        "temp": None,
    }

    ui = DeckUI()
    canvas = RecordingCanvas()
    ui.render(canvas, _make_snapshot(data=norm), now=datetime(2026, 12, 22, 14, 35, 9))
    texts = canvas.all_text_strings()
    assert "TEMP & GPU" in texts
    assert "64%" in texts or "65%" in texts
    assert "68°C" in texts
    assert "VRAM 8.0 / 24.0 GB" in texts


def test_client_poll_once_discards_stale_inflight_result_and_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(deck_client, "sync_filesystem", lambda: None)
    cfg_path = tmp_path / "data" / "config.json"
    old_url = "http://10.79.64.2:8895/api/telemetry"
    new_url = "http://192.168.1.99:8895/api/telemetry"
    save_config(cfg_path, DeckConfig(telemetry_url=old_url))

    # Case 1: 旧 URL 拉取成功返回前，URL 已被切换 -> 丢弃旧数据，保持新 URL 的 connecting 状态
    in_fetch = threading.Event()
    proceed = threading.Event()

    def slow_success_fetcher(_url: str, _timeout: float) -> dict[str, Any]:
        in_fetch.set()
        proceed.wait(timeout=2.0)
        return _sample_mac_payload(cpu_pct=99.0)

    client = DeckClient(cfg_path, fetcher=slow_success_fetcher)
    poll_outcome: list[tuple[bool, float]] = []
    t = threading.Thread(target=lambda: poll_outcome.append(client.poll_once()))
    t.start()
    assert in_fetch.wait(timeout=1.0)
    client.set_telemetry_url(new_url)
    proceed.set()
    t.join(timeout=2.0)

    assert poll_outcome == [(False, 0.0)]
    snap = client.get_snapshot()
    assert snap.telemetry_url == new_url
    assert snap.status == "connecting"
    assert snap.connected is False
    assert snap.data is None
    assert snap.cpu_history == ()

    # Case 2: 旧 URL 拉取抛异常前，URL 已被切换 -> 丢弃旧错误，不标 offline，不增退避
    in_fetch.clear()
    proceed.clear()
    third_url = "http://192.168.1.100:8895/api/telemetry"

    def slow_error_fetcher(_url: str, _timeout: float) -> dict[str, Any]:
        in_fetch.set()
        proceed.wait(timeout=2.0)
        raise TimeoutError("stale timeout")

    client2 = DeckClient(cfg_path, fetcher=slow_error_fetcher)
    poll_outcome2: list[tuple[bool, float]] = []
    t2 = threading.Thread(target=lambda: poll_outcome2.append(client2.poll_once()))
    t2.start()
    assert in_fetch.wait(timeout=1.0)
    client2.set_telemetry_url(third_url)
    proceed.set()
    t2.join(timeout=2.0)

    assert poll_outcome2 == [(False, 0.0)]
    snap2 = client2.get_snapshot()
    assert snap2.telemetry_url == third_url
    assert snap2.status == "connecting"
    assert snap2.last_error == ""
    assert snap2.retry_in_s == 1.0

    # Case 3: save_config 抛出 OSError 时内存中的 telemetry_url 不得被提前污染
    monkeypatch.setattr(deck_client, "save_config", lambda *_a, **_kw: (_ for _ in ()).throw(OSError("disk full")))
    with pytest.raises(OSError, match="disk full"):
        client2.set_telemetry_url("http://192.168.1.200:8895/api/telemetry")
    assert client2.get_snapshot().telemetry_url == third_url


def test_deck_ui_cjk_host_clamping_font_error_and_rounded_borders(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    # 1. 长 CJK 主机名在顶栏按像素宽度裁剪（<= 210px）且绝不与居中时钟重叠
    ui = DeckUI()
    canvas = RecordingCanvas()
    payload = _sample_mac_payload()
    payload["host"] = "我的超长中文工作站服务器测试主机名称"
    snap = _make_snapshot(data=normalize_telemetry(payload))
    ui.render(canvas, snap, now=datetime(2026, 12, 22, 14, 35, 9))

    host_entry = next(t for t in canvas.texts if t["x"] == 34 and t["y"] == 14)
    clock_entry = next(t for t in canvas.texts if t["x"] == 312 and t["align"] == "center")
    host_w, _ = canvas.measure_text(host_entry["text"], size=host_entry["size"])
    clock_w, _ = canvas.measure_text(clock_entry["text"], size=clock_entry["size"])
    assert host_w <= 210
    assert host_entry["x"] + host_w < clock_entry["x"] - clock_w // 2
    assert host_entry["text"].endswith("…")

    # 2. MaixCanvas.load_font 返回非零错误码时不注册字体，不置位 _has_cjk_font；圆角边框不退化为直角 draw_rect
    fake_font = tmp_path / "SourceHanSansCN-Regular.otf"
    fake_font.write_bytes(b"fake")
    monkeypatch.setattr("deck_ui.BOARD_FONT_CANDIDATES", (fake_font,))

    class _FakeColor:
        @staticmethod
        def from_rgb(r: int, g: int, b: int) -> tuple[int, int, int]:
            return (r, g, b)

    class _FakeImg:
        def __init__(self, w: int, h: int, _fmt: Any = None) -> None:
            self.rect_calls: list[tuple[int, int, int, int, int]] = []
            self.line_calls: list[tuple[int, int, int, int]] = []

        def draw_rect(self, x: int, y: int, w: int, h: int, _col: Any, thickness: int = 1) -> None:
            self.rect_calls.append((x, y, w, h, thickness))

        def draw_line(self, x1: int, y1: int, x2: int, y2: int, _col: Any, thickness: int = 1) -> None:
            self.line_calls.append((x1, y1, x2, y2))

        def draw_circle(self, *_args: Any, **_kwargs: Any) -> None:
            pass

        def draw_string(self, *_args: Any, **_kwargs: Any) -> None:
            pass

        def draw_image(self, *_args: Any, **_kwargs: Any) -> None:
            pass

    class _FailingFontMod:
        Color = _FakeColor
        Image = _FakeImg

        @staticmethod
        def load_font(_name: str, _path: str, size: int = 16) -> int:
            return 1  # 非零错误码

    c_fail = MaixCanvas(SCREEN_W, SCREEN_H, image_mod=_FailingFontMod)
    assert c_fail._has_cjk_font is False
    assert c_fail._font_map == {}

    class _BoolFalseFontMod:
        Color = _FakeColor
        Image = _FakeImg

        @staticmethod
        def load_font(_name: str, _path: str, size: int = 16) -> bool:
            return False

    c_bool_fail = MaixCanvas(SCREEN_W, SCREEN_H, image_mod=_BoolFalseFontMod)
    assert c_bool_fail._has_cjk_font is False
    assert c_bool_fail._font_map == {}

    # 圆角边框使用缩进直线 + 拐角折线绘制，不调用直角 draw_rect
    c_fail.image.rect_calls.clear()
    c_fail.image.line_calls.clear()
    c_fail.draw_rect(10, 20, 100, 80, (255, 255, 255), fill=False, thickness=1, radius=10)
    assert c_fail.image.rect_calls == []
    assert len(c_fail.image.line_calls) >= 16
    for x1, y1, x2, y2 in c_fail.image.line_calls:
        assert 10 <= x1 <= 109 and 10 <= x2 <= 109
        assert 20 <= y1 <= 99 and 20 <= y2 <= 99

    # 极小尺寸圆角矩形不得产生零宽填充或反向直边
    c_fail.image.rect_calls.clear()
    c_fail.image.line_calls.clear()
    c_fail.draw_rect(10, 20, 4, 4, (255, 255, 255), fill=True, radius=2)
    assert all(rw > 0 and rh > 0 for _x, _y, rw, rh, _t in c_fail.image.rect_calls)
    c_fail.draw_rect(10, 20, 10, 10, (255, 255, 255), fill=False, thickness=1, radius=10)
    assert c_fail.image.line_calls[0][0] <= c_fail.image.line_calls[0][2]  # top edge left->right
    assert c_fail.image.line_calls[2][1] <= c_fail.image.line_calls[2][3]  # left edge top->bottom


def test_board_app_non_http_qr_feedback_import_error_and_func_cancel_reset(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(deck_client, "sync_filesystem", lambda: None)
    cfg_path = tmp_path / "data" / "config.json"
    client = DeckClient(cfg_path, fetcher=lambda _u, _t: _sample_mac_payload())
    ui = DeckUI()
    canvas = RecordingCanvas()
    disp = _FakeDisplay()
    touch = _FakeTouch()
    now_mono = [20.0]

    # 1. 非 HTTP 二维码应给出明确错误反馈并保持扫码；下一帧合法 HTTP 二维码保存并关闭相机
    cams: list[_FakeCamera] = []

    def cam_factory(_w: int, _h: int) -> _FakeCamera:
        cam = _FakeCamera(
            [
                _FakeFrame([_FakeQRCode("WIFI:T:WPA;S:Lab;P:1234;;")]),
                _FakeFrame([_FakeQRCode("http://192.168.1.55:8895/api/telemetry")]),
            ]
        )
        cams.append(cam)
        return cam

    app = DeckBoardApp(
        client=client,
        ui=ui,
        canvas=canvas,
        display=disp,
        touchscreen=touch,
        camera_factory=cam_factory,
        monotonic_fn=lambda: now_mono[0],
        now_fn=lambda: datetime(2026, 12, 22, 14, 35, 9),
    )
    ui.open_qr_scan()
    assert app.step() is True
    assert ui.overlay == "qr_scan"
    assert ui.qr_has_error is True
    assert "http" in ui.qr_status_text.lower()
    assert cams[0].closed is False

    assert app.step() is True
    assert ui.overlay == "none"
    assert cams[0].closed is True
    assert load_config(cfg_path).telemetry_url == "http://192.168.1.55:8895/api/telemetry"
    app.close()

    # 2. 相机模块导入失败时应置位 _cam_failed，避免 40ms 重试风暴，且取景框保留错误提示不显示"正在开启摄像头..."
    import_attempts = 0
    real_import = builtins.__import__

    def fake_import(name: str, *args: Any, **kwargs: Any) -> Any:
        nonlocal import_attempts
        if name == "maix":
            import_attempts += 1
            raise ImportError("no maix module")
        return real_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", fake_import)
    ui2 = DeckUI()
    canvas2 = RecordingCanvas()
    app2 = DeckBoardApp(
        client=client,
        ui=ui2,
        canvas=canvas2,
        display=_FakeDisplay(),
        touchscreen=_FakeTouch(),
        camera_factory=None,
        monotonic_fn=lambda: now_mono[0],
        now_fn=lambda: datetime(2026, 12, 22, 14, 35, 9),
    )
    ui2.open_qr_scan()
    assert app2.step() is True
    assert app2._cam_failed is True
    assert import_attempts == 1
    rendered_texts = canvas2.all_text_strings()
    assert "正在开启摄像头..." not in rendered_texts
    assert any("相机模块不可用" in t for t in rendered_texts)

    # 再次 step() 不得反复触发 import
    assert app2.step() is True
    assert import_attempts == 1

    # 3. Func 短按取消扫码时应重置 _cam_failed = False
    app2.on_key_event(1, 1)
    now_mono[0] += 0.15
    app2.on_key_event(1, 0)
    assert app2.step() is True
    assert ui2.overlay == "none"
    assert app2._cam_failed is False
    app2.close()
