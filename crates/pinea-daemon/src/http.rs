//! PineaDeck Axum HTTP + WebSocket 网关。
//!
//! 安全边界：
//! - 所有 `/api/daemon/*`、`/api/paths`、`/api/config`、`/api/board/*`、`/api/mirror/*`、
//!   `/api/logs*`、`/api/diagnostics`、`/api/events`、`/api/plugins` 与 `/api/plugins/{id}/ui/{*path}`
//!   均强制经过本机回环安全中间件校验；
//! - 仅插件只读遥测端点（`/api/plugins/sys_monitor/telemetry` 与兼容别名 `/api/telemetry`）
//!   面向 USB / LAN 板端开放，且绝不泄露任何敏感信息。

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::middleware;
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post, put};
use axum::{Json, Router};
use bytes::Bytes;
use futures_util::stream::unfold;
use futures_util::{SinkExt, StreamExt};
use pinea_device::apps::PowerAction;
use pinea_device::DeviceError;
use pinea_plugin_host::error::PluginHostError;
use pinea_protocol::{
    ExternalPluginEntry, MirrorKeyAction, MirrorKeyEvent, MirrorTouchAction, MirrorTouchEvent,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio::time::timeout;

use crate::error::{DaemonError, DaemonResult};
use crate::runtime::{ConfigPatch, DaemonRuntime, InstallSshKeyRequest};
use crate::security::{
    public_loopback_cors_middleware, require_loopback_middleware, LoopbackGuardConfig,
};

#[derive(Debug, Default, Deserialize)]
struct ConnectRequest {
    #[serde(default)]
    host: Option<String>,
}

#[derive(Deserialize)]
struct SetPasswordRequest {
    password: String,
    #[serde(default)]
    persist_keychain: bool,
}

#[derive(Debug, Default, Deserialize)]
struct MirrorStartRequest {
    #[serde(default)]
    fps: Option<u8>,
    #[serde(default)]
    quality: Option<u8>,
}

#[derive(Debug, Default, Deserialize)]
struct SnapshotQuery {
    #[serde(default)]
    quality: Option<u8>,
}

#[derive(Debug, Deserialize)]
struct SaveDesktopOrderRequest {
    order: Vec<String>,
    #[serde(default = "default_true")]
    reload_launcher: bool,
}

#[derive(Debug, Default, Deserialize)]
struct ResetDesktopOrderRequest {
    #[serde(default = "default_true")]
    reload_launcher: bool,
}

#[derive(Debug, Deserialize)]
struct PowerRequest {
    action: PowerAction,
}

#[derive(Debug, Default, Deserialize)]
struct DeployPluginRequest {
    #[serde(default = "default_true")]
    launch: bool,
}

#[derive(Debug, Default, Deserialize)]
struct LogsQuery {
    #[serde(default = "default_logs_limit")]
    limit: usize,
}

#[derive(Debug, Serialize)]
struct OkMessageResponse {
    ok: bool,
    message: String,
}

/// 将 `DaemonError` 转换为语义清晰的 HTTP 状态码与中文错误正文（绝不泄露凭据）。
pub struct ApiError(pub DaemonError);

impl From<DaemonError> for ApiError {
    fn from(value: DaemonError) -> Self {
        Self(value)
    }
}

impl From<DeviceError> for ApiError {
    fn from(value: DeviceError) -> Self {
        Self(DaemonError::Device(value))
    }
}

impl From<PluginHostError> for ApiError {
    fn from(value: PluginHostError) -> Self {
        Self(DaemonError::PluginHost(value))
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let status = match &self.0 {
            DaemonError::InvalidArgument(_) | DaemonError::Protocol(_) | DaemonError::Json(_) => {
                StatusCode::BAD_REQUEST
            }
            DaemonError::InvalidState(_) => StatusCode::CONFLICT,
            DaemonError::PluginHost(PluginHostError::NotFound(_)) => StatusCode::NOT_FOUND,
            DaemonError::PluginHost(PluginHostError::PathTraversal(_)) => StatusCode::FORBIDDEN,
            DaemonError::PluginHost(
                PluginHostError::InvalidSettings(_) | PluginHostError::InvalidOperation(_),
            ) => StatusCode::BAD_REQUEST,
            DaemonError::Device(DeviceError::InvalidArgument(_) | DeviceError::Protocol(_)) => {
                StatusCode::BAD_REQUEST
            }
            DaemonError::Device(DeviceError::Auth(_)) => StatusCode::UNAUTHORIZED,
            DaemonError::Device(
                DeviceError::ProtectedApp { .. } | DeviceError::PathTraversal(_),
            ) => StatusCode::FORBIDDEN,
            DaemonError::Device(DeviceError::NotFound(_)) => StatusCode::NOT_FOUND,
            DaemonError::Device(DeviceError::Connection(_) | DeviceError::Timeout { .. }) => {
                StatusCode::SERVICE_UNAVAILABLE
            }
            DaemonError::Device(DeviceError::CommandFailed { .. }) => StatusCode::BAD_GATEWAY,
            _ => StatusCode::INTERNAL_SERVER_ERROR,
        };
        (status, self.0.to_string()).into_response()
    }
}

/// 构建 PineaDeck 完整 Axum HTTP + WebSocket 路由实例。
pub fn build_router(runtime: Arc<DaemonRuntime>) -> Router {
    let guard_cfg = LoopbackGuardConfig {
        server_port: runtime.http_port(),
    };

    // 面向 USB / LAN 板端开放的只读遥测端点（零凭据、零控制权限；对本机 Tauri/回环源回显精确 CORS）
    let public_routes = Router::new()
        .route("/api/plugins/sys_monitor/telemetry", get(get_telemetry))
        .route("/api/telemetry", get(get_telemetry))
        .layer(middleware::from_fn_with_state(
            guard_cfg,
            public_loopback_cors_middleware,
        ));

    // 严格本机回环保护的全部管控路由与动态 ESM 资产路由
    let protected_routes = Router::new()
        // Daemon & 基础系统信息
        .route("/api/daemon/status", get(get_daemon_status))
        .route("/api/daemon/shutdown", post(post_daemon_shutdown))
        .route("/api/daemon/stop", post(post_daemon_shutdown))
        .route("/api/paths", get(get_paths))
        .route("/api/config", get(get_config).put(put_config))
        .route("/api/settings/config", get(get_config).put(put_config))
        // 设备认证、扫描连接与板端应用管控
        .route("/api/board/credential/status", get(get_credential_status))
        .route(
            "/api/board/credential/password",
            post(post_set_password).delete(delete_clear_password),
        )
        .route("/api/board/ssh-key/install", post(post_install_ssh_key))
        .route("/api/board/scan", post(post_board_scan))
        .route("/api/board/connect", post(post_board_connect))
        .route("/api/board/disconnect", post(post_board_disconnect))
        .route("/api/board/apps", get(get_board_apps))
        .route("/api/board/apps/{app_id}/icon", get(get_board_app_icon))
        .route(
            "/api/board/apps/{app_id}/launch",
            post(post_board_launch_app),
        )
        .route("/api/board/apps/{app_id}", delete(delete_board_app))
        .route("/api/board/desktop/home", post(post_board_return_desktop))
        .route("/api/board/desktop/order", put(put_board_desktop_order))
        .route(
            "/api/board/desktop/order/reset",
            post(post_board_reset_order),
        )
        .route("/api/board/power", post(post_board_power))
        // 实时投屏（HTTP 控制 + MJPEG 流 + 单帧快照 + WebSocket）
        .route("/api/board/mirror/status", get(get_mirror_status))
        .route("/api/board/mirror/start", post(post_mirror_start))
        .route("/api/board/mirror/stop", post(post_mirror_stop))
        .route("/api/board/mirror/options", put(put_mirror_options))
        .route("/api/board/mirror/stream", get(get_mirror_mjpeg_stream))
        .route("/api/board/mirror/snapshot", get(get_mirror_snapshot))
        .route("/api/board/mirror/ws", get(ws_mirror_handler))
        .route("/api/board/mirror/touch", post(post_mirror_touch))
        .route("/api/board/mirror/key", post(post_mirror_key))
        .route("/api/mirror/status", get(get_mirror_status))
        // 插件宿主管控与动态 ESM 资产分发
        .route("/api/plugins", get(get_plugins))
        .route("/api/plugins/reload", post(post_reload_all_plugins))
        .route("/api/plugins/external", post(post_add_external_plugin))
        .route(
            "/api/plugins/external/{plugin_id}",
            delete(delete_external_plugin),
        )
        .route(
            "/api/plugins/{plugin_id}/deploy",
            post(post_deploy_plugin_board),
        )
        .route("/api/plugins/{plugin_id}/start", post(post_start_plugin))
        .route("/api/plugins/{plugin_id}/stop", post(post_stop_plugin))
        .route(
            "/api/plugins/{plugin_id}/restart",
            post(post_restart_plugin),
        )
        .route("/api/plugins/{plugin_id}/reload", post(post_reload_plugin))
        .route(
            "/api/plugins/{plugin_id}/settings",
            get(get_plugin_settings)
                .post(post_save_plugin_settings)
                .put(post_save_plugin_settings),
        )
        .route(
            "/api/plugins/{plugin_id}/ui/{*asset_path}",
            get(get_plugin_ui_asset),
        )
        // 日志、诊断与实时事件 WebSocket
        .route("/api/logs", get(get_recent_logs))
        .route("/api/logs/recent", get(get_recent_logs))
        .route("/api/diagnostics", get(get_diagnostics))
        .route("/api/events", get(ws_events_handler))
        .layer(middleware::from_fn_with_state(
            guard_cfg,
            require_loopback_middleware,
        ));

    Router::new()
        .merge(public_routes)
        .merge(protected_routes)
        .with_state(runtime)
}

/// 绑定指定 `TcpListener` 并启动 Axum 服务，监听 `runtime.cancel_token()` 实现优雅停机。
pub async fn serve_with_listener(
    runtime: Arc<DaemonRuntime>,
    listener: TcpListener,
) -> DaemonResult<()> {
    let local_addr = listener
        .local_addr()
        .map_err(|err| DaemonError::Http(format!("读取监听地址失败: {err}")))?;
    runtime.set_bound_http_port(local_addr.port());

    let app = build_router(Arc::clone(&runtime));
    let cancel = runtime.cancel_token();
    runtime.log_hub().info(
        "daemon",
        format!("HTTP/WS 服务已监听 http://{local_addr}"),
    );

    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(async move {
        cancel.cancelled().await;
    })
    .await
    .map_err(|err| DaemonError::Http(format!("HTTP 服务运行异常: {err}")))
}

/// 按配置绑定 `host:port` 并运行 HTTP/WS 服务直至优雅停机。
pub async fn serve_http(runtime: Arc<DaemonRuntime>) -> DaemonResult<()> {
    let cfg = runtime.config();
    let bind_addr = format!("{}:{}", cfg.server.host, runtime.http_port());
    let listener = TcpListener::bind(&bind_addr)
        .await
        .map_err(|err| DaemonError::Http(format!("绑定监听地址 {bind_addr} 失败: {err}")))?;
    serve_with_listener(runtime, listener).await
}

// ==================== 公开只读遥测端点 ====================

async fn get_telemetry(State(runtime): State<Arc<DaemonRuntime>>) -> impl IntoResponse {
    Json(runtime.telemetry_snapshot())
}

// ==================== Daemon & 系统配置 ====================

async fn get_daemon_status(State(runtime): State<Arc<DaemonRuntime>>) -> impl IntoResponse {
    Json(runtime.status_snapshot())
}

async fn post_daemon_shutdown(State(runtime): State<Arc<DaemonRuntime>>) -> impl IntoResponse {
    let rt = Arc::clone(&runtime);
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(40)).await;
        rt.shutdown().await;
    });
    Json(OkMessageResponse {
        ok: true,
        message: "已收到优雅停机指令".to_string(),
    })
}

