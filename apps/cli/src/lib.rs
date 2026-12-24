//! `pinea` 命令行工具核心解析与命令执行实现。

mod desktop;

use std::process::ExitCode;
use std::time::Duration;

use clap::{Parser, Subcommand};
use pinea_daemon::{
    read_running_daemon_meta, serve_with_listener, DaemonOptions, DaemonRuntime, DeviceScanResult,
};
use pinea_paths::resolve_paths;
use pinea_protocol::{validate_identifier, AppPaths, DaemonState, DaemonStatusSnapshot};
use serde_json::{json, Value};
use tokio::net::TcpListener;

/// 默认本地守护进程端口。
const DEFAULT_DAEMON_PORT: u16 = 8895;

/// PineaDeck 命令行工具（无头守护进程、跨平台目录与设备/插件管控）。
#[derive(Debug, Parser)]
#[command(
    name = "pinea",
    version,
    about = "PineaDeck 跨平台命令行管控工具（守护进程 / 设备 / 插件 / 标准目录）"
)]
pub struct Cli {
    #[command(subcommand)]
    pub command: Commands,
}

#[derive(Debug, Subcommand)]
pub enum Commands {
    /// Electron 专用入口。父进程通过管道管理其生命周期。
    #[command(hide = true)]
    Desktop {
        #[arg(long)]
        resources: std::path::PathBuf,
        #[arg(long)]
        renderer: std::path::PathBuf,
    },
    /// 查看跨平台 OS 标准应用目录
    Paths {
        /// 以 JSON 格式输出
        #[arg(long)]
        json: bool,
    },
    /// 守护进程生命周期管理
    Daemon {
        #[command(subcommand)]
        action: DaemonAction,
    },
    /// 松果 CAM 设备连接状态管理
    Device {
        #[command(subcommand)]
        action: DeviceAction,
    },
    /// 插件发现、重载、部署与启停管理
    Plugin {
        #[command(subcommand)]
        action: PluginAction,
    },
}

#[derive(Debug, Subcommand)]
pub enum DaemonAction {
    /// 前台启动无头守护进程（支持 Ctrl+C / SIGTERM 优雅退出）
    Start {
        /// 覆盖监听端口（默认读取 config.yaml 或 8895）
        #[arg(long)]
        port: Option<u16>,
        /// 覆盖监听地址（默认 0.0.0.0）
        #[arg(long)]
        host: Option<String>,
    },
    /// 查询当前运行中的守护进程状态（自动附着桌面端或无头实例）
    Status {
        /// 以 JSON 格式输出
        #[arg(long)]
        json: bool,
        /// 指定守护进程端口（默认从 state_dir/daemon.json 读取）
        #[arg(long)]
        port: Option<u16>,
    },
    /// 向运行中的守护进程发送优雅停机指令
    Stop {
        /// 指定守护进程端口（默认从 state_dir/daemon.json 读取）
        #[arg(long)]
        port: Option<u16>,
    },
}

#[derive(Debug, Subcommand)]
pub enum DeviceAction {
    /// 查看当前板端设备连接状态
    Status {
        /// 以 JSON 格式输出
        #[arg(long)]
        json: bool,
        /// 主动触发一次设备探测与连接
        #[arg(long)]
        scan: bool,
        /// 指定守护进程端口
        #[arg(long)]
        port: Option<u16>,
    },
}

#[derive(Debug, Subcommand)]
pub enum PluginAction {
    /// 列出全部已发现插件及其运行状态
    List {
        /// 以 JSON 格式输出
        #[arg(long)]
        json: bool,
        /// 指定守护进程端口
        #[arg(long)]
        port: Option<u16>,
    },
    /// 重新扫描并热重载插件
    Reload {
        /// 可选仅重载指定 ID 插件
        #[arg(long)]
        id: Option<String>,
        /// 指定守护进程端口
        #[arg(long)]
        port: Option<u16>,
    },
    /// 打包并原子部署插件的板端 MaixApp
    Deploy {
        /// 插件 ID
        id: String,
        /// 仅部署不立即拉起应用
        #[arg(long)]
        no_launch: bool,
        /// 指定守护进程端口
        #[arg(long)]
        port: Option<u16>,
    },
    /// 启动指定插件服务
    Start {
        /// 插件 ID
        id: String,
        /// 指定守护进程端口
        #[arg(long)]
        port: Option<u16>,
    },
    /// 停止指定插件服务
    Stop {
        /// 插件 ID
        id: String,
        /// 指定守护进程端口
        #[arg(long)]
        port: Option<u16>,
    },
    /// 重启指定插件服务
    Restart {
        /// 插件 ID
        id: String,
        /// 指定守护进程端口
        #[arg(long)]
        port: Option<u16>,
    },
}

