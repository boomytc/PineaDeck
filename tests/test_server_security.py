"""FastAPI 回环安全门禁、Host/Origin 校验与核心路由单元测试。"""

from __future__ import annotations

from typing import Any

import pytest
from fastapi import APIRouter
from fastapi.responses import JSONResponse
from fastapi.testclient import TestClient

from pinea_deck.cli import _cmd_serve, build_parser
from pinea_deck.config import AppConfig
from pinea_deck.core.board_ssh import BoardCommandError, BoardConnectionError
from pinea_deck.server import (
    create_app,
    extract_host_header_port,
    is_loopback_host_header,
    is_loopback_ip,
    is_loopback_origin,
)


class StubPluginHost:
    def mount_routers(self, app_router: APIRouter) -> None:
        @app_router.api_route("/api/plugins/sys_monitor/telemetry", methods=["GET", "POST"])
        def _telemetry() -> JSONResponse:
            return JSONResponse(
                content={
                    "host": "Test-Host",
                    "platform": "darwin",
                    "timestamp": 1700000000.0,
                    "cpu": {"percent": 25.0, "cores": [20.0, 30.0], "core_count": 2, "load": [1.0, 0.8, 0.5]},
                    "mem": {"used": 8000, "total": 16000, "percent": 50.0, "swap_used": 0, "swap_total": 0, "swap_percent": 0.0},
                    "net": {"primary": "en0", "interfaces": {"en0": {"speed_rx": 1200, "speed_tx": 800, "ip": "192.168.1.10"}}},
                    "disk": {"mount": "/", "used": 200, "free": 100, "total": 300, "percent": 66.7},
                    "battery": {"present": True, "percent": 80, "plugged": True},
                    "temp": {"cpu": []},
                    "gpu": [],
                }
            )

    def start(self) -> None:
        return None

    def stop(self) -> None:
        return None

    def list_plugins(self) -> list[dict[str, Any]]:
        return [{"id": "sys_monitor", "name": "系统监控副屏", "version": "0.2.0", "kind": "native_app"}]

    def deploy_plugin(self, plugin_id: str, *, launch: bool = True) -> dict[str, Any]:
        if plugin_id == "offline_case":
            raise BoardConnectionError("板端离线")
        return {
            "ok": True,
            "plugin_id": plugin_id,
            "app_id": plugin_id,
            "endpoint_url": f"http://10.79.64.2:8895/api/plugins/{plugin_id}/telemetry",
            "launched": launch,
            "message": "deployed",
        }

    def update_settings(self, plugin_id: str, values: dict[str, Any]) -> dict[str, Any]:
        if "bad" in values:
            raise ValueError("未知插件配置项: bad")
        return {"ok": True, "plugin_id": plugin_id, "settings": values, "message": "saved"}

    def get_manifest(self, plugin_id: str) -> Any:
        class _M:
            id = plugin_id
            name = plugin_id

        return _M()

    def sync_all_board_endpoints(self) -> list[str]:
        return ["sys_monitor"]