async fn get_paths(State(runtime): State<Arc<DaemonRuntime>>) -> impl IntoResponse {
    Json(runtime.paths().clone())
}

async fn get_config(State(runtime): State<Arc<DaemonRuntime>>) -> impl IntoResponse {
    Json(runtime.config())
}

async fn put_config(
    State(runtime): State<Arc<DaemonRuntime>>,
    Json(patch): Json<ConfigPatch>,
) -> Result<impl IntoResponse, ApiError> {
    let updated = runtime.update_config(patch).await?;
    Ok(Json(updated))
}

// ==================== 设备连接、认证与板端应用 ====================

async fn get_credential_status(State(runtime): State<Arc<DaemonRuntime>>) -> impl IntoResponse {
    Json(runtime.credential_status())
}

async fn post_set_password(
    State(runtime): State<Arc<DaemonRuntime>>,
    Json(req): Json<SetPasswordRequest>,
) -> Result<impl IntoResponse, ApiError> {
    let status = runtime.set_runtime_password(req.password, req.persist_keychain)?;
    Ok(Json(status))
}

async fn delete_clear_password(
    State(runtime): State<Arc<DaemonRuntime>>,
) -> Result<impl IntoResponse, ApiError> {
    let status = runtime.clear_runtime_password()?;
    Ok(Json(status))
}

