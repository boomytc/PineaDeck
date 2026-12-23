//! 严格本机回环安全校验中间件（抵御局域网越权、跨源 CSRF 与 DNS 重绑定攻击）。
//!
//! 原生兼容本机回环与 Tauri v2 生产 WebView：
//! 1. 客户端 TCP 连接 IP 必须为回环地址（`127.0.0.1`、`::1` 或 `::ffff:127.x.x.x`），绝不信任 `X-Forwarded-For`；
//! 2. `Host` 请求头必须为合法回环主机（`localhost` / `127.0.0.1` / `[::1]`）；
//! 3. `Origin` 请求头若存在，必须为同端口回环 `http(s)` 源或 Tauri v2 专属可信源
//!    （`tauri://localhost`、`http://tauri.localhost`、`https://tauri.localhost`）；
//!    WebSocket 握手强制要求携带上述合法 `Origin`；
//! 4. `Sec-Fetch-Site` 严禁为 `cross-site` 或 `same-site`（仅当已校验来源为 Tauri 专属可信源时，
//!    允许其跨协议访问本机回环 API/ESM/投屏资源）；
//! 5. 对已通过校验的回环/Tauri `Origin` 精确回显 `Access-Control-Allow-Origin` 与 `Vary: Origin`，
//!    并处理 `OPTIONS` 预检请求（严禁使用 `*` 通配符）。

use std::net::{IpAddr, SocketAddr};

use axum::body::Body;
use axum::extract::{ConnectInfo, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, Request, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};

/// Tauri v2 生产 WebView 跨平台专属可信页面源白名单（严禁扩展为通配符）。
const TRUSTED_TAURI_ORIGINS: [&str; 3] = [
    "tauri://localhost",
    "http://tauri.localhost",
    "https://tauri.localhost",
];

/// 回环安全中间件配置状态。
#[derive(Debug, Clone, Copy)]
pub struct LoopbackGuardConfig {
    /// 服务端默认监听端口（当 `Host` 头未显式携带端口时作为预期端口兜底）。
    pub server_port: u16,
}

/// 判断给定 IP 是否为本机回环地址（包含 IPv4 映射的 IPv6 回环地址）。
pub fn is_loopback_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_loopback(),
        IpAddr::V6(v6) => {
            if v6.is_loopback() {
                return true;
            }
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return mapped.is_loopback();
            }
            false
        }
    }
}

/// 解析 `Host` 请求头中的主机名与可选端口。
pub fn parse_host_header(raw: &str) -> Option<(String, Option<u16>)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_whitespace) {
        return None;
    }

    if let Some(rest) = trimmed.strip_prefix('[') {
        let end = rest.find(']')?;
        let host = rest[..end].to_ascii_lowercase();
        let after = &rest[end + 1..];
        let port = if after.is_empty() {
            None
        } else {
            let port_str = after.strip_prefix(':')?;
            let p: u16 = port_str.parse().ok()?;
            if p == 0 {
                return None;
            }
            Some(p)
        };
        return Some((host, port));
    }

    if let Some((host_part, port_part)) = trimmed.rsplit_once(':') {
        if host_part.contains(':') {
            // 未加方括号的 IPv6 字面量仅允许无端口形式
            return Some((trimmed.to_ascii_lowercase(), None));
        }
        let p: u16 = port_part.parse().ok()?;
        if p == 0 || host_part.is_empty() {
            return None;
        }
        return Some((host_part.to_ascii_lowercase(), Some(p)));
    }

    Some((trimmed.to_ascii_lowercase(), None))
}

/// 判断主机名字符串是否为本机回环主机。
pub fn is_loopback_hostname(hostname: &str) -> bool {
    let lower = hostname.trim().to_ascii_lowercase();
    if lower == "localhost" {
        return true;
    }
    match lower.parse::<IpAddr>() {
        Ok(ip) => is_loopback_ip(ip),
        Err(_) => false,
    }
}

/// 校验 `Host` 请求头是否合法且指向本机回环地址。
pub fn is_loopback_host_header(host_header: Option<&str>) -> bool {
    let Some(raw) = host_header else {
        return false;
    };
    let Some((hostname, _)) = parse_host_header(raw) else {
        return false;
    };
    is_loopback_hostname(&hostname)
}

/// 提取 `Host` 请求头中的显式端口号。
pub fn extract_host_header_port(host_header: Option<&str>) -> Option<u16> {
    parse_host_header(host_header?).and_then(|(_, port)| port)
}

/// 判断 `Origin` 是否严格匹配 Tauri v2 生产 WebView 专属可信源。
pub fn is_trusted_tauri_origin(origin: &str) -> bool {
    let trimmed = origin.trim();
    TRUSTED_TAURI_ORIGINS
        .iter()
        .any(|allowed| trimmed.eq_ignore_ascii_case(allowed))
}

