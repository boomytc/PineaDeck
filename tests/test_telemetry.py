"""遥测采集、APFS 磁盘算法、网卡过滤与配置加载单元测试。"""

from __future__ import annotations

import socket
import subprocess
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

from pinea_deck.config import TelemetryConfig, load_config
from pinea_deck.telemetry import (
    TelemetryCollector,
    _probe_nvidia_gpu,
    compute_disk_metrics,
    compute_memory_metrics,
    detect_server_endpoints,
    is_ignored_interface,
    select_primary_nic,
)


def test_compute_disk_metrics_macos_apfs_uses_total_minus_free() -> None:
    total = 500_000_000_000
    free = 85_000_000_000
    # 模拟 macOS APFS psutil.disk_usage().used 仅返回系统快照体积
    sealed_snapshot_used = 11_000_000_000

    result = compute_disk_metrics(
        total=total,
        free=free,
        used=sealed_snapshot_used,
        platform_name="darwin",
        mount="/",
    )
    assert result["mount"] == "/"
    assert result["total"] == total
    assert result["free"] == free
    assert result["used"] == total - free
    assert result["percent"] == 83.0


def test_compute_disk_metrics_linux_and_zero_total_guard() -> None:
    linux_res = compute_disk_metrics(
        total=1000,
        free=300,
        used=650,
        platform_name="linux",
        mount="/",
    )
    assert linux_res["used"] == 650
    assert linux_res["percent"] == 65.0

    zero_res = compute_disk_metrics(total=0, free=0, used=0, platform_name="darwin", mount="/")
    assert zero_res["used"] == 0
    assert zero_res["percent"] == 0.0


def test_compute_memory_metrics_swap_zero_division_guard() -> None:
    no_swap = compute_memory_metrics(
        mem_total=16_000,
        mem_available=6_000,
        mem_used=10_000,
        mem_percent=62.5,
        swap_used=0,
        swap_total=0,
    )
    assert no_swap["used"] == 10_000
    assert no_swap["swap_total"] == 0
    assert no_swap["swap_percent"] == 0.0

    with_swap = compute_memory_metrics(
        mem_total=16_000,
        mem_available=4_000,
        mem_used=12_000,
        mem_percent=75.0,
        swap_used=512,
        swap_total=2048,
    )
    assert with_swap["swap_used"] == 512
    assert with_swap["swap_total"] == 2048
    assert with_swap["swap_percent"] == 25.0


def test_nic_filtering_and_primary_selection() -> None:
    cfg = TelemetryConfig()
    # 虚拟网卡与板端 USB 虚拟段全部应被过滤
    ignored_cases = [
        ("lo0", "127.0.0.1"),
        ("utun4", "10.0.0.5"),
        ("awdl0", "192.168.1.20"),
        ("llw0", "192.168.1.21"),
        ("bridge0", "192.168.2.1"),
        ("anpi1", "192.168.2.2"),
        ("docker0", "172.17.0.1"),
        ("vethabc123", "172.18.0.2"),
        ("br-99a8b", "172.19.0.1"),
        ("vmnet8", "192.168.56.1"),
        ("en11", "10.79.64.2"),
        ("en12", "10.79.63.2"),
        ("en5", "169.254.10.2"),
        ("en6", ""),
    ]
    for nic, ip in ignored_cases:
        assert is_ignored_interface(nic, ip, cfg.ignored_nic_prefixes, cfg.ignored_ip_prefixes), f"应过滤 {nic}/{ip}"

    assert not is_ignored_interface("en0", "192.168.1.18", cfg.ignored_nic_prefixes, cfg.ignored_ip_prefixes)
    assert not is_ignored_interface("en8", "192.168.1.19", cfg.ignored_nic_prefixes, cfg.ignored_ip_prefixes)

    # 有流量时优先流量最高的物理网卡
    interfaces_busy = {
        "en0": {"speed_rx": 100, "speed_tx": 50, "ip": "192.168.1.18"},
        "en8": {"speed_rx": 50_000, "speed_tx": 12_000, "ip": "192.168.1.19"},
    }
    assert select_primary_nic(interfaces_busy, cfg.preferred_nic_prefixes) == "en8"

    # 零流量时优先 en* 前缀并按字典序稳定选出
    interfaces_idle = {
        "eth0": {"speed_rx": 0, "speed_tx": 0, "ip": "192.168.1.25"},
        "en0": {"speed_rx": 0, "speed_tx": 0, "ip": "192.168.1.18"},
    }
    assert select_primary_nic(interfaces_idle, cfg.preferred_nic_prefixes) == "en0"


