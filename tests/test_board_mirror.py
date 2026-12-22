"""浏览器实时投屏代理协议、BoardMirrorHub 会话与 WS/输入安全门禁测试。"""

from __future__ import annotations

import asyncio
import json
import re
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from pinea_deck.board_mirror import BoardMirrorHub, build_mirror_ssh_args, build_oneshot_input_ssh_args
from pinea_deck.board_mirror_agent import (
    BOARD_MIRROR_AGENT_SCRIPT,
    FLAG_OSD_ACTIVE,
    FLAG_STATIC_HEARTBEAT,
    MAX_FRAME_PAYLOAD_BYTES,
    STATUS_OK,
    STATUS_SWITCHING,
    clamp_key_hold_ms,
    clamp_logical_coords,
    clamp_stream_params,
    format_config_cmd,
    format_func_key_cmd,
    format_touch_down_cmd,
    format_touch_move_cmd,
    format_touch_up_cmd,
    logical_to_evdev,
    pack_frame_header,
    unpack_frame_header,
)
from pinea_deck.config import AppConfig, BoardConfig, MirrorConfig, ServerConfig
from pinea_deck.server import create_app


class FakeStdin:
    def __init__(self) -> None:
        self.written: list[bytes] = []
        self._closed = False

    def write(self, data: bytes) -> None:
        self.written.append(data)

    async def drain(self) -> None:
        return None

    def close(self) -> None:
        self._closed = True

    def is_closing(self) -> bool:
        return self._closed

    @property
    def text(self) -> str:
        return b"".join(self.written).decode("ascii", errors="replace")


class FakeAsyncProcess:
    """模拟板端 SSH 双向流子进程。"""

    def __init__(self, chunks: list[bytes] | None = None, *, hold_open: bool = True, returncode: int = 0) -> None:
        self.stdin = FakeStdin()
        self.stdout = asyncio.StreamReader()
        self.stderr = asyncio.StreamReader()
        self.returncode: int | None = None
        self._final_rc = returncode
        self._hold_open = hold_open
        self._terminated = asyncio.Event()
        for chunk in chunks or []:
            self.stdout.feed_data(chunk)
        if not hold_open:
            self.stdout.feed_eof()
            self.stderr.feed_eof()
            self.returncode = returncode

    def feed_packet(
        self,
        payload: bytes,
        seq: int,
        *,
        flags: int = 0,
        fps_x10: int = 100,
        status_code: int = STATUS_OK,
    ) -> None:
        hdr = pack_frame_header(len(payload), seq, flags=flags, fps_x10=fps_x10, status_code=status_code)
        self.stdout.feed_data(hdr + payload)

    def terminate(self) -> None:
        self.returncode = self._final_rc
        self.stdout.feed_eof()
        self.stderr.feed_eof()
        self._terminated.set()

    def kill(self) -> None:
        self.terminate()

    async def wait(self) -> int:
        if self.returncode is None:
            if self.stdin.is_closing() or not self._hold_open:
                self.terminate()
            else:
                await self._terminated.wait()
        return int(self.returncode or 0)

    async def communicate(self, input_data: bytes | None = None) -> tuple[bytes, bytes]:
        if input_data is not None:
            self.stdin.write(input_data)
        self.stdin.close()
        out = await self.stdout.read()
        err = await self.stderr.read()
        self.returncode = self._final_rc
        return out, err


class DummyCollector:
    def start(self) -> None:
        return None

    def stop(self) -> None:
        return None

    def snapshot(self) -> dict[str, Any]:
        return {"host": "test-host", "cpu": {"percent": 10.0, "cores": [10.0], "core_count": 1, "load": [0.1, 0.1, 0.1]}}


class DummyBoardManager:
    def get_status(self) -> dict[str, Any]:
        return {"online": True, "active_host": "10.79.64.1", "link_type": "usb", "error": "", "health": {}}

    def list_apps(self) -> dict[str, Any]:
        return {"online": True, "groups": {"custom": [], "modelbest": [], "sipeed": []}, "external_projects": []}