async fn post_install_ssh_key(
    State(runtime): State<Arc<DaemonRuntime>>,
    Json(req): Json<InstallSshKeyRequest>,
) -> Result<impl IntoResponse, ApiError> {
    let message = runtime.install_ssh_key(req).await?;
    Ok(Json(OkMessageResponse { ok: true, message }))
}

async fn post_board_scan(
    State(runtime): State<Arc<DaemonRuntime>>,
) -> Result<impl IntoResponse, ApiError> {
    let result = runtime.scan_or_connect_device(None).await?;
    Ok(Json(result))
}

async fn post_board_connect(
    State(runtime): State<Arc<DaemonRuntime>>,
    body: Option<Json<ConnectRequest>>,
) -> Result<impl IntoResponse, ApiError> {
    let host = body.and_then(|Json(req)| req.host);
    let result = runtime.scan_or_connect_device(host.as_deref()).await?;
    Ok(Json(result))
}

async fn post_board_disconnect(State(runtime): State<Arc<DaemonRuntime>>) -> impl IntoResponse {
    runtime.disconnect_device().await;
    Json(OkMessageResponse {
        ok: true,
        message: "已断开设备连接".to_string(),
    })
}

async fn get_board_apps(
    State(runtime): State<Arc<DaemonRuntime>>,
) -> Result<impl IntoResponse, ApiError> {
    let apps = runtime.list_board_apps().await?;
    Ok(Json(apps))
}