class StubBoardManager:
    def get_status(self) -> dict[str, Any]:
        return {
            "online": True,
            "active_host": "10.79.64.1",
            "link_type": "usb",
            "error": "",
            "health": {
                "os_mem_used_mb": 120,
                "os_mem_avail_mb": 340,
                "os_mem_total_mb": 480,
                "cmm_used_mb": 64,
                "cmm_free_mb": 448,
                "cmm_total_mb": 512,
                "cpu_temp_c": 49.2,
                "disk_used": "3.1G",
                "disk_avail": "10.9G",
                "disk_total": "14.0G",
                "disk_percent": 22.0,
                "foreground_app": "pinea_deck",
                "busy_lock": {"exists": False, "pid": None, "alive": False},
            },
            "server_endpoints": {
                "usb": "http://10.79.64.2:8895/api/telemetry",
                "lan": "http://192.168.1.10:8895/api/telemetry",
            },
        }

    def list_apps(self) -> dict[str, Any]:
        return {
            "online": True,
            "active_host": "10.79.64.1",
            "foreground_app": "pinea_deck",
            "groups": {
                "custom": [
                    {
                        "id": "pinea_deck",
                        "name": "Pinea Deck",
                        "name_zh": "Pinea Deck 副屏",
                        "version": "0.1.0",
                        "author": "PineaDeck",
                        "desc": "深色 Bento 副屏",
                        "group": "custom",
                        "running": True,
                        "removable": True,
                    }
                ],
                "modelbest": [],
                "sipeed": [],
            },
            "external_projects": [],
        }

    def launch_app(self, app_id: str) -> dict[str, Any]:
        if app_id == "bad!":
            raise ValueError("非法应用 ID")
        return {"ok": True, "app_id": app_id, "message": "ok"}

    def stop_foreground_app(self) -> dict[str, Any]:
        return {"ok": True, "message": "stopped"}

    def deploy_pinea_deck(self, *, launch: bool = True) -> dict[str, Any]:
        return {
            "ok": True,
            "app_id": "pinea_deck",
            "telemetry_url": "http://10.79.64.2:8895/api/telemetry",
            "launched": launch,
            "message": "deployed",
        }

    def run_external_deploy(self, project_id: str) -> dict[str, Any]:
        if project_id == "offline_case":
            raise BoardConnectionError("板端离线")
        return {"ok": True, "project_id": project_id, "stdout": "done", "message": "ok"}

    def uninstall_custom_app(self, app_id: str) -> dict[str, Any]:
        if app_id == "launcher":
            raise PermissionError("预装应用禁止卸载")
        return {"ok": True, "app_id": app_id, "message": "removed"}

    def get_app_icon(self, app_id: str) -> tuple[bytes, str, str]:
        if app_id == "bad!":
            raise ValueError("非法应用 ID")
        if app_id == "missing_icon":
            raise FileNotFoundError("应用未配置图标")
        return b"\x89PNG\r\n\x1a\nICON", "image/png", 'W/"1000:12"'

    def cleanup_all_custom_apps(self) -> dict[str, Any]:
        return {"ok": True, "removed": ["pinea_deck"], "message": "cleaned"}

    def power_action(self, action: str) -> dict[str, Any]:
        if action not in {"poweroff", "reboot"}:
            raise ValueError("不支持的电源操作")
        return {"ok": True, "action": action, "message": "ok"}

    def set_apps_order(self, order: list[str], *, reload_launcher: bool = True) -> dict[str, Any]:
        if any("!" in item for item in order):
            raise ValueError("非法应用 ID")
        return {
            "ok": True,
            "order": order,
            "foreground_app": "launcher",
            "launcher_reloaded": reload_launcher,
            "message": "order updated",
        }

    def reset_apps_order(self, *, reload_launcher: bool = True) -> dict[str, Any]:
        return {
            "ok": True,
            "order": ["app_store", "settings", "pinea_deck"],
            "foreground_app": "launcher",
            "launcher_reloaded": reload_launcher,
            "message": "order reset",
        }

    def get_connection_config(self) -> dict[str, Any]:
        return {
            "hosts": ["10.79.64.1", "192.168.1.88"],
            "lan_host": "192.168.1.88",
            "usb_first": True,
            "port": 22,
            "user": "root",
            "auth_mode": "key",
            "ssh_key_path": "",
            "has_password": False,
            "active_host": "10.79.64.1",
            "link_type": "usb",
            "local_public_keys": [],
        }

    def test_connection(self, **kwargs: Any) -> dict[str, Any]:
        if kwargs.get("host") == "-evil":
            raise ValueError("非法设备地址")
        return {
            "ok": True,
            "active_host": kwargs.get("host") or "10.79.64.1",
            "link_type": "wifi",
            "port": kwargs.get("port", 22),
            "user": kwargs.get("user", "root"),
            "auth_mode": kwargs.get("auth_mode", "key"),
            "hostname": "maixcam2",
            "latency_ms": 18,
            "message": "连接成功",
        }

    def update_connection(self, **kwargs: Any) -> dict[str, Any]:
        if kwargs.get("host") == "-evil":
            raise ValueError("非法设备地址")
        return {
            "ok": True,
            "hosts": ["10.79.64.1", kwargs.get("host") or "192.168.1.88"],
            "lan_host": kwargs.get("host") or "192.168.1.88",
            "usb_first": bool(kwargs.get("usb_first", True)),
            "port": kwargs.get("port", 22),
            "user": kwargs.get("user", "root"),
            "auth_mode": kwargs.get("auth_mode", "key"),
            "ssh_key_path": kwargs.get("ssh_key_path", ""),
            "has_password": bool(kwargs.get("password")),
            "key_installed": False,
            "message": "连接配置已保存",
        }


