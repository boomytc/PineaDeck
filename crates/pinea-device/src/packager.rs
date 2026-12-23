//! 纯 Rust MaixApp 打包器（`tar` + `flate2`）与板端原子部署流程。
//!
//! 打包特性：
//! - 校验必须包含 `app.yaml` 与 `main.py`；
//! - 严格拦截目录路径穿越与指向根目录外部的符号链接；
//! - `bundle_sdk = true` 时自动将 `board_sdk/pinea_board/` 内联至归档 `pinea_board/` 目录；
//! - 过滤 `__pycache__`、`.pytest_cache`、`.git`、`.DS_Store`、`.pyc`、`.pyo` 与源目录 `data/`；
//! - 跨平台强制使用 POSIX `/` 归档路径分隔符并按路径排序以保证产物确定性。
//!
//! 部署特性：
//! - 远端 staging 解包 → 校验核心文件 → 保留现有 `data/` → 原子写入主/备端点 `data/config.json`
//!   → 原子切换 `/maixapp/apps/<app_id>`（失败自动回滚）→ 按 `replaces` 清理旧目录并保留桌面排序
//!   → 执行 `python3 /maixapp/apps/gen_app_info.py` + `os.sync()` → 按需拉起应用。

use std::collections::HashSet;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

use flate2::write::GzEncoder;
use flate2::Compression;
use serde::{Deserialize, Serialize};
use tar::Builder;

use crate::apps::{is_app_protected_for_removal, BoardAppsManager};
use crate::endpoints::resolve_endpoint_pair;
use crate::error::{DeviceError, DeviceResult};
use crate::ssh::{shell_quote, validate_app_id, ExecOptions};

/// 归档中忽略的目录名或文件名。
const IGNORED_NAMES: &[&str] = &["__pycache__", ".pytest_cache", ".git", ".DS_Store"];

/// 归档中忽略的文件扩展名。
const IGNORED_EXTENSIONS: &[&str] = &["pyc", "pyo"];

/// MaixApp 打包请求参数。
#[derive(Debug, Clone)]
pub struct PackageRequest {
    /// 插件的 `board/` 源码目录。
    pub board_dir: PathBuf,
    /// 可选 `board_sdk/pinea_board/` 路径（当 `bundle_sdk = true` 时必填）。
    pub sdk_package_dir: Option<PathBuf>,
    /// 是否将 `pinea_board` SDK 内联打入应用包中。
    pub bundle_sdk: bool,
}

/// 板端原子部署请求参数。
#[derive(Debug, Clone)]
pub struct DeployOptions {
    /// 目标板端应用 ID（`/maixapp/apps/<app_id>`）。
    pub app_id: String,
    /// 平滑升级时需清理并继承桌面顺序的旧应用 ID 列表。
    pub replaces: Vec<String>,
    /// 主采集/通信端点 URL（如 `http://10.79.64.100:8895/api/plugins/sys_monitor/telemetry`）。
    pub endpoint_url: Option<String>,
    /// 备用端点 URL 列表。
    pub fallback_urls: Vec<String>,
    /// 部署完成后是否立即拉起该应用。
    pub launch: bool,
    /// 可选指定目标板端主机（为空时自动按 USB 优先探测）。
    pub preferred_host: Option<String>,
}

/// 板端原子部署执行结果。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeployOutcome {
    pub active_host: String,
    pub app_id: String,
    pub endpoint_url: Option<String>,
    pub fallback_urls: Vec<String>,
    pub replaced_ids: Vec<String>,
    pub launched: bool,
    pub order_preserved: bool,
}

