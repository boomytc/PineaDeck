"""Pinea Deck Web 管理台模板、样式与前端脚本自检测试。"""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

from pinea_deck.config import AppConfig
from pinea_deck.server import create_app

PRODUCT_ROOT = Path(__file__).resolve().parents[1]
WEB_DIR = PRODUCT_ROOT / "src" / "pinea_deck" / "web"
INDEX_HTML = WEB_DIR / "templates" / "index.html"
STYLES_CSS = WEB_DIR / "static" / "styles.css"
APP_JS = WEB_DIR / "static" / "app.js"
QR_JS = WEB_DIR / "static" / "qr.js"


class _StubCollector:
    """隔离真实系统采样的轻量遥测替身。"""

    def start(self) -> None:
        return None

    def stop(self) -> None:
        return None

    def snapshot(self) -> dict[str, Any]:
        return {
            "host": "test-host",
            "platform": "Darwin",
            "timestamp": 1700000000.0,
            "cpu": {"percent": 18.5, "cores": [10.0, 20.0, 25.0, 19.0], "core_count": 4, "load": [0.8, 0.9, 1.0]},
            "mem": {
                "used": 8 * 1024**3,
                "total": 24 * 1024**3,
                "percent": 33.3,
                "swap_used": 0,
                "swap_total": 0,
                "swap_percent": 0.0,
            },
            "net": {
                "primary": "en0",
                "interfaces": {"en0": {"speed_rx": 10240, "speed_tx": 2048, "ip": "192.168.1.20"}},
            },
            "disk": {
                "mount": "/",
                "used": 200 * 1024**3,
                "free": 300 * 1024**3,
                "total": 500 * 1024**3,
                "percent": 40.0,
            },
            "battery": {"present": True, "percent": 82, "plugged": True},
            "temp": {"cpu": []},
            "gpu": [],
        }


class _StubBoardManager:
    """隔离 SSH 的板端管控替身。"""

    def get_status(self) -> dict[str, Any]:
        return {
            "online": True,
            "active_host": "10.79.64.1",
            "link_type": "usb",
            "error": "",
            "health": {
                "os_mem_used_mb": 192,
                "os_mem_avail_mb": 320,
                "os_mem_total_mb": 512,
                "cmm_used_mb": 64,
                "cmm_free_mb": 448,
                "cmm_total_mb": 512,
                "cpu_temp_c": 47.2,
                "disk_used": "4.0G",
                "disk_avail": "24.0G",
                "disk_total": "28.0G",
                "disk_percent": 14.3,
                "foreground_app": "pinea_deck",
                "busy_lock": {"exists": False, "pid": None, "alive": False},
            },
            "server_endpoints": {
                "usb": "http://10.79.64.100:8895/api/telemetry",
                "lan": "http://192.168.1.20:8895/api/telemetry",
            },
        }

    def list_apps(self) -> dict[str, Any]:
        return {
            "online": True,
            "active_host": "10.79.64.1",
            "foreground_app": "pinea_deck",
            "groups": {"custom": [], "modelbest": [], "sipeed": []},
            "external_projects": [],
        }


def _make_client() -> TestClient:
    app = create_app(
        config=AppConfig(product_root=PRODUCT_ROOT),
        collector=_StubCollector(),  # type: ignore[arg-type]
        board_manager=_StubBoardManager(),  # type: ignore[arg-type]
    )
    return TestClient(app)


def test_index_and_static_assets_served() -> None:
    with _make_client() as client:
        index_res = client.get("/")
        assert index_res.status_code == 200
        assert "text/html" in index_res.headers["content-type"]
        html = index_res.text
        assert "Pinea Deck" in html
        assert '<meta name="color-scheme" content="dark">' in html
        assert "data:image/svg+xml" in html
        assert 'href="/static/styles.css"' in html
        assert 'src="/static/vendor/lottie_light_canvas.min.js"' in html
        assert 'src="/static/qr.js"' in html
        assert 'src="/static/app.js"' in html
        assert html.index("/static/vendor/lottie_light_canvas.min.js") < html.index("/static/app.js")
        assert html.index("/static/qr.js") < html.index("/static/app.js")

        lottie_res = client.get("/static/vendor/lottie_light_canvas.min.js")
        assert lottie_res.status_code == 200
        assert "javascript" in lottie_res.headers["content-type"]

        css_res = client.get("/static/styles.css")
        assert css_res.status_code == 200
        assert "text/css" in css_res.headers["content-type"]
        assert "color-scheme: dark;" in css_res.text
        assert "#0D1017" in css_res.text
        assert "#171C26" in css_res.text
        assert "#262E3D" in css_res.text

        qr_res = client.get("/static/qr.js")
        assert qr_res.status_code == 200
        assert "javascript" in qr_res.headers["content-type"]
        assert "PineaQR" in qr_res.text
        assert "renderToCanvas" in qr_res.text

        js_res = client.get("/static/app.js")
        assert js_res.status_code == 200
        assert "javascript" in js_res.headers["content-type"]
        assert "/api/telemetry" in js_res.text