/// 校验插件 ID 格式合法性（防止路径穿越或 URL 注入）。
pub fn validate_plugin_id_arg(raw_id: &str) -> Result<String, String> {
    let trimmed = raw_id.trim();
    validate_identifier("plugin.id", trimmed).map_err(|err| err.to_string())?;
    Ok(trimmed.to_string())
}

/// 格式化 `AppPaths` 输出文本（支持纯文本与 `--json` 模式）。
pub fn format_paths_output(paths: &AppPaths, as_json: bool) -> Result<String, String> {
    if as_json {
        serde_json::to_string_pretty(paths).map_err(|err| format!("序列化目录 JSON 失败: {err}"))
    } else {
        Ok(format!(
            "config_dir : {}\ndata_dir   : {}\nstate_dir  : {}\ncache_dir  : {}\nlogs_dir   : {}",
            paths.config_dir.display(),
            paths.data_dir.display(),
            paths.state_dir.display(),
            paths.cache_dir.display(),
            paths.logs_dir.display(),
        ))
    }
}

/// 执行解析后的 CLI 指令。
pub async fn run_cli(cli: Cli) -> ExitCode {
    match dispatch(cli).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("错误: {err}");
            ExitCode::FAILURE
        }
    }
}

async fn dispatch(cli: Cli) -> Result<(), String> {
    match cli.command {
        Commands::Desktop { resources, renderer } => desktop::run(resources, renderer)
            .await
            .map_err(|err| err.to_string()),
        Commands::Paths { json } => {
            let paths = resolve_paths().map_err(|err| err.to_string())?;
            let output = format_paths_output(&paths, json)?;
            println!("{output}");
            Ok(())
        }
        Commands::Daemon { action } => handle_daemon(action).await,
        Commands::Device { action } => handle_device(action).await,
        Commands::Plugin { action } => handle_plugin(action).await,
    }
}

fn claim_instance(paths: &AppPaths) -> std::io::Result<std::fs::File> {
    std::fs::create_dir_all(&paths.state_dir)?;
    let lock = std::fs::File::options()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(paths.state_dir.join("daemon.lock"))?;
    lock.try_lock()?;
    Ok(lock)
}

async fn handle_daemon(action: DaemonAction) -> Result<(), String> {
    let paths = resolve_paths().map_err(|err| err.to_string())?;

    match action {
        DaemonAction::Start { port, host } => {
            let _owner = claim_instance(&paths)
                .map_err(|err| format!("无法独占守护进程状态目录: {err}"))?;
            let mut opts = DaemonOptions::from_paths(paths);
            opts.port_override = port;
            opts.host_override = host;

            let runtime = DaemonRuntime::new(opts).map_err(|err| err.to_string())?;

            // 先完成端口绑定确认无冲突，再执行 runtime.start() 写入 daemon.json 与拉起插件，
            // 避免端口被运行中实例占用时误覆盖或删除在跑实例的 daemon.json。
            let bind_addr = format!("{}:{}", runtime.bind_host(), runtime.http_port());
            let listener = TcpListener::bind(&bind_addr).await.map_err(|err| {
                format!("绑定监听地址 {bind_addr} 失败（可能已有守护进程正在运行）: {err}")
            })?;
            let bound_addr = listener
                .local_addr()
                .map_err(|err| format!("读取监听端口失败: {err}"))?;
            let bound_port = bound_addr.port();
            runtime.set_bound_http_addr(bound_addr);

            runtime.start().await.map_err(|err| err.to_string())?;

            let rt_for_signal = runtime.clone();
            tokio::spawn(async move {
                wait_for_shutdown_signal().await;
                rt_for_signal.shutdown().await;
            });

            println!(
                "PineaDeck 守护进程已启动 (pid={}, port={})，按 Ctrl+C 优雅停止",
                std::process::id(),
                bound_port
            );

            let serve_res = serve_with_listener(runtime.clone(), listener).await;
            runtime.shutdown().await;
            serve_res.map_err(|err| err.to_string())
        }
        DaemonAction::Status { json, port } => {
            let target_port = resolve_target_port(&paths, port);
            let client = build_http_client()?;
            let url = format!("http://127.0.0.1:{target_port}/api/daemon/status");

            match client.get(&url).send().await {
                Ok(resp) if resp.status().is_success() => {
                    let snap: DaemonStatusSnapshot = resp
                        .json()
                        .await
                        .map_err(|err| format!("解析守护进程状态响应失败: {err}"))?;
                    if json {
                        println!(
                            "{}",
                            serde_json::to_string_pretty(&snap).map_err(|e| e.to_string())?
                        );
                    } else {
                        println!("状态       : {:?}", snap.state);
                        println!("PID        : {}", snap.pid);
                        println!("版本       : {}", snap.version);
                        println!("HTTP 端口  : {}", snap.http_port);
                        println!(
                            "设备连接   : {:?} ({})",
                            snap.board.state,
                            snap.board.active_host.as_deref().unwrap_or("-")
                        );
                        println!("已加载插件 : {}", snap.running_plugins.len());
                    }
                    Ok(())
                }
                _ => {
                    if json {
                        let stopped = json!({
                            "state": DaemonState::Stopped,
                            "running": false,
                            "http_port": target_port,
                        });
                        println!(
                            "{}",
                            serde_json::to_string_pretty(&stopped).map_err(|e| e.to_string())?
                        );
                    } else {
                        println!("PineaDeck 守护进程未运行（探测端口 {target_port}）");
                    }
                    Ok(())
                }
            }
        }
        DaemonAction::Stop { port } => {
            let target_port = resolve_target_port(&paths, port);
            let client = build_http_client()?;
            let url = format!("http://127.0.0.1:{target_port}/api/daemon/shutdown");
            let resp = client
                .post(&url)
                .send()
                .await
                .map_err(|err| format!("无法连接本地守护进程 (127.0.0.1:{target_port}): {err}"))?;
            if !resp.status().is_success() {
                let text = resp.text().await.unwrap_or_default();
                return Err(format!("发送停机指令失败: {text}"));
            }
            println!("已向 PineaDeck 守护进程 (127.0.0.1:{target_port}) 发送优雅停机指令");
            Ok(())
        }
    }
}

