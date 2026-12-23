//! PineaDeck 统一后台守护进程核心库：
//! - `log_hub`：有界环形日志中心 + 实时推送 + 轮转日志文件；
//! - `sys_monitor`：内置纯 Rust 跨平台系统遥测服务（与板端副屏 JSON 契约 100% 兼容）；
//! - `security`：严格本机回环安全校验中间件（IP + Host + 同端口 Origin + Sec-Fetch-Site）；
//! - `runtime`：`DaemonRuntime` 状态机、配置与 `<state_dir>/daemon.json` 生命周期管理；
//! - `http`：Axum HTTP + WebSocket 全量管控与只读遥测网关。

pub mod error;
pub mod http;
pub mod log_hub;
pub mod runtime;
pub mod security;
pub mod sys_monitor;

pub use error::{DaemonError, DaemonResult};
pub use http::{build_router, serve_http, serve_with_listener};
pub use log_hub::{
    LogHub, DEFAULT_LOG_BACKUP_COUNT, DEFAULT_LOG_MAX_BYTES, DEFAULT_LOG_RING_CAPACITY,
};
pub use runtime::{
    detect_project_root, load_or_bootstrap_config, read_running_daemon_meta, save_config_file,
    ConfigPatch, CredentialStatusResponse, DaemonOptions, DaemonRuntime, DaemonRuntimeMeta,
    DeviceScanResult, DiagnosticsPayload, InstallSshKeyRequest, DAEMON_META_FILE_NAME,
    DAEMON_VERSION,
};
pub use security::{
    extract_host_header_port, is_loopback_host_header, is_loopback_hostname, is_loopback_ip,
    is_loopback_origin, parse_host_header, require_loopback_middleware, validate_loopback_request,
    LoopbackGuardConfig,
};
pub use sys_monitor::{
    compute_disk_metrics, compute_memory_metrics, is_ignored_interface, parse_apple_gpu_ioreg,
    parse_nvidia_smi_csv, select_primary_nic, SysMonitorService, SysMonitorSettings,
    TelemetryBattery, TelemetryCpu, TelemetryDisk, TelemetryGpu, TelemetryMem, TelemetryNet,
    TelemetryNicInfo, TelemetrySnapshot, TelemetryTemp,
};