def test_collector_snapshot_contract_and_speed_delta(monkeypatch: pytest.MonkeyPatch) -> None:
    times = iter([100.0, 102.0])
    io_samples = iter(
        [
            {
                "en0": SimpleNamespace(bytes_recv=1000, bytes_sent=2000),
                "en9": SimpleNamespace(bytes_recv=500, bytes_sent=500),
            },
            {
                "en0": SimpleNamespace(bytes_recv=5000, bytes_sent=4000),
                "en9": SimpleNamespace(bytes_recv=999999, bytes_sent=999999),
            },
        ]
    )

    monkeypatch.setattr("pinea_deck.telemetry.time.monotonic", lambda: next(times))
    monkeypatch.setattr("pinea_deck.telemetry.psutil.cpu_percent", lambda interval=None, percpu=False: [20.0, 40.0] if percpu else 30.0)
    monkeypatch.setattr("pinea_deck.telemetry.psutil.getloadavg", lambda: (1.25, 0.95, 0.7))
    monkeypatch.setattr(
        "pinea_deck.telemetry.psutil.virtual_memory",
        lambda: SimpleNamespace(total=24 * 1024**3, available=12 * 1024**3, used=12 * 1024**3, percent=50.0),
    )
    monkeypatch.setattr(
        "pinea_deck.telemetry.psutil.swap_memory",
        lambda: SimpleNamespace(used=0, total=0),
    )
    monkeypatch.setattr(
        "pinea_deck.telemetry.psutil.disk_usage",
        lambda _mount: SimpleNamespace(total=500_000, free=100_000, used=10_000),
    )
    monkeypatch.setattr("pinea_deck.telemetry.sys.platform", "darwin")
    monkeypatch.setattr(
        "pinea_deck.telemetry.psutil.net_if_addrs",
        lambda: {
            "en0": [SimpleNamespace(family=socket.AF_INET, address="192.168.1.88")],
            "en9": [SimpleNamespace(family=socket.AF_INET, address="10.79.64.2")],
            "utun2": [SimpleNamespace(family=socket.AF_INET, address="10.8.0.1")],
        },
    )
    monkeypatch.setattr(
        "pinea_deck.telemetry.psutil.net_if_stats",
        lambda: {
            "en0": SimpleNamespace(isup=True),
            "en9": SimpleNamespace(isup=True),
            "utun2": SimpleNamespace(isup=True),
        },
    )
    monkeypatch.setattr("pinea_deck.telemetry.psutil.net_io_counters", lambda pernic=True: next(io_samples))
    monkeypatch.setattr(
        "pinea_deck.telemetry.psutil.sensors_battery",
        lambda: SimpleNamespace(percent=78.4, power_plugged=True),
    )
    monkeypatch.setattr("pinea_deck.telemetry.shutil.which", lambda _name: None)

    collector = TelemetryCollector(TelemetryConfig(host_label="Dev-Host"))
    first = collector.collect_once()
    assert first["host"] == "Dev-Host"
    assert first["cpu"] == {"percent": 30.0, "cores": [20.0, 40.0], "core_count": 2, "load": [1.25, 0.95, 0.7]}
    assert first["disk"]["used"] == 400_000
    assert first["disk"]["percent"] == 80.0
    assert first["net"]["primary"] == "en0"
    assert set(first["net"]["interfaces"].keys()) == {"en0"}
    assert first["net"]["interfaces"]["en0"]["speed_rx"] == 0
    assert first["battery"] == {"present": True, "percent": 78, "plugged": True}

    second = collector.collect_once()
    assert second["net"]["interfaces"]["en0"]["speed_rx"] == 2000
    assert second["net"]["interfaces"]["en0"]["speed_tx"] == 1000
    assert second["gpu"] == []


def test_detect_server_endpoints(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        "pinea_deck.telemetry.psutil.net_if_addrs",
        lambda: {
            "en0": [SimpleNamespace(family=socket.AF_INET, address="192.168.31.10")],
            "en10": [SimpleNamespace(family=socket.AF_INET, address="10.79.64.2")],
            "lo0": [SimpleNamespace(family=socket.AF_INET, address="127.0.0.1")],
        },
    )
    monkeypatch.setattr(
        "pinea_deck.telemetry.psutil.net_if_stats",
        lambda: {
            "en0": SimpleNamespace(isup=True),
            "en10": SimpleNamespace(isup=True),
            "lo0": SimpleNamespace(isup=True),
        },
    )
    endpoints = detect_server_endpoints(8895, TelemetryConfig())
    assert endpoints == {
        "usb": "http://10.79.64.2:8895/api/telemetry",
        "lan": "http://192.168.31.10:8895/api/telemetry",
    }