/// 纯 Rust 将插件 `board/` 目录（及可选内联 `pinea_board/` SDK）打包为 `.tar.gz` 字节流。
pub fn package_board_app(request: &PackageRequest) -> DeviceResult<Vec<u8>> {
    validate_source_root(&request.board_dir, "板端应用目录")?;

    for required in ["app.yaml", "main.py"] {
        let required_path = request.board_dir.join(required);
        let meta = fs::symlink_metadata(&required_path).map_err(|_| {
            DeviceError::Package(format!(
                "板端应用目录缺少必需文件 {required}: {}",
                required_path.display()
            ))
        })?;
        if meta.file_type().is_symlink() {
            verify_path_within_root(&request.board_dir, &required_path)?;
        }
        if !required_path.is_file() {
            return Err(DeviceError::Package(format!(
                "板端应用目录必需项不是常规文件 {required}: {}",
                required_path.display()
            )));
        }
    }

    let mut files_to_pack: Vec<(String, PathBuf)> = Vec::new();
    let mut seen_arcnames: HashSet<String> = HashSet::new();

    collect_safe_files(
        &request.board_dir,
        &request.board_dir,
        "",
        true,
        &mut files_to_pack,
        &mut seen_arcnames,
    )?;

    if request.bundle_sdk {
        let sdk_dir = request.sdk_package_dir.as_ref().ok_or_else(|| {
            DeviceError::Package("bundle_sdk=true 但未提供 board_sdk/pinea_board 目录".to_string())
        })?;
        validate_source_root(sdk_dir, "板端 SDK 目录")?;
        collect_safe_files(
            sdk_dir,
            sdk_dir,
            "pinea_board",
            false,
            &mut files_to_pack,
            &mut seen_arcnames,
        )?;
    }

    files_to_pack.sort_by(|(a, _), (b, _)| a.cmp(b));

    let encoder = GzEncoder::new(Vec::new(), Compression::default());
    let mut tar_builder = Builder::new(encoder);

    for (arcname, disk_path) in files_to_pack {
        let mut file = fs::File::open(&disk_path)?;
        let metadata = file.metadata()?;
        let mut header = tar::Header::new_gnu();
        header.set_size(metadata.len());
        header.set_cksum();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = metadata.permissions().mode() & 0o777;
            header.set_mode(if mode == 0 { 0o644 } else { mode });
        }
        #[cfg(not(unix))]
        {
            header.set_mode(0o644);
        }
        header.set_mtime(
            metadata
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0),
        );
        tar_builder
            .append_data(&mut header, &arcname, &mut file)
            .map_err(|err| DeviceError::Package(format!("写入归档条目 {arcname} 失败: {err}")))?;
    }

    let encoder = tar_builder
        .into_inner()
        .map_err(|err| DeviceError::Package(format!("封口 tar 归档失败: {err}")))?;
    let gz_bytes = encoder
        .finish()
        .map_err(|err| DeviceError::Package(format!("完成 gzip 压缩失败: {err}")))?;
    Ok(gz_bytes)
}

