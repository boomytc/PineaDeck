"""PluginHost 插件发现、SDK 自动内联打包、参数持久化与 sys_monitor Host 端采集测试。"""

from __future__ import annotations

import io
import json
from pathlib import Path
import socket
import subprocess
import tarfile
from types import SimpleNamespace
from typing import Any

from fastapi import APIRouter, FastAPI
from fastapi.testclient import TestClient
import pytest
import yaml

from pinea_deck.config import AppConfig, BoardConfig, ExternalPluginConfig
from pinea_deck.core.board_ssh import BoardCommandError, BoardSSHManager
from pinea_deck.core.net_endpoints import build_endpoint_urls, resolve_endpoint_pair
from pinea_deck.core.plugin_host import (
    PluginHost,
    create_plugin_board_archive,
    load_plugin_manifest,
    validate_plugin_settings,
)

PRODUCT_ROOT = Path(__file__).resolve().parents[1]


def test_builtin_sys_monitor_manifest_and_sdk_bundled_archive() -> None:
    plugin_dir = PRODUCT_ROOT / "plugins" / "sys_monitor"
    manifest = load_plugin_manifest(plugin_dir, source="builtin")
    assert manifest.id == "sys_monitor"
    assert manifest.board_app_id == "sys_monitor"
    assert manifest.bundle_sdk is True
    assert manifest.endpoint_path == "/api/plugins/sys_monitor/telemetry"
    assert manifest.board_dir == (plugin_dir / "board").resolve()
    assert len(manifest.settings_schema) >= 3

    archive = create_plugin_board_archive(
        manifest.board_dir,  # type: ignore[arg-type]
        sdk_package_dir=PRODUCT_ROOT / "board_sdk" / "pinea_board",
    )
    with tarfile.open(fileobj=io.BytesIO(archive), mode="r:gz") as tar:
        names = set(tar.getnames())
    assert {"main.py", "app.yaml", "ui.py", "client.py", "icon.png", "icon.svg"}.issubset(names)
    assert "pinea_board/__init__.py" in names
    assert "pinea_board/canvas.py" in names
    assert "pinea_board/config_store.py" in names
    assert "pinea_board/http_client.py" in names
    assert all("__pycache__" not in n and not n.endswith(".pyc") for n in names)


