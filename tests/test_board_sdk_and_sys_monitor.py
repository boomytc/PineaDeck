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
from pinea_board.canvas import (  # noqa: E402
    COLOR_CYAN,
    COLOR_GREEN,
    COLOR_TRACK,
    MaixCanvas,
    RecordingCanvas,
    Rect,
    SCREEN_H,
    SCREEN_W,
    draw_sparkline,
)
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


def test_draw_sparkline_isolated_point_and_none_gaps() -> None:
    box = Rect(20, 120, 260, 60)

    # 1. 单数据点：严禁伪造全宽横线，无多余内层外框，必须在真实坐标绘制实心方点
    single_canvas = RecordingCanvas()
    draw_sparkline(single_canvas, box, [((50.0,), COLOR_GREEN)], max_value=100.0, right_label="30s")
    assert all(r["fill"] for r in single_canvas.rects)
    data_lines = [line for line in single_canvas.lines if line["color"] == COLOR_GREEN]
    ref_lines = [line for line in single_canvas.lines if line["color"] == COLOR_TRACK]
    assert data_lines == []
    assert len(ref_lines) == 2
    assert len(single_canvas.rects) == 1
    dot = single_canvas.rects[0]
    assert dot["color"] == COLOR_GREEN and dot["radius"] == 0 and dot["w"] == dot["h"] >= 4
    assert box.x <= dot["x"] and dot["x"] + dot["w"] <= box.right
    assert box.y <= dot["y"] and dot["y"] + dot["h"] <= box.bottom

    # 2. 含 None 空缺与中间孤立点：不跨缺口连线，孤立点位于真实横坐标并绘制方点
    gap_canvas = RecordingCanvas()
    series: tuple[float | None, ...] = (20.0, 40.0, None, 80.0, None, 30.0, 60.0)
    draw_sparkline(gap_canvas, box, [(series, COLOR_CYAN)], max_value=100.0)
    assert all(r["fill"] for r in gap_canvas.rects)
    gap_data_lines = [line for line in gap_canvas.lines if line["color"] == COLOR_CYAN]
    assert len(gap_data_lines) == 2
    assert len(gap_canvas.rects) == 5
    # 孤立点 idx=3 在 7 点序列正中，中心横坐标应等于 box.cx
    isolated_dots = [r for r in gap_canvas.rects if r["w"] == 5]
    assert len(isolated_dots) == 1
    iso = isolated_dots[0]
    assert abs((iso["x"] + iso["w"] // 2) - box.cx) <= 1
    # 确认两条数据线分别位于孤立点左右，绝不跨缺口连接
    assert gap_data_lines[0]["x2"] < iso["x"]
    assert gap_data_lines[1]["x1"] > iso["x"] + iso["w"]

    # 3. 全 None / 非有限值安全跳过，密集序列合理步长绘制方点
    empty_canvas = RecordingCanvas()
    draw_sparkline(empty_canvas, box, [((None, float("nan"), float("inf")), COLOR_GREEN)], max_value=100.0)
    assert empty_canvas.rects == []
    assert [line for line in empty_canvas.lines if line["color"] == COLOR_GREEN] == []

    dense_canvas = RecordingCanvas()
    dense_values = tuple(float(i % 100) for i in range(90))
    draw_sparkline(dense_canvas, box, [(dense_values, COLOR_GREEN)], max_value=100.0)
    dense_lines = [line for line in dense_canvas.lines if line["color"] == COLOR_GREEN]
    assert len(dense_lines) == 89
    assert 4 <= len(dense_canvas.rects) < len(dense_values)


def test_monitor_ui_terminology_no_middle_dot_and_disconnect_gap() -> None:
    forbidden_terms = (
        "·",
        "采集端点",
        "采集地址",
        "自动退避重连中",
        "松果桌面",
        "BENTO",
        "CLOCK",
        "MEMORY",
        "NETWORK",
        "TEMP & GPU",
        "DISK & LOAD",
    )
    now = datetime(2026, 12, 22, 21, 10, 0)

    def _make_snap(
        *,
        version: int,
        connected: bool,
        status: str,
        view_mode: str = "bento",
        pinned_nic: str = "",
        active_nic: str = "en8",
        last_ok_ts: float = 1.0,
        endpoint_url: str = "http://192.168.1.14:8895/api/plugins/sys_monitor/telemetry",
        data: dict[str, Any] | None = None,
        cpu_history: tuple[float | None, ...] = (20.0, 35.0),
        net_rx_history: tuple[int | None, ...] = (1000, 2000),
        net_tx_history: tuple[int | None, ...] = (500, 1000),
    ) -> MonitorSnapshot:
        return MonitorSnapshot(
            endpoint_url=endpoint_url,
            view_mode=view_mode,
            pinned_nic=pinned_nic,
            status=status,
            connected=connected,
            last_error="",
            last_ok_ts=last_ok_ts,
            retry_in_s=3.0,
            version=version,
            data=data,
            active_nic=active_nic,
            available_nics=("en8", "en0"),
            cpu_history=cpu_history,  # type: ignore[arg-type]
            net_rx_history=net_rx_history,  # type: ignore[arg-type]
            net_tx_history=net_tx_history,  # type: ignore[arg-type]
        )

    # 1. 校验概览视图（磁盘负载与温度显卡两种副卡）、时钟视图、离线态与设置弹窗文案规范
    temp_gpu_payload = _sample_payload()
    temp_gpu_payload["temp"] = {"cpu": [62.0, 68.0]}
    temp_gpu_payload["gpu"] = [{"name": "RTX 4090", "load": 45.0, "temp_c": 58.0, "mem_used_mb": 4096.0, "mem_total_mb": 24576.0, "mem_percent": 16.7}]
    temp_only_payload = _sample_payload()
    temp_only_payload["temp"] = {"cpu": [55.0, 60.0]}

    scenarios = [
        _make_snap(version=1, connected=True, status="online", view_mode="bento", data=_sample_payload()),
        _make_snap(version=2, connected=True, status="online", view_mode="bento", data=temp_gpu_payload),
        _make_snap(version=3, connected=True, status="online", view_mode="bento", data=temp_only_payload),
        _make_snap(version=4, connected=True, status="online", view_mode="clock", data=_sample_payload()),
        _make_snap(version=5, connected=False, status="offline", view_mode="clock", data=None),
        _make_snap(version=6, connected=False, status="unconfigured", view_mode="bento", endpoint_url="", data=None),
        _make_snap(version=7, connected=False, status="connecting", view_mode="bento", data=None),
        _make_snap(version=8, connected=False, status="offline", view_mode="bento", data=None),
    ]

    all_rendered: list[str] = []
    for snap in scenarios:
        ui = MonitorUI()
        canvas = RecordingCanvas()
        ui.render(canvas, snap, now=now)
        texts = canvas.all_text_strings()
        all_rendered.extend(texts)
        for text in texts:
            for term in forbidden_terms:
                assert term not in text, f"发现禁止文案/符号 {term!r} 于 {text!r}"

    # 设置弹窗同样校验术语规范
    settings_ui = MonitorUI()
    settings_ui.overlay = "settings"
    settings_canvas = RecordingCanvas()
    settings_ui.render(settings_canvas, scenarios[-1], now=now)
    settings_texts = settings_canvas.all_text_strings()
    all_rendered.extend(settings_texts)
    for text in settings_texts:
        for term in forbidden_terms:
            assert term not in text, f"设置弹窗发现禁止文案/符号 {term!r} 于 {text!r}"

    joined = "\n".join(all_rendered)
    assert "监控服务" in joined
    assert "连接地址" in joined
    assert "正在重连" in joined
    assert "返回设备桌面" in joined
    assert "处理器" in joined
    assert "内存" in joined
    assert "磁盘与负载" in joined

    # 2. 断连写入 None 空缺，恢复首帧展示孤立点（不跨越断连缺口连线），且切视图/切网卡不复制孤立点
    gap_ui = MonitorUI()
    c1 = RecordingCanvas()
    gap_ui.render(
        c1,
        _make_snap(
            version=1,
            connected=True,
            status="online",
            last_ok_ts=10.0,
            data=_sample_payload(cpu_pct=35.0),
            cpu_history=(20.0, 35.0),
            net_rx_history=(1000, 2000),
            net_tx_history=(500, 1000),
        ),
        now=now,
    )
    # 离线发生，随后离线态切换视图不应重复追加 None
    gap_ui.render(
        c1,
        _make_snap(
            version=2,
            connected=False,
            status="offline",
            last_ok_ts=10.0,
            data=None,
            cpu_history=(20.0, 35.0),
            net_rx_history=(1000, 2000),
            net_tx_history=(500, 1000),
        ),
        now=now,
    )
    gap_ui.render(
        c1,
        _make_snap(
            version=3,
            connected=False,
            status="offline",
            view_mode="clock",
            last_ok_ts=10.0,
            data=None,
            cpu_history=(20.0, 35.0),
            net_rx_history=(1000, 2000),
            net_tx_history=(500, 1000),
        ),
        now=now,
    )
    assert tuple(gap_ui._cpu_series) == (20.0, 35.0, None)
    assert tuple(gap_ui._net_rx_series) == (1000.0, 2000.0, None)

    # 重连后收到 1 个新采样：形成孤立单点
    c_reconnected = RecordingCanvas()
    gap_ui.render(
        c_reconnected,
        _make_snap(
            version=4,
            connected=True,
            status="online",
            view_mode="bento",
            last_ok_ts=15.0,
            data=_sample_payload(cpu_pct=75.0),
            cpu_history=(20.0, 35.0, 75.0),
            net_rx_history=(1000, 2000, 2500),
            net_tx_history=(500, 1000, 1200),
        ),
        now=now,
    )
    assert tuple(gap_ui._cpu_series) == (20.0, 35.0, None, 75.0)
    assert tuple(gap_ui._net_rx_series) == (1000.0, 2000.0, None, 2500.0)
    isolated_cpu_markers = [r for r in c_reconnected.rects if r["w"] == 5 and r["h"] == 5 and r["radius"] == 0]
    assert len(isolated_cpu_markers) >= 1

    # 在线态 toggle_view_mode / cycle_nic 仅 bump version 而无新采样：严禁复制 75.0 孤立点
    gap_ui.render(
        c1,
        _make_snap(
            version=5,
            connected=True,
            status="online",
            view_mode="clock",
            last_ok_ts=15.0,
            data=_sample_payload(cpu_pct=75.0),
            cpu_history=(20.0, 35.0, 75.0),
            net_rx_history=(1000, 2000, 2500),
            net_tx_history=(500, 1000, 1200),
        ),
        now=now,
    )
    assert tuple(gap_ui._cpu_series) == (20.0, 35.0, None, 75.0)
    assert tuple(gap_ui._net_rx_series) == (1000.0, 2000.0, None, 2500.0)

    gap_ui.render(
        c1,
        _make_snap(
            version=6,
            connected=True,
            status="online",
            view_mode="bento",
            pinned_nic="en0",
            active_nic="en0",
            last_ok_ts=15.0,
            data=_sample_payload(cpu_pct=75.0),
            cpu_history=(20.0, 35.0, 75.0),
            net_rx_history=(200_000,),
            net_tx_history=(50_000,),
        ),
        now=now,
    )
    assert tuple(gap_ui._cpu_series) == (20.0, 35.0, None, 75.0)
    assert tuple(gap_ui._net_rx_series) == (200_000.0,)

    # 真正的新采样到达时正常追加
    gap_ui.render(
        c1,
        _make_snap(
            version=7,
            connected=True,
            status="online",
            view_mode="bento",
            pinned_nic="en0",
            active_nic="en0",
            last_ok_ts=16.0,
            data=_sample_payload(cpu_pct=80.0),
            cpu_history=(20.0, 35.0, 75.0, 80.0),
            net_rx_history=(200_000, 220_000),
            net_tx_history=(50_000, 60_000),
        ),
        now=now,
    )
    assert tuple(gap_ui._cpu_series) == (20.0, 35.0, None, 75.0, 80.0)

    # 兼容快照历史本身包含 None 的情况，计算网速峰值不报错
    c_none = RecordingCanvas()
    MonitorUI().render(
        c_none,
        _make_snap(
            version=1,
            connected=True,
            status="online",
            data=_sample_payload(),
            cpu_history=(20.0, None, 40.0),
            net_rx_history=(1000, None, 2500),
            net_tx_history=(500, None, 1200),
        ),
        now=now,
    )
    assert any(r["w"] == 5 and r["h"] == 5 and r["radius"] == 0 for r in c_none.rects)


def test_board_long_chinese_error_fits_pixel_width_and_client_terminology(tmp_path: Path) -> None:
    from ui import OFFLINE_CARD_RECT, SETTINGS_MODAL_RECT

    client = MonitorClient(tmp_path / "data" / "config.json")
    with pytest.raises(ValueError, match="无效的连接地址") as exc_info:
        client.set_endpoint_url("ftp://192.168.1.10/telemetry")
    assert "采集端点" not in str(exc_info.value)

    long_cn_error = "连接本机监控服务失败：无法建立本地局域网套接字连接，请检查防火墙与电脑端服务状态是否正常运行"
    long_url = "http://192.168.100.200:8895/api/plugins/sys_monitor/telemetry?very_long_endpoint_query_string=1234567890"
    offline_snap = MonitorSnapshot(
        endpoint_url=long_url,
        view_mode="bento",
        pinned_nic="",
        status="offline",
        connected=False,
        last_error=long_cn_error,
        last_ok_ts=0.0,
        retry_in_s=5.0,
        version=1,
        data=None,
        active_nic="",
        available_nics=(),
        cpu_history=(),
        net_rx_history=(),
        net_tx_history=(),
    )

    ui = MonitorUI()
    canvas = RecordingCanvas()
    ui.render(canvas, offline_snap, now=datetime(2026, 12, 23, 12, 0, 0))
    err_items = [item for item in canvas.texts if item["size"] == 16 and item["text"].startswith("连接本机监控")]
    assert len(err_items) == 1
    assert err_items[0]["text"].endswith("…")
    measured_err_w, _ = canvas.measure_text(err_items[0]["text"], size=16)
    assert measured_err_w <= OFFLINE_CARD_RECT.w - 40

    url_items = [item for item in canvas.texts if item["size"] == 15 and item["text"].startswith("http://")]
    assert len(url_items) == 1
    measured_url_w, _ = canvas.measure_text(url_items[0]["text"], size=15)
    assert measured_url_w <= OFFLINE_CARD_RECT.w - 80

    # 设置弹窗长地址同样受像素宽度约束
    ui.overlay = "settings"
    modal_canvas = RecordingCanvas()
    ui.render(modal_canvas, offline_snap, now=datetime(2026, 12, 23, 12, 0, 0))
    modal_url_items = [item for item in modal_canvas.texts if item["size"] == 14 and item["text"].startswith("http://")]
    assert len(modal_url_items) == 1
    measured_modal_url_w, _ = modal_canvas.measure_text(modal_url_items[0]["text"], size=14)
    assert measured_modal_url_w <= SETTINGS_MODAL_RECT.w - 40
