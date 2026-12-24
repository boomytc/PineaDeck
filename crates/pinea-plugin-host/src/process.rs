//! 跨平台外部进程插件生命周期托管器。
//!
//! 职责：
//! - 异步拉起外部命令进程并接管 stdout/stderr 逐行推送到统一日志中心；
//! - 支持可选 `health_url` 定时探活与状态/健康度广播；
//! - 异常退出自动置为 `Error` / `Degraded` 并广播 `DaemonEvent::PluginStateChanged`；
//! - 收到 `stop` 或根 `CancellationToken` 时优雅停止（超时强杀并完整 `wait` 避免僵尸进程）。

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use pinea_device::credential::expand_tilde_path;
use pinea_protocol::{LogLevel, PluginHealth, PluginLifecycleState};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::oneshot;
use tokio::task::JoinHandle;
use tokio::time::{interval, timeout};
use tokio_util::sync::CancellationToken;

use crate::error::{PluginHostError, PluginHostResult};
use crate::PluginLogSink;

/// 外部进程健康探活默认间隔。
const HEALTH_PROBE_INTERVAL: Duration = Duration::from_secs(5);

/// 外部进程健康探活单次 HTTP 超时。
const HEALTH_PROBE_TIMEOUT: Duration = Duration::from_secs(2);

/// 启动外部进程所需参数。
#[derive(Debug, Clone)]
pub struct ExternalProcessSpec {
    pub plugin_id: String,
    pub command: Vec<String>,
    pub cwd: Option<String>,
    pub plugin_root: PathBuf,
    pub env: BTreeMap<String, String>,
    pub health_url: Option<String>,
    pub stop_timeout_ms: u64,
}

/// 进程运行期间的状态更新回调载荷。
#[derive(Debug, Clone)]
pub struct ProcessStateUpdate {
    pub plugin_id: String,
    pub lifecycle_state: PluginLifecycleState,
    pub health: PluginHealth,
    pub last_error: Option<String>,
}

/// 正在运行的外部进程监督句柄。
pub struct ManagedProcessHandle {
    stop_tx: Option<oneshot::Sender<()>>,
    supervisor_task: JoinHandle<()>,
}

impl ManagedProcessHandle {
    /// 判断该外部进程是否仍在运行。
    pub fn is_running(&self) -> bool {
        !self.supervisor_task.is_finished()
    }

    /// 优雅停止外部进程并等待监督任务完全退出（杜绝僵尸进程）。
    pub async fn stop(mut self) {
        if let Some(tx) = self.stop_tx.take() {
            let _ = tx.send(());
        }
        let _ = self.supervisor_task.await;
    }
}

