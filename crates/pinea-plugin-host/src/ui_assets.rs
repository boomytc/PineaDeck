//! 插件动态 ESM UI 静态资源路径解析与防路径穿越校验。

use std::fs;
use std::path::{Component, Path, PathBuf};

use pinea_protocol::PluginManifest;

use crate::error::{PluginHostError, PluginHostResult};

/// 默认约定动态 UI 入口相对路径（当插件清单未显式声明 `ui.entry` 时自动探测）。
pub const DEFAULT_UI_ENTRY_REL: &str = "ui/dist/index.js";

/// 解析后的插件 UI 静态资产根目录与入口信息。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedUiLayout {
    /// 允许对外提供静态访问的绝对根目录（已规范化）。
    pub asset_root: PathBuf,
    /// 相对于 `asset_root` 的 POSIX 入口文件路径（如 `dist/index.js`）。
    pub entry_rel_url: String,
}

/// 校验并解析后的单个静态资产文件信息。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedUiAsset {
    /// 规范化后的磁盘绝对路径。
    pub disk_path: PathBuf,
    /// HTTP Content-Type（ESM `.js`/`.mjs` 强制为 `application/javascript; charset=utf-8`）。
    pub content_type: &'static str,
}

/// 为指定插件探测安全的 UI 资产根目录与入口路径。
pub fn detect_ui_layout(plugin_root: &Path, manifest: &PluginManifest) -> Option<ResolvedUiLayout> {
    let explicit_entry = manifest
        .ui
        .as_ref()
        .and_then(|ui| ui.entry.as_deref())
        .map(str::trim)
        .filter(|entry| !entry.is_empty());

    let raw_entry = match explicit_entry {
        Some(entry) => entry,
        None => {
            if plugin_root.join(DEFAULT_UI_ENTRY_REL).is_file() {
                DEFAULT_UI_ENTRY_REL
            } else {
                return None;
            }
        }
    };

    let clean_rel = sanitize_relative_asset_path(raw_entry).ok()?;
    let (base_dir, url_rel) = match clean_rel.rsplit_once('/') {
        Some((parent_rel, file_name)) if !parent_rel.is_empty() && !file_name.is_empty() => {
            let mut dir = plugin_root.to_path_buf();
            for seg in parent_rel.split('/') {
                dir.push(seg);
            }
            (dir, file_name.to_string())
        }
        _ => (plugin_root.to_path_buf(), clean_rel),
    };

    let canonical_plugin_root = fs::canonicalize(plugin_root).ok()?;
    let canonical_base = fs::canonicalize(&base_dir).ok()?;
    if !canonical_base.starts_with(&canonical_plugin_root) || !canonical_base.is_dir() {
        return None;
    }

    let entry_disk = canonical_base.join(&url_rel);
    let canonical_entry = fs::canonicalize(&entry_disk).ok()?;
    if !canonical_entry.starts_with(&canonical_base) || !canonical_entry.is_file() {
        return None;
    }

    Some(ResolvedUiLayout {
        asset_root: canonical_base,
        entry_rel_url: url_rel,
    })
}

/// 解析 `/api/plugins/<id>/ui/<rel_path>` 对应的磁盘文件，严格防路径穿越与符号链接逃逸。
pub fn resolve_ui_asset_file(
    asset_root: &Path,
    req_rel_path: &str,
) -> PluginHostResult<ResolvedUiAsset> {
    let clean_rel = sanitize_relative_asset_path(req_rel_path)?;

    let canonical_root = fs::canonicalize(asset_root).map_err(|_| {
        PluginHostError::NotFound(format!("插件 UI 资产根目录不存在: {}", asset_root.display()))
    })?;

    let mut candidate = canonical_root.clone();
    for segment in clean_rel.split('/') {
        candidate.push(segment);
    }

    let canonical_target = fs::canonicalize(&candidate).map_err(|_| {
        PluginHostError::NotFound(format!("未找到插件 UI 静态资产: {clean_rel}"))
    })?;

    if !canonical_target.starts_with(&canonical_root) {
        return Err(PluginHostError::PathTraversal(format!(
            "插件 UI 资产路径越界: {req_rel_path:?}"
        )));
    }

    if !canonical_target.is_file() {
        return Err(PluginHostError::NotFound(format!(
            "插件 UI 资产不是常规文件: {clean_rel}"
        )));
    }

    let content_type = guess_mime_type(&canonical_target);
    Ok(ResolvedUiAsset {
        disk_path: canonical_target,
        content_type,
    })
}

/// 净化相对资产路径，拦截 `..`、反斜杠、空字节、绝对根与盘符前缀。
pub fn sanitize_relative_asset_path(raw: &str) -> PluginHostResult<String> {
    let trimmed = raw.trim().trim_start_matches('/');
    if trimmed.is_empty()
        || trimmed.contains('\0')
        || trimmed.contains('\\')
        || trimmed.starts_with('/')
    {
        return Err(PluginHostError::PathTraversal(format!(
            "非法静态资产路径: {raw:?}"
        )));
    }

    let mut segments = Vec::new();
    for component in Path::new(trimmed).components() {
        match component {
            Component::Normal(seg) => {
                let text = seg.to_str().ok_or_else(|| {
                    PluginHostError::PathTraversal(format!("资产路径包含非 UTF-8 字符: {raw:?}"))
                })?;
                if text.is_empty() || text == "." || text == ".." || text.contains(':') {
                    return Err(PluginHostError::PathTraversal(format!(
                        "非法静态资产路径片段: {text:?}"
                    )));
                }
                segments.push(text);
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(PluginHostError::PathTraversal(format!(
                    "静态资产路径禁止包含上级或根路径组件: {raw:?}"
                )));
            }
        }
    }

    if segments.is_empty() {
        return Err(PluginHostError::PathTraversal("静态资产路径不能为空".to_string()));
    }

    Ok(segments.join("/"))
}

/// 推断插件前端资产 MIME 类型。
pub fn guess_mime_type(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("js" | "mjs") => "application/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json" | "map") => "application/json; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("woff2") => "font/woff2",
        Some("html") => "text/html; charset=utf-8",
        _ => "application/octet-stream",
    }
}
