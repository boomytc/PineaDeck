//! 内置与外部插件扫描发现器（支持错误隔离与重复 ID 校验）。

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use pinea_device::credential::expand_tilde_path;
use pinea_protocol::{
    validate_identifier, ExternalPluginEntry, PluginManifest, PluginSource, ServiceAspectManifest,
};

use crate::ui_assets::{detect_ui_layout, ResolvedUiLayout};

/// 单个被发现插件的解析结果（成功或隔离态错误，绝不崩溃宿主）。
#[derive(Debug, Clone)]
pub enum DiscoveredPlugin {
    /// 合法且校验通过的插件。
    Valid(Box<ValidDiscoveredPlugin>),
    /// 损坏或冲突的插件（隔离展示并在日志中告警）。
    Broken(BrokenDiscoveredPlugin),
}

/// 合法插件的完整静态描述。
#[derive(Debug, Clone)]
pub struct ValidDiscoveredPlugin {
    pub manifest: PluginManifest,
    pub source: PluginSource,
    pub root_dir: PathBuf,
    pub ui_layout: Option<ResolvedUiLayout>,
}

/// 损坏/冲突插件的隔离记录。
#[derive(Debug, Clone)]
pub struct BrokenDiscoveredPlugin {
    pub id: String,
    pub name: String,
    pub source: PluginSource,
    pub root_dir: Option<PathBuf>,
    pub error: String,
}

/// 扫描仓库内置 `plugins/` 与配置中的 `external_plugins`，完成严格校验与去重隔离。
pub fn discover_plugins(
    builtin_dir: Option<&Path>,
    external_entries: &[ExternalPluginEntry],
) -> Vec<DiscoveredPlugin> {
    let mut results = Vec::new();
    let mut seen_ids = HashSet::new();

    if let Some(dir) = builtin_dir {
        if dir.is_dir() {
            let mut subdirs: Vec<PathBuf> = fs::read_dir(dir)
                .into_iter()
                .flatten()
                .flatten()
                .map(|entry| entry.path())
                .filter(|path| path.is_dir() && path.join("plugin.yaml").exists())
                .collect();
            subdirs.sort();

            for plugin_dir in subdirs {
                let item = load_directory_plugin(&plugin_dir, PluginSource::Builtin, &mut seen_ids);
                results.push(item);
            }
        }
    }

    for (idx, entry) in external_entries.iter().enumerate() {
        let item = load_external_entry(entry, idx, &mut seen_ids);
        results.push(item);
    }

    results
}

fn load_directory_plugin(
    plugin_dir: &Path,
    source: PluginSource,
    seen_ids: &mut HashSet<String>,
) -> DiscoveredPlugin {
    let fallback_id = sanitize_fallback_id(
        plugin_dir
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("invalid_plugin"),
    );
    let manifest_path = plugin_dir.join("plugin.yaml");

    let raw_yaml = match fs::read_to_string(&manifest_path) {
        Ok(content) => content,
        Err(err) => {
            return DiscoveredPlugin::Broken(BrokenDiscoveredPlugin {
                id: unique_broken_id(&fallback_id, seen_ids),
                name: fallback_id,
                source,
                root_dir: Some(plugin_dir.to_path_buf()),
                error: format!("读取 plugin.yaml 失败 ({}): {err}", manifest_path.display()),
            });
        }
    };

    let manifest = match PluginManifest::from_yaml_str(&raw_yaml) {
        Ok(m) => m,
        Err(err) => {
            return DiscoveredPlugin::Broken(BrokenDiscoveredPlugin {
                id: unique_broken_id(&fallback_id, seen_ids),
                name: fallback_id,
                source,
                root_dir: Some(plugin_dir.to_path_buf()),
                error: format!("plugin.yaml 校验失败: {err}"),
            });
        }
    };

    if !seen_ids.insert(manifest.id.clone()) {
        let dup_id = manifest.id.clone();
        return DiscoveredPlugin::Broken(BrokenDiscoveredPlugin {
            id: unique_broken_id(&format!("{dup_id}_dup"), seen_ids),
            name: format!("{} (重复 ID: {dup_id})", manifest.name),
            source,
            root_dir: Some(plugin_dir.to_path_buf()),
            error: format!("检测到重复插件 ID: {dup_id}"),
        });
    }

    let ui_layout = detect_ui_layout(plugin_dir, &manifest);
    DiscoveredPlugin::Valid(Box::new(ValidDiscoveredPlugin {
        manifest,
        source,
        root_dir: plugin_dir.to_path_buf(),
        ui_layout,
    }))
}

