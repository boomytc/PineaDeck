"""Pinea Deck 基座配置加载、环境变量覆盖与本地原子持久化。"""

from __future__ import annotations

from dataclasses import dataclass, field
import os
from pathlib import Path
import shlex
from typing import Any

import yaml

DEFAULT_PREINSTALLED_AUTHORS = ("Sipeed", "Sipeed Ltd", "ModelBest", "neucrack")
DEFAULT_PROTECTED_APP_IDS = (
    "launcher",
    "settings",
    "app_store",
    "camera",
    "gallery",
    "find_blobs",
    "detector",
    "classifier",
    "face_detector",
    "pose_detector",
    "yolo11",
    "yolov8",
    "yolov5",
    "ocr",
    "qrcode",
    "speech",
    "usb_cam",
    "rtmp",
    "rtsp",
    "terminal",
    "file_manager",
    "wifi",
    "modelbest",
    "minicpm",
    "pc_monitor",
)


@dataclass
class ServerConfig:
    host: str = "0.0.0.0"
    port: int = 8895


@dataclass
class BoardConfig:
    hosts: list[str] = field(default_factory=lambda: ["10.79.64.1"])
    port: int = 22
    user: str = "root"
    auth_mode: str = "key"
    ssh_key_path: str = ""
    password: str = ""
    connect_timeout_s: int = 4
    apps_dir: str = "/maixapp/apps"
    preinstalled_authors: list[str] = field(default_factory=lambda: list(DEFAULT_PREINSTALLED_AUTHORS))
    protected_app_ids: list[str] = field(default_factory=lambda: list(DEFAULT_PROTECTED_APP_IDS))


@dataclass
class MirrorConfig:
    default_fps: int = 10
    default_quality: int = 75
    max_viewers: int = 4
    idle_stop_delay_s: float = 3.0
    touch_watchdog_s: float = 10.0
    min_tap_ms: int = 50


@dataclass
class ExternalPluginConfig:
    """外部插件配置：支持指向含 plugin.yaml 的目录（path）或独立仓库部署命令（cwd + command）。"""

    id: str = ""
    name: str = ""
    description: str = ""
    path: str = ""
    cwd: str = ""
    command: list[str] = field(default_factory=list)
    timeout_s: int = 120

    def resolved_path(self) -> Path | None:
        if not self.path.strip():
            return None
        return Path(self.path).expanduser().resolve()

    def resolved_cwd(self) -> Path | None:
        if not self.cwd.strip():
            return None
        return Path(self.cwd).expanduser().resolve()

    def is_command_available(self) -> bool:
        cwd_path = self.resolved_cwd()
        return bool(cwd_path is not None and cwd_path.is_dir() and self.command)


@dataclass
class AppConfig:
    server: ServerConfig = field(default_factory=ServerConfig)
    board: BoardConfig = field(default_factory=BoardConfig)
    mirror: MirrorConfig = field(default_factory=MirrorConfig)
    external_plugins: list[ExternalPluginConfig] = field(default_factory=list)
    product_root: Path = field(default_factory=lambda: get_product_root())


def get_product_root() -> Path:
    """解析独立产品根目录（支持 PINEA_DECK_ROOT 环境变量覆盖）。"""
    env_root = os.environ.get("PINEA_DECK_ROOT", "").strip()
    if env_root:
        return Path(env_root).expanduser().resolve()
    return Path(__file__).resolve().parents[2]


def _load_yaml_dict(path: Path) -> dict[str, Any]:
    if not path.is_file():
        return {}
    raw = yaml.safe_load(path.read_text(encoding="utf-8"))
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise ValueError(f"配置文件顶层必须为字典映射: {path}")
    return raw


def _merge_config_dict(base: dict[str, Any], override: dict[str, Any]) -> dict[str, Any]:
    merged = dict(base)
    for key, value in override.items():
        existing = merged.get(key)
        if isinstance(existing, dict) and isinstance(value, dict):
            merged[key] = _merge_config_dict(existing, value)
        else:
            merged[key] = value
    return merged


