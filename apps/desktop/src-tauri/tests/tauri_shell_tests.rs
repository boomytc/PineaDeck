use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use pinea_daemon::{
    read_running_daemon_meta, save_config_file, DaemonOptions, DaemonRuntimeMeta,
    DAEMON_META_FILE_NAME,
};
use pinea_deck_desktop_lib::commands::REGISTERED_COMMANDS;
use pinea_deck_desktop_lib::daemon_host::EmbeddedDaemonHost;
use pinea_deck_desktop_lib::tray::{format_tray_status_label, should_hide_to_tray};
use pinea_device::credential::MemorySecretStore;
use pinea_plugin_host::discovery::{discover_plugins, DiscoveredPlugin};
use pinea_protocol::{
    AppPaths, BoardConnectionState, BoardConnectionSummary, DaemonState, DaemonStatusSnapshot,
    PineaConfig, PluginHealth, PluginLifecycleState, PluginManifest, PluginSummary,
    ServiceAspectManifest, TrayConfig,
};
use tempfile::TempDir;
use tokio::net::TcpListener;

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(3)
        .expect("apps/desktop/src-tauri 应位于仓库根目录下 3 层")
        .to_path_buf()
}

fn test_paths(root: &Path) -> AppPaths {
    AppPaths {
        config_dir: root.join("config"),
        data_dir: root.join("data"),
        state_dir: root.join("state"),
        cache_dir: root.join("cache"),
        logs_dir: root.join("logs"),
    }
}

/// 从 `apps/desktop/src/api/client.ts` 中静态提取全部 Tauri `invoke` 命令名。
fn extract_client_ts_commands(source: &str) -> BTreeSet<String> {
    let mut commands = BTreeSet::new();

    for needle in ["this.call(", "this.call<", "this.invokeImpl<", "this.invokeImpl("] {
        let mut cursor = 0usize;
        while let Some(pos) = source[cursor..].find(needle) {
            let start = cursor + pos + needle.len();
            let rest = &source[start..];

            // 若带泛型参数（如 `this.call<Foo>(...)`），先定位紧随其后的 `(`
            let after_open_paren = if needle.ends_with('<') {
                match rest.find('(') {
                    Some(lp) => &rest[lp + 1..],
                    None => {
                        cursor = start;
                        continue;
                    }
                }
            } else {
                rest
            };

            // 仅采集首个参数为双引号字符串字面量的命令名（跳过变量参数如 `tauriCommand`）
            let trimmed = after_open_paren.trim_start();
            if let Some(after_q1) = trimmed.strip_prefix('"') {
                if let Some(q2) = after_q1.find('"') {
                    let candidate = &after_q1[..q2];
                    if !candidate.is_empty()
                        && candidate
                            .chars()
                            .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '_')
                    {
                        commands.insert(candidate.to_string());
                    }
                }
            }
            cursor = start;
        }
    }

    commands
}

#[test]
fn tauri_commands_match_frontend_client_ts_one_to_one() {
    let client_ts_path = repo_root().join("apps/desktop/src/api/client.ts");
    let source = fs::read_to_string(&client_ts_path).expect("读取 client.ts 失败");
    let frontend_commands = extract_client_ts_commands(&source);
    let backend_commands: BTreeSet<String> =
        REGISTERED_COMMANDS.iter().map(|s| (*s).to_string()).collect();

    assert!(
        frontend_commands.len() >= 30,
        "预期从 client.ts 提取不少于 30 个 Tauri 命令，实际: {}",
        frontend_commands.len()
    );
    assert!(
        frontend_commands.contains("get_daemon_base_url"),
        "前端必须调用 get_daemon_base_url 命令"
    );

    let missing_in_backend: Vec<_> = frontend_commands
        .difference(&backend_commands)
        .cloned()
        .collect();
    let unused_in_frontend: Vec<_> = backend_commands
        .difference(&frontend_commands)
        .cloned()
        .collect();

    assert!(
        missing_in_backend.is_empty(),
        "后端漏实现的 Tauri 命令: {missing_in_backend:?}"
    );
    assert!(
        unused_in_frontend.is_empty(),
        "前端未引用但后端多余注册的 Tauri 命令: {unused_in_frontend:?}"
    );
}

