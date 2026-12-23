//! 跨平台本机网络接口探测与 USB/LAN 主/备双采集端点推算。

use std::net::{IpAddr, Ipv4Addr};

use pinea_protocol::{BoardEndpoint, BoardEndpointKind};
use serde::{Deserialize, Serialize};

use crate::error::{DeviceError, DeviceResult};

/// 松果 CAM USB RNDIS 虚拟网卡常见网段前缀。
pub const USB_BOARD_IP_PREFIXES: &[&str] = &["10.79.64.", "10.79.63."];

/// 默认忽略的虚拟/隧道网卡名称前缀（小写匹配）。
pub const DEFAULT_IGNORED_NIC_PREFIXES: &[&str] = &[
    "lo", "utun", "awdl", "llw", "bridge", "anpi", "gif", "stf", "ap", "nan", "veth", "docker",
    "br-", "vmnet", "vmware",
];

/// 默认忽略的局域网候选 IP 前缀（回环、链路本地与 USB 专用网段）。
pub const DEFAULT_IGNORED_IP_PREFIXES: &[&str] = &["127.", "169.254.", "10.79.64.", "10.79.63."];

/// 默认优先选择的物理网卡名称前缀顺序。
pub const DEFAULT_PREFERRED_NIC_PREFIXES: &[&str] = &["en", "eth", "wlan", "wl"];

/// 单条本机 IPv4 网卡地址快照（与平台解耦，便于离线单测）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NetworkInterfaceAddr {
    /// 网卡名称（如 `en0`、`eth0`、`WLAN`）。
    pub name: String,
    /// IPv4 地址。
    pub ip: Ipv4Addr,
    /// 是否为系统标记的回环接口。
    pub is_loopback: bool,
}

/// 网卡探测过滤与排序选项。
#[derive(Debug, Clone)]
pub struct EndpointDetectOptions {
    pub usb_ip_prefixes: Vec<String>,
    pub ignored_nic_prefixes: Vec<String>,
    pub ignored_ip_prefixes: Vec<String>,
    pub preferred_nic_prefixes: Vec<String>,
}

impl Default for EndpointDetectOptions {
    fn default() -> Self {
        Self {
            usb_ip_prefixes: USB_BOARD_IP_PREFIXES
                .iter()
                .map(|item| (*item).to_string())
                .collect(),
            ignored_nic_prefixes: DEFAULT_IGNORED_NIC_PREFIXES
                .iter()
                .map(|item| (*item).to_string())
                .collect(),
            ignored_ip_prefixes: DEFAULT_IGNORED_IP_PREFIXES
                .iter()
                .map(|item| (*item).to_string())
                .collect(),
            preferred_nic_prefixes: DEFAULT_PREFERRED_NIC_PREFIXES
                .iter()
                .map(|item| (*item).to_string())
                .collect(),
        }
    }
}

/// 探测到的宿主机面向板端可达 IPv4 组合。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct HostIps {
    /// 面向 USB 直连板端的本机 IP（如 `10.79.64.100`）。
    pub usb: Option<String>,
    /// 面向局域网/Wi-Fi 板端的本机主 IP（如 `192.168.1.50`）。
    pub lan: Option<String>,
}

/// 针对特定活跃链路推算出的主/备端点集合。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct EndpointPair {
    /// 首选采集/通信端点 URL。
    pub primary: Option<String>,
    /// 备用端点 URL 列表（已去重且不包含主端点）。
    pub fallbacks: Vec<String>,
    /// 本机 USB 链路完整 URL（若存在）。
    pub usb_url: Option<String>,
    /// 本机 LAN 链路完整 URL（若存在）。
    pub lan_url: Option<String>,
}

/// 判断给定板端地址是否属于 USB 直连网段。
pub fn is_usb_host(host: &str) -> bool {
    let trimmed = host.trim();
    USB_BOARD_IP_PREFIXES
        .iter()
        .any(|prefix| trimmed.starts_with(prefix))
}

/// 根据板端地址返回协议层链路类型。
pub fn endpoint_kind_for_host(host: &str) -> BoardEndpointKind {
    if is_usb_host(host) {
        BoardEndpointKind::Usb
    } else {
        BoardEndpointKind::Lan
    }
}

/// 采集当前宿主机所有 IPv4 网卡地址（跨 macOS / Windows / Linux）。
pub fn collect_system_ipv4_interfaces() -> DeviceResult<Vec<NetworkInterfaceAddr>> {
    let ifaces = if_addrs::get_if_addrs()
        .map_err(|err| DeviceError::Connection(format!("读取本机网络接口失败: {err}")))?;

    let mut result = Vec::new();
    for iface in ifaces {
        if let IpAddr::V4(ip) = iface.ip() {
            let is_loopback = iface.is_loopback();
            result.push(NetworkInterfaceAddr {
                name: iface.name,
                ip,
                is_loopback,
            });
        }
    }
    Ok(result)
}

