//! 严格本机回环安全校验中间件（抵御局域网越权、跨源 CSRF 与 DNS 重绑定攻击）。
//!
use std::net::{IpAddr, SocketAddr};

use axum::body::Body;
use axum::extract::{ConnectInfo, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, Request, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};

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

/// 仅接受同端口 HTTP(S) 回环源。
pub fn is_loopback_origin(origin: Option<&str>, expected_port: Option<u16>) -> bool {
    let Some(raw) = origin.map(str::trim).filter(|s| !s.is_empty()) else {
        return true;
    };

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

/// 校验完整回环管控请求安全条件（客户端 IP + Host + Sec-Fetch-Site + 同端口 Origin）。
pub fn validate_loopback_request(
    peer_ip: Option<IpAddr>,
    headers: &HeaderMap,
    is_websocket_upgrade: bool,
    fallback_port: u16,
) -> Result<(), String> {
    checked_origin(peer_ip, headers, is_websocket_upgrade, fallback_port).map(|_| ())
}

fn checked_origin(
    peer_ip: Option<IpAddr>,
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

    let host_header = headers.get(header::HOST).and_then(|v| v.to_str().ok());
    if !is_loopback_host_header(host_header) {
        return Err("非法 Host 请求头，仅允许本机回环域名或 IP".to_string());
    }

    let expected_port = extract_host_header_port(host_header).unwrap_or(fallback_port);
    let origin = headers
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(site) = headers.get("sec-fetch-site") {
        match site
            .to_str()
            .unwrap_or_default()
            .to_ascii_lowercase()
            .as_str()
        {
            "same-origin" | "none" => {}
            _ => return Err("拒绝跨源请求（Sec-Fetch-Site）".into()),
        }
    }
    if headers.contains_key(header::ORIGIN) && origin.is_none() {
        return Err("无效的 Origin 请求头".into());
    }

    if is_websocket_upgrade && origin.is_none() {
        return Err("WebSocket 握手必须携带合法的本机回环 Origin 头".to_string());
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

/// Axum 回环管控安全中间件（含受控同端口回环 CORS / OPTIONS 预检支持）。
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

    let allowed_origin = match checked_origin(peer_ip, req.headers(), is_ws, guard_cfg.server_port)
    {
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
/// - 仅当客户端为本机回环且 `Host` + `Origin` 为合法同端口回环源时回显 `Access-Control-Allow-Origin`；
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

    let allowed_origin = checked_origin(peer_ip, req.headers(), false, guard_cfg.server_port)
        .ok()
        .flatten();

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