#[test]
fn sys_monitor_plugin_manifest_loads_all_three_aspects_cleanly() {
    let plugins_dir = repo_root().join("plugins");
    let yaml_path = plugins_dir.join("sys_monitor/plugin.yaml");
    let raw = fs::read_to_string(&yaml_path).expect("读取 plugins/sys_monitor/plugin.yaml 失败");

    let manifest = PluginManifest::from_yaml_str(&raw).expect("解析三切面 sys_monitor 清单失败");
    assert_eq!(manifest.id, "sys_monitor");

    // 1. Board 切面
    let board = manifest.board.as_ref().expect("缺少 board 切面");
    assert_eq!(board.dir, "board");
    assert_eq!(board.app_id, "sys_monitor");
    assert!(board.bundle_sdk);
    assert_eq!(board.replaces, vec!["pinea_deck".to_string()]);

    // 2. Service 切面
    match manifest.service.as_ref().expect("缺少 service 切面") {
        ServiceAspectManifest::Builtin {
            kind,
            endpoint_path,
            auto_sync_endpoint,
        } => {
            assert_eq!(kind, "sys_monitor");
            assert_eq!(
                endpoint_path.as_deref(),
                Some("/api/plugins/sys_monitor/telemetry")
            );
            assert!(*auto_sync_endpoint);
        }
        other => panic!("sys_monitor service 应为 builtin，实际: {other:?}"),
    }

    // 3. UI 切面
    let ui = manifest.ui.as_ref().expect("缺少 ui 切面");
    assert_eq!(ui.entry.as_deref(), Some("ui/dist/index.js"));
    assert_eq!(ui.declared_pages.len(), 1);
    assert_eq!(ui.declared_pages[0].id, "monitor");
    assert_eq!(ui.settings_schema.len(), 4);

    // 4. 通过 pinea-plugin-host 发现器完整扫描，确认零错误隔离且能解析 UI 入口资产
    let discovered = discover_plugins(Some(&plugins_dir), &[]);
    let sys_item = discovered
        .into_iter()
        .find_map(|item| match item {
            DiscoveredPlugin::Valid(valid) if valid.manifest.id == "sys_monitor" => Some(valid),
            DiscoveredPlugin::Broken(broken) if broken.id == "sys_monitor" => {
                panic!("sys_monitor 发现器隔离失败: {}", broken.error)
            }
            _ => None,
        })
        .expect("发现器未找到 sys_monitor 插件");

    let ui_layout = sys_item
        .ui_layout
        .expect("应成功解析 plugins/sys_monitor/ui/dist/index.js");
    assert_eq!(ui_layout.entry_rel_url, "index.js");
    assert!(ui_layout.asset_root.ends_with(Path::new("ui").join("dist")));
}

#[tokio::test]
async fn embedded_daemon_host_starts_binds_and_cleans_up_and_preserves_external_meta_on_port_conflict(
) {
    // 场景 A：端口空闲时正常启动、写入 daemon.json、响应本机回环请求，并在停机后干净移除 daemon.json
    {
        let tmp = TempDir::new().unwrap();
        let paths = test_paths(tmp.path());
        pinea_paths::ensure_dirs(&paths).unwrap();

        let probe = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let free_port = probe.local_addr().unwrap().port();
        drop(probe);

        let mut cfg = PineaConfig::default();
        cfg.server.host = "127.0.0.1".to_string();
        cfg.server.port = free_port;
        save_config_file(&paths, &cfg).unwrap();

        let ssh_dir = tmp.path().join("ssh");
        fs::create_dir_all(&ssh_dir).unwrap();
        let plugins_dir = repo_root().join("plugins");

        let host = EmbeddedDaemonHost::start_with_options(paths.clone(), move |p| {
            let mut opts = DaemonOptions::from_paths(p);
            opts.builtin_plugins_dir = Some(plugins_dir);
            opts.secret_store = Some(Some(Arc::new(MemorySecretStore::new())));
            opts.ssh_dir_override = Some(ssh_dir);
            opts
        })
        .await
        .expect("空闲端口应正常启动内嵌守护进程");

        assert!(!host.is_fallback_port_used());
        assert_eq!(host.bound_port(), free_port);
        assert_eq!(host.base_url(), format!("http://127.0.0.1:{free_port}"));

        let meta = read_running_daemon_meta(&paths).expect("正常启动应写入 daemon.json");
        assert_eq!(meta.http_port, free_port);

        host.shutdown().await;
        assert_eq!(host.runtime().state(), DaemonState::Stopped);
        assert!(
            !paths.state_dir.join(DAEMON_META_FILE_NAME).exists(),
            "优雅停机后应清理本进程写入的 daemon.json"
        );
    }

    // 场景 B：端口被外部实例占用时自动降级到空闲回环端口，绝不覆盖外部实例 daemon.json
    {
        let tmp = TempDir::new().unwrap();
        let paths = test_paths(tmp.path());
        pinea_paths::ensure_dirs(&paths).unwrap();

        let occupied = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let occupied_port = occupied.local_addr().unwrap().port();

        let mut cfg = PineaConfig::default();
        cfg.server.host = "127.0.0.1".to_string();
        cfg.server.port = occupied_port;
        save_config_file(&paths, &cfg).unwrap();

        // 模拟外部运行中守护进程持有的 daemon.json
        let external_meta = DaemonRuntimeMeta {
            pid: 999_999,
            http_port: occupied_port,
            started_at_ms: 1_700_000_000_000,
            version: "0.2.0".to_string(),
        };
        let meta_path = paths.state_dir.join(DAEMON_META_FILE_NAME);
        fs::write(
            &meta_path,
            serde_json::to_vec_pretty(&external_meta).unwrap(),
        )
        .unwrap();

        let ssh_dir = tmp.path().join("ssh");
        fs::create_dir_all(&ssh_dir).unwrap();
        let plugins_dir = repo_root().join("plugins");

        let host = EmbeddedDaemonHost::start_with_options(paths.clone(), move |p| {
            let mut opts = DaemonOptions::from_paths(p);
            opts.builtin_plugins_dir = Some(plugins_dir);
            opts.secret_store = Some(Some(Arc::new(MemorySecretStore::new())));
            opts.ssh_dir_override = Some(ssh_dir);
            opts
        })
        .await
        .expect("端口占用时应自动降级到空闲回环端口");

        assert!(host.is_fallback_port_used());
        assert_ne!(host.bound_port(), occupied_port);
        assert_eq!(
            host.base_url(),
            format!("http://127.0.0.1:{}", host.bound_port())
        );

        host.runtime()
            .update_config(pinea_daemon::ConfigPatch {
                theme: Some(pinea_protocol::ThemeMode::Dark),
                ..Default::default()
            })
            .await
            .unwrap();
        let disk = pinea_daemon::load_or_bootstrap_config(&paths).unwrap();
        assert_eq!(disk.server, cfg.server);
        assert_eq!(disk.theme, pinea_protocol::ThemeMode::Dark);

        // 外部 daemon.json 必须原封不动保留
        let preserved = read_running_daemon_meta(&paths).expect("外部 daemon.json 不得被删除");
        assert_eq!(preserved, external_meta);

        host.shutdown().await;

        // 停机后外部 daemon.json 依然完好
        let preserved_after =
            read_running_daemon_meta(&paths).expect("降级实例停机后不得删除外部 daemon.json");
        assert_eq!(preserved_after, external_meta);

        drop(occupied);
    }
}

