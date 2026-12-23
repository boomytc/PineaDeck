use std::fmt;

use serde::{Deserialize, Serialize};

use crate::config::{DEFAULT_PREINSTALLED_AUTHORS, DEFAULT_PROTECTED_APP_IDS};
use crate::error::ProtocolError;

/// 默认 USB 直连板端地址（CDC-NCM，macOS/Linux 常用）。
pub const DEFAULT_USB_BOARD_HOST: &str = "10.79.64.1";

/// 备用 USB 直连板端地址（RNDIS，Windows 常用）。
pub const DEFAULT_USB_BOARD_FALLBACK_HOST: &str = "10.79.63.1";

/// 默认 SSH 端口。
pub const DEFAULT_SSH_PORT: u16 = 22;

/// 默认 SSH 用户名。
pub const DEFAULT_SSH_USER: &str = "root";

/// 默认 SSH 连接超时秒数。
pub const DEFAULT_CONNECT_TIMEOUT_S: u64 = 4;

/// 默认板端 MaixApp 安装目录。
pub const DEFAULT_BOARD_APPS_DIR: &str = "/maixapp/apps";

/// SSH 认证方式（严禁在任何持久化或序列化结构中包含明文密码）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SshAuthMode {
    /// SSH 密钥认证（适合已下发免密公钥的场景）。
    Key,
    /// 仅驻留进程内存的密码认证（默认，开箱零门槛且绝不落盘；兼容旧版 `"password"` 配置值）。
    #[default]
    #[serde(alias = "password")]
    PasswordMemory,
    /// 通过操作系统原生钥匙串托管的密码认证。
    PasswordKeychain,
}

/// 仅限进程内存使用的临时 SSH 凭据（严禁实现 `Serialize` / `Deserialize`）。
#[derive(Clone, PartialEq, Eq)]
pub struct SshRuntimeCredential {
    password: String,
}

impl SshRuntimeCredential {
    /// 构造仅驻留内存的密码凭据。
    pub fn new(password: impl Into<String>) -> Self {
        Self {
            password: password.into(),
        }
    }

    /// 供底层 SSH 传输层读取明文密码。
    pub fn expose_secret(&self) -> &str {
        &self.password
    }

    /// 是否为空密码。
    pub fn is_empty(&self) -> bool {
        self.password.is_empty()
    }
}

impl fmt::Debug for SshRuntimeCredential {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SshRuntimeCredential")
            .field("password", &"<redacted>")
            .finish()
    }
}

/// 设备非密连接配置（严格禁止任何明文密码字段落盘或序列化输出）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct DeviceConfig {
    /// 候选板端地址列表（优先 USB 直连，其次 Wi-Fi/LAN 地址）。
    pub hosts: Vec<String>,
    /// SSH 端口号。
    pub port: u16,
    /// SSH 登录账号名。
    pub user: String,
    /// SSH 认证方式。
    pub auth_mode: SshAuthMode,
    /// 自定义私钥路径（留空时自动探测常见密钥）。
    pub ssh_key_path: String,
    /// SSH 连接超时（秒）。
    pub connect_timeout_s: u64,
    /// 板端应用安装根目录。
    pub apps_dir: String,
    /// 预装作者白名单（匹配时视为受保护系统应用）。
    pub preinstalled_authors: Vec<String>,
    /// 受保护应用 ID 列表（禁止卸载）。
    pub protected_app_ids: Vec<String>,
}

impl Default for DeviceConfig {
    fn default() -> Self {
        Self {
            hosts: vec![
                DEFAULT_USB_BOARD_HOST.to_string(),
                DEFAULT_USB_BOARD_FALLBACK_HOST.to_string(),
            ],
            port: DEFAULT_SSH_PORT,
            user: DEFAULT_SSH_USER.to_string(),
            auth_mode: SshAuthMode::PasswordMemory,
            ssh_key_path: String::new(),
            connect_timeout_s: DEFAULT_CONNECT_TIMEOUT_S,
            apps_dir: DEFAULT_BOARD_APPS_DIR.to_string(),
            preinstalled_authors: DEFAULT_PREINSTALLED_AUTHORS
                .iter()
                .map(|author| (*author).to_string())
                .collect(),
            protected_app_ids: DEFAULT_PROTECTED_APP_IDS
                .iter()
                .map(|id| (*id).to_string())
                .collect(),
        }
    }
}

impl DeviceConfig {
    /// 校验设备连接配置合法性。
    pub fn validate(&self) -> Result<(), ProtocolError> {
        if self.port == 0 {
            return Err(ProtocolError::InvalidConfig(
                "SSH 端口号必须位于 1-65535 之间".to_string(),
            ));
        }
        if self.user.trim().is_empty() || self.user.starts_with('-') {
            return Err(ProtocolError::InvalidConfig(format!(
                "非法 SSH 用户名: {:?}",
                self.user
            )));
        }
        if self.connect_timeout_s == 0 {
            return Err(ProtocolError::InvalidConfig(
                "SSH 连接超时秒数必须大于 0".to_string(),
            ));
        }
        if self.apps_dir.trim().is_empty() || !self.apps_dir.starts_with('/') {
            return Err(ProtocolError::InvalidConfig(format!(
                "板端应用目录必须为绝对 POSIX 路径: {:?}",
                self.apps_dir
            )));
        }
        Ok(())
    }
}

