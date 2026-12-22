"""板端原子 JSON 配置持久化、防掉电刷盘与无感热重载存储。"""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any
from urllib.parse import urlparse


def sync_filesystem() -> None:
    """跨平台刷盘，防止板端突然断电丢失配置文件。"""
    sync_fn = getattr(os, "sync", None)
    if callable(sync_fn):
        try:
            sync_fn()
        except OSError:
            pass


def is_valid_http_url(url: str) -> bool:
    """校验 HTTP(S) 地址格式及端口范围。"""
    cleaned = url.strip()
    if not cleaned:
        return False
    parsed = urlparse(cleaned)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        return False
    try:
        port = parsed.port
    except ValueError:
        return False
    if port is not None and not (1 <= port <= 65535):
        return False
    return True


def atomic_write_json(path: Path, payload: dict[str, Any]) -> None:
    """原子写入 JSON：写 .tmp -> flush + fsync -> os.replace -> os.sync()。"""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = path.with_name(f"{path.name}.tmp")
    serialized = json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
    try:
        with open(tmp_path, "w", encoding="utf-8") as handle:
            handle.write(serialized)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, path)
    finally:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass
    sync_filesystem()


class JsonConfigStore:
    """支持 mtime/size 外部变更检测的轻量 JSON 配置存储器。"""

    def __init__(self, path: Path) -> None:
        self._path = path
        self._sig: tuple[int, int] | None = None

    @property
    def path(self) -> Path:
        return self._path

    def stat_sig(self) -> tuple[int, int] | None:
        try:
            st = self._path.stat()
            return (st.st_mtime_ns, st.st_size)
        except OSError:
            return None

    def load(self) -> dict[str, Any]:
        """读取 JSON 字典，损坏或缺失时安全返回空字典并刷新变更签名。"""
        self._sig = self.stat_sig()
        if not self._path.is_file():
            return {}
        try:
            raw = json.loads(self._path.read_text(encoding="utf-8"))
            return raw if isinstance(raw, dict) else {}
        except (OSError, ValueError, TypeError):
            return {}

    def reload_if_changed(self) -> tuple[bool, dict[str, Any]]:
        """若文件被外部（如桌面端 SSH 同步）修改，返回 `(True, 新内容)`，否则 `(False, {})`。"""
        sig = self.stat_sig()
        if sig is None or sig == self._sig:
            return False, {}
        return True, self.load()

    def save(self, payload: dict[str, Any]) -> None:
        """原子保存并更新内部签名，避免自身写入触发冗余热重载。"""
        atomic_write_json(self._path, payload)
        self._sig = self.stat_sig()
