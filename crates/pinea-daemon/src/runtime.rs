//! PineaDeck 统一守护进程运行时 (`DaemonRuntime`)。
//!
//! 持有：
//! - 状态机 (`Stopped / Starting / Running / Degraded / Stopping`)；
//! - `AppPaths`、`PineaConfig` 持久化读写与 `<state_dir>/daemon.json` 运行态锁文件；
//! - `CredentialProvider`、`SshClient`、`BoardAppsManager`、`MirrorSessionManager`；
//! - `PluginHost`、`SysMonitorService`、`LogHub`、`broadcast::Sender<DaemonEvent>` 与根 `CancellationToken`。

use std::collections::HashSet;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use pinea_device::apps::{BoardAppsManager, PowerAction, ReorderOutcome};
use pinea_device::credential::{
    authorize_local_public_key, authorize_public_key, expand_tilde_path, CredentialProvider,
    SecretStore,
};
use pinea_device::endpoints::{build_board_endpoints, detect_host_ips, resolve_endpoint_pair};
use pinea_device::mirror::{MirrorSessionManager, MirrorSubscription};
use pinea_device::packager::{package_and_deploy_plugin, sync_app_endpoints, PackageRequest};
use pinea_device::ssh::{RusshTransport, SshClient, SshTransport};
use pinea_paths::ensure_dirs;
use pinea_plugin_host::settings::{atomic_write_bytes, lock_settings_file};
use pinea_plugin_host::{
    BuiltinServiceController, PluginConsoleView, PluginHost, PluginHostConfig,
};
use pinea_protocol::{
    AppPaths, BoardAppInfo, BoardConnectionState, BoardConnectionSummary, BoardEndpoint,
    DaemonEvent, DaemonState, DaemonStatusSnapshot, DeviceConfig, ExternalPluginEntry, LogEntry,
    MirrorConfig, MirrorKeyEvent, MirrorStatus, MirrorTouchEvent, PineaConfig, ServerConfig,
    SshAuthMode, SshRuntimeCredential, ThemeMode, TrayConfig,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::{broadcast, Mutex};
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

use crate::error::{DaemonError, DaemonResult};
use crate::log_hub::LogHub;
use crate::sys_monitor::{SysMonitorService, TelemetrySnapshot};

/// PineaDeck 守护进程版本号。
pub const DAEMON_VERSION: &str = env!("CARGO_PKG_VERSION");

/// 运行态元数据锁文件名（位于 `AppPaths.state_dir` 下）。
pub const DAEMON_META_FILE_NAME: &str = "daemon.json";

/// `<state_dir>/daemon.json` 运行态锁与元数据快照（供 `pinea` CLI 探测并附着运行中实例）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DaemonRuntimeMeta {
    pub pid: u32,
    pub http_port: u16,
    pub started_at_ms: u64,
    pub version: String,
}

/// 面向前端的脱敏凭据状态响应（严格对齐 `apps/desktop/src/api/types.ts` 的 `CredentialStatus`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CredentialStatusResponse {
    pub auth_mode: SshAuthMode,
    pub has_memory_password: bool,
    pub has_keychain_password: Option<bool>,
    pub detected_key_path: Option<String>,
}

/// 设备扫描与连接结果（严格对齐 `DeviceScanResult`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeviceScanResult {
    pub board: BoardConnectionSummary,
    pub endpoints: Vec<BoardEndpoint>,
}

/// 免密公钥一键下发请求（一次性引导密码仅内存传递，严禁落盘或入日志）。
#[derive(Clone, Default, Deserialize)]
pub struct InstallSshKeyRequest {
    #[serde(default)]
    pub host: Option<String>,
    #[serde(default)]
    pub public_key_path: Option<String>,
    #[serde(default)]
    pub bootstrap_password: Option<String>,
}

impl std::fmt::Debug for InstallSshKeyRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("InstallSshKeyRequest")
            .field("host", &self.host)
            .field("public_key_path", &self.public_key_path)
            .field("has_bootstrap_password", &self.bootstrap_password.is_some())
            .finish()
    }
}

impl From<pinea_device::credential::CredentialStatusSummary> for CredentialStatusResponse {
    fn from(summary: pinea_device::credential::CredentialStatusSummary) -> Self {
        let detected_key_path = summary.local_public_keys.first().map(|key| {
            key.private_path
                .as_ref()
                .unwrap_or(&key.pub_path)
                .to_string_lossy()
                .into_owned()
        });
        Self {
            auth_mode: summary.auth_mode,
            has_memory_password: summary.has_memory_password,
            has_keychain_password: summary.has_keychain_password,
            detected_key_path,
        }
    }
}

/// 顶层配置局部更新补丁（对齐前端 `Partial<PineaConfig>`）。
#[derive(Debug, Clone, Default, Deserialize)]
pub struct ConfigPatch {
    pub server: Option<ServerConfig>,
    pub board: Option<DeviceConfig>,
    pub mirror: Option<MirrorConfig>,
    pub tray: Option<TrayConfig>,
    pub theme: Option<ThemeMode>,
    pub external_plugins: Option<Vec<ExternalPluginEntry>>,
}

impl ConfigPatch {
    fn apply(self, next: &mut PineaConfig) {
        if let Some(server) = self.server {
            next.server = server;
        }
        if let Some(board) = self.board {
            next.board = board;
        }
        if let Some(mirror) = self.mirror {
            next.mirror = mirror;
        }
        if let Some(tray) = self.tray {
            next.tray = tray;
        }
        if let Some(theme) = self.theme {
            next.theme = theme;
        }
        if let Some(entries) = self.external_plugins {
            next.external_plugins = entries;
        }
    }
}