async fn get_board_app_icon(
    State(runtime): State<Arc<DaemonRuntime>>,
    AxumPath(app_id): AxumPath<String>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let icon = runtime.board_apps().get_app_icon(&app_id).await?;
    let mut resp_headers = HeaderMap::new();
    if let Ok(etag_val) = HeaderValue::from_str(&icon.etag) {
        resp_headers.insert(header::ETAG, etag_val);
    }
    resp_headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=3600"),
    );
    resp_headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );

    if headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v == icon.etag)
    {
        return Ok((StatusCode::NOT_MODIFIED, resp_headers).into_response());
    }

    resp_headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static(icon.media_type),
    );
    Ok((StatusCode::OK, resp_headers, icon.bytes).into_response())
}

async fn post_board_launch_app(
    State(runtime): State<Arc<DaemonRuntime>>,
    AxumPath(app_id): AxumPath<String>,
) -> Result<impl IntoResponse, ApiError> {
    let host = runtime.board_apps().launch_app(&app_id, None).await?;
    Ok(Json(OkMessageResponse {
        ok: true,
        message: format!("已在板端 {host} 拉起应用 {app_id}"),
    }))
}

async fn post_board_return_desktop(
    State(runtime): State<Arc<DaemonRuntime>>,
) -> Result<impl IntoResponse, ApiError> {
    let host = runtime.board_apps().stop_foreground_app(None).await?;
    Ok(Json(OkMessageResponse {
        ok: true,
        message: format!("已优雅返回 {host} 松果桌面"),
    }))
}

async fn delete_board_app(
    State(runtime): State<Arc<DaemonRuntime>>,
    AxumPath(app_id): AxumPath<String>,
) -> Result<impl IntoResponse, ApiError> {
    let host = runtime.board_apps().uninstall_app(&app_id).await?;
    Ok(Json(OkMessageResponse {
        ok: true,
        message: format!("已从板端 {host} 卸载应用 {app_id}"),
    }))
}

async fn put_board_desktop_order(
    State(runtime): State<Arc<DaemonRuntime>>,
    Json(req): Json<SaveDesktopOrderRequest>,
) -> Result<impl IntoResponse, ApiError> {
    let outcome = runtime
        .save_desktop_order(&req.order, req.reload_launcher)
        .await?;
    Ok(Json(outcome))
}

async fn post_board_reset_order(
    State(runtime): State<Arc<DaemonRuntime>>,
    body: Option<Json<ResetDesktopOrderRequest>>,
) -> Result<impl IntoResponse, ApiError> {
    let reload = body.map(|Json(r)| r.reload_launcher).unwrap_or(true);
    let outcome = runtime.reset_desktop_order(reload).await?;
    Ok(Json(outcome))
}

async fn post_board_power(
    State(runtime): State<Arc<DaemonRuntime>>,
    Json(req): Json<PowerRequest>,
) -> Result<impl IntoResponse, ApiError> {
    let host = runtime.board_power(req.action).await?;
    Ok(Json(OkMessageResponse {
        ok: true,
        message: format!("已向 {host} 下发电源操作"),
    }))
}

// ==================== 实时投屏 ====================

async fn get_mirror_status(State(runtime): State<Arc<DaemonRuntime>>) -> impl IntoResponse {
    Json(runtime.mirror().status())
}

async fn post_mirror_start(
    State(runtime): State<Arc<DaemonRuntime>>,
    body: Option<Json<MirrorStartRequest>>,
) -> Result<impl IntoResponse, ApiError> {
    let (fps, quality) = body
        .map(|Json(req)| (req.fps, req.quality))
        .unwrap_or((None, None));
    let status = runtime.start_mirror(fps, quality).await?;
    Ok(Json(status))
}