fn load_external_entry(
    entry: &ExternalPluginEntry,
    index: usize,
    seen_ids: &mut HashSet<String>,
) -> DiscoveredPlugin {
    let trimmed_path = entry.path.trim();
    if !trimmed_path.is_empty() {
        let expanded = expand_tilde_path(trimmed_path);
        if !expanded.is_dir() {
            let fallback = if !entry.id.trim().is_empty() {
                sanitize_fallback_id(entry.id.trim())
            } else {
                format!("external_{index}")
            };
            return DiscoveredPlugin::Broken(BrokenDiscoveredPlugin {
                id: unique_broken_id(&fallback, seen_ids),
                name: if entry.name.trim().is_empty() {
                    fallback
                } else {
                    entry.name.trim().to_string()
                },
                source: PluginSource::External,
                root_dir: Some(expanded.clone()),
                error: format!("外部插件目录不存在: {}", expanded.display()),
            });
        }
        return load_directory_plugin(&expanded, PluginSource::External, seen_ids);
    }

    // 独立命令 / 外部进程型插件（无目录 plugin.yaml）
    let raw_id = entry.id.trim();
    if let Err(err) = validate_identifier("external_plugin.id", raw_id) {
        let fallback = format!("external_cmd_{index}");
        return DiscoveredPlugin::Broken(BrokenDiscoveredPlugin {
            id: unique_broken_id(&fallback, seen_ids),
            name: if entry.name.trim().is_empty() {
                fallback
            } else {
                entry.name.trim().to_string()
            },
            source: PluginSource::External,
            root_dir: None,
            error: format!("外部命令插件 ID 不合法: {err}"),
        });
    }

    if entry.command.is_empty() || entry.command[0].trim().is_empty() {
        return DiscoveredPlugin::Broken(BrokenDiscoveredPlugin {
            id: unique_broken_id(raw_id, seen_ids),
            name: if entry.name.trim().is_empty() {
                raw_id.to_string()
            } else {
                entry.name.trim().to_string()
            },
            source: PluginSource::External,
            root_dir: None,
            error: "外部命令插件必须提供非空启动命令".to_string(),
        });
    }

    if !seen_ids.insert(raw_id.to_string()) {
        return DiscoveredPlugin::Broken(BrokenDiscoveredPlugin {
            id: unique_broken_id(&format!("{raw_id}_dup"), seen_ids),
            name: format!(
                "{} (重复 ID: {raw_id})",
                if entry.name.trim().is_empty() {
                    raw_id
                } else {
                    entry.name.trim()
                }
            ),
            source: PluginSource::External,
            root_dir: None,
            error: format!("检测到重复插件 ID: {raw_id}"),
        });
    }

    let cwd_trimmed = entry.cwd.trim();
    let resolved_cwd = if cwd_trimmed.is_empty() {
        None
    } else {
        Some(expand_tilde_path(cwd_trimmed).to_string_lossy().into_owned())
    };
    let root_dir = resolved_cwd
        .as_deref()
        .map(PathBuf::from)
        .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));

    let manifest = PluginManifest {
        id: raw_id.to_string(),
        name: if entry.name.trim().is_empty() {
            raw_id.to_string()
        } else {
            entry.name.trim().to_string()
        },
        version: "0.1.0".to_string(),
        author: "External".to_string(),
        description: entry.description.trim().to_string(),
        board: None,
        service: Some(ServiceAspectManifest::ExternalProcess {
            command: entry.command.clone(),
            cwd: resolved_cwd,
            env: BTreeMap::new(),
            health_url: None,
            web_url: None,
            stop_timeout_ms: (entry.timeout_s.clamp(1, 30) * 1000).min(10_000),
            auto_start: false,
        }),
        ui: None,
    };

    DiscoveredPlugin::Valid(Box::new(ValidDiscoveredPlugin {
        manifest,
        source: PluginSource::External,
        root_dir,
        ui_layout: None,
    }))
}

fn sanitize_fallback_id(raw: &str) -> String {
    let mut out = String::new();
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            out.push(ch);
        } else {
            out.push('_');
        }
    }
    let trimmed = out.trim_matches(['_', '-']);
    if trimmed.is_empty() {
        "broken_plugin".to_string()
    } else {
        trimmed.chars().take(48).collect()
    }
}

fn unique_broken_id(base: &str, seen_ids: &mut HashSet<String>) -> String {
    if seen_ids.insert(base.to_string()) {
        return base.to_string();
    }
    for n in 1..1000 {
        let candidate = format!("{base}_{n}");
        if seen_ids.insert(candidate.clone()) {
            return candidate;
        }
    }
    format!("{base}_overflow")
}
