"""板端 SSH 管控与部署模块（USB 优先 → Wi-Fi 自动回退）。"""

from __future__ import annotations

import configparser
import io
import os
import re
import shlex
import subprocess
import tarfile
from pathlib import Path
from typing import Any

from pinea_deck.config import AppConfig, ExternalProjectConfig
from pinea_deck.telemetry import USB_BOARD_IP_PREFIXES, detect_server_endpoints

APP_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")
MAIXAPP_PATH_RE = re.compile(r"/maixapp/apps/([A-Za-z0-9_.-]+)/")
IMMUTABLE_PROTECTED_APP_IDS = frozenset({"launcher", "settings", "app_store"})
IMMUTABLE_PROTECTED_AUTHOR_KEYWORDS = ("sipeed", "modelbest", "neucrack")
VALID_POWER_ACTIONS = frozenset({"poweroff", "reboot"})
BOARD_ARCHIVE_EXCLUDE_NAMES = frozenset({"__pycache__", ".DS_Store", "data"})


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

    for section in parser.sections():
        if section.strip().lower() == "basic":
            continue
        entry = parser[section]
        app_id = (entry.get("id") or section).strip()
        if not app_id:
            continue
        name = (entry.get("name") or app_id).strip()
        name_zh = (entry.get("name[zh]") or name).strip()
        version = (entry.get("version") or "").strip()
        author = (entry.get("author") or "").strip()
        desc = (entry.get("desc[zh]") or entry.get("desc") or "").strip()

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
                "running": bool(foreground_app and app_id == foreground_app),
                "removable": removable,
            }
        )

    for key in groups:
        groups[key].sort(key=lambda item: (not item["running"], item["id"].lower()))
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


