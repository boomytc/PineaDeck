//! 松果 CAM（MaixCAM2 / AX630C）应用管控、图标增量缓存、桌面排序读写与健康监测。
//!
//! 关键硬件铁律：
//! - 严禁调用 `app.switch_app("launcher")` 返回桌面（会触发板端 code 127 报错弹窗）；
//!   返回桌面必须清理残留退出消息并向非 `launcher` 前台应用发送 `SIGINT` 优雅退出；
//! - 严禁卸载受保护或预装应用（强制结合 `pinea_protocol::is_protected_app` 双重校验）；
//! - 桌面排序写回必须原子替换（临时文件 + `fsync` + `os.replace`）并执行 `os.sync()`。

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::Duration;

use flate2::read::GzDecoder;
use pinea_protocol::{is_protected_app, AppPaths, BoardAppInfo, DeviceConfig};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tar::Archive;

use crate::endpoints::is_usb_host;
use crate::error::{DeviceError, DeviceResult};
use crate::ssh::{shell_quote, validate_app_id, ExecOptions, SshClient};

/// 单个板端应用图标允许缓存的最大字节数（2 MiB）。
pub const MAX_ICON_FILE_BYTES: usize = 2 * 1024 * 1024;

/// 远端板端安全电源操作类型。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PowerAction {
    /// 安全关机（先 `os.sync()` 落盘）。
    Poweroff,
    /// 安全重启（先 `os.sync()` 落盘）。
    Reboot,
}

impl PowerAction {
    fn as_shell_cmd(self) -> &'static str {
        match self {
            Self::Poweroff => "poweroff",
            Self::Reboot => "reboot",
        }
    }
}

/// 板端应用图标元数据指纹。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IconStatEntry {
    /// 相对于应用根目录的 POSIX 图标路径（已防穿越校验）。
    pub rel_path: String,
    /// 图标扩展名（小写，如 `.png`、`.json`）。
    pub ext: String,
    /// 板端指纹签名（`mtime_ns:size`）。
    pub version_sig: String,
}

/// 缓存命中或同步拉取后的应用图标内容。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CachedIcon {
    pub bytes: Vec<u8>,
    pub media_type: &'static str,
    pub etag: String,
    pub cache_path: PathBuf,
}

/// 板端应用列表完整快照。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BoardAppsSnapshot {
    pub active_host: String,
    pub foreground_app: String,
    pub apps: Vec<BoardAppInfo>,
    pub desktop_order: Vec<String>,
    pub saved_order: Vec<String>,
    pub order_drifted: bool,
    #[serde(skip)]
    pub icon_stats: HashMap<String, IconStatEntry>,
}

/// 桌面排序读取结果。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DesktopOrderSnapshot {
    pub active_host: String,
    pub desktop_order: Vec<String>,
    pub saved_order: Vec<String>,
    pub order_drifted: bool,
}

