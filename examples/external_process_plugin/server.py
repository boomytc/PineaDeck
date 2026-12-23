"""PineaDeck 外部托管进程插件最小示范（纯 Python 标准库，零外部依赖）。

特性：
- 仅监听 127.0.0.1 回环地址，提供 `/health` JSON 健康探活与 `/` 极简状态页；
- 读取宿主自动注入的 `PINEA_PLUGIN_ID` 环境变量，并向 stdout 实时输出运行日志；
- 响应 SIGTERM / SIGINT 以及 stdin EOF（兼容 Windows 宿主关流停机），实现跨平台优雅退出。
"""

from __future__ import annotations

import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import html
import json
import os
import signal
import sys
import threading
import time
from typing import Any

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 9105
POLL_TIMEOUT_S = 0.25


class DemoHttpServer(ThreadingHTTPServer):
    """支持地址快速复用的回环 HTTP 服务。"""

    allow_reuse_address = True
    daemon_threads = True

    def __init__(
        self,
        server_address: tuple[str, int],
        *,
        plugin_id: str,
        greeting: str,
        started_monotonic: float,
    ) -> None:
        super().__init__(server_address, DemoRequestHandler)
        self.plugin_id = plugin_id
        self.greeting = greeting
        self.started_monotonic = started_monotonic
        self.timeout = POLL_TIMEOUT_S


class DemoRequestHandler(BaseHTTPRequestHandler):
    """处理 `/health` 探活与 `/` 外部 Web 状态页请求。"""

    server: DemoHttpServer

    def do_GET(self) -> None:
        if self.path == "/health":
            payload = {
                "ok": True,
                "plugin_id": self.server.plugin_id,
                "pid": os.getpid(),
                "uptime_s": round(time.monotonic() - self.server.started_monotonic, 1),
                "greeting": self.server.greeting,
            }
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self._write_response(200, "application/json; charset=utf-8", body)
            return

        if self.path in ("/", "/index.html"):
            uptime_s = round(time.monotonic() - self.server.started_monotonic, 1)
            safe_id = html.escape(self.server.plugin_id)
            safe_greeting = html.escape(self.server.greeting)
            page = (
                "<!doctype html><html lang='zh-CN'><head><meta charset='utf-8'>"
                "<meta name='viewport' content='width=device-width,initial-scale=1'>"
                f"<title>{safe_id}</title>"
                "<style>"
                ":root{color-scheme:dark light;font-family:system-ui,-apple-system,sans-serif}"
                "body{margin:0;padding:24px;line-height:1.6}"
                ".card{max-width:520px;padding:18px 20px;border-radius:12px;border:1px solid #8884}"
                "code{font-family:ui-monospace,Menlo,Consolas,monospace}"
                "</style></head><body><main class='card'>"
                f"<h2>{safe_id}</h2>"
                f"<p>{safe_greeting}</p>"
                f"<p>PID: <code>{os.getpid()}</code> · 运行时长: <code>{uptime_s}s</code></p>"
                "<p>健康检查端点: <a href='/health'><code>/health</code></a></p>"
                "</main></body></html>"
            ).encode("utf-8")
            self._write_response(200, "text/html; charset=utf-8", page)
            return

        body = json.dumps({"error": "not_found"}).encode("utf-8")
        self._write_response(404, "application/json; charset=utf-8", body)

    def log_message(self, format: str, *args: Any) -> None:
        # 抑制每 5 秒健康检查刷屏，关键生命周期由主循环统一打印
        return

    def _write_response(self, status: int, content_type: str, body: bytes) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)


def _watch_stdin_eof(stop_event: threading.Event) -> None:
    """监听宿主关闭 stdin 管道（Windows 优雅停机与父进程异常退出兜底）。"""
    try:
        if sys.stdin is not None and not sys.stdin.isatty():
            sys.stdin.read()
            stop_event.set()
    except OSError:
        stop_event.set()


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="PineaDeck 外部托管进程插件示范服务")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help="本机回环监听端口")
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    plugin_id = os.environ.get("PINEA_PLUGIN_ID", "external_demo")
    greeting = os.environ.get("APP_GREETING", "Hello from PineaDeck external process")
    stop_event = threading.Event()

    def _handle_stop(_signum: int, _frame: Any) -> None:
        stop_event.set()

    signal.signal(signal.SIGINT, _handle_stop)
    if hasattr(signal, "SIGTERM"):
        signal.signal(signal.SIGTERM, _handle_stop)

    stdin_watcher = threading.Thread(target=_watch_stdin_eof, args=(stop_event,), daemon=True)
    stdin_watcher.start()

    server = DemoHttpServer(
        (DEFAULT_HOST, args.port),
        plugin_id=plugin_id,
        greeting=greeting,
        started_monotonic=time.monotonic(),
    )
    print(
        f"[{plugin_id}] 外部示范服务已启动: http://{DEFAULT_HOST}:{args.port} (pid={os.getpid()})",
        flush=True,
    )

    try:
        while not stop_event.is_set():
            server.handle_request()
    finally:
        server.server_close()
        print(f"[{plugin_id}] 收到停机信号，服务已优雅退出", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