def _build_client(client_host: str, base_url: str = "http://127.0.0.1:8895") -> TestClient:
    app = create_app(
        config=AppConfig(),
        board_manager=StubBoardManager(),  # type: ignore[arg-type]
        plugin_host=StubPluginHost(),  # type: ignore[arg-type]
    )
    return TestClient(app, base_url=base_url, client=(client_host, 50000))


def test_loopback_validators() -> None:
    assert is_loopback_ip("127.0.0.1")
    assert is_loopback_ip("127.0.0.2")
    assert is_loopback_ip("::1")
    assert is_loopback_ip("::ffff:127.0.0.1")
    assert not is_loopback_ip("10.79.64.1")
    assert not is_loopback_ip("192.168.1.5")
    assert not is_loopback_ip("testclient")
    assert not is_loopback_ip(None)

    assert is_loopback_host_header("127.0.0.1:8895")
    assert is_loopback_host_header("localhost:8895")
    assert is_loopback_host_header("[::1]:8895")
    assert extract_host_header_port("127.0.0.1:8895") == 8895
    assert extract_host_header_port("[::1]:8895") == 8895
    assert extract_host_header_port("localhost") is None
    assert not is_loopback_host_header("127.0.0.1:0")
    assert not is_loopback_host_header("127.0.0.1:99999")
    assert not is_loopback_host_header("192.168.1.10:8895")
    assert not is_loopback_host_header("10.79.64.2:8895")
    assert not is_loopback_host_header("evil.example:8895")
    assert not is_loopback_host_header("")

    assert is_loopback_origin(None)
    assert is_loopback_origin("http://127.0.0.1:8895")
    assert is_loopback_origin("http://127.0.0.1:8895", expected_port=8895)
    assert is_loopback_origin("http://localhost:8895", expected_port=8895)
    assert is_loopback_origin("http://[::1]:8895", expected_port=8895)
    assert is_loopback_origin("http://127.0.0.1", expected_port=80)
    assert is_loopback_origin("https://localhost", expected_port=443)
    assert not is_loopback_origin("http://127.0.0.1:3000", expected_port=8895)
    assert not is_loopback_origin("http://127.0.0.1", expected_port=8895)
    assert not is_loopback_origin("https://127.0.0.1", expected_port=8895)
    assert not is_loopback_origin("http://127.0.0.1:99999", expected_port=8895)
    assert not is_loopback_origin("http://127.0.0.1:0")
    assert not is_loopback_origin("http://evil@127.0.0.1:8895", expected_port=8895)
    assert not is_loopback_origin("http://127.0.0.1:8895/evil", expected_port=8895)
    assert not is_loopback_origin("http://evil.example")
    assert not is_loopback_origin("http://192.168.1.10:8895")
    assert not is_loopback_origin("null")


def test_plugin_data_endpoint_open_to_usb_and_lan_clients() -> None:
    client = _build_client("10.79.64.1", base_url="http://10.79.64.2:8895")
    for method in ("GET", "POST"):
        resp = client.request(method, "/api/plugins/sys_monitor/telemetry")
        assert resp.status_code == 200
        body = resp.json()
        assert body["host"] == "Test-Host"
        assert body["net"]["primary"] == "en0"


