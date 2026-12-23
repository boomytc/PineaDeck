use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use pinea_protocol::{
    is_protected_app, AppPaths, BoardAppInfo, BoardAspectManifest, BoardConnectionState,
    BoardConnectionSummary, BoardEndpoint, BoardEndpointKind, DaemonEvent, DaemonState,
    DaemonStatusSnapshot, DeviceConfig, LogEntry, LogLevel, MirrorKeyAction, MirrorKeyEvent,
    MirrorState, MirrorStatus, MirrorTouchAction, MirrorTouchEvent, PineaConfig, PluginHealth,
    PluginLifecycleState, PluginManifest, PluginPageDeclaration, PluginRuntimeInfo, PluginSource,
    PluginSummary, ServiceAspectManifest,
    SettingFieldSchema, SettingFieldType, SettingSelectOption, SshAuthMode, SshRuntimeCredential,
    ThemeMode, UiAspectManifest, IMMUTABLE_PROTECTED_APP_IDS,
};

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .expect("无法定位仓库根目录")
        .to_path_buf()
}

#[test]
fn app_paths_json_roundtrip_and_derived_paths() {
    let paths = AppPaths {
        config_dir: PathBuf::from("/tmp/pinea/config"),
        data_dir: PathBuf::from("/tmp/pinea/data"),
        state_dir: PathBuf::from("/tmp/pinea/state"),
        cache_dir: PathBuf::from("/tmp/pinea/cache"),
        logs_dir: PathBuf::from("/tmp/pinea/logs"),
    };

    let json = serde_json::to_string(&paths).expect("序列化 AppPaths 失败");
    let decoded: AppPaths = serde_json::from_str(&json).expect("反序列化 AppPaths 失败");
    assert_eq!(decoded, paths);
    assert_eq!(
        decoded.config_file(),
        PathBuf::from("/tmp/pinea/config/config.yaml")
    );
    assert_eq!(
        decoded.local_config_file(),
        PathBuf::from("/tmp/pinea/config/config.local.yaml")
    );
    assert_eq!(
        decoded.plugin_settings_dir(),
        PathBuf::from("/tmp/pinea/data/plugin_settings")
    );
    assert_eq!(
        decoded.plugin_settings_file("sys_monitor"),
        PathBuf::from("/tmp/pinea/data/plugin_settings/sys_monitor.json")
    );
    assert_eq!(
        decoded.icon_cache_dir(),
        PathBuf::from("/tmp/pinea/cache/board_icons")
    );
    assert_eq!(
        decoded.daemon_log_file(),
        PathBuf::from("/tmp/pinea/logs/daemon.log")
    );
}

#[test]
fn daemon_snapshot_and_events_json_roundtrip() {
    let snapshot = DaemonStatusSnapshot {
        state: DaemonState::Running,
        pid: 4242,
        version: "0.2.0".to_string(),
        http_port: 8895,
        started_at_ms: Some(1_760_000_000_000),
        board: BoardConnectionSummary {
            state: BoardConnectionState::Connected,
            active_host: Some("10.79.64.1".to_string()),
            endpoint_kind: Some(BoardEndpointKind::Usb),
            last_error: None,
        },
        running_plugins: vec![PluginSummary {
            id: "sys_monitor".to_string(),
            name: "系统监控副屏".to_string(),
            lifecycle_state: PluginLifecycleState::Running,
            health: PluginHealth::Healthy,
        }],
        degraded_reason: None,
    };

    let events = vec![
        DaemonEvent::DaemonStateChanged(snapshot.clone()),
        DaemonEvent::DeviceStatusChanged(snapshot.board.clone()),
        DaemonEvent::PluginStateChanged(PluginRuntimeInfo {
            id: "sys_monitor".to_string(),
            name: "系统监控副屏".to_string(),
            version: "0.2.0".to_string(),
            source: PluginSource::Builtin,
            enabled: true,
            lifecycle_state: PluginLifecycleState::Running,
            health: PluginHealth::Healthy,
            board_installed: true,
            ui_bundle_url: Some("http://127.0.0.1:8895/api/plugins/sys_monitor/ui/index.js".to_string()),
            external_web_url: None,
            last_error: None,
        }),
        DaemonEvent::LogAppended(LogEntry {
            timestamp_ms: 1_760_000_001_234,
            level: LogLevel::Info,
            source: "daemon".to_string(),
            plugin_id: Some("sys_monitor".to_string()),
            message: "插件已启动".to_string(),
        }),
        DaemonEvent::MirrorStateChanged(MirrorStatus {
            state: MirrorState::Streaming,
            host: Some("10.79.64.1".to_string()),
            fps: 9.8,
            target_fps: 10,
            quality: 75,
            viewers: 1,
            osd_active: false,
            kbps: 142.5,
            last_error: None,
        }),
    ];

    for event in &events {
        let value = serde_json::to_value(event).expect("序列化 DaemonEvent 失败");
        assert!(value.get("type").is_some(), "事件必须包含 type 判别标签");
        assert!(value.get("payload").is_some(), "事件必须包含 payload 字段");
        let decoded: DaemonEvent =
            serde_json::from_value(value).expect("反序列化 DaemonEvent 失败");
        assert_eq!(&decoded, event);
    }

    // 验证 started_at 别名兼容
    let alias_json = r#"{
        "state": "degraded",
        "pid": 100,
        "version": "0.2.0",
        "http_port": 8895,
        "started_at": 1700000000000,
        "board": {"state": "disconnected", "active_host": null, "endpoint_kind": null, "last_error": null},
        "running_plugins": [],
        "degraded_reason": "板端未连接"
    }"#;
    let parsed: DaemonStatusSnapshot =
        serde_json::from_str(alias_json).expect("兼容解析 started_at 别名失败");
    assert_eq!(parsed.state, DaemonState::Degraded);
    assert_eq!(parsed.started_at_ms, Some(1_700_000_000_000));
    assert_eq!(parsed.degraded_reason.as_deref(), Some("板端未连接"));
}