/// 构造板端 staging 解包、校验、保留 `data/`、写入主/备端点、原子切换、清理 `replaces` 与刷新 `app.info` 的远端脚本。
pub fn build_deploy_remote_script(
    apps_dir: &str,
    app_id: &str,
    replaces: &[String],
    endpoint_url: Option<&str>,
    fallback_urls: &[String],
) -> DeviceResult<String> {
    let clean_app_id = validate_app_id(app_id)?;
    let clean_endpoint = endpoint_url.unwrap_or("").trim();
    let clean_fallbacks: Vec<String> = fallback_urls
        .iter()
        .map(|url| url.trim().to_string())
        .filter(|url| !url.is_empty() && url != clean_endpoint)
        .collect();
    let fallbacks_json = serde_json::to_string(&clean_fallbacks)?;

    let mut clean_replaces: Vec<String> = Vec::new();
    let mut seen_replaces = HashSet::new();
    for old_id in replaces {
        let valid_old = validate_app_id(old_id)?;
        if valid_old != clean_app_id && seen_replaces.insert(valid_old.clone()) {
            clean_replaces.push(valid_old);
        }
    }

    let replaces_cleanup = if clean_replaces.is_empty() {
        String::new()
    } else {
        let quoted_list = clean_replaces
            .iter()
            .map(|old| shell_quote(&format!("{}/{}", apps_dir.trim_end_matches('/'), old)))
            .collect::<Vec<_>>()
            .join(" ");
        format!("rm -rf {quoted_list}; ")
    };

    let endpoint_py = concat!(
        "import json, os, sys\n",
        "p, url, fb_raw = sys.argv[1], sys.argv[2], sys.argv[3]\n",
        "d = {}\n",
        "if os.path.isfile(p):\n",
        "  try:\n",
        "    with open(p, \"r\", encoding=\"utf-8\") as f:\n",
        "      loaded = json.load(f)\n",
        "    if isinstance(loaded, dict): d = loaded\n",
        "  except Exception: d = {}\n",
        "d[\"endpoint_url\"] = url\n",
        "fbs = [u for u in json.loads(fb_raw) if isinstance(u, str) and u.strip() and u.strip() != url]\n",
        "if fbs: d[\"fallback_urls\"] = fbs\n",
        "else: d.pop(\"fallback_urls\", None)\n",
        "t = p + \".tmp\"\n",
        "with open(t, \"w\", encoding=\"utf-8\") as f:\n",
        "  json.dump(d, f, ensure_ascii=False, indent=2)\n",
        "  f.flush()\n",
        "  os.fsync(f.fileno())\n",
        "os.replace(t, p)\n",
    );

    Ok(format!(
        concat!(
            "set -eu; ",
            "APPS_DIR={apps_dir}; ",
            "APP_ID={app_id}; ",
            "TARGET=\"$APPS_DIR/$APP_ID\"; ",
            "STAGE=\"$APPS_DIR/.$APP_ID.staging.$$\"; ",
            "BACKUP=\"$APPS_DIR/.$APP_ID.prev.$$\"; ",
            "ENDPOINT_URL={endpoint_url}; ",
            "FALLBACK_URLS={fallback_urls}; ",
            "cleanup() {{ rm -rf \"$STAGE\"; }}; ",
            "trap cleanup EXIT; ",
            "mkdir -p \"$STAGE\"; ",
            "tar -oxzf - -C \"$STAGE\"; ",
            "if [ ! -f \"$STAGE/app.yaml\" ] || [ ! -f \"$STAGE/main.py\" ]; then echo \"解包校验失败: 缺少 app.yaml 或 main.py\" >&2; exit 3; fi; ",
            "mkdir -p \"$STAGE/data\"; ",
            "if [ -d \"$TARGET/data\" ]; then ",
            "  cp -a \"$TARGET/data/.\" \"$STAGE/data/\" 2>/dev/null || cp -r \"$TARGET/data/.\" \"$STAGE/data/\" || true; ",
            "fi; ",
            "if [ -n \"$ENDPOINT_URL\" ]; then ",
            "  python3 -c {endpoint_py} \"$STAGE/data/config.json\" \"$ENDPOINT_URL\" \"$FALLBACK_URLS\"; ",
            "fi; ",
            "rm -rf \"$BACKUP\"; ",
            "if [ -e \"$TARGET\" ]; then mv \"$TARGET\" \"$BACKUP\"; fi; ",
            "if ! mv \"$STAGE\" \"$TARGET\"; then ",
            "  if [ -e \"$BACKUP\" ]; then mv \"$BACKUP\" \"$TARGET\"; fi; ",
            "  exit 1; ",
            "fi; ",
            "rm -rf \"$BACKUP\"; ",
            "{replaces_cleanup}",
            "if [ -f \"$APPS_DIR/gen_app_info.py\" ]; then python3 \"$APPS_DIR/gen_app_info.py\"; fi; ",
            "python3 -c 'import os; os.sync()' 2>/dev/null || sync"
        ),
        apps_dir = shell_quote(apps_dir.trim_end_matches('/')),
        app_id = shell_quote(&clean_app_id),
        endpoint_url = shell_quote(clean_endpoint),
        fallback_urls = shell_quote(&fallbacks_json),
        endpoint_py = shell_quote(endpoint_py),
        replaces_cleanup = replaces_cleanup,
    ))
}

