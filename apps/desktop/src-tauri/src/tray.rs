//! 系统托盘菜单、主窗口唤醒与关窗/退出策略。

use std::sync::Arc;

use pinea_protocol::{
    BoardConnectionState, DaemonStatusSnapshot, PluginLifecycleState, TrayConfig,
};
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, Runtime};

use crate::commands::TauriAppState;

/// 系统托盘图标固定标识。
pub const TRAY_ID: &str = "pinea-deck-tray";

const MENU_STATUS_ID: &str = "tray_status";
const MENU_SHOW_ID: &str = "tray_show_window";
const MENU_SCAN_ID: &str = "tray_scan_device";
const MENU_RELOAD_PLUGINS_ID: &str = "tray_reload_plugins";
const MENU_QUIT_ID: &str = "tray_quit_app";

/// 根据当前守护进程状态快照生成系统托盘顶部只读状态文案。
pub fn format_tray_status_label(snapshot: &DaemonStatusSnapshot) -> String {
    let device_text = match snapshot.board.state {
        BoardConnectionState::Connected => match snapshot.board.active_host.as_deref() {
            Some(host) if !host.is_empty() => format!("已连接 ({host})"),
            _ => "已连接".to_string(),
        },
        BoardConnectionState::Connecting => "连接中".to_string(),
        BoardConnectionState::Error => "连接异常".to_string(),
        BoardConnectionState::Disconnected => "未连接".to_string(),
    };

    let running_count = snapshot
        .running_plugins
        .iter()
        .filter(|plugin| {
            matches!(
                plugin.lifecycle_state,
                PluginLifecycleState::Running | PluginLifecycleState::Degraded
            )
        })
        .count();

    format!("设备：{device_text} · 运行插件：{running_count}")
}

/// 判断点击主窗口关闭按钮时是否应阻止退出并隐藏至系统托盘。
pub fn should_hide_to_tray(tray_cfg: &TrayConfig, exiting: bool) -> bool {
    !exiting && tray_cfg.enabled && tray_cfg.close_to_tray
}

/// 唤醒、取消最小化并聚焦主窗口（用于托盘点击、macOS Reopen 与单实例二次启动唤起）。
pub fn show_and_focus_main_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// 触发一次性异步优雅停机：等待全部托管子进程、投屏代理与 `daemon.json` 干净回收后再退出进程。
pub fn trigger_graceful_exit<R: Runtime>(app: &AppHandle<R>) {
    let state = app.state::<TauriAppState>();
    if !state.begin_exit() {
        return;
    }

    let app_handle = app.clone();
    let host = Arc::clone(state.host());
    tauri::async_runtime::spawn(async move {
        host.shutdown().await;
        let state_ref = app_handle.state::<TauriAppState>();
        state_ref.mark_shutdown_done();
        app_handle.exit(0);
    });
}

/// 初始化跨平台系统托盘图标与菜单，返回可动态刷新文案的状态只读菜单项句柄。
pub fn setup_tray<R: Runtime>(
    app: &AppHandle<R>,
    initial_snapshot: &DaemonStatusSnapshot,
) -> tauri::Result<Option<MenuItem<R>>> {
    let tray_cfg = app.state::<TauriAppState>().runtime().config().tray;
    if !tray_cfg.enabled {
        return Ok(None);
    }

    let status_item = MenuItem::with_id(
        app,
        MENU_STATUS_ID,
        format_tray_status_label(initial_snapshot),
        false,
        None::<&str>,
    )?;
    let sep_top = PredefinedMenuItem::separator(app)?;
    let show_item = MenuItem::with_id(app, MENU_SHOW_ID, "显示主窗口", true, None::<&str>)?;
    let scan_item = MenuItem::with_id(app, MENU_SCAN_ID, "重新扫描设备", true, None::<&str>)?;
    let reload_item = MenuItem::with_id(
        app,
        MENU_RELOAD_PLUGINS_ID,
        "重载全部插件",
        true,
        None::<&str>,
    )?;
    let sep_bottom = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(app, MENU_QUIT_ID, "彻底退出", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &status_item,
            &sep_top,
            &show_item,
            &scan_item,
            &reload_item,
            &sep_bottom,
            &quit_item,
        ],
    )?;

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("PineaDeck")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app_handle, event| match event.id().as_ref() {
            MENU_SHOW_ID => {
                show_and_focus_main_window(app_handle);
            }
            MENU_SCAN_ID => {
                let runtime = Arc::clone(app_handle.state::<TauriAppState>().runtime());
                tauri::async_runtime::spawn(async move {
                    if let Err(err) = runtime.scan_or_connect_device(None).await {
                        runtime
                            .log_hub()
                            .warn("device", format!("托盘触发设备扫描失败: {err}"));
                    }
                });
            }
            MENU_RELOAD_PLUGINS_ID => {
                let runtime = Arc::clone(app_handle.state::<TauriAppState>().runtime());
                tauri::async_runtime::spawn(async move {
                    if let Err(err) = runtime.reload_plugins_from_disk().await {
                        runtime
                            .log_hub()
                            .warn("plugin", format!("系统托盘重载插件失败: {err}"));
                    }
                });
            }
            MENU_QUIT_ID => {
                trigger_graceful_exit(app_handle);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_and_focus_main_window(tray.app_handle());
            }
        });

    if let Ok(icon) = Image::from_bytes(include_bytes!("../icons/32x32.png")) {
        builder = builder.icon(icon);
    } else if let Some(default_icon) = app.default_window_icon().cloned() {
        builder = builder.icon(default_icon);
    }

    let _tray_icon = builder.build(app)?;
    Ok(Some(status_item))
}