def test_html_contains_native_dialog_and_required_workbench_controls() -> None:
    html = INDEX_HTML.read_text(encoding="utf-8")

    # 原生 <dialog> 确认弹窗、配对码弹窗、快捷键弹窗及语义守卫
    assert '<dialog id="confirm-dialog"' in html
    assert '<dialog id="pairing-dialog"' in html
    assert '<dialog id="shortcut-dialog"' in html
    assert '<form method="dialog"' in html
    assert '<h2 id="confirm-title"' in html
    assert '<h1 id="confirm-title"' not in html
    assert 'value="cancel" autofocus' in html
    assert 'value="confirm"' in html
    assert 'role="dialog"' not in html
    assert "aria-modal" not in html

    # 顶栏电源、健康卡片、遥测预览、双栏 Command Deck、投屏微交互与三分组应用管理台核心元素
    required_ids = [
        "board-conn-badge",
        "btn-refresh",
        "btn-reboot",
        "btn-poweroff",
        "btn-open-pairing",
        "btn-open-shortcuts",
        "board-health-card",
        "board-fg-icon",
        "board-fg-app-text",
        "btn-stop-fg",
        "board-offline-banner",
        "btn-offline-retry",
        "board-cmm-bar",
        "board-busy-badge",
        "telemetry-card",
        "tele-cpu-cores",
        "endpoint-usb",
        "endpoint-lan",
        "command-deck",
        "btn-deploy-deck",
        "external-projects-bar",
        "btn-cleanup-custom",
        "tab-custom",
        "tab-modelbest",
        "tab-sipeed",
        "tab-desktop",
        "desktop-dirty-dot",
        "panel-custom",
        "panel-modelbest",
        "panel-sipeed",
        "panel-desktop",
        "desktop-drift-banner",
        "btn-desktop-reapply",
        "desktop-order-toolbar",
        "desktop-order-status",
        "btn-desktop-pin-custom",
        "btn-desktop-discard",
        "btn-desktop-reset",
        "btn-desktop-save",
        "grid-desktop",
        "app-search-input",
        "btn-search-clear",
        "log-drawer",
        "toast-region",
        "mirror-section",
        "mirror-panel-body",
        "mirror-stage-wrap",
        "mirror-canvas",
        "mirror-fx-canvas",
        "mirror-switch-banner",
        "btn-mirror-toggle",
        "btn-mirror-snapshot",
        "btn-mirror-zoom-1x",
        "btn-mirror-zoom-15x",
        "btn-mirror-fullscreen",
        "btn-mirror-home",
        "chk-mirror-auto-open",
        "btn-func-short",
        "btn-func-long",
        "pairing-dialog",
        "pairing-qr-canvas",
        "btn-pairing-usb",
        "btn-pairing-lan",
        "shortcut-dialog",
    ]
    for element_id in required_ids:
        assert f'id="{element_id}"' in html, f"页面缺少必要元素 id={element_id}"

    # 默认激活自建应用分组，其余分组面板与远程屏幕默认隐藏（零常驻开销）
    assert re.search(r'id="tab-custom"[^>]*aria-selected="true"', html)
    assert re.search(r'id="panel-modelbest"[^>]*hidden', html)
    assert re.search(r'id="panel-sipeed"[^>]*hidden', html)
    assert re.search(r'id="panel-desktop"[^>]*hidden', html)
    assert re.search(r'id="mirror-panel-body"[^>]*hidden', html)

    # 禁止外部 CDN 资源链接（独立离线可用）
    assert not re.search(r'<(?:script|link)[^>]+(?:src|href)=["\']https?://', html, re.IGNORECASE)


