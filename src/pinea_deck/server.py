"""单进程 FastAPI 遥测与本机板端管控服务。"""

from __future__ import annotations

import ipaddress
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated, Any
from urllib.parse import urlparse

from fastapi import APIRouter, Body, Depends, FastAPI, HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates
from pydantic import BaseModel

from pinea_deck.board_ssh import BoardCommandError, BoardConnectionError, BoardSSHManager
from pinea_deck.config import AppConfig, load_config
from pinea_deck.telemetry import TelemetryCollector

ALLOWED_LOOPBACK_HOSTNAMES = frozenset({"127.0.0.1", "localhost", "::1"})
WEB_DIR = Path(__file__).resolve().parent / "web"


class DeployRequest(BaseModel):
    launch: bool = True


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


def require_loopback(request: Request) -> None:
    """板端管控接口安全门禁：强制客户端 IP、Host 头、Sec-Fetch-Site 与 Origin 源端口均为本机回环同端口。"""
    client_host = request.client.host if request.client is not None else None
    if not is_loopback_ip(client_host):
        raise HTTPException(status_code=403, detail="板端管控接口仅允许本机回环访问")
    host_header = request.headers.get("host")
    if not is_loopback_host_header(host_header):
        raise HTTPException(status_code=403, detail="非法 Host 请求头，仅允许本机回环域名或 IP")
    sec_fetch_site = (request.headers.get("sec-fetch-site") or "").strip().lower()
    if sec_fetch_site in {"cross-site", "same-site"}:
        raise HTTPException(status_code=403, detail=f"拒绝跨源请求（Sec-Fetch-Site: {sec_fetch_site}）")
    expected_port = extract_host_header_port(host_header)
    if expected_port is None:
        cfg = getattr(request.app.state, "config", None)
        if cfg is not None:
            expected_port = int(cfg.server.port)
        else:
            expected_port = 443 if request.url.scheme == "https" else 80
    if not is_loopback_origin(request.headers.get("origin"), expected_port=expected_port):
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
) -> FastAPI:
    """构建 Pinea Deck FastAPI 应用实例。"""
    cfg = config or load_config()
    owns_collector = collector is None
    telemetry_collector = collector or TelemetryCollector(cfg.telemetry)
    manager = board_manager or BoardSSHManager(cfg)

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        if owns_collector:
            telemetry_collector.start()
        try:
            yield
        finally:
            if owns_collector:
                telemetry_collector.stop()

    app = FastAPI(title="Pinea Deck", version="0.1.0", lifespan=lifespan)
    app.state.config = cfg
    app.state.collector = telemetry_collector
    app.state.board_manager = manager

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

    @board_router.get("/apps")
    def board_apps() -> dict[str, Any]:
        try:
            return manager.list_apps()
        except Exception as exc:
            raise _translate_board_error(exc) from exc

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

    app.include_router(board_router)
    return app