#[test]
fn tray_status_formatting_and_close_to_tray_policy() {
    let snap_disconnected = DaemonStatusSnapshot {
        state: DaemonState::Running,
        pid: 1,
        version: "0.2.0".to_string(),
        http_port: 8895,
        started_at_ms: Some(1),
        board: BoardConnectionSummary::default(),
        running_plugins: vec![PluginSummary {
            id: "sys_monitor".to_string(),
            name: "系统监控副屏".to_string(),
            lifecycle_state: PluginLifecycleState::Running,
            health: PluginHealth::Healthy,
        }],
        degraded_reason: None,
    };
    assert_eq!(
        format_tray_status_label(&snap_disconnected),
        "设备：未连接 · 运行插件：1"
    );

    let mut snap_connected = snap_disconnected.clone();
    snap_connected.board = BoardConnectionSummary {
        state: BoardConnectionState::Connected,
        active_host: Some("10.79.64.1".to_string()),
        endpoint_kind: None,
        last_error: None,
    };
    assert_eq!(
        format_tray_status_label(&snap_connected),
        "设备：已连接 (10.79.64.1) · 运行插件：1"
    );

    let tray_on = TrayConfig {
        enabled: true,
        close_to_tray: true,
        start_minimized: false,
    };
    let tray_close_exit = TrayConfig {
        enabled: true,
        close_to_tray: false,
        start_minimized: false,
    };
    let tray_disabled = TrayConfig {
        enabled: false,
        close_to_tray: true,
        start_minimized: false,
    };

    assert!(should_hide_to_tray(&tray_on, false));
    assert!(!should_hide_to_tray(&tray_on, true));
    assert!(!should_hide_to_tray(&tray_close_exit, false));
    assert!(!should_hide_to_tray(&tray_disabled, false));
}

#[test]
fn desktop_crate_enables_custom_protocol_by_default_to_serve_dist_assets() {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let cargo_toml = fs::read_to_string(manifest_dir.join("Cargo.toml"))
        .expect("读取 src-tauri/Cargo.toml 失败");
    assert!(
        cargo_toml.contains(r#"default = ["custom-protocol"]"#),
        "默认必须启用 custom-protocol，避免 cargo run/make dev 尝试连接未启动的 devUrl 导致白屏"
    );
    assert!(
        cargo_toml.contains(r#"custom-protocol = ["tauri/custom-protocol"]"#),
        "必须映射 tauri/custom-protocol 特性"
    );
}

#[test]
fn tauri_conf_bundles_board_sdk_and_sys_monitor_resources() {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let tauri_conf = fs::read_to_string(manifest_dir.join("tauri.conf.json"))
        .expect("读取 tauri.conf.json 失败");
    assert!(tauri_conf.contains("board_sdk/pinea_board"));
    assert!(tauri_conf.contains("plugins/sys_monitor/plugin.yaml"));
    assert!(tauri_conf.contains("plugins/sys_monitor/ui/dist"));
}