def _as_str_list(value: Any, fallback: list[str]) -> list[str]:
    if value is None:
        return list(fallback)
    if isinstance(value, str):
        return [part.strip() for part in value.split(",") if part.strip()]
    if isinstance(value, list):
        return [str(item).strip() for item in value if str(item).strip()]
    return list(fallback)


def _parse_external_plugins(raw_items: Any) -> list[ExternalPluginConfig]:
    if not isinstance(raw_items, list):
        return []
    plugins: list[ExternalPluginConfig] = []
    for entry in raw_items:
        if isinstance(entry, str):
            cleaned = entry.strip()
            if cleaned:
                plugins.append(ExternalPluginConfig(path=cleaned))
            continue
        if not isinstance(entry, dict):
            continue
        plugin_path = str(entry.get("path", "")).strip()
        proj_id = str(entry.get("id", "")).strip()
        if not plugin_path and not proj_id:
            continue
        name = str(entry.get("name", proj_id)).strip() or proj_id
        description = str(entry.get("description", "")).strip()
        cwd = str(entry.get("cwd", "")).strip()
        raw_cmd = entry.get("command", [])
        if isinstance(raw_cmd, str):
            command = shlex.split(raw_cmd)
        elif isinstance(raw_cmd, list):
            command = [str(part) for part in raw_cmd if str(part)]
        else:
            command = []
        try:
            timeout_s = max(5, int(entry.get("timeout_s", 120)))
        except (TypeError, ValueError):
            timeout_s = 120
        plugins.append(
            ExternalPluginConfig(
                id=proj_id,
                name=name,
                description=description,
                path=plugin_path,
                cwd=cwd,
                command=command,
                timeout_s=timeout_s,
            )
        )
    return plugins


def _apply_env_overrides(cfg: AppConfig) -> AppConfig:
    env = os.environ
    if env.get("PINEA_DECK_HOST"):
        cfg.server.host = env["PINEA_DECK_HOST"].strip()
    if env.get("PINEA_DECK_PORT"):
        try:
            cfg.server.port = int(env["PINEA_DECK_PORT"].strip())
        except ValueError:
            pass
    if env.get("PINEA_DECK_BOARD_HOSTS"):
        hosts = _as_str_list(env["PINEA_DECK_BOARD_HOSTS"], cfg.board.hosts)
        if hosts:
            cfg.board.hosts = hosts
    if env.get("PINEA_DECK_BOARD_PORT"):
        try:
            port_val = int(env["PINEA_DECK_BOARD_PORT"].strip())
            if 1 <= port_val <= 65535:
                cfg.board.port = port_val
        except ValueError:
            pass
    if env.get("PINEA_DECK_BOARD_USER"):
        cfg.board.user = env["PINEA_DECK_BOARD_USER"].strip()
    if env.get("PINEA_DECK_SSH_KEY_PATH"):
        cfg.board.ssh_key_path = env["PINEA_DECK_SSH_KEY_PATH"].strip()
    if env.get("PINEA_DECK_CONNECT_TIMEOUT"):
        try:
            cfg.board.connect_timeout_s = max(1, int(env["PINEA_DECK_CONNECT_TIMEOUT"].strip()))
        except ValueError:
            pass
    return cfg