@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("GET", "/api/plugins"),
        ("POST", "/api/plugins/sys_monitor/deploy"),
        ("PUT", "/api/plugins/sys_monitor/settings"),
        ("POST", "/api/plugins/sys_monitor/sync"),
        ("GET", "/api/board/status"),
        ("GET", "/api/board/connection"),
        ("POST", "/api/board/connection/test"),
        ("PUT", "/api/board/connection"),
        ("GET", "/api/board/apps"),
        ("GET", "/api/board/apps/sys_monitor/icon"),
        ("POST", "/api/board/apps/sys_monitor/launch"),
        ("POST", "/api/board/apps/stop"),
        ("POST", "/api/board/apps/order"),
        ("POST", "/api/board/apps/order/reset"),
        ("DELETE", "/api/board/apps/sys_monitor"),
        ("POST", "/api/board/cleanup"),
        ("POST", "/api/board/power"),
    ],
)
def test_board_routes_reject_non_loopback_ip_host_and_origin(method: str, path: str) -> None:
    # 1. 非回环客户端 IP（板子 USB / 局域网）一律 403
    lan_client = _build_client("10.79.64.1", base_url="http://127.0.0.1:8895")
    assert lan_client.request(method, path).status_code == 403

    # 2. 客户端 IP 为回环但 Host 头为非回环（DNS Rebinding 攻击）一律 403
    local_client = _build_client("127.0.0.1", base_url="http://127.0.0.1:8895")
    assert local_client.request(method, path, headers={"host": "evil.example:8895"}).status_code == 403

    # 3. 客户端 IP 与 Host 均为回环但 Origin 为跨站源一律 403
    assert local_client.request(method, path, headers={"origin": "http://evil.example"}).status_code == 403

    # 4. 本机跨端口 Origin（localhost CSRF 防护）一律 403
    assert local_client.request(method, path, headers={"origin": "http://127.0.0.1:3000"}).status_code == 403
    assert local_client.request(method, path, headers={"origin": "http://127.0.0.1"}).status_code == 403

    # 5. Sec-Fetch-Site: cross-site / same-site（即使不带 Origin，阻断跨端口本地页面无 Origin 请求）一律 403
    assert local_client.request(method, path, headers={"sec-fetch-site": "cross-site"}).status_code == 403
    assert local_client.request(method, path, headers={"sec-fetch-site": "same-site"}).status_code == 403


def test_board_routes_origin_port_fallback_sec_fetch_and_corrupt_appinfo() -> None:
    # Host 无端口时回退校验 cfg.server.port（默认 8895）
    no_port_client = _build_client("127.0.0.1", base_url="http://localhost")
    assert no_port_client.get("/api/board/status", headers={"origin": "http://localhost:8895"}).status_code == 200
    assert no_port_client.get("/api/board/status", headers={"origin": "http://localhost:3000"}).status_code == 403
    assert no_port_client.get("/api/board/status", headers={"sec-fetch-site": "same-origin"}).status_code == 200
    assert no_port_client.get("/api/board/status", headers={"sec-fetch-site": "none"}).status_code == 200
    assert no_port_client.get("/api/board/status", headers={"sec-fetch-site": "same-site"}).status_code == 403

    # list_apps 抛出 BoardCommandError（如损坏的 app.info）应映射为 HTTP 502
    class _BrokenAppsManager(StubBoardManager):
        def list_apps(self) -> dict[str, Any]:
            raise BoardCommandError("板端 app.info 格式损坏")

    app = create_app(
        config=AppConfig(),
        board_manager=_BrokenAppsManager(),  # type: ignore[arg-type]
        plugin_host=StubPluginHost(),  # type: ignore[arg-type]
    )
    client = TestClient(app, base_url="http://127.0.0.1:8895", client=("127.0.0.1", 50000))
    resp = client.get("/api/board/apps")
    assert resp.status_code == 502
    assert "app.info" in resp.json()["detail"]


def test_cli_serve_disables_proxy_headers(monkeypatch: pytest.MonkeyPatch) -> None:
    captured: dict[str, Any] = {}

    def fake_uvicorn_run(app: Any, **kwargs: Any) -> None:
        captured["app"] = app
        captured["kwargs"] = kwargs

    monkeypatch.setattr("pinea_deck.cli.uvicorn.run", fake_uvicorn_run)
    args = build_parser().parse_args(["serve", "--host", "127.0.0.1", "--port", "9911"])
    assert _cmd_serve(args) == 0
    assert captured["kwargs"]["host"] == "127.0.0.1"
    assert captured["kwargs"]["port"] == 9911
    assert captured["kwargs"]["proxy_headers"] is False


