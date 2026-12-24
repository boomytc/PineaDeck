"""Executed on the board after extraction. Only the staging tree is disposable."""
import fcntl
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

import yaml

stage = Path(sys.argv[1])
root = stage.parent
target = root / sys.argv[2]
old = [Path(p) for p in json.loads(sys.argv[3])]
authors = json.loads(sys.argv[4])
url, fallbacks = sys.argv[5], json.loads(sys.argv[6])


def require_idle():
    # MaixApp can run via an absolute executable/script or from the application cwd.
    prefixes = tuple(str(p) + "/" for p in [target, *old])
    for proc in Path("/proc").glob("[0-9]*"):
        if int(proc.name) in (os.getpid(), os.getppid()):
            continue
        try:
            args = (proc / "cmdline").read_bytes().decode(errors="replace").split("\0")
            cwd = os.readlink(proc / "cwd")
        except (FileNotFoundError, ProcessLookupError):
            continue
        if (cwd + "/").startswith(prefixes) or any(arg.startswith(prefixes) for arg in args):
            raise RuntimeError("待更新应用正在运行，请退出应用后重新部署")


def data_snapshot(app):
    # SDK-independent writers do not take the deployment lock. Detect their
    # updates even if they exit while the index generator is running.
    result = {}

    def visit(path):
        st = path.lstat()
        result[path.relative_to(app)] = (st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns)
        if not path.is_symlink() and path.is_dir():
            for child in path.iterdir():
                visit(child)

    data = app / "data"
    if data.exists() or data.is_symlink():
        visit(data)
    return result


def manifest(path):
    meta = yaml.safe_load((path / "app.yaml").read_text(encoding="utf8"))
    if meta["id"] != target.name and path == stage:
        raise ValueError("归档应用 ID 与部署目标不一致")
    if path != stage and meta["id"] != path.name:
        raise ValueError("已安装应用 ID 与目录不一致")
    return meta


def prepare():
    manifest(stage)
    require_idle()
    snapshots = {}
    for path in [target, *old]:
        if path.is_symlink():
            raise ValueError("禁止替换符号链接")
        if path.exists():
            author = str(manifest(path).get("author", "")).lower()
            if any(a.strip() and a.strip().lower() in author for a in authors):
                raise ValueError("禁止覆盖预装应用 " + path.name)
            snapshots[path] = data_snapshot(path)
    data = stage / "data"
    source = target / "data"
    if data.exists() or data.is_symlink() or source.is_symlink():
        raise ValueError("应用数据目录异常")
    if source.exists():
        shutil.copytree(source, data, symlinks=True)
    else:
        data.mkdir()
    if url:
        path = stage / "data/config.json"
        if path.is_symlink():
            raise ValueError("配置文件不能为符号链接")
        config = json.loads(path.read_text()) if path.exists() else {}
        config["endpoint_url"] = url
        if fallbacks:
            config["fallback_urls"] = fallbacks
        else:
            config.pop("fallback_urls", None)
        path.write_text(json.dumps(config, ensure_ascii=False, indent=2), encoding="utf8")
    return snapshots


def commit(snapshots):
    # Generate the index against a private view before touching live directories.
    with tempfile.TemporaryDirectory(dir=root, prefix=".index-") as tmp:
        view = Path(tmp)
        for p in root.iterdir():
            if p.is_dir() and not p.name.startswith(".") and p not in [target, *old]:
                (view / p.name).symlink_to(p)
        (view / target.name).symlink_to(stage)
        subprocess.run([sys.executable, root / "gen_app_info.py", view], check=True)
        index = view / "app.info"
        if f"[{target.name}]" not in index.read_text().splitlines():
            raise ValueError("应用索引生成失败")
        require_idle()
        if set(snapshots) != {p for p in [target, *old] if p.exists()}:
            raise RuntimeError("已安装应用发生变化，请重新部署")
        backup = Path(tempfile.mkdtemp(dir=root, prefix=".previous-"))
        moved = []
        installed = False
        try:
            for path in [target, *old]:
                if path.exists():
                    path.rename(backup / path.name)
                    moved.append(path)
                    if data_snapshot(backup / path.name) != snapshots[path]:
                        raise RuntimeError("部署期间应用数据发生变化，已中止部署")
            stage.rename(target)
            installed = True
            index.replace(root / "app.info")
        except BaseException:
            if installed:
                target.rename(stage)
            for path in reversed(moved):
                (backup / path.name).rename(path)
            backup.rmdir()
            raise
        try:
            os.sync()
            shutil.rmtree(backup)
        except OSError as exc:
            print(f"PINEA_COMMITTED_WARNING: 应用已更新，刷盘或清理未完成，请检查 {backup} ({exc})", file=sys.stderr)


lock = os.open(root, os.O_RDONLY)
try:
    fcntl.flock(lock, fcntl.LOCK_EX)
    commit(prepare())
finally:
    os.close(lock)