async fn post_mirror_stop(State(runtime): State<Arc<DaemonRuntime>>) -> impl IntoResponse {
    let status = runtime.stop_mirror().await;
    Json(status)
}

async fn put_mirror_options(
    State(runtime): State<Arc<DaemonRuntime>>,
    Json(req): Json<MirrorStartRequest>,
) -> Result<impl IntoResponse, ApiError> {
    let status = runtime.update_mirror_options(req.fps, req.quality).await?;
    Ok(Json(status))
}

async fn get_mirror_snapshot(
    State(runtime): State<Arc<DaemonRuntime>>,
    Query(query): Query<SnapshotQuery>,
) -> Result<Response, ApiError> {
    let quality = query.quality.unwrap_or_else(|| runtime.config().mirror.default_quality);
    let jpeg = runtime.mirror().capture_snapshot(quality).await?;
    Ok((
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, HeaderValue::from_static("image/jpeg")),
            (header::CACHE_CONTROL, HeaderValue::from_static("no-store")),
            (
                header::X_CONTENT_TYPE_OPTIONS,
                HeaderValue::from_static("nosniff"),
            ),
        ],
        jpeg,
    )
        .into_response())
}

async fn get_mirror_mjpeg_stream(
    State(runtime): State<Arc<DaemonRuntime>>,
) -> Result<Response, ApiError> {
    let mut sub = runtime.mirror().subscribe().await?;
    let initial_frame = runtime.mirror().latest_frame().await;
    runtime.mirror().request_keyframe().await;
    let cancel = runtime.cancel_token();
    let (tx, rx) = mpsc::channel::<Result<Bytes, std::io::Error>>(2);

    tokio::spawn(async move {
        let mut last_sent_seq: Option<u32> = None;

        if let Some(frame) = initial_frame {
            if !frame.jpeg.is_empty() {
                let mut part = Vec::with_capacity(frame.jpeg.len() + 96);
                let header_str = format!(
                    "--frame\r\nContent-Type: image/jpeg\r\nContent-Length: {}\r\n\r\n",
                    frame.jpeg.len()
                );
                part.extend_from_slice(header_str.as_bytes());
                part.extend_from_slice(&frame.jpeg);
                part.extend_from_slice(b"\r\n");
                if tx.send(Ok(Bytes::from(part))).await.is_err() {
                    sub.unsubscribe().await;
                    return;
                }
                last_sent_seq = Some(frame.seq);
            }
        }

        loop {
            tokio::select! {
                _ = cancel.cancelled() => break,
                frame_res = sub.recv_frame() => {
                    match frame_res {
                        Ok(mut latest) => {
                            // 排空通道内已积压的较旧帧，只推送最新一帧以消除累积延迟
                            loop {
                                match sub.try_recv_frame() {
                                    Ok(newer) => {
                                        if !newer.jpeg.is_empty() {
                                            latest = newer;
                                        }
                                    }
                                    Err(tokio::sync::broadcast::error::TryRecvError::Lagged(_)) => continue,
                                    Err(tokio::sync::broadcast::error::TryRecvError::Empty)
                                    | Err(tokio::sync::broadcast::error::TryRecvError::Closed) => break,
                                }
                            }
                            if latest.jpeg.is_empty() || last_sent_seq == Some(latest.seq) {
                                continue;
                            }
                            let mut part = Vec::with_capacity(latest.jpeg.len() + 96);
                            let header_str = format!(
                                "--frame\r\nContent-Type: image/jpeg\r\nContent-Length: {}\r\n\r\n",
                                latest.jpeg.len()
                            );
                            part.extend_from_slice(header_str.as_bytes());
                            part.extend_from_slice(&latest.jpeg);
                            part.extend_from_slice(b"\r\n");
                            if tx.send(Ok(Bytes::from(part))).await.is_err() {
                                break;
                            }
                            last_sent_seq = Some(latest.seq);
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
            }
        }
        sub.unsubscribe().await;
    });

    let body_stream = unfold(rx, |mut rx| async move {
        rx.recv().await.map(|item| (item, rx))
    });

    Ok((
        StatusCode::OK,
        [
            (
                header::CONTENT_TYPE,
                HeaderValue::from_static("multipart/x-mixed-replace; boundary=frame"),
            ),
            (
                header::CACHE_CONTROL,
                HeaderValue::from_static("no-store, no-cache, must-revalidate"),
            ),
            (
                header::X_CONTENT_TYPE_OPTIONS,
                HeaderValue::from_static("nosniff"),
            ),
        ],
        Body::from_stream(body_stream),
    )
        .into_response())
}

async fn post_mirror_touch(
    State(runtime): State<Arc<DaemonRuntime>>,
    Json(event): Json<MirrorTouchEvent>,
) -> Result<impl IntoResponse, ApiError> {
    runtime.send_mirror_touch(event).await?;
    Ok(Json(OkMessageResponse {
        ok: true,
        message: "触控指令已发送".to_string(),
    }))
}

async fn post_mirror_key(
    State(runtime): State<Arc<DaemonRuntime>>,
    Json(event): Json<MirrorKeyEvent>,
) -> Result<impl IntoResponse, ApiError> {
    runtime.send_mirror_key(event).await?;
    Ok(Json(OkMessageResponse {
        ok: true,
        message: "按键指令已发送".to_string(),
    }))
}

async fn ws_mirror_handler(
    State(runtime): State<Arc<DaemonRuntime>>,
    ws: WebSocketUpgrade,
) -> Response {
    ws.on_upgrade(move |socket| handle_mirror_socket(runtime, socket))
}

async fn handle_mirror_socket(runtime: Arc<DaemonRuntime>, socket: WebSocket) {
    let Ok(mut sub) = runtime.mirror().subscribe().await else {
        return;
    };
    let viewer_id = sub.viewer_id().to_string();
    let mut status_rx = sub.status_receiver();
    let (mut ws_tx, mut ws_rx) = socket.split();
    let cancel = runtime.cancel_token();

    // 首次连接推送当前投屏状态与最新缓存帧，并主动向板端请求关键帧确保画面即时同步
    let initial = status_rx.borrow().clone();
    if let Ok(text) = serde_json::to_string(&json!({ "type": "status", "payload": initial })) {
        let _ = ws_tx.send(Message::Text(text.into())).await;
    }

    let mut last_sent_seq: Option<u32> = None;
    if let Some(frame) = runtime.mirror().latest_frame().await {
        if !frame.jpeg.is_empty() {
            if ws_tx.send(Message::Binary(frame.jpeg.clone())).await.is_err() {
                sub.unsubscribe().await;
                return;
            }
            last_sent_seq = Some(frame.seq);
        }
    }
    runtime.mirror().request_keyframe().await;

    loop {
        tokio::select! {
            _ = cancel.cancelled() => break,
            frame_res = sub.recv_frame() => {
                match frame_res {
                    Ok(mut latest) => {
                        loop {
                            match sub.try_recv_frame() {
                                Ok(newer) => {
                                    if !newer.jpeg.is_empty() {
                                        latest = newer;
                                    }
                                }
                                Err(tokio::sync::broadcast::error::TryRecvError::Lagged(_)) => continue,
                                Err(tokio::sync::broadcast::error::TryRecvError::Empty)
                                | Err(tokio::sync::broadcast::error::TryRecvError::Closed) => break,
                            }
                        }
                        if !latest.jpeg.is_empty() && last_sent_seq != Some(latest.seq) {
                            if ws_tx.send(Message::Binary(latest.jpeg.clone())).await.is_err() {
                                break;
                            }
                            last_sent_seq = Some(latest.seq);
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
            status_res = status_rx.changed() => {
                if status_res.is_err() {
                    break;
                }
                let st = status_rx.borrow_and_update().clone();
                if let Ok(text) = serde_json::to_string(&json!({ "type": "status", "payload": st })) {
                    if ws_tx.send(Message::Text(text.into())).await.is_err() {
                        break;
                    }
                }
            }
            incoming = ws_rx.next() => {
                match incoming {
                    Some(Ok(Message::Text(text))) => {
                        if let Ok(msg) = serde_json::from_str::<Value>(&text) {
                            if let Some(reply) = handle_mirror_ws_command(&runtime, &viewer_id, &msg).await {
                                if ws_tx.send(Message::Text(reply.into())).await.is_err() {
                                    break;
                                }
                            }
                        }
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        if ws_tx.send(Message::Pong(payload)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    _ => {}
                }
            }
        }
    }

    sub.unsubscribe().await;
}

async fn handle_mirror_ws_command(
    runtime: &Arc<DaemonRuntime>,
    viewer_id: &str,
    msg: &Value,
) -> Option<String> {
    let mtype = msg.get("type").and_then(Value::as_str)?.trim();
    match mtype {
        "ping" => Some(json!({ "type": "pong" }).to_string()),
        "keyframe" => {
            runtime.mirror().request_keyframe().await;
            None
        }
        "touch" => {
            let action = match msg.get("action").and_then(Value::as_str).unwrap_or("") {
                "down" => MirrorTouchAction::Down,
                "move" => MirrorTouchAction::Move,
                "up" => MirrorTouchAction::Up,
                "tap" => MirrorTouchAction::Tap,
                _ => return Some(json!({ "type": "error", "message": "未知触控动作" }).to_string()),
            };
            let x = msg.get("x").and_then(Value::as_u64).unwrap_or(0) as u16;
            let y = msg.get("y").and_then(Value::as_u64).unwrap_or(0) as u16;
            let duration_ms = msg
                .get("duration_ms")
                .and_then(Value::as_u64)
                .map(|v| v as u32);
            let event = MirrorTouchEvent {
                action,
                x,
                y,
                duration_ms,
            };
            if let Err(err) = runtime.mirror().send_touch(event, viewer_id).await {
                return Some(json!({ "type": "error", "message": err.to_string() }).to_string());
            }
            None
        }
        "key" => {
            let mode = msg
                .get("action")
                .or_else(|| msg.get("mode"))
                .and_then(Value::as_str)
                .unwrap_or("short_press");
            let action = match mode {
                "long" | "long_press" => MirrorKeyAction::LongPress,
                "hold" => MirrorKeyAction::Hold,
                _ => MirrorKeyAction::ShortPress,
            };
            let key = msg
                .get("key")
                .and_then(Value::as_str)
                .unwrap_or("func")
                .to_string();
            let hold_ms = msg.get("hold_ms").and_then(Value::as_u64).map(|v| v as u32);
            let event = MirrorKeyEvent {
                key,
                action,
                hold_ms,
            };
            if let Err(err) = runtime.mirror().send_key(event).await {
                return Some(json!({ "type": "error", "message": err.to_string() }).to_string());
            }
            None
        }
        "config" => {
            let fps = msg.get("fps").and_then(Value::as_u64).map(|v| v as u8);
            let quality = msg.get("quality").and_then(Value::as_u64).map(|v| v as u8);
            if let Err(err) = runtime.update_mirror_options(fps, quality).await {
                return Some(json!({ "type": "error", "message": err.to_string() }).to_string());
            }
            None
        }
        _ => None,
    }
}

// ==================== 插件宿主与动态 ESM 资产 ====================

async fn get_plugins(State(runtime): State<Arc<DaemonRuntime>>) -> impl IntoResponse {
    Json(runtime.plugin_host().list_plugins())
}

async fn post_reload_all_plugins(
    State(runtime): State<Arc<DaemonRuntime>>,
) -> Result<impl IntoResponse, ApiError> {
    let list = runtime.reload_plugins_from_disk().await?;
    Ok(Json(list))
}

async fn post_add_external_plugin(
    State(runtime): State<Arc<DaemonRuntime>>,
    Json(entry): Json<ExternalPluginEntry>,
) -> Result<impl IntoResponse, ApiError> {
    let list = runtime.add_external_plugin(entry).await?;
    Ok(Json(list))
}

async fn delete_external_plugin(
    State(runtime): State<Arc<DaemonRuntime>>,
    AxumPath(plugin_id): AxumPath<String>,
) -> Result<impl IntoResponse, ApiError> {
    runtime.remove_external_plugin(&plugin_id).await?;
    Ok(Json(OkMessageResponse {
        ok: true,
        message: format!("已移除外部插件 {plugin_id}"),
    }))
}

async fn post_deploy_plugin_board(
    State(runtime): State<Arc<DaemonRuntime>>,
    AxumPath(plugin_id): AxumPath<String>,
    body: Option<Json<DeployPluginRequest>>,
) -> Result<impl IntoResponse, ApiError> {
    let launch = body.map(|Json(req)| req.launch).unwrap_or(true);
    let message = runtime.deploy_plugin_board(&plugin_id, launch).await?;
    Ok(Json(OkMessageResponse { ok: true, message }))
}

async fn post_start_plugin(
    State(runtime): State<Arc<DaemonRuntime>>,
    AxumPath(plugin_id): AxumPath<String>,
) -> Result<impl IntoResponse, ApiError> {
    let view = runtime.plugin_host().start_plugin(&plugin_id).await?;
    Ok(Json(view))
}

async fn post_stop_plugin(
    State(runtime): State<Arc<DaemonRuntime>>,
    AxumPath(plugin_id): AxumPath<String>,
) -> Result<impl IntoResponse, ApiError> {
    let view = runtime.plugin_host().stop_plugin(&plugin_id).await?;
    Ok(Json(view))
}

async fn post_restart_plugin(
    State(runtime): State<Arc<DaemonRuntime>>,
    AxumPath(plugin_id): AxumPath<String>,
) -> Result<impl IntoResponse, ApiError> {
    let view = runtime.plugin_host().restart_plugin(&plugin_id).await?;
    Ok(Json(view))
}

async fn post_reload_plugin(
    State(runtime): State<Arc<DaemonRuntime>>,
    AxumPath(plugin_id): AxumPath<String>,
) -> Result<impl IntoResponse, ApiError> {
    let view = runtime.plugin_host().reload_plugin(&plugin_id).await?;
    Ok(Json(view))
}

async fn get_plugin_settings(
    State(runtime): State<Arc<DaemonRuntime>>,
    AxumPath(plugin_id): AxumPath<String>,
) -> Result<impl IntoResponse, ApiError> {
    let settings = runtime.plugin_host().get_settings(&plugin_id)?;
    Ok(Json(settings))
}

async fn post_save_plugin_settings(
    State(runtime): State<Arc<DaemonRuntime>>,
    AxumPath(plugin_id): AxumPath<String>,
    Json(payload): Json<Value>,
) -> Result<impl IntoResponse, ApiError> {
    // 同时兼容直接传入配置对象与旧版 `{ "settings": { ... } }` 包装格式
    let effective_patch = match payload.as_object() {
        Some(obj) if obj.len() == 1 && obj.get("settings").is_some_and(Value::is_object) => {
            obj.get("settings").cloned().unwrap_or(payload)
        }
        _ => payload,
    };
    let saved = runtime
        .plugin_host()
        .save_settings(&plugin_id, &effective_patch)
        .await?;
    Ok(Json(json!({ "ok": true, "settings": saved })))
}

async fn get_plugin_ui_asset(
    State(runtime): State<Arc<DaemonRuntime>>,
    AxumPath((plugin_id, asset_path)): AxumPath<(String, String)>,
) -> Result<Response, ApiError> {
    let resolved = runtime
        .plugin_host()
        .resolve_ui_asset(&plugin_id, &asset_path)?;
    let bytes = tokio::fs::read(&resolved.disk_path)
        .await
        .map_err(|source| DaemonError::Io {
            path: resolved.disk_path.clone(),
            source,
        })?;

    Ok((
        StatusCode::OK,
        [
            (
                header::CONTENT_TYPE,
                HeaderValue::from_static(resolved.content_type),
            ),
            (
                header::CACHE_CONTROL,
                HeaderValue::from_static("no-cache, must-revalidate"),
            ),
            (
                header::X_CONTENT_TYPE_OPTIONS,
                HeaderValue::from_static("nosniff"),
            ),
        ],
        bytes,
    )
        .into_response())
}

// ==================== 日志、诊断与实时事件 WebSocket ====================

async fn get_recent_logs(
    State(runtime): State<Arc<DaemonRuntime>>,
    Query(query): Query<LogsQuery>,
) -> impl IntoResponse {
    Json(runtime.log_hub().recent(query.limit))
}

async fn get_diagnostics(State(runtime): State<Arc<DaemonRuntime>>) -> impl IntoResponse {
    Json(runtime.diagnostics_bundle())
}

async fn ws_events_handler(
    State(runtime): State<Arc<DaemonRuntime>>,
    ws: WebSocketUpgrade,
) -> Response {
    ws.on_upgrade(move |socket| handle_events_socket(runtime, socket))
}

async fn handle_events_socket(runtime: Arc<DaemonRuntime>, socket: WebSocket) {
    let (mut ws_tx, mut ws_rx) = socket.split();
    let mut events_rx = runtime.subscribe_events();
    let cancel = runtime.cancel_token();

    // 建连后立即推送一次守护进程当前快照，确保客户端零延迟对齐状态
    let initial = pinea_protocol::DaemonEvent::DaemonStateChanged(runtime.status_snapshot());
    if let Ok(text) = serde_json::to_string(&initial) {
        if ws_tx.send(Message::Text(text.into())).await.is_err() {
            return;
        }
    }

    loop {
        tokio::select! {
            _ = cancel.cancelled() => {
                let _ = timeout(Duration::from_millis(200), ws_tx.send(Message::Close(None))).await;
                break;
            }
            ev_res = events_rx.recv() => {
                match ev_res {
                    Ok(event) => {
                        if let Ok(text) = serde_json::to_string(&event) {
                            if ws_tx.send(Message::Text(text.into())).await.is_err() {
                                break;
                            }
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
            incoming = ws_rx.next() => {
                match incoming {
                    Some(Ok(Message::Ping(payload))) => {
                        if ws_tx.send(Message::Pong(payload)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    _ => {}
                }
            }
        }
    }
}

fn default_true() -> bool {
    true
}

fn default_logs_limit() -> usize {
    200
}