def test_board_routes_allow_loopback_and_map_domain_errors() -> None:
    client = _build_client("127.0.0.1", base_url="http://127.0.0.1:8895")
    headers = {"origin": "http://127.0.0.1:8895"}

    assert client.get("/api/board/status", headers=headers).status_code == 200
    conn_get = client.get("/api/board/connection", headers=headers)
    assert conn_get.status_code == 200
    assert "password" not in conn_get.json()
    conn_test = client.post(
        "/api/board/connection/test",
        json={"host": "192.168.1.88", "port": 22, "user": "root", "auth_mode": "key"},
        headers=headers,
    )
    assert conn_test.status_code == 200
    assert conn_test.json()["ok"] is True
    conn_put = client.put(
        "/api/board/connection",
        json={"host": "192.168.1.88", "port": 2222, "user": "root", "auth_mode": "key"},
        headers=headers,
    )
    assert conn_put.status_code == 200
    assert conn_put.json()["port"] == 2222
    assert client.post("/api/board/connection/test", json={"host": "-evil"}, headers=headers).status_code == 400
    assert client.put("/api/board/connection", json={"port": 70000}, headers=headers).status_code == 422
    assert client.get("/api/board/apps", headers=headers).status_code == 200
    icon_resp = client.get("/api/board/apps/pinea_deck/icon", headers=headers)
    assert icon_resp.status_code == 200
    assert icon_resp.headers["content-type"] == "image/png"
    assert icon_resp.headers["x-content-type-options"] == "nosniff"
    etag = icon_resp.headers["etag"]
    not_mod = client.get("/api/board/apps/pinea_deck/icon", headers={**headers, "if-none-match": etag})
    assert not_mod.status_code == 304
    assert client.get("/api/board/apps/missing_icon/icon", headers=headers).status_code == 404
    assert client.get("/api/board/apps/bad!/icon", headers=headers).status_code == 400
    assert client.post("/api/board/apps/pinea_deck/launch", headers=headers).status_code == 200
    assert client.post("/api/board/apps/stop", headers=headers).status_code == 200
    order_resp = client.post(
        "/api/board/apps/order",
        json={"order": ["pinea_deck", "app_store"], "reload_launcher": True},
        headers=headers,
    )
    assert order_resp.status_code == 200
    assert order_resp.json()["order"] == ["pinea_deck", "app_store"]
    assert order_resp.json()["launcher_reloaded"] is True
    assert client.post("/api/board/apps/order", json={"order": []}, headers=headers).status_code == 422
    assert client.post("/api/board/apps/order", json={"order": ["bad!"]}, headers=headers).status_code == 400
    reset_resp = client.post("/api/board/apps/order/reset", headers=headers)
    assert reset_resp.status_code == 200
    assert reset_resp.json()["ok"] is True
    plugins_resp = client.get("/api/plugins", headers=headers)
    assert plugins_resp.status_code == 200
    assert plugins_resp.json()["plugins"][0]["id"] == "sys_monitor"
    deploy_resp = client.post("/api/plugins/sys_monitor/deploy", json={"launch": False}, headers=headers)
    assert deploy_resp.status_code == 200
    assert deploy_resp.json()["launched"] is False
    settings_resp = client.put("/api/plugins/sys_monitor/settings", json={"settings": {"interval_s": 2.0}}, headers=headers)
    assert settings_resp.status_code == 200
    assert client.put("/api/plugins/sys_monitor/settings", json={"settings": {"bad": 1}}, headers=headers).status_code == 400
    assert client.post("/api/board/cleanup", headers=headers).status_code == 200
    assert client.post("/api/board/power", json={"action": "poweroff"}, headers=headers).status_code == 200

    # 领域异常映射
    assert client.delete("/api/board/apps/launcher", headers=headers).status_code == 403
    assert client.post("/api/board/apps/bad!/launch", headers=headers).status_code == 400
    assert client.post("/api/board/power", json={"action": "unknown"}, headers=headers).status_code == 400
    assert client.post("/api/plugins/offline_case/deploy", json={"launch": True}, headers=headers).status_code == 503