/// 脱敏诊断包（供 `/api/diagnostics` 导出）。
#[derive(Debug, Clone, Serialize)]
pub struct DiagnosticsPayload {
    pub generated_at_ms: u64,
    pub daemon: DaemonStatusSnapshot,
    pub paths: AppPaths,
    pub plugins: Vec<PluginConsoleView>,
    pub recent_logs: Vec<LogEntry>,
}

/// 构建 `DaemonRuntime` 的可注入选项（便于无头、桌面内嵌与全离线单测复用）。
pub struct DaemonOptions {
    pub paths: AppPaths,
    pub project_root: Option<PathBuf>,
    pub builtin_plugins_dir: Option<PathBuf>,
    pub sdk_package_dir: Option<PathBuf>,
    pub port_override: Option<u16>,
    pub host_override: Option<String>,
    pub ssh_transport: Option<Arc<dyn SshTransport>>,
    pub secret_store: Option<Option<Arc<dyn SecretStore>>>,
    pub ssh_dir_override: Option<PathBuf>,
}

impl DaemonOptions {
    /// 使用指定 `AppPaths` 创建默认生产选项（自动探测仓库/资源根目录）。
    pub fn from_paths(paths: AppPaths) -> Self {
        Self::from_paths_with_resource_dir(paths, None)
    }

    /// 使用指定 `AppPaths` 与可选打包资源目录（如 Tauri `resource_dir()`）创建默认生产选项。
    ///
    /// 开发期优先使用仓库根目录的 `plugins/` 与 `board_sdk/pinea_board/`，
    /// 打包分发后若未找到仓库根目录，则自动回落至 `resource_dir`。
    pub fn from_paths_with_resource_dir(
        paths: AppPaths,
        resource_dir: Option<PathBuf>,
    ) -> Self {
        let project_root = detect_project_root();
        let builtin_plugins_dir = project_root
            .as_ref()
            .map(|root| root.join("plugins"))
            .filter(|dir| dir.is_dir())
            .or_else(|| {
                resource_dir
                    .as_ref()
                    .map(|res| res.join("plugins"))
                    .filter(|dir| dir.is_dir())
            });
        let sdk_package_dir = project_root
            .as_ref()
            .map(|root| root.join("board_sdk").join("pinea_board"))
            .filter(|dir| dir.is_dir())
            .or_else(|| {
                resource_dir
                    .as_ref()
                    .map(|res| res.join("board_sdk").join("pinea_board"))
                    .filter(|dir| dir.is_dir())
            });

        Self {
            paths,
            project_root,
            builtin_plugins_dir,
            sdk_package_dir,
            port_override: None,
            host_override: None,
            ssh_transport: None,
            secret_store: None,
            ssh_dir_override: None,
        }
    }
}