def test_app_js_zero_dangerous_dom_sinks_and_full_api_contract() -> None:
    js = APP_JS.read_text(encoding="utf-8")
    qr_js = QR_JS.read_text(encoding="utf-8")

    # 严格禁止不安全 HTML 字符串注入和动态代码执行（覆盖 app.js 与 qr.js）
    forbidden_sinks = [
        "innerHTML",
        "outerHTML",
        "insertAdjacentHTML",
        "document.write",
        "eval(",
        "new Function",
    ]
    for asset_name, script_text in (("app.js", js), ("qr.js", qr_js)):
        for sink in forbidden_sinks:
            assert sink not in script_text, f"{asset_name} 不允许使用危险注入/执行接口: {sink}"

    assert "PineaQR" in qr_js
    assert "renderToCanvas" in qr_js
    assert "textContent" in js
    assert "document.createElement" in js

    # 验证与后端 REST API 契约对齐
    required_endpoints = [
        "/api/telemetry",
        "/api/board/status",
        "/api/board/apps",
        "/api/board/apps/stop",
        "/api/board/apps/order",
        "/api/board/apps/order/reset",
        "/api/board/deploy/pinea_deck",
        "/api/board/deploy/external/",
        "/api/board/cleanup",
        "/api/board/power/",
        "/api/board/mirror/ws",
        "/api/board/mirror/snapshot",
        "/api/board/input/key",
    ]
    for endpoint in required_endpoints:
        assert endpoint in js, f"app.js 缺少后端接口对接: {endpoint}"

    # 仅 removable === true 的自建应用允许卸载，其余显示只读保护
    assert "app.removable === true" in js
    assert "只读保护" in js
    # 高风险操作必须经由原生 <dialog> 二次确认
    assert js.count("requestConfirmation(") >= 3
    assert "dialog.showModal()" in js

    # 回归防线：replaceChildren(frag) 会清空 frag，必须检查 bar.childElementCount
    assert "bar.hidden = bar.childElementCount === 0;" in js
    assert "frag.childElementCount" not in js

    # 回归防线：GPU 摘要兼容 telemetry.py 的 util_percent / mem_used_mb / mem_total_mb / temp_c
    for field in ("util_percent", "mem_used_mb", "mem_total_mb", "temp_c"):
        assert field in js, f"app.js 缺少 telemetry GPU 字段支持: {field}"

    # 回归防线：板端状态轮询在 offline->online、foreground_app 变化或应用列表停留在离线态时自动刷新
    assert "syncAppsOnChange" in js
    assert "appsStaleOffline" in js
    assert "await refreshBoardApps();" in js

    # 交互体验关键契约：双向闭环、触控叠层、两段长按与离线配对码
    for marker in (
        "waitForForegroundConvergence",
        "mirror-fx-canvas",
        "PineaQR",
        "is-mirror-open",
        "is-mirror-zoomed",
        "is-armed",
        "is-holding",
        "desktop-fold-divider",
        "desktop_index",
    ):
        assert marker in js, f"app.js 缺少交互升级关键标识: {marker}"


def test_styles_css_dialog_scroll_containment_and_closed_state_safety() -> None:
    css = STYLES_CSS.read_text(encoding="utf-8")
    assert "[hidden]" in css
    assert "display: none !important;" in css
    assert "dialog:modal" in css
    assert "dialog::backdrop" in css
    assert "overscroll-behavior: contain;" in css
    assert ".confirm-dialog[open]" in css
    assert "prefers-reduced-motion: reduce" in css


def test_web_assets_contain_zero_host_repo_or_sibling_identifiers() -> None:
    forbidden_tokens = [
        "".join(["Auto", "Model"]),
        "".join(["AUTO", "MODEL", "_"]),
        "".join(["Light", "TTS"]),
        "".join(["Light", "ASR"]),
        "".join(["products/", "pinea_deck"]),
        "".join(["/Users", "/"]),
        "".join(["pine_", "memory"]),
        "".join(["audio_", "studio"]),
    ]

    for asset_path in (INDEX_HTML, STYLES_CSS, APP_JS, QR_JS):
        content = asset_path.read_text(encoding="utf-8")
        for token in forbidden_tokens:
            assert token not in content, f"{asset_path.name} 包含禁止标识: {token}"
