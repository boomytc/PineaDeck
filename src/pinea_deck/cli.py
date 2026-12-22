"""Pinea Deck 命令行入口。"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys

import uvicorn

from pinea_deck.config import load_config
from pinea_deck.core.board_ssh import BoardError, BoardSSHManager
from pinea_deck.core.plugin_host import PluginHost
from pinea_deck.server import create_app


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="pinea-deck",
        description="Pinea Deck 松果 CAM 原生插件平台与设备工作台",
    )
    parser.add_argument(
        "--config",
        type=Path,
        default=None,
        help="额外本地 YAML 覆盖配置文件路径",
    )

    subparsers = parser.add_subparsers(dest="command", required=True)

    serve_parser = subparsers.add_parser("serve", help="启动基座与插件 FastAPI 服务")
    serve_parser.add_argument("--host", default=None, help="监听地址（默认读取配置）")
    serve_parser.add_argument("--port", type=int, default=None, help="监听端口（默认读取配置）")

    status_parser = subparsers.add_parser("status", help="查看松果 CAM 连接与健康状态")
    status_parser.add_argument("--json", action="store_true", dest="as_json", help="以 JSON 格式输出")

    plugins_parser = subparsers.add_parser("plugins", help="管理与部署板端原生插件")
    plugins_sub = plugins_parser.add_subparsers(dest="plugins_command", required=True)
    plugins_sub.add_parser("list", help="列出全部已发现插件")
    deploy_parser = plugins_sub.add_parser("deploy", help="打包并原子部署指定插件至松果 CAM")
    deploy_parser.add_argument("plugin_id", help="插件 ID（如 sys_monitor）")
    deploy_parser.add_argument("--no-launch", action="store_true", help="仅部署不自动拉起应用")

    launch_parser = subparsers.add_parser("launch", help="拉起指定板端应用")
    launch_parser.add_argument("app_id", help="板端应用 ID（如 sys_monitor）")

    cleanup_parser = subparsers.add_parser("cleanup", help="批量卸载全部自建应用（归还前一键复原）")
    cleanup_parser.add_argument("--yes", action="store_true", help="跳过交互确认直接清理")

    return parser


def _cmd_serve(args: argparse.Namespace) -> int:
    cfg = load_config(local_override_path=args.config)
    if args.host:
        cfg.server.host = args.host
    if args.port is not None:
        cfg.server.port = args.port
    app = create_app(config=cfg)
    uvicorn.run(app, host=cfg.server.host, port=cfg.server.port, proxy_headers=False)
    return 0


def _cmd_status(args: argparse.Namespace) -> int:
    cfg = load_config(local_override_path=args.config)
    manager = BoardSSHManager(cfg)
    status = manager.get_status()
    if args.as_json:
        print(json.dumps(status, ensure_ascii=False, indent=2))
        return 0 if status["online"] else 1

    if not status["online"]:
        print(f"板端状态: 离线 ({status['error']})")
        return 1

    health = status["health"]
    print(f"板端状态: 在线 [{status['link_type']}] {status['active_host']}")
    print(
        f"OS 内存: {health['os_mem_used_mb']} / {health['os_mem_total_mb']} MB"
        f" (可用 {health['os_mem_avail_mb']} MB)"
    )
    print(
        f"CMM 显存池: {health['cmm_used_mb']} / {health['cmm_total_mb']} MB"
        f" (剩余 {health['cmm_free_mb']} MB)"
    )
    temp_str = f"{health['cpu_temp_c']} °C" if health["cpu_temp_c"] is not None else "N/A"
    print(f"芯片温度: {temp_str} | 磁盘: {health['disk_used']} / {health['disk_total']} ({health['disk_percent']}%)")
    print(f"前台应用: {health['foreground_app'] or '(无)'}")
    return 0


def _cmd_plugins(args: argparse.Namespace) -> int:
    cfg = load_config(local_override_path=args.config)
    manager = BoardSSHManager(cfg)
    host = PluginHost(cfg, manager)
    if args.plugins_command == "list":
        for item in host.list_plugins():
            print(f"- {item['id']} ({item['name']} v{item['version']}) [{item['source']}/{item['kind']}]")
            if item["description"]:
                print(f"  {item['description']}")
        return 0
    if args.plugins_command == "deploy":
        result = host.deploy_plugin(args.plugin_id, launch=not args.no_launch)
        print(result["message"])
        if result.get("endpoint_url"):
            print(f"板端采集端点: {result['endpoint_url']}")
        return 0
    return 1


def _cmd_launch(args: argparse.Namespace) -> int:
    cfg = load_config(local_override_path=args.config)
    manager = BoardSSHManager(cfg)
    result = manager.launch_app(args.app_id)
    print(result["message"])
    return 0


def _cmd_cleanup(args: argparse.Namespace) -> int:
    cfg = load_config(local_override_path=args.config)
    manager = BoardSSHManager(cfg)
    if not args.yes:
        apps = manager.list_apps()
        if not apps["online"]:
            print(f"板端离线: {apps.get('error', '')}", file=sys.stderr)
            return 1
        custom_ids = [item["id"] for item in apps["groups"]["custom"] if item["removable"]]
        if not custom_ids:
            print("当前没有需要清理的自建应用。")
            return 0
        answer = input(f"确认卸载全部 {len(custom_ids)} 个自建应用 ({', '.join(custom_ids)})? [y/N]: ").strip().lower()
        if answer not in {"y", "yes"}:
            print("已取消清理。")
            return 0
    result = manager.cleanup_all_custom_apps()
    print(result["message"])
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        if args.command == "serve":
            return _cmd_serve(args)
        if args.command == "status":
            return _cmd_status(args)
        if args.command == "plugins":
            return _cmd_plugins(args)
        if args.command == "launch":
            return _cmd_launch(args)
        if args.command == "cleanup":
            return _cmd_cleanup(args)
        parser.error(f"未知命令: {args.command}")
    except (BoardError, PermissionError, ValueError, FileNotFoundError, KeyError) as exc:
        print(f"错误: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
