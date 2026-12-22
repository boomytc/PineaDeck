"""board_sdk/pinea_board 原生 SDK 与 plugins/sys_monitor/board 全生命周期单元测试。"""

from __future__ import annotations

from datetime import datetime
import os
from pathlib import Path
import sys
from typing import Any

import pytest

PRODUCT_ROOT = Path(__file__).resolve().parents[1]
SDK_ROOT = PRODUCT_ROOT / "board_sdk"
MONITOR_BOARD_DIR = PRODUCT_ROOT / "plugins" / "sys_monitor" / "board"
for p in (str(SDK_ROOT), str(MONITOR_BOARD_DIR)):
    if p not in sys.path:
        sys.path.insert(0, p)

from client import MonitorClient, MonitorConfig, MonitorSnapshot  # noqa: E402
from main import SysMonitorBoardApp  # noqa: E402
from pinea_board.canvas import MaixCanvas, RecordingCanvas, SCREEN_H, SCREEN_W  # noqa: E402
from pinea_board.config_store import JsonConfigStore, is_valid_http_url  # noqa: E402
from pinea_board.input import FuncKeyTracker, TouchDebouncer  # noqa: E402
from pinea_board.qr_scanner import BTN_QR_CANCEL_BOTTOM, QR_VIEW_RECT  # noqa: E402
from ui import (  # noqa: E402
    BENTO_CARDS,
    BTN_EXIT_DESKTOP,
    BTN_SCAN_QR,
    CARD_NET,
    MonitorUI,
    OFFLINE_SCAN_BTN_RECT,
    SETTINGS_BTN_RECT,
    TOP_BAR_TOGGLE_RECT,
    select_aux_mode,
)


def _sample_payload(*, cpu_pct: float = 24.5, rx_en8: int = 12_500_000, tx_en8: int = 1_500_000) -> dict[str, Any]:
    return {
        "host": "Workstation-M",
        "platform": "darwin",
        "timestamp": 1735000000.0,
        "cpu": {"percent": cpu_pct, "cores": [10.0, 22.0, 35.0, 48.0], "core_count": 4, "load": [1.82, 2.14, 2.05]},
        "mem": {
            "used": int(10.3 * (1024**3)),
            "total": int(24.0 * (1024**3)),
            "percent": 42.9,
            "swap_used": int(0.5 * (1024**3)),
            "swap_total": int(2.0 * (1024**3)),
            "swap_percent": 25.0,
        },
        "net": {
            "primary": "en8",
            "interfaces": {
                "en8": {"speed_rx": rx_en8, "speed_tx": tx_en8, "ip": "192.168.1.20"},
                "en0": {"speed_rx": 200_000, "speed_tx": 50_000, "ip": "192.168.1.21"},
            },
        },
        "disk": {"mount": "/", "used": int(455 * (1024**3)), "free": int(85.4 * (1024**3)), "total": int(540.4 * (1024**3)), "percent": 84.2},
        "battery": {"present": True, "percent": 80, "plugged": True},
        "temp": {"cpu": []},
        "gpu": [],
    }


