//! 同进程内嵌 `DaemonRuntime` 宿主管理器。
//!
//! 职责：
//! - 先绑定配置端口（如 `0.0.0.0:8895`），若已被外部运行中守护进程占用，则自动降级绑定
//!   空闲回环端口 `127.0.0.1:0`，并使用独立临时 `state_dir` 避免覆盖外部实例的 `daemon.json`；
//! - 再调用 `DaemonRuntime::start()` 与后台 `serve_with_listener`；
//! - 向前端暴露真实绑定的本机回环基础地址（`http://127.0.0.1:<port>`）；
//! - 提供幂等优雅停机，确保所有托管外部进程、板端投屏代理与 `daemon.json` 彻底回收。

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use pinea_daemon::{
    load_or_bootstrap_config, serve_with_listener, DaemonOptions, DaemonRuntime,
};
use pinea_paths::{ensure_dirs, resolve_paths};
use pinea_protocol::AppPaths;
use tokio::net::TcpListener;
use tokio::sync::Mutex;
use tokio::task::JoinHandle;
use tokio::time::timeout;

/// 同进程托管的守护进程运行时与 HTTP/WS 服务句柄。
pub struct EmbeddedDaemonHost {
    runtime: Arc<DaemonRuntime>,
    standard_paths: AppPaths,
    bound_port: u16,
    base_url: String,
    fallback_port_used: bool,
    fallback_state_dir: Option<PathBuf>,
    server_task: Mutex<Option<JoinHandle<()>>>,
    shutdown_started: AtomicBool,
}

#[cfg(all(debug_assertions, not(feature = "custom-protocol")))]
fn dev_port_file() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../target/pinea-vite-port")
}

impl EmbeddedDaemonHost {
    /// 使用跨平台标准 `AppPaths` 启动内嵌守护进程。
    pub async fn start_default() -> Result<Arc<Self>, String> {
        Self::start_with_resource_dir(None).await
    }

    /// 使用跨平台标准 `AppPaths` 与可选打包资源目录（Tauri `resource_dir()`）启动内嵌守护进程。
    pub async fn start_with_resource_dir(resource_dir: Option<PathBuf>) -> Result<Arc<Self>, String> {
        let paths = resolve_paths().map_err(|err| format!("解析标准目录失败: {err}"))?;
        Self::start_with_options(paths, move |p| {
            DaemonOptions::from_paths_with_resource_dir(p, resource_dir)
        })
        .await
    }