#[test]
fn device_config_never_serializes_plaintext_password() {
    let yaml_with_legacy_password = r#"
hosts:
  - "10.79.64.1"
port: 22
user: "root"
auth_mode: "password"
password: "super-secret-password-999"
ssh_key_path: ""
connect_timeout_s: 4
"#;

    let device: DeviceConfig =
        serde_yaml::from_str(yaml_with_legacy_password).expect("解析 DeviceConfig 失败");
    assert_eq!(device.auth_mode, SshAuthMode::PasswordMemory);

    let json = serde_json::to_string(&device).expect("序列化 DeviceConfig 失败");
    assert!(
        !json.contains("super-secret-password-999"),
        "序列化 JSON 不得包含明文密码"
    );
    assert!(
        !json.contains("\"password\""),
        "序列化 JSON 不得包含 password 字段"
    );

    let yaml_out = serde_yaml::to_string(&device).expect("序列化 YAML 失败");
    assert!(
        !yaml_out.contains("super-secret-password-999"),
        "序列化 YAML 不得包含明文密码"
    );
    assert!(
        !yaml_out.contains("password:"),
        "序列化 YAML 不得包含 password 键"
    );

    let cred = SshRuntimeCredential::new("top-secret-token");
    let debug_text = format!("{cred:?}");
    assert!(
        !debug_text.contains("top-secret-token"),
        "Debug 输出不得泄露内存凭据明文"
    );
    assert!(debug_text.contains("<redacted>"));
    assert_eq!(cred.expose_secret(), "top-secret-token");
}

#[test]
fn device_and_mirror_types_roundtrip() {
    let endpoint = BoardEndpoint {
        kind: BoardEndpointKind::Lan,
        board_host: "192.168.1.42".to_string(),
        host_ip: "192.168.1.10".to_string(),
        base_url: "http://192.168.1.10:8895".to_string(),
        reachable: true,
    };
    let app = BoardAppInfo {
        id: "sys_monitor".to_string(),
        name: "系统监控".to_string(),
        version: "0.2.0".to_string(),
        author: "PineaDeck".to_string(),
        description: "副屏监控".to_string(),
        icon_path: Some("/maixapp/apps/sys_monitor/assets/icon.png".to_string()),
        icon_hash: Some("sha256:abc".to_string()),
        running: true,
        protected: false,
        order_index: Some(1),
    };
    let touch = MirrorTouchEvent {
        action: MirrorTouchAction::Tap,
        x: 120,
        y: 240,
        duration_ms: Some(60),
    };
    let key = MirrorKeyEvent {
        key: "func".to_string(),
        action: MirrorKeyAction::LongPress,
        hold_ms: Some(800),
    };

    assert_eq!(
        serde_json::from_str::<BoardEndpoint>(&serde_json::to_string(&endpoint).unwrap()).unwrap(),
        endpoint
    );
    assert_eq!(
        serde_json::from_str::<BoardAppInfo>(&serde_json::to_string(&app).unwrap()).unwrap(),
        app
    );
    assert_eq!(
        serde_json::from_str::<MirrorTouchEvent>(&serde_json::to_string(&touch).unwrap()).unwrap(),
        touch
    );
    assert_eq!(
        serde_json::from_str::<MirrorKeyEvent>(&serde_json::to_string(&key).unwrap()).unwrap(),
        key
    );
}

