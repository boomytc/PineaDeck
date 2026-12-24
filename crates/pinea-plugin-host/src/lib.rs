//! PineaDeck 插件宿主引擎：
//! - 发现内置 `plugins/` 与 `PineaConfig.external_plugins`；
//! - 持久化并按 `settings_schema` 校验插件配置；
//! - 托管外部进程型插件的启停、日志采集、健康探测与异常隔离；
//! - 支持一键重载并递增 `ui_reload_token` 触发前端热更新动态 ESM 模块；
//! - 提供带 `canonicalize` 防穿越保护的插件静态 UI 资产解析。

pub mod discovery;
pub mod error;
pub mod process;
pub mod settings;
pub mod ui_assets;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, RwLock};

use async_trait::async_trait;
use pinea_protocol::{
    BoardAspectManifest, DaemonEvent, ExternalPluginEntry, LogLevel, PluginHealth,
    PluginLifecycleState, PluginManifest, PluginRuntimeInfo, PluginSource, PluginSummary,
    ServiceAspectManifest, SettingFieldSchema,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::{broadcast, Mutex};
use tokio_util::sync::CancellationToken;

use crate::discovery::{discover_plugins, DiscoveredPlugin};
use crate::error::{PluginHostError, PluginHostResult};
use crate::process::{
    spawn_managed_process, ExternalProcessSpec, ManagedProcessHandle, ProcessStateUpdate,
};
use crate::settings::{load_plugin_settings, save_plugin_settings};
use crate::ui_assets::{resolve_ui_asset_file, ResolvedUiAsset, ResolvedUiLayout};

/// 面向工作台插件总控台的扩展插件运行态视图（与前端 `PluginConsoleItem` 100% 对齐）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PluginConsoleView {
    #[serde(flatten)]
    pub runtime: PluginRuntimeInfo,
    pub description: String,
    pub author: String,
    pub has_board: bool,
    pub has_service: bool,
    pub service_type: Option<String>,
    pub settings_schema: Vec<SettingFieldSchema>,
}

/// 插件板端部署所需元数据快照。
#[derive(Debug, Clone)]
pub struct PluginBoardDeployMeta {
    pub plugin_id: String,
    pub plugin_name: String,
    pub board_dir: PathBuf,
    pub board: BoardAspectManifest,
    pub endpoint_path: Option<String>,
    pub auto_sync_endpoint: bool,
}

/// 插件日志输出接收接口（通常由 `pinea-daemon::LogHub` 实现）。
pub trait PluginLogSink: Send + Sync {
    fn emit(&self, level: LogLevel, source: &str, plugin_id: Option<&str>, message: String);
}

/// 默认无操作日志接收器（用于独立单测）。
#[derive(Debug, Default)]
pub struct NoopLogSink;

impl PluginLogSink for NoopLogSink {
    fn emit(&self, _level: LogLevel, _source: &str, _plugin_id: Option<&str>, _message: String) {}
}

/// 内置服务型插件生命周期与配置热更新桥接器（由 `DaemonRuntime` 注入）。
#[async_trait]
pub trait BuiltinServiceController: Send + Sync {
    async fn start_builtin(&self, plugin_id: &str, kind: &str) -> Result<(), String>;
    async fn stop_builtin(&self, plugin_id: &str, kind: &str) -> Result<(), String>;
    async fn on_settings_changed(&self, plugin_id: &str, settings: &Value);
}

/// 默认无操作内置服务控制器。
#[derive(Debug, Default)]
pub struct NoopBuiltinServiceController;

#[async_trait]
impl BuiltinServiceController for NoopBuiltinServiceController {
    async fn start_builtin(&self, _plugin_id: &str, _kind: &str) -> Result<(), String> {
        Ok(())
    }

    async fn stop_builtin(&self, _plugin_id: &str, _kind: &str) -> Result<(), String> {
        Ok(())
    }

    async fn on_settings_changed(&self, _plugin_id: &str, _settings: &Value) {}
}