/// 构造无重部署热更新已安装板端应用 `data/config.json` 主/备端点的远端命令。
pub fn build_sync_endpoints_script(
    apps_dir: &str,
    app_id: &str,
    endpoint_url: &str,
    fallback_urls: &[String],
) -> DeviceResult<String> {
    let clean_id = validate_app_id(app_id)?;
    let clean_url = endpoint_url.trim();
    if clean_url.is_empty() {
        return Err(DeviceError::InvalidArgument(
            "主端点 URL 不能为空".to_string(),
        ));
    }
    let clean_fallbacks: Vec<String> = fallback_urls
        .iter()
        .map(|url| url.trim().to_string())
        .filter(|url| !url.is_empty() && url != clean_url)
        .collect();
    let fb_json = serde_json::to_string(&clean_fallbacks)?;

    let sync_py = concat!(
        "import json, os, sys\n",
        "app_dir, url, fb_raw = sys.argv[1], sys.argv[2], sys.argv[3]\n",
        "if not os.path.isdir(app_dir):\n",
        "  print('MISSING')\n",
        "  sys.exit(0)\n",
        "data_dir = os.path.join(app_dir, 'data')\n",
        "os.makedirs(data_dir, exist_ok=True)\n",
        "p = os.path.join(data_dir, 'config.json')\n",
        "d = {}\n",
        "if os.path.isfile(p):\n",
        "  try:\n",
        "    with open(p, 'r', encoding='utf-8') as f:\n",
        "      loaded = json.load(f)\n",
        "    if isinstance(loaded, dict): d = loaded\n",
        "  except Exception: d = {}\n",
        "fbs = [u for u in json.loads(fb_raw) if isinstance(u, str) and u.strip() and u.strip() != url]\n",
        "old_primary = str(d.get('endpoint_url') or '').strip()\n",
        "if old_primary and old_primary != url and old_primary not in fbs:\n",
        "  fbs.append(old_primary)\n",
        "d['endpoint_url'] = url\n",
        "if fbs: d['fallback_urls'] = fbs[:2]\n",
        "else: d.pop('fallback_urls', None)\n",
        "t = p + '.tmp'\n",
        "with open(t, 'w', encoding='utf-8') as f:\n",
        "  json.dump(d, f, ensure_ascii=False, indent=2)\n",
        "  f.flush()\n",
        "  os.fsync(f.fileno())\n",
        "os.replace(t, p)\n",
        "try:\n",
        "  os.sync()\n",
        "except Exception:\n",
        "  pass\n",
        "print('SYNCED')\n",
    );

    let target_dir = format!("{}/{clean_id}", apps_dir.trim_end_matches('/'));
    Ok(format!(
        "python3 -c {} {} {} {}",
        shell_quote(sync_py),
        shell_quote(&target_dir),
        shell_quote(clean_url),
        shell_quote(&fb_json),
    ))
}