def _make_config(tmp_path: Path, *, idle_stop_delay_s: float = 0.15, touch_watchdog_s: float = 2.0) -> AppConfig:
    return AppConfig(
        server=ServerConfig(host="0.0.0.0", port=8895),
        board=BoardConfig(hosts=["10.79.64.1"], user="root", ssh_key_path=""),
        mirror=MirrorConfig(
            default_fps=10,
            default_quality=75,
            max_viewers=2,
            idle_stop_delay_s=idle_stop_delay_s,
            touch_watchdog_s=touch_watchdog_s,
            min_tap_ms=20,
        ),
        product_root=tmp_path,
    )


def test_board_mirror_agent_script_compiles_and_forbids_maix_import() -> None:
    compile(BOARD_MIRROR_AGENT_SCRIPT, "<board_mirror_agent>", "exec")
    assert not re.search(r"^\s*(?:import|from)\s+maix\b", BOARD_MIRROR_AGENT_SCRIPT, re.M)
    assert "AX_SYS_Init" in BOARD_MIRROR_AGENT_SCRIPT
    assert "AX_POOL_DecreaseRefCnt_Inter" in BOARD_MIRROR_AGENT_SCRIPT
    assert "0x40205A0A" in BOARD_MIRROR_AGENT_SCRIPT
    assert "raw_x ^ 1" in BOARD_MIRROR_AGENT_SCRIPT
    assert 'struct.pack("llHHi"' in BOARD_MIRROR_AGENT_SCRIPT
    assert 'struct.pack("<llHHi"' not in BOARD_MIRROR_AGENT_SCRIPT


def test_frame_header_pack_unpack_and_validation() -> None:
    raw = pack_frame_header(42000, 12, flags=FLAG_OSD_ACTIVE, fps_x10=105, status_code=STATUS_OK)
    hdr = unpack_frame_header(raw)
    assert hdr.payload_len == 42000
    assert hdr.seq == 12
    assert hdr.osd_active is True
    assert hdr.is_heartbeat is False
    assert hdr.fps == 10.5
    assert hdr.status_code == STATUS_OK

    with pytest.raises(ValueError, match="魔数"):
        unpack_frame_header(b"BAD!" + raw[4:])
    with pytest.raises(ValueError, match="上限"):
        unpack_frame_header(pack_frame_header(MAX_FRAME_PAYLOAD_BYTES + 1, 1))


def test_logical_to_evdev_and_command_formatters() -> None:
    assert logical_to_evdev(0, 0) == (479, 0)
    assert logical_to_evdev(639, 0) == (479, 639)
    assert logical_to_evdev(0, 479) == (0, 0)
    assert logical_to_evdev(639, 479) == (0, 639)
    assert logical_to_evdev(200, 24) == (455, 200)
    assert clamp_logical_coords(-20, 999) == (0, 479)
    assert clamp_stream_params(99, 10) == (15, 40)
    assert clamp_key_hold_ms(99999) == 3000

    assert format_touch_down_cmd(200.4, 23.6) == "D 200 24\n"
    assert format_touch_move_cmd(10, 20) == "M 10 20\n"
    assert format_touch_up_cmd() == "U\n"
    assert format_func_key_cmd(80) == "K 80\n"
    assert format_config_cmd(5, 65) == "C 5 65\n"


def test_ssh_command_builders_disable_pty_and_use_double_dash(tmp_path: Path) -> None:
    cfg = _make_config(tmp_path)
    cmd = build_mirror_ssh_args(cfg, "10.79.64.1", fps=10, quality=75)
    assert "-T" in cmd
    assert "-tt" not in cmd
    assert "ServerAliveInterval=5" in cmd
    assert "--" in cmd
    assert cmd[cmd.index("--") + 1] == "root@10.79.64.1"

    oneshot = build_oneshot_input_ssh_args(cfg, "10.79.64.1")
    assert "-T" in oneshot
    assert "--" in oneshot