async fn handle_device(action: DeviceAction) -> Result<(), String> {
    let paths = resolve_paths().map_err(|err| err.to_string())?;

    match action {
        DeviceAction::Status { json, scan, port } => {
            let target_port = resolve_target_port(&paths, port);
            let client = build_http_client()?;

            if scan {
                let url = format!("http://127.0.0.1:{target_port}/api/board/scan");
                let resp = client
                    .post(&url)
                    .send()
                    .await
                    .map_err(|err| format!("无法连接守护进程: {err}"))?;
                if !resp.status().is_success() {
                    let text = resp.text().await.unwrap_or_default();
                    return Err(format!("设备探测失败: {text}"));
                }
                let result: DeviceScanResult = resp
                    .json()
                    .await
                    .map_err(|err| format!("解析设备探测响应失败: {err}"))?;
                if json {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&result).map_err(|e| e.to_string())?
                    );
                } else {
                    println!("连接状态 : {:?}", result.board.state);
                    println!(
                        "活跃地址 : {}",
                        result.board.active_host.as_deref().unwrap_or("-")
                    );
                    println!("可达端点 : {}", result.endpoints.len());
                    if let Some(err) = result.board.last_error {
                        println!("错误信息 : {err}");
                    }
                }
                return Ok(());
            }

            let url = format!("http://127.0.0.1:{target_port}/api/daemon/status");
            let resp = client
                .get(&url)
                .send()
                .await
                .map_err(|err| format!("无法连接守护进程 (127.0.0.1:{target_port}): {err}"))?;
            if !resp.status().is_success() {
                let text = resp.text().await.unwrap_or_default();
                return Err(format!("查询设备状态失败: {text}"));
            }
            let snap: DaemonStatusSnapshot = resp
                .json()
                .await
                .map_err(|err| format!("解析设备状态响应失败: {err}"))?;
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&snap.board).map_err(|e| e.to_string())?
                );
            } else {
                println!("连接状态 : {:?}", snap.board.state);
                println!(
                    "活跃地址 : {}",
                    snap.board.active_host.as_deref().unwrap_or("-")
                );
                if let Some(err) = snap.board.last_error {
                    println!("最近错误 : {err}");
                }
            }
            Ok(())
        }
    }
}