    /// 使用可注入 `AppPaths` 与 `DaemonOptions` 构造器启动内嵌守护进程（便于离线集成测试）。
    pub async fn start_with_options<F>(
        standard_paths: AppPaths,
        build_options: F,
    ) -> Result<Arc<Self>, String>
    where
        F: FnOnce(AppPaths) -> DaemonOptions,
    {
        ensure_dirs(&standard_paths).map_err(|err| format!("创建标准运行目录失败: {err}"))?;
        let config = load_or_bootstrap_config(&standard_paths)
            .map_err(|err| format!("加载配置文件失败: {err}"))?;

        let configured_port = config.server.port;
        let primary_bind_addr = format!("{}:{}", config.server.host, configured_port);

        let (listener, fallback_port_used, fallback_reason) =
            match TcpListener::bind(&primary_bind_addr).await {
                Ok(listener) => (listener, false, None),
                Err(bind_err) => {
                    let fallback_listener = TcpListener::bind("127.0.0.1:0").await.map_err(|e| {
                        format!(
                            "主监听地址 {primary_bind_addr} 占用({bind_err})，且降级绑定空闲回环端口失败: {e}"
                        )
                    })?;
                    (
                        fallback_listener,
                        true,
                        Some(format!(
                            "配置端口 {primary_bind_addr} 已被占用({bind_err})"
                        )),
                    )
                }
            };

        let bound_addr = listener
            .local_addr()
            .map_err(|err| format!("读取已绑定监听端口失败: {err}"))?;
        let bound_port = bound_addr.port();

        let (effective_paths, fallback_state_dir) = if fallback_port_used {
            let isolated_state = standard_paths
                .state_dir
                .join(format!("desktop-fallback-{}", std::process::id()));
            let mut isolated_paths = standard_paths.clone();
            isolated_paths.state_dir = isolated_state.clone();
            (isolated_paths, Some(isolated_state))
        } else {
            (standard_paths.clone(), None)
        };

        let mut opts = build_options(effective_paths);
        opts.port_override = Some(bound_port);
        if fallback_port_used {
            opts.host_override = Some("127.0.0.1".to_string());
        }

        let runtime =
            DaemonRuntime::new(opts).map_err(|err| format!("初始化内嵌守护进程失败: {err}"))?;
        runtime.set_bound_http_addr(bound_addr);

        if let Err(err) = runtime.start().await {
            if let Some(dir) = &fallback_state_dir {
                let _ = fs::remove_dir_all(dir);
            }
            return Err(format!("启动内嵌守护进程失败: {err}"));
        }

        if let Some(reason) = fallback_reason {
            runtime.log_hub().warn(
                "daemon",
                format!(
                    "{reason}，桌面端已自动降级监听回环端口 {bound_port}（保留外部实例 daemon.json 不覆盖）"
                ),
            );
        }

        #[cfg(all(debug_assertions, not(feature = "custom-protocol")))]
        if let Err(err) = pinea_plugin_host::settings::atomic_write_bytes(
            &dev_port_file(),
            bound_port.to_string().as_bytes(),
        ) {
            runtime.shutdown().await;
            return Err(format!("同步开发代理端口失败: {err}"));
        }

        let rt_for_server = Arc::clone(&runtime);
        let rt_for_log = Arc::clone(&runtime);
        let server_handle = tokio::spawn(async move {
            if rt_for_server.cancel_token().is_cancelled() {
                return;
            }
            if let Err(err) = serve_with_listener(rt_for_server, listener).await {
                rt_for_log
                    .log_hub()
                    .error("daemon", format!("内嵌 HTTP/WS 网关异常终止: {err}"));
            }
        });

        Ok(Arc::new(Self {
            runtime,
            standard_paths,
            bound_port,
            base_url: format!("http://127.0.0.1:{bound_port}"),
            fallback_port_used,
            fallback_state_dir,
            server_task: Mutex::new(Some(server_handle)),
            shutdown_started: AtomicBool::new(false),
        }))
    }

    /// 返回内嵌 `DaemonRuntime` 引用。
    pub fn runtime(&self) -> &Arc<DaemonRuntime> {
        &self.runtime
    }

    /// 返回用户标准跨平台目录信息。
    pub fn standard_paths(&self) -> &AppPaths {
        &self.standard_paths
    }

    /// 返回实际绑定的本机回环端口。
    pub fn bound_port(&self) -> u16 {
        self.bound_port
    }

    /// 返回供前端 WebView（投屏 MJPEG / WS / 动态 ESM 插件）连接的安全回环基础地址。
    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    /// 是否触发了端口占用降级回环监听模式。
    pub fn is_fallback_port_used(&self) -> bool {
        self.fallback_port_used
    }

    /// 执行幂等优雅停机：先停止 HTTP/WS 监听任务，再等待全部托管子进程、板端投屏代理与 `daemon.json` 干净回收。
    pub async fn shutdown(&self) {
        if self.shutdown_started.swap(true, Ordering::SeqCst) {
            return;
        }

        // 先取消根令牌并等待 HTTP 服务任务退出，彻底杜绝 serve_with_listener 竞态重写 daemon.json
        self.runtime.cancel_token().cancel();
        let handle = {
            let mut guard = self.server_task.lock().await;
            guard.take()
        };
        if let Some(task) = handle {
            let _ = timeout(Duration::from_secs(3), task).await;
        }

        self.runtime.shutdown().await;
        #[cfg(all(debug_assertions, not(feature = "custom-protocol")))]
        if fs::read_to_string(dev_port_file()).ok() == Some(self.bound_port.to_string()) {
            let _ = fs::remove_file(dev_port_file());
        }

        if let Some(dir) = &self.fallback_state_dir {
            let _ = fs::remove_dir_all(dir);
        }
    }
}
