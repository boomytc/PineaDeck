//! 松果 CAM 实时投屏会话管理器、二进制 `PDFR` 帧协议解析与远程触控/Func 键注入。
//!
//! 板端代理脚本（`assets/board_mirror_agent.py`）于编译期通过 `include_str!` 无损嵌入，
//! 运行时通过 SSH 纯内存启动 `python3 -u -c`，零板端写盘、零 `import maix`。

use std::collections::VecDeque;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use bytes::{Buf, Bytes, BytesMut};
use pinea_protocol::{
    MirrorConfig, MirrorKeyAction, MirrorKeyEvent, MirrorState, MirrorStatus, MirrorTouchAction,
    MirrorTouchEvent,
};
use tokio::sync::{broadcast, mpsc, watch, Mutex};
use tokio::task::JoinHandle;
use tokio::time::{sleep, timeout};
use tokio_util::sync::CancellationToken;
use tracing::{debug, warn};

use crate::error::{DeviceError, DeviceResult};
use crate::ssh::{shell_quote, ExecOptions, SshClient, SshStream};

/// 编译期无损嵌入的原始 `board_mirror_agent.py` 资产。
pub const BOARD_MIRROR_AGENT_ASSET: &str = include_str!("../assets/board_mirror_agent.py");

/// `PDFR` 二进制帧头魔数。
pub const FRAME_MAGIC: [u8; 4] = *b"PDFR";

/// `PDFR` 二进制帧头固定字节长度（`<4sIIBBH` = 16 字节）。
pub const FRAME_HEADER_SIZE: usize = 16;

/// 单帧 JPEG 负载上限（1 MiB）。
pub const MAX_FRAME_PAYLOAD_BYTES: usize = 1024 * 1024;

/// 帧标志位：板端 OSD 叠加层处于激活状态。
pub const FLAG_OSD_ACTIVE: u8 = 1 << 0;

/// 帧标志位：画面静止保活心跳帧（负载长度为 0）。
pub const FLAG_STATIC_HEARTBEAT: u8 = 1 << 1;

/// 帧状态码：正常抓帧。
pub const STATUS_OK: u16 = 0;

/// 帧状态码：板端正在切换应用，VO 帧暂不可用。
pub const STATUS_SWITCHING: u16 = 1;

/// 帧状态码：板端抓帧异常。
pub const STATUS_ERROR: u16 = 2;

/// 松果 CAM 逻辑横屏分辨率宽。
pub const LOGICAL_WIDTH: u16 = 640;

/// 松果 CAM 逻辑横屏分辨率高。
pub const LOGICAL_HEIGHT: u16 = 480;

/// 原始 `hyn_ts` 触摸屏竖屏最大 X 坐标。
pub const RAW_TOUCH_MAX_X: u16 = 479;

/// 原始 `hyn_ts` 触摸屏竖屏最大 Y 坐标。
pub const RAW_TOUCH_MAX_Y: u16 = 639;

/// 投屏帧率与质量上下限。
pub const MIN_FPS: u8 = 1;
pub const MAX_FPS: u8 = 15;
pub const MIN_QUALITY: u8 = 40;
pub const MAX_QUALITY: u8 = 85;
pub const MIN_KEY_HOLD_MS: u32 = 50;
pub const MAX_KEY_HOLD_MS: u32 = 3000;

/// 短按 / 长按物理 Func 键默认时长（毫秒）。
pub const FUNC_SHORT_PRESS_MS: u32 = 80;
pub const FUNC_LONG_PRESS_MS: u32 = 2100;

/// 帧广播通道容量（慢消费者自动滞后丢帧，永不阻塞抓帧循环）。
const FRAME_BROADCAST_CAPACITY: usize = 8;

/// `PDFR` 16 字节二进制帧头。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MirrorFrameHeader {
    pub payload_len: u32,
    pub seq: u32,
    pub flags: u8,
    pub fps_x10: u8,
    pub status_code: u16,
}

impl MirrorFrameHeader {
    /// 板端 `/dev/fb0` OSD 层是否处于叠加激活状态。
    pub fn osd_active(self) -> bool {
        (self.flags & FLAG_OSD_ACTIVE) != 0
    }

    /// 是否为静止画面保活心跳帧。
    pub fn is_heartbeat(self) -> bool {
        (self.flags & FLAG_STATIC_HEARTBEAT) != 0
    }

    /// 返回实测帧率（保留 1 位小数）。
    pub fn fps(self) -> f32 {
        (self.fps_x10 as f32) / 10.0
    }
}

/// 广播给各订阅者的单帧投屏数据。
#[derive(Debug, Clone, PartialEq)]
pub struct MirrorFrame {
    pub jpeg: Bytes,
    pub seq: u32,
    pub osd_active: bool,
    pub fps: f32,
    pub status_code: u16,
    pub kbps: f32,
    pub received_at_ms: u64,
}

/// 从编译期嵌入的 `board_mirror_agent.py` 中提取板端纯内存执行的代理脚本正文。
pub fn extract_board_mirror_agent_script() -> DeviceResult<&'static str> {
    static SCRIPT: OnceLock<Option<&'static str>> = OnceLock::new();
    let extracted = SCRIPT.get_or_init(|| {
        const START_MARKER: &str = "BOARD_MIRROR_AGENT_SCRIPT = r'''";
        const END_MARKER: &str = "'''.lstrip()";
        if let Some(start_idx) = BOARD_MIRROR_AGENT_ASSET.find(START_MARKER) {
            let body_start = start_idx + START_MARKER.len();
            if let Some(end_rel) = BOARD_MIRROR_AGENT_ASSET[body_start..].find(END_MARKER) {
                return Some(BOARD_MIRROR_AGENT_ASSET[body_start..body_start + end_rel].trim_start());
            }
            return None;
        }
        // 兼容直接嵌入独立脚本文件的形态。
        Some(BOARD_MIRROR_AGENT_ASSET.trim_start())
    });

    extracted.ok_or_else(|| {
        DeviceError::Mirror("无法从内嵌资产提取 BOARD_MIRROR_AGENT_SCRIPT 正文".to_string())
    })
}

