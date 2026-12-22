"""主机 USB / LAN 可达端点自动探测工具，供任意板端插件生成双端点与配对二维码。"""

from __future__ import annotations

import socket

import psutil

USB_BOARD_IP_PREFIXES: tuple[str, ...] = ("10.79.64.", "10.79.63.")
DEFAULT_IGNORED_NIC_PREFIXES: tuple[str, ...] = (
    "lo",
    "utun",
    "awdl",
    "llw",
    "bridge",
    "anpi",
    "gif",
    "stf",
    "ap",
    "nan",
    "veth",
    "docker",
    "br-",
    "vmnet",
    "vmware",
)
DEFAULT_IGNORED_IP_PREFIXES: tuple[str, ...] = ("127.", "169.254.", "10.79.64.", "10.79.63.")
DEFAULT_PREFERRED_NIC_PREFIXES: tuple[str, ...] = ("en", "eth", "wlan", "wl")


def is_usb_host(host: str) -> bool:
    return any(host.startswith(prefix) for prefix in USB_BOARD_IP_PREFIXES)


def _extract_ipv4_map() -> dict[str, str]:
    result: dict[str, str] = {}
    try:
        addrs = psutil.net_if_addrs()
    except OSError:
        return result
    for nic, addr_list in addrs.items():
        for addr in addr_list:
            if addr.family == socket.AF_INET and addr.address:
                result[nic] = addr.address
                break
    return result


def _nic_rank(nic: str, preferred_prefixes: tuple[str, ...]) -> tuple[int, str]:
    lower = nic.lower()
    for idx, prefix in enumerate(preferred_prefixes):
        if prefix and lower.startswith(prefix.lower()):
            return (idx, lower)
    return (len(preferred_prefixes), lower)


def detect_host_ips(
    *,
    usb_ip_prefixes: tuple[str, ...] = USB_BOARD_IP_PREFIXES,
    ignored_nic_prefixes: tuple[str, ...] = DEFAULT_IGNORED_NIC_PREFIXES,
    ignored_ip_prefixes: tuple[str, ...] = DEFAULT_IGNORED_IP_PREFIXES,
    preferred_nic_prefixes: tuple[str, ...] = DEFAULT_PREFERRED_NIC_PREFIXES,
) -> dict[str, str]:
    """探测本机面向板端的 USB IP 与主局域网 IPv4 地址。"""
    ipv4_map = _extract_ipv4_map()
    try:
        if_stats = psutil.net_if_stats()
    except OSError:
        if_stats = {}

    usb_ip = ""
    lan_candidates: list[tuple[str, str]] = []

    for nic, ip_addr in sorted(ipv4_map.items()):
        stats = if_stats.get(nic)
        if stats is not None and not stats.isup:
            continue
        if any(ip_addr.startswith(prefix) for prefix in usb_ip_prefixes):
            if not ip_addr.endswith(".1") and not usb_ip:
                usb_ip = ip_addr
            continue
        lower = nic.lower()
        if any(lower.startswith(p.lower()) for p in ignored_nic_prefixes if p):
            continue
        if any(ip_addr.startswith(p) for p in ignored_ip_prefixes if p):
            continue
        lan_candidates.append((nic, ip_addr))

    lan_candidates.sort(key=lambda item: _nic_rank(item[0], preferred_nic_prefixes))
    lan_ip = lan_candidates[0][1] if lan_candidates else ""
    return {"usb": usb_ip, "lan": lan_ip}


def build_endpoint_urls(port: int, path: str) -> dict[str, str]:
    """为指定服务路径生成 USB 与 LAN 两个完整 HTTP 端点。"""
    norm_path = "/" + path.lstrip("/") if path else ""
    ips = detect_host_ips()
    return {
        "usb": f"http://{ips['usb']}:{port}{norm_path}" if ips["usb"] else "",
        "lan": f"http://{ips['lan']}:{port}{norm_path}" if ips["lan"] else "",
    }


def resolve_endpoint_pair(active_host: str, port: int, path: str) -> tuple[str, list[str]]:
    """根据当前板端活跃链路（USB 或 Wi-Fi/LAN）返回 `(主端点, 备用端点列表)`。"""
    endpoints = build_endpoint_urls(port, path)
    usb_url = endpoints["usb"]
    lan_url = endpoints["lan"]
    if is_usb_host(active_host):
        primary = usb_url or lan_url
        fallbacks = [u for u in (lan_url,) if u and u != primary]
    else:
        primary = lan_url or usb_url
        fallbacks = [u for u in (usb_url,) if u and u != primary]
    return primary, fallbacks
