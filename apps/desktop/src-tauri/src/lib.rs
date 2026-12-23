//! PineaDeck Tauri v2 原生桌面壳入口库。
//!
//! 集成能力：
//! - 同进程托管 `EmbeddedDaemonHost`（`DaemonRuntime` + Axum HTTP/WS 网关）；
//! - `tauri-plugin-single-instance` 单实例守护（二次启动自动唤醒并聚焦已有主窗口）；
//! - 跨平台系统托盘、关窗最小化到托盘与优雅停机回收；
//! - 全量 Typed Tauri Commands 与 `DaemonEvent` 托盘状态实时同步。

pub mod commands;
pub mod daemon_host;
pub mod tray;

use std::sync::Arc;

use pinea_protocol::DaemonEvent;
use tauri::menu::MenuItem;
use tauri::{Manager, RunEvent, Runtime, WindowEvent};

use crate::commands::TauriAppState;
use crate::daemon_host::EmbeddedDaemonHost;
use crate::tray::{
    format_tray_status_label, setup_tray, should_hide_to_tray, show_and_focus_main_window,
    trigger_graceful_exit,
};

/// 启动后台守护事件监听任务：同步刷新系统托盘状态文案（前端事件流统一走回环 WS `/api/events`）。
fn spawn_daemon_event_bridge<R: Runtime>(
    state: &TauriAppState,
    status_item: Option<MenuItem<R>>,
) {
    let Some(item) = status_item else {
        return;
    };
    let runtime = Arc::clone(state.runtime());
    let mut events_rx = runtime.subscribe_events();
    let cancel = runtime.cancel_token();

    tauri::async_runtime::spawn(async move {
        loop {
            tokio::select! {
                _ = cancel.cancelled() => break,
                recv = events_rx.recv() => {
                    match recv {
                        Ok(event) => {
                            if matches!(
                                event,
                                DaemonEvent::DaemonStateChanged(_)
                                    | DaemonEvent::DeviceStatusChanged(_)
                                    | DaemonEvent::PluginStateChanged(_)
                            ) {
                                let snap = runtime.status_snapshot();
                                let _ = item.set_text(format_tray_status_label(&snap));
                            }
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
            }
        }
    });
}

/// 启动 PineaDeck Tauri v2 原生桌面应用。
pub fn run() -> Result<(), String> {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            show_and_focus_main_window(app);
        }))
        .setup(|app| {
            let resource_dir = app.path().resource_dir().ok();
            let host =
                tauri::async_runtime::block_on(EmbeddedDaemonHost::start_with_resource_dir(
                    resource_dir,
                ))
                .map_err(|err| std::io::Error::other(format!("内嵌守护进程启动失败: {err}")))?;

            let initial_snapshot = host.runtime().status_snapshot();
            let tray_cfg = host.runtime().config().tray;
            let state = TauriAppState::new(host);
            app.manage(state);

            let status_item = setup_tray(app.handle(), &initial_snapshot)?;
            let managed_state = app.state::<TauriAppState>();
            spawn_daemon_event_bridge(&managed_state, status_item);

            if tray_cfg.enabled && tray_cfg.start_minimized {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.hide();
                }
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let app_handle = window.app_handle();
                let state = app_handle.state::<TauriAppState>();
                let tray_cfg = state.runtime().config().tray;
                if should_hide_to_tray(&tray_cfg, state.is_exiting()) {
                    api.prevent_close();
                    let _ = window.hide();
                    state
                        .runtime()
                        .log_hub()
                        .info("daemon", "主窗口已最小化到系统托盘，板端遥测与插件继续运行");
                } else if !state.is_shutdown_done() {
                    api.prevent_close();
                    trigger_graceful_exit(app_handle);
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_daemon_base_url,
            commands::daemon_status,
            commands::get_app_paths,
            commands::get_config,
            commands::update_config,
            commands::get_credential_status,
            commands::device_scan,
            commands::device_install_ssh_key,
            commands::device_set_password,
            commands::device_clear_password,
            commands::board_list_apps,
            commands::board_launch_app,
            commands::board_return_desktop,
            commands::board_uninstall_app,
            commands::board_save_desktop_order,
            commands::mirror_status,
            commands::mirror_start,
            commands::mirror_stop,
            commands::mirror_update_options,
            commands::mirror_touch,
            commands::mirror_key,
            commands::plugin_list,
            commands::plugin_deploy_board,
            commands::plugin_start,
            commands::plugin_stop,
            commands::plugin_restart,
            commands::plugin_reload,
            commands::plugin_get_settings,
            commands::plugin_save_settings,
            commands::plugin_add_external,
            commands::plugin_remove_external,
            commands::logs_recent,
            commands::get_diagnostics,
        ])
        .build(tauri::generate_context!())
        .map_err(|err| format!("构建 Tauri 桌面应用失败: {err}"))?;

    app.run(|app_handle, event| match event {
        RunEvent::ExitRequested { api, .. } => {
            let state = app_handle.state::<TauriAppState>();
            if !state.is_shutdown_done() {
                api.prevent_exit();
                trigger_graceful_exit(app_handle);
            }
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen {
            has_visible_windows: false,
            ..
        } => {
            show_and_focus_main_window(app_handle);
        }
        _ => {}
    });

    Ok(())
}
