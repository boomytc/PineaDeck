//! Desktop-only listener and lifetime. The inherited stdin pipe dies with Electron,
//! including on a crash. Only the child that reserved the port advertises it.
use std::{
    collections::HashMap,
    fs,
    io::{self, Read, Write},
    net::SocketAddr,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use axum::{
    body::Bytes,
    extract::{Path as UrlPath, State},
    http::{header, StatusCode},
    middleware,
    response::{IntoResponse, Response},
    routing::get,
    Router,
};
use pinea_daemon::{
    build_router, load_or_bootstrap_config, require_loopback_middleware, DaemonOptions,
    DaemonRuntime, LoopbackGuardConfig,
};
use pinea_protocol::{BoardConnectionState, DaemonEvent, PluginLifecycleState};
use tokio::{
    net::TcpListener,
    sync::{broadcast::error::RecvError, oneshot},
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
type Assets = Arc<HashMap<String, (&'static str, Bytes)>>;

fn load_assets(dir: &Path) -> Result<Assets> {
    let mut assets = HashMap::new();
    for entry in fs::read_dir(dir.join("assets"))? {
        let file = entry?;
        if !file.file_type()?.is_file() {
            continue;
        }
        let name = file
            .file_name()
            .into_string()
            .map_err(|_| "无效资源文件名")?;
        let mime = match name.rsplit_once('.').map(|(_, ext)| ext) {
            Some("js") => "text/javascript",
            Some("css") => "text/css",
            Some("svg") => "image/svg+xml",
            Some("png") => "image/png",
            Some("woff2") => "font/woff2",
            _ => continue,
        };
        assets.insert(name, (mime, Bytes::from(fs::read(file.path())?)));
    }
    Ok(Arc::new(assets))
}

async fn asset(State(files): State<Assets>, UrlPath(name): UrlPath<String>) -> Response {
    match files.get(&name) {
        Some((mime, body)) => (
            [
                (header::CONTENT_TYPE, *mime),
                (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            ],
            body.clone(),
        )
            .into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

fn renderer(dir: &Path, port: u16) -> Result<Router> {
    // Only serve the generated entry point and indexed build files, never an arbitrary path.
    let index = Bytes::from(fs::read(dir.join("index.html"))?);
    let policy = format!("default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws://127.0.0.1:{port}; frame-src http://127.0.0.1:* http://localhost:* http://[::1]:* https://127.0.0.1:* https://localhost:*; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    Ok(Router::new()
        .route(
            "/",
            get(move || async move {
                (
                    [
                        (header::CONTENT_TYPE, "text/html; charset=utf-8".to_owned()),
                        (header::CACHE_CONTROL, "no-store".into()),
                        (header::CONTENT_SECURITY_POLICY, policy),
                        (header::REFERRER_POLICY, "no-referrer".into()),
                        (header::X_CONTENT_TYPE_OPTIONS, "nosniff".into()),
                    ],
                    index,
                )
            }),
        )
        .route("/assets/{name}", get(asset))
        .with_state(load_assets(dir)?)
        .layer(middleware::from_fn_with_state(
            LoopbackGuardConfig { server_port: port },
            require_loopback_middleware,
        )))
}

fn publish(runtime: &DaemonRuntime) -> io::Result<()> {
    let status = runtime.status_snapshot();
    let label = match status.board.state {
        BoardConnectionState::Connected => match status.board.active_host {
            Some(host) => format!("已连接 ({host})"),
            None => "已连接".into(),
        },
        BoardConnectionState::Connecting => "连接中".into(),
        BoardConnectionState::Disconnected => "未连接".into(),
        BoardConnectionState::Error => "连接异常".into(),
    };
    let count = status
        .running_plugins
        .iter()
        .filter(|p| {
            matches!(
                p.lifecycle_state,
                PluginLifecycleState::Running | PluginLifecycleState::Degraded
            )
        })
        .count();
    let msg = serde_json::json!({
        "pid": status.pid, "port": status.http_port, "tray": runtime.config().tray,
        "label":format!("设备：{label} · 运行插件：{count}")
    });
    let mut out = io::stdout().lock();
    writeln!(out, "{msg}")?;
    out.flush()
}

async fn watch(runtime: &DaemonRuntime, mut eof: oneshot::Receiver<()>) -> Result<()> {
    let mut events = runtime.subscribe_events();
    let cancel = runtime.cancel_token();
    publish(runtime)?;
    let signal = super::wait_for_shutdown_signal();
    tokio::pin!(signal);
    loop {
        tokio::select! {
            _ = &mut eof => break,
            _ = &mut signal => break,
            _ = cancel.cancelled() => break,
            event = events.recv() => match event {
                Ok(DaemonEvent::DaemonStateChanged(_) | DaemonEvent::DeviceStatusChanged(_) | DaemonEvent::PluginStateChanged(_)) | Err(RecvError::Lagged(_)) => publish(runtime)?,
                Err(RecvError::Closed) => break,
                _ => {}
            }
        }
    }
    Ok(())
}

async fn bind(host: &str, port: u16) -> io::Result<Vec<TcpListener>> {
    let primary = TcpListener::bind((host, port)).await?;
    let ip = primary.local_addr()?.ip();
    let mut listeners = vec![primary];
    if ip != std::net::Ipv4Addr::UNSPECIFIED && ip != std::net::Ipv4Addr::LOCALHOST {
        listeners.push(TcpListener::bind(("127.0.0.1", port)).await?);
    }
    Ok(listeners)
}

pub async fn run(resources: PathBuf, dist: PathBuf) -> Result<()> {
    let (tx, eof) = oneshot::channel();
    // A dedicated thread avoids blocking the async runtime at shutdown on Windows.
    std::thread::spawn(move || {
        let _ = io::stdin().read_exact(&mut [0]);
        let _ = tx.send(());
    });
    let mut paths = pinea_paths::resolve_paths()?;
    pinea_paths::ensure_dirs(&paths)?;
    let cfg = load_or_bootstrap_config(&paths)?;
    let ownership = super::claim_instance(&paths);
    let mut isolated = None;
    let listeners = match ownership.as_ref() {
        Ok(_) => bind(&cfg.server.host, cfg.server.port).await,
        Err(_) => Err(io::ErrorKind::AddrInUse.into()),
    };
    let listeners = match listeners {
        Ok(listeners) => listeners,
        Err(_) => {
            // 回退实例仅使用临时目录，不应阻止 CLI 使用标准状态目录。
            drop(ownership);
            let dir = tempfile::Builder::new()
                .prefix("desktop-")
                .tempdir_in(&paths.state_dir)?;
            paths.state_dir = dir.path().to_owned();
            isolated = Some(dir);
            vec![TcpListener::bind("127.0.0.1:0").await?]
        }
    };
    let bound = listeners[0].local_addr()?;
    let ui = renderer(&dist, bound.port())?;
    let mut options = DaemonOptions::from_paths_with_resource_dir(paths, Some(resources));
    options.port_override = Some(bound.port());
    options.host_override = Some(bound.ip().to_string());
    let runtime = DaemonRuntime::new(options)?;
    runtime.set_bound_http_addr(bound);
    if let Err(error) = runtime.start().await {
        runtime.shutdown().await;
        return Err(error.into());
    }
    if isolated.is_some() {
        runtime.log_hub().warn(
            "daemon",
            format!(
                "端口或状态目录已占用，桌面使用独立回环端口 {}",
                bound.port()
            ),
        );
    }
    let app = build_router(runtime.clone()).merge(ui);
    let mut servers = tokio::task::JoinSet::new();
    for listener in listeners {
        let router = app.clone();
        let cancel = runtime.cancel_token();
        servers.spawn(async move {
            axum::serve(
                listener,
                router.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .with_graceful_shutdown(cancel.cancelled_owned())
            .await
        });
    }
    let result = tokio::select! {
        res = watch(&runtime, eof) => res,
        _ = servers.join_next() => if runtime.cancel_token().is_cancelled() { Ok(()) } else { Err("桌面网关意外停止".into()) },
    };
    runtime.cancel_token().cancel();
    let _ = tokio::time::timeout(Duration::from_secs(2), async {
        while servers.join_next().await.is_some() {}
    })
    .await;
    runtime.shutdown().await;
    result
}