/// `PluginHost` 初始化配置。
#[derive(Debug, Clone)]
pub struct PluginHostConfig {
    /// 内置 `plugins/` 根目录（可选，不存在时自动忽略）。
    pub builtin_plugins_dir: Option<PathBuf>,
    /// 持久化应用数据目录（`AppPaths.data_dir`）。
    pub data_dir: PathBuf,
}

#[derive(Debug, Clone)]
struct PluginSlot {
    external_entry: Option<(usize, ExternalPluginEntry)>,
    id: String,
    name: String,
    version: String,
    author: String,
    description: String,
    source: PluginSource,
    enabled: bool,
    lifecycle_state: PluginLifecycleState,
    health: PluginHealth,
    board_installed: bool,
    last_error: Option<String>,
    manifest: Option<PluginManifest>,
    root_dir: Option<PathBuf>,
    ui_layout: Option<ResolvedUiLayout>,
    ui_reload_token: u64,
}

impl PluginSlot {
    fn same_service_as(&self, other: &Self) -> bool {
        let (Some(current), Some(next)) = (&self.manifest, &other.manifest) else {
            return false;
        };
        self.source == other.source
            && self.root_dir == other.root_dir
            && self.external_entry.as_ref().map(|(_, entry)| entry)
                == other.external_entry.as_ref().map(|(_, entry)| entry)
            && current.service == next.service
    }

    fn ui_bundle_url(&self) -> Option<String> {
        let layout = self.ui_layout.as_ref()?;
        Some(format!(
            "/api/plugins/{}/ui/{}?v={}",
            self.id, layout.entry_rel_url, self.ui_reload_token
        ))
    }

    fn external_web_url(&self) -> Option<String> {
        let manifest = self.manifest.as_ref()?;
        if let Some(url) = manifest
            .ui
            .as_ref()
            .and_then(|ui| ui.external_web_url.as_deref())
            .map(str::trim)
            .filter(|u| !u.is_empty())
        {
            return Some(url.to_string());
        }
        if let Some(ServiceAspectManifest::ExternalProcess {
            web_url: Some(url), ..
        }) = &manifest.service
        {
            let trimmed = url.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
        None
    }

    fn to_runtime_info(&self) -> PluginRuntimeInfo {
        PluginRuntimeInfo {
            id: self.id.clone(),
            name: self.name.clone(),
            version: self.version.clone(),
            source: self.source,
            enabled: self.enabled,
            lifecycle_state: self.lifecycle_state,
            health: self.health,
            board_installed: self.board_installed,
            ui_bundle_url: self.ui_bundle_url(),
            external_web_url: self.external_web_url(),
            last_error: self.last_error.clone(),
        }
    }

    fn to_console_view(&self) -> PluginConsoleView {
        let (has_board, has_service, service_type, settings_schema) = match &self.manifest {
            Some(manifest) => {
                let svc_type = match &manifest.service {
                    Some(ServiceAspectManifest::Builtin { .. }) => Some("builtin".to_string()),
                    Some(ServiceAspectManifest::ExternalProcess { .. }) => {
                        Some("external_process".to_string())
                    }
                    None => None,
                };
                (
                    manifest.board.is_some(),
                    manifest.service.is_some(),
                    svc_type,
                    manifest.effective_settings_schema().to_vec(),
                )
            }
            None => (false, false, None, Vec::new()),
        };

        PluginConsoleView {
            runtime: self.to_runtime_info(),
            description: self.description.clone(),
            author: self.author.clone(),
            has_board,
            has_service,
            service_type,
            settings_schema,
        }
    }

    fn to_summary(&self) -> PluginSummary {
        PluginSummary {
            id: self.id.clone(),
            name: self.name.clone(),
            lifecycle_state: self.lifecycle_state,
            health: self.health,
        }
    }
}

/// PineaDeck 统一插件宿主引擎。
pub struct PluginHost {
    config: PluginHostConfig,
    slots: Arc<RwLock<BTreeMap<String, PluginSlot>>>,
    processes: Arc<Mutex<HashMap<String, ManagedProcessHandle>>>,
    external_entries: RwLock<Vec<ExternalPluginEntry>>,
    installed_board_apps: RwLock<HashSet<String>>,
    reload_counter: AtomicU64,
    lifecycle: Mutex<()>,
    settings_updates: Mutex<()>,
    event_tx: broadcast::Sender<DaemonEvent>,
    log_sink: Arc<dyn PluginLogSink>,
    builtin_controller: Arc<dyn BuiltinServiceController>,
    root_cancel: CancellationToken,
}

impl PluginHost {
    /// 创建插件宿主实例。
    pub fn new(
        config: PluginHostConfig,
        event_tx: broadcast::Sender<DaemonEvent>,
        log_sink: Arc<dyn PluginLogSink>,
        builtin_controller: Arc<dyn BuiltinServiceController>,
        root_cancel: CancellationToken,
    ) -> Arc<Self> {
        Arc::new(Self {
            config,
            slots: Arc::new(RwLock::new(BTreeMap::new())),
            processes: Arc::new(Mutex::new(HashMap::new())),
            external_entries: RwLock::new(Vec::new()),
            installed_board_apps: RwLock::new(HashSet::new()),
            reload_counter: AtomicU64::new(1),
            lifecycle: Mutex::new(()),
            settings_updates: Mutex::new(()),
            event_tx,
            log_sink,
            builtin_controller,
            root_cancel,
        })
    }

