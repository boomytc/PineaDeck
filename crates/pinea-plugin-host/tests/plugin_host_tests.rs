use std::fs;
use std::io::Read;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use pinea_plugin_host::error::PluginHostError;
use pinea_plugin_host::{
    NoopBuiltinServiceController, PluginHost, PluginHostConfig, PluginLogSink,
};
use pinea_protocol::{
    DaemonEvent, ExternalPluginEntry, LogLevel, PluginHealth, PluginLifecycleState, PluginSource,
};
use serde_json::json;
use tempfile::TempDir;
use tokio::sync::broadcast;
use tokio::time::{sleep, timeout};
use tokio_util::sync::CancellationToken;

type RecordedLog = (LogLevel, String, Option<String>, String);

#[derive(Default)]
struct RecordingLogSink {
    entries: Mutex<Vec<RecordedLog>>,
}

impl RecordingLogSink {
    fn snapshot(&self) -> Vec<RecordedLog> {
        self.entries
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    }
}

impl PluginLogSink for RecordingLogSink {
    fn emit(&self, level: LogLevel, source: &str, plugin_id: Option<&str>, message: String) {
        if let Ok(mut guard) = self.entries.lock() {
            guard.push((
                level,
                source.to_string(),
                plugin_id.map(str::to_string),
                message,
            ));
        }
    }
}

/// 跨平台子进程测试辅助入口：仅由测试自身显式 `--ignored --exact` 拉起。
#[test]
#[ignore]
fn helper_child_process() {
    let mode = std::env::var("PINEA_HELPER_MODE").unwrap_or_else(|_| "echo_wait".to_string());
    match mode.as_str() {
        "crash_nonzero" => {
            eprintln!("HELPER_CRASH_STDERR");
            std::process::exit(42);
        }
        "lock_cwd" => {
            let lock = fs::File::create("running.lock").unwrap();
            lock.lock().unwrap();
            fs::write("ready", b"ready").unwrap();
            std::io::stdin().read_to_end(&mut Vec::new()).unwrap();
        }
        _ => {
            println!("HELPER_STDOUT_READY");
            eprintln!("HELPER_STDERR_READY");
            let mut buf = Vec::new();
            let _ = std::io::stdin().read_to_end(&mut buf);
        }
    }
}

fn write_file(path: &Path, content: &str) {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).expect("create parent");
    }
    fs::write(path, content).expect("write file");
}

