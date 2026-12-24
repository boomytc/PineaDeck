use pinea_plugin_host::discovery::{discover_plugins, DiscoveredPlugin};
use pinea_protocol::{PluginManifest, ServiceAspectManifest};
use std::{
    fs,
    path::{Path, PathBuf},
};

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(2)
        .unwrap()
        .to_owned()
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
