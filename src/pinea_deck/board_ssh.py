"""板端 SSH 管控与部署模块（USB 优先 → Wi-Fi 自动回退）。"""

from __future__ import annotations

import configparser
import contextlib
import hashlib
import io
import ipaddress
import json
import os
import re
import shlex
import shutil
import stat
import subprocess
import tarfile
import tempfile
import threading
import time
from collections.abc import Iterable, Iterator
from pathlib import Path, PurePosixPath
from typing import Any

from pinea_deck.config import AppConfig, BoardConfig, ExternalProjectConfig, save_local_board_config
from pinea_deck.telemetry import USB_BOARD_IP_PREFIXES, detect_server_endpoints

APP_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")
MAIXAPP_PATH_RE = re.compile(r"/maixapp/apps/([A-Za-z0-9_.-]+)/")
SSH_USER_RE = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$")
HOSTNAME_RE = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$")
DEFAULT_USB_BOARD_HOST = "10.79.64.1"
VALID_AUTH_MODES = frozenset({"key", "password"})
IMMUTABLE_PROTECTED_APP_IDS = frozenset({"launcher", "settings", "app_store"})
IMMUTABLE_PROTECTED_AUTHOR_KEYWORDS = ("sipeed", "modelbest", "neucrack")
VALID_POWER_ACTIONS = frozenset({"poweroff", "reboot"})
BOARD_ARCHIVE_EXCLUDE_NAMES = frozenset({"__pycache__", ".DS_Store", "data"})
ICON_MEDIA_TYPES: dict[str, str] = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".json": "application/json; charset=utf-8",
}
MAX_ICON_FILE_BYTES = 2 * 1024 * 1024


class BoardError(RuntimeError):
    """板端管控通用异常基类。"""


class BoardConnectionError(BoardError):
    """板端 SSH 不可达或连接超时。"""


class BoardCommandError(BoardError):
    """板端远端命令执行失败。"""


def validate_app_id(app_id: str) -> str:
    """校验应用 ID 仅包含安全字符，杜绝路径穿越与命令注入。"""
    cleaned = app_id.strip()
    if not APP_ID_RE.fullmatch(cleaned):
        raise ValueError(f"非法应用 ID: {app_id!r}")
    return cleaned


def validate_board_host(raw_host: str) -> str:
    """校验板端 IP 或主机名，防止 SSH 选项与命令注入。"""
    cleaned = raw_host.strip()
    if not cleaned or cleaned.startswith("-") or any(ch.isspace() for ch in cleaned):
        raise ValueError(f"非法设备地址: {raw_host!r}")
    bare = cleaned[1:-1] if cleaned.startswith("[") and cleaned.endswith("]") else cleaned
    try:
        ipaddress.ip_address(bare)
        return bare
    except ValueError:
        pass
    if HOSTNAME_RE.fullmatch(cleaned):
        return cleaned
    raise ValueError(f"非法设备地址: {raw_host!r}")


def validate_board_port(raw_port: int) -> int:
    """校验 SSH 端口号位于 1–65535。"""
    try:
        port = int(raw_port)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"非法端口号: {raw_port!r}") from exc
    if not (1 <= port <= 65535):
        raise ValueError(f"端口号超出合法范围 (1-65535): {port}")
    return port


def validate_board_user(raw_user: str) -> str:
    """校验 SSH 账号名合法且不以 `-` 开头。"""
    cleaned = raw_user.strip()
    if not SSH_USER_RE.fullmatch(cleaned):
        raise ValueError(f"非法用户名: {raw_user!r}")
    return cleaned


def validate_auth_mode(raw_mode: str) -> str:
    """校验认证方式仅允许 `key` 或 `password`。"""
    cleaned = raw_mode.strip().lower()
    if cleaned not in VALID_AUTH_MODES:
        raise ValueError(f"不支持的认证方式: {raw_mode!r}")
    return cleaned


def build_ssh_base_args(
    board_cfg: BoardConfig,
    *,
    disable_pty: bool = False,
    extra_options: Iterable[str] = (),
) -> list[str]:
    """根据 `BoardConfig` 构造安全的 SSH 基础参数（支持自定义端口、密钥与 ASKPASS 密码模式）。"""
    use_password = board_cfg.auth_mode == "password" and bool(board_cfg.password)
    cmd = ["ssh"]
    if disable_pty:
        cmd.append("-T")
    cmd.extend(
        [
            "-o",
            "BatchMode=no" if use_password else "BatchMode=yes",
            "-o",
            f"ConnectTimeout={board_cfg.connect_timeout_s}",
            "-o",
            "StrictHostKeyChecking=accept-new",
        ]
    )
    if use_password:
        cmd.extend(
            [
                "-o",
                "NumberOfPasswordPrompts=1",
                "-o",
                "PreferredAuthentications=password,keyboard-interactive,publickey",
            ]
        )
    for opt in extra_options:
        cmd.extend(["-o", opt])
    if int(board_cfg.port) != 22:
        cmd.extend(["-p", str(int(board_cfg.port))])
    if not use_password and board_cfg.ssh_key_path:
        key_path = os.path.expanduser(board_cfg.ssh_key_path)
        cmd.extend(["-i", key_path, "-o", "IdentitiesOnly=yes"])
    return cmd


@contextlib.contextmanager
def ssh_askpass_env(board_cfg: BoardConfig) -> Iterator[dict[str, str] | None]:
    """密码模式下通过 OpenSSH 原生 `SSH_ASKPASS` 传递密码（不进 argv、不落盘密码），密钥模式返回 None。"""
    if not (board_cfg.auth_mode == "password" and board_cfg.password):
        yield None
        return

    tmp_dir = Path(tempfile.mkdtemp(prefix="pinea_askpass_"))
    try:
        try:
            os.chmod(tmp_dir, 0o700)
        except OSError:
            pass
        if os.name == "nt":
            script_path = tmp_dir / "askpass.cmd"
            script_path.write_text("@echo off\r\necho %_PINEA_SSH_PASS%\r\n", encoding="utf-8")
        else:
            script_path = tmp_dir / "askpass.sh"
            script_path.write_text('#!/bin/sh\nprintf \'%s\\n\' "$_PINEA_SSH_PASS"\n', encoding="utf-8")
            os.chmod(script_path, stat.S_IRUSR | stat.S_IWUSR | stat.S_IXUSR)

        env = dict(os.environ)
        env["_PINEA_SSH_PASS"] = board_cfg.password
        env["SSH_ASKPASS"] = str(script_path)
        env["SSH_ASKPASS_REQUIRE"] = "force"
        env.setdefault("DISPLAY", "none")
        yield env
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def discover_local_public_keys(preferred_key_path: str = "") -> list[dict[str, str]]:
    """发现本机可用于一键免密的 SSH 公钥（仅读取 `.pub` 摘要，不触碰私钥内容）。"""
    candidates: list[Path] = []
    seen: set[Path] = set()

    if preferred_key_path.strip():
        priv = Path(os.path.expanduser(preferred_key_path.strip()))
        pub = priv if priv.suffix == ".pub" else Path(f"{priv}.pub")
        if pub.is_file():
            resolved = pub.resolve()
            seen.add(resolved)
            candidates.append(pub)

    ssh_dir = Path.home() / ".ssh"
    if ssh_dir.is_dir():
        ordered_defaults = [ssh_dir / "id_ed25519.pub", ssh_dir / "id_rsa.pub"]
        extra_pubs = sorted(ssh_dir.glob("*.pub"))
        for pub in ordered_defaults + extra_pubs:
            if not pub.is_file():
                continue
            resolved = pub.resolve()
            if resolved in seen:
                continue
            seen.add(resolved)
            candidates.append(pub)

    results: list[dict[str, str]] = []
    for pub in candidates[:8]:
        try:
            first_line = pub.read_text(encoding="utf-8", errors="ignore").strip().splitlines()[0].strip()
        except (OSError, IndexError):
            continue
        parts = first_line.split()
        if len(parts) < 2 or not parts[0].startswith(("ssh-", "ecdsa-", "sk-")):
            continue
        priv_candidate = str(pub)[:-4] if str(pub).endswith(".pub") else ""
        has_private = bool(priv_candidate and Path(priv_candidate).is_file())
        display_priv = priv_candidate.replace(str(Path.home()), "~", 1) if priv_candidate else ""
        results.append(
            {
                "pub_path": str(pub),
                "private_path": display_priv if has_private else "",
                "key_type": parts[0],
                "comment": parts[2] if len(parts) >= 3 else pub.name,
            }
        )
    return results


def _resolve_public_key_line(preferred_key_path: str = "") -> tuple[str, str]:
    """返回 `(public_key_line, private_key_display_path)` 供写入远端 authorized_keys。"""
    keys = discover_local_public_keys(preferred_key_path)
    if not keys:
        raise FileNotFoundError("本机 ~/.ssh/ 下未找到可用的 .pub 公钥文件")
    chosen = keys[0]
    pub_path = Path(chosen["pub_path"])
    line = pub_path.read_text(encoding="utf-8").strip().splitlines()[0].strip()
    return line, chosen["private_path"]


def normalize_app_order(app_ids: Iterable[str]) -> list[str]:
    """校验并去重保序返回应用 ID 列表。"""
    result: list[str] = []
    seen: set[str] = set()
    for raw in app_ids:
        clean_id = validate_app_id(str(raw))
        if clean_id in seen:
            continue
        seen.add(clean_id)
        result.append(clean_id)
    return result


def merge_desktop_order(current_order: list[str], preferred_order: list[str]) -> list[str]:
    """将期望顺序映射到当前板端实际存在的应用集合，未提及的现有应用按原顺序附后。"""
    current_set = set(current_order)
    merged: list[str] = []
    seen: set[str] = set()
    for app_id in preferred_order:
        if app_id in current_set and app_id not in seen:
            seen.add(app_id)
            merged.append(app_id)
    for app_id in current_order:
        if app_id not in seen:
            seen.add(app_id)
            merged.append(app_id)
    return merged


def _split_app_info_blocks(raw_text: str) -> tuple[list[str], list[tuple[str, str, list[str]]]]:
    """按原始文本行无损拆分 app.info，保留 `[basic]` 与各 section 的完整原始格式。"""
    preamble: list[str] = []
    blocks: list[tuple[str, list[str]]] = []
    current_sec: str | None = None
    current_lines: list[str] = []

    for line in raw_text.splitlines():
        stripped = line.strip()
        if stripped.startswith("[") and stripped.endswith("]") and len(stripped) > 2:
            if current_sec is not None:
                blocks.append((current_sec, current_lines))
            current_sec = stripped[1:-1].strip()
            current_lines = [line]
        elif current_sec is None:
            preamble.append(line)
        else:
            current_lines.append(line)

    if current_sec is not None:
        blocks.append((current_sec, current_lines))

    parsed_blocks: list[tuple[str, str, list[str]]] = []
    for sec_name, lines in blocks:
        app_id = sec_name
        if sec_name.lower() != "basic":
            for entry_line in lines[1:]:
                stripped = entry_line.strip()
                if not stripped or stripped.startswith("#") or stripped.startswith(";"):
                    continue
                if "=" in stripped:
                    key, val = stripped.split("=", 1)
                    if key.strip().lower() == "id" and val.strip():
                        app_id = val.strip()
                        break
        parsed_blocks.append((sec_name, app_id, lines))

    return preamble, parsed_blocks