def load_config(
    product_root: Path | None = None,
    local_override_path: Path | None = None,
) -> AppConfig:
    """加载 config.yaml，合并 config.local.yaml 与 PINEA_DECK_* 环境变量覆盖。"""
    root = (product_root or get_product_root()).resolve()
    base_dict = _load_yaml_dict(root / "config.yaml")
    local_dict = _load_yaml_dict(root / "config.local.yaml")
    merged = _merge_config_dict(base_dict, local_dict)

    extra_env_path = os.environ.get("PINEA_DECK_CONFIG", "").strip()
    if extra_env_path:
        merged = _merge_config_dict(merged, _load_yaml_dict(Path(extra_env_path).expanduser()))
    if local_override_path is not None:
        merged = _merge_config_dict(merged, _load_yaml_dict(local_override_path.expanduser()))

    server_raw = merged.get("server") if isinstance(merged.get("server"), dict) else {}
    board_raw = merged.get("board") if isinstance(merged.get("board"), dict) else {}
    mirror_raw = merged.get("mirror") if isinstance(merged.get("mirror"), dict) else {}

    server_cfg = ServerConfig(
        host=str(server_raw.get("host", "0.0.0.0")).strip() or "0.0.0.0",
        port=int(server_raw.get("port", 8895)),
    )

    raw_port = int(board_raw.get("port", 22))
    clean_port = raw_port if 1 <= raw_port <= 65535 else 22
    raw_auth_mode = str(board_raw.get("auth_mode", "key")).strip().lower()
    clean_auth_mode = raw_auth_mode if raw_auth_mode in {"key", "password"} else "key"
    board_cfg = BoardConfig(
        hosts=_as_str_list(board_raw.get("hosts"), ["10.79.64.1"]),
        port=clean_port,
        user=str(board_raw.get("user", "root")).strip() or "root",
        auth_mode=clean_auth_mode,
        ssh_key_path=str(board_raw.get("ssh_key_path", "")).strip(),
        password="",
        connect_timeout_s=max(1, int(board_raw.get("connect_timeout_s", 4))),
        apps_dir=str(board_raw.get("apps_dir", "/maixapp/apps")).strip() or "/maixapp/apps",
        preinstalled_authors=_as_str_list(
            board_raw.get("preinstalled_authors"), list(DEFAULT_PREINSTALLED_AUTHORS)
        ),
        protected_app_ids=_as_str_list(
            board_raw.get("protected_app_ids"), list(DEFAULT_PROTECTED_APP_IDS)
        ),
    )

    mirror_cfg = MirrorConfig(
        default_fps=max(1, min(15, int(mirror_raw.get("default_fps", 10)))),
        default_quality=max(40, min(85, int(mirror_raw.get("default_quality", 75)))),
        max_viewers=max(1, min(8, int(mirror_raw.get("max_viewers", 4)))),
        idle_stop_delay_s=max(0.5, float(mirror_raw.get("idle_stop_delay_s", 3.0))),
        touch_watchdog_s=max(2.0, float(mirror_raw.get("touch_watchdog_s", 10.0))),
        min_tap_ms=max(20, min(500, int(mirror_raw.get("min_tap_ms", 50)))),
    )

    cfg = AppConfig(
        server=server_cfg,
        board=board_cfg,
        mirror=mirror_cfg,
        external_plugins=_parse_external_plugins(merged.get("external_plugins")),
        product_root=root,
    )
    return _apply_env_overrides(cfg)


def save_local_board_config(product_root: Path, board_cfg: BoardConfig) -> Path:
    """将板端非密连接参数原子写入 `config.local.yaml`（严禁落盘明文密码）。"""
    local_path = product_root.resolve() / "config.local.yaml"
    existing = _load_yaml_dict(local_path)
    board_section = dict(existing.get("board")) if isinstance(existing.get("board"), dict) else {}
    board_section["hosts"] = list(board_cfg.hosts)
    board_section["port"] = int(board_cfg.port)
    board_section["user"] = str(board_cfg.user)
    board_section["auth_mode"] = str(board_cfg.auth_mode)
    board_section["ssh_key_path"] = str(board_cfg.ssh_key_path)
    board_section.pop("password", None)
    existing["board"] = board_section

    tmp_path = local_path.with_suffix(".yaml.tmp")
    tmp_path.write_text(
        yaml.safe_dump(existing, allow_unicode=True, sort_keys=False),
        encoding="utf-8",
    )
    try:
        os.chmod(tmp_path, 0o600)
    except OSError:
        pass
    os.replace(tmp_path, local_path)
    return local_path
