"""Mac 侧松果 CAM 实时投屏与远程输入会话中心（单 SSH 双向流 + 多标签扇出）。"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import shlex
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from pinea_deck.board_mirror_agent import (
    BOARD_MIRROR_AGENT_SCRIPT,
    FRAME_HEADER_SIZE,
    STATUS_OK,
    STATUS_SWITCHING,
    clamp_key_hold_ms,
    clamp_logical_coords,
    clamp_stream_params,
    format_config_cmd,
    format_func_key_cmd,
    format_quit_cmd,
    format_touch_down_cmd,
    format_touch_move_cmd,
    format_touch_up_cmd,
    unpack_frame_header,
)
from pinea_deck.core.board_ssh import (
    BoardCommandError,
    BoardConnectionError,
    BoardSSHManager,
    build_ssh_base_args,
    prioritize_hosts,
    ssh_askpass_env,
)
from pinea_deck.config import AppConfig

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class MirrorFrame:
    """单帧投屏数据（二进制 JPEG + 元信息）。"""

    jpeg: bytes
    seq: int
    osd_active: bool
    fps: float
    status_code: int
    received_at: float
    kbps: float = 0.0


class MirrorSubscriber:
    """1 槽最新帧覆盖队列：慢浏览器自动丢弃旧帧，永不积压。"""

    def __init__(self, subscriber_id: str) -> None:
        self.subscriber_id = subscriber_id
        self._frame: MirrorFrame | None = None
        self._status: dict[str, Any] | None = None
        self._event = asyncio.Event()
        self._closed = False

    def push_frame(self, frame: MirrorFrame) -> None:
        if self._closed:
            return
        self._frame = frame
        self._event.set()

    def push_status(self, payload: dict[str, Any]) -> None:
        if self._closed:
            return
        self._status = payload
        self._event.set()

    def close(self) -> None:
        self._closed = True
        self._event.set()

    async def next_event(self, timeout_s: float = 15.0) -> tuple[MirrorFrame | None, dict[str, Any] | None]:
        if self._frame is None and self._status is None and not self._closed:
            with contextlib.suppress(asyncio.TimeoutError):
                await asyncio.wait_for(self._event.wait(), timeout=timeout_s)
        self._event.clear()
        frame = self._frame
        status = self._status
        self._frame = None
        self._status = None
        return frame, status

    @property
    def closed(self) -> bool:
        return self._closed


def build_mirror_ssh_args(
    config: AppConfig,
    host: str,
    *,
    fps: int,
    quality: int,
    one_shot: bool = False,
) -> list[str]:
    """构造无 PTY、带心跳保活的板端投屏 SSH 启动命令。"""
    clean_fps, clean_quality = clamp_stream_params(fps, quality)
    remote_args = [
        "python3",
        "-u",
        "-c",
        BOARD_MIRROR_AGENT_SCRIPT,
        "--fps",
        str(clean_fps),
        "--quality",
        str(clean_quality),
    ]
    if one_shot:
        remote_args.append("--once")
    remote_cmd = " ".join(shlex.quote(arg) for arg in remote_args)

    cmd = build_ssh_base_args(
        config.board,
        disable_pty=True,
        extra_options=("ServerAliveInterval=5", "ServerAliveCountMax=2"),
    )
    cmd.extend(["--", f"{config.board.user}@{host}", remote_cmd])
    return cmd


def build_oneshot_input_ssh_args(config: AppConfig, host: str) -> list[str]:
    """构造无活跃投屏流时的单次按键/点击注入 SSH 命令（纯标准库，零 import maix）。"""
    inline = (
        "import os, struct, sys, time\n"
        "EV_SYN, EV_KEY, EV_ABS = 0, 1, 3\n"
        "BTN_TOOL_FINGER, BTN_TOUCH, FUNC_KEY = 325, 330, 431\n"
        "ABS_SLOT, ABS_X, ABS_Y, ABS_TID = 47, 53, 54, 57\n"
        "def pev(t, c, v):\n"
        "  n = time.time(); s = int(n); u = int((n - s) * 1000000)\n"
        "  return struct.pack('llHHi', s, u, t, c, int(v))\n"
        "def l2r(x, y):\n"
        "  xi = max(0, min(639, int(x))); yi = max(0, min(479, int(y)))\n"
        "  return max(0, min(479, 479 - yi)), max(0, min(639, xi))\n"
        "tfd = kfd = -1; tdown = False\n"
        "try:\n"
        "  for line in sys.stdin:\n"
        "    p = line.strip().split()\n"
        "    if not p: continue\n"
        "    op = p[0].upper()\n"
        "    if op == 'D' and len(p) >= 3:\n"
        "      if tfd < 0: tfd = os.open('/dev/input/event1', os.O_WRONLY)\n"
        "      rx, ry = l2r(p[1], p[2])\n"
        "      os.write(tfd, b''.join([\n"
        "        pev(EV_ABS, ABS_SLOT, 0), pev(EV_ABS, ABS_TID, 0),\n"
        "        pev(EV_ABS, ABS_X, rx ^ 1), pev(EV_ABS, ABS_Y, ry ^ 1),\n"
        "        pev(EV_ABS, ABS_X, rx), pev(EV_ABS, ABS_Y, ry),\n"
        "        pev(EV_KEY, BTN_TOUCH, 1), pev(EV_KEY, BTN_TOOL_FINGER, 1),\n"
        "        pev(EV_SYN, 0, 0),\n"
        "      ]))\n"
        "      tdown = True\n"
        "    elif op == 'M' and len(p) >= 3 and tdown:\n"
        "      rx, ry = l2r(p[1], p[2])\n"
        "      os.write(tfd, b''.join([pev(EV_ABS, ABS_SLOT, 0), pev(EV_ABS, ABS_X, rx), pev(EV_ABS, ABS_Y, ry), pev(EV_SYN, 0, 0)]))\n"
        "    elif op == 'W' and len(p) >= 2:\n"
        "      time.sleep(max(0.0, min(3.0, int(p[1]) / 1000.0)))\n"
        "    elif op == 'U':\n"
        "      if tfd >= 0 and tdown:\n"
        "        os.write(tfd, b''.join([pev(EV_ABS, ABS_SLOT, 0), pev(EV_ABS, ABS_TID, -1), pev(EV_KEY, BTN_TOUCH, 0), pev(EV_KEY, BTN_TOOL_FINGER, 0), pev(EV_SYN, 0, 0)]))\n"
        "        tdown = False\n"
        "    elif op == 'K':\n"
        "      ms = max(50, min(3000, int(p[1]) if len(p) >= 2 else 80))\n"
        "      if kfd < 0: kfd = os.open('/dev/input/event0', os.O_WRONLY)\n"
        "      os.write(kfd, pev(EV_KEY, FUNC_KEY, 1) + pev(EV_SYN, 0, 0))\n"
        "      time.sleep(ms / 1000.0)\n"
        "      os.write(kfd, pev(EV_KEY, FUNC_KEY, 0) + pev(EV_SYN, 0, 0))\n"
        "finally:\n"
        "  if tdown and tfd >= 0:\n"
        "    try: os.write(tfd, b''.join([pev(EV_ABS, ABS_SLOT, 0), pev(EV_ABS, ABS_TID, -1), pev(EV_KEY, BTN_TOUCH, 0), pev(EV_KEY, BTN_TOOL_FINGER, 0), pev(EV_SYN, 0, 0)]))\n"
        "    except OSError: pass\n"
        "  for fd in (tfd, kfd):\n"
        "    if fd >= 0:\n"
        "      try: os.close(fd)\n"
        "      except OSError: pass\n"
    )
    remote_cmd = f"python3 -u -c {shlex.quote(inline)}"
    cmd = build_ssh_base_args(config.board, disable_pty=True)
    cmd.extend(["--", f"{config.board.user}@{host}", remote_cmd])
    return cmd


class BoardMirrorHub:
    """管理单条按需板端 SSH 投屏流，向多浏览器订阅者扇出最新帧并串行调度输入。"""

    def __init__(
        self,
        config: AppConfig,
        board_manager: BoardSSHManager | None = None,
        *,
        subprocess_factory: Callable[..., Any] | None = None,
    ) -> None:
        self._config = config
        self._board_manager = board_manager
        self._subprocess_factory = subprocess_factory or asyncio.create_subprocess_exec

        mirror_cfg = config.mirror
        self._fps, self._quality = clamp_stream_params(mirror_cfg.default_fps, mirror_cfg.default_quality)
        self._max_viewers = max(1, int(mirror_cfg.max_viewers))
        self._idle_stop_delay_s = max(0.1, float(mirror_cfg.idle_stop_delay_s))
        self._touch_watchdog_s = max(1.0, float(mirror_cfg.touch_watchdog_s))
        self._min_tap_s = max(0.02, float(mirror_cfg.min_tap_ms) / 1000.0)

        self._subscribers: dict[str, MirrorSubscriber] = {}
        self._sub_seq = 0
        self._state_lock = asyncio.Lock()
        self._input_lock = asyncio.Lock()

        self._proc: Any = None
        self._active_host: str = ""
        self._runner_task: asyncio.Task[None] | None = None
        self._idle_stop_task: asyncio.Task[None] | None = None
        self._watchdog_task: asyncio.Task[None] | None = None
        self._stopping = False
        self._shutdown_called = False

        self._latest_frame: MirrorFrame | None = None
        self._last_alive_ts: float = 0.0
        self._current_status: dict[str, Any] = {
            "type": "status",
            "state": "idle",
            "host": "",
            "fps": 0.0,
            "target_fps": self._fps,
            "quality": self._quality,
            "kbps": 0.0,
            "osd_active": False,
            "viewers": 0,
            "message": "等待开启远程屏幕",
        }
        self._touch_owner: str | None = None
        self._touch_down_ts: float = 0.0
        self._bytes_window: list[tuple[float, int]] = []

    @property
    def viewer_count(self) -> int:
        return len(self._subscribers)

    @property
    def active_host(self) -> str:
        return self._active_host

    @property
    def latest_frame(self) -> MirrorFrame | None:
        return self._latest_frame

    def status_snapshot(self) -> dict[str, Any]:
        snap = dict(self._current_status)
        snap["viewers"] = len(self._subscribers)
        snap["target_fps"] = self._fps
        snap["quality"] = self._quality
        return snap

    async def subscribe(self) -> MirrorSubscriber:
        """注册浏览器订阅者；首位观众自动拉起板端 SSH 投屏流。"""
        async with self._state_lock:
            if self._shutdown_called:
                raise RuntimeError("投屏服务正在关闭")
            if len(self._subscribers) >= self._max_viewers:
                raise OverflowError(f"远程屏幕并发观看数已达上限（{self._max_viewers}）")
            self._sub_seq += 1
            sub = MirrorSubscriber(f"viewer-{self._sub_seq}")
            self._subscribers[sub.subscriber_id] = sub

            if self._idle_stop_task is not None and not self._idle_stop_task.done():
                self._idle_stop_task.cancel()
                self._idle_stop_task = None

            if self._latest_frame is not None and (time.monotonic() - self._latest_frame.received_at) < 30.0:
                sub.push_frame(self._latest_frame)
            sub.push_status(self.status_snapshot())

            if self._runner_task is None or self._runner_task.done():
                self._stopping = False
                self._runner_task = asyncio.create_task(self._stream_supervisor(), name="pinea-mirror-supervisor")
            self._broadcast_status_locked()
            return sub

    async def unsubscribe(self, subscriber: MirrorSubscriber) -> None:
        """注销浏览器订阅者；若持有触摸则补发抬起，归零后启动宽限停流定时器。"""
        should_release_touch = False
        async with self._state_lock:
            self._subscribers.pop(subscriber.subscriber_id, None)
            subscriber.close()
            if self._touch_owner == subscriber.subscriber_id:
                should_release_touch = True
            self._broadcast_status_locked()
            if not self._subscribers and not self._shutdown_called:
                if self._idle_stop_task is None or self._idle_stop_task.done():
                    self._idle_stop_task = asyncio.create_task(self._idle_stop_after_grace(), name="pinea-mirror-idle")

        if should_release_touch:
            with contextlib.suppress(Exception):
                await self.send_touch("up", owner_id=subscriber.subscriber_id)

    async def _idle_stop_after_grace(self) -> None:
        try:
            await asyncio.sleep(self._idle_stop_delay_s)
        except asyncio.CancelledError:
            return
        async with self._state_lock:
            if self._subscribers:
                return
            self._stopping = True
            runner = self._runner_task
            self._runner_task = None
        await self._terminate_proc()
        if runner is not None and not runner.done():
            runner.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await runner
        async with self._state_lock:
            self._set_status_locked("idle", "无观看者，已自动停止板端投屏进程", fps=0.0, kbps=0.0)

    async def shutdown(self) -> None:
        """FastAPI lifespan 退出时彻底停止所有订阅者与板端 SSH 进程。"""
        async with self._state_lock:
            self._shutdown_called = True
            self._stopping = True
            for sub in list(self._subscribers.values()):
                sub.close()
            self._subscribers.clear()
            idle_task = self._idle_stop_task
            self._idle_stop_task = None
            watchdog = self._watchdog_task
            self._watchdog_task = None
            runner = self._runner_task
            self._runner_task = None

        for task in (idle_task, watchdog):
            if task is not None and not task.done():
                task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await task

        await self._terminate_proc()
        if runner is not None and not runner.done():
            runner.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await runner

    def _set_status_locked(
        self,
        state: str,
        message: str,
        *,
        host: str | None = None,
        fps: float | None = None,
        kbps: float | None = None,
        osd_active: bool | None = None,
    ) -> None:
        if host is not None:
            self._active_host = host
        self._current_status = {
            "type": "status",
            "state": state,
            "host": self._active_host,
            "fps": round(fps, 1) if fps is not None else self._current_status.get("fps", 0.0),
            "target_fps": self._fps,
            "quality": self._quality,
            "kbps": round(kbps, 1) if kbps is not None else self._current_status.get("kbps", 0.0),
            "osd_active": osd_active if osd_active is not None else self._current_status.get("osd_active", False),
            "viewers": len(self._subscribers),
            "message": message,
        }
        self._broadcast_status_locked()

    def _broadcast_status_locked(self) -> None:
        payload = self.status_snapshot()
        for sub in list(self._subscribers.values()):
            sub.push_status(payload)

    def _candidate_hosts(self) -> list[str]:
        hosts = prioritize_hosts(self._config.board.hosts)
        if not hosts:
            raise BoardConnectionError("未配置任何板端地址（board.hosts 为空）")
        return hosts

    async def _terminate_proc(self) -> None:
        proc = self._proc
        self._proc = None
        if proc is None:
            return
        with contextlib.suppress(Exception):
            if proc.stdin is not None and not proc.stdin.is_closing():
                proc.stdin.write(format_quit_cmd().encode("ascii"))
                await asyncio.wait_for(proc.stdin.drain(), timeout=0.4)
                proc.stdin.close()
        with contextlib.suppress(Exception):
            await asyncio.wait_for(proc.wait(), timeout=1.2)
            return
        with contextlib.suppress(ProcessLookupError, OSError):
            proc.terminate()
        with contextlib.suppress(Exception):
            await asyncio.wait_for(proc.wait(), timeout=1.0)
            return
        with contextlib.suppress(ProcessLookupError, OSError):
            proc.kill()
        with contextlib.suppress(Exception):
            await asyncio.wait_for(proc.wait(), timeout=0.5)

    async def _stream_supervisor(self) -> None:
        backoff_s = 1.0
        while not self._stopping and not self._shutdown_called:
            async with self._state_lock:
                if not self._subscribers:
                    return
                self._set_status_locked("connecting", "正在通过 SSH 连接松果 CAM 屏幕流…", fps=0.0, kbps=0.0)

            connected_once = False
            errors: list[str] = []
            try:
                hosts = self._candidate_hosts()
            except BoardConnectionError as exc:
                async with self._state_lock:
                    self._set_status_locked("error", str(exc), host="", fps=0.0, kbps=0.0)
                return

            for host in hosts:
                if self._stopping or self._shutdown_called:
                    return
                cmd = build_mirror_ssh_args(self._config, host, fps=self._fps, quality=self._quality)
                with ssh_askpass_env(self._config.board) as askpass_env:
                    exec_kwargs: dict[str, Any] = {
                        "stdin": asyncio.subprocess.PIPE,
                        "stdout": asyncio.subprocess.PIPE,
                        "stderr": asyncio.subprocess.PIPE,
                    }
                    if askpass_env is not None:
                        exec_kwargs["env"] = askpass_env
                    try:
                        proc = await self._subprocess_factory(*cmd, **exec_kwargs)
                    except OSError as exc:
                        errors.append(f"{host}: 无法启动 ssh ({exc})")
                        continue

                    self._proc = proc
                    self._active_host = host
                    self._bytes_window.clear()
                    received_any = await self._read_stream_loop(proc, host)
                    await self._terminate_proc()

                if self._stopping or self._shutdown_called:
                    return
                if received_any:
                    connected_once = True
                    backoff_s = 1.0
                    break
                errors.append(f"{host}: 投屏通道未返回画面")

            if self._stopping or self._shutdown_called:
                return
            async with self._state_lock:
                if not self._subscribers:
                    return
                msg = (
                    "投屏链路中断，正在自动重连…"
                    if connected_once
                    else f"无法建立投屏连接（{'；'.join(errors) or '请检查 USB/Wi-Fi'}），{backoff_s:.0f}s 后重试"
                )
                self._set_status_locked("reconnecting", msg, fps=0.0, kbps=0.0)
            await asyncio.sleep(backoff_s)
            backoff_s = min(6.0, backoff_s * 1.5)

    async def _read_stream_loop(self, proc: Any, host: str) -> bool:
        stdout = proc.stdout
        if stdout is None:
            return False
        got_packet = False
        while not self._stopping and not self._shutdown_called:
            try:
                raw_hdr = await stdout.readexactly(FRAME_HEADER_SIZE)
                header = unpack_frame_header(raw_hdr)
                payload = await stdout.readexactly(header.payload_len) if header.payload_len > 0 else b""
            except (asyncio.IncompleteReadError, ValueError, OSError) as exc:
                logger.debug("mirror stream ended on %s: %s", host, exc)
                break

            got_packet = True
            now = time.monotonic()
            self._last_alive_ts = now

            if header.status_code == STATUS_SWITCHING:
                async with self._state_lock:
                    self._set_status_locked(
                        "switching",
                        "板端应用切换中，画面即将自动恢复…",
                        host=host,
                        fps=0.0,
                    )
                continue

            if header.status_code != STATUS_OK:
                async with self._state_lock:
                    self._set_status_locked("error", "板端抓帧异常，正在重试…", host=host, fps=0.0)
                continue

            if payload:
                self._bytes_window.append((now, len(payload)))
                cutoff = now - 2.0
                while self._bytes_window and self._bytes_window[0][0] < cutoff:
                    self._bytes_window.pop(0)
                span = max(0.5, now - self._bytes_window[0][0]) if len(self._bytes_window) > 1 else 1.0
                total_bytes = sum(size for _, size in self._bytes_window)
                kbps = (total_bytes / 1024.0) / span

                frame = MirrorFrame(
                    jpeg=payload,
                    seq=header.seq,
                    osd_active=header.osd_active,
                    fps=header.fps,
                    status_code=header.status_code,
                    received_at=now,
                    kbps=round(kbps, 1),
                )
                async with self._state_lock:
                    self._latest_frame = frame
                    self._current_status = {
                        "type": "status",
                        "state": "streaming",
                        "host": host,
                        "fps": frame.fps,
                        "target_fps": self._fps,
                        "quality": self._quality,
                        "kbps": frame.kbps,
                        "osd_active": frame.osd_active,
                        "viewers": len(self._subscribers),
                        "message": "实时投屏中",
                    }
                    for sub in list(self._subscribers.values()):
                        sub.push_frame(frame)
                        sub.push_status(self.status_snapshot())
            elif header.is_heartbeat:
                async with self._state_lock:
                    self._set_status_locked(
                        "streaming",
                        "画面静止（省流保活中）",
                        host=host,
                        fps=0.0,
                        kbps=0.0,
                        osd_active=header.osd_active,
                    )
        return got_packet

    async def _write_agent_line(self, line: str) -> bool:
        proc = self._proc
        if proc is None or proc.returncode is not None or proc.stdin is None or proc.stdin.is_closing():
            return False
        try:
            proc.stdin.write(line.encode("ascii"))
            await asyncio.wait_for(proc.stdin.drain(), timeout=1.0)
            return True
        except Exception as exc:
            logger.debug("mirror stdin write failed: %s", exc)
            return False

    def _reset_watchdog(self, owner_id: str | None) -> None:
        if self._watchdog_task is not None and not self._watchdog_task.done():
            self._watchdog_task.cancel()
            self._watchdog_task = None
        if owner_id is not None:
            self._watchdog_task = asyncio.create_task(self._touch_watchdog(owner_id), name="pinea-touch-watchdog")

    async def _touch_watchdog(self, owner_id: str) -> None:
        try:
            await asyncio.sleep(self._touch_watchdog_s)
        except asyncio.CancelledError:
            return
        async with self._input_lock:
            if self._touch_owner == owner_id:
                await self._write_agent_line(format_touch_up_cmd())
                self._touch_owner = None
                self._touch_down_ts = 0.0

    async def set_stream_params(self, fps: int, quality: int) -> dict[str, int]:
        """热切换投屏帧率与压缩质量（不断流）。"""
        clean_fps, clean_quality = clamp_stream_params(fps, quality)
        async with self._state_lock:
            self._fps = clean_fps
            self._quality = clean_quality
            self._broadcast_status_locked()
        async with self._input_lock:
            await self._write_agent_line(format_config_cmd(clean_fps, clean_quality))
        return {"fps": clean_fps, "quality": clean_quality}

    async def send_touch(
        self,
        action: str,
        *,
        x: float | int = 0,
        y: float | int = 0,
        x2: float | int | None = None,
        y2: float | int | None = None,
        duration_ms: int = 80,
        owner_id: str = "http",
    ) -> dict[str, Any]:
        """串行注入点击/按下/移动/抬起/滑动，防止多标签并发污染 slot 0。"""
        op = action.strip().lower()
        if op not in {"down", "move", "up", "tap", "long_press", "swipe"}:
            raise ValueError(f"不支持的触控动作: {action}")

        async with self._input_lock:
            if op == "down":
                if self._touch_owner is not None and self._touch_owner != owner_id:
                    await self._write_agent_line(format_touch_up_cmd())
                xi, yi = clamp_logical_coords(x, y)
                if not await self._write_agent_line(format_touch_down_cmd(xi, yi)):
                    raise BoardConnectionError("远程投屏未连接，无法下发按下事件")
                self._touch_owner = owner_id
                self._touch_down_ts = time.monotonic()
                self._reset_watchdog(owner_id)
                return {"ok": True, "action": "down", "x": xi, "y": yi}

            if op == "move":
                if self._touch_owner != owner_id:
                    return {"ok": True, "action": "move", "ignored": True}
                xi, yi = clamp_logical_coords(x, y)
                await self._write_agent_line(format_touch_move_cmd(xi, yi))
                self._reset_watchdog(owner_id)
                return {"ok": True, "action": "move", "x": xi, "y": yi}

            if op == "up":
                if self._touch_owner is not None and self._touch_owner != owner_id:
                    return {"ok": True, "action": "up", "ignored": True}
                elapsed = time.monotonic() - self._touch_down_ts if self._touch_down_ts > 0 else self._min_tap_s
                if self._touch_owner is not None and elapsed < self._min_tap_s:
                    await asyncio.sleep(self._min_tap_s - elapsed)
                await self._write_agent_line(format_touch_up_cmd())
                self._touch_owner = None
                self._touch_down_ts = 0.0
                self._reset_watchdog(None)
                return {"ok": True, "action": "up"}

            # 复合手势（tap / long_press / swipe）：优先走活跃流，流未开时降级单次 SSH 注入
            xi, yi = clamp_logical_coords(x, y)
            if op in {"tap", "long_press"}:
                hold_ms = max(50, min(2000, int(duration_ms if op == "tap" else max(duration_ms, 700))))
                if await self._write_agent_line(format_touch_down_cmd(xi, yi)):
                    self._touch_owner = owner_id
                    try:
                        await asyncio.sleep(hold_ms / 1000.0)
                    finally:
                        await self._write_agent_line(format_touch_up_cmd())
                        self._touch_owner = None
                        self._reset_watchdog(None)
                    return {"ok": True, "action": op, "x": xi, "y": yi, "duration_ms": hold_ms}
                script_lines = f"D {xi} {yi}\nW {hold_ms}\nU\n"
                await self._run_oneshot_input(script_lines)
                return {"ok": True, "action": op, "x": xi, "y": yi, "duration_ms": hold_ms}

            # swipe
            if x2 is None or y2 is None:
                raise ValueError("swipe 动作需要同时提供 x2 与 y2 终点坐标")
            x2i, y2i = clamp_logical_coords(x2, y2)
            swipe_ms = max(120, min(1500, int(duration_ms)))
            steps = max(6, min(16, swipe_ms // 20))
            step_delay_ms = max(12, swipe_ms // steps)
            points = [
                clamp_logical_coords(
                    xi + (x2i - xi) * idx / steps,
                    yi + (y2i - yi) * idx / steps,
                )
                for idx in range(1, steps + 1)
            ]
            if await self._write_agent_line(format_touch_down_cmd(xi, yi)):
                self._touch_owner = owner_id
                try:
                    for px, py in points:
                        await asyncio.sleep(step_delay_ms / 1000.0)
                        await self._write_agent_line(format_touch_move_cmd(px, py))
                finally:
                    await self._write_agent_line(format_touch_up_cmd())
                    self._touch_owner = None
                    self._reset_watchdog(None)
                return {"ok": True, "action": "swipe", "from": [xi, yi], "to": [x2i, y2i]}

            lines = [f"D {xi} {yi}"]
            for px, py in points:
                lines.append(f"W {step_delay_ms}")
                lines.append(f"M {px} {py}")
            lines.append("U")
            await self._run_oneshot_input("\n".join(lines) + "\n")
            return {"ok": True, "action": "swipe", "from": [xi, yi], "to": [x2i, y2i]}

    async def send_func_key(self, mode: str = "short", hold_ms: int | None = None) -> dict[str, Any]:
        """注入松果 CAM 物理 Func 键（短按 80ms / 长按退出 2100ms）。"""
        clean_mode = mode.strip().lower()
        if hold_ms is not None:
            ms = clamp_key_hold_ms(hold_ms)
        elif clean_mode == "short":
            ms = 80
        elif clean_mode == "long":
            ms = 2100
        else:
            raise ValueError("mode 仅支持 short 或 long")

        async with self._input_lock:
            if await self._write_agent_line(format_func_key_cmd(ms)):
                return {"ok": True, "key": "func", "mode": clean_mode, "hold_ms": ms}
            await self._run_oneshot_input(format_func_key_cmd(ms))
            return {"ok": True, "key": "func", "mode": clean_mode, "hold_ms": ms}

    async def reconnect_if_running(self) -> None:
        """热更新板端连接配置后，若当前有投屏流运行则温和终止旧进程触发按新配置重连。"""
        if self._proc is not None and self._proc.returncode is None:
            await self._terminate_proc()

    async def _run_oneshot_input(self, stdin_text: str) -> None:
        errors: list[str] = []
        for host in self._candidate_hosts():
            cmd = build_oneshot_input_ssh_args(self._config, host)
            with ssh_askpass_env(self._config.board) as askpass_env:
                exec_kwargs: dict[str, Any] = {
                    "stdin": asyncio.subprocess.PIPE,
                    "stdout": asyncio.subprocess.PIPE,
                    "stderr": asyncio.subprocess.PIPE,
                }
                if askpass_env is not None:
                    exec_kwargs["env"] = askpass_env
                try:
                    proc = await self._subprocess_factory(*cmd, **exec_kwargs)
                    _, stderr = await asyncio.wait_for(proc.communicate(stdin_text.encode("ascii")), timeout=10.0)
                except (TimeoutError, asyncio.TimeoutError):
                    errors.append(f"{host}: 输入注入超时")
                    continue
                except OSError as exc:
                    raise BoardConnectionError(f"无法调用 ssh 注入输入: {exc}") from exc
            if proc.returncode == 0:
                return
            err_msg = (stderr or b"").decode("utf-8", errors="replace").strip()
            if proc.returncode == 255:
                errors.append(f"{host}: {err_msg or 'SSH 连接失败'}")
                continue
            raise BoardCommandError(f"板端输入注入失败 ({host}, exit={proc.returncode}): {err_msg}")
        raise BoardConnectionError("无法连接松果 CAM 注入输入：" + "；".join(errors))

    async def capture_snapshot(self, *, quality: int = 80) -> bytes:
        """获取单张板端屏幕 JPEG：流运行中直出缓存最新帧，空闲时按需单帧抓取。"""
        cached = self._latest_frame
        if cached is not None and self._proc is not None and self._proc.returncode is None:
            if (time.monotonic() - self._last_alive_ts) <= 5.0:
                return cached.jpeg

        _, clean_q = clamp_stream_params(self._fps, quality)
        errors: list[str] = []
        for host in self._candidate_hosts():
            cmd = build_mirror_ssh_args(self._config, host, fps=5, quality=clean_q, one_shot=True)
            with ssh_askpass_env(self._config.board) as askpass_env:
                exec_kwargs: dict[str, Any] = {
                    "stdin": asyncio.subprocess.DEVNULL,
                    "stdout": asyncio.subprocess.PIPE,
                    "stderr": asyncio.subprocess.PIPE,
                }
                if askpass_env is not None:
                    exec_kwargs["env"] = askpass_env
                try:
                    proc = await self._subprocess_factory(*cmd, **exec_kwargs)
                    stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=8.0)
                except (TimeoutError, asyncio.TimeoutError):
                    errors.append(f"{host}: 截屏超时")
                    continue
                except OSError as exc:
                    raise BoardConnectionError(f"无法调用 ssh 截屏: {exc}") from exc

            if proc.returncode == 0 and len(stdout) >= FRAME_HEADER_SIZE:
                try:
                    header = unpack_frame_header(stdout[:FRAME_HEADER_SIZE])
                    payload = stdout[FRAME_HEADER_SIZE : FRAME_HEADER_SIZE + header.payload_len]
                    if payload:
                        return payload
                except ValueError as exc:
                    raise BoardCommandError(f"板端截屏帧头解析失败: {exc}") from exc
            err_msg = (stderr or b"").decode("utf-8", errors="replace").strip()
            if proc.returncode == 255:
                errors.append(f"{host}: {err_msg or 'SSH 连接失败'}")
                continue
            raise BoardCommandError(f"板端截屏失败 ({host}, exit={proc.returncode}): {err_msg}")
        raise BoardConnectionError("无法连接松果 CAM 截屏：" + "；".join(errors))