    /// 扫描内置与外部插件并更新插件注册表（单插件损坏绝不崩溃宿主）。
    pub async fn reload_all(
        self: &Arc<Self>,
        external_entries: Vec<ExternalPluginEntry>,
    ) -> Vec<PluginConsoleView> {
        let _lifecycle = self.lifecycle.lock().await;
        self.reload_locked(external_entries).await
    }

    async fn reload_locked(
        &self,
        external_entries: Vec<ExternalPluginEntry>,
    ) -> Vec<PluginConsoleView> {
        if let Ok(mut ext_guard) = self.external_entries.write() {
            *ext_guard = external_entries.clone();
        }

        let token = self.reload_counter.fetch_add(1, Ordering::Relaxed) + 1;
        let discovered = discover_plugins(
            self.config.builtin_plugins_dir.as_deref(),
            &external_entries,
        );
        let installed_apps = self
            .installed_board_apps
            .read()
            .map(|g| g.clone())
            .unwrap_or_default();

        let mut next_map = BTreeMap::new();
        let mut entries = external_entries.into_iter().enumerate();
        for item in discovered {
            match item {
                DiscoveredPlugin::Valid(valid) => {
                    let id = valid.manifest.id.clone();
                    let board_installed = valid
                        .manifest
                        .board
                        .as_ref()
                        .is_some_and(|b| installed_apps.contains(&b.app_id));

                    let slot = PluginSlot {
                        id: id.clone(),
                        name: valid.manifest.name.clone(),
                        version: valid.manifest.version.clone(),
                        author: valid.manifest.author.clone(),
                        description: valid.manifest.description.clone(),
                        external_entry: if valid.source == PluginSource::External {
                            entries.next()
                        } else {
                            None
                        },
                        source: valid.source,
                        enabled: true,
                        lifecycle_state: PluginLifecycleState::Stopped,
                        health: PluginHealth::Unknown,
                        board_installed,
                        last_error: None,
                        manifest: Some(valid.manifest),
                        root_dir: Some(valid.root_dir),
                        ui_layout: valid.ui_layout,
                        ui_reload_token: token,
                    };
                    next_map.insert(id, slot);
                }
                DiscoveredPlugin::Broken(broken) => {
                    self.log_sink.emit(
                        LogLevel::Error,
                        "plugin",
                        Some(&broken.id),
                        format!("插件加载隔离: {}", broken.error),
                    );
                    let slot = PluginSlot {
                        id: broken.id.clone(),
                        name: broken.name,
                        version: "0.0.0".to_string(),
                        author: String::new(),
                        description: String::new(),
                        external_entry: if broken.source == PluginSource::External {
                            entries.next()
                        } else {
                            None
                        },
                        source: broken.source,
                        enabled: false,
                        lifecycle_state: PluginLifecycleState::Error,
                        health: PluginHealth::Unhealthy,
                        board_installed: false,
                        last_error: Some(broken.error),
                        manifest: None,
                        root_dir: broken.root_dir,
                        ui_layout: None,
                        ui_reload_token: token,
                    };
                    next_map.insert(broken.id, slot);
                }
            }
        }

        // 同一个 ID 可能在移除重名插件后由不同目录接管。
        let retained: HashSet<String> = self
            .slots
            .read()
            .map(|slots| {
                next_map
                    .iter()
                    .filter_map(|(id, next)| {
                        slots
                            .get(id)
                            .filter(|old| old.same_service_as(next))
                            .map(|_| id.clone())
                    })
                    .collect()
            })
            .unwrap_or_default();
        let removed_handles: Vec<(String, ManagedProcessHandle)> = {
            let mut proc_guard = self.processes.lock().await;
            let to_remove: Vec<String> = proc_guard
                .keys()
                .filter(|id| !retained.contains(*id))
                .cloned()
                .collect();
            to_remove
                .into_iter()
                .filter_map(|id| proc_guard.remove(&id).map(|h| (id, h)))
                .collect()
        };
        for (removed_id, handle) in removed_handles {
            self.log_sink.emit(
                LogLevel::Info,
                "plugin",
                Some(&removed_id),
                "插件已移除或服务定义已变化，正在停止原托管进程".to_string(),
            );
            handle.stop().await;
        }

        // 进程退出回调可能在等待旧进程回收期间到达，交换注册表时再读取最新状态。
        let views: Vec<_> = {
            let mut slots = self.slots.write().unwrap_or_else(|e| e.into_inner());
            for id in retained {
                let (Some(old), Some(next)) = (slots.get(&id), next_map.get_mut(&id)) else {
                    continue;
                };
                if matches!(
                    old.lifecycle_state,
                    PluginLifecycleState::Running | PluginLifecycleState::Degraded
                ) {
                    next.lifecycle_state = old.lifecycle_state;
                    next.health = old.health;
                    next.last_error = old.last_error.clone();
                }
            }
            *slots = next_map;
            slots.values().map(PluginSlot::to_console_view).collect()
        };

        for view in &views {
            let _ = self
                .event_tx
                .send(DaemonEvent::PluginStateChanged(view.runtime.clone()));
        }

        views
    }