def test_plugin_host_discovery_settings_and_router_mount(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    cfg = AppConfig(board=BoardConfig(hosts=["10.79.64.1"]), product_root=tmp_path)
    manager = BoardSSHManager(cfg, product_root=tmp_path)
    host = PluginHost(
        cfg,
        manager,
        plugins_dir=PRODUCT_ROOT / "plugins",
        sdk_package_dir=PRODUCT_ROOT / "board_sdk" / "pinea_board",
    )

    items = host.list_plugins()
    assert any(p["id"] == "sys_monitor" for p in items)
    mon = next(p for p in items if p["id"] == "sys_monitor")
    assert mon["has_board"] is True
    assert mon["has_host"] is True
    assert mon["summary"] is not None
    assert len(mon["summary"]["chips"]) == 4

    # 路由挂载与真实 HTTP 分发验证
    app = FastAPI()
    router = APIRouter()
    host.mount_routers(router)
    app.include_router(router)
    http_res = TestClient(app).get("/api/plugins/sys_monitor/telemetry")
    assert http_res.status_code == 200
    assert "cpu" in http_res.json() and "mem" in http_res.json()

    # 设置校验与持久化 + 热更新回调
    res = host.update_settings("sys_monitor", {"interval_s": 2.5, "host_label": "Studio-Mac"})
    assert res["ok"] is True
    assert res["settings"]["interval_s"] == 2.5
    assert res["settings"]["host_label"] == "Studio-Mac"
    saved = json.loads((tmp_path / "storage" / "plugins" / "sys_monitor.json").read_text(encoding="utf-8"))
    assert saved["host_label"] == "Studio-Mac"

    inst = host.get_instance("sys_monitor")
    assert inst is not None
    assert inst.get_summary()["title"] == "Studio-Mac"  # type: ignore[index]

    # 越界参数被拒绝
    with pytest.raises(ValueError):
        host.update_settings("sys_monitor", {"interval_s": 99.0})
    with pytest.raises(ValueError):
        host.update_settings("sys_monitor", {"nonexistent": "x"})

    # 验证 native deploy 与双端点同步
    monkeypatch.setattr(
        "pinea_deck.core.net_endpoints.detect_host_ips",
        lambda: {"usb": "10.79.64.100", "lan": "192.168.1.14"},
    )
    deployed: dict[str, Any] = {}

    def fake_run_ssh(cmd: str, **kwargs: Any) -> tuple[str, subprocess.CompletedProcess[bytes]]:
        if cmd == "true":
            return "192.168.1.11", subprocess.CompletedProcess([], 0, b"", b"")
        return "192.168.1.11", subprocess.CompletedProcess([], 0, b"SYNCED\n", b"")

    def fake_deploy_archive(app_id: str, archive_bytes: bytes, **kwargs: Any) -> dict[str, Any]:
        deployed["app_id"] = app_id
        deployed["size"] = len(archive_bytes)
        deployed.update(kwargs)
        return {"ok": True, "app_id": app_id, "endpoint_url": kwargs.get("endpoint_url", ""), "launched": True, "message": "ok"}

    monkeypatch.setattr(manager, "run_ssh", fake_run_ssh)
    monkeypatch.setattr(manager, "deploy_board_archive", fake_deploy_archive)

    dep_res = host.deploy_plugin("sys_monitor", launch=True)
    assert dep_res["ok"] is True
    assert deployed["app_id"] == "sys_monitor"
    assert deployed["endpoint_url"] == "http://192.168.1.14:8895/api/plugins/sys_monitor/telemetry"
    assert deployed["fallback_urls"] == ["http://10.79.64.100:8895/api/plugins/sys_monitor/telemetry"]
    assert deployed["size"] > 1000

    synced = host.sync_all_board_endpoints()
    assert synced == ["sys_monitor"]


def test_external_native_and_command_plugins(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    # 1. 外部原生 plugin.yaml 目录
    ext_native = tmp_path / "ext_native_plugin"
    (ext_native / "board").mkdir(parents=True)
    (ext_native / "plugin.yaml").write_text(
        yaml.safe_dump(
            {
                "id": "pomodoro_desk",
                "name": "桌面番茄钟",
                "version": "1.0.0",
                "board": {"dir": "board", "app_id": "pomodoro_desk", "bundle_sdk": True},
            },
            allow_unicode=True,
        ),
        encoding="utf-8",
    )
    (ext_native / "board" / "app.yaml").write_text("id: pomodoro_desk\nname: Pomodoro\n", encoding="utf-8")
    (ext_native / "board" / "main.py").write_text("print('pomodoro')\n", encoding="utf-8")

    # 2. 外部命令仓库
    ext_cmd_dir = tmp_path / "custom_board_app_repo"
    ext_cmd_dir.mkdir()

    cfg = AppConfig(
        board=BoardConfig(hosts=["10.79.64.1"]),
        external_plugins=[
            ExternalPluginConfig(path=str(ext_native)),
            ExternalPluginConfig(
                id="custom_board_app",
                name="Custom Board App",
                description="外部部署仓库",
                cwd=str(ext_cmd_dir),
                command=["echo", "deployed"],
            ),
        ],
        product_root=tmp_path,
    )
    manager = BoardSSHManager(cfg, product_root=tmp_path)
    host = PluginHost(
        cfg,
        manager,
        plugins_dir=tmp_path / "empty_plugins",
        sdk_package_dir=PRODUCT_ROOT / "board_sdk" / "pinea_board",
    )

    by_id = {p["id"]: p for p in host.list_plugins()}
    assert set(by_id.keys()) == {"pomodoro_desk", "custom_board_app"}
    assert by_id["pomodoro_desk"]["kind"] == "native_app"
    assert by_id["pomodoro_desk"]["source"] == "external"
    assert by_id["custom_board_app"]["kind"] == "external_command"

    monkeypatch.setattr(
        "pinea_deck.core.plugin_host.subprocess.run",
        lambda cmd, **_kw: subprocess.CompletedProcess(cmd, 0, "deployed\n", ""),
    )
    res = host.deploy_plugin("custom_board_app")
    assert res["ok"] is True

    monkeypatch.setattr(
        "pinea_deck.core.plugin_host.subprocess.run",
        lambda cmd, **_kw: subprocess.CompletedProcess(cmd, 1, "", "failed"),
    )
    with pytest.raises(BoardCommandError):
        host.deploy_plugin("custom_board_app")


def test_net_endpoints_detection_and_resolution(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        "pinea_deck.core.net_endpoints.psutil.net_if_addrs",
        lambda: {
            "lo0": [SimpleNamespace(family=socket.AF_INET, address="127.0.0.1")],
            "utun4": [SimpleNamespace(family=socket.AF_INET, address="198.18.0.1")],
            "en12": [SimpleNamespace(family=socket.AF_INET, address="10.79.64.100")],
            "en0": [SimpleNamespace(family=socket.AF_INET, address="192.168.1.14")],
        },
    )
    monkeypatch.setattr(
        "pinea_deck.core.net_endpoints.psutil.net_if_stats",
        lambda: {k: SimpleNamespace(isup=True) for k in ("lo0", "utun4", "en12", "en0")},
    )
    urls = build_endpoint_urls(8895, "/api/plugins/sys_monitor/telemetry")
    assert urls == {
        "usb": "http://10.79.64.100:8895/api/plugins/sys_monitor/telemetry",
        "lan": "http://192.168.1.14:8895/api/plugins/sys_monitor/telemetry",
    }
    p_wifi, fb_wifi = resolve_endpoint_pair("192.168.1.11", 8895, "/api/plugins/sys_monitor/telemetry")
    assert p_wifi == urls["lan"]
    assert fb_wifi == [urls["usb"]]

    p_usb, fb_usb = resolve_endpoint_pair("10.79.64.1", 8895, "/api/plugins/sys_monitor/telemetry")
    assert p_usb == urls["usb"]
    assert fb_usb == [urls["lan"]]


def test_validate_plugin_settings_types() -> None:
    manifest = load_plugin_manifest(PRODUCT_ROOT / "plugins" / "sys_monitor", source="builtin")
    parsed = validate_plugin_settings(
        manifest.settings_schema,
        {"interval_s": "1.5", "host_label": "  MyMac ", "preferred_nic_prefixes": "en, eth"},
    )
    assert parsed["interval_s"] == 1.5
    assert parsed["host_label"] == "MyMac"
    assert parsed["preferred_nic_prefixes"] == ["en", "eth"]
