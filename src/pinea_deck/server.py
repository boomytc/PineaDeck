"""单进程 FastAPI 遥测与本机板端管控服务。"""

from __future__ import annotations

import asyncio
import contextlib
import ipaddress
import json
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated, Any
from urllib.parse import urlparse

from fastapi import APIRouter, Body, Depends, FastAPI, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import HTMLResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates
from pydantic import BaseModel, Field
from starlette.requests import HTTPConnection

from pinea_deck.board_mirror import BoardMirrorHub
from pinea_deck.board_ssh import BoardCommandError, BoardConnectionError, BoardSSHManager
from pinea_deck.config import AppConfig, load_config
from pinea_deck.telemetry import TelemetryCollector

ALLOWED_LOOPBACK_HOSTNAMES = frozenset({"127.0.0.1", "localhost", "::1"})
WEB_DIR = Path(__file__).resolve().parent / "web"


class DeployRequest(BaseModel):
    launch: bool = True


class AppsOrderRequest(BaseModel):
    order: list[str] = Field(..., min_length=1, max_length=256)
    reload_launcher: bool = True


class AppsOrderResetRequest(BaseModel):
    reload_launcher: bool = True


class BoardConnectionRequest(BaseModel):
    host: str = Field(default="", max_length=255)
    hosts: list[str] | None = Field(default=None, max_length=16)
    usb_first: bool = True
    port: int = Field(default=22, ge=1, le=65535)
    user: str = Field(default="root", min_length=1, max_length=64)
    auth_mode: str = Field(default="key", min_length=1, max_length=16)
    ssh_key_path: str = Field(default="", max_length=512)
    password: str | None = Field(default=None, max_length=256)
    install_key: bool = False


class TouchInputRequest(BaseModel):
    action: str = Field(..., min_length=1, max_length=16)
    x: float = 0.0
    y: float = 0.0
    x2: float | None = None
    y2: float | None = None
    duration_ms: int = Field(default=80, ge=20, le=2000)


class KeyInputRequest(BaseModel):
    mode: str = Field(default="short", min_length=1, max_length=16)
    hold_ms: int | None = Field(default=None, ge=50, le=3000)


def is_loopback_ip(raw_ip: str | None) -> bool:
    """校验客户端 IP 是否为真实回环地址（支持 IPv4 / IPv6 / IPv4-mapped IPv6）。"""
    if not raw_ip:
        return False
    cleaned = raw_ip.strip()
    if cleaned.startswith("[") and cleaned.endswith("]"):
        cleaned = cleaned[1:-1]
    try:
        addr = ipaddress.ip_address(cleaned)
    except ValueError:
        return False
    if addr.is_loopback:
        return True
    if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped is not None:
        return addr.ipv4_mapped.is_loopback
    return False


def _parse_host_header(host_header: str | None) -> tuple[str, int | None]:
    """解析 HTTP Host 头为 `(hostname, port)`，格式非法时返回 `(\"\", None)`。"""
    if not host_header:
        return "", None
    raw = host_header.strip().lower()
    if not raw or any(ch.isspace() or ch in "/@\\" for ch in raw):
        return "", None
    if raw.startswith("["):
        end_idx = raw.find("]")
        if end_idx == -1:
            return "", None
        hostname = raw[1:end_idx]
        rest = raw[end_idx + 1 :]
        if not rest:
            return hostname, None
        if not rest.startswith(":") or not rest[1:].isdigit():
            return "", None
        port = int(rest[1:])
        if not (1 <= port <= 65535):
            return "", None
        return hostname, port
    if raw.count(":") == 1:
        name, port_str = raw.split(":", 1)
        if not name or not port_str.isdigit():
            return "", None
        port = int(port_str)
        if not (1 <= port <= 65535):
            return "", None
        return name, port
    if ":" in raw:
        return "", None
    return raw, None


def extract_host_header_name(host_header: str | None) -> str:
    """从 HTTP Host 头提取主机名（去除端口与 IPv6 方括号）。"""
    hostname, _ = _parse_host_header(host_header)
    return hostname


def extract_host_header_port(host_header: str | None) -> int | None:
    """从 HTTP Host 头提取显式端口号，未指定或非法时返回 None。"""
    _, port = _parse_host_header(host_header)
    return port


def is_loopback_host_header(host_header: str | None) -> bool:
    """校验 Host 头严格为本机回环主机名，阻断 DNS Rebinding 与局域网直访。"""
    hostname = extract_host_header_name(host_header)
    if not hostname:
        return False
    return hostname in ALLOWED_LOOPBACK_HOSTNAMES or is_loopback_ip(hostname)


def is_loopback_origin(origin_header: str | None, *, expected_port: int | None = None) -> bool:
    """校验可选 Origin 头（若存在则必须为本机回环 http/https 源，且端口与服务一致）。"""
    if origin_header is None or origin_header.strip() == "":
        return True
    parsed = urlparse(origin_header.strip())
    if (
        parsed.scheme not in {"http", "https"}
        or not parsed.hostname
        or parsed.username is not None
        or parsed.password is not None
        or parsed.path != ""
        or parsed.params != ""
        or parsed.query != ""
        or parsed.fragment != ""
    ):
        return False
    try:
        parsed_port = parsed.port
    except ValueError:
        return False
    if parsed_port is not None and not (1 <= parsed_port <= 65535):
        return False
    hostname = parsed.hostname.lower()
    if not (hostname in ALLOWED_LOOPBACK_HOSTNAMES or is_loopback_ip(hostname)):
        return False
    if expected_port is not None:
        origin_port = parsed_port if parsed_port is not None else (443 if parsed.scheme == "https" else 80)
        if origin_port != expected_port:
            return False
    return True