/// 编码 16 字节小端 `PDFR` 二进制帧头。
pub fn pack_frame_header(
    payload_len: u32,
    seq: u32,
    flags: u8,
    fps_x10: u8,
    status_code: u16,
) -> [u8; FRAME_HEADER_SIZE] {
    let mut buf = [0u8; FRAME_HEADER_SIZE];
    buf[0..4].copy_from_slice(&FRAME_MAGIC);
    buf[4..8].copy_from_slice(&payload_len.to_le_bytes());
    buf[8..12].copy_from_slice(&seq.to_le_bytes());
    buf[12] = flags;
    buf[13] = fps_x10;
    buf[14..16].copy_from_slice(&status_code.to_le_bytes());
    buf
}

/// 解码并校验 16 字节小端 `PDFR` 二进制帧头。
pub fn unpack_frame_header(raw: &[u8]) -> DeviceResult<MirrorFrameHeader> {
    if raw.len() != FRAME_HEADER_SIZE {
        return Err(DeviceError::Mirror(format!(
            "帧头长度异常: 期望 {FRAME_HEADER_SIZE} 字节，实际 {} 字节",
            raw.len()
        )));
    }
    if raw[0..4] != FRAME_MAGIC {
        return Err(DeviceError::Mirror(format!(
            "非法投屏帧魔数: {:?}",
            &raw[0..4]
        )));
    }
    let payload_len = u32::from_le_bytes([raw[4], raw[5], raw[6], raw[7]]);
    if (payload_len as usize) > MAX_FRAME_PAYLOAD_BYTES {
        return Err(DeviceError::Mirror(format!(
            "投屏帧负载超出上限: {payload_len} > {MAX_FRAME_PAYLOAD_BYTES}"
        )));
    }
    let seq = u32::from_le_bytes([raw[8], raw[9], raw[10], raw[11]]);
    let flags = raw[12];
    let fps_x10 = raw[13];
    let status_code = u16::from_le_bytes([raw[14], raw[15]]);
    Ok(MirrorFrameHeader {
        payload_len,
        seq,
        flags,
        fps_x10,
        status_code,
    })
}

/// 将逻辑横屏坐标裁剪到 640×480 有效像素。
pub fn clamp_logical_coords(x: u16, y: u16) -> (u16, u16) {
    (
        x.min(LOGICAL_WIDTH - 1),
        y.min(LOGICAL_HEIGHT - 1),
    )
}

/// 将逻辑 640×480 横屏坐标映射为 `hyn_ts` 原始 480×640 evdev 坐标。
pub fn logical_to_evdev(x: u16, y: u16) -> (u16, u16) {
    let (xi, yi) = clamp_logical_coords(x, y);
    let raw_x = RAW_TOUCH_MAX_X.saturating_sub(yi).min(RAW_TOUCH_MAX_X);
    let raw_y = xi.min(RAW_TOUCH_MAX_Y);
    (raw_x, raw_y)
}

/// 裁剪投屏目标帧率（1..=15）与 JPEG 质量（40..=85）。
pub fn clamp_stream_params(fps: u8, quality: u8) -> (u8, u8) {
    (
        fps.clamp(MIN_FPS, MAX_FPS),
        quality.clamp(MIN_QUALITY, MAX_QUALITY),
    )
}

/// 裁剪物理 Func 键按住时长（50..=3000 毫秒）。
pub fn clamp_key_hold_ms(hold_ms: u32) -> u32 {
    hold_ms.clamp(MIN_KEY_HOLD_MS, MAX_KEY_HOLD_MS)
}

pub fn format_touch_down_cmd(x: u16, y: u16) -> String {
    let (xi, yi) = clamp_logical_coords(x, y);
    format!("D {xi} {yi}\n")
}

pub fn format_touch_move_cmd(x: u16, y: u16) -> String {
    let (xi, yi) = clamp_logical_coords(x, y);
    format!("M {xi} {yi}\n")
}

pub fn format_touch_up_cmd() -> &'static str {
    "U\n"
}

pub fn format_func_key_cmd(hold_ms: u32) -> String {
    format!("K {}\n", clamp_key_hold_ms(hold_ms))
}

pub fn format_config_cmd(fps: u8, quality: u8) -> String {
    let (clean_fps, clean_quality) = clamp_stream_params(fps, quality);
    format!("C {clean_fps} {clean_quality}\n")
}

pub fn format_quit_cmd() -> &'static str {
    "Q\n"
}

pub fn format_force_keyframe_cmd() -> &'static str {
    "F\n"
}

/// 构造启动板端纯内存投屏代理的远端命令。
pub fn build_mirror_agent_command(fps: u8, quality: u8, one_shot: bool) -> DeviceResult<String> {
    let script = extract_board_mirror_agent_script()?;
    let (clean_fps, clean_quality) = clamp_stream_params(fps, quality);
    let mut cmd = format!(
        "python3 -u -c {} --fps {} --quality {}",
        shell_quote(script),
        clean_fps,
        clean_quality
    );
    if one_shot {
        cmd.push_str(" --once");
    }
    Ok(cmd)
}