#[tokio::test]
async fn discovers_builtin_external_and_isolates_broken_and_duplicate_plugins() {
    let tmp = TempDir::new().expect("tempdir");
    let builtin_dir = tmp.path().join("plugins");
    let external_ok_dir = tmp.path().join("ext_ok");
    let external_dup_dir = tmp.path().join("ext_dup");
    let data_dir = tmp.path().join("data");

    // 1. 合法内置插件（含自动探测的 ui/dist/index.js）
    write_file(
        &builtin_dir.join("alpha/plugin.yaml"),
        r#"
id: alpha
name: Alpha 插件
version: "1.0.0"
author: Pinea
description: 内置合法插件
service:
  type: builtin
  kind: alpha
  endpoint_path: /api/plugins/alpha/data
settings_schema:
  - key: interval_s
    label: 周期
    type: number
    default: 2.0
    min: 0.5
    max: 10.0
  - key: mode
    label: 模式
    type: select
    default: fast
    options:
      - label: 快速
        value: fast
      - label: 节能
        value: eco
"#,
    );
    write_file(
        &builtin_dir.join("alpha/ui/dist/index.js"),
        "export default { id: 'alpha' };",
    );

    // 2. 损坏内置插件（非法 YAML）
    write_file(
        &builtin_dir.join("broken_yaml/plugin.yaml"),
        "id: [invalid yaml ::::",
    );

    // 3. 外部目录插件（合法）
    write_file(
        &external_ok_dir.join("plugin.yaml"),
        r#"
id: beta_ext
name: Beta 外部插件
version: "0.3.0"
ui:
  entry: ui/dist/index.js
"#,
    );
    write_file(
        &external_ok_dir.join("ui/dist/index.js"),
        "export default { id: 'beta_ext' };",
    );

    // 4. 与内置 alpha 冲突的外部目录插件（重复 ID）
    write_file(
        &external_dup_dir.join("plugin.yaml"),
        r#"
id: alpha
name: 冲突的 Alpha
version: "9.9.9"
"#,
    );

    let (event_tx, _) = broadcast::channel(64);
    let log_sink = Arc::new(RecordingLogSink::default());
    let host = PluginHost::new(
        PluginHostConfig {
            builtin_plugins_dir: Some(builtin_dir),
            data_dir,
        },
        event_tx,
        log_sink.clone(),
        Arc::new(NoopBuiltinServiceController),
        CancellationToken::new(),
    );

    let external_entries = vec![
        ExternalPluginEntry {
            path: external_ok_dir.to_string_lossy().into_owned(),
            ..Default::default()
        },
        ExternalPluginEntry {
            path: external_dup_dir.to_string_lossy().into_owned(),
            ..Default::default()
        },
        ExternalPluginEntry {
            id: "cmd_worker".to_string(),
            name: "命令插件".to_string(),
            command: vec!["echo".to_string(), "ok".to_string()],
            ..Default::default()
        },
    ];

    let list = host.reload_all(external_entries.clone()).await;

    // 合法插件均正常加载
    let alpha = list.iter().find(|p| p.runtime.id == "alpha").expect("alpha");
    assert_eq!(alpha.runtime.source, PluginSource::Builtin);
    assert!(alpha.runtime.enabled);
    assert!(alpha
        .runtime
        .ui_bundle_url
        .as_deref()
        .is_some_and(|u| u.starts_with("/api/plugins/alpha/ui/index.js?v=")));

    let beta = list
        .iter()
        .find(|p| p.runtime.id == "beta_ext")
        .expect("beta_ext");
    assert_eq!(beta.runtime.source, PluginSource::External);
    assert!(beta.runtime.enabled);

    let cmd_worker = list
        .iter()
        .find(|p| p.runtime.id == "cmd_worker")
        .expect("cmd_worker");
    assert_eq!(cmd_worker.service_type.as_deref(), Some("external_process"));

    // 损坏插件与重复 ID 插件均被隔离，未崩溃宿主
    let broken_count = list
        .iter()
        .filter(|p| {
            p.runtime.lifecycle_state == PluginLifecycleState::Error
                && p.runtime.health == PluginHealth::Unhealthy
                && p.runtime.last_error.is_some()
        })
        .count();
    assert_eq!(broken_count, 2);

    // 日志中记录了隔离错误
    let logs = log_sink.snapshot();
    assert!(logs.iter().any(|(_, _, _, msg)| msg.contains("重复插件 ID")));

    // 再次重载应递增 ui_reload_token
    let url_v1 = alpha.runtime.ui_bundle_url.clone().unwrap();
    let list_v2 = host.reload_all(external_entries).await;
    let url_v2 = list_v2
        .iter()
        .find(|p| p.runtime.id == "alpha")
        .unwrap()
        .runtime
        .ui_bundle_url
        .clone()
        .unwrap();
    assert_ne!(url_v1, url_v2);
}

