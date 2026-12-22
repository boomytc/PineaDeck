"""sys_monitor Host 端插件入口：暴露 /api/plugins/sys_monitor/telemetry 与工作台摘要。"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter
from fastapi.responses import JSONResponse

from .collector import CollectorSettings, TelemetryCollector


def _fmt_speed(bps: float) -> str:
    val = max(0.0, float(bps))
    if val < 1024:
        return f"{int(round(val))} B/s"
    kb = val / 1024.0
    if kb < 1024:
        return f"{kb:.1f} KB/s" if kb < 100 else f"{kb:.0f} KB/s"
    return f"{kb / 1024.0:.1f} MB/s"


def _fmt_gb(num_bytes: float) -> str:
    return f"{max(0.0, float(num_bytes)) / (1024.0 ** 3):.1f} GB"


class SysMonitorHostPlugin:
    """系统监控副屏 Host 端插件实现。"""

    def __init__(self, ctx: Any) -> None:
        self._ctx = ctx
        self._collector = TelemetryCollector(CollectorSettings.from_dict(ctx.settings))

    @property
    def collector(self) -> TelemetryCollector:
        return self._collector

    def mount(self, router: APIRouter) -> None:
        @router.api_route("/telemetry", methods=["GET", "POST"])
        def get_telemetry() -> JSONResponse:
            return JSONResponse(content=self._collector.snapshot())

    def start(self) -> None:
        self._collector.start()

    def stop(self) -> None:
        self._collector.stop()

    def on_settings_changed(self, settings: dict[str, Any]) -> None:
        self._collector.update_settings(CollectorSettings.from_dict(settings))

    def get_summary(self) -> dict[str, Any]:
        snap = self._collector.snapshot()
        cpu = snap["cpu"]
        mem = snap["mem"]
        net = snap["net"]
        disk = snap["disk"]
        primary = net.get("primary") or ""
        nic_info = (net.get("interfaces") or {}).get(primary) or {}
        rx = int(nic_info.get("speed_rx", 0))
        tx = int(nic_info.get("speed_tx", 0))

        chips = [
            {"label": "CPU", "value": f"{cpu['percent']:.1f}%", "tone": _tone(cpu["percent"])},
            {"label": "内存", "value": f"{mem['percent']:.1f}%", "tone": _tone(mem["percent"])},
            {"label": "网络", "value": f"↓ {_fmt_speed(rx)} / ↑ {_fmt_speed(tx)}", "tone": "neutral"},
            {"label": "磁盘", "value": f"{_fmt_gb(disk['free'])} 可用", "tone": _tone(disk["percent"])},
        ]
        return {
            "title": snap["host"],
            "subtitle": snap["platform"],
            "chips": chips,
            "telemetry": snap,
        }


def _tone(percent: float) -> str:
    if percent >= 85.0:
        return "danger"
    if percent >= 60.0:
        return "warn"
    return "ok"


def create_plugin(ctx: Any) -> SysMonitorHostPlugin:
    return SysMonitorHostPlugin(ctx)