def extract_desktop_order(raw_text: str) -> list[str]:
    """从 `/maixapp/apps/app.info` 原文提取板端桌面严格顺序（跳过 `[basic]`）。"""
    if not raw_text.strip():
        return []
    _, blocks = _split_app_info_blocks(raw_text)
    order: list[str] = []
    seen: set[str] = set()
    for sec_name, app_id, _ in blocks:
        if sec_name.lower() == "basic" or not app_id or app_id in seen:
            continue
        seen.add(app_id)
        order.append(app_id)
    return order


def reorder_app_info_text(raw_text: str, preferred_order: list[str]) -> tuple[str, list[str]]:
    """无损重排 `app.info` 的应用 section 顺序，返回 `(新文本, 实际应用顺序)`。"""
    preamble, blocks = _split_app_info_blocks(raw_text)
    basic_blocks: list[list[str]] = []
    app_blocks: dict[str, list[str]] = {}
    current_order: list[str] = []

    for sec_name, app_id, lines in blocks:
        if sec_name.lower() == "basic":
            basic_blocks.append(lines)
            continue
        if not app_id or app_id in app_blocks:
            continue
        app_blocks[app_id] = lines
        current_order.append(app_id)

    if not current_order:
        raise BoardCommandError("板端 app.info 中未找到任何有效应用条目，已拒绝覆写")

    clean_preferred = normalize_app_order(preferred_order)
    final_order = merge_desktop_order(current_order, clean_preferred)

    out_chunks: list[str] = []
    preamble_trimmed = "\n".join(preamble).strip("\n")
    if preamble_trimmed:
        out_chunks.append(preamble_trimmed)
    else:
        out_chunks.append("")

    for lines in basic_blocks:
        out_chunks.append("\n".join(lines).rstrip("\n"))
    for app_id in final_order:
        out_chunks.append("\n".join(app_blocks[app_id]).rstrip("\n"))

    prefix = out_chunks[0]
    body = "\n\n".join(chunk for chunk in out_chunks[1:] if chunk)
    if prefix:
        new_text = f"{prefix}\n\n{body}\n"
    else:
        new_text = f"\n{body}\n"
    return new_text, final_order


def validate_icon_relpath(raw_path: str) -> tuple[str, str]:
    """校验并归一化应用目录内图标相对路径，返回 `(clean_rel, icon_type)`。"""
    cleaned = raw_path.strip().replace("\\", "/")
    if not cleaned or cleaned.startswith("/") or "\x00" in cleaned:
        return "", "none"
    posix = PurePosixPath(cleaned)
    parts = [part for part in posix.parts if part not in ("", ".")]
    if not parts or any(part == ".." or part.startswith("/") for part in parts):
        return "", "none"
    normalized = "/".join(parts)
    ext = PurePosixPath(normalized).suffix.lower()
    if ext not in ICON_MEDIA_TYPES:
        return "", "none"
    icon_type = "lottie" if ext == ".json" else "image"
    return normalized, icon_type


def parse_icon_stats(text: str) -> dict[str, tuple[str, str]]:
    """解析板端 `===ICONSTAT===` 输出，返回 `{app_id: (icon_rel, version_sig)}`。"""
    stats: dict[str, tuple[str, str]] = {}
    for line in text.splitlines():
        parts = line.split("\t")
        if len(parts) < 3:
            continue
        raw_id, raw_rel, raw_ver = parts[0].strip(), parts[1].strip(), parts[2].strip()
        try:
            clean_id = validate_app_id(raw_id)
        except ValueError:
            continue
        clean_rel, icon_type = validate_icon_relpath(raw_rel)
        if icon_type == "none" or not raw_ver:
            continue
        stats[clean_id] = (clean_rel, raw_ver)
    return stats


def is_usb_host(host: str) -> bool:
    """判断目标主机地址是否属于板端 USB 直连网段。"""
    return any(host.startswith(prefix) for prefix in USB_BOARD_IP_PREFIXES)


def prioritize_hosts(hosts: list[str]) -> list[str]:
    """将 USB 直连地址排在 Wi-Fi 地址之前并去重。"""
    usb_hosts: list[str] = []
    other_hosts: list[str] = []
    seen: set[str] = set()
    for raw in hosts:
        host = raw.strip()
        if not host or host in seen:
            continue
        seen.add(host)
        if is_usb_host(host):
            usb_hosts.append(host)
        else:
            other_hosts.append(host)
    return usb_hosts + other_hosts


def _split_probe_sections(raw_text: str) -> dict[str, str]:
    sections: dict[str, list[str]] = {}
    current = ""
    for line in raw_text.splitlines():
        if line.startswith("===") and line.endswith("===") and len(line) > 6:
            current = line[3:-3].strip()
            sections[current] = []
        elif current:
            sections[current].append(line)
    return {key: "\n".join(lines).strip() for key, lines in sections.items()}


def parse_free_output(text: str) -> tuple[int, int, int]:
    """解析 `free -m` 输出，返回 `(used_mb, avail_mb, total_mb)`。"""
    for line in text.splitlines():
        if line.startswith("Mem:"):
            parts = line.split()
            if len(parts) >= 7:
                return int(parts[2]), int(parts[6]), int(parts[1])
            if len(parts) >= 4:
                return int(parts[2]), int(parts[3]), int(parts[1])
    return 0, 0, 0


def _parse_cmm_field_mb(text: str, field_pattern: str) -> int | None:
    kb_match = re.search(rf"{field_pattern}\s*=\s*(\d+)\s*KB", text, re.IGNORECASE)
    if kb_match:
        return int(kb_match.group(1)) // 1024
    mb_match = re.search(rf"{field_pattern}\s*=\s*(\d+)\s*MB", text, re.IGNORECASE)
    if mb_match:
        return int(mb_match.group(1))
    return None


def parse_cmm_output(text: str) -> tuple[int, int, int]:
    """解析 AX630C `/proc/ax_proc/mem_cmm_info`，返回 `(used_mb, free_mb, total_mb)`。"""
    total_mb = _parse_cmm_field_mb(text, r"total(?:\s+size)?")
    used_mb = _parse_cmm_field_mb(text, r"used")
    free_mb = _parse_cmm_field_mb(text, r"(?:remain|free)")

    total = total_mb or 0
    if used_mb is None and total > 0 and free_mb is not None:
        used_mb = max(0, total - free_mb)
    if free_mb is None and total > 0 and used_mb is not None:
        free_mb = max(0, total - used_mb)
    return used_mb or 0, free_mb or 0, total


def parse_cpu_temp(text: str) -> float | None:
    """解析 `/sys/class/thermal/thermal_zone0/temp` 温度（兼容毫摄氏度与摄氏度）。"""
    cleaned = text.strip().splitlines()[0].strip() if text.strip() else ""
    if not cleaned:
        return None
    try:
        val = float(cleaned)
    except ValueError:
        return None
    if val > 1000.0:
        return round(val / 1000.0, 1)
    return round(val, 1)


def parse_df_output(text: str) -> tuple[str, str, str, float]:
    """解析 `df -h /` 输出，返回 `(used, avail, total, percent)`。"""
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    if len(lines) < 2:
        return "", "", "", 0.0
    tokens = lines[-1].split()
    if len(tokens) < 5 and len(lines) >= 3:
        tokens = (lines[-2] + " " + lines[-1]).split()
    if len(tokens) < 5:
        return "", "", "", 0.0
    total = tokens[-5]
    used = tokens[-4]
    avail = tokens[-3]
    pct_raw = tokens[-2].rstrip("%")
    try:
        pct = round(float(pct_raw), 1)
    except ValueError:
        pct = 0.0
    return used, avail, total, pct


def parse_foreground_app(ps_text: str) -> str:
    """从板端 `ps -eo pid=,args=` 或 `ps aux` 输出识别当前运行中的前台应用 ID（忽略 launcher_daemon）。"""
    has_launcher = False
    for line in ps_text.splitlines():
        if (
            "launcher_daemon" in line
            or "===FG===" in line
            or "switch_app" in line
            or "TARGET_DIR=" in line
        ):
            continue
        match = MAIXAPP_PATH_RE.search(line)
        if not match:
            continue
        app_id = match.group(1)
        if app_id == "launcher":
            has_launcher = True
            continue
        return app_id
    return "launcher" if has_launcher else ""


def parse_busy_lock(text: str) -> dict[str, Any]:
    """解析 `/maixapp/modelbest/run/busy` 锁文件存活状态。"""
    exists = False
    pid: int | None = None
    alive = False
    for line in text.splitlines():
        if line.startswith("EXISTS="):
            exists = line.split("=", 1)[1].strip() == "1"
        elif line.startswith("PID="):
            raw_pid = line.split("=", 1)[1].strip()
            if raw_pid.isdigit():
                pid = int(raw_pid)
        elif line.startswith("ALIVE="):
            alive = line.split("=", 1)[1].strip() == "1"
    return {"exists": exists, "pid": pid, "alive": alive}


def classify_app(
    app_id: str,
    author: str,
    preinstalled_authors: list[str] | tuple[str, ...],
    protected_app_ids: list[str] | tuple[str, ...],
) -> tuple[str, bool]:
    """将应用划分为 `custom` / `modelbest` / `sipeed`，并返回是否允许卸载。"""
    lower_id = app_id.strip().lower()
    lower_author = author.strip().lower()

    all_protected_ids = IMMUTABLE_PROTECTED_APP_IDS | {item.strip().lower() for item in protected_app_ids if item}
    configured_authors = {item.strip().lower() for item in preinstalled_authors if item}

    if "modelbest" in lower_author or lower_id.startswith(("modelbest", "minicpm")):
        return "modelbest", False

    if (
        lower_id in all_protected_ids
        or any(keyword in lower_author for keyword in IMMUTABLE_PROTECTED_AUTHOR_KEYWORDS)
        or (lower_author and lower_author in configured_authors)
    ):
        return "sipeed", False

    return "custom", True


def parse_app_info(
    text: str,
    *,
    foreground_app: str = "",
    preinstalled_authors: list[str] | tuple[str, ...] = (),
    protected_app_ids: list[str] | tuple[str, ...] = (),
    icon_stats: dict[str, tuple[str, str]] | None = None,
) -> dict[str, list[dict[str, Any]]]:
    """解析 `/maixapp/apps/app.info` 并按 custom / modelbest / sipeed 分组。"""
    groups: dict[str, list[dict[str, Any]]] = {"custom": [], "modelbest": [], "sipeed": []}
    if not text.strip():
        return groups

    parser = configparser.ConfigParser(interpolation=None, strict=False)
    try:
        parser.read_string(text)
    except configparser.Error as exc:
        raise BoardCommandError(f"板端 app.info 格式损坏，无法解析: {exc}") from exc

    desktop_index = 0
    for section in parser.sections():
        if section.strip().lower() == "basic":
            continue
        entry = parser[section]
        app_id = (entry.get("id") or section).strip()
        if not app_id:
            continue
        desktop_index += 1
        name = (entry.get("name") or app_id).strip()
        name_zh = (entry.get("name[zh]") or name).strip()
        version = (entry.get("version") or "").strip()
        author = (entry.get("author") or "").strip()
        desc = (entry.get("desc[zh]") or entry.get("desc") or "").strip()

        icon_rel, icon_type = validate_icon_relpath(entry.get("icon") or "")
        icon_version = ""
        if icon_stats is not None:
            stat_entry = icon_stats.get(app_id)
            if stat_entry is not None:
                icon_rel, icon_version = stat_entry
                _, icon_type = validate_icon_relpath(icon_rel)
            else:
                icon_rel, icon_type, icon_version = "", "none", ""

        icon_url = ""
        if icon_type != "none" and APP_ID_RE.fullmatch(app_id):
            icon_url = f"/api/board/apps/{app_id}/icon?v={icon_version}" if icon_version else f"/api/board/apps/{app_id}/icon"

        group, removable = classify_app(
            app_id=app_id,
            author=author,
            preinstalled_authors=preinstalled_authors,
            protected_app_ids=protected_app_ids,
        )
        groups[group].append(
            {
                "id": app_id,
                "name": name,
                "name_zh": name_zh,
                "version": version,
                "author": author,
                "desc": desc,
                "group": group,
                "desktop_index": desktop_index,
                "running": bool(foreground_app and app_id == foreground_app),
                "removable": removable,
                "icon_rel": icon_rel,
                "icon_type": icon_type,
                "icon_version": icon_version,
                "icon_url": icon_url,
            }
        )

    for key in groups:
        groups[key].sort(key=lambda item: (not item["running"], item["desktop_index"]))
    return groups