    /// 重载单个插件（刷新其静态资产布局并递增 `ui_reload_token` 触发前端热更新）。
    pub async fn reload_plugin(
        self: &Arc<Self>,
        plugin_id: &str,
    ) -> PluginHostResult<PluginConsoleView> {
        let _lifecycle = self.lifecycle.lock().await;
        let external = self
            .external_entries
            .read()
            .map(|g| g.clone())
            .unwrap_or_default();
        self.reload_locked(external).await;
        self.get_plugin_view(plugin_id)
    }

    /// 自动启动所有内置服务与声明了 `auto_start = true` 的外部进程插件。
    pub async fn start_auto_start_plugins(self: &Arc<Self>) {
        let _lifecycle = self.lifecycle.lock().await;
        let candidates: Vec<(String, bool)> = self
            .slots
            .read()
            .map(|map| {
                map.values()
                    .filter_map(|slot| {
                        let manifest = slot.manifest.as_ref()?;
                        match &manifest.service {
                            Some(ServiceAspectManifest::Builtin { .. }) => {
                                Some((slot.id.clone(), true))
                            }
                            Some(ServiceAspectManifest::ExternalProcess {
                                auto_start: true,
                                ..
                            }) => Some((slot.id.clone(), true)),
                            _ => None,
                        }
                    })
                    .collect()
            })
            .unwrap_or_default();

        for (plugin_id, _) in candidates {
            if let Err(err) = self.start_plugin_locked(&plugin_id).await {
                self.log_sink.emit(
                    LogLevel::Error,
                    "plugin",
                    Some(&plugin_id),
                    format!("自动启动插件失败: {err}"),
                );
            }
        }
    }

    /// 使用发现时的原始条目定位损坏、重名或失去目录的插件。
    pub fn external_entry(&self, id: &str) -> Option<(usize, ExternalPluginEntry)> {
        self.slots.read().ok()?.get(id)?.external_entry.clone()
    }

