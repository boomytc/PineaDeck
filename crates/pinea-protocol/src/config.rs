use serde::{Deserialize, Serialize};

use crate::device::DeviceConfig;
use crate::error::ProtocolError;

/// 硬编码不可变核心系统应用 ID（无论用户如何配置均严禁卸载）。
pub const IMMUTABLE_PROTECTED_APP_IDS: &[&str] = &["launcher", "settings", "app_store"];

/// 硬编码不可变预装作者关键词（小写匹配，严禁卸载）。
pub const IMMUTABLE_PROTECTED_AUTHOR_KEYWORDS: &[&str] = &["sipeed", "modelbest", "neucrack"];

/// 默认预装作者列表。
pub const DEFAULT_PREINSTALLED_AUTHORS: &[&str] =
    &["Sipeed", "Sipeed Ltd", "ModelBest", "neucrack"];

/// 默认受保护预装应用 ID 列表（与根目录 `config.yaml` 保持一致）。
pub const DEFAULT_PROTECTED_APP_IDS: &[&str] = &[
    "launcher",
    "settings",
    "app_store",
    "camera",
    "gallery",
    "find_blobs",
    "detector",
    "classifier",
    "face_detector",
    "pose_detector",
    "yolo11",
    "yolov8",
    "yolov5",
    "ocr",
    "qrcode",
    "speech",
    "usb_cam",
    "rtmp",
    "rtsp",
    "terminal",
    "file_manager",
    "wifi",
    "modelbest",
    "minicpm",
    "pc_monitor",
];

/// 判断指定板端应用是否受保护（不可变硬编码规则 + 配置白名单并集）。
pub fn is_protected_app(app_id: &str, author: &str, device_cfg: &DeviceConfig) -> bool {
    let normalized_id = app_id.trim().to_ascii_lowercase();
    if IMMUTABLE_PROTECTED_APP_IDS
        .iter()
        .any(|id| *id == normalized_id)
    {
        return true;
    }

    let normalized_author = author.trim().to_ascii_lowercase();
    if IMMUTABLE_PROTECTED_AUTHOR_KEYWORDS
        .iter()
        .any(|kw| normalized_author.contains(kw))
    {
        return true;
    }

    if device_cfg
        .protected_app_ids
        .iter()
        .any(|id| id.trim().eq_ignore_ascii_case(app_id.trim()))
    {
        return true;
    }

    device_cfg
        .preinstalled_authors
        .iter()
        .any(|pre| {
            let trimmed = pre.trim();
            !trimmed.is_empty() && normalized_author.contains(&trimmed.to_ascii_lowercase())
        })
}

/// 界面主题模式。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ThemeMode {
    /// 跟随系统主题。
    #[default]
    System,
    /// 深色模式。
    Dark,
    /// 浅色模式。
    Light,
}

/// 本地 HTTP 监听服务配置。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct ServerConfig {
    /// 绑定地址（默认 `"0.0.0.0"`，仅向 USB/LAN 暴露插件只读端点，管控路由强制回环校验）。
    pub host: String,
    /// 绑定端口（默认 `8895`）。
    pub port: u16,
}

impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            host: "0.0.0.0".to_string(),
            port: 8895,
        }
    }
}

/// 实时投屏参数配置。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct MirrorConfig {
    /// 默认推流帧率。
    pub default_fps: u8,
    /// 默认 JPEG 质量。
    pub default_quality: u8,
    /// 最大并发观看端数量。
    pub max_viewers: usize,
    /// 无观看端后延迟停止秒数。
    pub idle_stop_delay_s: f64,
    /// 触控防粘连看门狗秒数。
    pub touch_watchdog_s: f64,
    /// 最小点击保底时长（毫秒）。
    pub min_tap_ms: u32,
}

impl Default for MirrorConfig {
    fn default() -> Self {
        Self {
            default_fps: 10,
            default_quality: 75,
            max_viewers: 4,
            idle_stop_delay_s: 3.0,
            touch_watchdog_s: 10.0,
            min_tap_ms: 50,
        }
    }
}

/// 桌面系统托盘行为配置。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct TrayConfig {
    /// 是否启用系统托盘图标。
    pub enabled: bool,
    /// 点击窗口关闭按钮时是否最小化到托盘而非退出进程。
    pub close_to_tray: bool,
    /// 启动时是否静默缩入托盘。
    pub start_minimized: bool,
}

impl Default for TrayConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            close_to_tray: true,
            start_minimized: false,
        }
    }
}

/// 外部插件配置条目（支持含 `plugin.yaml` 的目录路径或独立仓库命令）。
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct ExternalPluginEntry {
    /// 独立命令型插件 ID。
    pub id: String,
    /// 显示名。
    pub name: String,
    /// 描述信息。
    pub description: String,
    /// 指向包含 `plugin.yaml` 的目录路径。
    pub path: String,
    /// 独立命令工作目录。
    pub cwd: String,
    /// 自定义部署或启动命令。
    pub command: Vec<String>,
    /// 命令执行超时（秒）。
    #[serde(default = "default_external_timeout_s")]
    pub timeout_s: u64,
}

/// 跨平台顶层配置文件结构（兼容现有 `config.yaml`）。
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct PineaConfig {
    /// HTTP 服务配置。
    pub server: ServerConfig,
    /// 板端连接与保护配置（严禁包含明文密码）。
    pub board: DeviceConfig,
    /// 投屏参数配置。
    pub mirror: MirrorConfig,
    /// 系统托盘行为配置。
    pub tray: TrayConfig,
    /// 界面主题模式。
    pub theme: ThemeMode,
    /// 外部插件注册列表。
    pub external_plugins: Vec<ExternalPluginEntry>,
}

impl PineaConfig {
    /// 从 YAML 字符串解析顶层配置并校验关键约束。
    pub fn from_yaml_str(content: &str) -> Result<Self, ProtocolError> {
        let cfg: Self = serde_yaml::from_str(content)?;
        cfg.validate()?;
        Ok(cfg)
    }

    /// 校验配置关键不变量。
    pub fn validate(&self) -> Result<(), ProtocolError> {
        if self.server.port == 0 {
            return Err(ProtocolError::InvalidConfig(
                "server.port 必须位于 1-65535 之间".to_string(),
            ));
        }
        self.board.validate()?;
        if self.mirror.default_fps == 0 || self.mirror.max_viewers == 0 {
            return Err(ProtocolError::InvalidConfig(
                "mirror.default_fps 与 mirror.max_viewers 必须大于 0".to_string(),
            ));
        }
        Ok(())
    }
}

fn default_external_timeout_s() -> u64 {
    120
}