def build_deploy_remote_script(apps_dir: str, telemetry_url: str) -> str:
    """构造板端 staging 解包、保留 data/、更新 telemetry_url、原子替换与同步脚本。"""
    quoted_apps_dir = shlex.quote(apps_dir)
    quoted_url = shlex.quote(telemetry_url)
    return (
        "set -eu; "
        f"APPS_DIR={quoted_apps_dir}; "
        'TARGET="$APPS_DIR/pinea_deck"; '
        'STAGE="$APPS_DIR/.pinea_deck.staging.$$"; '
        'BACKUP="$APPS_DIR/.pinea_deck.prev.$$"; '
        f"TELEMETRY_URL={quoted_url}; "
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
        "p, url = sys.argv[1], sys.argv[2]\n"
        "d = {}\n"
        "if os.path.isfile(p):\n"
        "  try:\n"
        "    with open(p, \"r\", encoding=\"utf-8\") as f:\n"
        "      loaded = json.load(f)\n"
        "    if isinstance(loaded, dict): d = loaded\n"
        "  except Exception: d = {}\n"
        "d[\"telemetry_url\"] = url\n"
        "t = p + \".tmp\"\n"
        "with open(t, \"w\", encoding=\"utf-8\") as f:\n"
        "  json.dump(d, f, ensure_ascii=False, indent=2)\n"
        "  f.flush()\n"
        "  os.fsync(f.fileno())\n"
        "os.replace(t, p)\n' "
        '"$STAGE/data/config.json" "$TELEMETRY_URL"; '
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
    return (
        "import os, signal, subprocess, sys\n"
        'apps = sys.argv[1].rstrip("/")\n'
        "skip_pids = {os.getpid(), os.getppid()}\n"
        "try:\n"
        '    out = subprocess.check_output(["ps", "-eo", "pid=,args="], text=True, errors="ignore")\n'
        "    pid_idx = 0\n"
        "except Exception:\n"
        '    out = subprocess.check_output(["ps", "aux"], text=True, errors="ignore")\n'
        "    pid_idx = 1\n"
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
        "    try:\n"
        "        os.kill(pid, signal.SIGTERM)\n"
        "    except OSError:\n"
        "        pass\n"
    )


def build_stop_foreground_script(apps_dir: str, *, target_app_id: str | None = None) -> str:
    """构造优雅停止当前前台应用的远端命令（严禁终止 launcher_daemon）。"""
    quoted_apps_dir = shlex.quote(apps_dir)
    if target_app_id is None:
        # 回到桌面：仅停非 launcher 前台应用
        kill_py = shlex.quote(_build_kill_foreground_python_snippet(include_launcher=False))
        return (
            "set -eu; "
            "python3 -c 'from maix import app; app.switch_app(\"launcher\")' 2>/dev/null || true; "
            f"python3 -c {kill_py} {quoted_apps_dir}"
        )

    quoted_target = shlex.quote(target_app_id)
    kill_py = shlex.quote(_build_kill_foreground_python_snippet(include_launcher=True))
    return (
        "set -eu; "
        f"TARGET_DIR={shlex.quote(f'{apps_dir}/{target_app_id}')}; "
        'if [ ! -d "$TARGET_DIR" ]; then echo "应用不存在: $TARGET_DIR" >&2; exit 2; fi; '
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


class BoardSSHManager:
    """基于系统 `ssh` 的板端状态查询、应用管控与部署管理器。"""

    def __init__(self, config: AppConfig, product_root: Path | None = None) -> None:
        self._config = config
        self._product_root = (product_root or config.product_root).resolve()

    def build_ssh_cmd(self, host: str, remote_cmd: str) -> list[str]:
        """组装无交互 SSH 命令参数，所有配置项严格隔离传入。"""
        cmd = [
            "ssh",
            "-o",
            "BatchMode=yes",
            "-o",
            f"ConnectTimeout={self._config.board.connect_timeout_s}",
            "-o",
            "StrictHostKeyChecking=accept-new",
        ]
        if self._config.board.ssh_key_path:
            key_path = os.path.expanduser(self._config.board.ssh_key_path)
            cmd.extend(["-i", key_path, "-o", "IdentitiesOnly=yes"])
        cmd.extend(["--", f"{self._config.board.user}@{host}", remote_cmd])
        return cmd

    def _run_ssh_on_host(
        self,
        host: str,
        remote_cmd: str,
        *,
        stdin_bytes: bytes | None = None,
        timeout_s: int | None = None,
    ) -> subprocess.CompletedProcess[bytes]:
        cmd = self.build_ssh_cmd(host, remote_cmd)
        effective_timeout = timeout_s if timeout_s is not None else max(8, self._config.board.connect_timeout_s + 8)
        return subprocess.run(
            cmd,
            input=stdin_bytes,
            capture_output=True,
            timeout=effective_timeout,
            check=False,
        )

    def run_ssh(
        self,
        remote_cmd: str,
        *,
        stdin_bytes: bytes | None = None,
        timeout_s: int | None = None,
        host: str | None = None,
    ) -> tuple[str, subprocess.CompletedProcess[bytes]]:
        """按 USB 优先 → Wi-Fi 顺序执行远端命令；仅连接失败时回退下一主机。"""
        candidates = [host] if host else prioritize_hosts(self._config.board.hosts)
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

    def list_apps(self) -> dict[str, Any]:
        """解析板端 `/maixapp/apps/app.info` 并按组返回应用列表与外部项目列表。"""
        apps_info_path = f"{self._config.board.apps_dir}/app.info"
        probe_cmd = (
            'echo "===FG==="; ps -eo pid=,args= 2>/dev/null || ps aux 2>/dev/null || true; '
            f'echo "===APPINFO==="; cat {shlex.quote(apps_info_path)} 2>/dev/null || true'
        )
        external_summary = self._external_projects_summary()
        try:
            active_host, proc = self.run_ssh(probe_cmd)
        except BoardError as exc:
            return {
                "online": False,
                "active_host": "",
                "foreground_app": "",
                "error": str(exc),
                "groups": {"custom": [], "modelbest": [], "sipeed": []},
                "external_projects": external_summary,
            }

        sections = _split_probe_sections(proc.stdout.decode("utf-8", errors="replace"))
        foreground = parse_foreground_app(sections.get("FG", ""))
        groups = parse_app_info(
            sections.get("APPINFO", ""),
            foreground_app=foreground,
            preinstalled_authors=self._config.board.preinstalled_authors,
            protected_app_ids=self._config.board.protected_app_ids,
        )
        return {
            "online": True,
            "active_host": active_host,
            "foreground_app": foreground,
            "groups": groups,
            "external_projects": external_summary,
        }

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
        endpoints = self._server_endpoints()

        # 先探测活跃链路以匹配 USB/LAN 对应的本机 telemetry_url
        active_host, _ = self.run_ssh("true")
        if is_usb_host(active_host):
            telemetry_url = endpoints["usb"] or endpoints["lan"]
        else:
            telemetry_url = endpoints["lan"] or endpoints["usb"]

        remote_cmd = build_deploy_remote_script(self._config.board.apps_dir, telemetry_url)
        self.run_ssh(remote_cmd, stdin_bytes=archive_bytes, timeout_s=60, host=active_host)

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