/// 构造无活跃投屏流时的单次按键/触控注入命令（纯标准库，零 `import maix`）。
pub fn build_oneshot_input_command() -> String {
    let inline = concat!(
        "import os, struct, sys, time\n",
        "EV_SYN, EV_KEY, EV_ABS = 0, 1, 3\n",
        "BTN_TOOL_FINGER, BTN_TOUCH, FUNC_KEY = 325, 330, 431\n",
        "ABS_SLOT, ABS_X, ABS_Y, ABS_TID = 47, 53, 54, 57\n",
        "def pev(t, c, v):\n",
        "  n = time.time(); s = int(n); u = int((n - s) * 1000000)\n",
        "  return struct.pack('llHHi', s, u, t, c, int(v))\n",
        "def l2r(x, y):\n",
        "  xi = max(0, min(639, int(x))); yi = max(0, min(479, int(y)))\n",
        "  return max(0, min(479, 479 - yi)), max(0, min(639, xi))\n",
        "tfd = kfd = -1; tdown = False\n",
        "try:\n",
        "  for line in sys.stdin:\n",
        "    p = line.strip().split()\n",
        "    if not p: continue\n",
        "    op = p[0].upper()\n",
        "    if op == 'D' and len(p) >= 3:\n",
        "      if tfd < 0: tfd = os.open('/dev/input/event1', os.O_WRONLY)\n",
        "      rx, ry = l2r(p[1], p[2])\n",
        "      os.write(tfd, b''.join([\n",
        "        pev(EV_ABS, ABS_SLOT, 0), pev(EV_ABS, ABS_TID, 0),\n",
        "        pev(EV_ABS, ABS_X, rx ^ 1), pev(EV_ABS, ABS_Y, ry ^ 1),\n",
        "        pev(EV_ABS, ABS_X, rx), pev(EV_ABS, ABS_Y, ry),\n",
        "        pev(EV_KEY, BTN_TOUCH, 1), pev(EV_KEY, BTN_TOOL_FINGER, 1),\n",
        "        pev(EV_SYN, 0, 0),\n",
        "      ]))\n",
        "      tdown = True\n",
        "    elif op == 'M' and len(p) >= 3 and tdown:\n",
        "      rx, ry = l2r(p[1], p[2])\n",
        "      os.write(tfd, b''.join([pev(EV_ABS, ABS_SLOT, 0), pev(EV_ABS, ABS_X, rx), pev(EV_ABS, ABS_Y, ry), pev(EV_SYN, 0, 0)]))\n",
        "    elif op == 'W' and len(p) >= 2:\n",
        "      time.sleep(max(0.0, min(3.0, int(p[1]) / 1000.0)))\n",
        "    elif op == 'U':\n",
        "      if tfd >= 0 and tdown:\n",
        "        os.write(tfd, b''.join([pev(EV_ABS, ABS_SLOT, 0), pev(EV_ABS, ABS_TID, -1), pev(EV_KEY, BTN_TOUCH, 0), pev(EV_KEY, BTN_TOOL_FINGER, 0), pev(EV_SYN, 0, 0)]))\n",
        "        tdown = False\n",
        "    elif op == 'K':\n",
        "      ms = max(50, min(3000, int(p[1]) if len(p) >= 2 else 80))\n",
        "      if kfd < 0: kfd = os.open('/dev/input/event0', os.O_WRONLY)\n",
        "      os.write(kfd, pev(EV_KEY, FUNC_KEY, 1) + pev(EV_SYN, 0, 0))\n",
        "      time.sleep(ms / 1000.0)\n",
        "      os.write(kfd, pev(EV_KEY, FUNC_KEY, 0) + pev(EV_SYN, 0, 0))\n",
        "finally:\n",
        "  if tdown and tfd >= 0:\n",
        "    try: os.write(tfd, b''.join([pev(EV_ABS, ABS_SLOT, 0), pev(EV_ABS, ABS_TID, -1), pev(EV_KEY, BTN_TOUCH, 0), pev(EV_KEY, BTN_TOOL_FINGER, 0), pev(EV_SYN, 0, 0)]))\n",
        "    except OSError: pass\n",
        "  for fd in (tfd, kfd):\n",
        "    if fd >= 0:\n",
        "      try: os.close(fd)\n",
        "      except OSError: pass\n",
    );
    format!("python3 -u -c {}", shell_quote(inline))
}

/// 流式 `PDFR` 二进制帧解码器（安全处理 SSH 粘包与任意分片拆包）。
#[derive(Debug, Default)]
pub struct FrameStreamDecoder {
    buf: BytesMut,
    pending_header: Option<MirrorFrameHeader>,
}

impl FrameStreamDecoder {
    /// 创建空解码器。
    pub fn new() -> Self {
        Self::default()
    }

    /// 推入一段原始字节并解析出所有完整的 `(MirrorFrameHeader, Bytes)` 帧。
    pub fn push(&mut self, chunk: &[u8]) -> DeviceResult<Vec<(MirrorFrameHeader, Bytes)>> {
        self.buf.extend_from_slice(chunk);
        let mut packets = Vec::new();

        loop {
            if self.pending_header.is_none() {
                if self.buf.len() < FRAME_HEADER_SIZE {
                    break;
                }
                let header = unpack_frame_header(&self.buf[..FRAME_HEADER_SIZE])?;
                self.buf.advance(FRAME_HEADER_SIZE);
                self.pending_header = Some(header);
            }

            if let Some(header) = self.pending_header {
                let needed = header.payload_len as usize;
                if self.buf.len() < needed {
                    break;
                }
                let payload = if needed > 0 {
                    self.buf.split_to(needed).freeze()
                } else {
                    Bytes::new()
                };
                self.pending_header = None;
                packets.push((header, payload));
            }
        }

        Ok(packets)
    }
}