/// 读取 `<state_dir>/daemon.json` 中的运行态元数据。
pub fn read_running_daemon_meta(paths: &AppPaths) -> Option<DaemonRuntimeMeta> {
    let path = paths.state_dir.join(DAEMON_META_FILE_NAME);
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

/// 尝试自动定位包含 `plugins/` 与 `board_sdk/pinea_board/` 的工作区或打包资源根目录。
pub fn detect_project_root() -> Option<PathBuf> {
    if let Ok(env_root) = std::env::var("PINEA_DECK_ROOT") {
        let candidate = PathBuf::from(env_root.trim());
        if candidate.join("plugins").is_dir() {
            return Some(candidate);
        }
    }

    if let Ok(cwd) = std::env::current_dir() {
        for ancestor in cwd.ancestors() {
            if ancestor.join("plugins").is_dir() && ancestor.join("board_sdk").is_dir() {
                return Some(ancestor.to_path_buf());
            }
        }
    }

    if let Ok(exe) = std::env::current_exe() {
        for ancestor in exe.ancestors() {
            if ancestor.join("plugins").is_dir() && ancestor.join("board_sdk").is_dir() {
                return Some(ancestor.to_path_buf());
            }
        }
    }

    None
}

struct DaemonBuiltinServiceBridge {
    sys_monitor: Arc<SysMonitorService>,
    root_cancel: CancellationToken,
}

#[async_trait]
impl BuiltinServiceController for DaemonBuiltinServiceBridge {
    async fn start_builtin(&self, plugin_id: &str, kind: &str) -> Result<(), String> {
        if plugin_id == "sys_monitor" || kind == "sys_monitor" {
            self.sys_monitor.start(self.root_cancel.clone());
        }
        Ok(())
    }

    async fn stop_builtin(&self, plugin_id: &str, kind: &str) -> Result<(), String> {
        if plugin_id == "sys_monitor" || kind == "sys_monitor" {
            self.sys_monitor.stop();
        }
        Ok(())
    }

    async fn on_settings_changed(&self, plugin_id: &str, settings: &Value) {
        if plugin_id == "sys_monitor" {
            self.sys_monitor.update_settings_json(settings);
        }
    }
}

/// PineaDeck 统一后台守护进程核心运行时。
pub struct DaemonRuntime {
    state: RwLock<DaemonState>,
    degraded_reason: RwLock<Option<String>>,
    started_at_ms: AtomicU64,
    active_http_port: AtomicU64,
    bind_host: String,
    loopback_only: AtomicBool,
    config_updates: Mutex<()>,
    paths: AppPaths,
    sdk_package_dir: Option<PathBuf>,
    config: RwLock<PineaConfig>,
    credentials: Arc<CredentialProvider>,
    ssh: SshClient,
    apps: Arc<BoardAppsManager>,
    mirror: Arc<MirrorSessionManager>,
    pinned_mirror_sub: Mutex<Option<MirrorSubscription>>,
    board_summary: RwLock<BoardConnectionSummary>,
    plugin_host: Arc<PluginHost>,
    sys_monitor: Arc<SysMonitorService>,
    log_hub: Arc<LogHub>,
    event_tx: broadcast::Sender<DaemonEvent>,
    root_cancel: CancellationToken,
}

impl DaemonRuntime {
    /// 初始化守护进程运行时并加载/引导标准目录与 `config.yaml`。
    pub fn new(options: DaemonOptions) -> DaemonResult<Arc<Self>> {
        ensure_dirs(&options.paths)?;

        let config = load_or_bootstrap_config(&options.paths)?;
        let port = options.port_override.unwrap_or(config.server.port);
        if port == 0 {
            return Err(DaemonError::InvalidArgument(
                "HTTP 端口必须位于 1-65535 之间".into(),
            ));
        }
        let bind_host = options
            .host_override
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&config.server.host)
            .to_owned();

        let (event_tx, _) = broadcast::channel(512);
        let root_cancel = CancellationToken::new();
        let log_hub = Arc::new(LogHub::new(&options.paths.logs_dir, event_tx.clone()));

        let credentials = match (options.secret_store, options.ssh_dir_override) {
            (Some(store), Some(ssh_dir)) => {
                Arc::new(CredentialProvider::with_store_and_ssh_dir(store, ssh_dir))
            }
            (Some(store), None) => Arc::new(CredentialProvider::new(store)),
            (None, Some(ssh_dir)) => {
                Arc::new(CredentialProvider::with_store_and_ssh_dir(None, ssh_dir))
            }
            (None, None) => Arc::new(CredentialProvider::default()),
        };

        let transport: Arc<dyn SshTransport> = options.ssh_transport.unwrap_or_else(|| {
            Arc::new(RusshTransport::with_host_keys(
                options.paths.config_dir.join("host_keys"),
            ))
        });
        let ssh = SshClient::new(transport, config.board.clone(), Arc::clone(&credentials));
        let apps = Arc::new(BoardAppsManager::new(ssh.clone(), &options.paths));
        let mirror = MirrorSessionManager::new(ssh.clone(), &config.mirror, root_cancel.clone());
        let sys_monitor = Arc::new(SysMonitorService::default());

        let builtin_bridge: Arc<dyn BuiltinServiceController> =
            Arc::new(DaemonBuiltinServiceBridge {
                sys_monitor: Arc::clone(&sys_monitor),
                root_cancel: root_cancel.clone(),
            });

        let plugin_host = PluginHost::new(
            PluginHostConfig {
                builtin_plugins_dir: options.builtin_plugins_dir,
                data_dir: options.paths.data_dir.clone(),
            },
            event_tx.clone(),
            log_hub.clone(),
            builtin_bridge,
            root_cancel.clone(),
        );

        let initial_port = u64::from(port);
        let sdk_package_dir = options.sdk_package_dir.or_else(|| {
            options
                .project_root
                .as_ref()
                .map(|root| root.join("board_sdk").join("pinea_board"))
                .filter(|dir| dir.is_dir())
        });

        Ok(Arc::new(Self {
            state: RwLock::new(DaemonState::Stopped),
            degraded_reason: RwLock::new(None),
            started_at_ms: AtomicU64::new(0),
            active_http_port: AtomicU64::new(initial_port),
            loopback_only: AtomicBool::new(crate::security::is_loopback_host_header(Some(
                &bind_host,
            ))),
            bind_host,
            config_updates: Mutex::new(()),
            paths: options.paths,
            sdk_package_dir,
            config: RwLock::new(config),
            credentials,
            ssh,
            apps,
            mirror,
            pinned_mirror_sub: Mutex::new(None),
            board_summary: RwLock::new(BoardConnectionSummary::default()),
            plugin_host,
            sys_monitor,
            log_hub,
            event_tx,
            root_cancel,
        }))
    }

    /// 启动守护进程：进入 `Starting` → 发现插件与启动自动服务 → 写入 `daemon.json` → 进入 `Running`。
    pub async fn start(self: &Arc<Self>) -> DaemonResult<()> {
        self.transition_state(DaemonState::Starting, None);
        self.log_hub.info("daemon", "PineaDeck 守护进程正在启动...");

        let external_plugins = self.config().external_plugins;
        let plugins = self.plugin_host.reload_all(external_plugins).await;
        self.plugin_host.start_auto_start_plugins().await;

        // 无论内置 plugins/ 目录是否存在，均确保内置 sys_monitor 遥测服务就绪
        if let Ok(settings) = self.plugin_host.get_settings("sys_monitor") {
            self.sys_monitor.update_settings_json(&settings);
        }
        self.sys_monitor.start(self.root_cancel.clone());

        // 转发投屏状态变更事件到统一事件总线
        self.spawn_mirror_event_forwarder();

        let started = now_unix_ms();
        self.started_at_ms.store(started, Ordering::Relaxed);
        self.write_runtime_meta()?;

        let broken_count = plugins
            .iter()
            .filter(|p| p.runtime.lifecycle_state == pinea_protocol::PluginLifecycleState::Error)
            .count();
        if broken_count > 0 {
            self.transition_state(
                DaemonState::Degraded,
                Some(format!("{broken_count} 个插件加载失败已隔离")),
            );
        } else {
            self.transition_state(DaemonState::Running, None);
        }

        self.log_hub.info(
            "daemon",
            format!(
                "PineaDeck 守护进程已就绪 (pid={}, port={}, plugins={})",
                std::process::id(),
                self.http_port(),
                plugins.len()
            ),
        );
        Ok(())
    }

    /// 触发优雅停机：取消根令牌、释放投屏与插件子进程、移除 `daemon.json` 并置为 `Stopped`。
    pub async fn shutdown(self: &Arc<Self>) {
        if self.state() == DaemonState::Stopped {
            return;
        }
        self.transition_state(DaemonState::Stopping, None);
        self.log_hub.info("daemon", "正在执行优雅停机并回收资源...");

        self.root_cancel.cancel();
        {
            let mut sub_guard = self.pinned_mirror_sub.lock().await;
            if let Some(sub) = sub_guard.take() {
                sub.unsubscribe().await;
            }
        }
        self.mirror.shutdown().await;
        self.plugin_host.stop_all().await;
        self.sys_monitor.stop();
        self.remove_runtime_meta();

        self.transition_state(DaemonState::Stopped, None);
        self.log_hub.info("daemon", "PineaDeck 守护进程已安全停止");
    }

    pub fn set_bound_http_addr(&self, addr: std::net::SocketAddr) {
        self.loopback_only.store(
            crate::security::is_loopback_ip(addr.ip()),
            Ordering::Relaxed,
        );
        self.set_bound_http_port(addr.port());
    }

    /// 记录实际绑定后的 HTTP 监听端口（支持端口 `0` 动态分配并在 `daemon.json` 中同步更新）。
    pub fn set_bound_http_port(&self, port: u16) {
        self.active_http_port
            .store(u64::from(port), Ordering::Relaxed);
        if self.started_at_ms.load(Ordering::Relaxed) > 0 {
            let _ = self.write_runtime_meta();
        }
    }

    /// 返回当前生效 HTTP 监听端口。
    pub fn http_port(&self) -> u16 {
        self.active_http_port.load(Ordering::Relaxed) as u16
    }

    pub fn bind_host(&self) -> &str {
        &self.bind_host
    }

    fn loopback_only(&self) -> bool {
        self.loopback_only.load(Ordering::Relaxed)
    }

    /// 返回当前守护进程状态。
    pub fn state(&self) -> DaemonState {
        self.state.read().map(|g| *g).unwrap_or(DaemonState::Stopped)
    }

    /// 返回根取消令牌。
    pub fn cancel_token(&self) -> CancellationToken {
        self.root_cancel.clone()
    }

    /// 返回标准目录配置。
    pub fn paths(&self) -> &AppPaths {
        &self.paths
    }

    /// 返回当前顶层配置快照。
    pub fn config(&self) -> PineaConfig {
        self.config
            .read()
            .map(|g| g.clone())
            .unwrap_or_default()
    }

    /// 返回日志中心引用。
    pub fn log_hub(&self) -> &Arc<LogHub> {
        &self.log_hub
    }

    /// 返回插件宿主引用。
    pub fn plugin_host(&self) -> &Arc<PluginHost> {
        &self.plugin_host
    }

    /// 返回内置系统遥测服务引用。
    pub fn sys_monitor(&self) -> &Arc<SysMonitorService> {
        &self.sys_monitor
    }

    /// 返回板端应用管理器引用。
    pub fn board_apps(&self) -> &Arc<BoardAppsManager> {
        &self.apps
    }

    /// 返回投屏会话管理器引用。
    pub fn mirror(&self) -> &Arc<MirrorSessionManager> {
        &self.mirror
    }

    /// 订阅守护进程统一事件广播流。
    pub fn subscribe_events(&self) -> broadcast::Receiver<DaemonEvent> {
        self.event_tx.subscribe()
    }

    /// 构建当前守护进程完整状态快照（对齐 `DaemonStatusSnapshot`）。
    pub fn status_snapshot(&self) -> DaemonStatusSnapshot {
        let started = self.started_at_ms.load(Ordering::Relaxed);
        let board = self
            .board_summary
            .read()
            .map(|g| g.clone())
            .unwrap_or_default();
        let degraded_reason = self.degraded_reason.read().ok().and_then(|g| g.clone());

        DaemonStatusSnapshot {
            state: self.state(),
            pid: std::process::id(),
            version: DAEMON_VERSION.to_string(),
            http_port: self.http_port(),
            started_at_ms: if started > 0 { Some(started) } else { None },
            board,
            running_plugins: self.plugin_host.list_summaries(),
            degraded_reason,
        }
    }

    /// 读取当前最新主机遥测快照。
    pub fn telemetry_snapshot(&self) -> TelemetrySnapshot {
        self.sys_monitor.snapshot()
    }

    /// 导出脱敏诊断包（绝不含 SSH 密码明文）。
    pub fn diagnostics_bundle(&self) -> DiagnosticsPayload {
        DiagnosticsPayload {
            generated_at_ms: now_unix_ms(),
            daemon: self.status_snapshot(),
            paths: self.paths.clone(),
            plugins: self.plugin_host.list_plugins(),
            recent_logs: self.log_hub.recent(100),
        }
    }

    // 调用方持有 config_updates 直到运行时副作用完成。文件锁仅覆盖同步磁盘操作。
    fn edit_config(
        &self,
        edit: impl FnOnce(&PineaConfig) -> DaemonResult<ConfigPatch>,
    ) -> DaemonResult<PineaConfig> {
        let path = self.paths.config_file();
        let _lock = lock_settings_file(&path)?;
        let raw = fs::read_to_string(&path).map_err(|source| DaemonError::Io { path, source })?;
        let mut base: PineaConfig = serde_yaml::from_str(&raw)?;
        let patch = edit(&base)?;
        let board_changed = patch.board.is_some();
        patch.clone().apply(&mut base);
        let mut effective = apply_local_config(&self.paths, serde_yaml::to_value(&base)?)?;
        let mut requested = effective.clone();
        patch.apply(&mut requested);
        if requested != effective {
            return Err(DaemonError::InvalidState(
                "当前修改会被 config.local.yaml 覆盖，请先修改或移除对应覆盖项".into(),
            ));
        }
        write_config_locked(&self.paths, &base)?;
        let mut current = self
            .config
            .write()
            .map_err(|_| DaemonError::InvalidState("配置锁异常".into()))?;
        // 连接栏的临时主机只存在于运行时，其他设置保存不能改变当前连接。
        if !board_changed {
            effective.board = current.board.clone();
        } else if effective.board != current.board {
            self.ssh.update_device_config(effective.board.clone())?;
        }
        *current = effective.clone();
        Ok(effective)
    }

    pub async fn update_config(self: &Arc<Self>, patch: ConfigPatch) -> DaemonResult<PineaConfig> {
        let _update = self.config_updates.lock().await;
        let previous = self.config().external_plugins;
        let next = self.edit_config(|_| Ok(patch))?;
        if previous != next.external_plugins {
            self.plugin_host
                .reload_all(next.external_plugins.clone())
                .await;
        }
        self.log_hub.info("daemon", "守护进程配置已保存");
        Ok(next)
    }

    /// 返回脱敏凭据状态摘要（严禁返回明文密码）。
    pub fn credential_status(&self) -> DaemonResult<CredentialStatusResponse> {
        let cfg = self.config();
        Ok(self.credentials.status_summary(&cfg.board)?.into())
    }

    /// 设置临时内存密码或写入操作系统钥匙串（严禁打印或落盘到配置文件）。
    pub fn set_runtime_password(
        &self,
        password: String,
        persist_keychain: bool,
    ) -> DaemonResult<CredentialStatusResponse> {
        if password.is_empty() {
            return Err(DaemonError::InvalidArgument("SSH 密码不能为空".to_string()));
        }
        let cfg = self.config();
        let cred = SshRuntimeCredential::new(password);
        if persist_keychain {
            self.credentials.save_keychain_password(&cfg.board, &cred)?;
        }
        self.credentials.set_memory_password(cred)?;
        if persist_keychain {
            self.log_hub.info("device", "SSH 密码已安全保存至系统钥匙串");
        } else {
            self.log_hub.info("device", "已更新进程内存 SSH 临时凭据");
        }
        Ok(self
            .credentials
            .status_with_keychain_state(&cfg.board, persist_keychain.then_some(true))
            .into())
    }

    /// 清除内存密码及系统钥匙串中保存的密码。
    pub fn clear_runtime_password(&self) -> DaemonResult<CredentialStatusResponse> {
        let cfg = self.config();
        self.credentials.clear_memory_password()?;
        self.credentials.delete_keychain_password(&cfg.board)?;
        self.log_hub.info("device", "已清除所有已存 SSH 密码凭据");
        Ok(self
            .credentials
            .status_with_keychain_state(&cfg.board, Some(false))
            .into())
    }

    /// 一键将本机公钥下发到板端 `authorized_keys`。
    pub async fn install_ssh_key(&self, request: InstallSshKeyRequest) -> DaemonResult<String> {
        let mut device_cfg = self.config().board;
        if let Some(host) = request
            .host
            .as_deref()
            .map(str::trim)
            .filter(|h| !h.is_empty())
        {
            device_cfg.hosts.insert(0, host.to_string());
        }

        let bootstrap_cred = match request
            .bootstrap_password
            .filter(|pwd| !pwd.is_empty())
        {
            Some(pwd) => SshRuntimeCredential::new(pwd),
            None => self
                .credentials
                .memory_password()?
                .or_else(|| {
                    self.credentials
                        .load_keychain_password(&device_cfg)
                        .ok()
                        .flatten()
                })
                .ok_or_else(|| {
                    DaemonError::InvalidArgument(
                        "首次免密授权需要提供一次性引导密码（不会保存）".to_string(),
                    )
                })?,
        };

        if let Some(pub_path_raw) = request
            .public_key_path
            .as_deref()
            .map(str::trim)
            .filter(|p| !p.is_empty())
        {
            let expanded = expand_tilde_path(pub_path_raw);
            let content = fs::read_to_string(&expanded).map_err(|source| DaemonError::Io {
                path: expanded.clone(),
                source,
            })?;
            let first_line = content
                .lines()
                .map(str::trim)
                .find(|ln| !ln.is_empty() && !ln.starts_with('#'))
                .ok_or_else(|| {
                    DaemonError::InvalidArgument(format!(
                        "公钥文件内容为空: {}",
                        expanded.display()
                    ))
                })?;
            let host = authorize_public_key(
                self.ssh.transport().as_ref(),
                &device_cfg,
                &bootstrap_cred,
                first_line,
            )
            .await?;
            self.log_hub
                .info("device", format!("已向板端 {host} 写入 SSH 公钥"));
            return Ok(format!("已向 {host} 完成免密公钥下发"));
        }

        let outcome = authorize_local_public_key(
            self.ssh.transport().as_ref(),
            &device_cfg,
            &self.credentials,
            &bootstrap_cred,
        )
        .await?;
        let msg = if outcome.verified_key_login {
            format!("已向 {} 下发公钥并完成免密登录验证", outcome.active_host)
        } else {
            format!("已向 {} 写入本机公钥", outcome.active_host)
        };
        self.log_hub.info("device", &msg);
        Ok(msg)
    }

    /// 扫描/探测并连接板端，自动同步启用了 `auto_sync_endpoint` 的板端插件地址。
    pub async fn scan_or_connect_device(
        &self,
        preferred_host: Option<&str>,
    ) -> DaemonResult<DeviceScanResult> {
        let update = self.config_updates.lock().await;
        let cleaned_preferred = preferred_host.map(str::trim).filter(|h| !h.is_empty());
        let mut cfg = self.config();
        let validated_preferred = if let Some(host) = cleaned_preferred {
            let validated = pinea_device::ssh::validate_board_host(host)?;
            cfg.board.hosts.retain(|existing| existing != &validated);
            cfg.board.hosts.insert(0, validated.clone());
            self.ssh.update_device_config(cfg.board.clone())?;
            if let Ok(mut guard) = self.config.write() {
                guard.board.hosts = cfg.board.hosts.clone();
            }
            Some(validated)
        } else {
            None
        };

        drop(update);
        self.set_board_summary(BoardConnectionSummary {
            state: BoardConnectionState::Connecting,
            active_host: None,
            endpoint_kind: None,
            last_error: None,
        });

        let summary = self
            .ssh
            .discover_active_host_with_preferred(validated_preferred.as_deref())
            .await;
        self.set_board_summary(summary.clone());

        let ips = detect_host_ips();
        let endpoints = if self.loopback_only() {
            Vec::new()
        } else {
            build_board_endpoints(
                summary.active_host.as_deref(),
                &cfg.board.hosts,
                self.http_port(),
                &ips,
            )
        };

        if let Some(active_host) = summary.active_host.as_deref() {
            self.log_hub
                .info("device", format!("已连接松果 CAM 设备: {active_host}"));
            if !self.loopback_only() {
                self.sync_all_board_endpoints(active_host).await;
            }
            if let Ok(snap) = self.apps.list_apps().await {
                let installed: HashSet<String> = snap.apps.into_iter().map(|a| a.id).collect();
                self.plugin_host.update_installed_board_apps(installed);
            }
        } else if let Some(err) = &summary.last_error {
            self.log_hub
                .warn("device", format!("未探测到在线松果 CAM 设备: {err}"));
        }

        Ok(DeviceScanResult {
            board: summary,
            endpoints,
        })
    }

    /// 断开逻辑连接态并停止活跃投屏。
    pub async fn disconnect_device(&self) {
        {
            let mut sub_guard = self.pinned_mirror_sub.lock().await;
            if let Some(sub) = sub_guard.take() {
                sub.unsubscribe().await;
            }
        }
        self.mirror.shutdown().await;
        self.set_board_summary(BoardConnectionSummary {
            state: BoardConnectionState::Disconnected,
            active_host: None,
            endpoint_kind: None,
            last_error: None,
        });
        self.log_hub.info("device", "已断开设备连接并释放投屏会话");
    }

    /// 列出板端全部应用并同步插件宿主内的 `board_installed` 状态。
    pub async fn list_board_apps(&self) -> DaemonResult<Vec<BoardAppInfo>> {
        let snapshot = self.apps.list_apps().await?;
        let installed: HashSet<String> = snapshot.apps.iter().map(|a| a.id.clone()).collect();
        self.plugin_host.update_installed_board_apps(installed);
        Ok(snapshot.apps)
    }

    /// 保存桌面排序到板端。
    pub async fn save_desktop_order(
        &self,
        order: &[String],
        reload_launcher: bool,
    ) -> DaemonResult<ReorderOutcome> {
        let outcome = self
            .apps
            .save_desktop_order(order, reload_launcher, None)
            .await?;
        self.log_hub.info("device", "桌面应用排序已原子写入板端");
        Ok(outcome)
    }

    /// 恢复板端默认桌面排序。
    pub async fn reset_desktop_order(&self, reload_launcher: bool) -> DaemonResult<ReorderOutcome> {
        let outcome = self.apps.reset_desktop_order(reload_launcher, None).await?;
        self.log_hub.info("device", "已恢复板端默认桌面排序");
        Ok(outcome)
    }

    /// 执行板端关机或重启。
    pub async fn board_power(&self, action: PowerAction) -> DaemonResult<String> {
        let host = self.apps.power_action(action).await?;
        self.log_hub
            .warn("device", format!("已向板端 {host} 下发电源操作: {action:?}"));
        Ok(host)
    }

    /// 启动投屏会话（保持一个受控托管订阅直到显式调用 `stop_mirror`）。
    pub async fn start_mirror(
        &self,
        fps: Option<u8>,
        quality: Option<u8>,
    ) -> DaemonResult<MirrorStatus> {
        let current = self.mirror.status();
        let next_fps = fps.unwrap_or(current.target_fps);
        let next_quality = quality.unwrap_or(current.quality);
        let _ = self.mirror.set_stream_params(next_fps, next_quality).await?;

        let mut sub_guard = self.pinned_mirror_sub.lock().await;
        if sub_guard.is_none() {
            let sub = self.mirror.subscribe().await?;
            let mut status_rx = sub.status_receiver();
            *sub_guard = Some(sub);
            drop(sub_guard);

            // 最多等待 400ms 让投屏监督任务完成初始握手并切换状态，避免阻塞响应
            let _ = timeout(Duration::from_millis(400), status_rx.changed()).await;
        }
        Ok(self.mirror.status())
    }

    /// 停止投屏会话并释放板端代理进程。
    pub async fn stop_mirror(&self) -> MirrorStatus {
        {
            let mut sub_guard = self.pinned_mirror_sub.lock().await;
            if let Some(sub) = sub_guard.take() {
                sub.unsubscribe().await;
            }
        }
        self.mirror.shutdown().await;
        self.mirror.status()
    }

    /// 热更新投屏帧率与画质。
    pub async fn update_mirror_options(
        &self,
        fps: Option<u8>,
        quality: Option<u8>,
    ) -> DaemonResult<MirrorStatus> {
        let current = self.mirror.status();
        let _ = self
            .mirror
            .set_stream_params(
                fps.unwrap_or(current.target_fps),
                quality.unwrap_or(current.quality),
            )
            .await?;
        Ok(self.mirror.status())
    }

    /// 转发远程触控事件。
    pub async fn send_mirror_touch(&self, event: MirrorTouchEvent) -> DaemonResult<()> {
        self.mirror.send_touch(event, "http").await?;
        Ok(())
    }

    /// 转发远程物理 Func 键事件。
    pub async fn send_mirror_key(&self, event: MirrorKeyEvent) -> DaemonResult<()> {
        self.mirror.send_key(event).await?;
        Ok(())
    }

    /// 重新读取磁盘 `<config_dir>/config.yaml`（含可选 `config.local.yaml`）中的 `external_plugins`，
    /// 全量重载插件注册表并自动启动声明了 `auto_start` 或内置的插件服务。
    pub async fn reload_plugins_from_disk(self: &Arc<Self>) -> DaemonResult<Vec<PluginConsoleView>> {
        let _update = self.config_updates.lock().await;
        let disk_cfg = load_or_bootstrap_config(&self.paths)?;
        let external = disk_cfg.external_plugins;
        if let Ok(mut guard) = self.config.write() {
            guard.external_plugins = external.clone();
        }

        let _ = self.plugin_host.reload_all(external).await;
        self.plugin_host.start_auto_start_plugins().await;

        let views = self.plugin_host.list_plugins();
        let broken_count = views
            .iter()
            .filter(|p| p.runtime.lifecycle_state == pinea_protocol::PluginLifecycleState::Error)
            .count();
        if broken_count > 0 {
            self.transition_state(
                DaemonState::Degraded,
                Some(format!("{broken_count} 个插件加载失败已隔离")),
            );
        } else if self.state() == DaemonState::Degraded {
            self.transition_state(DaemonState::Running, None);
        }

        self.log_hub.info(
            "plugin",
            format!("已从磁盘配置重载全部插件（共 {} 个）", views.len()),
        );
        Ok(views)
    }

    /// 打包并原子部署插件的板端 MaixApp。
    pub async fn deploy_plugin_board(
        &self,
        plugin_id: &str,
        launch: bool,
    ) -> DaemonResult<String> {
        let meta = self.plugin_host.board_deploy_meta(plugin_id)?;
        let req = PackageRequest {
            board_dir: meta.board_dir,
            sdk_package_dir: self.sdk_package_dir.clone(),
            bundle_sdk: meta.board.bundle_sdk,
        };
        let endpoint_spec = meta
            .endpoint_path
            .as_deref()
            .filter(|_| !self.loopback_only())
            .map(|path| (self.http_port(), path));

        let outcome = package_and_deploy_plugin(
            &self.apps,
            &req,
            &meta.board.app_id,
            &meta.board.replaces,
            endpoint_spec,
            launch,
        )
        .await?;

        if let Ok(snap) = self.apps.list_apps().await {
            let installed: HashSet<String> = snap.apps.into_iter().map(|a| a.id).collect();
            self.plugin_host.update_installed_board_apps(installed);
        }

        let mut msg = format!(
            "插件 {} 已原子部署到板端 {}（app_id={}）",
            meta.plugin_name, outcome.active_host, outcome.app_id
        );
        if let Some(warning) = outcome.cleanup_warning {
            msg.push_str(&format!("。{warning}"));
            self.log_hub.warn("plugin", &msg);
        } else {
            self.log_hub.info("plugin", &msg);
        }
        Ok(msg)
    }

    /// 添加外部插件到持久化配置并立即重载插件列表。
    pub async fn add_external_plugin(
        self: &Arc<Self>,
        entry: ExternalPluginEntry,
    ) -> DaemonResult<Vec<PluginConsoleView>> {
        if entry.path.trim().is_empty() && (entry.id.trim().is_empty() || entry.command.is_empty()) {
            return Err(DaemonError::InvalidArgument(
                "外部插件必须提供目录 path，或提供 id 与非空 command".to_string(),
            ));
        }
        let _update = self.config_updates.lock().await;
        let cfg = self.edit_config(|cfg| {
            if !entry.id.trim().is_empty()
                && cfg.external_plugins.iter().any(|e| e.id == entry.id.trim())
            {
                return Err(DaemonError::InvalidArgument(format!(
                    "已存在同 ID 外部插件: {}",
                    entry.id.trim()
                )));
            }
            let mut entries = cfg.external_plugins.clone();
            entries.push(entry);
            Ok(ConfigPatch {
                external_plugins: Some(entries),
                ..Default::default()
            })
        })?;
        let list = self.plugin_host.reload_all(cfg.external_plugins).await;
        self.log_hub.info("plugin", "已注册外部插件并重新扫描插件列表");
        Ok(list)
    }

    /// 按 ID 移除外部插件并重载插件列表。
    pub async fn remove_external_plugin(self: &Arc<Self>, plugin_id: &str) -> DaemonResult<()> {
        let _update = self.config_updates.lock().await;
        let (index, entry) = self.plugin_host.external_entry(plugin_id).ok_or_else(|| {
            pinea_plugin_host::error::PluginHostError::NotFound(plugin_id.to_owned())
        })?;
        let cfg = self.edit_config(|cfg| {
            if cfg.external_plugins.get(index) != Some(&entry) {
                return Err(DaemonError::InvalidState(
                    "外部插件配置已变化，请重载后重试".into(),
                ));
            }
            let mut entries = cfg.external_plugins.clone();
            entries.remove(index);
            Ok(ConfigPatch {
                external_plugins: Some(entries),
                ..Default::default()
            })
        })?;
        let _ = self.plugin_host.reload_all(cfg.external_plugins).await;
        self.log_hub
            .info("plugin", format!("已移除外部插件: {plugin_id}"));
        Ok(())
    }

    async fn sync_all_board_endpoints(&self, active_host: &str) {
        let port = self.http_port();
        for meta in self.plugin_host.auto_sync_board_plugins() {
            let Some(path) = meta.endpoint_path.as_deref() else {
                continue;
            };
            let pair = resolve_endpoint_pair(active_host, port, path);
            let Some(primary) = pair.primary.as_deref() else {
                continue;
            };
            match sync_app_endpoints(
                &self.apps,
                &meta.board.app_id,
                primary,
                &pair.fallbacks,
                Some(active_host),
            )
            .await
            {
                Ok(true) => {
                    self.log_hub.info(
                        "device",
                        format!("已同步插件 {} 板端采集地址 -> {primary}", meta.plugin_id),
                    );
                }
                Ok(false) => {}
                Err(err) => {
                    self.log_hub.warn(
                        "device",
                        format!("同步插件 {} 板端地址失败: {err}", meta.plugin_id),
                    );
                }
            }
        }
    }

    fn set_board_summary(&self, summary: BoardConnectionSummary) {
        if let Ok(mut guard) = self.board_summary.write() {
            *guard = summary.clone();
        }
        let _ = self
            .event_tx
            .send(DaemonEvent::DeviceStatusChanged(summary));
    }

    fn transition_state(&self, next: DaemonState, degraded_reason: Option<String>) {
        if let Ok(mut guard) = self.state.write() {
            *guard = next;
        }
        if let Ok(mut reason_guard) = self.degraded_reason.write() {
            *reason_guard = degraded_reason;
        }
        let _ = self
            .event_tx
            .send(DaemonEvent::DaemonStateChanged(self.status_snapshot()));
    }

    fn spawn_mirror_event_forwarder(self: &Arc<Self>) {
        let mut status_rx = self.mirror.subscribe_status();
        let event_tx = self.event_tx.clone();
        let cancel = self.root_cancel.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = cancel.cancelled() => break,
                    res = status_rx.changed() => {
                        if res.is_err() {
                            break;
                        }
                        let st = status_rx.borrow_and_update().clone();
                        let _ = event_tx.send(DaemonEvent::MirrorStateChanged(st));
                    }
                }
            }
        });
    }

    fn write_runtime_meta(&self) -> DaemonResult<()> {
        let meta = DaemonRuntimeMeta {
            pid: std::process::id(),
            http_port: self.http_port(),
            started_at_ms: self.started_at_ms.load(Ordering::Relaxed),
            version: DAEMON_VERSION.to_string(),
        };
        let path = self.paths.state_dir.join(DAEMON_META_FILE_NAME);
        let bytes = serde_json::to_vec_pretty(&meta)?;
        atomic_write_bytes(&path, &bytes)?;
        Ok(())
    }

    fn remove_runtime_meta(&self) {
        let path = self.paths.state_dir.join(DAEMON_META_FILE_NAME);
        if let Ok(raw) = fs::read_to_string(&path) {
            if let Ok(meta) = serde_json::from_str::<DaemonRuntimeMeta>(&raw) {
                if meta.pid != std::process::id() {
                    return;
                }
            }
        }
        let _ = fs::remove_file(path);
    }
}

