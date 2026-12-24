//! Tauri v2 原生命令层（与 `apps/desktop/src/api/client.ts` 全量 `invoke(...)` 严格一一对齐）。
//!
//! 所有命令均标注 `#[tauri::command(rename_all = "snake_case")]`，确保前端传入的
//! `snake_case` 参数键（如 `plugin_id`、`app_id`、`persist_keychain`、`bootstrap_password`）
//! 与 Rust 函数形参精确匹配，且绝不在日志或响应中回显明文密码。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use pinea_daemon::{
    ConfigPatch, CredentialStatusResponse, DaemonRuntime, DeviceScanResult, DiagnosticsPayload,
    InstallSshKeyRequest,
};
use pinea_plugin_host::PluginConsoleView;
use pinea_protocol::{
    AppPaths, BoardAppInfo, DaemonStatusSnapshot, DeviceConfig, ExternalPluginEntry, LogEntry,
    MirrorConfig, MirrorKeyAction, MirrorKeyEvent, MirrorStatus, MirrorTouchAction,
    MirrorTouchEvent, PineaConfig, ServerConfig, ThemeMode, TrayConfig,
};
use serde::Serialize;
use serde_json::Value;
use tauri::State;

use crate::daemon_host::EmbeddedDaemonHost;

/// 注册到 `tauri::generate_handler![...]` 的全部原生命令清单（用于自动化契约对齐测试）。
pub const REGISTERED_COMMANDS: &[&str] = &[
    "get_daemon_base_url",
    "daemon_status",
    "get_app_paths",
    "get_config",
    "update_config",
    "get_credential_status",
    "device_scan",
    "device_install_ssh_key",
    "device_set_password",
    "device_clear_password",
    "board_list_apps",
    "board_launch_app",
    "board_return_desktop",
    "board_uninstall_app",
    "board_save_desktop_order",
    "mirror_status",
    "mirror_start",
    "mirror_stop",
    "mirror_update_options",
    "mirror_touch",
    "mirror_key",
    "plugin_list",
    "plugin_deploy_board",
    "plugin_start",
    "plugin_stop",
    "plugin_restart",
    "plugin_reload",
    "plugin_get_settings",
    "plugin_save_settings",
    "plugin_add_external",
    "plugin_remove_external",
    "logs_recent",
    "get_diagnostics",
];

/// Tauri 托管全局应用状态。
pub struct TauriAppState {
    host: Arc<EmbeddedDaemonHost>,
    exiting: AtomicBool,
    shutdown_done: AtomicBool,
}

impl TauriAppState {
    pub fn new(host: Arc<EmbeddedDaemonHost>) -> Self {
        Self {
            host,
            exiting: AtomicBool::new(false),
            shutdown_done: AtomicBool::new(false),
        }
    }

    pub fn host(&self) -> &Arc<EmbeddedDaemonHost> {
        &self.host
    }

    pub fn runtime(&self) -> &Arc<DaemonRuntime> {
        self.host.runtime()
    }

    pub fn is_exiting(&self) -> bool {
        self.exiting.load(Ordering::SeqCst)
    }

    /// 原子标记进入退出流程；仅首次调用返回 `true`，保证优雅停机只执行一次。
    pub fn begin_exit(&self) -> bool {
        !self.exiting.swap(true, Ordering::SeqCst)
    }

    pub fn is_shutdown_done(&self) -> bool {
        self.shutdown_done.load(Ordering::SeqCst)
    }

    pub fn mark_shutdown_done(&self) {
        self.shutdown_done.store(true, Ordering::SeqCst);
    }
}

/// 统一简单确认响应结构（对齐前端 `{ ok: boolean; message?: string }`）。
#[derive(Debug, Clone, Serialize)]
pub struct CommandOkResponse {
    pub ok: bool,
    pub message: String,
}

// ==================== Daemon & 基础系统配置 ====================

#[tauri::command(rename_all = "snake_case")]
pub fn get_daemon_base_url(state: State<'_, TauriAppState>) -> String {
    state.host().base_url().to_string()
}

#[tauri::command(rename_all = "snake_case")]
pub fn daemon_status(state: State<'_, TauriAppState>) -> DaemonStatusSnapshot {
    state.runtime().status_snapshot()
}

#[tauri::command(rename_all = "snake_case")]
pub fn get_app_paths(state: State<'_, TauriAppState>) -> AppPaths {
    state.host().standard_paths().clone()
}

#[tauri::command(rename_all = "snake_case")]
pub fn get_config(state: State<'_, TauriAppState>) -> PineaConfig {
    state.runtime().config()
}

#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "snake_case")]
pub async fn update_config(
    state: State<'_, TauriAppState>,
    server: Option<ServerConfig>,
    board: Option<DeviceConfig>,
    mirror: Option<MirrorConfig>,
    tray: Option<TrayConfig>,
    theme: Option<ThemeMode>,
    external_plugins: Option<Vec<ExternalPluginEntry>>,
) -> Result<PineaConfig, String> {
    let patch = ConfigPatch {
        server,
        board,
        mirror,
        tray,
        theme,
        external_plugins,
    };
    state
        .runtime()
        .update_config(patch)
        .await
        .map_err(|err| err.to_string())
}

