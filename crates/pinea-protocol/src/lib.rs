//! PineaDeck 核心协议契约与序列化类型库（零 GUI / 网络实现依赖）。

pub mod config;
pub mod daemon;
pub mod device;
pub mod error;
pub mod event;
pub mod paths;
pub mod plugin;

pub use config::{
    is_protected_app, ExternalPluginEntry, MirrorConfig, PineaConfig, ServerConfig, ThemeMode,
    TrayConfig, DEFAULT_PREINSTALLED_AUTHORS, DEFAULT_PROTECTED_APP_IDS,
    IMMUTABLE_PROTECTED_APP_IDS, IMMUTABLE_PROTECTED_AUTHOR_KEYWORDS,
};
pub use daemon::{DaemonState, DaemonStatusSnapshot, PluginSummary};
pub use device::{
    BoardAppInfo, BoardConnectionState, BoardConnectionSummary, BoardEndpoint, BoardEndpointKind,
    DeviceConfig, MirrorKeyAction, MirrorKeyEvent, MirrorState, MirrorStatus, MirrorTouchAction,
    MirrorTouchEvent, SshAuthMode, SshRuntimeCredential, DEFAULT_BOARD_APPS_DIR,
    DEFAULT_CONNECT_TIMEOUT_S, DEFAULT_SSH_PORT, DEFAULT_SSH_USER,
    DEFAULT_USB_BOARD_FALLBACK_HOST, DEFAULT_USB_BOARD_HOST,
};
pub use error::ProtocolError;
pub use event::{DaemonEvent, LogEntry, LogLevel};
pub use paths::AppPaths;
pub use plugin::{
    validate_identifier, BoardAspectManifest, PluginHealth, PluginLifecycleState, PluginManifest,
    PluginPageDeclaration, PluginRuntimeInfo, PluginSource, ServiceAspectManifest,
    SettingFieldSchema, SettingFieldType, SettingSelectOption, UiAspectManifest,
};
