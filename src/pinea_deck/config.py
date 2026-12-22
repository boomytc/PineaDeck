"""配置加载与环境变量覆盖模块。"""

from __future__ import annotations

import os
import shlex
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import yaml

DEFAULT_IGNORED_NIC_PREFIXES = (
    "lo",
    "utun",
    "awdl",
    "llw",
    "bridge",
    "anpi",
    "gif",
    "stf",
    "ap",
    "nan",
    "veth",
    "docker",
    "br-",
    "vmnet",
    "vmware",
)
DEFAULT_IGNORED_IP_PREFIXES = ("127.", "169.254.", "10.79.64.", "10.79.63.")
DEFAULT_PREFERRED_NIC_PREFIXES = ("en", "eth", "wlan", "wl")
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
class TelemetryConfig:
    interval_s: float = 1.0
    host_label: str = ""
    ignored_nic_prefixes: list[str] = field(default_factory=lambda: list(DEFAULT_IGNORED_NIC_PREFIXES))
    ignored_ip_prefixes: list[str] = field(default_factory=lambda: list(DEFAULT_IGNORED_IP_PREFIXES))
    preferred_nic_prefixes: list[str] = field(default_factory=lambda: list(DEFAULT_PREFERRED_NIC_PREFIXES))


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
class ExternalProjectConfig:
    id: str
    name: str
    description: str = ""
    cwd: str = ""
    command: list[str] = field(default_factory=list)
    timeout_s: int = 120

    def resolved_cwd(self) -> Path | None:
        if not self.cwd.strip():
            return None
        return Path(self.cwd).expanduser()

    def is_available(self) -> bool:
        cwd_path = self.resolved_cwd()
        return bool(cwd_path is not None and cwd_path.is_dir() and self.command)


@dataclass
class MirrorConfig:
    default_fps: int = 10
    default_quality: int = 75
    max_viewers: int = 4
    idle_stop_delay_s: float = 3.0
    touch_watchdog_s: float = 10.0
    min_tap_ms: int = 50


@dataclass
class AppConfig:
    server: ServerConfig = field(default_factory=ServerConfig)
    telemetry: TelemetryConfig = field(default_factory=TelemetryConfig)
    board: BoardConfig = field(default_factory=BoardConfig)
    mirror: MirrorConfig = field(default_factory=MirrorConfig)
    external_projects: list[ExternalProjectConfig] = field(default_factory=list)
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
    """按层级浅合并字典，非字典字段（列表与标量）直接由覆盖值替换。"""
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
        items = [part.strip() for part in value.split(",") if part.strip()]
        return items
    if isinstance(value, list):
        return [str(item).strip() for item in value if str(item).strip()]
    return list(fallback)


def _parse_external_projects(raw_items: Any) -> list[ExternalProjectConfig]:
    if not isinstance(raw_items, list):
        return []
    projects: list[ExternalProjectConfig] = []
    for entry in raw_items:
        if not isinstance(entry, dict):
            continue
        proj_id = str(entry.get("id", "")).strip()
        if not proj_id:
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
        projects.append(
            ExternalProjectConfig(
                id=proj_id,
                name=name,
                description=description,
                cwd=cwd,
                command=command,
                timeout_s=timeout_s,
            )
        )
    return projects