def test_mirror_hub_fanout_latest_slot_idle_stop_and_anti_stuck(tmp_path: Path) -> None:
    async def _run() -> None:
        procs: list[FakeAsyncProcess] = []

        async def factory(*_args: Any, **_kwargs: Any) -> FakeAsyncProcess:
            proc = FakeAsyncProcess(hold_open=True)
            procs.append(proc)
            return proc

        hub = BoardMirrorHub(_make_config(tmp_path, idle_stop_delay_s=0.12), subprocess_factory=factory)
        sub1 = await hub.subscribe()
        sub2 = await hub.subscribe()
        with pytest.raises(OverflowError):
            await hub.subscribe()

        await asyncio.sleep(0.05)
        assert len(procs) == 1
        proc = procs[0]

        # 连续推送 2 帧，慢消费者只应拿到最新帧（1 槽覆盖队列）
        proc.feed_packet(b"\xff\xd8FRAME1\xff\xd9", seq=1, flags=0, fps_x10=100)
        proc.feed_packet(b"\xff\xd8FRAME2\xff\xd9", seq=2, flags=FLAG_OSD_ACTIVE, fps_x10=120)
        await asyncio.sleep(0.05)

        frame1, status1 = await sub1.next_event(timeout_s=1.0)
        assert frame1 is not None
        assert frame1.jpeg == b"\xff\xd8FRAME2\xff\xd9"
        assert frame1.osd_active is True
        assert status1 is not None and status1["state"] == "streaming"

        # 静态心跳期间 capture_snapshot 应直接命中缓存最新帧，不另启 SSH
        proc.feed_packet(b"", seq=3, flags=FLAG_STATIC_HEARTBEAT, fps_x10=0)
        await asyncio.sleep(0.03)
        snap = await hub.capture_snapshot()
        assert snap == b"\xff\xd8FRAME2\xff\xd9"
        assert len(procs) == 1

        # 热切档位与输入注入 + 断连防卡键自动补发 U
        await hub.set_stream_params(5, 65)
        await hub.send_touch("down", x=200, y=24, owner_id=sub1.subscriber_id)
        await hub.send_touch("move", x=210, y=24, owner_id=sub1.subscriber_id)
        await hub.unsubscribe(sub1)
        assert "C 5 65\n" in proc.stdin.text
        assert "D 200 24\n" in proc.stdin.text
        assert "M 210 24\n" in proc.stdin.text
        assert "U\n" in proc.stdin.text

        # 应用切换状态包
        proc.feed_packet(b"", seq=4, flags=FLAG_STATIC_HEARTBEAT, fps_x10=0, status_code=STATUS_SWITCHING)
        await asyncio.sleep(0.03)
        _, sw_status = await sub2.next_event(timeout_s=1.0)
        assert sw_status is not None and sw_status["state"] == "switching"

        # 全部观看者退订后，经宽限期自动终止板端进程
        await hub.unsubscribe(sub2)
        await asyncio.sleep(0.25)
        assert hub.viewer_count == 0
        assert "Q\n" in proc.stdin.text
        assert hub.status_snapshot()["state"] == "idle"
        await hub.shutdown()

    asyncio.run(_run())