def create_board_archive(board_dir: Path) -> bytes:
    """将本地 `board/` 目录打包为 gzip tar 字节流，跳过缓存与板端私有 data/。"""
    if not board_dir.is_dir():
        raise FileNotFoundError(f"未找到板端源码目录: {board_dir}")
    if not (board_dir / "app.yaml").is_file() or not (board_dir / "main.py").is_file():
        raise FileNotFoundError(f"板端目录缺少 app.yaml 或 main.py: {board_dir}")

    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        for path in sorted(board_dir.rglob("*")):
            rel = path.relative_to(board_dir)
            if any(part in BOARD_ARCHIVE_EXCLUDE_NAMES for part in rel.parts):
                continue
            if path.suffix in {".pyc", ".pyo"}:
                continue
            tar.add(path, arcname=rel.as_posix(), recursive=False)
    return buf.getvalue()


def build_deploy_remote_script(
    apps_dir: str,
    telemetry_url: str,
    *,
    fallback_urls: Iterable[str] = (),
) -> str:
    """构造板端 staging 解包、保留 data/、更新主/备遥测地址、原子替换与同步脚本。"""
    quoted_apps_dir = shlex.quote(apps_dir)
    quoted_url = shlex.quote(telemetry_url)
    clean_fallbacks = [str(u).strip() for u in fallback_urls if str(u).strip() and str(u).strip() != telemetry_url]
    quoted_fallbacks = shlex.quote(json.dumps(clean_fallbacks, ensure_ascii=False))
    return (
        "set -eu; "
        f"APPS_DIR={quoted_apps_dir}; "
        'TARGET="$APPS_DIR/pinea_deck"; '
        'STAGE="$APPS_DIR/.pinea_deck.staging.$$"; '
        'BACKUP="$APPS_DIR/.pinea_deck.prev.$$"; '
        f"TELEMETRY_URL={quoted_url}; "
        f"FALLBACK_URLS={quoted_fallbacks}; "
        'cleanup() { rm -rf "$STAGE"; }; '
        "trap cleanup EXIT; "
        'mkdir -p "$STAGE"; '
        'tar -oxzf - -C "$STAGE"; '
        'mkdir -p "$STAGE/data"; '
        'if [ -d "$TARGET/data" ]; then '
        '  cp -a "$TARGET/data/." "$STAGE/data/" 2>/dev/null || cp -r "$TARGET/data/." "$STAGE/data/" || true; '
        "fi; "
        'if [ -n "$TELEMETRY_URL" ]; then '
        "  python3 -c 'import json, os, sys\n"
        "p, url, fb_raw = sys.argv[1], sys.argv[2], sys.argv[3]\n"
        "d = {}\n"
        "if os.path.isfile(p):\n"
        "  try:\n"
        "    with open(p, \"r\", encoding=\"utf-8\") as f:\n"
        "      loaded = json.load(f)\n"
        "    if isinstance(loaded, dict): d = loaded\n"
        "  except Exception: d = {}\n"
        "d[\"telemetry_url\"] = url\n"
        "fbs = [u for u in json.loads(fb_raw) if isinstance(u, str) and u.strip() and u.strip() != url]\n"
        "if fbs: d[\"fallback_urls\"] = fbs\n"
        "else: d.pop(\"fallback_urls\", None)\n"
        "t = p + \".tmp\"\n"
        "with open(t, \"w\", encoding=\"utf-8\") as f:\n"
        "  json.dump(d, f, ensure_ascii=False, indent=2)\n"
        "  f.flush()\n"
        "  os.fsync(f.fileno())\n"
        "os.replace(t, p)\n' "
        '"$STAGE/data/config.json" "$TELEMETRY_URL" "$FALLBACK_URLS"; '
        "fi; "
        'rm -rf "$BACKUP"; '
        'if [ -e "$TARGET" ]; then mv "$TARGET" "$BACKUP"; fi; '
        'if ! mv "$STAGE" "$TARGET"; then '
        '  if [ -e "$BACKUP" ]; then mv "$BACKUP" "$TARGET"; fi; '
        "  exit 1; "
        "fi; "
        'rm -rf "$BACKUP"; '
        'if [ -f "$APPS_DIR/gen_app_info.py" ]; then python3 "$APPS_DIR/gen_app_info.py"; fi; '
        "python3 -c 'import os; os.sync()' 2>/dev/null || sync"
    )


def _build_kill_foreground_python_snippet(*, include_launcher: bool) -> str:
    skip_launcher = "" if include_launcher else ' or (apps + "/launcher/") in line'
    fallback_block = (
        "        for pid in alive:\n"
        "            try:\n"
        "                os.kill(pid, signal.SIGTERM)\n"
        "            except OSError:\n"
        "                pass\n"
        if include_launcher
        else "        r = subprocess.run(['systemctl', 'restart', 'launcher'], capture_output=True)\n"
        "        if r.returncode != 0:\n"
        "            for pid in alive:\n"
        "                try:\n"
        "                    os.kill(pid, signal.SIGTERM)\n"
        "                except OSError:\n"
        "                    pass\n"
    )
    return (
        "import os, signal, subprocess, sys, time\n"
        'apps = sys.argv[1].rstrip("/")\n'
        "skip_pids = {os.getpid(), os.getppid()}\n"
        "try:\n"
        '    out = subprocess.check_output(["ps", "-eo", "pid=,args="], text=True, errors="ignore")\n'
        "    pid_idx = 0\n"
        "except Exception:\n"
        '    out = subprocess.check_output(["ps", "aux"], text=True, errors="ignore")\n'
        "    pid_idx = 1\n"
        "targets = []\n"
        "for line in out.splitlines():\n"
        "    parts = line.split()\n"
        "    if len(parts) <= pid_idx or not parts[pid_idx].isdigit():\n"
        "        continue\n"
        "    pid = int(parts[pid_idx])\n"
        "    if (\n"
        "        pid in skip_pids\n"
        '        or (apps + "/") not in line\n'
        '        or "launcher_daemon" in line\n'
        '        or "switch_app" in line\n'
        '        or "TARGET_DIR=" in line'
        f"{skip_launcher}\n"
        "    ):\n"
        "        continue\n"
        "    targets.append(pid)\n"
        "for pid in targets:\n"
        "    try:\n"
        "        os.kill(pid, signal.SIGINT)\n"
        "    except OSError:\n"
        "        pass\n"
        "if targets:\n"
        "    deadline = time.monotonic() + 1.2\n"
        "    alive = list(targets)\n"
        "    while alive and time.monotonic() < deadline:\n"
        "        next_alive = []\n"
        "        for pid in alive:\n"
        "            try:\n"
        "                os.kill(pid, 0)\n"
        "                next_alive.append(pid)\n"
        "            except OSError:\n"
        "                pass\n"
        "        alive = next_alive\n"
        "        if alive:\n"
        "            time.sleep(0.1)\n"
        "    if alive:\n"
        f"{fallback_block}"
    )


def build_stop_foreground_script(apps_dir: str, *, target_app_id: str | None = None) -> str:
    """构造优雅停止当前前台应用的远端命令（严禁终止 launcher_daemon 或写入无效 launcher 切换条目）。"""
    quoted_apps_dir = shlex.quote(apps_dir)
    if target_app_id is None:
        # 回到桌面：严禁调用 app.switch_app("launcher")（会写入空路径导致 code 127 报错框）
        # 先清除残留切换/退出消息，再向非 launcher 前台发送 SIGINT 优雅退出（返回码 0 无弹窗）
        kill_py = shlex.quote(_build_kill_foreground_python_snippet(include_launcher=False))
        return (
            "set -eu; "
            "rm -f /tmp/run_app.txt /maixapp/tmp/app_exit_msg.txt; "
            f"python3 -c {kill_py} {quoted_apps_dir}"
        )

    quoted_target = shlex.quote(target_app_id)
    kill_py = shlex.quote(_build_kill_foreground_python_snippet(include_launcher=True))
    return (
        "set -eu; "
        f"TARGET_DIR={shlex.quote(f'{apps_dir}/{target_app_id}')}; "
        'if [ ! -d "$TARGET_DIR" ]; then echo "应用不存在: $TARGET_DIR" >&2; exit 2; fi; '
        "rm -f /maixapp/tmp/app_exit_msg.txt; "
        f"python3 -c 'import sys; from maix import app; app.switch_app(sys.argv[1])' {quoted_target}; "
        f"python3 -c {kill_py} {quoted_apps_dir}"
    )


def build_status_probe_script() -> str:
    """构造单次往返采集板端全量健康指标的远端命令。"""
    return (
        'echo "===FREE==="; free -m 2>/dev/null || true; '
        'echo "===CMM==="; cat /proc/ax_proc/mem_cmm_info 2>/dev/null || true; '
        'echo "===TEMP==="; cat /sys/class/thermal/thermal_zone0/temp 2>/dev/null || true; '
        'echo "===DF==="; df -h / 2>/dev/null || true; '
        'echo "===FG==="; ps -eo pid=,args= 2>/dev/null || ps aux 2>/dev/null || true; '
        'echo "===BUSY==="; '
        "if [ -e /maixapp/modelbest/run/busy ]; then "
        '  echo "EXISTS=1"; '
        "  BUSY_PID=$(tr -dc '0-9' < /maixapp/modelbest/run/busy 2>/dev/null | head -c 16); "
        '  echo "PID=${BUSY_PID}"; '
        '  if [ -n "$BUSY_PID" ] && kill -0 "$BUSY_PID" 2>/dev/null; then echo "ALIVE=1"; else echo "ALIVE=0"; fi; '
        'else echo "EXISTS=0"; fi'
    )