struct ActiveStreamControl {
    stdin_tx: mpsc::Sender<Vec<u8>>,
    stream_cancel: CancellationToken,
}

struct TouchOwnerState {
    owner_id: Option<String>,
    down_at: Option<Instant>,
    watchdog_task: Option<JoinHandle<()>>,
}

struct MirrorInnerState {
    viewers: usize,
    fps: u8,
    quality: u8,
    latest_frame: Option<(Arc<MirrorFrame>, Instant)>,
    active_control: Option<ActiveStreamControl>,
    supervisor_task: Option<JoinHandle<()>>,
    idle_stop_task: Option<JoinHandle<()>>,
    session_cancel: Option<CancellationToken>,
}

/// 实时投屏订阅者句柄（Drop 时自动归还订阅计数，归零后触发空闲自动停机）。
pub struct MirrorSubscription {
    viewer_id: String,
    frame_rx: broadcast::Receiver<Arc<MirrorFrame>>,
    status_rx: watch::Receiver<MirrorStatus>,
    manager: Arc<MirrorSessionManager>,
    unsubscribed: bool,
}

impl MirrorSubscription {
    /// 返回订阅者唯一标识。
    pub fn viewer_id(&self) -> &str {
        &self.viewer_id
    }

    /// 异步接收下一帧广播画面。
    pub async fn recv_frame(&mut self) -> Result<Arc<MirrorFrame>, broadcast::error::RecvError> {
        self.frame_rx.recv().await
    }

    /// 非阻塞尝试取出队列中的下一帧（用于排空积压旧帧，始终呈现最新实时画面）。
    pub fn try_recv_frame(&mut self) -> Result<Arc<MirrorFrame>, broadcast::error::TryRecvError> {
        self.frame_rx.try_recv()
    }

    /// 返回状态监听接收端克隆。
    pub fn status_receiver(&self) -> watch::Receiver<MirrorStatus> {
        self.status_rx.clone()
    }

    /// 读取当前最新投屏状态快照。
    pub fn current_status(&self) -> MirrorStatus {
        self.status_rx.borrow().clone()
    }

    /// 显式异步退订（若持有触摸会自动补发抬起）。
    pub async fn unsubscribe(mut self) {
        self.unsubscribed = true;
        self.manager.on_viewer_removed(&self.viewer_id).await;
    }
}

impl Drop for MirrorSubscription {
    fn drop(&mut self) {
        if self.unsubscribed {
            return;
        }
        self.unsubscribed = true;
        let manager = Arc::clone(&self.manager);
        let viewer_id = self.viewer_id.clone();
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                manager.on_viewer_removed(&viewer_id).await;
            });
        }
    }
}

/// 松果 CAM 实时投屏会话管理器。
///
/// 核心职责：
/// - 首位订阅者加入时按需通过 SSH 拉起板端纯内存代理；
/// - 将接收到的 JPEG 帧经 `tokio::sync::broadcast` 扇出给多订阅者；
/// - 串行调度远程触控与 Func 键注入，附带防粘连看门狗；
/// - 全部订阅者离开超过 `idle_stop_delay_s` 后自动停止板端代理释放资源；
/// - 外部 `CancellationToken` 取消时强制关闭远端流并清理后台任务。
pub struct MirrorSessionManager {
    ssh: SshClient,
    max_viewers: usize,
    idle_stop_delay: Duration,
    touch_watchdog_timeout: Duration,
    min_tap_duration: Duration,
    root_cancel: CancellationToken,
    frame_tx: broadcast::Sender<Arc<MirrorFrame>>,
    status_tx: watch::Sender<MirrorStatus>,
    state: Mutex<MirrorInnerState>,
    input_lock: Mutex<TouchOwnerState>,
    viewer_seq: std::sync::atomic::AtomicU64,
}

impl MirrorSessionManager {
    /// 创建实时投屏会话管理器并启动根取消令牌监听器。
    pub fn new(
        ssh: SshClient,
        config: &MirrorConfig,
        root_cancel: CancellationToken,
    ) -> Arc<Self> {
        let (fps, quality) = clamp_stream_params(config.default_fps, config.default_quality);
        let (frame_tx, _) = broadcast::channel(FRAME_BROADCAST_CAPACITY);
        let initial_status = MirrorStatus {
            state: MirrorState::Idle,
            host: None,
            fps: 0.0,
            target_fps: fps,
            quality,
            viewers: 0,
            osd_active: false,
            kbps: 0.0,
            last_error: None,
        };
        let (status_tx, _) = watch::channel(initial_status);

        let manager = Arc::new(Self {
            ssh,
            max_viewers: config.max_viewers.max(1),
            idle_stop_delay: Duration::from_secs_f64(config.idle_stop_delay_s.max(0.01)),
            touch_watchdog_timeout: Duration::from_secs_f64(config.touch_watchdog_s.max(0.2)),
            min_tap_duration: Duration::from_millis(u64::from(config.min_tap_ms.max(10))),
            root_cancel: root_cancel.clone(),
            frame_tx,
            status_tx,
            state: Mutex::new(MirrorInnerState {
                viewers: 0,
                fps,
                quality,
                latest_frame: None,
                active_control: None,
                supervisor_task: None,
                idle_stop_task: None,
                session_cancel: None,
            }),
            input_lock: Mutex::new(TouchOwnerState {
                owner_id: None,
                down_at: None,
                watchdog_task: None,
            }),
            viewer_seq: std::sync::atomic::AtomicU64::new(0),
        });

        // 当全局 CancellationToken 触发时，强制关闭活跃的板端代理流释放硬件句柄。
        let shutdown_mgr = Arc::clone(&manager);
        tokio::spawn(async move {
            root_cancel.cancelled().await;
            shutdown_mgr.shutdown().await;
        });

        manager
    }