def test_mirror_ws_and_http_security_boundaries(tmp_path: Path) -> None:
    procs: list[FakeAsyncProcess] = []

    async def factory(*args: Any, **_kwargs: Any) -> FakeAsyncProcess:
        cmd_str = " ".join(str(a) for a in args)
        if cmd_str.rstrip().endswith("--once"):
            jpeg = b"\xff\xd8SNAP_OK\xff\xd9"
            pkt = pack_frame_header(len(jpeg), 1, status_code=STATUS_OK) + jpeg
            proc = FakeAsyncProcess([pkt], hold_open=False, returncode=0)
            procs.append(proc)
            return proc
        if "event0" in cmd_str and "PDFR" not in cmd_str:
            proc = FakeAsyncProcess([], hold_open=False, returncode=0)
            procs.append(proc)
            return proc
        jpeg = b"\xff\xd8WS_FRAME\xff\xd9"
        pkt = pack_frame_header(len(jpeg), 1, status_code=STATUS_OK) + jpeg
        proc = FakeAsyncProcess([pkt], hold_open=True, returncode=0)
        procs.append(proc)
        return proc

    cfg = _make_config(tmp_path, idle_stop_delay_s=0.1)
    hub = BoardMirrorHub(cfg, subprocess_factory=factory)
    app = create_app(config=cfg, collector=DummyCollector(), board_manager=DummyBoardManager(), mirror_hub=hub)  # type: ignore[arg-type]

    with TestClient(app, base_url="http://127.0.0.1:8895", client=("127.0.0.1", 50000)) as client:
        # 1. WS CSWSH 防护：缺 Origin、跨站 Origin、跨端口 Origin、非法 Host 均须在 accept 前拒绝
        for bad_headers in [
            {"Host": "127.0.0.1:8895"},
            {"Host": "127.0.0.1:8895", "Origin": "http://evil.example"},
            {"Host": "127.0.0.1:8895", "Origin": "http://127.0.0.1:3000"},
            {"Host": "127.0.0.1:8895", "Origin": "http://127.0.0.1:8895", "Sec-Fetch-Site": "cross-site"},
            {"Host": "127.0.0.1:8895", "Origin": "http://127.0.0.1:8895", "Sec-Fetch-Site": "same-site"},
            {"Host": "evil.com:8895", "Origin": "http://127.0.0.1:8895"},
        ]:
            with pytest.raises(WebSocketDisconnect) as exc_info:
                with client.websocket_connect("/api/board/mirror/ws", headers=bad_headers):
                    pass
            assert exc_info.value.code == 1008

        # 2. HTTP Snapshot 与 Input 接口的回环门禁及正常调用
        bad_snap = client.get("/api/board/mirror/snapshot", headers={"Host": "evil.com:8895"})
        assert bad_snap.status_code == 403

        ok_snap = client.get("/api/board/mirror/snapshot?quality=75")
        assert ok_snap.status_code == 200
        assert ok_snap.headers["content-type"] == "image/jpeg"
        assert ok_snap.content == b"\xff\xd8SNAP_OK\xff\xd9"

        ok_key = client.post("/api/board/input/key", json={"mode": "short"})
        assert ok_key.status_code == 200
        assert ok_key.json()["hold_ms"] == 80

        ok_tap = client.post("/api/board/input/touch", json={"action": "tap", "x": 200, "y": 24, "duration_ms": 60})
        assert ok_tap.status_code == 200
        assert ok_tap.json()["ok"] is True

        # 3. 合法同端口回环 Origin 的 WS 连接可收 JPEG 二进制帧与文本状态并发送控制消息
        with client.websocket_connect(
            "/api/board/mirror/ws",
            headers={"Host": "127.0.0.1:8895", "Origin": "http://127.0.0.1:8895"},
        ) as ws:
            got_binary = False
            for _ in range(4):
                msg = ws.receive()
                if msg.get("bytes") == b"\xff\xd8WS_FRAME\xff\xd9":
                    got_binary = True
                    break
            assert got_binary is True
            ws.send_text(json.dumps({"type": "ping"}))
            got_pong = False
            for _ in range(4):
                msg = ws.receive()
                if msg.get("text") and json.loads(msg["text"]).get("type") == "pong":
                    got_pong = True
                    break
            assert got_pong is True

    # 4. 非回环客户端 IP 连 WS 亦须被拒绝
    with TestClient(app, base_url="http://127.0.0.1:8895", client=("192.168.1.99", 50000)) as lan_client:
        with pytest.raises(WebSocketDisconnect) as exc_info:
            with lan_client.websocket_connect(
                "/api/board/mirror/ws",
                headers={"Host": "127.0.0.1:8895", "Origin": "http://127.0.0.1:8895"},
            ):
                pass
        assert exc_info.value.code == 1008