#[tauri::command(rename_all = "snake_case")]
pub fn get_credential_status(
    state: State<'_, TauriAppState>,
) -> Result<CredentialStatusResponse, String> {
    state
        .runtime()
        .credential_status()
        .map_err(|err| err.to_string())
}

// ==================== 设备连接、认证与板端应用 ====================

#[tauri::command(rename_all = "snake_case")]
pub async fn device_scan(state: State<'_, TauriAppState>) -> Result<DeviceScanResult, String> {
    state
        .runtime()
        .scan_or_connect_device(None)
        .await
        .map_err(|err| err.to_string())
}

#[tauri::command(rename_all = "snake_case")]
pub async fn device_install_ssh_key(
    state: State<'_, TauriAppState>,
    host: Option<String>,
    public_key_path: Option<String>,
    bootstrap_password: Option<String>,
) -> Result<CommandOkResponse, String> {
    let request = InstallSshKeyRequest {
        host,
        public_key_path,
        bootstrap_password,
    };
    let message = state
        .runtime()
        .install_ssh_key(request)
        .await
        .map_err(|err| err.to_string())?;
    Ok(CommandOkResponse { ok: true, message })
}

#[tauri::command(rename_all = "snake_case")]
pub fn device_set_password(
    state: State<'_, TauriAppState>,
    password: String,
    persist_keychain: bool,
) -> Result<CredentialStatusResponse, String> {
    state
        .runtime()
        .set_runtime_password(password, persist_keychain)
        .map_err(|err| err.to_string())
}

#[tauri::command(rename_all = "snake_case")]
pub fn device_clear_password(
    state: State<'_, TauriAppState>,
) -> Result<CredentialStatusResponse, String> {
    state
        .runtime()
        .clear_runtime_password()
        .map_err(|err| err.to_string())
}

#[tauri::command(rename_all = "snake_case")]
pub async fn board_list_apps(state: State<'_, TauriAppState>) -> Result<Vec<BoardAppInfo>, String> {
    state
        .runtime()
        .list_board_apps()
        .await
        .map_err(|err| err.to_string())
}

#[tauri::command(rename_all = "snake_case")]
pub async fn board_launch_app(
    state: State<'_, TauriAppState>,
    app_id: String,
) -> Result<(), String> {
    state
        .runtime()
        .board_apps()
        .launch_app(&app_id, None)
        .await
        .map(|_| ())
        .map_err(|err| err.to_string())
}

#[tauri::command(rename_all = "snake_case")]
pub async fn board_return_desktop(state: State<'_, TauriAppState>) -> Result<(), String> {
    state
        .runtime()
        .board_apps()
        .stop_foreground_app(None)
        .await
        .map(|_| ())
        .map_err(|err| err.to_string())
}

#[tauri::command(rename_all = "snake_case")]
pub async fn board_uninstall_app(
    state: State<'_, TauriAppState>,
    app_id: String,
) -> Result<(), String> {
    state
        .runtime()
        .board_apps()
        .uninstall_app(&app_id)
        .await
        .map(|_| ())
        .map_err(|err| err.to_string())
}

#[tauri::command(rename_all = "snake_case")]
pub async fn board_save_desktop_order(
    state: State<'_, TauriAppState>,
    order: Vec<String>,
    reload_launcher: Option<bool>,
) -> Result<(), String> {
    state
        .runtime()
        .save_desktop_order(&order, reload_launcher.unwrap_or(true))
        .await
        .map(|_| ())
        .map_err(|err| err.to_string())
}

// ==================== 实时投屏 ====================

#[tauri::command(rename_all = "snake_case")]
pub fn mirror_status(state: State<'_, TauriAppState>) -> MirrorStatus {
    state.runtime().mirror().status()
}

#[tauri::command(rename_all = "snake_case")]
pub async fn mirror_start(
    state: State<'_, TauriAppState>,
    fps: Option<u8>,
    quality: Option<u8>,
) -> Result<MirrorStatus, String> {
    state
        .runtime()
        .start_mirror(fps, quality)
        .await
        .map_err(|err| err.to_string())
}