#[test]
fn plugin_manifest_backward_compatible_with_sys_monitor_yaml() {
    let manifest_path = repo_root().join("plugins/sys_monitor/plugin.yaml");
    let raw_yaml = std::fs::read_to_string(&manifest_path)
        .unwrap_or_else(|err| panic!("读取 {:?} 失败: {err}", manifest_path));

    let manifest = PluginManifest::from_yaml_str(&raw_yaml)
        .expect("兼容解析现有 plugins/sys_monitor/plugin.yaml 失败");

    assert_eq!(manifest.id, "sys_monitor");
    assert_eq!(manifest.version, "0.2.0");

    let board = manifest.board.as_ref().expect("应存在 board 切面");
    assert_eq!(board.dir, "board");
    assert_eq!(board.app_id, "sys_monitor");
    assert!(board.bundle_sdk);

    match manifest.service.as_ref().expect("旧版 host 应自动映射为 service 切面") {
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
        other => panic!("期望映射为 Builtin 服务切面，实际为: {other:?}"),
    }

    let schema = manifest.effective_settings_schema();
    assert_eq!(schema.len(), 4);
    assert_eq!(schema[0].key, "interval_s");
    assert_eq!(schema[0].field_type, SettingFieldType::Number);
    assert_eq!(schema[2].key, "preferred_nic_prefixes");
    assert_eq!(schema[2].field_type, SettingFieldType::StringList);

    // 序列化后往返保持完全一致
    let json = serde_json::to_string(&manifest).expect("序列化 PluginManifest 失败");
    let roundtrip = PluginManifest::from_json_str(&json).expect("往返反序列化 PluginManifest 失败");
    assert_eq!(roundtrip, manifest);
}

#[test]
fn plugin_manifest_three_aspect_external_process_roundtrip() {
    let mut env = BTreeMap::new();
    env.insert("RUST_LOG".to_string(), "info".to_string());

    let manifest = PluginManifest {
        id: "sample_agent".to_string(),
        name: "示例插件".to_string(),
        version: "1.0.0".to_string(),
        author: "PineaDeck".to_string(),
        description: "外部进程型多切面插件示例".to_string(),
        board: Some(BoardAspectManifest {
            dir: "board".to_string(),
            app_id: "sample_agent".to_string(),
            bundle_sdk: true,
            replaces: vec!["legacy_agent".to_string()],
        }),
        service: Some(ServiceAspectManifest::ExternalProcess {
            command: vec![
                "python3".to_string(),
                "-m".to_string(),
                "sample_agent".to_string(),
            ],
            cwd: Some("service".to_string()),
            env,
            health_url: Some("http://127.0.0.1:9100/health".to_string()),
            web_url: Some("http://127.0.0.1:9100".to_string()),
            stop_timeout_ms: 8_000,
            auto_start: true,
        }),
        ui: Some(UiAspectManifest {
            entry: Some("ui/dist/index.js".to_string()),
            declared_pages: vec![PluginPageDeclaration {
                id: "timeline".to_string(),
                title: "事件时间线".to_string(),
                icon: Some("clock".to_string()),
                order: 10,
            }],
            settings_schema: vec![SettingFieldSchema {
                key: "mode".to_string(),
                label: "采集模式".to_string(),
                field_type: SettingFieldType::Select,
                default: serde_json::json!("balanced"),
                description: "选择功耗与延迟平衡模式".to_string(),
                placeholder: String::new(),
                min: None,
                max: None,
                step: None,
                options: vec![
                    SettingSelectOption {
                        label: "均衡".to_string(),
                        value: "balanced".to_string(),
                    },
                    SettingSelectOption {
                        label: "高性能".to_string(),
                        value: "fast".to_string(),
                    },
                ],
            }],
            external_web_url: Some("http://127.0.0.1:9100".to_string()),
        }),
    };

    manifest.validate().expect("合法三切面清单应通过校验");

    let yaml = serde_yaml::to_string(&manifest).expect("序列化 YAML 失败");
    let decoded_yaml = PluginManifest::from_yaml_str(&yaml).expect("反序列化 YAML 失败");
    assert_eq!(decoded_yaml, manifest);

    let json = serde_json::to_string(&manifest).expect("序列化 JSON 失败");
    let decoded_json = PluginManifest::from_json_str(&json).expect("反序列化 JSON 失败");
    assert_eq!(decoded_json, manifest);
}