/// 板端通信链路类型。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BoardEndpointKind {
    /// USB 虚拟网卡直连。
    Usb,
    /// 局域网 Wi-Fi / 以太网连接。
    Lan,
}

/// 主机与板端互通的端点信息。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BoardEndpoint {
    /// 链路类型（USB 或 LAN）。
    pub kind: BoardEndpointKind,
    /// 板端 IP 或主机名。
    pub board_host: String,
    /// 对应主机的可达 IP 地址。
    pub host_ip: String,
    /// 面向板端下发的主机 HTTP 基础地址（如 `http://10.79.64.2:8895`）。
    pub base_url: String,
    /// 当前探测是否可达。
    pub reachable: bool,
}

/// 板端连接状态枚举。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BoardConnectionState {
    /// 未连接。
    #[default]
    Disconnected,
    /// 正在建立连接或探测。
    Connecting,
    /// 已连接。
    Connected,
    /// 连接异常。
    Error,
}

/// 板端连接态摘要。
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct BoardConnectionSummary {
    /// 当前连接状态。
    pub state: BoardConnectionState,
    /// 当前活跃的板端地址。
    pub active_host: Option<String>,
    /// 当前链路类型。
    pub endpoint_kind: Option<BoardEndpointKind>,
    /// 最近一次连接错误说明。
    pub last_error: Option<String>,
}

/// 板端已安装 MaixApp 元信息。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BoardAppInfo {
    /// 应用唯一 ID。
    pub id: String,
    /// 应用显示名。
    pub name: String,
    /// 版本号。
    pub version: String,
    /// 作者信息。
    pub author: String,
    /// 应用简介。
    #[serde(default)]
    pub description: String,
    /// 板端图标路径或本地缓存引用路径。
    #[serde(default)]
    pub icon_path: Option<String>,
    /// 图标内容摘要（用于增量缓存校验）。
    #[serde(default)]
    pub icon_hash: Option<String>,
    /// 是否正在运行。
    #[serde(default)]
    pub running: bool,
    /// 是否受预装/系统保护（为 true 时严禁卸载）。
    #[serde(default)]
    pub protected: bool,
    /// 桌面排序位置。
    #[serde(default)]
    pub order_index: Option<u32>,
}

/// 实时投屏状态枚举。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MirrorState {
    /// 空闲未推流。
    #[default]
    Idle,
    /// 正在启动板端投屏代理。
    Starting,
    /// 正常推流中。
    Streaming,
    /// 板端应用切换中。
    Switching,
    /// 投屏异常中断。
    Error,
}

/// 实时投屏运行态快照。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MirrorStatus {
    /// 当前投屏状态。
    pub state: MirrorState,
    /// 当前绑定的板端地址。
    pub host: Option<String>,
    /// 实测接收帧率。
    pub fps: f32,
    /// 目标帧率。
    pub target_fps: u8,
    /// JPEG 压缩质量（1-100）。
    pub quality: u8,
    /// 当前订阅观看端数量。
    pub viewers: usize,
    /// 是否检测到板端 OSD 层激活。
    pub osd_active: bool,
    /// 实时吞吐速率（KB/s）。
    pub kbps: f32,
    /// 最近一次投屏错误信息。
    pub last_error: Option<String>,
}

impl Default for MirrorStatus {
    fn default() -> Self {
        Self {
            state: MirrorState::Idle,
            host: None,
            fps: 0.0,
            target_fps: 10,
            quality: 75,
            viewers: 0,
            osd_active: false,
            kbps: 0.0,
            last_error: None,
        }
    }
}

/// 远程触控动作类型。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MirrorTouchAction {
    /// 按下。
    Down,
    /// 滑动。
    Move,
    /// 抬起。
    Up,
    /// 单次点击。
    Tap,
}

/// 远程触控事件契约。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MirrorTouchEvent {
    /// 触控动作。
    pub action: MirrorTouchAction,
    /// 逻辑横坐标。
    pub x: u16,
    /// 逻辑纵坐标。
    pub y: u16,
    /// 可选点击按住时长（毫秒）。
    #[serde(default)]
    pub duration_ms: Option<u32>,
}

/// 远程物理按键动作类型。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MirrorKeyAction {
    /// 短按。
    ShortPress,
    /// 长按。
    LongPress,
    /// 自定义时长按住。
    Hold,
}

/// 远程物理按键事件契约。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MirrorKeyEvent {
    /// 按键名（默认 `"func"`）。
    #[serde(default = "default_func_key")]
    pub key: String,
    /// 按键动作。
    pub action: MirrorKeyAction,
    /// 按住时长（毫秒）。
    #[serde(default)]
    pub hold_ms: Option<u32>,
}

fn default_func_key() -> String {
    "func".to_string()
}