    /// 列出全部插件的控制台完整视图。
    pub fn list_plugins(&self) -> Vec<PluginConsoleView> {
        self.slots
            .read()
            .map(|map| map.values().map(PluginSlot::to_console_view).collect())
            .unwrap_or_default()
    }

    /// 列出用于 `DaemonStatusSnapshot.running_plugins` 的精简摘要列表。
    pub fn list_summaries(&self) -> Vec<PluginSummary> {
        self.slots
            .read()
            .map(|map| map.values().map(PluginSlot::to_summary).collect())
            .unwrap_or_default()
    }

    /// 查询单个插件的控制台完整视图。
    pub fn get_plugin_view(&self, plugin_id: &str) -> PluginHostResult<PluginConsoleView> {
        let guard = self.slots.read().map_err(|_| {
            PluginHostError::InvalidOperation("插件注册表锁已损坏".to_string())
        })?;
        guard
            .get(plugin_id)
            .map(PluginSlot::to_console_view)
            .ok_or_else(|| PluginHostError::NotFound(format!("未找到插件: {plugin_id}")))
    }

    /// 更新板端已安装应用 ID 集合并同步各插件的 `board_installed` 标记。
    pub fn update_installed_board_apps(&self, app_ids: HashSet<String>) {
        if let Ok(mut guard) = self.installed_board_apps.write() {
            *guard = app_ids.clone();
        }
        let mut changed = Vec::new();
        if let Ok(mut slots) = self.slots.write() {
            for slot in slots.values_mut() {
                let installed = slot
                    .manifest
                    .as_ref()
                    .and_then(|m| m.board.as_ref())
                    .is_some_and(|b| app_ids.contains(&b.app_id));
                if slot.board_installed != installed {
                    slot.board_installed = installed;
                    changed.push(slot.to_runtime_info());
                }
            }
        }
        for info in changed {
            let _ = self.event_tx.send(DaemonEvent::PluginStateChanged(info));
        }
    }

    /// 获取指定插件的板端部署元信息。
    pub fn board_deploy_meta(&self, plugin_id: &str) -> PluginHostResult<PluginBoardDeployMeta> {
        let guard = self.slots.read().map_err(|_| {
            PluginHostError::InvalidOperation("插件注册表锁已损坏".to_string())
        })?;
        let slot = guard
            .get(plugin_id)
            .ok_or_else(|| PluginHostError::NotFound(format!("未找到插件: {plugin_id}")))?;
        let manifest = slot.manifest.as_ref().ok_or_else(|| {
            PluginHostError::InvalidOperation(format!("插件 {plugin_id} 清单已损坏，无法部署"))
        })?;
        let board = manifest.board.clone().ok_or_else(|| {
            PluginHostError::InvalidOperation(format!("插件 {plugin_id} 未声明 board 板端切面"))
        })?;
        let root = slot.root_dir.as_ref().ok_or_else(|| {
            PluginHostError::InvalidOperation(format!("插件 {plugin_id} 缺少根目录"))
        })?;
        let (endpoint_path, auto_sync_endpoint) = match &manifest.service {
            Some(ServiceAspectManifest::Builtin {
                endpoint_path,
                auto_sync_endpoint,
                ..
            }) => (endpoint_path.clone(), *auto_sync_endpoint),
            _ => (None, false),
        };

        Ok(PluginBoardDeployMeta {
            plugin_id: slot.id.clone(),
            plugin_name: slot.name.clone(),
            board_dir: root.join(&board.dir),
            board,
            endpoint_path,
            auto_sync_endpoint,
        })
    }

    /// 列出所有启用了 `auto_sync_endpoint` 且具有板端切面的插件元数据。
    pub fn auto_sync_board_plugins(&self) -> Vec<PluginBoardDeployMeta> {
        let ids: Vec<String> = self
            .slots
            .read()
            .map(|m| m.keys().cloned().collect())
            .unwrap_or_default();
        ids.into_iter()
            .filter_map(|id| self.board_deploy_meta(&id).ok())
            .filter(|meta| meta.auto_sync_endpoint && meta.endpoint_path.is_some())
            .collect()
    }