/// 桌面排序写回或恢复结果。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReorderOutcome {
    pub active_host: String,
    pub applied_order: Vec<String>,
    pub foreground_app: String,
    pub launcher_reloaded: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct IconManifestFile {
    icons: HashMap<String, IconManifestEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct IconManifestEntry {
    rel: String,
    ext: String,
    version_sig: String,
    sha256: String,
    file: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SavedOrderFile {
    version: u32,
    order: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct RemoteReorderResponse {
    #[serde(default)]
    applied_order: Vec<String>,
    #[serde(default)]
    foreground_app: String,
    #[serde(default)]
    launcher_reloaded: bool,
}

/// 松果 CAM 应用管理器（封装列表、图标增量缓存、拉起/返回桌面、安全卸载与桌面排序）。
pub struct BoardAppsManager {
    ssh: SshClient,
    icon_cache_dir: PathBuf,
    saved_order_path: PathBuf,
    icon_index: Arc<RwLock<HashMap<String, IconStatEntry>>>,
}

impl BoardAppsManager {
    /// 使用 `SshClient` 与跨平台标准目录 `AppPaths` 创建应用管理器。
    ///
    /// 图标缓存目录统一复用 `paths.icon_cache_dir()`（`<cache_dir>/board_icons`），
    /// 本地桌面顺序续保文件落在 `paths.state_dir/board_order.json`。
    pub fn new(ssh: SshClient, paths: &AppPaths) -> Self {
        Self {
            ssh,
            icon_cache_dir: paths.icon_cache_dir(),
            saved_order_path: paths.state_dir.join("board_order.json"),
            icon_index: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    /// 返回底层 SSH 客户端引用。
    pub fn ssh_client(&self) -> &SshClient {
        &self.ssh
    }

    /// 返回当前图标缓存目录路径。
    pub fn icon_cache_dir(&self) -> &Path {
        &self.icon_cache_dir
    }

    /// 返回本地保存的桌面顺序文件路径。
    pub fn saved_order_path(&self) -> &Path {
        &self.saved_order_path
    }

    /// 列出板端全部应用（含 running、版本、作者、受保护标记与桌面顺序）。
    pub async fn list_apps(&self) -> DeviceResult<BoardAppsSnapshot> {
        let cfg = self.ssh.device_config();
        let probe_cmd = build_apps_probe_script(&cfg.apps_dir);
        let out = self.ssh.exec(&probe_cmd, ExecOptions::default(), None).await?;
        let text = out.stdout_lossy();
        let sections = split_probe_sections(&text);

        let foreground_app =
            parse_foreground_app(sections.get("FG").map(String::as_str).unwrap_or(""));
        let raw_app_info = sections.get("APPINFO").map(String::as_str).unwrap_or("");
        let icon_stats = sections
            .get("ICONSTAT")
            .map(|raw| parse_icon_stats(raw))
            .unwrap_or_default();

        let apps = parse_app_info(raw_app_info, &foreground_app, &cfg, Some(&icon_stats))?;
        let desktop_order = extract_desktop_order(raw_app_info);
        let saved_order = self.load_saved_order();
        let order_drifted = if !saved_order.is_empty() && !desktop_order.is_empty() {
            let expected = merge_desktop_order(&desktop_order, &saved_order);
            desktop_order != expected
        } else {
            false
        };

        if let Ok(mut guard) = self.icon_index.write() {
            *guard = icon_stats.clone();
        }

        Ok(BoardAppsSnapshot {
            active_host: out.host,
            foreground_app,
            apps,
            desktop_order,
            saved_order,
            order_drifted,
            icon_stats,
        })
    }

    /// 读取应用图标（按哈希指纹优先命中 `AppPaths.cache_dir/icons/` 磁盘缓存，缺失或过期时批量增量拉取）。
    pub async fn get_app_icon(&self, app_id: &str) -> DeviceResult<CachedIcon> {
        let clean_id = validate_app_id(app_id)?;
        let manifest = self.load_icon_manifest();
        let desired_opt = self
            .icon_index
            .read()
            .ok()
            .and_then(|guard| guard.get(&clean_id).cloned());

        if let Some(cached) = self.try_read_cached_icon(manifest.icons.get(&clean_id)) {
            let up_to_date = match &desired_opt {
                None => true,
                Some(desired) => {
                    desired.version_sig.is_empty()
                        || manifest
                            .icons
                            .get(&clean_id)
                            .is_some_and(|entry| entry.version_sig == desired.version_sig)
                }
            };
            if up_to_date {
                return Ok(cached);
            }
        }

        if desired_opt.is_none() {
            if let Err(err) = self.list_apps().await {
                if let Some(cached) = self.try_read_cached_icon(manifest.icons.get(&clean_id)) {
                    return Ok(cached);
                }
                return Err(err);
            }
        }

        let index_snapshot = self
            .icon_index
            .read()
            .map(|guard| guard.clone())
            .unwrap_or_default();
        let mut manifest = self.load_icon_manifest();
        let Some(desired) = index_snapshot.get(&clean_id) else {
            if let Some(cached) = self.try_read_cached_icon(manifest.icons.get(&clean_id)) {
                return Ok(cached);
            }
            return Err(DeviceError::NotFound(format!("应用未配置图标: {clean_id}")));
        };

        if let Some(cached) = self.try_read_cached_icon(manifest.icons.get(&clean_id)) {
            if desired.version_sig.is_empty()
                || manifest
                    .icons
                    .get(&clean_id)
                    .is_some_and(|entry| entry.version_sig == desired.version_sig)
            {
                return Ok(cached);
            }
        }

        match self
            .sync_missing_icons(&index_snapshot, &mut manifest, &clean_id)
            .await
        {
            Ok(()) => {}
            Err(err) => {
                if let Some(cached) = self.try_read_cached_icon(manifest.icons.get(&clean_id)) {
                    return Ok(cached);
                }
                return Err(err);
            }
        }

        self.try_read_cached_icon(manifest.icons.get(&clean_id))
            .ok_or_else(|| DeviceError::NotFound(format!("板端未找到应用图标文件: {clean_id}")))
    }

    /// 失效指定应用的本地图标缓存（部署更新后清空版本指纹，卸载后连同文件一并清理）。
    pub fn invalidate_cached_icons(&self, app_ids: &[String], remove_files: bool) {
        if app_ids.is_empty() {
            return;
        }
        if let Ok(mut guard) = self.icon_index.write() {
            for app_id in app_ids {
                guard.remove(app_id);
            }
        }
        let mut manifest = self.load_icon_manifest();
        let mut changed = false;
        for app_id in app_ids {
            if remove_files {
                if let Some(entry) = manifest.icons.remove(app_id) {
                    if is_safe_cache_filename(&entry.file) {
                        let path = self.icon_cache_dir.join(&entry.file);
                        let _ = fs::remove_file(path);
                    }
                    changed = true;
                }
            } else if let Some(entry) = manifest.icons.get_mut(app_id) {
                entry.version_sig.clear();
                changed = true;
            }
        }
        if changed {
            let _ = self.save_icon_manifest(&manifest);
        }
    }

    /// 拉起指定板端应用。
    pub async fn launch_app(
        &self,
        app_id: &str,
        preferred_host: Option<&str>,
    ) -> DeviceResult<String> {
        let clean_id = validate_app_id(app_id)?;
        let cfg = self.ssh.device_config();
        let cmd = build_stop_foreground_script(&cfg.apps_dir, Some(&clean_id));
        let out = self
            .ssh
            .exec(&cmd, ExecOptions::default(), preferred_host)
            .await?;
        Ok(out.host)
    }

    /// 优雅停止当前前台非桌面应用并返回 `launcher` 桌面（严禁调用 `switch_app("launcher")`）。
    pub async fn stop_foreground_app(&self, preferred_host: Option<&str>) -> DeviceResult<String> {
        let cfg = self.ssh.device_config();
        let cmd = build_stop_foreground_script(&cfg.apps_dir, None);
        let out = self
            .ssh
            .exec(&cmd, ExecOptions::default(), preferred_host)
            .await?;
        Ok(out.host)
    }

    /// 卸载指定自建应用（双重硬拒绝保护受保护/预装应用）。
    pub async fn uninstall_app(&self, app_id: &str) -> DeviceResult<String> {
        let clean_id = validate_app_id(app_id)?;
        let cfg = self.ssh.device_config();

        // 第一层：离线静态拦截，即使板端离线也绝不允许删除受保护系统应用。
        if is_app_protected_for_removal(&clean_id, "", &cfg) {
            return Err(DeviceError::ProtectedApp {
                app_id: clean_id,
                reason: "命中受保护系统/预装应用规则".to_string(),
            });
        }

        // 第二层：读取板端应用真实作者并校验应用存在性。
        let snapshot = self.list_apps().await?;
        let target_app = snapshot
            .apps
            .iter()
            .find(|item| item.id == clean_id)
            .ok_or_else(|| DeviceError::NotFound(format!("板端未找到应用: {clean_id}")))?;

        if target_app.protected || is_app_protected_for_removal(&clean_id, &target_app.author, &cfg)
        {
            return Err(DeviceError::ProtectedApp {
                app_id: clean_id,
                reason: format!("预装作者或系统应用受保护（author={}）", target_app.author),
            });
        }

        let active_host = snapshot.active_host.clone();
        if snapshot.foreground_app == clean_id {
            let stop_cmd = build_stop_foreground_script(&cfg.apps_dir, None);
            self.ssh
                .exec(&stop_cmd, ExecOptions::default(), Some(&active_host))
                .await?;
        }

        let apps_dir = cfg.apps_dir.trim_end_matches('/');
        let target_path = format!("{apps_dir}/{clean_id}");
        let apps_dir_quoted = shell_quote(apps_dir);
        let remote_cmd = format!(
            "set -eu; rm -rf {target}; if [ -f {apps}/gen_app_info.py ]; then python3 {apps}/gen_app_info.py; fi; python3 -c 'import os; os.sync()' 2>/dev/null || sync",
            target = shell_quote(&target_path),
            apps = apps_dir_quoted,
        );
        self.ssh
            .exec(&remote_cmd, ExecOptions::default(), Some(&active_host))
            .await?;

        self.invalidate_cached_icons(std::slice::from_ref(&clean_id), true);
        self.prune_saved_order(std::slice::from_ref(&clean_id));
        let _ = self
            .reapply_saved_order_if_needed(Some(&active_host), true)
            .await;

        Ok(active_host)
    }

    /// 读取板端当前桌面图标排序与本地续保排序状态。
    pub async fn read_desktop_order(&self) -> DeviceResult<DesktopOrderSnapshot> {
        let snapshot = self.list_apps().await?;
        Ok(DesktopOrderSnapshot {
            active_host: snapshot.active_host,
            desktop_order: snapshot.desktop_order,
            saved_order: snapshot.saved_order,
            order_drifted: snapshot.order_drifted,
        })
    }

    /// 原子保存桌面图标排序到板端 `/maixapp/apps/app.info`（带 `os.sync()`）并持久化本地续保记忆。
    pub async fn save_desktop_order(
        &self,
        order: &[String],
        reload_launcher: bool,
        preferred_host: Option<&str>,
    ) -> DeviceResult<ReorderOutcome> {
        let clean_order = normalize_app_order(order)?;
        if clean_order.is_empty() {
            return Err(DeviceError::InvalidArgument(
                "应用顺序列表不能为空".to_string(),
            ));
        }

        let payload = serde_json::json!({
            "order": clean_order,
            "reload_launcher_if_fg": reload_launcher,
        });
        let cfg = self.ssh.device_config();
        let remote_cmd = build_reorder_app_info_script(&cfg.apps_dir);
        let out = self
            .ssh
            .exec(
                &remote_cmd,
                ExecOptions {
                    stdin: Some(serde_json::to_vec(&payload)?),
                    timeout: Duration::from_secs(20),
                },
                preferred_host,
            )
            .await?;

        let parsed: RemoteReorderResponse =
            serde_json::from_slice(&out.stdout).map_err(|err| {
                DeviceError::Package(format!("板端重排返回非法 JSON: {err}"))
            })?;
        if parsed.applied_order.is_empty() {
            return Err(DeviceError::Package(
                "板端未返回有效的应用排序结果".to_string(),
            ));
        }
        let applied_order = normalize_app_order(&parsed.applied_order)?;
        self.save_saved_order(&applied_order)?;

        Ok(ReorderOutcome {
            active_host: out.host,
            applied_order,
            foreground_app: parsed.foreground_app,
            launcher_reloaded: parsed.launcher_reloaded,
        })
    }

    /// 恢复板端系统默认桌面图标排序并清除本地自定义顺序记忆。
    pub async fn reset_desktop_order(
        &self,
        reload_launcher: bool,
        preferred_host: Option<&str>,
    ) -> DeviceResult<ReorderOutcome> {
        let payload = serde_json::json!({
            "reload_launcher_if_fg": reload_launcher,
        });
        let cfg = self.ssh.device_config();
        let remote_cmd = build_reset_app_info_script(&cfg.apps_dir);
        let out = self
            .ssh
            .exec(
                &remote_cmd,
                ExecOptions {
                    stdin: Some(serde_json::to_vec(&payload)?),
                    timeout: Duration::from_secs(20),
                },
                preferred_host,
            )
            .await?;

        let parsed: RemoteReorderResponse =
            serde_json::from_slice(&out.stdout).map_err(|err| {
                DeviceError::Package(format!("板端恢复默认顺序返回非法 JSON: {err}"))
            })?;
        let applied_order = if parsed.applied_order.is_empty() {
            Vec::new()
        } else {
            normalize_app_order(&parsed.applied_order)?
        };
        self.clear_saved_order();

        Ok(ReorderOutcome {
            active_host: out.host,
            applied_order,
            foreground_app: parsed.foreground_app,
            launcher_reloaded: parsed.launcher_reloaded,
        })
    }

    /// 部署并替换旧应用后，若本地存在用户桌面排序则把旧应用槽位无缝迁移给新 `app_id` 并续保写回板端。
    pub async fn preserve_order_after_deploy(
        &self,
        app_id: &str,
        replaces: &[String],
        host: &str,
        reload_launcher_if_fg: bool,
    ) -> DeviceResult<bool> {
        let mut saved = self.load_saved_order();
        if saved.is_empty() {
            return Ok(false);
        }

        if !replaces.is_empty() {
            let replace_set: HashSet<&str> = replaces
                .iter()
                .map(String::as_str)
                .filter(|old| *old != app_id)
                .collect();
            let mut migrated = Vec::with_capacity(saved.len());
            let mut inserted_new = saved.iter().any(|existing| existing == app_id);
            for item in saved {
                if replace_set.contains(item.as_str()) {
                    if !inserted_new {
                        migrated.push(app_id.to_string());
                        inserted_new = true;
                    }
                    continue;
                }
                migrated.push(item);
            }
            saved = migrated;
            let _ = self.save_saved_order(&saved);
        }

        self.reapply_saved_order_if_needed(Some(host), reload_launcher_if_fg)
            .await
    }

    /// 执行板端安全关机或重启（先同步磁盘再延迟 1 秒触发电源动作）。
    pub async fn power_action(&self, action: PowerAction) -> DeviceResult<String> {
        let remote_cmd = format!(
            "set -eu; python3 -c 'import os; os.sync()' 2>/dev/null || sync; nohup sh -c 'sleep 1 && {}' </dev/null >/dev/null 2>&1 &",
            action.as_shell_cmd()
        );
        let out = self.ssh.exec(&remote_cmd, ExecOptions::default(), None).await?;
        Ok(out.host)
    }

    async fn reapply_saved_order_if_needed(
        &self,
        host: Option<&str>,
        reload_launcher_if_fg: bool,
    ) -> DeviceResult<bool> {
        let saved = self.load_saved_order();
        if saved.is_empty() {
            return Ok(false);
        }
        let outcome = self
            .save_desktop_order(&saved, reload_launcher_if_fg, host)
            .await?;
        Ok(!outcome.applied_order.is_empty())
    }

    async fn sync_missing_icons(
        &self,
        index: &HashMap<String, IconStatEntry>,
        manifest: &mut IconManifestFile,
        requested_id: &str,
    ) -> DeviceResult<()> {
        let mut batch: Vec<[String; 3]> = Vec::new();
        let mut expected_map: HashMap<String, (String, IconStatEntry)> = HashMap::new();

        for (aid, meta) in index {
            if icon_media_type(&meta.ext).is_none() {
                continue;
            }
            let arcname = format!("{aid}{}", meta.ext);
            let cached_ok = manifest.icons.get(aid).is_some_and(|entry| {
                entry.file == arcname
                    && self.icon_cache_dir.join(&arcname).is_file()
                    && (meta.version_sig.is_empty() || entry.version_sig == meta.version_sig)
            });
            if !cached_ok || aid == requested_id {
                batch.push([aid.clone(), meta.rel_path.clone(), arcname.clone()]);
                expected_map.insert(arcname, (aid.clone(), meta.clone()));
            }
        }

        if batch.is_empty() {
            return Ok(());
        }

        let cfg = self.ssh.device_config();
        let remote_cmd = build_icon_tar_script(&cfg.apps_dir);
        let preferred_usb = self
            .ssh
            .last_active_host()
            .filter(|host| is_usb_host(host));
        let out = self
            .ssh
            .exec(
                &remote_cmd,
                ExecOptions {
                    stdin: Some(serde_json::to_vec(&batch)?),
                    timeout: Duration::from_secs(30),
                },
                preferred_usb.as_deref(),
            )
            .await?;

        if out.stdout.is_empty() {
            return Ok(());
        }

        fs::create_dir_all(&self.icon_cache_dir)?;
        let gz = GzDecoder::new(Cursor::new(out.stdout));
        let mut archive = Archive::new(gz);
        let entries = archive
            .entries()
            .map_err(|err| DeviceError::Package(format!("解析板端图标归档失败: {err}")))?;

        let mut updated = false;
        for entry_res in entries {
            let mut entry = entry_res
                .map_err(|err| DeviceError::Package(format!("读取板端图标归档条目失败: {err}")))?;
            if !entry.header().entry_type().is_file() {
                continue;
            }
            let entry_path = entry
                .path()
                .map_err(|err| DeviceError::Package(format!("图标条目路径解码失败: {err}")))?;
            let arcname = entry_path.to_string_lossy().into_owned();
            if !is_safe_cache_filename(&arcname) {
                continue;
            }
            let Some((aid, meta)) = expected_map.get(&arcname) else {
                continue;
            };
            let size = entry.header().size().unwrap_or(0) as usize;
            if size == 0 || size > MAX_ICON_FILE_BYTES {
                continue;
            }
            let mut data = Vec::with_capacity(size);
            entry
                .by_ref()
                .take((MAX_ICON_FILE_BYTES + 1) as u64)
                .read_to_end(&mut data)?;
            if data.is_empty() || data.len() > MAX_ICON_FILE_BYTES {
                continue;
            }

            let dest = self.icon_cache_dir.join(&arcname);
            atomic_write_bytes(&dest, &data)?;
            let sha256 = sha256_hex(&data);
            manifest.icons.insert(
                aid.clone(),
                IconManifestEntry {
                    rel: meta.rel_path.clone(),
                    ext: meta.ext.clone(),
                    version_sig: meta.version_sig.clone(),
                    sha256,
                    file: arcname,
                },
            );
            updated = true;
        }

        if updated {
            self.save_icon_manifest(manifest)?;
        }
        Ok(())
    }

    fn icon_manifest_path(&self) -> PathBuf {
        self.icon_cache_dir.join("manifest.json")
    }

    fn load_icon_manifest(&self) -> IconManifestFile {
        let path = self.icon_manifest_path();
        fs::read_to_string(path)
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default()
    }

    fn save_icon_manifest(&self, manifest: &IconManifestFile) -> DeviceResult<()> {
        fs::create_dir_all(&self.icon_cache_dir)?;
        let bytes = serde_json::to_vec_pretty(manifest)?;
        atomic_write_bytes(&self.icon_manifest_path(), &bytes)
    }

    fn try_read_cached_icon(&self, entry: Option<&IconManifestEntry>) -> Option<CachedIcon> {
        let entry = entry?;
        let media_type = icon_media_type(&entry.ext)?;
        if !is_safe_cache_filename(&entry.file) {
            return None;
        }
        let cache_path = self.icon_cache_dir.join(&entry.file);
        let bytes = fs::read(&cache_path).ok()?;
        if bytes.is_empty() || bytes.len() > MAX_ICON_FILE_BYTES {
            return None;
        }
        let token = if !entry.version_sig.is_empty() {
            entry.version_sig.clone()
        } else if !entry.sha256.is_empty() {
            entry.sha256.chars().take(16).collect()
        } else {
            sha256_hex(&bytes).chars().take(16).collect()
        };
        Some(CachedIcon {
            bytes,
            media_type,
            etag: format!("W/\"{token}\""),
            cache_path,
        })
    }

    fn load_saved_order(&self) -> Vec<String> {
        let Ok(raw) = fs::read_to_string(&self.saved_order_path) else {
            return Vec::new();
        };
        let Ok(parsed) = serde_json::from_str::<SavedOrderFile>(&raw) else {
            return Vec::new();
        };
        normalize_app_order(&parsed.order).unwrap_or_default()
    }

    fn save_saved_order(&self, order: &[String]) -> DeviceResult<()> {
        let clean = normalize_app_order(order)?;
        if let Some(parent) = self.saved_order_path.parent() {
            fs::create_dir_all(parent)?;
        }
        let payload = SavedOrderFile {
            version: 1,
            order: clean,
        };
        let bytes = serde_json::to_vec_pretty(&payload)?;
        atomic_write_bytes(&self.saved_order_path, &bytes)
    }

    fn clear_saved_order(&self) {
        let _ = fs::remove_file(&self.saved_order_path);
    }

    fn prune_saved_order(&self, removed_ids: &[String]) {
        let saved = self.load_saved_order();
        if saved.is_empty() {
            return;
        }
        let removed: HashSet<&str> = removed_ids.iter().map(String::as_str).collect();
        let filtered: Vec<String> = saved
            .into_iter()
            .filter(|id| !removed.contains(id.as_str()))
            .collect();
        if filtered.is_empty() {
            self.clear_saved_order();
        } else {
            let _ = self.save_saved_order(&filtered);
        }
    }
}

/// 综合 `pinea_protocol::is_protected_app` 与 ModelBest/MiniCPM 前缀规则判断应用是否受保护。
pub fn is_app_protected_for_removal(app_id: &str, author: &str, device_cfg: &DeviceConfig) -> bool {
    let lower_id = app_id.trim().to_ascii_lowercase();
    if lower_id.starts_with("modelbest") || lower_id.starts_with("minicpm") {
        return true;
    }
    is_protected_app(app_id, author, device_cfg)
}

/// 根据图标扩展名返回对应的 HTTP Media Type。
pub fn icon_media_type(ext: &str) -> Option<&'static str> {
    match ext.to_ascii_lowercase().as_str() {
        ".png" => Some("image/png"),
        ".jpg" | ".jpeg" => Some("image/jpeg"),
        ".webp" => Some("image/webp"),
        ".svg" => Some("image/svg+xml"),
        ".json" => Some("application/json; charset=utf-8"),
        _ => None,
    }
}

/// 校验并归一化图标相对路径（防路径穿越），返回 `(normalized_rel, ext)`。
pub fn validate_icon_relpath(raw: &str) -> Option<(String, String)> {
    let cleaned = raw.trim().replace('\\', "/");
    if cleaned.is_empty() || cleaned.starts_with('/') || cleaned.contains('\0') {
        return None;
    }
    let mut parts = Vec::new();
    for segment in cleaned.split('/') {
        if segment.is_empty() || segment == "." {
            continue;
        }
        if segment == ".." {
            return None;
        }
        parts.push(segment);
    }
    if parts.is_empty() {
        return None;
    }
    let normalized = parts.join("/");
    let ext = Path::new(&normalized)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| format!(".{}", e.to_ascii_lowercase()))?;
    icon_media_type(&ext)?;
    Some((normalized, ext))
}

/// 校验并保序去重应用 ID 列表。
pub fn normalize_app_order(app_ids: &[String]) -> DeviceResult<Vec<String>> {
    let mut result = Vec::new();
    let mut seen = HashSet::new();
    for raw in app_ids {
        let clean = validate_app_id(raw)?;
        if seen.insert(clean.clone()) {
            result.push(clean);
        }
    }
    Ok(result)
}

/// 将期望桌面顺序映射到当前板端实际应用集合，未提及的现有应用按原顺序附后。
pub fn merge_desktop_order(current_order: &[String], preferred_order: &[String]) -> Vec<String> {
    let current_set: HashSet<&str> = current_order.iter().map(String::as_str).collect();
    let mut merged = Vec::with_capacity(current_order.len());
    let mut seen = HashSet::new();

    for app_id in preferred_order {
        if current_set.contains(app_id.as_str()) && seen.insert(app_id.as_str()) {
            merged.push(app_id.clone());
        }
    }
    for app_id in current_order {
        if seen.insert(app_id.as_str()) {
            merged.push(app_id.clone());
        }
    }
    merged
}

struct AppInfoBlock {
    section_name: String,
    app_id: String,
    lines: Vec<String>,
}

fn split_app_info_blocks(raw_text: &str) -> (Vec<String>, Vec<AppInfoBlock>) {
    let mut preamble: Vec<String> = Vec::new();
    let mut raw_blocks: Vec<(String, Vec<String>)> = Vec::new();
    let mut current_sec: Option<String> = None;
    let mut current_lines: Vec<String> = Vec::new();

    for line in raw_text.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('[') && trimmed.ends_with(']') && trimmed.len() > 2 {
            if let Some(sec) = current_sec.take() {
                raw_blocks.push((sec, std::mem::take(&mut current_lines)));
            }
            current_sec = Some(trimmed[1..trimmed.len() - 1].trim().to_string());
            current_lines.push(line.to_string());
        } else if current_sec.is_none() {
            preamble.push(line.to_string());
        } else {
            current_lines.push(line.to_string());
        }
    }
    if let Some(sec) = current_sec {
        raw_blocks.push((sec, current_lines));
    }

    let blocks = raw_blocks
        .into_iter()
        .map(|(sec_name, lines)| {
            let mut app_id = sec_name.clone();
            if !sec_name.eq_ignore_ascii_case("basic") {
                for entry_line in lines.iter().skip(1) {
                    let trimmed = entry_line.trim();
                    if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with(';') {
                        continue;
                    }
                    if let Some((key, val)) = trimmed.split_once('=') {
                        if key.trim().eq_ignore_ascii_case("id") && !val.trim().is_empty() {
                            app_id = val.trim().to_string();
                            break;
                        }
                    }
                }
            }
            AppInfoBlock {
                section_name: sec_name,
                app_id,
                lines,
            }
        })
        .collect();

    (preamble, blocks)
}

/// 从 `/maixapp/apps/app.info` 原文提取板端桌面严格顺序（跳过 `[basic]`）。
pub fn extract_desktop_order(raw_text: &str) -> Vec<String> {
    if raw_text.trim().is_empty() {
        return Vec::new();
    }
    let (_, blocks) = split_app_info_blocks(raw_text);
    let mut order = Vec::new();
    let mut seen = HashSet::new();
    for block in blocks {
        if block.section_name.eq_ignore_ascii_case("basic") || block.app_id.is_empty() {
            continue;
        }
        if seen.insert(block.app_id.clone()) {
            order.push(block.app_id);
        }
    }
    order
}

/// 无损重排 `app.info` 的应用 section 顺序，保留 `[basic]` 与所有原始字段文本。
pub fn reorder_app_info_text(
    raw_text: &str,
    preferred_order: &[String],
) -> DeviceResult<(String, Vec<String>)> {
    let (preamble, blocks) = split_app_info_blocks(raw_text);
    let mut basic_blocks: Vec<Vec<String>> = Vec::new();
    let mut app_blocks: HashMap<String, Vec<String>> = HashMap::new();
    let mut current_order: Vec<String> = Vec::new();

    for block in blocks {
        if block.section_name.eq_ignore_ascii_case("basic") {
            basic_blocks.push(block.lines);
            continue;
        }
        if block.app_id.is_empty() || app_blocks.contains_key(&block.app_id) {
            continue;
        }
        current_order.push(block.app_id.clone());
        app_blocks.insert(block.app_id, block.lines);
    }

    if current_order.is_empty() {
        return Err(DeviceError::Package(
            "板端 app.info 中未找到任何有效应用条目，已拒绝覆写".to_string(),
        ));
    }

    let clean_preferred = normalize_app_order(preferred_order)?;
    let final_order = merge_desktop_order(&current_order, &clean_preferred);

    let mut chunks: Vec<String> = Vec::new();
    for lines in basic_blocks {
        chunks.push(lines.join("\n").trim_end_matches('\n').to_string());
    }
    for app_id in &final_order {
        if let Some(lines) = app_blocks.get(app_id) {
            chunks.push(lines.join("\n").trim_end_matches('\n').to_string());
        }
    }

    let prefix = preamble.join("\n").trim_matches('\n').to_string();
    let body = chunks
        .into_iter()
        .filter(|chunk| !chunk.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");

    let new_text = if prefix.is_empty() {
        format!("\n{body}\n")
    } else {
        format!("{prefix}\n\n{body}\n")
    };

    Ok((new_text, final_order))
}

/// 解析 `/maixapp/apps/app.info` 原文为 `BoardAppInfo` 列表（强制注入受保护标记与运行状态）。
pub fn parse_app_info(
    raw_text: &str,
    foreground_app: &str,
    device_cfg: &DeviceConfig,
    icon_stats: Option<&HashMap<String, IconStatEntry>>,
) -> DeviceResult<Vec<BoardAppInfo>> {
    if raw_text.trim().is_empty() {
        return Ok(Vec::new());
    }
    let (_, blocks) = split_app_info_blocks(raw_text);
    let mut apps = Vec::new();
    let mut seen = HashSet::new();
    let mut order_index: u32 = 0;

    for block in blocks {
        if block.section_name.eq_ignore_ascii_case("basic") {
            continue;
        }
        let mut fields: HashMap<String, String> = HashMap::new();
        for line in block.lines.iter().skip(1) {
            let trimmed = line.trim();
            if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with(';') {
                continue;
            }
            if let Some((k, v)) = trimmed.split_once('=') {
                fields.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
            }
        }

        let app_id = fields
            .get("id")
            .filter(|v| !v.is_empty())
            .cloned()
            .unwrap_or(block.section_name);
        if app_id.is_empty() || !seen.insert(app_id.clone()) {
            continue;
        }

        order_index += 1;
        let name_default = fields
            .get("name")
            .filter(|v| !v.is_empty())
            .cloned()
            .unwrap_or_else(|| app_id.clone());
        let name = fields
            .get("name[zh]")
            .filter(|v| !v.is_empty())
            .cloned()
            .unwrap_or(name_default);
        let version = fields.get("version").cloned().unwrap_or_default();
        let author = fields.get("author").cloned().unwrap_or_default();
        let description = fields
            .get("desc[zh]")
            .filter(|v| !v.is_empty())
            .or_else(|| fields.get("desc").filter(|v| !v.is_empty()))
            .cloned()
            .unwrap_or_default();

        let (icon_path, icon_hash) = match icon_stats {
            Some(stats) => match stats.get(&app_id) {
                Some(entry) => (Some(entry.rel_path.clone()), Some(entry.version_sig.clone())),
                None => (None, None),
            },
            None => match fields.get("icon").and_then(|raw| validate_icon_relpath(raw)) {
                Some((rel, _)) => (Some(rel), None),
                None => (None, None),
            },
        };

        let protected = is_app_protected_for_removal(&app_id, &author, device_cfg);
        let running = !foreground_app.is_empty() && foreground_app == app_id;

        apps.push(BoardAppInfo {
            id: app_id,
            name,
            version,
            author,
            description,
            icon_path,
            icon_hash,
            running,
            protected,
            order_index: Some(order_index),
        });
    }

    Ok(apps)
}

/// 解析板端 `===ICONSTAT===` 输出为 `{app_id -> IconStatEntry}`。
pub fn parse_icon_stats(text: &str) -> HashMap<String, IconStatEntry> {
    let mut stats = HashMap::new();
    for line in text.lines() {
        let parts: Vec<&str> = line.split('\t').collect();
        if parts.len() < 3 {
            continue;
        }
        let Ok(clean_id) = validate_app_id(parts[0]) else {
            continue;
        };
        let Some((rel_path, ext)) = validate_icon_relpath(parts[1]) else {
            continue;
        };
        let version_sig = parts[2].trim().to_string();
        if version_sig.is_empty() {
            continue;
        }
        stats.insert(
            clean_id,
            IconStatEntry {
                rel_path,
                ext,
                version_sig,
            },
        );
    }
    stats
}

/// 从 `ps -eo pid=,args=` 或 `ps aux` 输出中识别前台运行的应用 ID（忽略 `launcher_daemon`）。
pub fn parse_foreground_app(ps_text: &str) -> String {
    let mut has_launcher = false;
    for line in ps_text.lines() {
        if line.contains("launcher_daemon")
            || line.contains("===FG===")
            || line.contains("switch_app")
            || line.contains("TARGET_DIR=")
        {
            continue;
        }
        if let Some(app_id) = extract_maixapp_id_from_line(line) {
            if app_id == "launcher" {
                has_launcher = true;
                continue;
            }
            return app_id;
        }
    }
    if has_launcher {
        "launcher".to_string()
    } else {
        String::new()
    }
}

/// 构造优雅停止前台应用（或切换拉起指定应用）的远端脚本。
///
/// 关键约束：
/// - `target_app_id == None`（返回桌面）时绝不调用 `app.switch_app("launcher")`，
///   而是清理 `/tmp/run_app.txt` 与 `/maixapp/tmp/app_exit_msg.txt`，向非 `launcher` 前台应用发 `SIGINT`。
pub fn build_stop_foreground_script(apps_dir: &str, target_app_id: Option<&str>) -> String {
    let quoted_apps = shell_quote(apps_dir);
    match target_app_id {
        None => {
            let kill_py = shell_quote(&build_kill_foreground_python_snippet(false));
            format!(
                "set -eu; rm -f /tmp/run_app.txt /maixapp/tmp/app_exit_msg.txt; python3 -c {kill_py} {quoted_apps}"
            )
        }
        Some(target_id) => {
            let clean_apps = apps_dir.trim_end_matches('/');
            let target_dir = format!("{clean_apps}/{target_id}");
            let kill_py = shell_quote(&build_kill_foreground_python_snippet(true));
            format!(
                "set -eu; TARGET_DIR={target_dir}; if [ ! -d \"$TARGET_DIR\" ]; then echo \"应用不存在: $TARGET_DIR\" >&2; exit 2; fi; rm -f /maixapp/tmp/app_exit_msg.txt; python3 -c 'import sys; from maix import app; app.switch_app(sys.argv[1])' {target_id}; python3 -c {kill_py} {quoted_apps}",
                target_dir = shell_quote(&target_dir),
                target_id = shell_quote(target_id),
            )
        }
    }
}

/// 构造单次往返采集前台应用、`app.info` 与全量图标指纹的远端命令。
pub fn build_apps_probe_script(apps_dir: &str) -> String {
    let apps_info_path = format!("{}/app.info", apps_dir.trim_end_matches('/'));
    let stat_py = concat!(
        "import configparser, os, sys\n",
        "apps_dir = sys.argv[1]\n",
        "info_path = os.path.join(apps_dir, 'app.info')\n",
        "if not os.path.isfile(info_path): sys.exit(0)\n",
        "cp = configparser.ConfigParser(interpolation=None, strict=False)\n",
        "try:\n",
        "  cp.read(info_path, encoding='utf-8')\n",
        "except Exception:\n",
        "  sys.exit(0)\n",
        "for sec in cp.sections():\n",
        "  if sec.strip().lower() == 'basic': continue\n",
        "  aid = (cp[sec].get('id') or sec).strip()\n",
        "  rel = (cp[sec].get('icon') or '').strip().replace('\\\\', '/')\n",
        "  if not aid or not rel or rel.startswith('/') or '..' in rel.split('/'): continue\n",
        "  app_root = os.path.realpath(os.path.join(apps_dir, aid))\n",
        "  full = os.path.realpath(os.path.join(app_root, rel))\n",
        "  if not (full.startswith(app_root + os.sep) and os.path.isfile(full)): continue\n",
        "  try:\n",
        "    st = os.stat(full)\n",
        "    print(f'{aid}\\t{rel}\\t{st.st_mtime_ns}:{st.st_size}')\n",
        "  except OSError:\n",
        "    pass\n",
    );
    format!(
        "echo \"===FG===\"; ps -eo pid=,args= 2>/dev/null || ps aux 2>/dev/null || true; echo \"===APPINFO===\"; cat {} 2>/dev/null || true; echo \"===ICONSTAT===\"; python3 -c {} {} 2>/dev/null || true",
        shell_quote(&apps_info_path),
        shell_quote(stat_py),
        shell_quote(apps_dir),
    )
}

/// 构造批量打包多个板端应用图标为 `.tar.gz` 流到 stdout 的远端命令。
pub fn build_icon_tar_script(apps_dir: &str) -> String {
    let pack_py = concat!(
        "import json, os, sys, tarfile\n",
        "apps_dir = sys.argv[1]\n",
        "items = json.loads(sys.stdin.read() or '[]')\n",
        "with tarfile.open(fileobj=sys.stdout.buffer, mode='w|gz') as tf:\n",
        "  for item in items:\n",
        "    if not isinstance(item, list) or len(item) != 3: continue\n",
        "    aid, rel, arcname = item\n",
        "    app_root = os.path.realpath(os.path.join(apps_dir, aid))\n",
        "    full = os.path.realpath(os.path.join(app_root, rel))\n",
        "    if not (full.startswith(app_root + os.sep) and os.path.isfile(full)): continue\n",
        "    try:\n",
        "      if os.path.getsize(full) > 2097152: continue\n",
        "      tf.add(full, arcname=arcname, recursive=False)\n",
        "    except OSError:\n",
        "      pass\n",
    );
    format!("python3 -c {} {}", shell_quote(pack_py), shell_quote(apps_dir))
}

/// 构造单次往返原子重排板端 `app.info`（带 `os.sync()`）并按需重载 `launcher` 的远端命令。
pub fn build_reorder_app_info_script(apps_dir: &str) -> String {
    let reorder_py = concat!(
        "import json, os, re, signal, subprocess, sys\n",
        "apps_dir = sys.argv[1].rstrip('/')\n",
        "req = json.loads(sys.stdin.read() or '{}')\n",
        "preferred = req.get('order') or []\n",
        "reload_if_fg = bool(req.get('reload_launcher_if_fg', True))\n",
        "info_path = os.path.join(apps_dir, 'app.info')\n",
        "if not os.path.isfile(info_path):\n",
        "  sys.stderr.write('app.info not found\\n')\n",
        "  sys.exit(2)\n",
        "with open(info_path, 'r', encoding='utf-8') as f:\n",
        "  raw_text = f.read()\n",
        "preamble, blocks = [], []\n",
        "cur_sec, cur_lines = None, []\n",
        "for line in raw_text.splitlines():\n",
        "  st = line.strip()\n",
        "  if st.startswith('[') and st.endswith(']') and len(st) > 2:\n",
        "    if cur_sec is not None: blocks.append((cur_sec, cur_lines))\n",
        "    cur_sec, cur_lines = st[1:-1].strip(), [line]\n",
        "  elif cur_sec is None:\n",
        "    preamble.append(line)\n",
        "  else:\n",
        "    cur_lines.append(line)\n",
        "if cur_sec is not None: blocks.append((cur_sec, cur_lines))\n",
        "basic_blocks, app_blocks, current_order = [], {}, []\n",
        "for sec, lines in blocks:\n",
        "  if sec.lower() == 'basic':\n",
        "    basic_blocks.append(lines)\n",
        "    continue\n",
        "  aid = sec\n",
        "  for ln in lines[1:]:\n",
        "    st = ln.strip()\n",
        "    if not st or st.startswith('#') or st.startswith(';'): continue\n",
        "    if '=' in st:\n",
        "      k, v = st.split('=', 1)\n",
        "      if k.strip().lower() == 'id' and v.strip():\n",
        "        aid = v.strip()\n",
        "        break\n",
        "  if aid and aid not in app_blocks:\n",
        "    app_blocks[aid] = lines\n",
        "    current_order.append(aid)\n",
        "if not current_order:\n",
        "  sys.stderr.write('empty app.info\\n')\n",
        "  sys.exit(3)\n",
        "final_order, seen = [], set()\n",
        "for aid in preferred:\n",
        "  if aid in app_blocks and aid not in seen:\n",
        "    seen.add(aid)\n",
        "    final_order.append(aid)\n",
        "for aid in current_order:\n",
        "  if aid not in seen:\n",
        "    seen.add(aid)\n",
        "    final_order.append(aid)\n",
        "chunks = []\n",
        "for lines in basic_blocks:\n",
        "  chunks.append('\\n'.join(lines).rstrip('\\n'))\n",
        "for aid in final_order:\n",
        "  chunks.append('\\n'.join(app_blocks[aid]).rstrip('\\n'))\n",
        "pre = '\\n'.join(preamble).strip('\\n')\n",
        "body = '\\n\\n'.join(c for c in chunks if c)\n",
        "new_text = (pre + '\\n\\n' + body + '\\n') if pre else ('\\n' + body + '\\n')\n",
        "tmp_path = info_path + '.pinea_tmp'\n",
        "with open(tmp_path, 'w', encoding='utf-8') as f:\n",
        "  f.write(new_text)\n",
        "  f.flush()\n",
        "  os.fsync(f.fileno())\n",
        "os.replace(tmp_path, info_path)\n",
        "try:\n",
        "  os.sync()\n",
        "except Exception:\n",
        "  pass\n",
        "fg_app = ''\n",
        "launcher_pids = []\n",
        "pat = re.compile(re.escape(apps_dir) + r'/([A-Za-z0-9_.-]+)/')\n",
        "try:\n",
        "  out = subprocess.check_output(['ps', '-eo', 'pid=,args='], text=True, errors='ignore')\n",
        "except Exception:\n",
        "  out = ''\n",
        "skip = {os.getpid(), os.getppid()}\n",
        "for line in out.splitlines():\n",
        "  parts = line.strip().split(None, 1)\n",
        "  if len(parts) < 2 or not parts[0].isdigit(): continue\n",
        "  pid = int(parts[0])\n",
        "  if pid in skip: continue\n",
        "  cmd = parts[1]\n",
        "  if 'launcher_daemon' in cmd: continue\n",
        "  m = pat.search(cmd)\n",
        "  if not m: continue\n",
        "  aid = m.group(1)\n",
        "  if aid == 'launcher':\n",
        "    if (apps_dir + '/launcher/launcher') in cmd:\n",
        "      launcher_pids.append(pid)\n",
        "  elif not fg_app:\n",
        "    fg_app = aid\n",
        "if not fg_app and launcher_pids:\n",
        "  fg_app = 'launcher'\n",
        "reloaded = False\n",
        "if reload_if_fg and fg_app == 'launcher' and launcher_pids:\n",
        "  r = subprocess.run(['systemctl', 'restart', 'launcher'], capture_output=True)\n",
        "  if r.returncode == 0:\n",
        "    reloaded = True\n",
        "  else:\n",
        "    for pid in launcher_pids:\n",
        "      try:\n",
        "        os.kill(pid, signal.SIGTERM)\n",
        "        reloaded = True\n",
        "      except OSError:\n",
        "        pass\n",
        "print(json.dumps({'applied_order': final_order, 'foreground_app': fg_app, 'launcher_reloaded': reloaded}, ensure_ascii=False))\n",
    );
    format!(
        "python3 -c {} {}",
        shell_quote(reorder_py),
        shell_quote(apps_dir)
    )
}

/// 构造恢复板端默认 `app.info` 排序并同步落盘的远端命令。
pub fn build_reset_app_info_script(apps_dir: &str) -> String {
    let reset_py = concat!(
        "import json, os, re, signal, subprocess, sys\n",
        "apps_dir = sys.argv[1].rstrip('/')\n",
        "req = json.loads(sys.stdin.read() or '{}')\n",
        "reload_if_fg = bool(req.get('reload_launcher_if_fg', True))\n",
        "gen = os.path.join(apps_dir, 'gen_app_info.py')\n",
        "if not os.path.isfile(gen):\n",
        "  sys.stderr.write('gen_app_info.py not found\\n')\n",
        "  sys.exit(2)\n",
        "res = subprocess.run([sys.executable, gen, apps_dir], capture_output=True, text=True)\n",
        "if res.returncode != 0:\n",
        "  sys.stderr.write((res.stderr or res.stdout or 'gen_app_info failed') + '\\n')\n",
        "  sys.exit(res.returncode)\n",
        "try:\n",
        "  os.sync()\n",
        "except Exception:\n",
        "  pass\n",
        "info_path = os.path.join(apps_dir, 'app.info')\n",
        "final_order, seen = [], set()\n",
        "if os.path.isfile(info_path):\n",
        "  with open(info_path, 'r', encoding='utf-8') as f:\n",
        "    cur_sec = None\n",
        "    cur_aid = ''\n",
        "    for line in f.read().splitlines():\n",
        "      st = line.strip()\n",
        "      if st.startswith('[') and st.endswith(']') and len(st) > 2:\n",
        "        if cur_sec and cur_sec.lower() != 'basic' and cur_aid and cur_aid not in seen:\n",
        "          seen.add(cur_aid); final_order.append(cur_aid)\n",
        "        cur_sec = st[1:-1].strip()\n",
        "        cur_aid = cur_sec\n",
        "      elif cur_sec and cur_sec.lower() != 'basic' and '=' in st and not st.startswith('#') and not st.startswith(';'):\n",
        "        k, v = st.split('=', 1)\n",
        "        if k.strip().lower() == 'id' and v.strip(): cur_aid = v.strip()\n",
        "    if cur_sec and cur_sec.lower() != 'basic' and cur_aid and cur_aid not in seen:\n",
        "      seen.add(cur_aid); final_order.append(cur_aid)\n",
        "fg_app = ''\n",
        "launcher_pids = []\n",
        "pat = re.compile(re.escape(apps_dir) + r'/([A-Za-z0-9_.-]+)/')\n",
        "try:\n",
        "  out = subprocess.check_output(['ps', '-eo', 'pid=,args='], text=True, errors='ignore')\n",
        "except Exception:\n",
        "  out = ''\n",
        "skip = {os.getpid(), os.getppid()}\n",
        "for line in out.splitlines():\n",
        "  parts = line.strip().split(None, 1)\n",
        "  if len(parts) < 2 or not parts[0].isdigit(): continue\n",
        "  pid = int(parts[0])\n",
        "  if pid in skip: continue\n",
        "  cmd = parts[1]\n",
        "  if 'launcher_daemon' in cmd: continue\n",
        "  m = pat.search(cmd)\n",
        "  if not m: continue\n",
        "  aid = m.group(1)\n",
        "  if aid == 'launcher':\n",
        "    if (apps_dir + '/launcher/launcher') in cmd:\n",
        "      launcher_pids.append(pid)\n",
        "  elif not fg_app:\n",
        "    fg_app = aid\n",
        "if not fg_app and launcher_pids:\n",
        "  fg_app = 'launcher'\n",
        "reloaded = False\n",
        "if reload_if_fg and fg_app == 'launcher' and launcher_pids:\n",
        "  r = subprocess.run(['systemctl', 'restart', 'launcher'], capture_output=True)\n",
        "  if r.returncode == 0:\n",
        "    reloaded = True\n",
        "  else:\n",
        "    for pid in launcher_pids:\n",
        "      try:\n",
        "        os.kill(pid, signal.SIGTERM)\n",
        "        reloaded = True\n",
        "      except OSError:\n",
        "        pass\n",
        "print(json.dumps({'applied_order': final_order, 'foreground_app': fg_app, 'launcher_reloaded': reloaded}, ensure_ascii=False))\n",
    );
    format!(
        "python3 -c {} {}",
        shell_quote(reset_py),
        shell_quote(apps_dir)
    )
}

fn build_kill_foreground_python_snippet(include_launcher: bool) -> String {
    let skip_launcher = if include_launcher {
        ""
    } else {
        " or (apps + \"/launcher/\") in line"
    };
    let fallback_block = if include_launcher {
        concat!(
            "        for pid in alive:\n",
            "            try:\n",
            "                os.kill(pid, signal.SIGTERM)\n",
            "            except OSError:\n",
            "                pass\n",
        )
    } else {
        concat!(
            "        r = subprocess.run(['systemctl', 'restart', 'launcher'], capture_output=True)\n",
            "        if r.returncode != 0:\n",
            "            for pid in alive:\n",
            "                try:\n",
            "                    os.kill(pid, signal.SIGTERM)\n",
            "                except OSError:\n",
            "                    pass\n",
        )
    };

    format!(
        concat!(
            "import os, signal, subprocess, sys, time\n",
            "apps = sys.argv[1].rstrip(\"/\")\n",
            "skip_pids = {{os.getpid(), os.getppid()}}\n",
            "try:\n",
            "    out = subprocess.check_output([\"ps\", \"-eo\", \"pid=,args=\"], text=True, errors=\"ignore\")\n",
            "    pid_idx = 0\n",
            "except Exception:\n",
            "    out = subprocess.check_output([\"ps\", \"aux\"], text=True, errors=\"ignore\")\n",
            "    pid_idx = 1\n",
            "targets = []\n",
            "for line in out.splitlines():\n",
            "    parts = line.split()\n",
            "    if len(parts) <= pid_idx or not parts[pid_idx].isdigit():\n",
            "        continue\n",
            "    pid = int(parts[pid_idx])\n",
            "    if (\n",
            "        pid in skip_pids\n",
            "        or (apps + \"/\") not in line\n",
            "        or \"launcher_daemon\" in line\n",
            "        or \"switch_app\" in line\n",
            "        or \"TARGET_DIR=\" in line{skip_launcher}\n",
            "    ):\n",
            "        continue\n",
            "    targets.append(pid)\n",
            "for pid in targets:\n",
            "    try:\n",
            "        os.kill(pid, signal.SIGINT)\n",
            "    except OSError:\n",
            "        pass\n",
            "if targets:\n",
            "    deadline = time.monotonic() + 1.2\n",
            "    alive = list(targets)\n",
            "    while alive and time.monotonic() < deadline:\n",
            "        next_alive = []\n",
            "        for pid in alive:\n",
            "            try:\n",
            "                os.kill(pid, 0)\n",
            "                next_alive.append(pid)\n",
            "            except OSError:\n",
            "                pass\n",
            "        alive = next_alive\n",
            "        if alive:\n",
            "            time.sleep(0.1)\n",
            "    if alive:\n",
            "{fallback_block}",
        ),
        skip_launcher = skip_launcher,
        fallback_block = fallback_block,
    )
}

fn split_probe_sections(raw: &str) -> HashMap<String, String> {
    let mut map: HashMap<String, Vec<String>> = HashMap::new();
    let mut current = String::new();
    for line in raw.lines() {
        if line.starts_with("===") && line.ends_with("===") && line.len() > 6 {
            current = line[3..line.len() - 3].trim().to_string();
            map.insert(current.clone(), Vec::new());
        } else if !current.is_empty() {
            if let Some(lines) = map.get_mut(&current) {
                lines.push(line.to_string());
            }
        }
    }
    map.into_iter()
        .map(|(key, lines)| (key, lines.join("\n").trim().to_string()))
        .collect()
}

fn extract_maixapp_id_from_line(line: &str) -> Option<String> {
    const MARKER: &str = "/maixapp/apps/";
    let start = line.find(MARKER)? + MARKER.len();
    let rest = &line[start..];
    let slash_pos = rest.find('/')?;
    let candidate = &rest[..slash_pos];
    if candidate.is_empty()
        || !candidate
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' || ch == '.')
    {
        return None;
    }
    Some(candidate.to_string())
}

fn is_safe_cache_filename(name: &str) -> bool {
    !name.is_empty()
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains("..")
        && !name.contains('\0')
}

fn atomic_write_bytes(path: &Path, bytes: &[u8]) -> DeviceResult<()> {
    let file_name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".to_string());
    let tmp_path = path.with_file_name(format!(".{file_name}.tmp"));
    fs::write(&tmp_path, bytes)?;
    fs::rename(&tmp_path, path)?;
    Ok(())
}

fn sha256_hex(data: &[u8]) -> String {
    let digest = Sha256::digest(data);
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}