def test_json_config_store_atomic_save_and_hot_reload(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    cfg_path = tmp_path / "data" / "config.json"
    sync_calls: list[bool] = []
    monkeypatch.setattr(os, "sync", lambda: sync_calls.append(True), raising=False)

    store = JsonConfigStore(cfg_path)
    assert store.load() == {}
    store.save({"endpoint_url": "http://10.79.64.2:8895/api/plugins/sys_monitor/telemetry", "view_mode": "clock"})
    assert cfg_path.is_file()
    assert len(sync_calls) == 1
    assert store.reload_if_changed() == (False, {})

    # 模拟外部 SSH 原子更新文件
    cfg_path.write_text('{"endpoint_url": "http://192.168.1.14:8895/api/plugins/sys_monitor/telemetry"}\n', encoding="utf-8")
    changed, loaded = store.reload_if_changed()
    assert changed is True
    assert loaded["endpoint_url"] == "http://192.168.1.14:8895/api/plugins/sys_monitor/telemetry"


def test_is_valid_http_url() -> None:
    assert is_valid_http_url("http://10.79.64.2:8895/api/plugins/sys_monitor/telemetry")
    assert is_valid_http_url("https://monitor.local/api/plugins/sys_monitor/telemetry")
    assert not is_valid_http_url("")
    assert not is_valid_http_url("ftp://10.79.64.2/x")
    assert not is_valid_http_url("http://127.0.0.1:99999/x")


def test_monitor_client_dual_endpoint_fallback_and_hot_reload(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("pinea_board.config_store.sync_filesystem", lambda: None)
    cfg_path = tmp_path / "data" / "config.json"
    JsonConfigStore(cfg_path).save(
        MonitorConfig(
            endpoint_url="http://10.79.64.100:8895/api/plugins/sys_monitor/telemetry",
            fallback_urls=("http://192.168.1.14:8895/api/plugins/sys_monitor/telemetry",),
        ).to_dict()
    )

    attempted: list[str] = []

    def fake_fetcher(url: str, _timeout: float) -> dict[str, Any]:
        attempted.append(url)
        if "10.79.64.100" in url:
            raise TimeoutError("usb offline")
        return _sample_payload(cpu_pct=31.0)

    client = MonitorClient(cfg_path, fetcher=fake_fetcher)
    ok, wait_s = client.poll_once()
    assert ok is True and wait_s == 1.0
    assert attempted == [
        "http://10.79.64.100:8895/api/plugins/sys_monitor/telemetry",
        "http://192.168.1.14:8895/api/plugins/sys_monitor/telemetry",
    ]
    assert client.get_snapshot().endpoint_url == "http://192.168.1.14:8895/api/plugins/sys_monitor/telemetry"

    # 外部热更新新地址后下次轮询立即切换
    JsonConfigStore(cfg_path).save({"endpoint_url": "http://192.168.9.99:8895/api/plugins/sys_monitor/telemetry"})
    attempted.clear()
    ok2, _ = client.poll_once()
    assert ok2 is True
    assert attempted == ["http://192.168.9.99:8895/api/plugins/sys_monitor/telemetry"]
    assert client.get_snapshot().endpoint_url == "http://192.168.9.99:8895/api/plugins/sys_monitor/telemetry"


def test_func_key_tracker_and_touch_debouncer() -> None:
    now = [10.0]
    tracker = FuncKeyTracker(long_press_s=1.5, monotonic_fn=lambda: now[0])
    tracker.on_key_event(1, 1)
    now[0] = 10.3
    tracker.on_key_event(1, 0)
    assert tracker.poll() == ["short_press"]

    tracker.on_key_event(1, 1)
    now[0] = 11.9
    # 尚未松手即应立刻触发 long_press
    assert tracker.poll() == ["long_press"]
    tracker.on_key_event(1, 0)
    assert tracker.poll() == []

    class _FakeTS:
        def __init__(self, state: tuple[int, int, bool]) -> None:
            self.state = state

        def read(self) -> tuple[int, int, bool]:
            return self.state

    deb = TouchDebouncer(debounce_s=0.2, monotonic_fn=lambda: now[0])
    ts = _FakeTS((100, 100, True))
    assert deb.read_tap(ts) == (100, 100)
    assert deb.read_tap(ts) is None  # 持续按住不重复触发
    ts.state = (100, 100, False)
    assert deb.read_tap(ts) is None
    now[0] += 0.05
    ts.state = (100, 100, True)
    assert deb.read_tap(ts) is None  # 防抖窗口内忽略
    ts.state = (100, 100, False)
    deb.read_tap(ts)
    now[0] += 0.3
    ts.state = (120, 130, True)
    assert deb.read_tap(ts) == (120, 130)


def test_maix_canvas_always_renders_solid_filled_glyphs() -> None:
    measured_thicknesses: list[int | None] = []

    class _FakeColor:
        @staticmethod
        def from_rgb(r: int, g: int, b: int) -> tuple[int, int, int]:
            return (r, g, b)

    class _FakeImg:
        def __init__(self, w: int, h: int, _fmt: Any = None) -> None:
            self.size = (w, h)
            self.strings: list[str] = []
            self.thicknesses: list[int | None] = []

        def draw_rect(self, *_a: Any, **_kw: Any) -> None:
            pass

        def draw_line(self, *_a: Any, **_kw: Any) -> None:
            pass

        def draw_circle(self, *_a: Any, **_kw: Any) -> None:
            pass

        def draw_string(self, _x: int, _y: int, text: str, *_a: Any, **kw: Any) -> None:
            self.strings.append(text)
            self.thicknesses.append(kw.get("thickness"))

        def draw_image(self, *_a: Any, **_kw: Any) -> None:
            pass

    class _FakeMaixImageMod:
        class Format:
            FMT_RGB888 = 1

        Color = _FakeColor
        Image = _FakeImg

        @staticmethod
        def string_size(text: str, **kw: Any) -> tuple[int, int]:
            measured_thicknesses.append(kw.get("thickness"))
            return (len(text) * 10, 18)

    canvas = MaixCanvas(SCREEN_W, SCREEN_H, image_mod=_FakeMaixImageMod)
    ui = MonitorUI()
    snap = MonitorSnapshot(
        endpoint_url="http://192.168.1.14:8895/api/plugins/sys_monitor/telemetry",
        view_mode="bento",
        pinned_nic="",
        status="online",
        connected=True,
        last_error="",
        last_ok_ts=1.0,
        retry_in_s=1.0,
        version=1,
        data=_sample_payload(),
        active_nic="en8",
        available_nics=("en8", "en0"),
        cpu_history=(20.0, 24.5),
        net_rx_history=(1000, 12_500_000),
        net_tx_history=(500, 1_500_000),
    )
    ui.render(canvas, snap, now=datetime(2026, 12, 22, 21, 0, 0))
    assert canvas.image.thicknesses and all(t == -1 for t in canvas.image.thicknesses)
    assert measured_thicknesses and all(t == -1 for t in measured_thicknesses)
    assert all("⚡" not in s for s in canvas.image.strings)
    assert any("80%" in s for s in canvas.image.strings)


def test_sys_monitor_ui_geometry_and_full_app_qr_lifecycle(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("pinea_board.config_store.sync_filesystem", lambda: None)
    for i, r1 in enumerate(BENTO_CARDS):
        assert r1.within(SCREEN_W, SCREEN_H)
        for r2 in BENTO_CARDS[i + 1 :]:
            assert not r1.intersects(r2)
    assert QR_VIEW_RECT.within(SCREEN_W, SCREEN_H)
    assert select_aux_mode(_sample_payload()) == "disk_load"

    cfg_path = tmp_path / "data" / "config.json"
    client = MonitorClient(cfg_path, fetcher=lambda _u, _t: _sample_payload())
    ui = MonitorUI()
    canvas = RecordingCanvas()

    class _FakeDisp:
        def __init__(self) -> None:
            self.frames = 0
            self.closed = False

        def show(self, _img: Any) -> None:
            self.frames += 1

        def close(self) -> None:
            self.closed = True

    class _FakeTS:
        def __init__(self) -> None:
            self.queue: list[tuple[int, int, bool]] = []
            self.closed = False

        def read(self) -> tuple[int, int, bool]:
            return self.queue.pop(0) if self.queue else (0, 0, False)

        def close(self) -> None:
            self.closed = True

    class _FakeQRCode:
        def __init__(self, payload: str) -> None:
            self._payload = payload

        def payload(self) -> str:
            return self._payload

    class _FakeFrame:
        def __init__(self, codes: list[Any]) -> None:
            self._codes = codes

        def find_qrcodes(self) -> list[Any]:
            return self._codes

    cam_closed: list[bool] = []

    class _FakeCam:
        def __init__(self, _w: int, _h: int) -> None:
            self._frames = [_FakeFrame([_FakeQRCode("http://192.168.1.55:8895/api/plugins/sys_monitor/telemetry")])]

        def read(self) -> Any:
            return self._frames.pop(0) if self._frames else _FakeFrame([])

        def close(self) -> None:
            cam_closed.append(True)

    now = [1.0]
    disp = _FakeDisp()
    ts = _FakeTS()
    app = SysMonitorBoardApp(
        client=client,
        ui=ui,
        canvas=canvas,
        display=disp,
        touchscreen=ts,
        camera_factory=lambda w, h: _FakeCam(w, h),
        monotonic_fn=lambda: now[0],
        now_fn=lambda: datetime(2026, 12, 22, 21, 5, 0),
    )

    # 1. 初始未配置态：点击离线扫码按钮开启摄像头并扫到合法 URL 后自动保存并关闭相机
    assert app.step() is True
    assert disp.frames == 1
    now[0] = 2.0
    ts.queue = [(OFFLINE_SCAN_BTN_RECT.cx, OFFLINE_SCAN_BTN_RECT.cy, True)]
    assert app.step() is True
    assert ui.overlay == "none"
    assert len(cam_closed) == 1
    assert JsonConfigStore(cfg_path).load()["endpoint_url"] == "http://192.168.1.55:8895/api/plugins/sys_monitor/telemetry"

    # 2. 拉取在线后切换视图与网卡
    assert client.poll_once()[0] is True
    now[0] = 3.0
    ts.queue = [(0, 0, False), (CARD_NET.cx, CARD_NET.cy, True)]
    assert app.step() is True
    now[0] = 4.0
    assert app.step() is True
    assert client.get_snapshot().active_nic == "en0"

    # 3. 顶栏切换时钟视图 + 打开设置点退出
    now[0] = 5.0
    ts.queue = [(0, 0, False), (TOP_BAR_TOGGLE_RECT.cx, TOP_BAR_TOGGLE_RECT.cy, True)]
    app.step()
    now[0] = 6.0
    app.step()
    assert client.get_snapshot().view_mode == "clock"

    now[0] = 7.0
    ts.queue = [(0, 0, False), (SETTINGS_BTN_RECT.cx, SETTINGS_BTN_RECT.cy, True)]
    app.step()
    now[0] = 8.0
    app.step()
    assert ui.overlay == "settings"
    assert BTN_SCAN_QR.within(SCREEN_W, SCREEN_H) and BTN_QR_CANCEL_BOTTOM.within(SCREEN_W, SCREEN_H)

    now[0] = 9.0
    ts.queue = [(0, 0, False), (BTN_EXIT_DESKTOP.cx, BTN_EXIT_DESKTOP.cy, True)]
    app.step()
    now[0] = 10.0
    assert app.step() is False
    app.close()
    assert disp.closed and ts.closed