    /// 启动指定插件服务（支持内置服务与外部进程托管服务）。
    pub async fn start_plugin(
        self: &Arc<Self>,
        plugin_id: &str,
    ) -> PluginHostResult<PluginConsoleView> {
        let _lifecycle = self.lifecycle.lock().await;
        self.start_plugin_locked(plugin_id).await
    }

    async fn start_plugin_locked(
        self: &Arc<Self>,
        plugin_id: &str,
    ) -> PluginHostResult<PluginConsoleView> {
        let (service, root_dir) = {
            let guard = self.slots.read().map_err(|_| {
                PluginHostError::InvalidOperation("插件注册表锁已损坏".to_string())
            })?;
            let slot = guard
                .get(plugin_id)
                .ok_or_else(|| PluginHostError::NotFound(format!("未找到插件: {plugin_id}")))?;
            let manifest = slot.manifest.as_ref().ok_or_else(|| {
                PluginHostError::InvalidOperation(format!("插件 {plugin_id} 状态异常，无法启动"))
            })?;
            let service = manifest.service.clone().ok_or_else(|| {
                PluginHostError::InvalidOperation(format!("插件 {plugin_id} 不包含主机服务切面"))
            })?;
            let root = slot
                .root_dir
                .clone()
                .unwrap_or_else(|| PathBuf::from("."));
            (service, root)
        };

        match service {
            ServiceAspectManifest::Builtin { kind, .. } => {
                self.update_slot_state(
                    plugin_id,
                    PluginLifecycleState::Starting,
                    PluginHealth::Unknown,
                    None,
                );
                if let Err(err) = self.builtin_controller.start_builtin(plugin_id, &kind).await {
                    self.update_slot_state(
                        plugin_id,
                        PluginLifecycleState::Error,
                        PluginHealth::Unhealthy,
                        Some(err.clone()),
                    );
                    return Err(PluginHostError::Process {
                        plugin_id: plugin_id.to_string(),
                        detail: err,
                    });
                }
                if let Ok(settings) = self.get_settings(plugin_id) {
                    self.builtin_controller
                        .on_settings_changed(plugin_id, &settings)
                        .await;
                }
                self.update_slot_state(
                    plugin_id,
                    PluginLifecycleState::Running,
                    PluginHealth::Healthy,
                    None,
                );
            }
            ServiceAspectManifest::ExternalProcess {
                command,
                cwd,
                env,
                health_url,
                stop_timeout_ms,
                ..
            } => {
                {
                    let mut procs = self.processes.lock().await;
                    if let Some(existing) = procs.get(plugin_id) {
                        if existing.is_running() {
                            return self.get_plugin_view(plugin_id);
                        }
                    }
                    procs.remove(plugin_id);
                }

                self.update_slot_state(
                    plugin_id,
                    PluginLifecycleState::Starting,
                    PluginHealth::Unknown,
                    None,
                );

                let spec = ExternalProcessSpec {
                    plugin_id: plugin_id.to_string(),
                    command,
                    cwd,
                    plugin_root: root_dir,
                    env,
                    health_url: health_url.clone(),
                    stop_timeout_ms,
                };

                let host_weak = Arc::downgrade(self);
                let handle = spawn_managed_process(
                    spec,
                    self.root_cancel.clone(),
                    Arc::clone(&self.log_sink),
                    move |update: ProcessStateUpdate| {
                        if let Some(host) = host_weak.upgrade() {
                            host.update_slot_state(
                                &update.plugin_id,
                                update.lifecycle_state,
                                update.health,
                                update.last_error,
                            );
                        }
                    },
                );

                match handle {
                    Ok(managed) => {
                        let mut procs = self.processes.lock().await;
                        procs.insert(plugin_id.to_string(), managed);
                        drop(procs);

                        let initial_health = if health_url.is_some() {
                            PluginHealth::Unknown
                        } else {
                            PluginHealth::Healthy
                        };
                        self.transition_slot_if(
                            plugin_id,
                            PluginLifecycleState::Starting,
                            PluginLifecycleState::Running,
                            initial_health,
                            None,
                        );
                    }
                    Err(err) => {
                        self.update_slot_state(
                            plugin_id,
                            PluginLifecycleState::Error,
                            PluginHealth::Unhealthy,
                            Some(err.to_string()),
                        );
                        return Err(err);
                    }
                }
            }
        }

        self.get_plugin_view(plugin_id)
    }