    /// 获取当前投屏运行态快照。
    pub fn status(&self) -> MirrorStatus {
        self.status_tx.borrow().clone()
    }

    /// 返回当前活跃会话缓存的最新一帧画面（供新接入订阅者立即首帧渲染，零白屏等待）。
    pub async fn latest_frame(&self) -> Option<Arc<MirrorFrame>> {
        let guard = self.state.lock().await;
        guard.active_control.as_ref()?;
        guard
            .latest_frame
            .as_ref()
            .filter(|(frame, _)| !frame.jpeg.is_empty())
            .map(|(frame, _)| Arc::clone(frame))
    }

    /// 主动向板端代理请求立即推送一帧最新关键帧（确保静止画面新接入或恢复时完全同步）。
    pub async fn request_keyframe(&self) {
        let _ = self.try_write_active_line(format_force_keyframe_cmd()).await;
    }

    /// 获取投屏状态实时订阅端。
    pub fn subscribe_status(&self) -> watch::Receiver<MirrorStatus> {
        self.status_tx.subscribe()
    }

    /// 订阅实时画面帧流；若当前未启动代理则自动拉起。
    pub async fn subscribe(self: &Arc<Self>) -> DeviceResult<MirrorSubscription> {
        if self.root_cancel.is_cancelled() {
            return Err(DeviceError::Mirror("投屏会话管理器已关闭".to_string()));
        }

        let viewer_num = self
            .viewer_seq
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
            + 1;
        let viewer_id = format!("viewer-{viewer_num}");

        let mut guard = self.state.lock().await;
        if guard.viewers >= self.max_viewers {
            return Err(DeviceError::Mirror(format!(
                "远程屏幕并发观看数已达上限（{}）",
                self.max_viewers
            )));
        }

        guard.viewers += 1;
        if let Some(idle_task) = guard.idle_stop_task.take() {
            idle_task.abort();
        }

        let need_start = guard
            .supervisor_task
            .as_ref()
            .is_none_or(JoinHandle::is_finished);
        if need_start {
            let session_cancel = self.root_cancel.child_token();
            guard.session_cancel = Some(session_cancel.clone());
            let mgr = Arc::clone(self);
            let task = tokio::spawn(async move {
                mgr.run_stream_supervisor(session_cancel).await;
            });
            guard.supervisor_task = Some(task);
        }

        let viewers = guard.viewers;
        let fps = guard.fps;
        let quality = guard.quality;
        drop(guard);

        self.update_status(|st| {
            st.viewers = viewers;
            st.target_fps = fps;
            st.quality = quality;
        });

        Ok(MirrorSubscription {
            viewer_id,
            frame_rx: self.frame_tx.subscribe(),
            status_rx: self.status_tx.subscribe(),
            manager: Arc::clone(self),
            unsubscribed: false,
        })
    }

    /// 热更新投屏帧率与 JPEG 压缩质量（不断流）。
    pub async fn set_stream_params(&self, fps: u8, quality: u8) -> DeviceResult<(u8, u8)> {
        let (clean_fps, clean_quality) = clamp_stream_params(fps, quality);
        let stdin_tx = {
            let mut guard = self.state.lock().await;
            guard.fps = clean_fps;
            guard.quality = clean_quality;
            guard
                .active_control
                .as_ref()
                .map(|ctrl| ctrl.stdin_tx.clone())
        };
        self.update_status(|st| {
            st.target_fps = clean_fps;
            st.quality = clean_quality;
        });
        if let Some(tx) = stdin_tx {
            let _ = tx.send(format_config_cmd(clean_fps, clean_quality).into_bytes()).await;
        }
        Ok((clean_fps, clean_quality))
    }