/// 读取 `<config_dir>/config.yaml`（并可选合并 `config.local.yaml`）；若不存在则自动写入默认配置。
pub fn load_or_bootstrap_config(paths: &AppPaths) -> DaemonResult<PineaConfig> {
    let main_path = paths.config_file();
    let _lock = lock_settings_file(&main_path)?;

    if !main_path.is_file() {
        let default_cfg = PineaConfig::default();
        write_config_locked(paths, &default_cfg)?;
    }

    let base_raw = fs::read_to_string(&main_path).map_err(|source| DaemonError::Io {
        path: main_path.clone(),
        source,
    })?;
    apply_local_config(paths, serde_yaml::from_str(&base_raw)?)
}

fn apply_local_config(
    paths: &AppPaths,
    mut merged_val: serde_yaml::Value,
) -> DaemonResult<PineaConfig> {
    let local_path = paths.local_config_file();

    if local_path.is_file() {
        let local_raw = fs::read_to_string(&local_path).map_err(|source| DaemonError::Io {
            path: local_path.clone(),
            source,
        })?;
        let local_val: serde_yaml::Value = serde_yaml::from_str(&local_raw)?;
        merge_yaml_values(&mut merged_val, local_val);
    }

    let cfg: PineaConfig = serde_yaml::from_value(merged_val)?;
    cfg.validate()?;
    Ok(cfg)
}

/// 将 `PineaConfig` 原子写入 `<config_dir>/config.yaml`（严禁包含明文密码）。
pub fn save_config_file(paths: &AppPaths, config: &PineaConfig) -> DaemonResult<()> {
    let _lock = lock_settings_file(&paths.config_file())?;
    write_config_locked(paths, config)
}

fn write_config_locked(paths: &AppPaths, config: &PineaConfig) -> DaemonResult<()> {
    config.validate()?;
    let yaml_text = serde_yaml::to_string(config)?;
    atomic_write_bytes(&paths.config_file(), yaml_text.as_bytes())?;
    Ok(())
}

fn merge_yaml_values(base: &mut serde_yaml::Value, overlay: serde_yaml::Value) {
    match (base, overlay) {
        (serde_yaml::Value::Mapping(base_map), serde_yaml::Value::Mapping(overlay_map)) => {
            for (k, v) in overlay_map {
                if let Some(existing) = base_map.get_mut(&k) {
                    merge_yaml_values(existing, v);
                } else {
                    base_map.insert(k, v);
                }
            }
        }
        (base_slot, new_val) => {
            if !new_val.is_null() {
                *base_slot = new_val;
            }
        }
    }
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}