def build_apps_probe_script(apps_dir: str) -> str:
    """构造单次往返采集前台应用、app.info 与全量图标指纹的远端命令。"""
    apps_info_path = f"{apps_dir}/app.info"
    stat_py = (
        "import configparser, os, sys\n"
        "apps_dir = sys.argv[1]\n"
        "info_path = os.path.join(apps_dir, 'app.info')\n"
        "if not os.path.isfile(info_path): sys.exit(0)\n"
        "cp = configparser.ConfigParser(interpolation=None, strict=False)\n"
        "try:\n"
        "  cp.read(info_path, encoding='utf-8')\n"
        "except Exception:\n"
        "  sys.exit(0)\n"
        "for sec in cp.sections():\n"
        "  if sec.strip().lower() == 'basic': continue\n"
        "  aid = (cp[sec].get('id') or sec).strip()\n"
        "  rel = (cp[sec].get('icon') or '').strip().replace('\\\\', '/')\n"
        "  if not aid or not rel or rel.startswith('/') or '..' in rel.split('/'): continue\n"
        "  app_root = os.path.realpath(os.path.join(apps_dir, aid))\n"
        "  full = os.path.realpath(os.path.join(app_root, rel))\n"
        "  if not (full.startswith(app_root + os.sep) and os.path.isfile(full)): continue\n"
        "  try:\n"
        "    st = os.stat(full)\n"
        "    print(f'{aid}\\t{rel}\\t{st.st_mtime_ns}:{st.st_size}')\n"
        "  except OSError:\n"
        "    pass\n"
    )
    return (
        'echo "===FG==="; ps -eo pid=,args= 2>/dev/null || ps aux 2>/dev/null || true; '
        f'echo "===APPINFO==="; cat {shlex.quote(apps_info_path)} 2>/dev/null || true; '
        'echo "===ICONSTAT==="; '
        f"python3 -c {shlex.quote(stat_py)} {shlex.quote(apps_dir)} 2>/dev/null || true"
    )


def build_icon_tar_script(apps_dir: str) -> str:
    """构造单次往返按需打包多个板端应用图标为 tar.gz 流到 stdout 的远端命令。"""
    pack_py = (
        "import json, os, sys, tarfile\n"
        "apps_dir = sys.argv[1]\n"
        "items = json.loads(sys.stdin.read() or '[]')\n"
        "with tarfile.open(fileobj=sys.stdout.buffer, mode='w|gz') as tf:\n"
        "  for item in items:\n"
        "    if not isinstance(item, list) or len(item) != 3: continue\n"
        "    aid, rel, arcname = item\n"
        "    app_root = os.path.realpath(os.path.join(apps_dir, aid))\n"
        "    full = os.path.realpath(os.path.join(app_root, rel))\n"
        "    if not (full.startswith(app_root + os.sep) and os.path.isfile(full)): continue\n"
        "    try:\n"
        "      if os.path.getsize(full) > 2097152: continue\n"
        "      tf.add(full, arcname=arcname, recursive=False)\n"
        "    except OSError:\n"
        "      pass\n"
    )
    return f"python3 -c {shlex.quote(pack_py)} {shlex.quote(apps_dir)}"


def build_reorder_app_info_script(apps_dir: str) -> str:
    """构造单次往返原子重排板端 `app.info` 并按需无打断重载 launcher 的远端命令。"""
    reorder_py = (
        "import json, os, re, signal, subprocess, sys\n"
        "apps_dir = sys.argv[1].rstrip('/')\n"
        "req = json.loads(sys.stdin.read() or '{}')\n"
        "preferred = req.get('order') or []\n"
        "reload_if_fg = bool(req.get('reload_launcher_if_fg', True))\n"
        "info_path = os.path.join(apps_dir, 'app.info')\n"
        "if not os.path.isfile(info_path):\n"
        "  sys.stderr.write('app.info not found\\n')\n"
        "  sys.exit(2)\n"
        "with open(info_path, 'r', encoding='utf-8') as f:\n"
        "  raw_text = f.read()\n"
        "preamble, blocks = [], []\n"
        "cur_sec, cur_lines = None, []\n"
        "for line in raw_text.splitlines():\n"
        "  st = line.strip()\n"
        "  if st.startswith('[') and st.endswith(']') and len(st) > 2:\n"
        "    if cur_sec is not None: blocks.append((cur_sec, cur_lines))\n"
        "    cur_sec, cur_lines = st[1:-1].strip(), [line]\n"
        "  elif cur_sec is None:\n"
        "    preamble.append(line)\n"
        "  else:\n"
        "    cur_lines.append(line)\n"
        "if cur_sec is not None: blocks.append((cur_sec, cur_lines))\n"
        "basic_blocks, app_blocks, current_order = [], {}, []\n"
        "for sec, lines in blocks:\n"
        "  if sec.lower() == 'basic':\n"
        "    basic_blocks.append(lines)\n"
        "    continue\n"
        "  aid = sec\n"
        "  for ln in lines[1:]:\n"
        "    st = ln.strip()\n"
        "    if not st or st.startswith('#') or st.startswith(';'): continue\n"
        "    if '=' in st:\n"
        "      k, v = st.split('=', 1)\n"
        "      if k.strip().lower() == 'id' and v.strip():\n"
        "        aid = v.strip()\n"
        "        break\n"
        "  if aid and aid not in app_blocks:\n"
        "    app_blocks[aid] = lines\n"
        "    current_order.append(aid)\n"
        "if not current_order:\n"
        "  sys.stderr.write('empty app.info\\n')\n"
        "  sys.exit(3)\n"
        "final_order, seen = [], set()\n"
        "for aid in preferred:\n"
        "  if aid in app_blocks and aid not in seen:\n"
        "    seen.add(aid)\n"
        "    final_order.append(aid)\n"
        "for aid in current_order:\n"
        "  if aid not in seen:\n"
        "    seen.add(aid)\n"
        "    final_order.append(aid)\n"
        "chunks = []\n"
        "for lines in basic_blocks:\n"
        "  chunks.append('\\n'.join(lines).rstrip('\\n'))\n"
        "for aid in final_order:\n"
        "  chunks.append('\\n'.join(app_blocks[aid]).rstrip('\\n'))\n"
        "pre = '\\n'.join(preamble).strip('\\n')\n"
        "body = '\\n\\n'.join(c for c in chunks if c)\n"
        "new_text = (pre + '\\n\\n' + body + '\\n') if pre else ('\\n' + body + '\\n')\n"
        "tmp_path = info_path + '.pinea_tmp'\n"
        "with open(tmp_path, 'w', encoding='utf-8') as f:\n"
        "  f.write(new_text)\n"
        "  f.flush()\n"
        "  os.fsync(f.fileno())\n"
        "os.replace(tmp_path, info_path)\n"
        "try:\n"
        "  os.sync()\n"
        "except Exception:\n"
        "  pass\n"
        "fg_app = ''\n"
        "launcher_pids = []\n"
        "pat = re.compile(re.escape(apps_dir) + r'/([A-Za-z0-9_.-]+)/')\n"
        "try:\n"
        "  out = subprocess.check_output(['ps', '-eo', 'pid=,args='], text=True, errors='ignore')\n"
        "except Exception:\n"
        "  out = ''\n"
        "skip = {os.getpid(), os.getppid()}\n"
        "for line in out.splitlines():\n"
        "  parts = line.strip().split(None, 1)\n"
        "  if len(parts) < 2 or not parts[0].isdigit(): continue\n"
        "  pid = int(parts[0])\n"
        "  if pid in skip: continue\n"
        "  cmd = parts[1]\n"
        "  if 'launcher_daemon' in cmd: continue\n"
        "  m = pat.search(cmd)\n"
        "  if not m: continue\n"
        "  aid = m.group(1)\n"
        "  if aid == 'launcher':\n"
        "    if (apps_dir + '/launcher/launcher') in cmd:\n"
        "      launcher_pids.append(pid)\n"
        "  elif not fg_app:\n"
        "    fg_app = aid\n"
        "if not fg_app and launcher_pids:\n"
        "  fg_app = 'launcher'\n"
        "reloaded = False\n"
        "if reload_if_fg and fg_app == 'launcher' and launcher_pids:\n"
        "  r = subprocess.run(['systemctl', 'restart', 'launcher'], capture_output=True)\n"
        "  if r.returncode == 0:\n"
        "    reloaded = True\n"
        "  else:\n"
        "    for pid in launcher_pids:\n"
        "      try:\n"
        "        os.kill(pid, signal.SIGTERM)\n"
        "        reloaded = True\n"
        "      except OSError:\n"
        "        pass\n"
        "print(json.dumps({'applied_order': final_order, 'foreground_app': fg_app, 'launcher_reloaded': reloaded}, ensure_ascii=False))\n"
    )
    return f"python3 -c {shlex.quote(reorder_py)} {shlex.quote(apps_dir)}"


def build_reset_app_info_script(apps_dir: str) -> str:
    """构造单次往返恢复板端默认 `app.info` 排序并按需无打断重载 launcher 的远端命令。"""
    reset_py = (
        "import json, os, re, signal, subprocess, sys\n"
        "apps_dir = sys.argv[1].rstrip('/')\n"
        "req = json.loads(sys.stdin.read() or '{}')\n"
        "reload_if_fg = bool(req.get('reload_launcher_if_fg', True))\n"
        "gen = os.path.join(apps_dir, 'gen_app_info.py')\n"
        "if not os.path.isfile(gen):\n"
        "  sys.stderr.write('gen_app_info.py not found\\n')\n"
        "  sys.exit(2)\n"
        "res = subprocess.run([sys.executable, gen, apps_dir], capture_output=True, text=True)\n"
        "if res.returncode != 0:\n"
        "  sys.stderr.write((res.stderr or res.stdout or 'gen_app_info failed') + '\\n')\n"
        "  sys.exit(res.returncode)\n"
        "try:\n"
        "  os.sync()\n"
        "except Exception:\n"
        "  pass\n"
        "info_path = os.path.join(apps_dir, 'app.info')\n"
        "final_order, seen = [], set()\n"
        "if os.path.isfile(info_path):\n"
        "  with open(info_path, 'r', encoding='utf-8') as f:\n"
        "    cur_sec = None\n"
        "    cur_aid = ''\n"
        "    for line in f.read().splitlines():\n"
        "      st = line.strip()\n"
        "      if st.startswith('[') and st.endswith(']') and len(st) > 2:\n"
        "        if cur_sec and cur_sec.lower() != 'basic' and cur_aid and cur_aid not in seen:\n"
        "          seen.add(cur_aid); final_order.append(cur_aid)\n"
        "        cur_sec = st[1:-1].strip()\n"
        "        cur_aid = cur_sec\n"
        "      elif cur_sec and cur_sec.lower() != 'basic' and '=' in st and not st.startswith('#') and not st.startswith(';'):\n"
        "        k, v = st.split('=', 1)\n"
        "        if k.strip().lower() == 'id' and v.strip(): cur_aid = v.strip()\n"
        "    if cur_sec and cur_sec.lower() != 'basic' and cur_aid and cur_aid not in seen:\n"
        "      seen.add(cur_aid); final_order.append(cur_aid)\n"
        "fg_app = ''\n"
        "launcher_pids = []\n"
        "pat = re.compile(re.escape(apps_dir) + r'/([A-Za-z0-9_.-]+)/')\n"
        "try:\n"
        "  out = subprocess.check_output(['ps', '-eo', 'pid=,args='], text=True, errors='ignore')\n"
        "except Exception:\n"
        "  out = ''\n"
        "skip = {os.getpid(), os.getppid()}\n"
        "for line in out.splitlines():\n"
        "  parts = line.strip().split(None, 1)\n"
        "  if len(parts) < 2 or not parts[0].isdigit(): continue\n"
        "  pid = int(parts[0])\n"
        "  if pid in skip: continue\n"
        "  cmd = parts[1]\n"
        "  if 'launcher_daemon' in cmd: continue\n"
        "  m = pat.search(cmd)\n"
        "  if not m: continue\n"
        "  aid = m.group(1)\n"
        "  if aid == 'launcher':\n"
        "    if (apps_dir + '/launcher/launcher') in cmd:\n"
        "      launcher_pids.append(pid)\n"
        "  elif not fg_app:\n"
        "    fg_app = aid\n"
        "if not fg_app and launcher_pids:\n"
        "  fg_app = 'launcher'\n"
        "reloaded = False\n"
        "if reload_if_fg and fg_app == 'launcher' and launcher_pids:\n"
        "  r = subprocess.run(['systemctl', 'restart', 'launcher'], capture_output=True)\n"
        "  if r.returncode == 0:\n"
        "    reloaded = True\n"
        "  else:\n"
        "    for pid in launcher_pids:\n"
        "      try:\n"
        "        os.kill(pid, signal.SIGTERM)\n"
        "        reloaded = True\n"
        "      except OSError:\n"
        "        pass\n"
        "print(json.dumps({'applied_order': final_order, 'foreground_app': fg_app, 'launcher_reloaded': reloaded}, ensure_ascii=False))\n"
    )
    return f"python3 -c {shlex.quote(reset_py)} {shlex.quote(apps_dir)}"