async fn handle_plugin(action: PluginAction) -> Result<(), String> {
    let paths = resolve_paths().map_err(|err| err.to_string())?;
    let client = build_http_client()?;

    match action {
        PluginAction::List { json, port } => {
            let target_port = resolve_target_port(&paths, port);
            let url = format!("http://127.0.0.1:{target_port}/api/plugins");
            let resp = client
                .get(&url)
                .send()
                .await
                .map_err(|err| format!("无法连接守护进程: {err}"))?;
            if !resp.status().is_success() {
                let text = resp.text().await.unwrap_or_default();
                return Err(format!("获取插件列表失败: {text}"));
            }
            let plugins: Value = resp
                .json()
                .await
                .map_err(|err| format!("解析插件列表失败: {err}"))?;
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&plugins).map_err(|e| e.to_string())?
                );
            } else if let Some(arr) = plugins.as_array() {
                if arr.is_empty() {
                    println!("当前没有已发现的插件");
                } else {
                    for item in arr {
                        let id = item.get("id").and_then(Value::as_str).unwrap_or("?");
                        let name = item.get("name").and_then(Value::as_str).unwrap_or("?");
                        let ver = item.get("version").and_then(Value::as_str).unwrap_or("?");
                        let state = item
                            .get("lifecycle_state")
                            .and_then(Value::as_str)
                            .unwrap_or("unknown");
                        let source = item.get("source").and_then(Value::as_str).unwrap_or("?");
                        println!("{id:<20} v{ver:<8} [{source:<8}] {state:<10} {name}");
                    }
                }
            }
            Ok(())
        }
        PluginAction::Reload { id, port } => {
            let target_port = resolve_target_port(&paths, port);
            let url = match &id {
                Some(pid) => {
                    let clean_id = validate_plugin_id_arg(pid)?;
                    format!("http://127.0.0.1:{target_port}/api/plugins/{clean_id}/reload")
                }
                None => format!("http://127.0.0.1:{target_port}/api/plugins/reload"),
            };
            let resp = client
                .post(&url)
                .send()
                .await
                .map_err(|err| format!("重载插件请求失败: {err}"))?;
            if !resp.status().is_success() {
                let text = resp.text().await.unwrap_or_default();
                return Err(format!("重载插件失败: {text}"));
            }
            match id {
                Some(pid) => println!("已热重载插件 {pid}"),
                None => println!("已重新扫描并热重载全部插件"),
            }
            Ok(())
        }
        PluginAction::Deploy {
            id,
            no_launch,
            port,
        } => {
            let clean_id = validate_plugin_id_arg(&id)?;
            let target_port = resolve_target_port(&paths, port);
            let url = format!("http://127.0.0.1:{target_port}/api/plugins/{clean_id}/deploy");
            let resp = client
                .post(&url)
                .json(&json!({ "launch": !no_launch }))
                .send()
                .await
                .map_err(|err| format!("部署插件请求失败: {err}"))?;
            if !resp.status().is_success() {
                let text = resp.text().await.unwrap_or_default();
                return Err(format!("部署插件 {clean_id} 失败: {text}"));
            }
            let body: Value = resp.json().await.unwrap_or_default();
            let msg = body
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("部署完成");
            println!("{msg}");
            Ok(())
        }
        PluginAction::Start { id, port } => {
            call_plugin_lifecycle(&client, &paths, port, &id, "start", "启动").await
        }
        PluginAction::Stop { id, port } => {
            call_plugin_lifecycle(&client, &paths, port, &id, "stop", "停止").await
        }
        PluginAction::Restart { id, port } => {
            call_plugin_lifecycle(&client, &paths, port, &id, "restart", "重启").await
        }
    }
}

async fn call_plugin_lifecycle(
    client: &reqwest::Client,
    paths: &AppPaths,
    port: Option<u16>,
    plugin_id: &str,
    action: &str,
    action_label: &str,
) -> Result<(), String> {
    let clean_id = validate_plugin_id_arg(plugin_id)?;
    let target_port = resolve_target_port(paths, port);
    let url = format!("http://127.0.0.1:{target_port}/api/plugins/{clean_id}/{action}");
    let resp = client
        .post(&url)
        .send()
        .await
        .map_err(|err| format!("{action_label}插件请求失败: {err}"))?;
    if !resp.status().is_success() {
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("{action_label}插件 {clean_id} 失败: {text}"));
    }
    println!("已{action_label}插件 {clean_id}");
    Ok(())
}

fn resolve_target_port(paths: &AppPaths, override_port: Option<u16>) -> u16 {
    if let Some(p) = override_port {
        return p;
    }
    if let Some(meta) = read_running_daemon_meta(paths) {
        if meta.http_port > 0 {
            return meta.http_port;
        }
    }
    DEFAULT_DAEMON_PORT
}

fn build_http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|err| format!("初始化 HTTP 客户端失败: {err}"))
}

async fn wait_for_shutdown_signal() {
    #[cfg(unix)]
    {
        let ctrl_c = async {
            let _ = tokio::signal::ctrl_c().await;
        };
        let mut sigterm =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).ok();
        let terminate = async {
            if let Some(ref mut stream) = sigterm {
                stream.recv().await;
            } else {
                std::future::pending::<()>().await;
            }
        };
        tokio::select! {
            _ = ctrl_c => {}
            _ = terminate => {}
        }
    }

    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}
