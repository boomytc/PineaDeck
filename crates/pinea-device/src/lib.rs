//! PineaDeck 纯 Rust 设备层（松果 CAM / MaixCAM2 / AX630C）。
//!
//! 职责边界：
//! - `credential`：跨平台 SSH 公私钥发现、仅内存密码、可选系统钥匙串封装与一键免密授权；
//! - `ssh`：纯 Rust `russh` 传输实现、可离线 Mock 的 `SshTransport` 与多主机 USB 优先自动回退；
//! - `endpoints`：跨平台本机网络接口探测与 USB/LAN 主/备双采集端点推算；
//! - `packager`：纯 Rust MaixApp 打包（支持内联 `board_sdk/pinea_board/` 与路径穿越拦截）及原子部署；
//! - `apps`：板端应用列举、图标增量缓存、安全卸载硬保护、优雅返回桌面与桌面图标排序；
//! - `mirror`：编译期嵌入板端投屏代理、多订阅者帧广播、触控/Func 键注入与空闲自动停机。

pub mod apps;
pub mod credential;
pub mod endpoints;
pub mod error;
pub mod mirror;
pub mod packager;
pub mod ssh;

pub use apps::{
    BoardAppsManager, BoardAppsSnapshot, CachedIcon, DesktopOrderSnapshot, IconStatEntry,
    PowerAction, ReorderOutcome,
};
pub use credential::{
    authorize_local_public_key, authorize_public_key, build_authorize_key_command,
    discover_local_public_keys, discover_local_public_keys_in, AuthorizeKeyOutcome,
    CredentialProvider, CredentialStatusSummary, LocalPublicKeyInfo, MemorySecretStore,
    OsKeyringStore, SecretStore, KEYRING_SERVICE_NAME,
};
pub use endpoints::{
    build_board_endpoints, build_endpoint_urls_from_ips, detect_host_ips, detect_host_ips_from,
    endpoint_kind_for_host, is_usb_host, resolve_endpoint_pair, resolve_endpoint_pair_from_ips,
    EndpointDetectOptions, EndpointPair, HostIps, NetworkInterfaceAddr,
};
pub use error::{DeviceError, DeviceResult};
pub use mirror::{
    build_mirror_agent_command, build_oneshot_input_command, clamp_key_hold_ms,
    clamp_logical_coords, clamp_stream_params, extract_board_mirror_agent_script,
    format_config_cmd, format_force_keyframe_cmd, format_func_key_cmd, format_quit_cmd,
    format_touch_down_cmd, format_touch_move_cmd, format_touch_up_cmd, logical_to_evdev, pack_frame_header,
    unpack_frame_header, FrameStreamDecoder, MirrorFrame, MirrorFrameHeader, MirrorSessionManager,
    MirrorSubscription, BOARD_MIRROR_AGENT_ASSET, FLAG_OSD_ACTIVE, FLAG_STATIC_HEARTBEAT,
    FRAME_HEADER_SIZE, FRAME_MAGIC, STATUS_ERROR, STATUS_OK, STATUS_SWITCHING,
};
pub use packager::{
    build_deploy_remote_script, build_sync_endpoints_script, deploy_board_archive,
    package_and_deploy_plugin, package_board_app, sync_app_endpoints, DeployOptions, DeployOutcome,
    PackageRequest,
};
pub use ssh::{
    prioritize_hosts, shell_quote, validate_app_id, validate_board_host, ExecOptions, ExecOutput,
    RusshTransport, SshAuth, SshClient, SshStream, SshTarget, SshTransport,
};