    /// 串行注入远程触控事件（`Down` / `Move` / `Up` / `Tap`）。
    pub async fn send_touch(
        self: &Arc<Self>,
        event: MirrorTouchEvent,
        owner_id: &str,
    ) -> DeviceResult<()> {
        let mut touch_guard = self.input_lock.lock().await;

        match event.action {
            MirrorTouchAction::Down => {
                if touch_guard
                    .owner_id
                    .as_deref()
                    .is_some_and(|existing| existing != owner_id)
                {
                    let _ = self.try_write_active_line(format_touch_up_cmd()).await;
                }
                let cmd = format_touch_down_cmd(event.x, event.y);
                if !self.try_write_active_line(&cmd).await {
                    return Err(DeviceError::Connection(
                        "远程投屏未连接，无法下发按下事件".to_string(),
                    ));
                }
                touch_guard.owner_id = Some(owner_id.to_string());
                touch_guard.down_at = Some(Instant::now());
                self.reset_touch_watchdog(&mut touch_guard, Some(owner_id.to_string()));
                Ok(())
            }
            MirrorTouchAction::Move => {
                if touch_guard.owner_id.as_deref() != Some(owner_id) {
                    return Ok(());
                }
                let cmd = format_touch_move_cmd(event.x, event.y);
                let _ = self.try_write_active_line(&cmd).await;
                self.reset_touch_watchdog(&mut touch_guard, Some(owner_id.to_string()));
                Ok(())
            }
            MirrorTouchAction::Up => {
                if touch_guard
                    .owner_id
                    .as_deref()
                    .is_some_and(|existing| existing != owner_id)
                {
                    return Ok(());
                }
                if let Some(down_at) = touch_guard.down_at {
                    let elapsed = down_at.elapsed();
                    if elapsed < self.min_tap_duration {
                        sleep(self.min_tap_duration - elapsed).await;
                    }
                }
                let _ = self.try_write_active_line(format_touch_up_cmd()).await;
                touch_guard.owner_id = None;
                touch_guard.down_at = None;
                self.reset_touch_watchdog(&mut touch_guard, None);
                Ok(())
            }
            MirrorTouchAction::Tap => {
                let (xi, yi) = clamp_logical_coords(event.x, event.y);
                let hold_ms = event.duration_ms.unwrap_or(80).clamp(50, 2000);
                let down_cmd = format_touch_down_cmd(xi, yi);
                if self.try_write_active_line(&down_cmd).await {
                    touch_guard.owner_id = Some(owner_id.to_string());
                    sleep(Duration::from_millis(u64::from(hold_ms))).await;
                    let _ = self.try_write_active_line(format_touch_up_cmd()).await;
                    touch_guard.owner_id = None;
                    touch_guard.down_at = None;
                    self.reset_touch_watchdog(&mut touch_guard, None);
                    return Ok(());
                }
                drop(touch_guard);
                let oneshot_stdin = format!("D {xi} {yi}\nW {hold_ms}\nU\n");
                self.run_oneshot_input(&oneshot_stdin).await
            }
        }
    }

    /// 注入松果 CAM 物理 Func 键（短按 80ms / 长按 2100ms / 自定义按住时长）。
    pub async fn send_key(&self, event: MirrorKeyEvent) -> DeviceResult<()> {
        if !event.key.trim().is_empty() && !event.key.trim().eq_ignore_ascii_case("func") {
            return Err(DeviceError::InvalidArgument(format!(
                "不支持的物理按键: {}",
                event.key
            )));
        }

        let hold_ms = match event.action {
            MirrorKeyAction::ShortPress => event
                .hold_ms
                .map(clamp_key_hold_ms)
                .unwrap_or(FUNC_SHORT_PRESS_MS),
            MirrorKeyAction::LongPress => event
                .hold_ms
                .map(clamp_key_hold_ms)
                .unwrap_or(FUNC_LONG_PRESS_MS),
            MirrorKeyAction::Hold => clamp_key_hold_ms(event.hold_ms.unwrap_or(FUNC_SHORT_PRESS_MS)),
        };

        let cmd = format_func_key_cmd(hold_ms);
        let _touch_guard = self.input_lock.lock().await;
        if self.try_write_active_line(&cmd).await {
            return Ok(());
        }
        drop(_touch_guard);
        self.run_oneshot_input(&cmd).await
    }

    /// 获取单张 JPEG 截屏：活跃推流中返回缓存最新帧，空闲时按需单帧抓取。
    pub async fn capture_snapshot(&self, quality: u8) -> DeviceResult<Bytes> {
        {
            let guard = self.state.lock().await;
            if guard.active_control.is_some() {
                if let Some((frame, received_at)) = &guard.latest_frame {
                    if received_at.elapsed() <= Duration::from_secs(5) {
                        return Ok(frame.jpeg.clone());
                    }
                }
            }
        }

        let (_, clean_quality) = clamp_stream_params(5, quality);
        let remote_cmd = build_mirror_agent_command(5, clean_quality, true)?;
        let out = self
            .ssh
            .exec(
                &remote_cmd,
                ExecOptions {
                    stdin: None,
                    timeout: Duration::from_secs(8),
                },
                None,
            )
            .await?;

        let mut decoder = FrameStreamDecoder::new();
        let packets = decoder.push(&out.stdout)?;
        for (header, payload) in packets {
            if header.status_code == STATUS_OK && !payload.is_empty() {
                return Ok(payload);
            }
        }
        Err(DeviceError::Mirror("板端单帧截屏未返回有效 JPEG 数据".to_string()))
    }

    /// 强制停止投屏会话并释放板端代理进程资源。
    pub async fn shutdown(&self) {
        let (active_control, session_cancel, supervisor_task, idle_task) = {
            let mut guard = self.state.lock().await;
            guard.viewers = 0;
            guard.latest_frame = None;
            (
                guard.active_control.take(),
                guard.session_cancel.take(),
                guard.supervisor_task.take(),
                guard.idle_stop_task.take(),
            )
        };

        if let Some(task) = idle_task {
            task.abort();
        }
        {
            let mut touch_guard = self.input_lock.lock().await;
            if let Some(watchdog) = touch_guard.watchdog_task.take() {
                watchdog.abort();
            }
            touch_guard.owner_id = None;
            touch_guard.down_at = None;
        }

        if let Some(ctrl) = active_control {
            let _ = timeout(
                Duration::from_millis(300),
                ctrl.stdin_tx.send(format_quit_cmd().as_bytes().to_vec()),
            )
            .await;
            ctrl.stream_cancel.cancel();
        }
        if let Some(cancel) = session_cancel {
            cancel.cancel();
        }
        if let Some(task) = supervisor_task {
            let _ = timeout(Duration::from_secs(1), task).await;
        }

        self.update_status(|st| {
            st.state = MirrorState::Idle;
            st.viewers = 0;
            st.fps = 0.0;
            st.kbps = 0.0;
            st.osd_active = false;
        });
    }