/// 拉起并托管一个外部插件子进程。
pub fn spawn_managed_process<F>(
    spec: ExternalProcessSpec,
    root_cancel: CancellationToken,
    log_sink: Arc<dyn PluginLogSink>,
    on_state_update: F,
) -> PluginHostResult<ManagedProcessHandle>
where
    F: Fn(ProcessStateUpdate) + Send + Sync + 'static,
{
    if spec.command.is_empty() || spec.command[0].trim().is_empty() {
        return Err(PluginHostError::Process {
            plugin_id: spec.plugin_id,
            detail: "启动命令不能为空".to_string(),
        });
    }

    let program = &spec.command[0];
    let args = &spec.command[1..];

    let mut cmd = Command::new(program);
    cmd.args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let effective_cwd = resolve_process_cwd(&spec);
    if effective_cwd.is_dir() {
        cmd.current_dir(&effective_cwd);
    }

    for (key, value) in &spec.env {
        cmd.env(key, value);
    }
    cmd.env("PINEA_PLUGIN_ID", &spec.plugin_id);

    let mut child = cmd.spawn().map_err(|err| PluginHostError::Process {
        plugin_id: spec.plugin_id.clone(),
        detail: format!("拉起进程 `{program}` 失败: {err}"),
    })?;

    let child_pid = child.id();
    log_sink.emit(
        LogLevel::Info,
        "plugin",
        Some(&spec.plugin_id),
        format!(
            "已启动外部插件进程: {} (pid={})",
            spec.command.join(" "),
            child_pid.map(|p| p.to_string()).unwrap_or_else(|| "?".to_string())
        ),
    );

    let stdout_task = child.stdout.take().map(|stdout| {
        let plugin_id = spec.plugin_id.clone();
        let sink = Arc::clone(&log_sink);
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if !line.trim().is_empty() {
                    sink.emit(LogLevel::Info, "plugin", Some(&plugin_id), line);
                }
            }
        })
    });

    let stderr_task = child.stderr.take().map(|stderr| {
        let plugin_id = spec.plugin_id.clone();
        let sink = Arc::clone(&log_sink);
        tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if !line.trim().is_empty() {
                    sink.emit(LogLevel::Warn, "plugin", Some(&plugin_id), line);
                }
            }
        })
    });

    let state_cb = Arc::new(on_state_update);
    let health_cancel = CancellationToken::new();
    let health_task = spec.health_url.clone().map(|url| {
        let plugin_id = spec.plugin_id.clone();
        let sink = Arc::clone(&log_sink);
        let cb = Arc::clone(&state_cb);
        let probe_cancel = health_cancel.clone();
        tokio::spawn(async move {
            run_health_probe_loop(plugin_id, url, probe_cancel, sink, cb).await;
        })
    });

    let (stop_tx, mut stop_rx) = oneshot::channel::<()>();
    let plugin_id = spec.plugin_id.clone();
    let stop_timeout = Duration::from_millis(spec.stop_timeout_ms.max(200));

    let supervisor_task = tokio::spawn(async move {
        let mut child_stdin = child.stdin.take();

        enum ExitTrigger {
            ChildExited(std::io::Result<std::process::ExitStatus>),
            RequestedStop,
            RootCancelled,
        }

        let trigger = tokio::select! {
            status = child.wait() => ExitTrigger::ChildExited(status),
            _ = &mut stop_rx => ExitTrigger::RequestedStop,
            _ = root_cancel.cancelled() => ExitTrigger::RootCancelled,
        };

        health_cancel.cancel();
        if let Some(task) = health_task {
            // 停止返回前保证旧探活任务不再发布同 ID 插件的状态。
            task.abort();
            let _ = task.await;
        }

        match trigger {
            ExitTrigger::RequestedStop | ExitTrigger::RootCancelled => {
                // 先关闭 stdin 通知子进程 EOF，再发 SIGTERM（Unix）等待优雅退出，超时强杀。
                drop(child_stdin.take());
                terminate_child_gracefully(&mut child, stop_timeout, &plugin_id, &log_sink).await;
                state_cb(ProcessStateUpdate {
                    plugin_id: plugin_id.clone(),
                    lifecycle_state: PluginLifecycleState::Stopped,
                    health: PluginHealth::Unknown,
                    last_error: None,
                });
            }
            ExitTrigger::ChildExited(res) => {
                drop(child_stdin.take());
                match res {
                    Ok(status) if status.success() => {
                        let msg = "外部插件进程提前退出 (exit=0)".to_string();
                        log_sink.emit(LogLevel::Warn, "plugin", Some(&plugin_id), msg.clone());
                        state_cb(ProcessStateUpdate {
                            plugin_id: plugin_id.clone(),
                            lifecycle_state: PluginLifecycleState::Degraded,
                            health: PluginHealth::Degraded,
                            last_error: Some(msg),
                        });
                    }
                    Ok(status) => {
                        let code_desc = status
                            .code()
                            .map(|c| c.to_string())
                            .unwrap_or_else(|| "signal".to_string());
                        let msg = format!("外部插件进程异常退出 (exit={code_desc})");
                        log_sink.emit(LogLevel::Error, "plugin", Some(&plugin_id), msg.clone());
                        state_cb(ProcessStateUpdate {
                            plugin_id: plugin_id.clone(),
                            lifecycle_state: PluginLifecycleState::Error,
                            health: PluginHealth::Unhealthy,
                            last_error: Some(msg),
                        });
                    }
                    Err(err) => {
                        let msg = format!("等待外部插件进程退出失败: {err}");
                        log_sink.emit(LogLevel::Error, "plugin", Some(&plugin_id), msg.clone());
                        state_cb(ProcessStateUpdate {
                            plugin_id: plugin_id.clone(),
                            lifecycle_state: PluginLifecycleState::Error,
                            health: PluginHealth::Unhealthy,
                            last_error: Some(msg),
                        });
                    }
                }
            }
        }

        if let Some(task) = stdout_task {
            let _ = timeout(Duration::from_millis(500), task).await;
        }
        if let Some(task) = stderr_task {
            let _ = timeout(Duration::from_millis(500), task).await;
        }
    });

    Ok(ManagedProcessHandle {
        stop_tx: Some(stop_tx),
        supervisor_task,
    })
}