    /// 优雅停止指定插件服务。
    pub async fn stop_plugin(
        self: &Arc<Self>,
        plugin_id: &str,
    ) -> PluginHostResult<PluginConsoleView> {
        let _lifecycle = self.lifecycle.lock().await;
        self.stop_plugin_locked(plugin_id).await
    }

    async fn stop_plugin_locked(
        self: &Arc<Self>,
        plugin_id: &str,
    ) -> PluginHostResult<PluginConsoleView> {
        let service = {
            let guard = self.slots.read().map_err(|_| {
                PluginHostError::InvalidOperation("插件注册表锁已损坏".to_string())
            })?;
            let slot = guard
                .get(plugin_id)
                .ok_or_else(|| PluginHostError::NotFound(format!("未找到插件: {plugin_id}")))?;
            slot.manifest.as_ref().and_then(|m| m.service.clone())
        };

        self.update_slot_state(
            plugin_id,
            PluginLifecycleState::Stopping,
            PluginHealth::Unknown,
            None,
        );

        match service {
            Some(ServiceAspectManifest::Builtin { kind, .. }) => {
                if let Err(err) = self.builtin_controller.stop_builtin(plugin_id, &kind).await {
                    self.update_slot_state(
                        plugin_id,
                        PluginLifecycleState::Error,
                        PluginHealth::Unhealthy,
                        Some(err.clone()),
                    );
                    return Err(PluginHostError::Process {
                        plugin_id: plugin_id.to_string(),
                        detail: err,
                    });
                }
                self.update_slot_state(
                    plugin_id,
                    PluginLifecycleState::Stopped,
                    PluginHealth::Unknown,
                    None,
                );
            }
            Some(ServiceAspectManifest::ExternalProcess { .. }) | None => {
                let maybe_handle = {
                    let mut procs = self.processes.lock().await;
                    procs.remove(plugin_id)
                };
                if let Some(handle) = maybe_handle {
                    handle.stop().await;
                }
                self.update_slot_state(
                    plugin_id,
                    PluginLifecycleState::Stopped,
                    PluginHealth::Unknown,
                    None,
                );
            }
        }

        self.get_plugin_view(plugin_id)
    }

    /// 重启指定插件服务。
    pub async fn restart_plugin(
        self: &Arc<Self>,
        plugin_id: &str,
    ) -> PluginHostResult<PluginConsoleView> {
        let _lifecycle = self.lifecycle.lock().await;
        self.stop_plugin_locked(plugin_id).await?;
        self.start_plugin_locked(plugin_id).await
    }

    /// 优雅停止全部托管中的插件进程（供 Daemon 停机回收）。
    pub async fn stop_all(self: &Arc<Self>) {
        let _lifecycle = self.lifecycle.lock().await;
        let handles: Vec<(String, ManagedProcessHandle)> = {
            let mut procs = self.processes.lock().await;
            procs.drain().collect()
        };
        for (id, handle) in handles {
            handle.stop().await;
            self.update_slot_state(
                &id,
                PluginLifecycleState::Stopped,
                PluginHealth::Unknown,
                None,
            );
        }

        let builtin_ids: Vec<(String, String)> = self
            .slots
            .read()
            .map(|map| {
                map.values()
                    .filter_map(|slot| {
                        if let Some(ServiceAspectManifest::Builtin { kind, .. }) =
                            slot.manifest.as_ref().and_then(|m| m.service.as_ref())
                        {
                            Some((slot.id.clone(), kind.clone()))
                        } else {
                            None
                        }
                    })
                    .collect()
            })
            .unwrap_or_default();

        for (id, kind) in builtin_ids {
            let _ = self.builtin_controller.stop_builtin(&id, &kind).await;
            self.update_slot_state(
                &id,
                PluginLifecycleState::Stopped,
                PluginHealth::Unknown,
                None,
            );
        }
    }