    async fn on_viewer_removed(self: &Arc<Self>, viewer_id: &str) {
        let should_release_touch = {
            let touch_guard = self.input_lock.lock().await;
            touch_guard.owner_id.as_deref() == Some(viewer_id)
        };
        if should_release_touch {
            let _ = self
                .send_touch(
                    MirrorTouchEvent {
                        action: MirrorTouchAction::Up,
                        x: 0,
                        y: 0,
                        duration_ms: None,
                    },
                    viewer_id,
                )
                .await;
        }

        let mut guard = self.state.lock().await;
        guard.viewers = guard.viewers.saturating_sub(1);
        let viewers = guard.viewers;

        if viewers == 0
            && !self.root_cancel.is_cancelled()
            && guard
                .idle_stop_task
                .as_ref()
                .is_none_or(JoinHandle::is_finished)
        {
            let mgr = Arc::clone(self);
            let delay = self.idle_stop_delay;
            guard.idle_stop_task = Some(tokio::spawn(async move {
                sleep(delay).await;
                mgr.stop_if_still_idle().await;
            }));
        }
        drop(guard);

        self.update_status(|st| {
            st.viewers = viewers;
        });
    }

    async fn stop_if_still_idle(&self) {
        let (active_control, session_cancel, supervisor_task) = {
            let mut guard = self.state.lock().await;
            if guard.viewers > 0 {
                return;
            }
            guard.idle_stop_task = None;
            guard.latest_frame = None;
            (
                guard.active_control.take(),
                guard.session_cancel.take(),
                guard.supervisor_task.take(),
            )
        };

        if let Some(ctrl) = active_control {
            let _ = timeout(
                Duration::from_millis(300),
                ctrl.stdin_tx.send(format_quit_cmd().as_bytes().to_vec()),
            )
            .await;
            ctrl.stream_cancel.cancel();
        }
        if let Some(cancel) = session_cancel {
            cancel.cancel();
        }
        if let Some(task) = supervisor_task {
            let _ = timeout(Duration::from_secs(1), task).await;
        }

        self.update_status(|st| {
            st.state = MirrorState::Idle;
            st.fps = 0.0;
            st.kbps = 0.0;
            st.osd_active = false;
            st.last_error = None;
        });
    }

    async fn run_stream_supervisor(self: Arc<Self>, session_cancel: CancellationToken) {
        let mut backoff = Duration::from_secs(1);

        while !session_cancel.is_cancelled() {
            let (fps, quality, viewers) = {
                let guard = self.state.lock().await;
                (guard.fps, guard.quality, guard.viewers)
            };
            if viewers == 0 {
                break;
            }

            self.update_status(|st| {
                st.state = MirrorState::Starting;
                st.target_fps = fps;
                st.quality = quality;
                st.fps = 0.0;
                st.kbps = 0.0;
                st.last_error = None;
            });

            let cmd = match build_mirror_agent_command(fps, quality, false) {
                Ok(cmd) => cmd,
                Err(err) => {
                    self.update_status(|st| {
                        st.state = MirrorState::Error;
                        st.last_error = Some(err.to_string());
                    });
                    return;
                }
            };

            let stream = match self.ssh.open_stream(&cmd, None).await {
                Ok(stream) => stream,
                Err(err) => {
                    warn!(error = %err, "打开板端实时投屏流失败，准备退避重连");
                    self.update_status(|st| {
                        st.state = MirrorState::Error;
                        st.fps = 0.0;
                        st.kbps = 0.0;
                        st.last_error = Some(err.to_string());
                    });
                    tokio::select! {
                        _ = session_cancel.cancelled() => break,
                        _ = sleep(backoff) => {}
                    }
                    backoff = (backoff * 3 / 2).min(Duration::from_secs(6));
                    continue;
                }
            };

            let host = stream.host.clone();
            {
                let mut guard = self.state.lock().await;
                guard.active_control = Some(ActiveStreamControl {
                    stdin_tx: stream.stdin_tx.clone(),
                    stream_cancel: stream.cancel.clone(),
                });
            }

            let received_any = self.consume_stream(stream, &session_cancel).await;

            {
                let mut guard = self.state.lock().await;
                if let Some(ctrl) = guard.active_control.take() {
                    let _ = timeout(
                        Duration::from_millis(200),
                        ctrl.stdin_tx.send(format_quit_cmd().as_bytes().to_vec()),
                    )
                    .await;
                    ctrl.stream_cancel.cancel();
                }
            }

            if session_cancel.is_cancelled() {
                break;
            }

            if received_any {
                backoff = Duration::from_secs(1);
            } else {
                backoff = (backoff * 3 / 2).min(Duration::from_secs(6));
            }

            debug!(host = %host, "板端投屏流结束，等待退避后重连");
            self.update_status(|st| {
                st.state = MirrorState::Starting;
                st.fps = 0.0;
                st.kbps = 0.0;
            });

            tokio::select! {
                _ = session_cancel.cancelled() => break,
                _ = sleep(backoff) => {}
            }
        }
    }

