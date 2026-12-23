"""板端纯内存 VO 抓帧与 evdev 触控/按键注入代理脚本及线协议工具。

严禁在板端代理脚本中 `import maix`，以避免触发 UART4 初始化、默认退出监听及额外内存开销。
"""

from __future__ import annotations

import struct
from dataclasses import dataclass

FRAME_MAGIC = b"PDFR"
FRAME_HEADER_FMT = "<4sIIBBH"
FRAME_HEADER_SIZE = struct.calcsize(FRAME_HEADER_FMT)
MAX_FRAME_PAYLOAD_BYTES = 1024 * 1024

FLAG_OSD_ACTIVE = 1 << 0
FLAG_STATIC_HEARTBEAT = 1 << 1

STATUS_OK = 0
STATUS_SWITCHING = 1
STATUS_ERROR = 2

LOGICAL_WIDTH = 640
LOGICAL_HEIGHT = 480
RAW_TOUCH_MAX_X = 479
RAW_TOUCH_MAX_Y = 639

MIN_FPS = 1
MAX_FPS = 15
MIN_QUALITY = 40
MAX_QUALITY = 85
MIN_KEY_HOLD_MS = 50
MAX_KEY_HOLD_MS = 3000

FUNC_KEY_CODE = 431  # KEY_DISPLAYTOGGLE；MaixCDK 内部会重映射为 352 (KEY_OK)


@dataclass(frozen=True)
class MirrorFrameHeader:
    """`PDFR` 16 字节二进制帧头结构。"""

    payload_len: int
    seq: int
    flags: int
    fps_x10: int
    status_code: int

    @property
    def osd_active(self) -> bool:
        return bool(self.flags & FLAG_OSD_ACTIVE)

    @property
    def is_heartbeat(self) -> bool:
        return bool(self.flags & FLAG_STATIC_HEARTBEAT)

    @property
    def fps(self) -> float:
        return round(self.fps_x10 / 10.0, 1)


def pack_frame_header(
    payload_len: int,
    seq: int,
    *,
    flags: int = 0,
    fps_x10: int = 0,
    status_code: int = STATUS_OK,
) -> bytes:
    """编码 16 字节 `PDFR` 帧头。"""
    return struct.pack(
        FRAME_HEADER_FMT,
        FRAME_MAGIC,
        max(0, int(payload_len)),
        max(0, int(seq)) & 0xFFFFFFFF,
        int(flags) & 0xFF,
        max(0, min(255, int(fps_x10))),
        int(status_code) & 0xFFFF,
    )


def unpack_frame_header(raw: bytes) -> MirrorFrameHeader:
    """解码并校验 16 字节 `PDFR` 帧头。"""
    if len(raw) != FRAME_HEADER_SIZE:
        raise ValueError(f"帧头长度异常: 期望 {FRAME_HEADER_SIZE} 字节，实际 {len(raw)} 字节")
    magic, payload_len, seq, flags, fps_x10, status_code = struct.unpack(FRAME_HEADER_FMT, raw)
    if magic != FRAME_MAGIC:
        raise ValueError(f"非法帧魔数: {magic!r}")
    if payload_len > MAX_FRAME_PAYLOAD_BYTES:
        raise ValueError(f"帧负载超出上限: {payload_len} > {MAX_FRAME_PAYLOAD_BYTES}")
    return MirrorFrameHeader(
        payload_len=payload_len,
        seq=seq,
        flags=flags,
        fps_x10=fps_x10,
        status_code=status_code,
    )


def clamp_logical_coords(x: float | int, y: float | int) -> tuple[int, int]:
    """将浏览器逻辑坐标裁剪到 640×480 有效整数像素。"""
    xi = max(0, min(LOGICAL_WIDTH - 1, int(round(float(x)))))
    yi = max(0, min(LOGICAL_HEIGHT - 1, int(round(float(y)))))
    return xi, yi


def logical_to_evdev(x: float | int, y: float | int) -> tuple[int, int]:
    """将逻辑 640×480 横屏坐标映射为 `hyn_ts` 原始 480×640 evdev 坐标。"""
    xi, yi = clamp_logical_coords(x, y)
    raw_x = max(0, min(RAW_TOUCH_MAX_X, RAW_TOUCH_MAX_X - yi))
    raw_y = max(0, min(RAW_TOUCH_MAX_Y, xi))
    return raw_x, raw_y