def _apply_env_overrides(cfg: AppConfig) -> AppConfig:
    env = os.environ
    if host := env.get("PINEA_DECK_HOST", "").strip():
        cfg.server.host = host
    if port_raw := env.get("PINEA_DECK_PORT", "").strip():
        try:
            cfg.server.port = int(port_raw)
        except ValueError as exc:
            raise ValueError(f"无效环境变量 PINEA_DECK_PORT: {port_raw!r}") from exc
    if interval_raw := env.get("PINEA_DECK_TELEMETRY_INTERVAL", "").strip():
        try:
            cfg.telemetry.interval_s = max(0.2, float(interval_raw))
        except ValueError as exc:
            raise ValueError(f"无效环境变量 PINEA_DECK_TELEMETRY_INTERVAL: {interval_raw!r}") from exc
    if host_label := env.get("PINEA_DECK_HOST_LABEL", "").strip():
        cfg.telemetry.host_label = host_label
    if hosts_raw := env.get("PINEA_DECK_BOARD_HOSTS", "").strip():
        parsed_hosts = [item.strip() for item in hosts_raw.split(",") if item.strip()]
        if parsed_hosts:
            cfg.board.hosts = parsed_hosts
    if board_port_raw := env.get("PINEA_DECK_BOARD_PORT", "").strip():
        try:
            parsed_port = int(board_port_raw)
        except ValueError as exc:
            raise ValueError(f"无效环境变量 PINEA_DECK_BOARD_PORT: {board_port_raw!r}") from exc
        if not (1 <= parsed_port <= 65535):
            raise ValueError(f"环境变量 PINEA_DECK_BOARD_PORT 超出合法范围 (1-65535): {parsed_port}")
        cfg.board.port = parsed_port
    if board_user := env.get("PINEA_DECK_BOARD_USER", "").strip():
        cfg.board.user = board_user
    if ssh_key_path := env.get("PINEA_DECK_SSH_KEY_PATH", "").strip():
        cfg.board.ssh_key_path = ssh_key_path
    if timeout_raw := env.get("PINEA_DECK_CONNECT_TIMEOUT", "").strip():
        try:
            cfg.board.connect_timeout_s = max(1, int(timeout_raw))
        except ValueError as exc:
            raise ValueError(f"无效环境变量 PINEA_DECK_CONNECT_TIMEOUT: {timeout_raw!r}") from exc
    return cfg


def load_config(
    product_root: Path | None = None,
    local_override_path: Path | None = None,
) -> AppConfig:
    """加载 config.yaml、合并 config.local.yaml，并应用 PINEA_DECK_* 环境变量覆盖。"""
    root = (product_root or get_product_root()).resolve()
    merged = _load_yaml_dict(root / "config.yaml")

    default_local = root / "config.local.yaml"
    if default_local.is_file():
        merged = _merge_config_dict(merged, _load_yaml_dict(default_local))

    env_cfg_path = os.environ.get("PINEA_DECK_CONFIG", "").strip()
    if env_cfg_path:
        extra_path = Path(env_cfg_path).expanduser()
        if not extra_path.is_file():
            raise FileNotFoundError(f"PINEA_DECK_CONFIG 指定的配置文件不存在: {extra_path}")
        merged = _merge_config_dict(merged, _load_yaml_dict(extra_path))

    if local_override_path is not None:
        if not local_override_path.is_file():
            raise FileNotFoundError(f"指定的本地覆盖配置文件不存在: {local_override_path}")
        merged = _merge_config_dict(merged, _load_yaml_dict(local_override_path))

    server_raw = merged.get("server") if isinstance(merged.get("server"), dict) else {}
    telemetry_raw = merged.get("telemetry") if isinstance(merged.get("telemetry"), dict) else {}
    board_raw = merged.get("board") if isinstance(merged.get("board"), dict) else {}
    mirror_raw = merged.get("mirror") if isinstance(merged.get("mirror"), dict) else {}

    server_cfg = ServerConfig(
        host=str(server_raw.get("host", "0.0.0.0")).strip() or "0.0.0.0",
        port=int(server_raw.get("port", 8895)),
    )
    telemetry_cfg = TelemetryConfig(
        interval_s=max(0.2, float(telemetry_raw.get("interval_s", 1.0))),
        host_label=str(telemetry_raw.get("host_label", "")).strip(),
        ignored_nic_prefixes=_as_str_list(
            telemetry_raw.get("ignored_nic_prefixes"), list(DEFAULT_IGNORED_NIC_PREFIXES)
        ),
        ignored_ip_prefixes=_as_str_list(
            telemetry_raw.get("ignored_ip_prefixes"), list(DEFAULT_IGNORED_IP_PREFIXES)
        ),
        preferred_nic_prefixes=_as_str_list(
            telemetry_raw.get("preferred_nic_prefixes"), list(DEFAULT_PREFERRED_NIC_PREFIXES)
        ),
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
        telemetry=telemetry_cfg,
        board=board_cfg,
        mirror=mirror_cfg,
        external_projects=_parse_external_projects(merged.get("external_projects")),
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