    async fn consume_stream(
        &self,
        mut stream: SshStream,
        session_cancel: &CancellationToken,
    ) -> bool {
        let host = stream.host.clone();
        let mut decoder = FrameStreamDecoder::new();
        let mut bytes_window: VecDeque<(Instant, usize)> = VecDeque::new();
        let mut got_packet = false;

        loop {
            let chunk = tokio::select! {
                _ = session_cancel.cancelled() => {
                    let _ = timeout(
                        Duration::from_millis(200),
                        stream.stdin_tx.send(format_quit_cmd().as_bytes().to_vec()),
                    ).await;
                    stream.close();
                    break;
                }
                maybe_chunk = stream.stdout_rx.recv() => {
                    match maybe_chunk {
                        Some(bytes) => bytes,
                        None => break,
                    }
                }
            };

            let packets = match decoder.push(&chunk) {
                Ok(packets) => packets,
                Err(err) => {
                    warn!(host = %host, error = %err, "投屏流帧解码失败，断开当前会话");
                    self.update_status(|st| {
                        st.state = MirrorState::Error;
                        st.last_error = Some(err.to_string());
                    });
                    stream.close();
                    break;
                }
            };

            for (header, payload) in packets {
                got_packet = true;
                let now = Instant::now();

                if header.status_code == STATUS_SWITCHING {
                    self.update_status(|st| {
                        st.state = MirrorState::Switching;
                        st.host = Some(host.clone());
                        st.fps = 0.0;
                        st.last_error = None;
                    });
                    continue;
                }

                if header.status_code != STATUS_OK {
                    self.update_status(|st| {
                        st.state = MirrorState::Error;
                        st.host = Some(host.clone());
                        st.fps = 0.0;
                        st.last_error = Some(format!("板端抓帧状态异常: code={}", header.status_code));
                    });
                    continue;
                }

                if !payload.is_empty() {
                    bytes_window.push_back((now, payload.len()));
                    while let Some((ts, _)) = bytes_window.front() {
                        if now.duration_since(*ts) > Duration::from_secs(2) {
                            bytes_window.pop_front();
                        } else {
                            break;
                        }
                    }
                    let span_s = bytes_window
                        .front()
                        .map(|(ts, _)| now.duration_since(*ts).as_secs_f32().max(0.5))
                        .unwrap_or(1.0);
                    let total_bytes: usize = bytes_window.iter().map(|(_, size)| *size).sum();
                    let kbps = ((total_bytes as f32 / 1024.0) / span_s * 10.0).round() / 10.0;

                    let frame = Arc::new(MirrorFrame {
                        jpeg: payload,
                        seq: header.seq,
                        osd_active: header.osd_active(),
                        fps: header.fps(),
                        status_code: header.status_code,
                        kbps,
                        received_at_ms: unix_timestamp_ms(),
                    });

                    {
                        let mut guard = self.state.lock().await;
                        guard.latest_frame = Some((Arc::clone(&frame), now));
                    }

                    let _ = self.frame_tx.send(Arc::clone(&frame));
                    self.update_status(|st| {
                        st.state = MirrorState::Streaming;
                        st.host = Some(host.clone());
                        st.fps = frame.fps;
                        st.kbps = frame.kbps;
                        st.osd_active = frame.osd_active;
                        st.last_error = None;
                    });
                } else if header.is_heartbeat() {
                    self.update_status(|st| {
                        st.state = MirrorState::Streaming;
                        st.host = Some(host.clone());
                        st.fps = 0.0;
                        st.kbps = 0.0;
                        st.osd_active = header.osd_active();
                        st.last_error = None;
                    });
                }
            }
        }

        got_packet
    }

    async fn try_write_active_line(&self, line: &str) -> bool {
        let stdin_tx = {
            let guard = self.state.lock().await;
            guard
                .active_control
                .as_ref()
                .map(|ctrl| ctrl.stdin_tx.clone())
        };
        let Some(tx) = stdin_tx else {
            return false;
        };
        matches!(
            timeout(Duration::from_secs(1), tx.send(line.as_bytes().to_vec())).await,
            Ok(Ok(()))
        )
    }

    async fn run_oneshot_input(&self, stdin_lines: &str) -> DeviceResult<()> {
        let cmd = build_oneshot_input_command();
        self.ssh
            .exec(
                &cmd,
                ExecOptions {
                    stdin: Some(stdin_lines.as_bytes().to_vec()),
                    timeout: Duration::from_secs(10),
                },
                None,
            )
            .await?;
        Ok(())
    }

    fn reset_touch_watchdog(
        self: &Arc<Self>,
        touch_guard: &mut TouchOwnerState,
        owner_id: Option<String>,
    ) {
        if let Some(prev) = touch_guard.watchdog_task.take() {
            prev.abort();
        }
        if let Some(expected_owner) = owner_id {
            let mgr = Arc::clone(self);
            let wait_dur = self.touch_watchdog_timeout;
            touch_guard.watchdog_task = Some(tokio::spawn(async move {
                sleep(wait_dur).await;
                let mut guard = mgr.input_lock.lock().await;
                if guard.owner_id.as_deref() == Some(expected_owner.as_str()) {
                    let _ = mgr.try_write_active_line(format_touch_up_cmd()).await;
                    guard.owner_id = None;
                    guard.down_at = None;
                }
            }));
        }
    }

    fn update_status<F>(&self, updater: F)
    where
        F: FnOnce(&mut MirrorStatus),
    {
        self.status_tx.send_modify(updater);
    }
}

fn unix_timestamp_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}