def test_load_config_merge_and_env_override(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    (tmp_path / "config.yaml").write_text(
        "server:\n  host: '0.0.0.0'\n  port: 8895\n"
        "board:\n  hosts:\n    - '10.79.64.1'\n  user: 'root'\n  connect_timeout_s: 4\n",
        encoding="utf-8",
    )
    (tmp_path / "config.local.yaml").write_text(
        "board:\n  hosts:\n    - '10.79.64.1'\n    - '192.168.1.99'\n  ssh_key_path: '~/.ssh/id_test'\n",
        encoding="utf-8",
    )
    monkeypatch.setenv("PINEA_DECK_PORT", "9010")
    monkeypatch.setenv("PINEA_DECK_BOARD_USER", "admin")

    cfg = load_config(product_root=tmp_path)
    assert cfg.server.port == 9010
    assert cfg.board.user == "admin"
    assert cfg.board.hosts == ["10.79.64.1", "192.168.1.99"]
    assert cfg.board.ssh_key_path == "~/.ssh/id_test"
    assert cfg.board.connect_timeout_s == 4


def test_probe_nvidia_gpu_parses_fields_individually_with_na(monkeypatch: pytest.MonkeyPatch) -> None:
    csv_stdout = (
        "NVIDIA GeForce RTX 4090, 42, 8192, 24576, 61\n"
        "NVIDIA L4, [N/A], 4096, 24576, [N/A]\n"
        "Tesla V100, PCIe, 55, 2048, 16384, 58\n"
        ", 10, 100, 1000, 50\n"
    )
    monkeypatch.setattr(
        "pinea_deck.telemetry.subprocess.run",
        lambda *_a, **_kw: subprocess.CompletedProcess([], 0, csv_stdout, ""),
    )

    gpus = _probe_nvidia_gpu("/usr/bin/nvidia-smi")
    assert gpus == [
        {
            "name": "NVIDIA GeForce RTX 4090",
            "util_percent": 42.0,
            "mem_used_mb": 8192,
            "mem_total_mb": 24576,
            "temp_c": 61.0,
        },
        {
            "name": "NVIDIA L4",
            "util_percent": None,
            "mem_used_mb": 4096,
            "mem_total_mb": 24576,
            "temp_c": None,
        },
        {
            "name": "Tesla V100, PCIe",
            "util_percent": 55.0,
            "mem_used_mb": 2048,
            "mem_total_mb": 16384,
            "temp_c": 58.0,
        },
    ]


def test_collect_once_serialized_under_concurrency(monkeypatch: pytest.MonkeyPatch) -> None:
    active = 0
    max_active = 0
    call_count = 0
    guard = threading.Lock()
    entered_first = threading.Event()
    release_first = threading.Event()

    def slow_cpu_percent(interval: float | None = None, percpu: bool = False) -> list[float] | float:
        nonlocal active, max_active, call_count
        with guard:
            active += 1
            call_count += 1
            max_active = max(max_active, active)
            first = not entered_first.is_set()
            entered_first.set()
        try:
            if first:
                release_first.wait(timeout=1.0)
            else:
                time.sleep(0.01)
            return [25.0, 35.0] if percpu else 30.0
        finally:
            with guard:
                active -= 1

    monkeypatch.setattr("pinea_deck.telemetry.psutil.cpu_percent", slow_cpu_percent)
    monkeypatch.setattr("pinea_deck.telemetry.psutil.getloadavg", lambda: (0.5, 0.4, 0.3))
    monkeypatch.setattr(
        "pinea_deck.telemetry.psutil.virtual_memory",
        lambda: SimpleNamespace(total=16_000, available=8_000, used=8_000, percent=50.0),
    )
    monkeypatch.setattr("pinea_deck.telemetry.psutil.swap_memory", lambda: SimpleNamespace(used=0, total=0))
    monkeypatch.setattr(
        "pinea_deck.telemetry.psutil.disk_usage",
        lambda _m: SimpleNamespace(total=1000, free=500, used=500),
    )
    monkeypatch.setattr("pinea_deck.telemetry.psutil.net_if_addrs", lambda: {})
    monkeypatch.setattr("pinea_deck.telemetry.psutil.net_if_stats", lambda: {})
    monkeypatch.setattr("pinea_deck.telemetry.psutil.net_io_counters", lambda pernic=True: {})
    monkeypatch.setattr("pinea_deck.telemetry.psutil.sensors_battery", lambda: None)
    monkeypatch.setattr("pinea_deck.telemetry.shutil.which", lambda _n: None)

    # 1. 首次冷启动 collect_once() 与并发 snapshot()：snapshot() 应复用首次结果而非重复采样
    collector = TelemetryCollector(TelemetryConfig())
    results: list[dict[str, object]] = []
    t1 = threading.Thread(target=lambda: results.append(collector.collect_once()))
    t2 = threading.Thread(target=lambda: results.append(collector.snapshot()))
    t1.start()
    assert entered_first.wait(timeout=1.0)
    t2.start()
    time.sleep(0.05)
    release_first.set()
    t1.join(timeout=2.0)
    t2.join(timeout=2.0)

    assert len(results) == 2
    assert max_active == 1
    assert call_count == 1

    # 2. 两个直接并发 collect_once() 必须严格串行执行（均采样且互不重叠）
    entered_first.clear()
    release_first.clear()
    results2: list[dict[str, object]] = []
    t3 = threading.Thread(target=lambda: results2.append(collector.collect_once()))
    t4 = threading.Thread(target=lambda: results2.append(collector.collect_once()))
    t3.start()
    assert entered_first.wait(timeout=1.0)
    t4.start()
    time.sleep(0.05)
    release_first.set()
    t3.join(timeout=2.0)
    t4.join(timeout=2.0)

    assert len(results2) == 2
    assert max_active == 1
    assert call_count == 3
