"""Pinea Deck FastAPI 基座服务与严格本机回环管控边界。"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
import contextlib
from contextlib import asynccontextmanager
import ipaddress
import json
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from fastapi import (
    APIRouter,
    Depends,
    FastAPI,
    HTTPException,
    Query,
    Request,
    Response,
    WebSocket,
    WebSocketDisconnect,
    WebSocketException,
)
from fastapi.responses import HTMLResponse
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates
from pydantic import BaseModel, Field
from starlette.requests import HTTPConnection

from pinea_deck.config import AppConfig, load_config
from pinea_deck.core.board_mirror import BoardMirrorHub
from pinea_deck.core.board_ssh import BoardCommandError, BoardConnectionError, BoardSSHManager
from pinea_deck.core.plugin_host import PluginHost

WEB_DIR = Path(__file__).resolve().parent / "web"
ALLOWED_LOOPBACK_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})


class DeployRequest(BaseModel):
    launch: bool = True


class PluginSettingsRequest(BaseModel):
    settings: dict[str, Any] = Field(default_factory=dict)


class PowerActionRequest(BaseModel):
    action: str = Field(..., description="poweroff 或 reboot")


class MirrorTouchRequest(BaseModel):
    action: str = Field(..., description="down / move / up / tap / long_press / swipe")
    x: float = 0.0
    y: float = 0.0
    x2: float | None = None
    y2: float | None = None
    duration_ms: int = 80


class MirrorKeyRequest(BaseModel):
    key: str = Field(default="func", description="物理按键名，当前仅支持 func")
    mode: str = Field(default="short", description="short 或 long")
    hold_ms: int | None = None


class AppsOrderRequest(BaseModel):
    order: list[str] = Field(..., min_length=1, description="桌面图标目标应用 ID 顺序列表")
    reload_launcher: bool = True


class AppsOrderResetRequest(BaseModel):
    reload_launcher: bool = True


class BoardConnectionRequest(BaseModel):
    host: str = ""
    hosts: list[str] | None = None
    usb_first: bool = True
    port: int = Field(default=22, ge=1, le=65535)
    user: str = "root"
    auth_mode: str = "key"
    ssh_key_path: str = ""
    password: str = ""
    install_key: bool = False


def is_loopback_ip(client_host: str | None) -> bool:
    """严格判断客户端 IP 是否为本机回环地址。"""
    if not client_host:
        return False
    cleaned = client_host.strip().lower()
    if cleaned.startswith("[") and cleaned.endswith("]"):
        cleaned = cleaned[1:-1]
    if "%" in cleaned:
        cleaned = cleaned.split("%", 1)[0]
    try:
        addr = ipaddress.ip_address(cleaned)
    except ValueError:
        return False
    if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped is not None:
        return addr.ipv4_mapped.is_loopback
    return addr.is_loopback


def _extract_hostname_from_host_header(host_header: str) -> str:
    raw = host_header.strip()
    if not raw or any(ch.isspace() for ch in raw):
        return ""
    if raw.startswith("["):
        end = raw.find("]")
        if end == -1:
            return ""
        rest = raw[end + 1 :]
        if rest:
            if not (rest.startswith(":") and rest[1:].isdigit()):
                return ""
            port_num = int(rest[1:])
            if not (1 <= port_num <= 65535):
                return ""
        return raw[1:end].lower()
    if ":" in raw:
        host_part, port_part = raw.rsplit(":", 1)
        if not port_part.isdigit():
            return ""
        port_num = int(port_part)
        if not (1 <= port_num <= 65535):
            return ""
        return host_part.lower()
    return raw.lower()


def extract_host_header_port(host_header: str) -> int | None:
    raw = host_header.strip()
    if not raw or any(ch.isspace() for ch in raw):
        return None
    if raw.startswith("["):
        end = raw.find("]")
        if end == -1:
            return None
        rest = raw[end + 1 :]
        if not rest:
            return None
        if rest.startswith(":") and rest[1:].isdigit():
            port_num = int(rest[1:])
            return port_num if 1 <= port_num <= 65535 else None
        return None
    if ":" in raw:
        _, port_part = raw.rsplit(":", 1)
        if not port_part.isdigit():
            return None
        port_num = int(port_part)
        return port_num if 1 <= port_num <= 65535 else None
    return None


def is_loopback_host_header(host_header: str | None) -> bool:
    if not host_header:
        return False
    hostname = _extract_hostname_from_host_header(host_header)
    if not hostname:
        return False
    if hostname in {"localhost", "testserver"}:
        return True
    try:
        addr = ipaddress.ip_address(hostname)
    except ValueError:
        return False
    if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped is not None:
        return addr.ipv4_mapped.is_loopback
    return addr.is_loopback


def is_loopback_origin(origin: str | None, *, expected_port: int | None = None) -> bool:
    if origin is None or origin.strip() == "":
        return True
    parsed = urlparse(origin.strip())
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        return False
    if parsed.username is not None or parsed.password is not None:
        return False
    if parsed.path not in {"", "/"} or parsed.path == "/" or parsed.query or parsed.fragment or parsed.params:
        return False
    try:
        origin_port = parsed.port
    except ValueError:
        return False
    if origin_port is not None and not (1 <= origin_port <= 65535):
        return False
    hostname = parsed.hostname.lower()
    if hostname not in ALLOWED_LOOPBACK_HOSTS:
        try:
            addr = ipaddress.ip_address(hostname)
        except ValueError:
            return False
        if not addr.is_loopback:
            return False
    if expected_port is not None:
        effective_port = origin_port if origin_port is not None else (443 if parsed.scheme == "https" else 80)
        if effective_port != expected_port:
            return False
    return True


def _deny_loopback(conn: HTTPConnection, detail: str) -> None:
    if conn.scope.get("type") == "websocket":
        raise WebSocketException(code=1008, reason=detail)
    raise HTTPException(status_code=403, detail=detail)


def require_loopback(conn: HTTPConnection) -> None:
    """强制管控路由与 WebSocket 仅限本机回环调用，抵御局域网越权与跨源/DNS 重绑定。"""
    client_host = conn.client.host if conn.client else None
    if not is_loopback_ip(client_host):
        _deny_loopback(conn, f"禁止非本机地址调用管控接口: {client_host or 'unknown'}")
    host_header = conn.headers.get("host")
    if not is_loopback_host_header(host_header):
        _deny_loopback(conn, "非法 Host 请求头，仅允许本机回环域名或 IP")
    sec_fetch_site = (conn.headers.get("sec-fetch-site") or "").strip().lower()
    if sec_fetch_site in {"cross-site", "same-site"}:
        _deny_loopback(conn, f"拒绝跨源请求（Sec-Fetch-Site: {sec_fetch_site}）")
    expected_port = extract_host_header_port(host_header or "")
    if expected_port is None:
        cfg = getattr(conn.app.state, "config", None)
        if cfg is not None:
            expected_port = int(cfg.server.port)
        else:
            expected_port = 443 if conn.url.scheme in {"https", "wss"} else 80
    origin = conn.headers.get("origin")
    if conn.scope.get("type") == "websocket" and (origin is None or origin.strip() == ""):
        _deny_loopback(conn, "WebSocket 握手必须携带合法的本机回环 Origin 头")
    if not is_loopback_origin(origin, expected_port=expected_port):
        _deny_loopback(conn, "非法 Origin 请求头，禁止跨源或跨端口调用管控接口")


def _translate_board_error(exc: Exception) -> HTTPException:
    if isinstance(exc, PermissionError):
        return HTTPException(status_code=403, detail=str(exc))
    if isinstance(exc, ValueError):
        return HTTPException(status_code=400, detail=str(exc))
    if isinstance(exc, (FileNotFoundError, KeyError)):
        detail = exc.args[0] if isinstance(exc, KeyError) and exc.args else str(exc)
        return HTTPException(status_code=404, detail=detail)
    if isinstance(exc, BoardConnectionError):
        return HTTPException(status_code=503, detail=str(exc))
    if isinstance(exc, BoardCommandError):
        return HTTPException(status_code=502, detail=str(exc))
    return HTTPException(status_code=500, detail=str(exc))


def create_app(
    config: AppConfig | None = None,
    board_manager: BoardSSHManager | None = None,
    mirror_hub: BoardMirrorHub | None = None,
    plugin_host: PluginHost | None = None,
) -> FastAPI:
    """构建 Pinea Deck 纯净基座 FastAPI 应用实例并自动加载全部原生插件。"""
    cfg = config or load_config()
    manager = board_manager or BoardSSHManager(cfg)
    hub = mirror_hub or BoardMirrorHub(cfg, manager)
    owns_plugins = plugin_host is None
    plugins = plugin_host or PluginHost(cfg, manager)

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        if owns_plugins:
            plugins.start()
        try:
            yield
        finally:
            await hub.shutdown()
            if owns_plugins:
                plugins.stop()

    app = FastAPI(title="Pinea Deck", version="0.2.0", lifespan=lifespan)
    app.state.config = cfg
    app.state.board_manager = manager
    app.state.mirror_hub = hub
    app.state.plugin_host = plugins

    static_dir = WEB_DIR / "static"
    templates_dir = WEB_DIR / "templates"
    app.mount("/static", StaticFiles(directory=str(static_dir), check_dir=False), name="static")
    templates = Jinja2Templates(directory=str(templates_dir))

    @app.get("/", response_class=HTMLResponse)
    def index_page(request: Request) -> HTMLResponse:
        return templates.TemplateResponse(
            request=request,
            name="index.html",
            context={
                "app_title": "Pinea Deck",
                "server_port": cfg.server.port,
            },
        )

    # 挂载各插件面向板端开放的业务端点（/api/plugins/<plugin_id>/...）
    plugin_data_router = APIRouter()
    plugins.mount_routers(plugin_data_router)
    app.include_router(plugin_data_router)

    # ---------- 插件平台管控路由（仅限本机回环） ----------
    plugin_admin_router = APIRouter(prefix="/api/plugins", dependencies=[Depends(require_loopback)])

    @plugin_admin_router.get("")
    def list_plugins() -> dict[str, Any]:
        return {"plugins": plugins.list_plugins()}

    @plugin_admin_router.post("/{plugin_id}/deploy")
    def deploy_plugin(plugin_id: str, payload: DeployRequest | None = None) -> dict[str, Any]:
        req = payload or DeployRequest()
        try:
            return plugins.deploy_plugin(plugin_id, launch=req.launch)
        except Exception as exc:
            raise _translate_board_error(exc) from exc

    @plugin_admin_router.put("/{plugin_id}/settings")
    def update_plugin_settings(plugin_id: str, payload: PluginSettingsRequest) -> dict[str, Any]:
        try:
            return plugins.update_settings(plugin_id, payload.settings)
        except Exception as exc:
            raise _translate_board_error(exc) from exc

    @plugin_admin_router.post("/{plugin_id}/sync")
    def sync_plugin_endpoint(plugin_id: str) -> dict[str, Any]:
        try:
            manifest = plugins.get_manifest(plugin_id)
            synced = plugins.sync_all_board_endpoints()
            return {
                "ok": True,
                "plugin_id": manifest.id,
                "synced": manifest.id in synced,
                "message": f"已向板端同步 {manifest.name} 采集地址" if manifest.id in synced else "板端未安装该应用或当前离线",
            }
        except Exception as exc:
            raise _translate_board_error(exc) from exc

    app.include_router(plugin_admin_router)

    # ---------- 板端硬件管控路由（仅限本机回环） ----------
    board_router = APIRouter(prefix="/api/board", dependencies=[Depends(require_loopback)])

    @board_router.get("/status")
    def board_status() -> dict[str, Any]:
        return manager.get_status()

    @board_router.get("/connection")
    def board_get_connection() -> dict[str, Any]:
        try:
            return manager.get_connection_config()
        except Exception as exc:
            raise _translate_board_error(exc) from exc

    @board_router.post("/connection/test")
    def board_test_connection(payload: BoardConnectionRequest) -> dict[str, Any]:
        try:
            return manager.test_connection(
                host=payload.host,
                hosts=payload.hosts,
                usb_first=payload.usb_first,
                port=payload.port,
                user=payload.user,
                auth_mode=payload.auth_mode,
                ssh_key_path=payload.ssh_key_path,
                password=payload.password,
            )
        except Exception as exc:
            raise _translate_board_error(exc) from exc

    @board_router.put("/connection")
    async def board_update_connection(payload: BoardConnectionRequest) -> dict[str, Any]:
        try:
            result = await asyncio.to_thread(
                manager.update_connection,
                host=payload.host,
                hosts=payload.hosts,
                usb_first=payload.usb_first,
                port=payload.port,
                user=payload.user,
                auth_mode=payload.auth_mode,
                ssh_key_path=payload.ssh_key_path,
                password=payload.password,
                install_key=payload.install_key,
            )
            synced_plugins = await asyncio.to_thread(plugins.sync_all_board_endpoints)
            result["synced_plugins"] = synced_plugins
            await hub.reconnect_if_running()
            return result
        except Exception as exc:
            raise _translate_board_error(exc) from exc

    @board_router.get("/apps")
    def board_apps() -> dict[str, Any]:
        try:
            return manager.list_apps()
        except Exception as exc:
            raise _translate_board_error(exc) from exc

    @board_router.get("/apps/{app_id}/icon")
    def board_app_icon(app_id: str, request: Request) -> Response:
        try:
            data, media_type, etag = manager.get_app_icon(app_id)
        except Exception as exc:
            raise _translate_board_error(exc) from exc

        headers = {
            "ETag": etag,
            "Cache-Control": "private, max-age=3600",
            "X-Content-Type-Options": "nosniff",
        }
        if request.headers.get("if-none-match") == etag:
            return Response(status_code=304, headers=headers)
        return Response(content=data, media_type=media_type, headers=headers)

    @board_router.post("/apps/{app_id}/launch")
    def board_launch_app(app_id: str) -> dict[str, Any]:
        try:
            return manager.launch_app(app_id)
        except Exception as exc:
            raise _translate_board_error(exc) from exc

    @board_router.post("/apps/stop")
    def board_stop_foreground() -> dict[str, Any]:
        try:
            return manager.stop_foreground_app()
        except Exception as exc:
            raise _translate_board_error(exc) from exc

    @board_router.post("/apps/order")
    def board_set_apps_order(payload: AppsOrderRequest) -> dict[str, Any]:
        try:
            return manager.set_apps_order(payload.order, reload_launcher=payload.reload_launcher)
        except Exception as exc:
            raise _translate_board_error(exc) from exc

    @board_router.post("/apps/order/reset")
    def board_reset_apps_order(payload: AppsOrderResetRequest | None = None) -> dict[str, Any]:
        req = payload or AppsOrderResetRequest()
        try:
            return manager.reset_apps_order(reload_launcher=req.reload_launcher)
        except Exception as exc:
            raise _translate_board_error(exc) from exc

    @board_router.delete("/apps/{app_id}")
    def board_uninstall_app(app_id: str) -> dict[str, Any]:
        try:
            return manager.uninstall_custom_app(app_id)
        except Exception as exc:
            raise _translate_board_error(exc) from exc

    @board_router.post("/cleanup")
    def board_cleanup_custom_apps() -> dict[str, Any]:
        try:
            return manager.cleanup_all_custom_apps()
        except Exception as exc:
            raise _translate_board_error(exc) from exc

    @board_router.post("/power")
    def board_power(payload: PowerActionRequest) -> dict[str, Any]:
        try:
            return manager.power_action(payload.action)
        except Exception as exc:
            raise _translate_board_error(exc) from exc

    @board_router.get("/mirror/snapshot")
    async def board_mirror_snapshot(
        quality: int = Query(default=cfg.mirror.default_quality, ge=40, le=85),
    ) -> Response:
        try:
            jpeg_bytes = await hub.capture_snapshot(quality=quality)
        except Exception as exc:
            raise _translate_board_error(exc) from exc
        return Response(
            content=jpeg_bytes,
            media_type="image/jpeg",
            headers={"Cache-Control": "no-store"},
        )

    @board_router.post("/mirror/stop")
    async def board_mirror_stop() -> dict[str, Any]:
        await hub.stop_stream()
        return {"ok": True, "message": "已停止板端远程投屏"}

    @board_router.post("/input/touch")
    async def board_mirror_touch(payload: MirrorTouchRequest) -> dict[str, Any]:
        try:
            return await hub.send_touch(
                payload.action,
                x=payload.x,
                y=payload.y,
                x2=payload.x2,
                y2=payload.y2,
                duration_ms=payload.duration_ms,
                owner_id="http",
            )
        except Exception as exc:
            raise _translate_board_error(exc) from exc

    @board_router.post("/input/key")
    async def board_mirror_key(payload: MirrorKeyRequest) -> dict[str, Any]:
        if payload.key.strip().lower() != "func":
            raise HTTPException(status_code=400, detail=f"不支持的按键: {payload.key!r}")
        try:
            return await hub.send_func_key(mode=payload.mode, hold_ms=payload.hold_ms)
        except Exception as exc:
            raise _translate_board_error(exc) from exc

    @app.websocket("/api/board/mirror/ws")
    async def board_mirror_ws(websocket: WebSocket) -> None:
        try:
            require_loopback(websocket)
        except (HTTPException, WebSocketException):
            await websocket.close(code=1008)
            return

        try:
            subscriber = await hub.subscribe()
        except OverflowError:
            await websocket.close(code=1013)
            return
        except RuntimeError:
            await websocket.close(code=1011)
            return

        try:
            await websocket.accept()

            async def sender_loop() -> None:
                while not subscriber.closed:
                    frame, status = await subscriber.next_event(timeout_s=10.0)
                    if subscriber.closed:
                        break
                    if frame is not None:
                        await websocket.send_bytes(frame.jpeg)
                    if status is not None:
                        await websocket.send_text(json.dumps(status, ensure_ascii=False))

            async def receiver_loop() -> None:
                while True:
                    raw_text = await websocket.receive_text()
                    try:
                        msg = json.loads(raw_text)
                    except json.JSONDecodeError:
                        continue
                    if not isinstance(msg, dict):
                        continue
                    mtype = str(msg.get("type", "")).strip().lower()
                    try:
                        if mtype == "touch":
                            await hub.send_touch(
                                str(msg.get("action", "")),
                                x=msg.get("x", 0),
                                y=msg.get("y", 0),
                                x2=msg.get("x2"),
                                y2=msg.get("y2"),
                                duration_ms=int(msg.get("duration_ms", 80)),
                                owner_id=subscriber.subscriber_id,
                            )
                        elif mtype == "key":
                            await hub.send_func_key(
                                mode=str(msg.get("mode", "short")),
                                hold_ms=msg.get("hold_ms"),
                            )
                        elif mtype == "config":
                            await hub.set_stream_params(
                                fps=int(msg.get("fps", cfg.mirror.default_fps)),
                                quality=int(msg.get("quality", cfg.mirror.default_quality)),
                            )
                        elif mtype == "ping":
                            await websocket.send_text(json.dumps({"type": "pong"}))
                    except Exception as exc:
                        await websocket.send_text(
                            json.dumps({"type": "error", "message": str(exc)}, ensure_ascii=False)
                        )

            sender = asyncio.create_task(sender_loop())
            receiver = asyncio.create_task(receiver_loop())
            done, pending = await asyncio.wait(
                {sender, receiver},
                return_when=asyncio.FIRST_COMPLETED,
            )
            for task in pending:
                task.cancel()
                with contextlib.suppress(asyncio.CancelledError, WebSocketDisconnect, Exception):
                    await task
            for task in done:
                with contextlib.suppress(asyncio.CancelledError, WebSocketDisconnect, Exception):
                    task.result()
        finally:
            await hub.unsubscribe(subscriber)

    app.include_router(board_router)
    return app