#[tauri::command(rename_all = "snake_case")]
pub async fn mirror_stop(state: State<'_, TauriAppState>) -> Result<MirrorStatus, String> {
    Ok(state.runtime().stop_mirror().await)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn mirror_update_options(
    state: State<'_, TauriAppState>,
    fps: Option<u8>,
    quality: Option<u8>,
) -> Result<MirrorStatus, String> {
    state
        .runtime()
        .update_mirror_options(fps, quality)
        .await
        .map_err(|err| err.to_string())
}

#[tauri::command(rename_all = "snake_case")]
pub async fn mirror_touch(
    state: State<'_, TauriAppState>,
    action: MirrorTouchAction,
    x: u16,
    y: u16,
    duration_ms: Option<u32>,
) -> Result<(), String> {
    let event = MirrorTouchEvent {
        action,
        x,
        y,
        duration_ms,
    };
    state
        .runtime()
        .send_mirror_touch(event)
        .await
        .map_err(|err| err.to_string())
}

#[tauri::command(rename_all = "snake_case")]
pub async fn mirror_key(
    state: State<'_, TauriAppState>,
    action: MirrorKeyAction,
    key: Option<String>,
    hold_ms: Option<u32>,
) -> Result<(), String> {
    let event = MirrorKeyEvent {
        key: key.unwrap_or_else(|| "func".to_string()),
        action,
        hold_ms,
    };
    state
        .runtime()
        .send_mirror_key(event)
        .await
        .map_err(|err| err.to_string())
}

// ==================== 插件宿主与生命周期 ====================

#[tauri::command(rename_all = "snake_case")]
pub fn plugin_list(state: State<'_, TauriAppState>) -> Vec<PluginConsoleView> {
    state.runtime().plugin_host().list_plugins()
}

#[tauri::command(rename_all = "snake_case")]
pub async fn plugin_deploy_board(
    state: State<'_, TauriAppState>,
    plugin_id: String,
    launch: Option<bool>,
) -> Result<CommandOkResponse, String> {
    let message = state
        .runtime()
        .deploy_plugin_board(&plugin_id, launch.unwrap_or(true))
        .await
        .map_err(|err| err.to_string())?;
    Ok(CommandOkResponse { ok: true, message })
}

#[tauri::command(rename_all = "snake_case")]
pub async fn plugin_start(
    state: State<'_, TauriAppState>,
    plugin_id: String,
) -> Result<PluginConsoleView, String> {
    state
        .runtime()
        .plugin_host()
        .start_plugin(&plugin_id)
        .await
        .map_err(|err| err.to_string())
}

#[tauri::command(rename_all = "snake_case")]
pub async fn plugin_stop(
    state: State<'_, TauriAppState>,
    plugin_id: String,
) -> Result<PluginConsoleView, String> {
    state
        .runtime()
        .plugin_host()
        .stop_plugin(&plugin_id)
        .await
        .map_err(|err| err.to_string())
}

#[tauri::command(rename_all = "snake_case")]
pub async fn plugin_restart(
    state: State<'_, TauriAppState>,
    plugin_id: String,
) -> Result<PluginConsoleView, String> {
    state
        .runtime()
        .plugin_host()
        .restart_plugin(&plugin_id)
        .await
        .map_err(|err| err.to_string())
}

#[tauri::command(rename_all = "snake_case")]
pub async fn plugin_reload(
    state: State<'_, TauriAppState>,
    plugin_id: String,
) -> Result<PluginConsoleView, String> {
    state
        .runtime()
        .plugin_host()
        .reload_plugin(&plugin_id)
        .await
        .map_err(|err| err.to_string())
}

#[tauri::command(rename_all = "snake_case")]
pub fn plugin_get_settings(
    state: State<'_, TauriAppState>,
    plugin_id: String,
) -> Result<Value, String> {
    state
        .runtime()
        .plugin_host()
        .get_settings(&plugin_id)
        .map_err(|err| err.to_string())
}

#[tauri::command(rename_all = "snake_case")]
pub async fn plugin_save_settings(
    state: State<'_, TauriAppState>,
    plugin_id: String,
    settings: Value,
) -> Result<(), String> {
    state
        .runtime()
        .plugin_host()
        .save_settings(&plugin_id, &settings)
        .await
        .map(|_| ())
        .map_err(|err| err.to_string())
}

#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "snake_case")]
pub async fn plugin_add_external(
    state: State<'_, TauriAppState>,
    id: Option<String>,
    name: Option<String>,
    description: Option<String>,
    path: Option<String>,
    cwd: Option<String>,
    command: Option<Vec<String>>,
    timeout_s: Option<u64>,
) -> Result<Vec<PluginConsoleView>, String> {
    let defaults = ExternalPluginEntry::default();
    let entry = ExternalPluginEntry {
        id: id.unwrap_or(defaults.id),
        name: name.unwrap_or(defaults.name),
        description: description.unwrap_or(defaults.description),
        path: path.unwrap_or(defaults.path),
        cwd: cwd.unwrap_or(defaults.cwd),
        command: command.unwrap_or(defaults.command),
        timeout_s: timeout_s.unwrap_or(defaults.timeout_s),
    };
    state
        .runtime()
        .add_external_plugin(entry)
        .await
        .map_err(|err| err.to_string())
}

#[tauri::command(rename_all = "snake_case")]
pub async fn plugin_remove_external(
    state: State<'_, TauriAppState>,
    plugin_id: String,
) -> Result<(), String> {
    state
        .runtime()
        .remove_external_plugin(&plugin_id)
        .await
        .map_err(|err| err.to_string())
}

// ==================== 实时日志 ====================

#[tauri::command(rename_all = "snake_case")]
pub fn logs_recent(state: State<'_, TauriAppState>, limit: Option<usize>) -> Vec<LogEntry> {
    state.runtime().log_hub().recent(limit.unwrap_or(200))
}

#[tauri::command(rename_all = "snake_case")]
pub fn get_diagnostics(state: State<'_, TauriAppState>) -> DiagnosticsPayload {
    state.runtime().diagnostics_bundle()
}