def clamp_stream_params(fps: int, quality: int) -> tuple[int, int]:
    """裁剪投屏帧率与 JPEG 压缩质量参数。"""
    return (
        max(MIN_FPS, min(MAX_FPS, int(fps))),
        max(MIN_QUALITY, min(MAX_QUALITY, int(quality))),
    )


def clamp_key_hold_ms(hold_ms: int) -> int:
    """裁剪虚拟 Func 按键按住时长（毫秒）。"""
    return max(MIN_KEY_HOLD_MS, min(MAX_KEY_HOLD_MS, int(hold_ms)))


def format_touch_down_cmd(x: float | int, y: float | int) -> str:
    xi, yi = clamp_logical_coords(x, y)
    return f"D {xi} {yi}\n"


def format_touch_move_cmd(x: float | int, y: float | int) -> str:
    xi, yi = clamp_logical_coords(x, y)
    return f"M {xi} {yi}\n"


def format_touch_up_cmd() -> str:
    return "U\n"


def format_func_key_cmd(hold_ms: int) -> str:
    return f"K {clamp_key_hold_ms(hold_ms)}\n"


def format_config_cmd(fps: int, quality: int) -> str:
    clean_fps, clean_quality = clamp_stream_params(fps, quality)
    return f"C {clean_fps} {clean_quality}\n"


def format_quit_cmd() -> str:
    return "Q\n"


def format_force_keyframe_cmd() -> str:
    return "F\n"