    /// 读取插件持久化配置（自动合并 `settings_schema` 默认值）。
    pub fn get_settings(&self, plugin_id: &str) -> PluginHostResult<Value> {
        let schema = self.settings_schema_for(plugin_id)?;
        load_plugin_settings(&self.config.data_dir, plugin_id, &schema)
    }

    /// 校验并原子保存插件配置，同时通知内置服务控制器热更新。
    pub async fn save_settings(&self, plugin_id: &str, patch: &Value) -> PluginHostResult<Value> {
        let schema = self.settings_schema_for(plugin_id)?;
        let _update = self.settings_updates.lock().await;
        let saved = save_plugin_settings(&self.config.data_dir, plugin_id, &schema, patch)?;
        self.builtin_controller
            .on_settings_changed(plugin_id, &saved)
            .await;
        self.log_sink.emit(
            LogLevel::Info,
            "plugin",
            Some(plugin_id),
            "插件配置已更新并落盘".to_string(),
        );
        Ok(saved)
    }

    /// 解析插件静态 UI 资产文件（带 `canonicalize` 防路径穿越保护）。
    pub fn resolve_ui_asset(
        &self,
        plugin_id: &str,
        rel_path: &str,
    ) -> PluginHostResult<ResolvedUiAsset> {
        let asset_root = {
            let guard = self.slots.read().map_err(|_| {
                PluginHostError::InvalidOperation("插件注册表锁已损坏".to_string())
            })?;
            let slot = guard
                .get(plugin_id)
                .ok_or_else(|| PluginHostError::NotFound(format!("未找到插件: {plugin_id}")))?;
            slot.ui_layout
                .as_ref()
                .map(|layout| layout.asset_root.clone())
                .ok_or_else(|| {
                    PluginHostError::NotFound(format!("插件 {plugin_id} 未提供动态 UI 资产"))
                })?
        };

        resolve_ui_asset_file(&asset_root, rel_path)
    }

    /// 返回当前数据目录路径。
    pub fn data_dir(&self) -> &Path {
        &self.config.data_dir
    }

    fn settings_schema_for(&self, plugin_id: &str) -> PluginHostResult<Vec<SettingFieldSchema>> {
        let guard = self.slots.read().map_err(|_| {
            PluginHostError::InvalidOperation("插件注册表锁已损坏".to_string())
        })?;
        let slot = guard
            .get(plugin_id)
            .ok_or_else(|| PluginHostError::NotFound(format!("未找到插件: {plugin_id}")))?;
        Ok(slot
            .manifest
            .as_ref()
            .map(|m| m.effective_settings_schema().to_vec())
            .unwrap_or_default())
    }

    fn update_slot_state(
        &self,
        plugin_id: &str,
        lifecycle_state: PluginLifecycleState,
        health: PluginHealth,
        last_error: Option<String>,
    ) {
        let maybe_info = self
            .slots
            .write()
            .ok()
            .and_then(|mut guard| {
                let slot = guard.get_mut(plugin_id)?;
                slot.lifecycle_state = lifecycle_state;
                slot.health = health;
                slot.last_error = last_error;
                Some(slot.to_runtime_info())
            });
        if let Some(info) = maybe_info {
            let _ = self.event_tx.send(DaemonEvent::PluginStateChanged(info));
        }
    }

    /// 仅当槽位当前仍处于 `expected_state` 时推进状态，避免覆盖子进程秒退后已写入的 `Error`/`Degraded`/`Stopped`。
    fn transition_slot_if(
        &self,
        plugin_id: &str,
        expected_state: PluginLifecycleState,
        next_state: PluginLifecycleState,
        health: PluginHealth,
        last_error: Option<String>,
    ) {
        let maybe_info = self
            .slots
            .write()
            .ok()
            .and_then(|mut guard| {
                let slot = guard.get_mut(plugin_id)?;
                if slot.lifecycle_state != expected_state {
                    return None;
                }
                slot.lifecycle_state = next_state;
                slot.health = health;
                slot.last_error = last_error;
                Some(slot.to_runtime_info())
            });
        if let Some(info) = maybe_info {
            let _ = self.event_tx.send(DaemonEvent::PluginStateChanged(info));
        }
    }
}