/// 判断 `Referer` 是否来自 Tauri v2 生产 WebView 专属可信源（用于 GET 媒体/图标无 Origin 子资源）。
fn is_trusted_tauri_referer(referer: Option<&str>) -> bool {
    let Some(raw) = referer.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    let lower = raw.to_ascii_lowercase();
    TRUSTED_TAURI_ORIGINS.iter().any(|allowed| {
        lower == *allowed
            || lower
                .strip_prefix(allowed)
                .is_some_and(|rest| rest.starts_with('/'))
    })
}

/// 校验 `Origin` 请求头是否为合法的同端口本机回环 `http(s)` 源或 Tauri v2 可信源。
pub fn is_loopback_origin(origin: Option<&str>, expected_port: Option<u16>) -> bool {
    let Some(raw) = origin.map(str::trim).filter(|s| !s.is_empty()) else {
        return true;
    };

    if is_trusted_tauri_origin(raw) {
        return true;
    }

    let (scheme, rest) = if let Some(after) = raw.strip_prefix("http://") {
        ("http", after)
    } else if let Some(after) = raw.strip_prefix("https://") {
        ("https", after)
    } else {
        return false;
    };

    // 严禁携带 userinfo、路径、查询串或片段
    if rest.is_empty()
        || rest.contains('@')
        || rest.contains('/')
        || rest.contains('?')
        || rest.contains('#')
        || rest.chars().any(char::is_whitespace)
    {
        return false;
    }

    let Some((hostname, explicit_port)) = parse_host_header(rest) else {
        return false;
    };

    if !is_loopback_hostname(&hostname) {
        return false;
    }

    if let Some(exp) = expected_port {
        let effective_port = explicit_port.unwrap_or(if scheme == "https" { 443 } else { 80 });
        if effective_port != exp {
            return false;
        }
    }

    true
}

/// 判断请求路径是否为只读媒体/图像 GET 子资源（应用图标、投屏 MJPEG 流与单帧快照）。
fn is_loopback_media_get_path(path: &str) -> bool {
    if path == "/api/board/mirror/stream" || path == "/api/board/mirror/snapshot" {
        return true;
    }
    if let Some(rest) = path.strip_prefix("/api/board/apps/") {
        if let Some(app_id) = rest.strip_suffix("/icon") {
            return !app_id.is_empty() && !app_id.contains('/');
        }
    }
    false
}

/// 判断 `Referer` 是否来自可信源（Tauri 专属源或同端口本机回环源）。
fn is_trusted_referer(referer: Option<&str>, expected_port: u16) -> bool {
    let Some(raw) = referer.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    if is_trusted_tauri_referer(Some(raw)) {
        return true;
    }
    let Some(scheme_end) = raw.find("://") else {
        return false;
    };
    let after_scheme = &raw[scheme_end + 3..];
    let authority_end = after_scheme
        .find(['/', '?', '#'])
        .unwrap_or(after_scheme.len());
    let origin_part = &raw[..scheme_end + 3 + authority_end];
    is_loopback_origin(Some(origin_part), Some(expected_port))
}

/// 校验完整回环管控请求安全条件（客户端 IP + Host + Sec-Fetch-Site + 同端口/Tauri Origin）。
pub fn validate_loopback_request(
    peer_ip: Option<IpAddr>,
    headers: &HeaderMap,
    is_websocket_upgrade: bool,
    fallback_port: u16,
) -> Result<(), String> {
    validate_loopback_request_with_method(
        peer_ip,
        &Method::GET,
        "/",
        headers,
        is_websocket_upgrade,
        fallback_port,
    )
    .map(|_| ())
}

fn validate_loopback_request_with_method(
    peer_ip: Option<IpAddr>,
    method: &Method,
    path: &str,
    headers: &HeaderMap,
    is_websocket_upgrade: bool,
    fallback_port: u16,
) -> Result<Option<String>, String> {
    let Some(ip) = peer_ip else {
        return Err("无法验证客户端来源 IP，拒绝访问管控接口".to_string());
    };
    if !is_loopback_ip(ip) {
        return Err(format!("禁止非本机地址调用管控接口: {ip}"));
    }

    let host_header = headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok());
    if !is_loopback_host_header(host_header) {
        return Err("非法 Host 请求头，仅允许本机回环域名或 IP".to_string());
    }

    let expected_port = extract_host_header_port(host_header).unwrap_or(fallback_port);
    let origin = headers
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let referer = headers
        .get(header::REFERER)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let from_tauri_origin = origin.is_some_and(is_trusted_tauri_origin);
    let from_tauri_get_referer =
        origin.is_none() && *method == Method::GET && is_trusted_tauri_referer(referer);
    let has_untrusted_referer = referer.is_some() && !is_trusted_referer(referer, expected_port);
    let sec_fetch_dest = headers
        .get("sec-fetch-dest")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_ascii_lowercase());
    // Windows Tauri v2 (`https://tauri.localhost`) 加载本机 `http://127.0.0.1` 的 `<img>`
    // 图标与 MJPEG 流时，HTTPS -> HTTP 降级会剥离 Referer，但仍携带 `Sec-Fetch-Dest: image`；
    // 仅对只读媒体 GET 路径且无非可信 Origin/Referer 的图像请求放行，其余管控/写操作维持严拦。
    let allowed_loopback_media_img = !is_websocket_upgrade
        && *method == Method::GET
        && is_loopback_media_get_path(path)
        && origin.is_none()
        && !has_untrusted_referer
        && sec_fetch_dest.as_deref() == Some("image");

    if let Some(sfs) = headers
        .get("sec-fetch-site")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_ascii_lowercase())
    {
        if (sfs == "cross-site" || sfs == "same-site")
            && !from_tauri_origin
            && !from_tauri_get_referer
            && !allowed_loopback_media_img
        {
            return Err(format!("拒绝跨源请求（Sec-Fetch-Site: {sfs}）"));
        }
    }

    if is_websocket_upgrade && origin.is_none() {
        return Err("WebSocket 握手必须携带合法的本机回环或 Tauri Origin 头".to_string());
    }

    if !is_loopback_origin(origin, Some(expected_port)) {
        return Err("非法 Origin 请求头，禁止跨源或跨端口调用管控接口".to_string());
    }

    Ok(origin.map(ToOwned::to_owned))
}