#[tokio::test]
async fn settings_merge_validation_and_persistence() {
    let tmp = TempDir::new().expect("tempdir");
    let builtin_dir = tmp.path().join("plugins");
    let data_dir = tmp.path().join("data");

    write_file(
        &builtin_dir.join("cfg_plug/plugin.yaml"),
        r#"
id: cfg_plug
name: 配置测试插件
version: "1.0.0"
settings_schema:
  - key: interval_s
    label: 周期
    type: number
    default: 1.5
    min: 0.5
    max: 5.0
  - key: enabled_flag
    label: 开关
    type: boolean
    default: true
  - key: tags
    label: 标签
    type: string_list
    default: ["a", "b"]
  - key: mode
    label: 模式
    type: select
    default: auto
    options:
      - label: 自动
        value: auto
      - label: 手动
        value: manual
"#,
    );

    let (event_tx, _) = broadcast::channel(16);
    let host = PluginHost::new(
        PluginHostConfig {
            builtin_plugins_dir: Some(builtin_dir),
            data_dir: data_dir.clone(),
        },
        event_tx,
        Arc::new(RecordingLogSink::default()),
        Arc::new(NoopBuiltinServiceController),
        CancellationToken::new(),
    );
    host.reload_all(Vec::new()).await;

    // 默认值合并
    let defaults = host.get_settings("cfg_plug").expect("defaults");
    assert_eq!(defaults["interval_s"], json!(1.5));
    assert_eq!(defaults["enabled_flag"], json!(true));
    assert_eq!(defaults["tags"], json!(["a", "b"]));
    assert_eq!(defaults["mode"], json!("auto"));

    // 越界值被拦截
    let err = host
        .save_settings("cfg_plug", &json!({ "interval_s": 99.0 }))
        .await
        .unwrap_err();
    assert!(matches!(err, PluginHostError::InvalidSettings(_)));

    // 非法选项被拦截
    let err = host
        .save_settings("cfg_plug", &json!({ "mode": "illegal" }))
        .await
        .unwrap_err();
    assert!(matches!(err, PluginHostError::InvalidSettings(_)));

    // 错误类型被拦截
    let err = host
        .save_settings("cfg_plug", &json!({ "tags": [123] }))
        .await
        .unwrap_err();
    assert!(matches!(err, PluginHostError::InvalidSettings(_)));

    // 合法更新原子落盘并持久化
    let saved = host
        .save_settings(
            "cfg_plug",
            &json!({ "interval_s": 3.0, "enabled_flag": false, "mode": "manual" }),
        )
        .await
        .expect("save ok");
    assert_eq!(saved["interval_s"], json!(3.0));
    assert_eq!(saved["enabled_flag"], json!(false));
    assert_eq!(saved["mode"], json!("manual"));
    assert_eq!(saved["tags"], json!(["a", "b"]));
    assert!(data_dir.join("plugin_settings/cfg_plug.json").is_file());

    let reloaded = host.get_settings("cfg_plug").expect("reload settings");
    assert_eq!(reloaded["interval_s"], json!(3.0));
    assert_eq!(reloaded["mode"], json!("manual"));
}