/// 将已打包的 `.tar.gz` 字节流原子部署到板端，并自动处理 `replaces`、图标缓存失效、桌面顺序保留与按需拉起。
pub async fn deploy_board_archive(
    apps_manager: &BoardAppsManager,
    archive_bytes: Vec<u8>,
    options: DeployOptions,
) -> DeviceResult<DeployOutcome> {
    let clean_app_id = validate_app_id(&options.app_id)?;
    let cfg = apps_manager.ssh_client().device_config();

    // 严禁借 `replaces` 误删任何预装或受保护系统应用。
    let mut validated_replaces = Vec::new();
    for old_id in &options.replaces {
        let valid_old = validate_app_id(old_id)?;
        if valid_old == clean_app_id {
            continue;
        }
        if is_app_protected_for_removal(&valid_old, "", &cfg) {
            return Err(DeviceError::ProtectedApp {
                app_id: valid_old,
                reason: "replaces 列表禁止包含受保护系统应用".to_string(),
            });
        }
        validated_replaces.push(valid_old);
    }

    let ssh = apps_manager.ssh_client();
    let active_host = match options.preferred_host.as_deref() {
        Some(host) if !host.trim().is_empty() => host.trim().to_string(),
        _ => {
            let probe = ssh.exec("true", ExecOptions::default(), None).await?;
            probe.host
        }
    };

    let remote_cmd = build_deploy_remote_script(
        &cfg.apps_dir,
        &clean_app_id,
        &validated_replaces,
        options.endpoint_url.as_deref(),
        &options.fallback_urls,
    )?;

    ssh.exec(
        &remote_cmd,
        ExecOptions {
            stdin: Some(archive_bytes),
            timeout: Duration::from_secs(60),
        },
        Some(&active_host),
    )
    .await?;

    apps_manager.invalidate_cached_icons(std::slice::from_ref(&clean_app_id), false);
    if !validated_replaces.is_empty() {
        apps_manager.invalidate_cached_icons(&validated_replaces, true);
    }

    let order_preserved = apps_manager
        .preserve_order_after_deploy(
            &clean_app_id,
            &validated_replaces,
            &active_host,
            !options.launch,
        )
        .await
        .unwrap_or(false);

    let mut launched = false;
    if options.launch {
        apps_manager
            .launch_app(&clean_app_id, Some(&active_host))
            .await?;
        launched = true;
    }

    Ok(DeployOutcome {
        active_host,
        app_id: clean_app_id,
        endpoint_url: options.endpoint_url,
        fallback_urls: options.fallback_urls,
        replaced_ids: validated_replaces,
        launched,
        order_preserved,
    })
}

/// 一站式打包插件 `board/` 并按需自动推算主/备端点后原子部署到板端。
pub async fn package_and_deploy_plugin(
    apps_manager: &BoardAppsManager,
    package_req: &PackageRequest,
    app_id: &str,
    replaces: &[String],
    endpoint_spec: Option<(u16, &str)>,
    launch: bool,
) -> DeviceResult<DeployOutcome> {
    let archive_bytes = package_board_app(package_req)?;
    let probe = apps_manager
        .ssh_client()
        .exec("true", ExecOptions::default(), None)
        .await?;
    let active_host = probe.host;

    let (endpoint_url, fallback_urls) = match endpoint_spec {
        Some((port, path)) if !path.trim().is_empty() => {
            let pair = resolve_endpoint_pair(&active_host, port, path);
            (pair.primary, pair.fallbacks)
        }
        _ => (None, Vec::new()),
    };

    deploy_board_archive(
        apps_manager,
        archive_bytes,
        DeployOptions {
            app_id: app_id.to_string(),
            replaces: replaces.to_vec(),
            endpoint_url,
            fallback_urls,
            launch,
            preferred_host: Some(active_host),
        },
    )
    .await
}

/// 独立热更新已安装板端应用的 `data/config.json` 主/备端点，返回是否成功同步（未安装时返回 `Ok(false)`）。
pub async fn sync_app_endpoints(
    apps_manager: &BoardAppsManager,
    app_id: &str,
    endpoint_url: &str,
    fallback_urls: &[String],
    preferred_host: Option<&str>,
) -> DeviceResult<bool> {
    let cfg = apps_manager.ssh_client().device_config();
    let cmd = build_sync_endpoints_script(&cfg.apps_dir, app_id, endpoint_url, fallback_urls)?;
    let out = apps_manager
        .ssh_client()
        .exec(
            &cmd,
            ExecOptions {
                stdin: None,
                timeout: Duration::from_secs(10),
            },
            preferred_host,
        )
        .await?;
    Ok(out.stdout_lossy().contains("SYNCED"))
}