async fn terminate_child_gracefully(
    child: &mut Child,
    stop_timeout: Duration,
    plugin_id: &str,
    log_sink: &Arc<dyn PluginLogSink>,
) {
    #[cfg(unix)]
    if let Some(pid) = child.id() {
        let _ = Command::new("kill")
            .args(["-TERM", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await;
    }

    match timeout(stop_timeout, child.wait()).await {
        Ok(Ok(status)) => {
            log_sink.emit(
                LogLevel::Info,
                "plugin",
                Some(plugin_id),
                format!("外部插件进程已优雅停止 ({status})"),
            );
        }
        Ok(Err(err)) => {
            log_sink.emit(
                LogLevel::Warn,
                "plugin",
                Some(plugin_id),
                format!("回收外部插件进程失败: {err}"),
            );
        }
        Err(_) => {
            log_sink.emit(
                LogLevel::Warn,
                "plugin",
                Some(plugin_id),
                format!(
                    "外部插件进程超过 {}ms 未退出，执行强制终止",
                    stop_timeout.as_millis()
                ),
            );
            let _ = child.kill().await;
            let _ = child.wait().await;
        }
    }
}

async fn run_health_probe_loop<F>(
    plugin_id: String,
    health_url: String,
    cancel: CancellationToken,
    log_sink: Arc<dyn PluginLogSink>,
    on_state_update: Arc<F>,
) where
    F: Fn(ProcessStateUpdate) + Send + Sync + 'static,
{
    let client = match reqwest::Client::builder()
        .timeout(HEALTH_PROBE_TIMEOUT)
        .build()
    {
        Ok(c) => c,
        Err(err) => {
            log_sink.emit(
                LogLevel::Warn,
                "plugin",
                Some(&plugin_id),
                format!("初始化健康检查客户端失败: {err}"),
            );
            return;
        }
    };

    let mut ticker = interval(HEALTH_PROBE_INTERVAL);
    let mut last_health: Option<PluginHealth> = None;

    loop {
        tokio::select! {
            _ = cancel.cancelled() => break,
            _ = ticker.tick() => {
                let probe_ok = match client.get(&health_url).send().await {
                    Ok(resp) => resp.status().is_success(),
                    Err(_) => false,
                };
                let next_health = if probe_ok {
                    PluginHealth::Healthy
                } else {
                    PluginHealth::Degraded
                };
                if last_health != Some(next_health) {
                    last_health = Some(next_health);
                    on_state_update(ProcessStateUpdate {
                        plugin_id: plugin_id.clone(),
                        lifecycle_state: if probe_ok {
                            PluginLifecycleState::Running
                        } else {
                            PluginLifecycleState::Degraded
                        },
                        health: next_health,
                        last_error: if probe_ok {
                            None
                        } else {
                            Some(format!("健康检查未通过: {health_url}"))
                        },
                    });
                }
            }
        }
    }
}

fn resolve_process_cwd(spec: &ExternalProcessSpec) -> PathBuf {
    match spec.cwd.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => {
            let expanded = expand_tilde_path(raw);
            if expanded.is_absolute() {
                expanded
            } else {
                spec.plugin_root.join(expanded)
            }
        }
        None => spec.plugin_root.clone(),
    }
}