# 纯内存运行的板端双线程抓帧 + evdev 注入脚本（经 SSH 执行，零板端写盘、零 import maix）
BOARD_MIRROR_AGENT_SCRIPT = r'''
import ctypes
import fcntl
import os
import struct
import sys
import threading
import time

import cv2
import numpy as np

MAGIC = b"PDFR"
HDR_FMT = "<4sIIBBH"
FLAG_OSD = 1
FLAG_HEARTBEAT = 2
STATUS_OK = 0
STATUS_SWITCHING = 1
STATUS_ERROR = 2

IOCTL_VO_GET_LAYER_FRAME = 0x40205A0A
FBIOGET_VSCREENINFO = 0x4600
FBIOGET_FSCREENINFO = 0x4602
AX_VIDEO_FRAME_SIZE = 232
AX_MOD_VO = 3

EV_SYN = 0x00
EV_KEY = 0x01
EV_ABS = 0x03
SYN_REPORT = 0
BTN_TOOL_FINGER = 325
BTN_TOUCH = 330
FUNC_KEY_CODE = 431
ABS_MT_SLOT = 47
ABS_MT_POSITION_X = 53
ABS_MT_POSITION_Y = 54
ABS_MT_TRACKING_ID = 57


def _pack_ev(ev_type, code, value):
    now = time.time()
    sec = int(now)
    usec = int((now - sec) * 1_000_000)
    # 必须使用本机对齐格式 "llHHi"（aarch64 下为 24 字节）；"<llHHi" 会按标准 32 位打包成 16 字节导致 EINVAL
    return struct.pack("llHHi", sec, usec, ev_type, code, int(value))


def _clamp(v, lo, hi):
    return lo if v < lo else (hi if v > hi else v)


def _logical_to_raw(x_log, y_log):
    xi = _clamp(int(x_log), 0, 639)
    yi = _clamp(int(y_log), 0, 479)
    return _clamp(479 - yi, 0, 479), _clamp(xi, 0, 639)


class EvdevInjector:
    def __init__(self, touch_dev="/dev/input/event1", key_dev="/dev/input/event0"):
        self._touch_dev = touch_dev
        self._key_dev = key_dev
        self._touch_fd = -1
        self._key_fd = -1
        self._touch_down = False
        self._key_down = False
        self._lock = threading.Lock()

    def _ensure_touch(self):
        if self._touch_fd < 0:
            self._touch_fd = os.open(self._touch_dev, os.O_WRONLY)
        return self._touch_fd

    def _ensure_key(self):
        if self._key_fd < 0:
            self._key_fd = os.open(self._key_dev, os.O_WRONLY)
        return self._key_fd

    def touch_down(self, x_log, y_log):
        raw_x, raw_y = _logical_to_raw(x_log, y_log)
        # 同帧先写入异或扰动坐标，根治内核 MT 同坐标去重导致新开应用首点错位 [0, 0]
        payload = b"".join([
            _pack_ev(EV_ABS, ABS_MT_SLOT, 0),
            _pack_ev(EV_ABS, ABS_MT_TRACKING_ID, 0),
            _pack_ev(EV_ABS, ABS_MT_POSITION_X, raw_x ^ 1),
            _pack_ev(EV_ABS, ABS_MT_POSITION_Y, raw_y ^ 1),
            _pack_ev(EV_ABS, ABS_MT_POSITION_X, raw_x),
            _pack_ev(EV_ABS, ABS_MT_POSITION_Y, raw_y),
            _pack_ev(EV_KEY, BTN_TOUCH, 1),
            _pack_ev(EV_KEY, BTN_TOOL_FINGER, 1),
            _pack_ev(EV_SYN, SYN_REPORT, 0),
        ])
        with self._lock:
            fd = self._ensure_touch()
            os.write(fd, payload)
            self._touch_down = True

    def touch_move(self, x_log, y_log):
        raw_x, raw_y = _logical_to_raw(x_log, y_log)
        payload = b"".join([
            _pack_ev(EV_ABS, ABS_MT_SLOT, 0),
            _pack_ev(EV_ABS, ABS_MT_POSITION_X, raw_x),
            _pack_ev(EV_ABS, ABS_MT_POSITION_Y, raw_y),
            _pack_ev(EV_SYN, SYN_REPORT, 0),
        ])
        with self._lock:
            if not self._touch_down:
                return
            fd = self._ensure_touch()
            os.write(fd, payload)

    def touch_up(self):
        payload = b"".join([
            _pack_ev(EV_ABS, ABS_MT_SLOT, 0),
            _pack_ev(EV_ABS, ABS_MT_TRACKING_ID, -1),
            _pack_ev(EV_KEY, BTN_TOUCH, 0),
            _pack_ev(EV_KEY, BTN_TOOL_FINGER, 0),
            _pack_ev(EV_SYN, SYN_REPORT, 0),
        ])
        with self._lock:
            if self._touch_fd < 0 and not self._touch_down:
                return
            try:
                fd = self._ensure_touch()
                os.write(fd, payload)
            finally:
                self._touch_down = False

    def func_press(self, hold_ms, stop_event):
        hold_s = _clamp(int(hold_ms), 50, 3000) / 1000.0
        down_pkt = _pack_ev(EV_KEY, FUNC_KEY_CODE, 1) + _pack_ev(EV_SYN, SYN_REPORT, 0)
        up_pkt = _pack_ev(EV_KEY, FUNC_KEY_CODE, 0) + _pack_ev(EV_SYN, SYN_REPORT, 0)
        with self._lock:
            fd = self._ensure_key()
            os.write(fd, down_pkt)
            self._key_down = True
        try:
            stop_event.wait(hold_s)
        finally:
            with self._lock:
                if self._key_fd >= 0 and self._key_down:
                    try:
                        os.write(self._key_fd, up_pkt)
                    finally:
                        self._key_down = False

    def release_all_and_close(self):
        try:
            if self._touch_down:
                self.touch_up()
        except OSError:
            pass
        with self._lock:
            if self._key_down and self._key_fd >= 0:
                try:
                    os.write(
                        self._key_fd,
                        _pack_ev(EV_KEY, FUNC_KEY_CODE, 0) + _pack_ev(EV_SYN, SYN_REPORT, 0),
                    )
                except OSError:
                    pass
                self._key_down = False
            for attr in ("_touch_fd", "_key_fd"):
                fd = getattr(self, attr)
                if fd >= 0:
                    try:
                        os.close(fd)
                    except OSError:
                        pass
                    setattr(self, attr, -1)


class AxeraVoGrabber:
    def __init__(self):
        ctypes.CDLL("/opt/lib/libax_syslog.so", mode=ctypes.RTLD_GLOBAL)
        self._sys = ctypes.CDLL("/opt/lib/libax_sys.so", mode=ctypes.RTLD_GLOBAL)
        self._sys.AX_SYS_Init.argtypes = []
        self._sys.AX_SYS_Init.restype = ctypes.c_int
        self._sys.AX_SYS_Deinit.argtypes = []
        self._sys.AX_SYS_Deinit.restype = ctypes.c_int
        self._sys.AX_SYS_MmapCache.argtypes = [ctypes.c_uint64, ctypes.c_uint32]
        self._sys.AX_SYS_MmapCache.restype = ctypes.c_void_p
        self._sys.AX_SYS_MinvalidateCache.argtypes = [ctypes.c_uint64, ctypes.c_void_p, ctypes.c_uint32]
        self._sys.AX_SYS_MinvalidateCache.restype = ctypes.c_int
        self._sys.AX_SYS_Munmap.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
        self._sys.AX_SYS_Munmap.restype = ctypes.c_int
        self._sys.AX_POOL_DecreaseRefCnt_Inter.argtypes = [ctypes.c_uint32, ctypes.c_uint32]
        self._sys.AX_POOL_DecreaseRefCnt_Inter.restype = ctypes.c_int

        rc = self._sys.AX_SYS_Init()
        if rc != 0:
            raise OSError(f"AX_SYS_Init failed: {rc}")
        self._sys_inited = True

        self._fb_fd = -1
        self._fb_phy = 0
        self._fb_len = 0
        self._fb_stride = 0
        self._fb_vir = None
        self._init_fb0()

    def _init_fb0(self):
        try:
            fd = os.open("/dev/fb0", os.O_RDONLY)
            try:
                finfo = bytearray(68)
                fcntl.ioctl(fd, FBIOGET_FSCREENINFO, finfo)
                smem_start, smem_len = struct.unpack_from("<QI", finfo, 16)
                line_length = struct.unpack_from("<I", finfo, 48)[0]
            except OSError:
                os.close(fd)
                return
            if not smem_start or not smem_len or not line_length:
                os.close(fd)
                return
            vir = self._sys.AX_SYS_MmapCache(smem_start, smem_len)
            if not vir:
                os.close(fd)
                return
            self._fb_fd = fd
            self._fb_phy = smem_start
            self._fb_len = smem_len
            self._fb_stride = line_length
            self._fb_vir = vir
        except OSError:
            pass

    def _read_plane(self, phy, size):
        vir = self._sys.AX_SYS_MmapCache(phy, size)
        if not vir:
            raise OSError("AX_SYS_MmapCache failed")
        try:
            self._sys.AX_SYS_MinvalidateCache(phy, vir, size)
            return ctypes.string_at(vir, size)
        finally:
            self._sys.AX_SYS_Munmap(vir, size)

    def _blend_fb0_if_active(self, bgr_portrait):
        if self._fb_fd < 0 or not self._fb_vir:
            return False
        try:
            vinfo = bytearray(160)
            fcntl.ioctl(self._fb_fd, FBIOGET_VSCREENINFO, vinfo)
            xres, yres = struct.unpack_from("<II", vinfo, 0)
            yoffset = struct.unpack_from("<I", vinfo, 20)[0]
            if xres != bgr_portrait.shape[1] or yres != bgr_portrait.shape[0]:
                return False
            page_off = yoffset * self._fb_stride
            page_size = yres * self._fb_stride
            if page_off + page_size > self._fb_len:
                return False
            page_phy = self._fb_phy + page_off
            page_vir = self._fb_vir + page_off
            self._sys.AX_SYS_MinvalidateCache(page_phy, page_vir, page_size)
            buf = (ctypes.c_uint8 * page_size).from_address(page_vir)
            u64 = np.frombuffer(buf, dtype=np.uint64)
            if not bool(u64.any()):
                return False
            bgra = np.frombuffer(buf, dtype=np.uint8).reshape((yres, self._fb_stride))[:, : xres * 4].reshape((yres, xres, 4))
            alpha = bgra[:, :, 3]
            row_mask = alpha.any(axis=1)
            if not bool(row_mask.any()):
                return False
            sub_osd = bgra[row_mask]
            sub_a = sub_osd[:, :, 3:4].astype(np.uint16)
            sub_bg = bgr_portrait[row_mask].astype(np.uint16)
            sub_fg = sub_osd[:, :, :3].astype(np.uint16)
            blended = ((sub_fg * sub_a + sub_bg * (255 - sub_a)) >> 8).astype(np.uint8)
            bgr_portrait[row_mask] = blended
            return True
        except Exception:
            return False

    def grab_bgr_landscape(self, timeout_ms=200):
        fd = os.open("/dev/vo_layer0", os.O_RDWR)
        frame_buf = ctypes.create_string_buffer(AX_VIDEO_FRAME_SIZE)
        blk0 = 0
        blk1 = 0
        try:
            req = bytearray(
                struct.pack(
                    "<QIIQiI",
                    0,
                    AX_VIDEO_FRAME_SIZE,
                    0,
                    ctypes.addressof(frame_buf),
                    int(timeout_ms),
                    0,
                )
            )
            fcntl.ioctl(fd, IOCTL_VO_GET_LAYER_FRAME, req)
            w, h, _fmt = struct.unpack_from("<III", frame_buf, 0)
            stride0, stride1, _stride2 = struct.unpack_from("<III", frame_buf, 32)
            phy0, phy1, _phy2 = struct.unpack_from("<QQQ", frame_buf, 56)
            blk0, blk1, _blk2 = struct.unpack_from("<III", frame_buf, 164)
            if w <= 0 or h <= 0 or phy0 == 0:
                raise OSError("empty VO frame")
            stride0 = stride0 or w
            stride1 = stride1 or stride0
            y_bytes = h * stride0
            uv_h = h // 2
            uv_bytes = uv_h * stride1

            if phy1 == 0 or (phy1 == phy0 + y_bytes and stride1 == stride0):
                raw = self._read_plane(phy0, y_bytes + uv_bytes)
                nv12 = np.frombuffer(raw, dtype=np.uint8).reshape((h + uv_h, stride0))
                if stride0 != w:
                    nv12 = np.ascontiguousarray(nv12[:, :w])
            else:
                y_raw = self._read_plane(phy0, y_bytes)
                uv_raw = self._read_plane(phy1, uv_bytes)
                y_arr = np.frombuffer(y_raw, dtype=np.uint8).reshape((h, stride0))[:, :w]
                uv_arr = np.frombuffer(uv_raw, dtype=np.uint8).reshape((uv_h, stride1))[:, :w]
                nv12 = np.vstack((y_arr, uv_arr))

            bgr = cv2.cvtColor(nv12, cv2.COLOR_YUV2BGR_NV12)
        finally:
            if blk0:
                self._sys.AX_POOL_DecreaseRefCnt_Inter(blk0, AX_MOD_VO)
            if blk1 and blk1 != blk0:
                self._sys.AX_POOL_DecreaseRefCnt_Inter(blk1, AX_MOD_VO)
            os.close(fd)

        osd_active = self._blend_fb0_if_active(bgr)
        return cv2.transpose(bgr), osd_active

    def close(self):
        if self._fb_vir:
            try:
                self._sys.AX_SYS_Munmap(self._fb_vir, self._fb_len)
            except Exception:
                pass
            self._fb_vir = None
        if self._fb_fd >= 0:
            try:
                os.close(self._fb_fd)
            except OSError:
                pass
            self._fb_fd = -1
        if getattr(self, "_sys_inited", False):
            try:
                self._sys.AX_SYS_Deinit()
            except Exception:
                pass
            self._sys_inited = False


def _write_packet(stdout_buf, payload, seq, flags, fps_x10, status_code):
    hdr = struct.pack(
        HDR_FMT,
        MAGIC,
        len(payload),
        seq & 0xFFFFFFFF,
        flags & 0xFF,
        _clamp(int(fps_x10), 0, 255),
        status_code & 0xFFFF,
    )
    stdout_buf.write(hdr)
    if payload:
        stdout_buf.write(payload)
    stdout_buf.flush()


def main():
    one_shot = "--once" in sys.argv
    fps_init = 10
    q_init = 75
    for idx, arg in enumerate(sys.argv[1:], start=1):
        if arg == "--fps" and idx + 1 < len(sys.argv):
            fps_init = _clamp(int(sys.argv[idx + 1]), 1, 15)
        elif arg == "--quality" and idx + 1 < len(sys.argv):
            q_init = _clamp(int(sys.argv[idx + 1]), 40, 85)

    state = {
        "fps": fps_init,
        "quality": q_init,
        "force_keyframe": True,
    }
    state_lock = threading.Lock()
    stop_event = threading.Event()
    injector = EvdevInjector()
    grabber = AxeraVoGrabber()
    stdout_buf = sys.stdout.buffer

    def stdin_loop():
        try:
            for raw_line in sys.stdin:
                if stop_event.is_set():
                    break
                parts = raw_line.strip().split()
                if not parts:
                    continue
                cmd = parts[0].upper()
                try:
                    if cmd == "D" and len(parts) >= 3:
                        injector.touch_down(int(parts[1]), int(parts[2]))
                    elif cmd == "M" and len(parts) >= 3:
                        injector.touch_move(int(parts[1]), int(parts[2]))
                    elif cmd == "U":
                        injector.touch_up()
                    elif cmd == "K":
                        hold_ms = int(parts[1]) if len(parts) >= 2 else 80
                        injector.func_press(hold_ms, stop_event)
                    elif cmd == "C" and len(parts) >= 3:
                        new_fps = _clamp(int(parts[1]), 1, 15)
                        new_q = _clamp(int(parts[2]), 40, 85)
                        with state_lock:
                            state["fps"] = new_fps
                            state["quality"] = new_q
                            state["force_keyframe"] = True
                    elif cmd == "F":
                        with state_lock:
                            state["force_keyframe"] = True
                    elif cmd == "Q":
                        break
                except Exception as exc:
                    sys.stderr.write(f"input_err: {exc}\n")
                    sys.stderr.flush()
        finally:
            stop_event.set()
            injector.release_all_and_close()

    in_thread = None
    if not one_shot:
        in_thread = threading.Thread(target=stdin_loop, name="mirror-stdin", daemon=True)
        in_thread.start()

    seq = 0
    last_bgr = None
    last_emit_ts = 0.0
    fps_window = []

    try:
        while not stop_event.is_set():
            loop_start = time.monotonic()
            with state_lock:
                target_fps = state["fps"]
                quality = state["quality"]
                force_kf = state["force_keyframe"]
                state["force_keyframe"] = False

            try:
                bgr, osd_active = grabber.grab_bgr_landscape(timeout_ms=200)
            except Exception as exc:
                if one_shot:
                    sys.stderr.write(f"grab_err: {exc}\n")
                    sys.stderr.flush()
                    sys.exit(2)
                seq += 1
                try:
                    _write_packet(stdout_buf, b"", seq, FLAG_HEARTBEAT, 0, STATUS_SWITCHING)
                except BrokenPipeError:
                    break
                stop_event.wait(0.2)
                continue

            now = time.monotonic()
            changed = force_kf or last_bgr is None or not np.array_equal(bgr, last_bgr)

            flags = FLAG_OSD if osd_active else 0
            if changed or one_shot:
                ok, enc = cv2.imencode(".jpg", bgr, [int(cv2.IMWRITE_JPEG_QUALITY), quality])
                if not ok:
                    continue
                jpeg = enc.tobytes()
                last_bgr = bgr.copy()
                last_emit_ts = now
                fps_window.append(now)
                cutoff = now - 2.0
                while fps_window and fps_window[0] < cutoff:
                    fps_window.pop(0)
                est_fps = (len(fps_window) / max(0.25, now - fps_window[0])) if len(fps_window) > 1 else float(target_fps)
                seq += 1
                try:
                    _write_packet(stdout_buf, jpeg, seq, flags, int(round(est_fps * 10)), STATUS_OK)
                except BrokenPipeError:
                    break
                if one_shot:
                    break
            elif now - last_emit_ts >= 1.0:
                last_emit_ts = now
                seq += 1
                try:
                    _write_packet(stdout_buf, b"", seq, flags | FLAG_HEARTBEAT, 0, STATUS_OK)
                except BrokenPipeError:
                    break

            interval = 1.0 / max(1, target_fps)
            remain = interval - (time.monotonic() - loop_start)
            if remain > 0.002:
                stop_event.wait(remain)
    finally:
        stop_event.set()
        injector.release_all_and_close()
        grabber.close()
        if in_thread is not None and in_thread.is_alive():
            in_thread.join(timeout=0.3)


if __name__ == "__main__":
    main()
'''.lstrip()