#[tokio::test]
async fn external_process_lifecycle_logs_crash_and_cancellation() {
    let tmp = TempDir::new().expect("tempdir");
    let ext_wait_dir = tmp.path().join("ext_wait");
    let ext_crash_dir = tmp.path().join("ext_crash");
    let data_dir = tmp.path().join("data");
    let current_exe = std::env::current_exe().expect("current_exe");
    let exe_yaml = serde_json::to_string(&current_exe.to_string_lossy().into_owned()).unwrap();

    write_file(
        &ext_wait_dir.join("plugin.yaml"),
        &format!(
            r#"
id: proc_wait
name: 长驻外部子进程
version: "0.1.0"
service:
  type: external_process
  command: [{exe_yaml}, "--exact", "helper_child_process", "--ignored", "--nocapture"]
  env:
    PINEA_HELPER_MODE: echo_wait
  stop_timeout_ms: 1500
  auto_start: true
"#
        ),
    );

    write_file(
        &ext_crash_dir.join("plugin.yaml"),
        &format!(
            r#"
id: proc_crash
name: 异常退出子进程
version: "0.1.0"
service:
  type: external_process
  command: [{exe_yaml}, "--exact", "helper_child_process", "--ignored", "--nocapture"]
  env:
    PINEA_HELPER_MODE: crash_nonzero
  stop_timeout_ms: 1000
  auto_start: false
"#
        ),
    );

    let (event_tx, mut event_rx) = broadcast::channel(64);
    let log_sink = Arc::new(RecordingLogSink::default());
    let cancel = CancellationToken::new();
    let host = PluginHost::new(
        PluginHostConfig {
            builtin_plugins_dir: None,
            data_dir,
        },
        event_tx,
        log_sink.clone(),
        Arc::new(NoopBuiltinServiceController),
        cancel.clone(),
    );

    host.reload_all(vec![
        ExternalPluginEntry {
            path: ext_wait_dir.to_string_lossy().into_owned(),
            ..Default::default()
        },
        ExternalPluginEntry {
            path: ext_crash_dir.to_string_lossy().into_owned(),
            ..Default::default()
        },
    ])
    .await;

    // auto_start 拉起 proc_wait
    host.start_auto_start_plugins().await;

    // 等待子进程 stdout/stderr 写入日志接收器
    let got_logs = timeout(Duration::from_secs(5), async {
        loop {
            let logs = log_sink.snapshot();
            let has_out = logs
                .iter()
                .any(|(lvl, _, pid, msg)| {
                    *lvl == LogLevel::Info
                        && pid.as_deref() == Some("proc_wait")
                        && msg.contains("HELPER_STDOUT_READY")
                });
            let has_err = logs
                .iter()
                .any(|(lvl, _, pid, msg)| {
                    *lvl == LogLevel::Warn
                        && pid.as_deref() == Some("proc_wait")
                        && msg.contains("HELPER_STDERR_READY")
                });
            if has_out && has_err {
                return true;
            }
            sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .unwrap_or(false);
    assert!(got_logs, "应捕获外部子进程 stdout/stderr 日志");

    // 启动必然异常退出的 proc_crash，验证状态切换为 Error 并推送 PluginStateChanged，
    // 且不会因快速退出竞态被 start_plugin 覆盖回 Running
    let _ = host.start_plugin("proc_crash").await.expect("start crash");
    let saw_crash_event = timeout(Duration::from_secs(5), async {
        while let Ok(ev) = event_rx.recv().await {
            if let DaemonEvent::PluginStateChanged(info) = ev {
                if info.id == "proc_crash"
                    && info.lifecycle_state == PluginLifecycleState::Error
                    && info.health == PluginHealth::Unhealthy
                {
                    return true;
                }
            }
        }
        false
    })
    .await
    .unwrap_or(false);
    assert!(saw_crash_event, "异常退出应推送 Error 状态事件");
    let crash_view = host.get_plugin_view("proc_crash").unwrap();
    assert_eq!(crash_view.runtime.lifecycle_state, PluginLifecycleState::Error);
    assert_eq!(crash_view.runtime.health, PluginHealth::Unhealthy);

    // 触发根 CancellationToken 优雅停止并回收 proc_wait
    cancel.cancel();
    let stopped_ok = timeout(Duration::from_secs(5), async {
        loop {
            let view = host.get_plugin_view("proc_wait").unwrap();
            if view.runtime.lifecycle_state == PluginLifecycleState::Stopped {
                return true;
            }
            sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .unwrap_or(false);
    assert!(stopped_ok, "CancellationToken 取消后外部子进程应优雅停止并转为 Stopped");
}

#[tokio::test]
async fn ui_asset_resolution_blocks_path_traversal_and_symlink_escape() {
    let tmp = TempDir::new().expect("tempdir");
    let builtin_dir = tmp.path().join("plugins");
    let data_dir = tmp.path().join("data");
    let secret_outside = tmp.path().join("outside_secret.txt");
    write_file(&secret_outside, "TOP_SECRET");

    write_file(
        &builtin_dir.join("ui_plug/plugin.yaml"),
        r#"
id: ui_plug
name: UI 安全测试插件
version: "1.0.0"
ui:
  entry: ui/dist/index.js
"#,
    );
    write_file(
        &builtin_dir.join("ui_plug/ui/package.json"),
        r#"{ "name": "should-never-be-exposed" }"#,
    );
    write_file(
        &builtin_dir.join("ui_plug/ui/src/index.ts"),
        "export const source = true;",
    );
    write_file(
        &builtin_dir.join("ui_plug/ui/dist/index.js"),
        "export const ok = true;",
    );

    #[cfg(unix)]
    {
        let symlink_path = builtin_dir.join("ui_plug/ui/dist/escape.js");
        std::os::unix::fs::symlink(&secret_outside, &symlink_path).expect("create symlink");
    }

    let (event_tx, _) = broadcast::channel(16);
    let host = PluginHost::new(
        PluginHostConfig {
            builtin_plugins_dir: Some(builtin_dir),
            data_dir,
        },
        event_tx,
        Arc::new(RecordingLogSink::default()),
        Arc::new(NoopBuiltinServiceController),
        CancellationToken::new(),
    );
    host.reload_all(Vec::new()).await;

    // 产物目录已收紧至 ui/dist，入口相对路径为 index.js
    let ok_asset = host
        .resolve_ui_asset("ui_plug", "index.js")
        .expect("valid asset");
    assert_eq!(ok_asset.content_type, "application/javascript; charset=utf-8");

    // 严禁读取 ui/dist 之外的 package.json、ui/src 或 plugin.yaml
    assert!(matches!(
        host.resolve_ui_asset("ui_plug", "package.json"),
        Err(PluginHostError::NotFound(_))
    ));
    assert!(matches!(
        host.resolve_ui_asset("ui_plug", "../package.json"),
        Err(PluginHostError::PathTraversal(_))
    ));
    assert!(matches!(
        host.resolve_ui_asset("ui_plug", "../src/index.ts"),
        Err(PluginHostError::PathTraversal(_))
    ));
    assert!(matches!(
        host.resolve_ui_asset("ui_plug", "../../plugin.yaml"),
        Err(PluginHostError::PathTraversal(_))
    ));
    assert!(matches!(
        host.resolve_ui_asset("ui_plug", "../../../outside_secret.txt"),
        Err(PluginHostError::PathTraversal(_))
    ));
    assert!(matches!(
        host.resolve_ui_asset("ui_plug", "dist\\index.js"),
        Err(PluginHostError::PathTraversal(_))
    ));

    #[cfg(unix)]
    assert!(matches!(
        host.resolve_ui_asset("ui_plug", "escape.js"),
        Err(PluginHostError::PathTraversal(_))
    ));
}

#[test]
fn concurrent_settings_patches_are_merged() {
    use pinea_plugin_host::settings::{load_plugin_settings, save_plugin_settings};
    let tmp = tempfile::tempdir().unwrap();
    let barrier = std::sync::Barrier::new(8);
    std::thread::scope(|scope| {
        for i in 0..8 {
            let path = tmp.path();
            let gate = &barrier;
            scope.spawn(move || {
                gate.wait();
                let patch = serde_json::json!({format!("field_{i}"): i});
                save_plugin_settings(path, "demo", &[], &patch).unwrap();
            });
        }
    });
    let saved = load_plugin_settings(tmp.path(), "demo", &[]).unwrap();
    assert_eq!(saved.as_object().unwrap().len(), 8);
}

#[tokio::test]
async fn replacing_a_duplicate_id_stops_the_previous_process_before_reuse() {
    let tmp = TempDir::new().unwrap();
    let exe = serde_json::to_string(&std::env::current_exe().unwrap()).unwrap();
    let entry = |name: &str| {
        let dir = tmp.path().join(name);
        write_file(
            &dir.join("plugin.yaml"),
            &format!(
                r#"id: shared
name: {name}
version: "1.0.0"
service:
  type: external_process
  command: [{exe}, "--exact", "helper_child_process", "--ignored", "--nocapture"]
  env:
    PINEA_HELPER_MODE: lock_cwd
"#
            ),
        );
        ExternalPluginEntry {
            path: dir.to_string_lossy().into_owned(),
            ..Default::default()
        }
    };
    let first = entry("first");
    let second = entry("second");
    async fn wait_for_lock(dir: &Path) -> fs::File {
        timeout(Duration::from_secs(5), async {
            while !dir.join("ready").exists() {
                sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("子进程未启动");
        let probe = fs::File::options()
            .read(true)
            .write(true)
            .open(dir.join("running.lock"))
            .unwrap();
        assert!(probe.try_lock().is_err());
        probe
    }
    let host = PluginHost::new(
        PluginHostConfig {
            builtin_plugins_dir: None,
            data_dir: tmp.path().join("data"),
        },
        broadcast::channel(64).0,
        Arc::new(RecordingLogSink::default()),
        Arc::new(NoopBuiltinServiceController),
        CancellationToken::new(),
    );
    let missing = ExternalPluginEntry {
        path: tmp.path().join("missing").to_string_lossy().into_owned(),
        ..Default::default()
    };
    host.reload_all(vec![missing, first.clone(), second.clone()])
        .await;
    host.start_plugin("shared").await.unwrap();

    let first_lock = wait_for_lock(&tmp.path().join("first")).await;
    // 仅列表索引变化时保留现有进程。
    host.reload_all(vec![first, second.clone()]).await;
    assert_eq!(
        host.get_plugin_view("shared")
            .unwrap()
            .runtime
            .lifecycle_state,
        PluginLifecycleState::Running
    );

    assert!(first_lock.try_lock().is_err());
    // 即使服务声明完全相同，不同根目录仍属于不同进程。
    host.reload_all(vec![second]).await;
    let replaced = host.get_plugin_view("shared").unwrap().runtime;
    assert_eq!(replaced.name, "second");
    assert_eq!(replaced.lifecycle_state, PluginLifecycleState::Stopped);
    assert_eq!(replaced.health, PluginHealth::Unknown);
    first_lock.try_lock().expect("旧进程仍持有资源");
    host.start_plugin("shared").await.unwrap();
    let second_lock = wait_for_lock(&tmp.path().join("second")).await;
    host.stop_all().await;
    second_lock.try_lock().expect("新进程未停止");
}