/// 从给定网卡快照中纯函数推算宿主机 USB IP 与最优 LAN IPv4。
pub fn detect_host_ips_from(
    interfaces: &[NetworkInterfaceAddr],
    options: &EndpointDetectOptions,
) -> HostIps {
    let mut sorted_by_nic: Vec<&NetworkInterfaceAddr> = interfaces.iter().collect();
    sorted_by_nic.sort_by(|a, b| a.name.cmp(&b.name));

    let mut usb_ip: Option<String> = None;
    let mut lan_candidates: Vec<(String, String)> = Vec::new();

    for iface in sorted_by_nic {
        if iface.is_loopback {
            continue;
        }
        let ip_str = iface.ip.to_string();

        if options
            .usb_ip_prefixes
            .iter()
            .any(|prefix| !prefix.is_empty() && ip_str.starts_with(prefix))
        {
            // `.1` 为板端自身地址，宿主机侧取非 `.1` 的 USB 网卡 IP。
            if !ip_str.ends_with(".1") && usb_ip.is_none() {
                usb_ip = Some(ip_str);
            }
            continue;
        }

        let lower_nic = iface.name.to_ascii_lowercase();
        if options
            .ignored_nic_prefixes
            .iter()
            .any(|prefix| !prefix.is_empty() && lower_nic.starts_with(&prefix.to_ascii_lowercase()))
        {
            continue;
        }
        if options
            .ignored_ip_prefixes
            .iter()
            .any(|prefix| !prefix.is_empty() && ip_str.starts_with(prefix))
        {
            continue;
        }

        lan_candidates.push((iface.name.clone(), ip_str));
    }

    lan_candidates.sort_by(|(nic_a, _), (nic_b, _)| {
        nic_rank(nic_a, &options.preferred_nic_prefixes)
            .cmp(&nic_rank(nic_b, &options.preferred_nic_prefixes))
    });

    let lan_ip = lan_candidates.into_iter().next().map(|(_, ip)| ip);
    HostIps {
        usb: usb_ip,
        lan: lan_ip,
    }
}

/// 探测本机面向松果 CAM 的 USB IP 与主局域网 IPv4 地址。
pub fn detect_host_ips() -> HostIps {
    match collect_system_ipv4_interfaces() {
        Ok(ifaces) => detect_host_ips_from(&ifaces, &EndpointDetectOptions::default()),
        Err(_) => HostIps::default(),
    }
}

/// 根据本机 IP、监听端口与路径拼接 USB / LAN 两个完整 HTTP URL。
pub fn build_endpoint_urls_from_ips(
    ips: &HostIps,
    port: u16,
    path: &str,
) -> (Option<String>, Option<String>) {
    let normalized_path = normalize_http_path(path);
    let usb_url = ips
        .usb
        .as_deref()
        .filter(|ip| !ip.trim().is_empty())
        .map(|ip| format!("http://{ip}:{port}{normalized_path}"));
    let lan_url = ips
        .lan
        .as_deref()
        .filter(|ip| !ip.trim().is_empty())
        .map(|ip| format!("http://{ip}:{port}{normalized_path}"));
    (usb_url, lan_url)
}

/// 依据活跃板端地址和宿主机 IP 推算主/备采集端点对。
pub fn resolve_endpoint_pair_from_ips(
    active_host: &str,
    port: u16,
    path: &str,
    ips: &HostIps,
) -> EndpointPair {
    let (usb_url, lan_url) = build_endpoint_urls_from_ips(ips, port, path);

    let (primary, fallback_candidate) = if is_usb_host(active_host) {
        if usb_url.is_some() {
            (usb_url.clone(), lan_url.clone())
        } else {
            (lan_url.clone(), None)
        }
    } else if lan_url.is_some() {
        (lan_url.clone(), usb_url.clone())
    } else {
        (usb_url.clone(), None)
    };

    let mut fallbacks = Vec::new();
    if let Some(fb) = fallback_candidate {
        if primary.as_deref() != Some(fb.as_str()) {
            fallbacks.push(fb);
        }
    }

    EndpointPair {
        primary,
        fallbacks,
        usb_url,
        lan_url,
    }
}

/// 自动探测本机网卡并按活跃板端地址推算主/备采集端点对。
pub fn resolve_endpoint_pair(active_host: &str, port: u16, path: &str) -> EndpointPair {
    let ips = detect_host_ips();
    resolve_endpoint_pair_from_ips(active_host, port, path, &ips)
}

/// 将本机探测到的 USB / LAN 端点组装为协议层 `BoardEndpoint` 列表。
pub fn build_board_endpoints(
    active_host: Option<&str>,
    configured_hosts: &[String],
    port: u16,
    ips: &HostIps,
) -> Vec<BoardEndpoint> {
    let mut endpoints = Vec::new();

    if let Some(usb_ip) = &ips.usb {
        let board_usb = configured_hosts
            .iter()
            .find(|h| is_usb_host(h))
            .cloned()
            .unwrap_or_else(|| pinea_protocol::DEFAULT_USB_BOARD_HOST.to_string());
        let reachable = active_host.is_some_and(is_usb_host);
        endpoints.push(BoardEndpoint {
            kind: BoardEndpointKind::Usb,
            board_host: board_usb,
            host_ip: usb_ip.clone(),
            base_url: format!("http://{usb_ip}:{port}"),
            reachable,
        });
    }

    if let Some(lan_ip) = &ips.lan {
        let board_lan = configured_hosts
            .iter()
            .find(|h| !is_usb_host(h))
            .cloned()
            .unwrap_or_default();
        let reachable = active_host.is_some_and(|h| !is_usb_host(h));
        endpoints.push(BoardEndpoint {
            kind: BoardEndpointKind::Lan,
            board_host: board_lan,
            host_ip: lan_ip.clone(),
            base_url: format!("http://{lan_ip}:{port}"),
            reachable,
        });
    }

    endpoints
}

fn normalize_http_path(path: &str) -> String {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        String::new()
    } else {
        format!("/{}", trimmed.trim_start_matches('/'))
    }
}

fn nic_rank(nic: &str, preferred_prefixes: &[String]) -> (usize, String) {
    let lower = nic.to_ascii_lowercase();
    for (idx, prefix) in preferred_prefixes.iter().enumerate() {
        if !prefix.is_empty() && lower.starts_with(&prefix.to_ascii_lowercase()) {
            return (idx, lower);
        }
    }
    (preferred_prefixes.len(), lower)
}