#[test]
fn plugin_manifest_rejects_invalid_identifiers_and_duplicates() {
    let invalid_id_yaml = r#"
id: "../escape"
name: 非法插件
version: "0.1.0"
"#;
    assert!(PluginManifest::from_yaml_str(invalid_id_yaml).is_err());

    let padded_id_yaml = r#"
id: " sys_monitor "
name: 含首尾空白 ID
version: "0.1.0"
"#;
    assert!(PluginManifest::from_yaml_str(padded_id_yaml).is_err());

    let newline_id_yaml = "id: \"sys_monitor\\n\"\nname: 含换行 ID\nversion: \"0.1.0\"\n";
    assert!(PluginManifest::from_yaml_str(newline_id_yaml).is_err());

    let newline_app_id_yaml = "id: valid_plugin\nname: 含换行 app_id\nversion: \"0.1.0\"\nboard:\n  dir: board\n  app_id: \"sys_monitor\\n\"\n";
    assert!(PluginManifest::from_yaml_str(newline_app_id_yaml).is_err());

    let empty_cmd_yaml = r#"
id: bad_ext
name: 空命令插件
version: "0.1.0"
service:
  type: external_process
  command: []
"#;
    assert!(PluginManifest::from_yaml_str(empty_cmd_yaml).is_err());

    let dup_page_yaml = r#"
id: dup_ui
name: 重复页面插件
version: "0.1.0"
ui:
  declared_pages:
    - id: home
      title: 首页1
    - id: home
      title: 首页2
"#;
    assert!(PluginManifest::from_yaml_str(dup_page_yaml).is_err());
}

#[test]
fn pinea_config_parses_complete_yaml_and_enforces_immutable_protection() {
    let raw_yaml = r#"
server:
  host: "0.0.0.0"
  port: 8895

board:
  hosts:
    - "10.79.64.1"
  port: 22
  user: "root"
  auth_mode: "key"
  ssh_key_path: ""
  connect_timeout_s: 4
  apps_dir: "/maixapp/apps"
  preinstalled_authors:
    - "Sipeed"
    - "Sipeed Ltd"
    - "ModelBest"
    - "neucrack"
  protected_app_ids:
    - "launcher"
    - "settings"
    - "app_store"

mirror:
  default_fps: 10
  default_quality: 75
  max_viewers: 4
  idle_stop_delay_s: 3.0
  touch_watchdog_s: 10.0
  min_tap_ms: 50

tray:
  enabled: true
  close_to_tray: true
  start_minimized: false

theme: system
external_plugins: []
"#;

    let cfg = PineaConfig::from_yaml_str(raw_yaml).expect("解析完整示例配置 YAML 失败");
    assert_eq!(cfg.server.host, "0.0.0.0");
    assert_eq!(cfg.server.port, 8895);
    assert_eq!(cfg.board.hosts, vec!["10.79.64.1".to_string()]);
    assert_eq!(cfg.board.auth_mode, SshAuthMode::Key);
    assert_eq!(cfg.mirror.default_fps, 10);
    assert_eq!(cfg.theme, ThemeMode::System);
    assert!(cfg.tray.enabled);
    assert!(cfg.tray.close_to_tray);

    // 即使清空配置中的保护列表，硬编码预装核心应用和作者依然受保护
    let mut empty_guard_cfg = cfg.board.clone();
    empty_guard_cfg.protected_app_ids.clear();
    empty_guard_cfg.preinstalled_authors.clear();

    for app_id in IMMUTABLE_PROTECTED_APP_IDS {
        assert!(
            is_protected_app(app_id, "unknown", &empty_guard_cfg),
            "硬编码保护列表中的 {app_id} 必须禁止卸载"
        );
    }
    assert!(is_protected_app("custom_id", "Sipeed Ltd", &empty_guard_cfg));
    assert!(is_protected_app("custom_id", "ModelBest", &empty_guard_cfg));
    assert!(!is_protected_app("sys_monitor", "PineaDeck", &empty_guard_cfg));
}

#[test]
fn device_config_defaults_to_memory_password_and_dual_usb_hosts() {
    let default_cfg = DeviceConfig::default();
    assert_eq!(default_cfg.auth_mode, SshAuthMode::PasswordMemory);
    assert_eq!(
        default_cfg.hosts,
        vec!["10.79.64.1".to_string(), "10.79.63.1".to_string()]
    );
}