fn validate_source_root(dir: &Path, label: &str) -> DeviceResult<()> {
    if !dir.exists() || !dir.is_dir() {
        return Err(DeviceError::NotFound(format!(
            "{label}不存在或不是目录: {}",
            dir.display()
        )));
    }
    Ok(())
}

fn verify_path_within_root(root_dir: &Path, candidate: &Path) -> DeviceResult<PathBuf> {
    let canonical_root = fs::canonicalize(root_dir)?;
    let canonical_target = fs::canonicalize(candidate).map_err(|_| {
        DeviceError::PathTraversal(format!(
            "符号链接目标无效或无法解析: {}",
            candidate.display()
        ))
    })?;
    if !canonical_target.starts_with(&canonical_root) {
        return Err(DeviceError::PathTraversal(format!(
            "禁止打包指向源目录之外的路径: {} -> {}",
            candidate.display(),
            canonical_target.display()
        )));
    }
    Ok(canonical_target)
}

fn collect_safe_files(
    root_dir: &Path,
    current_dir: &Path,
    archive_prefix: &str,
    skip_top_level_data: bool,
    out: &mut Vec<(String, PathBuf)>,
    seen_arcnames: &mut HashSet<String>,
) -> DeviceResult<()> {
    let mut entries: Vec<PathBuf> = fs::read_dir(current_dir)?
        .collect::<Result<Vec<_>, _>>()?
        .into_iter()
        .map(|entry| entry.path())
        .collect();
    entries.sort();

    for path in entries {
        let rel = path.strip_prefix(root_dir).map_err(|_| {
            DeviceError::PathTraversal(format!("路径不在根目录内: {}", path.display()))
        })?;
        let posix_rel = relative_path_to_safe_posix(rel)?;

        let file_name = path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or_default();
        if IGNORED_NAMES.contains(&file_name) {
            continue;
        }
        if skip_top_level_data && rel.components().count() == 1 && file_name == "data" {
            continue;
        }
        if path
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| IGNORED_EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str()))
        {
            continue;
        }

        let sym_meta = fs::symlink_metadata(&path)?;
        if sym_meta.file_type().is_symlink() {
            verify_path_within_root(root_dir, &path)?;
        }

        let meta = fs::metadata(&path)?;
        if meta.is_dir() {
            collect_safe_files(
                root_dir,
                &path,
                archive_prefix,
                skip_top_level_data,
                out,
                seen_arcnames,
            )?;
        } else if meta.is_file() {
            let arcname = if archive_prefix.is_empty() {
                posix_rel
            } else {
                format!("{archive_prefix}/{posix_rel}")
            };
            if seen_arcnames.insert(arcname.clone()) {
                out.push((arcname, path));
            }
        }
    }

    Ok(())
}

/// 将任意平台相对路径转换为安全 POSIX 归档路径，拦截 `..`、绝对路径与驱动器前缀。
pub fn relative_path_to_safe_posix(rel: &Path) -> DeviceResult<String> {
    let mut segments = Vec::new();
    for component in rel.components() {
        match component {
            Component::Normal(part) => {
                let text = part.to_str().ok_or_else(|| {
                    DeviceError::Package(format!("文件名包含非 UTF-8 字符: {}", rel.display()))
                })?;
                if text.contains('\0') || text == ".." || text.contains('\\') || text.contains('/') {
                    return Err(DeviceError::PathTraversal(format!(
                        "非法归档路径片段: {text:?}"
                    )));
                }
                segments.push(text);
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(DeviceError::PathTraversal(format!(
                    "归档路径包含非法穿越或根路径组件: {}",
                    rel.display()
                )));
            }
        }
    }
    if segments.is_empty() {
        return Err(DeviceError::PathTraversal("归档路径不能为空".to_string()));
    }
    Ok(segments.join("/"))
}