fn apply_cors_headers(headers: &mut HeaderMap, allowed_origin: &str) {
    if let Ok(origin_val) = HeaderValue::from_str(allowed_origin) {
        headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin_val);
        headers.insert(header::VARY, HeaderValue::from_static("Origin"));
    }
}

fn build_cors_preflight_response(allowed_origin: &str) -> Response {
    let mut response = StatusCode::NO_CONTENT.into_response();
    let headers = response.headers_mut();
    apply_cors_headers(headers, allowed_origin);
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, POST, PUT, DELETE, OPTIONS"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static("Content-Type, Accept, Authorization, If-None-Match"),
    );
    headers.insert(
        header::ACCESS_CONTROL_MAX_AGE,
        HeaderValue::from_static("600"),
    );
    response
}

/// Axum 回环管控安全中间件（含受控同端口回环与 Tauri 可信源 CORS / OPTIONS 预检支持）。
pub async fn require_loopback_middleware(
    State(guard_cfg): State<LoopbackGuardConfig>,
    req: Request<Body>,
    next: Next,
) -> Response {
    let peer_ip = req
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|info| info.0.ip());

    let is_ws = req
        .headers()
        .get(header::UPGRADE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.eq_ignore_ascii_case("websocket"));

    let allowed_origin = match validate_loopback_request_with_method(
        peer_ip,
        req.method(),
        req.uri().path(),
        req.headers(),
        is_ws,
        guard_cfg.server_port,
    ) {
        Ok(origin) => origin,
        Err(detail) => return (StatusCode::FORBIDDEN, detail).into_response(),
    };

    if *req.method() == Method::OPTIONS {
        return match allowed_origin.as_deref() {
            Some(origin) => build_cors_preflight_response(origin),
            None => StatusCode::NO_CONTENT.into_response(),
        };
    }

    let mut response = next.run(req).await;
    if let Some(origin) = allowed_origin.as_deref() {
        apply_cors_headers(response.headers_mut(), origin);
    }
    response
}

/// 公开只读遥测端点的受控 CORS 中间件：
/// - 放行板端通过 USB/LAN 访问（无 Origin 头）；
/// - 仅当客户端为本机回环且 `Host` + `Origin` 为合法同端口回环源或 Tauri 可信源时回显 `Access-Control-Allow-Origin`；
/// - 绝不对任意第三方外域返回 CORS 授权头，绝不使用 `*` 通配符。
pub async fn public_loopback_cors_middleware(
    State(guard_cfg): State<LoopbackGuardConfig>,
    req: Request<Body>,
    next: Next,
) -> Response {
    let peer_ip = req
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|info| info.0.ip());

    let host_header = req.headers().get(header::HOST).and_then(|v| v.to_str().ok());
    let origin = req
        .headers()
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let allowed_origin = if let Some(origin_str) = origin {
        let expected_port = extract_host_header_port(host_header).unwrap_or(guard_cfg.server_port);
        if peer_ip.is_some_and(is_loopback_ip)
            && is_loopback_host_header(host_header)
            && is_loopback_origin(Some(origin_str), Some(expected_port))
        {
            Some(origin_str.to_string())
        } else {
            None
        }
    } else {
        None
    };

    if *req.method() == Method::OPTIONS {
        return match allowed_origin.as_deref() {
            Some(valid_origin) => build_cors_preflight_response(valid_origin),
            None => (
                StatusCode::FORBIDDEN,
                "非法 Origin 预检请求，已拒绝访问公开只读接口",
            )
                .into_response(),
        };
    }

    let mut response = next.run(req).await;
    if let Some(valid_origin) = allowed_origin.as_deref() {
        apply_cors_headers(response.headers_mut(), valid_origin);
    }
    response
}