def require_loopback(conn: HTTPConnection) -> None:
    """板端管控与投屏安全门禁：统一保护 HTTP 与 WebSocket，拒绝非回环与跨站/跨端口来源。"""
    client_host = conn.client.host if conn.client is not None else None
    if not is_loopback_ip(client_host):
        raise HTTPException(status_code=403, detail="板端管控接口仅允许本机回环访问")
    host_header = conn.headers.get("host")
    if not is_loopback_host_header(host_header):
        raise HTTPException(status_code=403, detail="非法 Host 请求头，仅允许本机回环域名或 IP")
    sec_fetch_site = (conn.headers.get("sec-fetch-site") or "").strip().lower()
    if sec_fetch_site in {"cross-site", "same-site"}:
        raise HTTPException(status_code=403, detail=f"拒绝跨源请求（Sec-Fetch-Site: {sec_fetch_site}）")
    expected_port = extract_host_header_port(host_header)
    if expected_port is None:
        cfg = getattr(conn.app.state, "config", None)
        if cfg is not None:
            expected_port = int(cfg.server.port)
        else:
            expected_port = 443 if conn.url.scheme in {"https", "wss"} else 80
    origin = conn.headers.get("origin")
    if conn.scope.get("type") == "websocket" and (origin is None or origin.strip() == ""):
        raise HTTPException(status_code=403, detail="WebSocket 握手必须携带合法的本机回环 Origin 头")
    if not is_loopback_origin(origin, expected_port=expected_port):
        raise HTTPException(status_code=403, detail="非法 Origin 请求头，禁止跨源或跨端口调用板端管控接口")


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
    collector: TelemetryCollector | None = None,
    board_manager: BoardSSHManager | None = None,
    mirror_hub: BoardMirrorHub | None = None,
) -> FastAPI:
    """构建 Pinea Deck FastAPI 应用实例。"""
    cfg = config or load_config()
    owns_collector = collector is None
    telemetry_collector = collector or TelemetryCollector(cfg.telemetry)
    manager = board_manager or BoardSSHManager(cfg)
    hub = mirror_hub or BoardMirrorHub(cfg, manager)

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        if owns_collector:
            telemetry_collector.start()
        try:
            yield
        finally:
            await hub.shutdown()
            if owns_collector:
                telemetry_collector.stop()

    app = FastAPI(title="Pinea Deck", version="0.1.0", lifespan=lifespan)
    app.state.config = cfg
    app.state.collector = telemetry_collector
    app.state.board_manager = manager
    app.state.mirror_hub = hub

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

    @app.api_route("/api/telemetry", methods=["GET", "POST"])
    def api_telemetry() -> JSONResponse:
        return JSONResponse(content=telemetry_collector.snapshot())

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
    def board_reset_apps_order(
        payload: Annotated[AppsOrderResetRequest | None, Body()] = None,
    ) -> dict[str, Any]:
        reload_launcher = payload.reload_launcher if payload is not None else True
        try:
            return manager.reset_apps_order(reload_launcher=reload_launcher)
        except Exception as exc:
            raise _translate_board_error(exc) from exc

    @board_router.post("/deploy/pinea_deck")
    def board_deploy_pinea_deck(
        payload: Annotated[DeployRequest | None, Body()] = None,
    ) -> dict[str, Any]:
        launch = payload.launch if payload is not None else True
        try:
            return manager.deploy_pinea_deck(launch=launch)
        except Exception as exc:
            raise _translate_board_error(exc) from exc

    @board_router.post("/deploy/external/{project_id}")
    def board_deploy_external(project_id: str) -> dict[str, Any]:
        try:
            return manager.run_external_deploy(project_id)
        except Exception as exc:
            raise _translate_board_error(exc) from exc

    @board_router.delete("/apps/{app_id}")
    def board_delete_app(app_id: str) -> dict[str, Any]:
        try:
            return manager.uninstall_custom_app(app_id)
        except Exception as exc:
            raise _translate_board_error(exc) from exc

    @board_router.post("/cleanup")
    def board_cleanup() -> dict[str, Any]:
        try:
            return manager.cleanup_all_custom_apps()
        except Exception as exc:
            raise _translate_board_error(exc) from exc

    @board_router.post("/power/{action}")
    def board_power(action: str) -> dict[str, Any]:
        try:
            return manager.power_action(action)
        except Exception as exc:
            raise _translate_board_error(exc) from exc

    @board_router.get("/mirror/snapshot")
    async def board_mirror_snapshot(quality: int = Query(default=80, ge=40, le=85)) -> Response:
        try:
            jpeg = await hub.capture_snapshot(quality=quality)
            return Response(
                content=jpeg,
                media_type="image/jpeg",
                headers={"Cache-Control": "no-store"},
            )
        except Exception as exc:
            raise _translate_board_error(exc) from exc

    @board_router.post("/input/touch")
    async def board_input_touch(payload: TouchInputRequest) -> dict[str, Any]:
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
    async def board_input_key(payload: KeyInputRequest) -> dict[str, Any]:
        try:
            return await hub.send_func_key(mode=payload.mode, hold_ms=payload.hold_ms)
        except Exception as exc:
            raise _translate_board_error(exc) from exc

    @app.websocket("/api/board/mirror/ws")
    async def board_mirror_ws(websocket: WebSocket) -> None:
        try:
            require_loopback(websocket)
        except HTTPException:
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