class BoardSSHManager:
    """基于系统 `ssh` 的板端状态查询、应用管控与部署管理器。"""

    def __init__(self, config: AppConfig, product_root: Path | None = None) -> None:
        self._config = config
        self._product_root = (product_root or config.product_root).resolve()
        self._icon_cache_dir = self._product_root / "storage" / "icon_cache"
        self._icon_files_dir = self._icon_cache_dir / "files"
        self._icon_manifest_path = self._icon_cache_dir / "manifest.json"
        self._board_order_path = self._product_root / "storage" / "board_order.json"
        self._icon_sync_lock = threading.Lock()
        self._order_lock = threading.Lock()
        self._conn_lock = threading.Lock()
        self._icon_index: dict[str, dict[str, str]] = {}
        self._last_active_host: str = ""

    def _snapshot_board_config(self) -> BoardConfig:
        with self._conn_lock:
            b = self._config.board
            return BoardConfig(
                hosts=list(b.hosts),
                port=int(b.port),
                user=str(b.user),
                auth_mode=str(b.auth_mode),
                ssh_key_path=str(b.ssh_key_path),
                password=str(b.password),
                connect_timeout_s=int(b.connect_timeout_s),
                apps_dir=str(b.apps_dir),
                preinstalled_authors=list(b.preinstalled_authors),
                protected_app_ids=list(b.protected_app_ids),
            )

    def build_ssh_cmd(self, host: str, remote_cmd: str, *, board_cfg: BoardConfig | None = None) -> list[str]:
        """组装无交互 SSH 命令参数，所有配置项严格隔离传入。"""
        cfg = board_cfg or self._snapshot_board_config()
        cmd = build_ssh_base_args(cfg)
        cmd.extend(["--", f"{cfg.user}@{host}", remote_cmd])
        return cmd

    def _run_ssh_on_host(
        self,
        host: str,
        remote_cmd: str,
        *,
        stdin_bytes: bytes | None = None,
        timeout_s: int | None = None,
        board_cfg: BoardConfig | None = None,
    ) -> subprocess.CompletedProcess[bytes]:
        cfg = board_cfg or self._snapshot_board_config()
        cmd = self.build_ssh_cmd(host, remote_cmd, board_cfg=cfg)
        effective_timeout = timeout_s if timeout_s is not None else max(8, cfg.connect_timeout_s + 8)
        with ssh_askpass_env(cfg) as askpass_env:
            run_kwargs: dict[str, Any] = {
                "input": stdin_bytes,
                "capture_output": True,
                "timeout": effective_timeout,
                "check": False,
            }
            if askpass_env is not None:
                run_kwargs["env"] = askpass_env
            return subprocess.run(cmd, **run_kwargs)

    def run_ssh(
        self,
        remote_cmd: str,
        *,
        stdin_bytes: bytes | None = None,
        timeout_s: int | None = None,
        host: str | None = None,
        board_cfg: BoardConfig | None = None,
    ) -> tuple[str, subprocess.CompletedProcess[bytes]]:
        """按 USB 优先 → Wi-Fi 顺序执行远端命令；仅连接失败时回退下一主机。"""
        cfg = board_cfg or self._snapshot_board_config()
        candidates = [host] if host else prioritize_hosts(cfg.hosts)
        if not candidates:
            raise BoardConnectionError("未配置任何板端地址（board.hosts 为空）")

        conn_errors: list[str] = []
        for target_host in candidates:
            try:
                proc = self._run_ssh_on_host(
                    target_host,
                    remote_cmd,
                    stdin_bytes=stdin_bytes,
                    timeout_s=timeout_s,
                    board_cfg=cfg,
                )
            except subprocess.TimeoutExpired:
                conn_errors.append(f"{target_host}: SSH 连接或执行超时")
                continue
            except OSError as exc:
                raise BoardConnectionError(f"无法调用系统 ssh 命令: {exc}") from exc

            if proc.returncode == 0:
                return target_host, proc

            stderr_text = proc.stderr.decode("utf-8", errors="replace").strip()
            # OpenSSH 退出码 255 表示网络/认证/连接层失败，可尝试回退到备用链路
            if proc.returncode == 255:
                conn_errors.append(f"{target_host}: {stderr_text or 'SSH 连接失败'}")
                continue
            raise BoardCommandError(f"板端命令执行失败 ({target_host}, exit={proc.returncode}): {stderr_text}")

        raise BoardConnectionError("无法连接松果 CAM：" + "；".join(conn_errors))

    def _build_candidate_board_config(
        self,
        *,
        host: str = "",
        hosts: list[str] | None = None,
        usb_first: bool = True,
        port: int = 22,
        user: str = "root",
        auth_mode: str = "key",
        ssh_key_path: str = "",
        password: str | None = None,
        keep_existing_password: bool = True,
    ) -> BoardConfig:
        current = self._snapshot_board_config()
        clean_port = validate_board_port(port)
        clean_user = validate_board_user(user)
        clean_mode = validate_auth_mode(auth_mode)
        clean_key = ssh_key_path.strip()

        raw_hosts: list[str] = []
        if hosts:
            raw_hosts.extend(hosts)
        if host.strip():
            raw_hosts.append(host.strip())
        normalized_hosts: list[str] = []
        seen_hosts: set[str] = set()
        if usb_first:
            normalized_hosts.append(DEFAULT_USB_BOARD_HOST)
            seen_hosts.add(DEFAULT_USB_BOARD_HOST)
        for item in raw_hosts:
            valid = validate_board_host(item)
            if valid not in seen_hosts:
                seen_hosts.add(valid)
                normalized_hosts.append(valid)
        if not normalized_hosts:
            raise ValueError("请至少填写一个设备 IP 地址或开启 USB 优先")

        resolved_password = ""
        if clean_mode == "password":
            if password is not None and password != "":
                resolved_password = password
            elif keep_existing_password and current.password:
                resolved_password = current.password
            else:
                raise ValueError("密码认证模式请输入 SSH 登录密码")

        return BoardConfig(
            hosts=prioritize_hosts(normalized_hosts),
            port=clean_port,
            user=clean_user,
            auth_mode=clean_mode,
            ssh_key_path=clean_key,
            password=resolved_password,
            connect_timeout_s=current.connect_timeout_s,
            apps_dir=current.apps_dir,
            preinstalled_authors=list(current.preinstalled_authors),
            protected_app_ids=list(current.protected_app_ids),
        )

    def get_connection_config(self) -> dict[str, Any]:
        """返回脱敏后的当前板端连接参数与本机可用公钥摘要（严禁回传明文密码）。"""
        cfg = self._snapshot_board_config()
        non_usb_hosts = [h for h in cfg.hosts if not is_usb_host(h)]
        usb_first = any(is_usb_host(h) for h in cfg.hosts)
        return {
            "hosts": list(cfg.hosts),
            "lan_host": non_usb_hosts[0] if non_usb_hosts else "",
            "usb_first": usb_first,
            "port": int(cfg.port),
            "user": cfg.user,
            "auth_mode": cfg.auth_mode,
            "ssh_key_path": cfg.ssh_key_path,
            "has_password": bool(cfg.password),
            "active_host": self._last_active_host,
            "link_type": (
                "usb" if (self._last_active_host and is_usb_host(self._last_active_host))
                else ("wifi" if self._last_active_host else "offline")
            ),
            "local_public_keys": discover_local_public_keys(cfg.ssh_key_path),
        }

    def test_connection(
        self,
        *,
        host: str = "",
        hosts: list[str] | None = None,
        usb_first: bool = True,
        port: int = 22,
        user: str = "root",
        auth_mode: str = "key",
        ssh_key_path: str = "",
        password: str | None = None,
    ) -> dict[str, Any]:
        """使用临时连接配置测试连通性与往返延迟（不改动当前运行配置）。"""
        candidate = self._build_candidate_board_config(
            host=host,
            hosts=hosts,
            usb_first=usb_first,
            port=port,
            user=user,
            auth_mode=auth_mode,
            ssh_key_path=ssh_key_path,
            password=password,
            keep_existing_password=True,
        )
        t0 = time.monotonic()
        active_host, proc = self.run_ssh(
            "echo __PINEA_CONN_OK__; hostname 2>/dev/null || true",
            timeout_s=max(6, candidate.connect_timeout_s + 4),
            board_cfg=candidate,
        )
        latency_ms = int(round((time.monotonic() - t0) * 1000))
        lines = [ln.strip() for ln in proc.stdout.decode("utf-8", errors="replace").splitlines() if ln.strip()]
        remote_hostname = lines[1] if len(lines) >= 2 else ""
        link_type = "usb" if is_usb_host(active_host) else "wifi"
        return {
            "ok": True,
            "active_host": active_host,
            "link_type": link_type,
            "port": candidate.port,
            "user": candidate.user,
            "auth_mode": candidate.auth_mode,
            "hostname": remote_hostname,
            "latency_ms": latency_ms,
            "message": f"连接成功 · {active_host}:{candidate.port} ({latency_ms} ms)",
        }

    def _install_local_public_key(self, board_cfg: BoardConfig) -> tuple[str, str]:
        """将本机公钥幂等写入板端 `~/.ssh/authorized_keys`，返回 `(active_host, private_key_path)`。"""
        pub_line, priv_display = _resolve_public_key_line(board_cfg.ssh_key_path)
        install_py = (
            "import os, sys\n"
            "pub = sys.stdin.read().strip()\n"
            "if not pub: sys.exit(2)\n"
            "ssh_dir = os.path.expanduser('~/.ssh')\n"
            "os.makedirs(ssh_dir, mode=0o700, exist_ok=True)\n"
            "os.chmod(ssh_dir, 0o700)\n"
            "auth = os.path.join(ssh_dir, 'authorized_keys')\n"
            "existing = []\n"
            "if os.path.isfile(auth):\n"
            "  with open(auth, 'r', encoding='utf-8', errors='ignore') as f:\n"
            "    existing = [ln.strip() for ln in f if ln.strip()]\n"
            "if pub not in existing:\n"
            "  with open(auth, 'a', encoding='utf-8') as f:\n"
            "    if existing: f.write('\\n')\n"
            "    f.write(pub + '\\n')\n"
            "os.chmod(auth, 0o600)\n"
            "try:\n"
            "  os.sync()\n"
            "except Exception:\n"
            "  pass\n"
        )
        active_host, _ = self.run_ssh(
            f"python3 -c {shlex.quote(install_py)}",
            stdin_bytes=(pub_line + "\n").encode("utf-8"),
            timeout_s=15,
            board_cfg=board_cfg,
        )
        return active_host, priv_display

    def update_connection(
        self,
        *,
        host: str = "",
        hosts: list[str] | None = None,
        usb_first: bool = True,
        port: int = 22,
        user: str = "root",
        auth_mode: str = "key",
        ssh_key_path: str = "",
        password: str | None = None,
        install_key: bool = False,
    ) -> dict[str, Any]:
        """热更新板端连接配置、持久化非密字段到 `config.local.yaml`，可选一键写入免密公钥。"""
        candidate = self._build_candidate_board_config(
            host=host,
            hosts=hosts,
            usb_first=usb_first,
            port=port,
            user=user,
            auth_mode=auth_mode,
            ssh_key_path=ssh_key_path,
            password=password,
            keep_existing_password=True,
        )

        key_installed = False
        if install_key and candidate.auth_mode == "password":
            active_host, priv_display = self._install_local_public_key(candidate)
            key_candidate = BoardConfig(
                hosts=list(candidate.hosts),
                port=candidate.port,
                user=candidate.user,
                auth_mode="key",
                ssh_key_path=priv_display or candidate.ssh_key_path,
                password="",
                connect_timeout_s=candidate.connect_timeout_s,
                apps_dir=candidate.apps_dir,
                preinstalled_authors=list(candidate.preinstalled_authors),
                protected_app_ids=list(candidate.protected_app_ids),
            )
            # 立即复验免密链路，确认真正生效后再切换并清空内存密码
            self.run_ssh("true", host=active_host, timeout_s=10, board_cfg=key_candidate)
            candidate = key_candidate
            key_installed = True

        with self._conn_lock:
            target = self._config.board
            target.hosts = list(candidate.hosts)
            target.port = candidate.port
            target.user = candidate.user
            target.auth_mode = candidate.auth_mode
            target.ssh_key_path = candidate.ssh_key_path
            target.password = candidate.password
            self._last_active_host = ""

        save_local_board_config(self._product_root, candidate)
        deck_synced = self.sync_deck_telemetry_endpoints()
        info = self.get_connection_config()
        info["ok"] = True
        info["key_installed"] = key_installed
        info["deck_synced"] = deck_synced
        info["message"] = (
            "已写入免密公钥并保存连接配置"
            if key_installed
            else (
                "连接配置已更新（密码仅保存在当前会话内存）"
                if candidate.auth_mode == "password"
                else "连接配置已保存并生效"
            )
        )
        return info

    def _resolve_deck_endpoint_pair(self, active_host: str) -> tuple[str, list[str]]:
        endpoints = self._server_endpoints()
        usb_url = str(endpoints.get("usb") or "").strip()
        lan_url = str(endpoints.get("lan") or "").strip()
        if is_usb_host(active_host):
            primary = usb_url or lan_url
            fallbacks = [u for u in (lan_url,) if u and u != primary]
        else:
            primary = lan_url or usb_url
            fallbacks = [u for u in (usb_url,) if u and u != primary]
        return primary, fallbacks

    def sync_deck_telemetry_endpoints(self, *, host: str | None = None) -> bool:
        """若板端已安装 Pinea Deck 副屏，自动同步当前最新主/备采集地址（副屏 1s 内热切）。"""
        endpoints = self._server_endpoints()
        if not (endpoints.get("usb") or endpoints.get("lan")):
            return False
        try:
            active_host, _ = self.run_ssh("true", host=host, timeout_s=8)
        except BoardError:
            return False

        primary, fallbacks = self._resolve_deck_endpoint_pair(active_host)
        if not primary:
            return False
        self._last_active_host = active_host
        sync_py = (
            "import json, os, sys\n"
            "app_dir, url, fb_raw = sys.argv[1], sys.argv[2], sys.argv[3]\n"
            "if not os.path.isdir(app_dir): sys.exit(0)\n"
            "data_dir = os.path.join(app_dir, 'data')\n"
            "os.makedirs(data_dir, exist_ok=True)\n"
            "p = os.path.join(data_dir, 'config.json')\n"
            "d = {}\n"
            "if os.path.isfile(p):\n"
            "  try:\n"
            "    with open(p, 'r', encoding='utf-8') as f:\n"
            "      loaded = json.load(f)\n"
            "    if isinstance(loaded, dict): d = loaded\n"
            "  except Exception: d = {}\n"
            "fbs = [u for u in json.loads(fb_raw) if isinstance(u, str) and u.strip() and u.strip() != url]\n"
            "old_primary = str(d.get('telemetry_url') or '').strip()\n"
            "if old_primary and old_primary != url and old_primary not in fbs:\n"
            "  fbs.append(old_primary)\n"
            "d['telemetry_url'] = url\n"
            "if fbs: d['fallback_urls'] = fbs[:2]\n"
            "else: d.pop('fallback_urls', None)\n"
            "t = p + '.tmp'\n"
            "with open(t, 'w', encoding='utf-8') as f:\n"
            "  json.dump(d, f, ensure_ascii=False, indent=2)\n"
            "  f.flush()\n"
            "  os.fsync(f.fileno())\n"
            "os.replace(t, p)\n"
            "try:\n"
            "  os.sync()\n"
            "except Exception:\n"
            "  pass\n"
        )
        deck_dir = f"{self._config.board.apps_dir.rstrip('/')}/pinea_deck"
        cmd = (
            f"python3 -c {shlex.quote(sync_py)} "
            f"{shlex.quote(deck_dir)} "
            f"{shlex.quote(primary)} "
            f"{shlex.quote(json.dumps(fallbacks, ensure_ascii=False))}"
        )
        try:
            self.run_ssh(cmd, host=active_host, timeout_s=10)
            return True
        except BoardError:
            return False

    def _server_endpoints(self) -> dict[str, str]:
        return detect_server_endpoints(
            port=self._config.server.port,
            telemetry_cfg=self._config.telemetry,
        )

    def _external_projects_summary(self) -> list[dict[str, Any]]:
        return [
            {
                "id": proj.id,
                "name": proj.name,
                "description": proj.description,
                "available": proj.is_available(),
            }
            for proj in self._config.external_projects
        ]

    def _find_external_project(self, project_id: str) -> ExternalProjectConfig:
        for proj in self._config.external_projects:
            if proj.id == project_id:
                return proj
        raise KeyError(f"未在配置中登记该外部项目: {project_id}")

    def get_status(self) -> dict[str, Any]:
        """采集板端连通性、链路类型、健康指标与本机推流端点。"""
        endpoints = self._server_endpoints()
        empty_health = {
            "os_mem_used_mb": 0,
            "os_mem_avail_mb": 0,
            "os_mem_total_mb": 0,
            "cmm_used_mb": 0,
            "cmm_free_mb": 0,
            "cmm_total_mb": 0,
            "cpu_temp_c": None,
            "disk_used": "",
            "disk_avail": "",
            "disk_total": "",
            "disk_percent": 0.0,
            "foreground_app": "",
            "busy_lock": {"exists": False, "pid": None, "alive": False},
        }
        try:
            active_host, proc = self.run_ssh(build_status_probe_script())
        except BoardError as exc:
            return {
                "online": False,
                "active_host": "",
                "link_type": "offline",
                "error": str(exc),
                "health": empty_health,
                "server_endpoints": endpoints,
            }

        sections = _split_probe_sections(proc.stdout.decode("utf-8", errors="replace"))
        os_used, os_avail, os_total = parse_free_output(sections.get("FREE", ""))
        cmm_used, cmm_free, cmm_total = parse_cmm_output(sections.get("CMM", ""))
        cpu_temp = parse_cpu_temp(sections.get("TEMP", ""))
        disk_used, disk_avail, disk_total, disk_pct = parse_df_output(sections.get("DF", ""))
        foreground = parse_foreground_app(sections.get("FG", ""))
        busy_lock = parse_busy_lock(sections.get("BUSY", ""))

        return {
            "online": True,
            "active_host": active_host,
            "link_type": "usb" if is_usb_host(active_host) else "wifi",
            "error": "",
            "health": {
                "os_mem_used_mb": os_used,
                "os_mem_avail_mb": os_avail,
                "os_mem_total_mb": os_total,
                "cmm_used_mb": cmm_used,
                "cmm_free_mb": cmm_free,
                "cmm_total_mb": cmm_total,
                "cpu_temp_c": cpu_temp,
                "disk_used": disk_used,
                "disk_avail": disk_avail,
                "disk_total": disk_total,
                "disk_percent": disk_pct,
                "foreground_app": foreground,
                "busy_lock": busy_lock,
            },
            "server_endpoints": endpoints,
        }

    def _load_saved_order(self) -> list[str]:
        with self._order_lock:
            if not self._board_order_path.is_file():
                return []
            try:
                raw = json.loads(self._board_order_path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                return []
        entries = raw.get("order") if isinstance(raw, dict) else None
        if not isinstance(entries, list):
            return []
        result: list[str] = []
        seen: set[str] = set()
        for item in entries:
            if not isinstance(item, str):
                continue
            try:
                clean_id = validate_app_id(item)
            except ValueError:
                continue
            if clean_id not in seen:
                seen.add(clean_id)
                result.append(clean_id)
        return result

    def _save_saved_order(self, order: list[str]) -> None:
        clean_order = normalize_app_order(order)
        with self._order_lock:
            self._board_order_path.parent.mkdir(parents=True, exist_ok=True)
            tmp_path = self._board_order_path.with_suffix(".json.tmp")
            tmp_path.write_text(
                json.dumps({"version": 1, "order": clean_order}, ensure_ascii=False, indent=2),
                encoding="utf-8",
            )
            os.replace(tmp_path, self._board_order_path)

    def _clear_saved_order(self) -> None:
        with self._order_lock:
            if self._board_order_path.is_file():
                try:
                    self._board_order_path.unlink()
                except OSError:
                    pass

    def _prune_saved_order(self, removed_ids: Iterable[str]) -> list[str]:
        removed_set = set(removed_ids)
        saved = self._load_saved_order()
        if not saved:
            return []
        filtered = [aid for aid in saved if aid not in removed_set]
        if filtered != saved:
            if filtered:
                self._save_saved_order(filtered)
            else:
                self._clear_saved_order()
        return filtered

    def _reapply_saved_order_if_needed(
        self,
        *,
        host: str | None = None,
        reload_launcher_if_fg: bool = True,
    ) -> bool:
        """若本地存在用户自定义桌面排序，则在 gen_app_info 重建后自动续保。"""
        saved = self._load_saved_order()
        if not saved:
            return False
        payload = json.dumps(
            {"order": saved, "reload_launcher_if_fg": reload_launcher_if_fg},
            ensure_ascii=False,
        ).encode("utf-8")
        remote_cmd = build_reorder_app_info_script(self._config.board.apps_dir)
        active_host, proc = self.run_ssh(remote_cmd, stdin_bytes=payload, timeout_s=20, host=host)
        self._last_active_host = active_host
        try:
            raw_out = proc.stdout.decode("utf-8", errors="replace") if isinstance(proc.stdout, bytes) else str(proc.stdout or "")
            res = json.loads(raw_out.strip() or "{}")
            applied = res.get("applied_order")
            if isinstance(applied, list) and applied:
                self._save_saved_order(applied)
        except (json.JSONDecodeError, ValueError, OSError):
            pass
        return True

    def list_apps(self) -> dict[str, Any]:
        """解析板端 `/maixapp/apps/app.info` 并按组返回应用列表、桌面顺序与外部项目列表。"""
        probe_cmd = build_apps_probe_script(self._config.board.apps_dir)
        external_summary = self._external_projects_summary()
        saved_order = self._load_saved_order()
        try:
            active_host, proc = self.run_ssh(probe_cmd)
        except BoardError as exc:
            return {
                "online": False,
                "active_host": "",
                "foreground_app": "",
                "error": str(exc),
                "groups": {"custom": [], "modelbest": [], "sipeed": []},
                "desktop_order": [],
                "saved_order": saved_order,
                "order_drifted": False,
                "external_projects": external_summary,
            }

        self._last_active_host = active_host
        sections = _split_probe_sections(proc.stdout.decode("utf-8", errors="replace"))
        foreground = parse_foreground_app(sections.get("FG", ""))
        icon_stats = parse_icon_stats(sections["ICONSTAT"]) if "ICONSTAT" in sections else None
        raw_app_info = sections.get("APPINFO", "")
        groups = parse_app_info(
            raw_app_info,
            foreground_app=foreground,
            preinstalled_authors=self._config.board.preinstalled_authors,
            protected_app_ids=self._config.board.protected_app_ids,
            icon_stats=icon_stats,
        )
        desktop_order = extract_desktop_order(raw_app_info)
        expected_order = merge_desktop_order(desktop_order, saved_order) if saved_order else []
        order_drifted = bool(saved_order) and bool(desktop_order) and desktop_order != expected_order

        new_index: dict[str, dict[str, str]] = {}
        for group_items in groups.values():
            for item in group_items:
                if item.get("icon_type") != "none" and item.get("icon_rel"):
                    ext = PurePosixPath(item["icon_rel"]).suffix.lower()
                    new_index[item["id"]] = {
                        "rel": item["icon_rel"],
                        "ext": ext,
                        "type": item["icon_type"],
                        "version": item.get("icon_version", ""),
                    }
        with self._icon_sync_lock:
            self._icon_index = new_index
        return {
            "online": True,
            "active_host": active_host,
            "foreground_app": foreground,
            "groups": groups,
            "desktop_order": desktop_order,
            "saved_order": saved_order,
            "order_drifted": order_drifted,
            "external_projects": external_summary,
        }

    def set_apps_order(self, order: list[str], *, reload_launcher: bool = True) -> dict[str, Any]:
        """原子重排板端 `/maixapp/apps/app.info` 图标顺序，并持久化到本地续保记忆。"""
        if not order:
            raise ValueError("应用顺序列表不能为空")
        clean_order = normalize_app_order(order)
        if not clean_order:
            raise ValueError("应用顺序列表不能为空")

        payload = json.dumps(
            {"order": clean_order, "reload_launcher_if_fg": reload_launcher},
            ensure_ascii=False,
        ).encode("utf-8")
        remote_cmd = build_reorder_app_info_script(self._config.board.apps_dir)
        active_host, proc = self.run_ssh(remote_cmd, stdin_bytes=payload, timeout_s=20)
        self._last_active_host = active_host

        raw_out = proc.stdout.decode("utf-8", errors="replace").strip()
        try:
            result = json.loads(raw_out) if raw_out else {}
        except json.JSONDecodeError as exc:
            raise BoardCommandError(f"板端重排返回非法 JSON: {raw_out[:200]}") from exc

        applied_raw = result.get("applied_order")
        if not isinstance(applied_raw, list) or not applied_raw:
            raise BoardCommandError("板端未返回有效的应用顺序结果")
        applied_order = normalize_app_order(applied_raw)
        self._save_saved_order(applied_order)

        foreground_app = str(result.get("foreground_app") or "")
        reloaded = bool(result.get("launcher_reloaded"))
        if reloaded:
            msg = f"已同步板端桌面顺序（共 {len(applied_order)} 项）并自动重载桌面，约 1–2 秒生效"
        elif foreground_app and foreground_app != "launcher":
            msg = f"已同步板端桌面顺序（共 {len(applied_order)} 项）；当前正运行 {foreground_app}，退回桌面时自动生效"
        else:
            msg = f"已同步板端桌面顺序（共 {len(applied_order)} 项）"

        return {
            "ok": True,
            "active_host": active_host,
            "order": applied_order,
            "foreground_app": foreground_app,
            "launcher_reloaded": reloaded,
            "message": msg,
        }

    def reset_apps_order(self, *, reload_launcher: bool = True) -> dict[str, Any]:
        """调用板端 `gen_app_info.py` 恢复系统默认顺序并清除本地自定义记忆。"""
        payload = json.dumps({"reload_launcher_if_fg": reload_launcher}, ensure_ascii=False).encode("utf-8")
        remote_cmd = build_reset_app_info_script(self._config.board.apps_dir)
        active_host, proc = self.run_ssh(remote_cmd, stdin_bytes=payload, timeout_s=20)
        self._last_active_host = active_host

        raw_out = proc.stdout.decode("utf-8", errors="replace").strip()
        try:
            result = json.loads(raw_out) if raw_out else {}
        except json.JSONDecodeError as exc:
            raise BoardCommandError(f"板端恢复默认顺序返回非法 JSON: {raw_out[:200]}") from exc

        applied_raw = result.get("applied_order")
        applied_order = normalize_app_order(applied_raw) if isinstance(applied_raw, list) else []
        self._clear_saved_order()

        foreground_app = str(result.get("foreground_app") or "")
        reloaded = bool(result.get("launcher_reloaded"))
        if reloaded:
            msg = "已恢复板端默认图标顺序并自动重载桌面"
        elif foreground_app and foreground_app != "launcher":
            msg = f"已恢复板端默认图标顺序；当前正运行 {foreground_app}，退回桌面时自动生效"
        else:
            msg = "已恢复板端默认图标顺序"

        return {
            "ok": True,
            "active_host": active_host,
            "order": applied_order,
            "foreground_app": foreground_app,
            "launcher_reloaded": reloaded,
            "message": msg,
        }

    def _load_icon_manifest(self) -> dict[str, dict[str, str]]:
        if not self._icon_manifest_path.is_file():
            return {}
        try:
            raw = json.loads(self._icon_manifest_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return {}
        icons = raw.get("icons") if isinstance(raw, dict) else None
        if not isinstance(icons, dict):
            return {}
        clean: dict[str, dict[str, str]] = {}
        for app_id, meta in icons.items():
            if isinstance(app_id, str) and isinstance(meta, dict) and isinstance(meta.get("file"), str):
                clean[app_id] = {str(k): str(v) for k, v in meta.items() if isinstance(v, str)}
        return clean

    def _save_icon_manifest(self, manifest: dict[str, dict[str, str]]) -> None:
        self._icon_cache_dir.mkdir(parents=True, exist_ok=True)
        tmp_path = self._icon_manifest_path.with_suffix(".json.tmp")
        tmp_path.write_text(
            json.dumps({"icons": manifest}, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        os.replace(tmp_path, self._icon_manifest_path)

    def _read_cached_icon(self, entry: dict[str, str] | None) -> tuple[bytes, str, str] | None:
        if not entry:
            return None
        file_name = entry.get("file", "")
        ext = entry.get("ext", "").lower()
        media_type = ICON_MEDIA_TYPES.get(ext)
        if not file_name or not media_type or "/" in file_name or "\\" in file_name or ".." in file_name:
            return None
        file_path = self._icon_files_dir / file_name
        if not file_path.is_file():
            return None
        try:
            data = file_path.read_bytes()
        except OSError:
            return None
        if not data or len(data) > MAX_ICON_FILE_BYTES:
            return None
        version = entry.get("version", "")
        etag_token = version if version else hashlib.sha256(data).hexdigest()[:16]
        return data, media_type, f'W/"{etag_token}"'

    def _invalidate_cached_icons(self, app_ids: Iterable[str], *, remove_files: bool = False) -> None:
        clean_ids = [aid for aid in app_ids if aid]
        if not clean_ids:
            return
        with self._icon_sync_lock:
            manifest = self._load_icon_manifest()
            changed = False
            for aid in clean_ids:
                self._icon_index.pop(aid, None)
                entry = manifest.get(aid)
                if entry is None:
                    continue
                if remove_files:
                    file_name = entry.get("file", "")
                    if file_name and "/" not in file_name and "\\" not in file_name:
                        file_path = self._icon_files_dir / file_name
                        if file_path.is_file():
                            try:
                                file_path.unlink()
                            except OSError:
                                pass
                    manifest.pop(aid, None)
                    changed = True
                else:
                    entry["version"] = ""
                    changed = True
            if changed:
                try:
                    self._save_icon_manifest(manifest)
                except OSError:
                    pass

    def _sync_missing_icons_locked(self, manifest: dict[str, dict[str, str]], requested_id: str) -> None:
        batch: list[list[str]] = []
        expected_map: dict[str, tuple[str, dict[str, str]]] = {}
        for aid, meta in self._icon_index.items():
            ext = meta.get("ext", "").lower()
            if ext not in ICON_MEDIA_TYPES:
                continue
            cached = manifest.get(aid)
            cached_ok = (
                cached is not None
                and cached.get("file") == f"{aid}{ext}"
                and (self._icon_files_dir / f"{aid}{ext}").is_file()
                and (not meta.get("version") or cached.get("version") == meta.get("version"))
            )
            if not cached_ok or aid == requested_id:
                arcname = f"{aid}{ext}"
                batch.append([aid, meta["rel"], arcname])
                expected_map[arcname] = (aid, meta)

        if not batch:
            return

        payload = json.dumps(batch, ensure_ascii=False).encode("utf-8")
        remote_cmd = build_icon_tar_script(self._config.board.apps_dir)
        # 优先复用当前活跃 USB 链路，无需走局域网探测
        preferred = self._last_active_host if (self._last_active_host and is_usb_host(self._last_active_host)) else None
        active_host, proc = self.run_ssh(remote_cmd, stdin_bytes=payload, timeout_s=30, host=preferred)
        self._last_active_host = active_host
        if not proc.stdout:
            return

        self._icon_files_dir.mkdir(parents=True, exist_ok=True)
        updated = False
        try:
            with tarfile.open(fileobj=io.BytesIO(proc.stdout), mode="r:gz") as tf:
                for member in tf.getmembers():
                    if not member.isfile() or member.size <= 0 or member.size > MAX_ICON_FILE_BYTES:
                        continue
                    target = expected_map.get(member.name)
                    if target is None:
                        continue
                    aid, meta = target
                    extracted = tf.extractfile(member)
                    if extracted is None:
                        continue
                    data = extracted.read(MAX_ICON_FILE_BYTES + 1)
                    if not data or len(data) > MAX_ICON_FILE_BYTES:
                        continue
                    dest = self._icon_files_dir / member.name
                    tmp_dest = dest.with_suffix(dest.suffix + ".tmp")
                    tmp_dest.write_bytes(data)
                    os.replace(tmp_dest, dest)
                    manifest[aid] = {
                        "rel": meta["rel"],
                        "ext": meta["ext"],
                        "type": meta["type"],
                        "version": meta.get("version", ""),
                        "file": member.name,
                    }
                    updated = True
        except tarfile.TarError as exc:
            raise BoardCommandError(f"解析板端图标压缩包失败: {exc}") from exc

        if updated:
            self._save_icon_manifest(manifest)

    def get_app_icon(self, app_id: str) -> tuple[bytes, str, str]:
        """读取应用图标（本地磁盘缓存优先，缺失/过期时经单条 USB SSH 增量打包同步）。"""
        clean_id = validate_app_id(app_id)
        with self._icon_sync_lock:
            manifest = self._load_icon_manifest()
            desired = self._icon_index.get(clean_id)
            cached_entry = manifest.get(clean_id)
            cached_hit = self._read_cached_icon(cached_entry)

            # 命中且未过期（或板端当前未刷新索引/离线时直接回退本地缓存）
            if cached_hit is not None:
                if desired is None or not desired.get("version") or cached_entry.get("version") == desired.get("version"):
                    return cached_hit

            need_index_refresh = desired is None

        if need_index_refresh:
            apps_snap = self.list_apps()
            if not apps_snap.get("online"):
                with self._icon_sync_lock:
                    cached_hit = self._read_cached_icon(self._load_icon_manifest().get(clean_id))
                    if cached_hit is not None:
                        return cached_hit
                raise FileNotFoundError(f"板端离线且本地无缓存图标: {clean_id}")

        with self._icon_sync_lock:
            manifest = self._load_icon_manifest()
            desired = self._icon_index.get(clean_id)
            cached_entry = manifest.get(clean_id)
            cached_hit = self._read_cached_icon(cached_entry)
            if desired is None:
                if cached_hit is not None:
                    return cached_hit
                raise FileNotFoundError(f"应用未配置图标: {clean_id}")
            if cached_hit is not None and (not desired.get("version") or cached_entry.get("version") == desired.get("version")):
                return cached_hit

            try:
                self._sync_missing_icons_locked(manifest, clean_id)
            except BoardError:
                if cached_hit is not None:
                    return cached_hit
                raise

            fresh = self._read_cached_icon(manifest.get(clean_id))
            if fresh is not None:
                return fresh
            if cached_hit is not None:
                return cached_hit
            raise FileNotFoundError(f"板端未找到应用图标文件: {clean_id}")

    def launch_app(self, app_id: str) -> dict[str, Any]:
        """通过 maix.app.switch_app 切换并拉起指定应用。"""
        clean_id = validate_app_id(app_id)
        remote_cmd = build_stop_foreground_script(self._config.board.apps_dir, target_app_id=clean_id)
        active_host, _ = self.run_ssh(remote_cmd)
        return {
            "ok": True,
            "app_id": clean_id,
            "message": f"已通过 {active_host} 触发切换至应用 {clean_id}",
        }

    def stop_foreground_app(self) -> dict[str, Any]:
        """停止当前前台非桌面应用并返回 launcher。"""
        remote_cmd = build_stop_foreground_script(self._config.board.apps_dir, target_app_id=None)
        active_host, _ = self.run_ssh(remote_cmd)
        return {
            "ok": True,
            "message": f"已通过 {active_host} 停止当前前台应用并返回桌面",
        }

    def deploy_pinea_deck(self, *, launch: bool = True) -> dict[str, Any]:
        """打包本地 `board/` 并原子部署到板端 `/maixapp/apps/pinea_deck`。"""
        board_dir = self._product_root / "board"
        archive_bytes = create_board_archive(board_dir)

        # 先探测活跃链路以匹配 USB/LAN 对应的主/备本机 telemetry_url
        active_host, _ = self.run_ssh("true")
        telemetry_url, fallback_urls = self._resolve_deck_endpoint_pair(active_host)

        remote_cmd = build_deploy_remote_script(
            self._config.board.apps_dir,
            telemetry_url,
            fallback_urls=fallback_urls,
        )
        self.run_ssh(remote_cmd, stdin_bytes=archive_bytes, timeout_s=60, host=active_host)
        self._invalidate_cached_icons(["pinea_deck"], remove_files=False)
        order_preserved = self._reapply_saved_order_if_needed(
            host=active_host,
            reload_launcher_if_fg=not launch,
        )

        launched = False
        if launch:
            launch_cmd = build_stop_foreground_script(self._config.board.apps_dir, target_app_id="pinea_deck")
            self.run_ssh(launch_cmd, host=active_host)
            launched = True

        return {
            "ok": True,
            "app_id": "pinea_deck",
            "telemetry_url": telemetry_url,
            "launched": launched,
            "order_preserved": order_preserved,
            "message": (
                f"已部署 pinea_deck 至 {active_host}"
                + (" 并已自动拉起" if launched else "")
            ),
        }

    def _assert_removable(self, app_id: str, apps_snapshot: dict[str, Any]) -> None:
        group_hint, removable_static = classify_app(
            app_id=app_id,
            author="",
            preinstalled_authors=self._config.board.preinstalled_authors,
            protected_app_ids=self._config.board.protected_app_ids,
        )
        if not removable_static:
            raise PermissionError(f"预装或受保护应用禁止卸载: {app_id} ({group_hint})")

        groups = apps_snapshot.get("groups", {})
        for group_name in ("modelbest", "sipeed", "custom"):
            for item in groups.get(group_name, []):
                if item["id"] == app_id:
                    if not item["removable"] or group_name != "custom":
                        raise PermissionError(f"预装应用受保护，禁止卸载: {app_id}")
                    return
        raise FileNotFoundError(f"板端未找到应用: {app_id}")

    def uninstall_custom_app(self, app_id: str) -> dict[str, Any]:
        """卸载指定自建应用（严禁删除预装应用）。"""
        clean_id = validate_app_id(app_id)
        # 静态保护先行校验，即使板端离线也能立即拒绝危险请求
        _, removable_static = classify_app(
            app_id=clean_id,
            author="",
            preinstalled_authors=self._config.board.preinstalled_authors,
            protected_app_ids=self._config.board.protected_app_ids,
        )
        if not removable_static:
            raise PermissionError(f"预装或受保护应用禁止卸载: {clean_id}")

        apps_snapshot = self.list_apps()
        if not apps_snapshot["online"]:
            raise BoardConnectionError(apps_snapshot.get("error") or "板端离线，无法卸载应用")

        self._assert_removable(clean_id, apps_snapshot)
        active_host = apps_snapshot["active_host"]

        if apps_snapshot.get("foreground_app") == clean_id:
            stop_cmd = build_stop_foreground_script(self._config.board.apps_dir, target_app_id=None)
            self.run_ssh(stop_cmd, host=active_host)

        target_path = f"{self._config.board.apps_dir}/{clean_id}"
        apps_dir_quoted = shlex.quote(self._config.board.apps_dir)
        remote_cmd = (
            "set -eu; "
            f"rm -rf {shlex.quote(target_path)}; "
            f'if [ -f {apps_dir_quoted}/gen_app_info.py ]; then python3 {apps_dir_quoted}/gen_app_info.py; fi; '
            "python3 -c 'import os; os.sync()' 2>/dev/null || sync"
        )
        self.run_ssh(remote_cmd, host=active_host)
        self._invalidate_cached_icons([clean_id], remove_files=True)
        self._prune_saved_order([clean_id])
        self._reapply_saved_order_if_needed(host=active_host, reload_launcher_if_fg=True)
        return {
            "ok": True,
            "app_id": clean_id,
            "message": f"已卸载自建应用 {clean_id} 并同步刷新应用列表",
        }

    def cleanup_all_custom_apps(self) -> dict[str, Any]:
        """批量卸载全部可移除的自建应用（归还设备前一键复原）。"""
        apps_snapshot = self.list_apps()
        if not apps_snapshot["online"]:
            raise BoardConnectionError(apps_snapshot.get("error") or "板端离线，无法执行清理")

        active_host = apps_snapshot["active_host"]
        removable_ids: list[str] = []
        for item in apps_snapshot["groups"].get("custom", []):
            app_id = item["id"]
            if not item.get("removable"):
                continue
            _, removable_check = classify_app(
                app_id=app_id,
                author=item.get("author", ""),
                preinstalled_authors=self._config.board.preinstalled_authors,
                protected_app_ids=self._config.board.protected_app_ids,
            )
            if removable_check:
                removable_ids.append(validate_app_id(app_id))

        if not removable_ids:
            return {"ok": True, "removed": [], "message": "当前没有需要清理的自建应用"}

        if apps_snapshot.get("foreground_app") in removable_ids:
            stop_cmd = build_stop_foreground_script(self._config.board.apps_dir, target_app_id=None)
            self.run_ssh(stop_cmd, host=active_host)

        quoted_targets = " ".join(
            shlex.quote(f"{self._config.board.apps_dir}/{app_id}") for app_id in removable_ids
        )
        apps_dir_quoted = shlex.quote(self._config.board.apps_dir)
        remote_cmd = (
            "set -eu; "
            f"rm -rf {quoted_targets}; "
            f'if [ -f {apps_dir_quoted}/gen_app_info.py ]; then python3 {apps_dir_quoted}/gen_app_info.py; fi; '
            "python3 -c 'import os; os.sync()' 2>/dev/null || sync"
        )
        self.run_ssh(remote_cmd, host=active_host)
        self._invalidate_cached_icons(removable_ids, remove_files=True)
        self._prune_saved_order(removable_ids)
        self._reapply_saved_order_if_needed(host=active_host, reload_launcher_if_fg=True)
        return {
            "ok": True,
            "removed": removable_ids,
            "message": f"已清理 {len(removable_ids)} 个自建应用: {', '.join(removable_ids)}",
        }

    def run_external_deploy(self, project_id: str) -> dict[str, Any]:
        """仅执行已在配置中明确登记的外部项目部署命令。"""
        proj = self._find_external_project(project_id)
        cwd_path = proj.resolved_cwd()
        if cwd_path is None or not cwd_path.is_dir():
            raise FileNotFoundError(f"外部项目工作目录不存在: {proj.cwd or '(未配置)'}")
        if not proj.command:
            raise ValueError(f"外部项目未配置部署命令: {project_id}")

        try:
            proc = subprocess.run(
                proj.command,
                cwd=str(cwd_path),
                capture_output=True,
                text=True,
                timeout=proj.timeout_s,
                check=False,
            )
        except subprocess.TimeoutExpired as exc:
            raise BoardCommandError(f"外部项目部署超时 ({proj.timeout_s}s): {project_id}") from exc
        except OSError as exc:
            raise BoardCommandError(f"无法启动外部项目部署命令: {exc}") from exc

        combined = proc.stdout
        if proc.stderr:
            combined = f"{combined}\n{proc.stderr}".strip() if combined else proc.stderr.strip()

        if proc.returncode != 0:
            raise BoardCommandError(
                f"外部项目 {project_id} 部署失败 (exit={proc.returncode}): {combined or '无输出'}"
            )

        self._invalidate_cached_icons([project_id], remove_files=False)
        try:
            self._reapply_saved_order_if_needed(reload_launcher_if_fg=True)
        except BoardError:
            pass
        return {
            "ok": True,
            "project_id": project_id,
            "stdout": combined,
            "message": f"外部项目 {proj.name} 部署完成",
        }

    def power_action(self, action: str) -> dict[str, Any]:
        """执行板端安全关机或重启（先 sync 落盘再异步触发电源动作）。"""
        clean_action = action.strip().lower()
        if clean_action not in VALID_POWER_ACTIONS:
            raise ValueError(f"不支持的电源操作: {action!r}，仅允许 poweroff 或 reboot")

        remote_cmd = (
            "set -eu; "
            "python3 -c 'import os; os.sync()' 2>/dev/null || sync; "
            f"nohup sh -c 'sleep 1 && {clean_action}' </dev/null >/dev/null 2>&1 &"
        )
        active_host, _ = self.run_ssh(remote_cmd)
        action_zh = "安全关机" if clean_action == "poweroff" else "安全重启"
        return {
            "ok": True,
            "action": clean_action,
            "message": f"已完成磁盘同步并向 {active_host} 发送{action_zh}指令",
        }
