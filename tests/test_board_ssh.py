"""板端 SSH 管控、app.info 分组、预装保护与 staging 部署单元测试。"""

from __future__ import annotations

import io
import shlex
import subprocess
import tarfile
from pathlib import Path

import pytest

from pinea_deck.board_ssh import (
    BoardCommandError,
    BoardConnectionError,
    BoardSSHManager,
    build_apps_probe_script,
    build_deploy_remote_script,
    build_icon_tar_script,
    build_status_probe_script,
    build_stop_foreground_script,
    create_board_archive,
    parse_app_info,
    parse_busy_lock,
    parse_cmm_output,
    parse_cpu_temp,
    parse_df_output,
    parse_foreground_app,
    parse_free_output,
    parse_icon_stats,
    prioritize_hosts,
    validate_app_id,
    validate_icon_relpath,
)
from pinea_deck.config import AppConfig, BoardConfig, ExternalProjectConfig


SAMPLE_APP_INFO = """
[basic]
version = 1

[launcher]
id = launcher
name = Launcher
name[zh] = 桌面
version = 1.0.0
author = Sipeed
desc[zh] = 系统桌面

[camera]
id = camera
name = Camera
name[zh] = 相机
version = 1.2.0
author = neucrack
desc = Camera preview

[minicpm_chat]
id = minicpm_chat
name = MiniCPM Chat
name[zh] = 面壁对话
version = 0.5.0
author = ModelBest
desc[zh] = 端侧对话

[pinea_deck]
id = pinea_deck
name = Pinea Deck
name[zh] = Pinea Deck 副屏
version = 0.1.0
author = PineaDeck
desc[zh] = 深色 Bento 副屏

[my_demo]
id = my_demo
name = My Demo
version = 0.2.0
author = IndieDev
desc = Custom experiment
"""


def test_validate_app_id_and_prioritize_hosts() -> None:
    assert validate_app_id("pinea_deck") == "pinea_deck"
    assert validate_app_id("demo-01") == "demo-01"
    for bad in ("", "../etc", "a/b", "app;rm -rf /", "-bad", "with space"):
        with pytest.raises(ValueError):
            validate_app_id(bad)

    assert prioritize_hosts(["192.168.1.88", "10.79.64.1", "192.168.1.88", "10.79.63.1"]) == [
        "10.79.64.1",
        "10.79.63.1",
        "192.168.1.88",
    ]


def test_health_parsers() -> None:
    free_text = (
        "              total        used        free      shared  buff/cache   available\n"
        "Mem:            480         190          80           4         210         265\n"
    )
    assert parse_free_output(free_text) == (190, 265, 480)

    cmm_text = "total size=524288KB(512MB),used=102400KB(100MB + 0KB),remain=421888KB(412MB + 0KB)"
    assert parse_cmm_output(cmm_text) == (100, 412, 512)

    assert parse_cpu_temp("53400\n") == 53.4
    assert parse_cpu_temp("48.5\n") == 48.5
    assert parse_cpu_temp("") is None

    df_text = "Filesystem      Size  Used Avail Use% Mounted on\n/dev/mmcblk0p2   14G  3.2G   10G  24% /\n"
    assert parse_df_output(df_text) == ("3.2G", "10G", "14G", 24.0)

    ps_text = (
        "  101 root     /maixapp/apps/launcher/launcher_daemon\n"
        "  420 root     python3 /maixapp/apps/pinea_deck/main.py\n"
    )
    assert parse_foreground_app(ps_text) == "pinea_deck"
    assert parse_foreground_app("  101 root /maixapp/apps/launcher/launcher_daemon\n  102 root /maixapp/apps/launcher/launcher\n") == "launcher"

    assert parse_busy_lock("EXISTS=1\nPID=987\nALIVE=1\n") == {"exists": True, "pid": 987, "alive": True}
    assert parse_busy_lock("EXISTS=0\n") == {"exists": False, "pid": None, "alive": False}


def test_parse_app_info_groups_and_preinstalled_protection() -> None:
    groups = parse_app_info(
        SAMPLE_APP_INFO,
        foreground_app="pinea_deck",
        preinstalled_authors=["Sipeed", "Sipeed Ltd", "ModelBest"],
        protected_app_ids=["launcher", "settings"],
    )
    custom_ids = [item["id"] for item in groups["custom"]]
    modelbest_ids = [item["id"] for item in groups["modelbest"]]
    sipeed_ids = [item["id"] for item in groups["sipeed"]]

    assert set(custom_ids) == {"pinea_deck", "my_demo"}
    assert modelbest_ids == ["minicpm_chat"]
    assert set(sipeed_ids) == {"launcher", "camera"}

    pinea_item = next(item for item in groups["custom"] if item["id"] == "pinea_deck")
    assert pinea_item["running"] is True
    assert pinea_item["removable"] is True
    assert all(item["removable"] is False for item in groups["modelbest"])
    assert all(item["removable"] is False for item in groups["sipeed"])


def test_usb_first_wifi_fallback_and_ssh_cmd_args(monkeypatch: pytest.MonkeyPatch) -> None:
    cfg = AppConfig(
        board=BoardConfig(
            hosts=["192.168.1.50", "10.79.64.1"],
            user="root",
            ssh_key_path="~/dummy_key",
            connect_timeout_s=3,
        )
    )
    manager = BoardSSHManager(cfg)
    cmd = manager.build_ssh_cmd("10.79.64.1", "true")
    assert cmd[:6] == ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=3", "-o"]
    assert "-i" in cmd
    assert "IdentitiesOnly=yes" in cmd
    assert cmd[-3:] == ["--", "root@10.79.64.1", "true"]

    attempted: list[str] = []

    def fake_run(argv: list[str], **_kwargs: object) -> subprocess.CompletedProcess[bytes]:
        target = argv[-2]
        attempted.append(target)
        if target.endswith("@10.79.64.1"):
            return subprocess.CompletedProcess(argv, 255, b"", b"No route to host")
        return subprocess.CompletedProcess(argv, 0, b"ok", b"")

    monkeypatch.setattr("pinea_deck.board_ssh.subprocess.run", fake_run)
    active_host, proc = manager.run_ssh("echo ok")
    assert attempted == ["root@10.79.64.1", "root@192.168.1.50"]
    assert active_host == "192.168.1.50"
    assert proc.stdout == b"ok"


def test_uninstall_blocks_preinstalled_and_removes_custom(monkeypatch: pytest.MonkeyPatch) -> None:
    cfg = AppConfig(board=BoardConfig(hosts=["10.79.64.1"]))
    manager = BoardSSHManager(cfg)

    # 静态保护：直接拦截 launcher，甚至无需访问板端
    with pytest.raises(PermissionError):
        manager.uninstall_custom_app("launcher")

    executed_cmds: list[str] = []

    def fake_run_ssh(remote_cmd: str, **_kwargs: object) -> tuple[str, subprocess.CompletedProcess[bytes]]:
        executed_cmds.append(remote_cmd)
        if "===APPINFO===" in remote_cmd:
            out = f"===FG===\n420 root python3 /maixapp/apps/my_demo/main.py\n===APPINFO===\n{SAMPLE_APP_INFO}\n"
            return "10.79.64.1", subprocess.CompletedProcess([], 0, out.encode("utf-8"), b"")
        return "10.79.64.1", subprocess.CompletedProcess([], 0, b"", b"")

    monkeypatch.setattr(manager, "run_ssh", fake_run_ssh)

    # 动态作者保护：即使 ID 不在静态名单，author=ModelBest / neucrack 也必须拦截
    with pytest.raises(PermissionError):
        manager.uninstall_custom_app("minicpm_chat")
    with pytest.raises(PermissionError):
        manager.uninstall_custom_app("camera")

    # 允许卸载 custom 应用，且会先停止前台再 rm -rf + gen_app_info + os.sync
    res = manager.uninstall_custom_app("my_demo")
    assert res["ok"] is True
    assert any("rm -rf /maixapp/apps/my_demo" in cmd and "gen_app_info.py" in cmd and "os.sync()" in cmd for cmd in executed_cmds)


def test_cleanup_all_custom_apps_never_touches_preinstalled(monkeypatch: pytest.MonkeyPatch) -> None:
    cfg = AppConfig(board=BoardConfig(hosts=["10.79.64.1"]))
    manager = BoardSSHManager(cfg)
    executed_cmds: list[str] = []

    def fake_run_ssh(remote_cmd: str, **_kwargs: object) -> tuple[str, subprocess.CompletedProcess[bytes]]:
        executed_cmds.append(remote_cmd)
        if "===APPINFO===" in remote_cmd:
            out = f"===FG===\n===APPINFO===\n{SAMPLE_APP_INFO}\n"
            return "10.79.64.1", subprocess.CompletedProcess([], 0, out.encode("utf-8"), b"")
        return "10.79.64.1", subprocess.CompletedProcess([], 0, b"", b"")

    monkeypatch.setattr(manager, "run_ssh", fake_run_ssh)
    res = manager.cleanup_all_custom_apps()
    assert res["ok"] is True
    assert set(res["removed"]) == {"pinea_deck", "my_demo"}
    rm_cmds = [cmd for cmd in executed_cmds if "rm -rf" in cmd]
    assert len(rm_cmds) == 1
    assert "/maixapp/apps/pinea_deck" in rm_cmds[0]
    assert "/maixapp/apps/my_demo" in rm_cmds[0]
    assert "launcher" not in rm_cmds[0]
    assert "minicpm_chat" not in rm_cmds[0]
    assert "camera" not in rm_cmds[0]


def test_deploy_archive_and_staging_script(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    board_dir = tmp_path / "board"
    board_dir.mkdir()
    (board_dir / "app.yaml").write_text("id: pinea_deck\n", encoding="utf-8")
    (board_dir / "main.py").write_text("print('hi')\n", encoding="utf-8")
    (board_dir / "__pycache__").mkdir()
    (board_dir / "__pycache__" / "main.cpython-312.pyc").write_bytes(b"pyc")
    (board_dir / "data").mkdir()
    (board_dir / "data" / "config.json").write_text("{}", encoding="utf-8")

    archive = create_board_archive(board_dir)
    with tarfile.open(fileobj=io.BytesIO(archive), mode="r:gz") as tar:
        names = set(tar.getnames())
    assert names == {"app.yaml", "main.py"}

    script = build_deploy_remote_script("/maixapp/apps", "http://10.79.64.2:8895/api/telemetry")
    assert "tar -oxzf - -C \"$STAGE\"" in script
    assert 'mv "$STAGE" "$TARGET"' in script
    assert "gen_app_info.py" in script
    assert "os.sync()" in script
    assert "http://10.79.64.2:8895/api/telemetry" in script

    cfg = AppConfig(board=BoardConfig(hosts=["10.79.64.1"]), product_root=tmp_path)
    manager = BoardSSHManager(cfg, product_root=tmp_path)
    monkeypatch.setattr(
        manager,
        "_server_endpoints",
        lambda: {"usb": "http://10.79.64.2:8895/api/telemetry", "lan": "http://192.168.1.8:8895/api/telemetry"},
    )
    calls: list[tuple[str, bool]] = []

    def fake_run_ssh(remote_cmd: str, **kwargs: object) -> tuple[str, subprocess.CompletedProcess[bytes]]:
        calls.append((remote_cmd, kwargs.get("stdin_bytes") is not None))
        return "10.79.64.1", subprocess.CompletedProcess([], 0, b"", b"")

    monkeypatch.setattr(manager, "run_ssh", fake_run_ssh)
    res = manager.deploy_pinea_deck(launch=True)
    assert res["ok"] is True
    assert res["telemetry_url"] == "http://10.79.64.2:8895/api/telemetry"
    assert res["launched"] is True
    assert any(has_stdin and "tar -oxzf -" in cmd for cmd, has_stdin in calls)
    assert any("switch_app" in cmd for cmd, _ in calls)


def test_external_deploy_and_power_action(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    proj_dir = tmp_path / "ext_proj"
    proj_dir.mkdir()
    cfg = AppConfig(
        board=BoardConfig(hosts=["10.79.64.1"]),
        external_projects=[
            ExternalProjectConfig(
                id="demo_ext",
                name="Demo External",
                description="Test deploy",
                cwd=str(proj_dir),
                command=["python3", "-c", "print('deployed-ok')"],
            ),
            ExternalProjectConfig(
                id="missing_cwd",
                name="Missing Dir",
                cwd=str(tmp_path / "not_exists"),
                command=["echo", "hi"],
            ),
        ],
    )
    manager = BoardSSHManager(cfg)

    with pytest.raises(KeyError):
        manager.run_external_deploy("unregistered")
    with pytest.raises(FileNotFoundError):
        manager.run_external_deploy("missing_cwd")

    monkeypatch.setattr(
        "pinea_deck.board_ssh.subprocess.run",
        lambda cmd, **_kwargs: subprocess.CompletedProcess(cmd, 0, "deployed-ok\n", ""),
    )
    ext_res = manager.run_external_deploy("demo_ext")
    assert ext_res["ok"] is True
    assert "deployed-ok" in ext_res["stdout"]

    # 电源指令校验与 sync
    with pytest.raises(ValueError):
        manager.power_action("halt_now")

    captured: list[str] = []
    monkeypatch.setattr(
        manager,
        "run_ssh",
        lambda cmd, **_kwargs: (captured.append(cmd) or ("10.79.64.1", subprocess.CompletedProcess([], 0, b"", b""))),
    )
    power_res = manager.power_action("reboot")
    assert power_res["ok"] is True
    assert power_res["action"] == "reboot"
    assert "os.sync()" in captured[0] and "reboot" in captured[0]
    assert "</dev/null >/dev/null 2>&1 &" in captured[0]

    # 连接不可达时返回离线而非抛异常
    monkeypatch.setattr(manager, "run_ssh", lambda *_a, **_kw: (_ for _ in ()).throw(BoardConnectionError("offline")))
    status = manager.get_status()
    assert status["online"] is False
    assert status["link_type"] == "offline"
    assert "offline" in status["error"]

    # 命令执行失败验证异常类型
    monkeypatch.setattr(
        "pinea_deck.board_ssh.subprocess.run",
        lambda cmd, **_kwargs: subprocess.CompletedProcess(cmd, 2, "", "boom"),
    )
    with pytest.raises(BoardCommandError):
        manager.run_external_deploy("demo_ext")


def _extract_python_c_snippets(shell_script: str) -> list[str]:
    tokens = shlex.split(shell_script)
    snippets: list[str] = []
    for idx in range(len(tokens) - 2):
        if tokens[idx] == "python3" and tokens[idx + 1] == "-c":
            snippets.append(tokens[idx + 2])
    return snippets


def test_remote_inline_python_scripts_compile_and_use_ps_eo(monkeypatch: pytest.MonkeyPatch) -> None:
    stop_script = build_stop_foreground_script("/maixapp/apps", target_app_id=None)
    launch_script = build_stop_foreground_script("/maixapp/apps", target_app_id="pinea_deck")
    deploy_script = build_deploy_remote_script("/maixapp/apps", "http://10.79.64.2:8895/api/telemetry")
    status_script = build_status_probe_script()

    for label, script in (
        ("stop", stop_script),
        ("launch", launch_script),
        ("deploy", deploy_script),
    ):
        snippets = _extract_python_c_snippets(script)
        assert snippets, f"{label} 脚本应包含内联 python3 -c 代码"
        for idx, snippet in enumerate(snippets):
            compile(snippet, f"<{label}-inline-{idx}>", "exec")

    # 禁止再使用 procps 下仅列当前 TTY 的 `ps w`
    assert '"ps", "-eo", "pid=,args="' in stop_script
    assert '"ps", "-eo", "pid=,args="' in launch_script
    assert "ps -eo pid=,args=" in status_script
    assert '"ps", "w"' not in stop_script
    assert '"ps", "w"' not in launch_script
    assert "ps w " not in status_script

    # 验证 list_apps 探针同样使用 `ps -eo pid=,args=`
    cfg = AppConfig(board=BoardConfig(hosts=["10.79.64.1"]))
    manager = BoardSSHManager(cfg)
    captured_cmds: list[str] = []

    def fake_run_ssh(cmd: str, **_kwargs: object) -> tuple[str, subprocess.CompletedProcess[bytes]]:
        captured_cmds.append(cmd)
        out = "===FG===\n  712 python3 /maixapp/apps/pinea_deck/main.py\n===APPINFO===\n" + SAMPLE_APP_INFO
        return "10.79.64.1", subprocess.CompletedProcess([], 0, out.encode("utf-8"), b"")

    monkeypatch.setattr(manager, "run_ssh", fake_run_ssh)
    apps = manager.list_apps()
    assert apps["foreground_app"] == "pinea_deck"
    assert captured_cmds and "ps -eo pid=,args=" in captured_cmds[0]
    assert "ps w " not in captured_cmds[0]


def test_parse_foreground_app_with_ps_eo_output() -> None:
    ps_eo_running_deck = (
        "    1 /sbin/init\n"
        "  288 /maixapp/apps/launcher/launcher_daemon\n"
        "  315 /maixapp/apps/launcher/launcher\n"
        "  904 python3 /maixapp/apps/pinea_deck/main.py\n"
        "  980 sh -c echo \"===FG===\"; ps -eo pid=,args=\n"
    )
    assert parse_foreground_app(ps_eo_running_deck) == "pinea_deck"

    ps_eo_only_launcher = (
        "    1 /sbin/init\n"
        "  288 /maixapp/apps/launcher/launcher_daemon\n"
        "  315 /maixapp/apps/launcher/launcher\n"
        "  999 sh -c TARGET_DIR=/maixapp/apps/pinea_deck; python3 -c 'from maix import app; app.switch_app(\"pinea_deck\")'\n"
    )
    assert parse_foreground_app(ps_eo_only_launcher) == "launcher"


def test_parse_app_info_corrupt_raises_board_command_error() -> None:
    with pytest.raises(BoardCommandError, match="app.info"):
        parse_app_info("not_a_section_header = broken\n")


def test_icon_relpath_validation_stats_and_inline_scripts_compile() -> None:
    assert validate_icon_relpath("icon.png") == ("icon.png", "image")
    assert validate_icon_relpath("assets/app_store.json") == ("assets/app_store.json", "lottie")
    assert validate_icon_relpath("assets\\camera.PNG") == ("assets/camera.PNG", "image")
    assert validate_icon_relpath("../etc/passwd.png") == ("", "none")
    assert validate_icon_relpath("/etc/icon.png") == ("", "none")
    assert validate_icon_relpath("main.py") == ("", "none")
    assert validate_icon_relpath("") == ("", "none")

    stats = parse_icon_stats(
        "pinea_deck\ticon.png\t1700000000:2048\n"
        "app_store\tassets/app_store.json\t1700000001:6450\n"
        "bad_id!\ticon.png\t1:2\n"
        "evil\t../../a.png\t1:2\n"
    )
    assert stats == {
        "pinea_deck": ("icon.png", "1700000000:2048"),
        "app_store": ("assets/app_store.json", "1700000001:6450"),
    }

    for label, script in (
        ("apps_probe", build_apps_probe_script("/maixapp/apps")),
        ("icon_tar", build_icon_tar_script("/maixapp/apps")),
    ):
        snippets = _extract_python_c_snippets(script)
        assert snippets, f"{label} 应包含内联 python3 -c 脚本"
        for idx, snippet in enumerate(snippets):
            compile(snippet, f"<{label}-inline-{idx}>", "exec")


def test_icon_batch_tar_sync_local_cache_offline_hit_and_invalidation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    sample_info = """
[basic]
version = 1

[pinea_deck]
id = pinea_deck
name = Pinea Deck
author = PineaDeck
icon = icon.png

[app_store]
id = app_store
name = App Store
author = Sipeed Ltd
icon = assets/app_store.json

[modelbest_update]
id = modelbest_update
name = ModelBest Update
author = ModelBest
"""
    sample_stats = (
        "pinea_deck\ticon.png\t1000:12\n"
        "app_store\tassets/app_store.json\t2000:22\n"
    )
    png_bytes = b"\x89PNG\r\n\x1a\nFAKE"
    lottie_bytes = b'{"v":"5.5","layers":[]}'

    def _make_tar(files: dict[str, bytes]) -> bytes:
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w:gz") as tf:
            for name, content in files.items():
                info = tarfile.TarInfo(name=name)
                info.size = len(content)
                tf.addfile(info, io.BytesIO(content))
        return buf.getvalue()

    cfg = AppConfig(board=BoardConfig(hosts=["10.79.64.1", "192.168.1.9"]), product_root=tmp_path)
    manager = BoardSSHManager(cfg, product_root=tmp_path)

    ssh_calls: list[tuple[str, str | None]] = []

    def fake_run_ssh(cmd: str, **kwargs: object) -> tuple[str, subprocess.CompletedProcess[bytes]]:
        ssh_calls.append((cmd, kwargs.get("host") if isinstance(kwargs.get("host"), str) else None))
        if "===APPINFO===" in cmd:
            out = (
                "===FG===\n  712 python3 /maixapp/apps/pinea_deck/main.py\n"
                "===APPINFO===\n" + sample_info + "\n===ICONSTAT===\n" + sample_stats
            )
            return "10.79.64.1", subprocess.CompletedProcess([], 0, out.encode("utf-8"), b"")
        if "tarfile.open" in cmd:
            tar_bytes = _make_tar({"pinea_deck.png": png_bytes, "app_store.json": lottie_bytes})
            return "10.79.64.1", subprocess.CompletedProcess([], 0, tar_bytes, b"")
        return "10.79.64.1", subprocess.CompletedProcess([], 0, b"", b"")

    monkeypatch.setattr(manager, "run_ssh", fake_run_ssh)

    apps = manager.list_apps()
    assert apps["online"] is True
    deck_item = apps["groups"]["custom"][0]
    store_item = apps["groups"]["sipeed"][0]
    upd_item = apps["groups"]["modelbest"][0]
    assert deck_item["icon_type"] == "image" and deck_item["icon_url"] == "/api/board/apps/pinea_deck/icon?v=1000:12"
    assert store_item["icon_type"] == "lottie" and store_item["icon_url"] == "/api/board/apps/app_store/icon?v=2000:22"
    assert upd_item["icon_type"] == "none" and upd_item["icon_url"] == ""
    assert len(ssh_calls) == 1

    # 首次读取任一图标触发单条 USB SSH 批量同步全部 2 个图标
    d1, mt1, etag1 = manager.get_app_icon("pinea_deck")
    assert d1 == png_bytes and mt1 == "image/png" and etag1 == 'W/"1000:12"'
    assert len(ssh_calls) == 2
    assert ssh_calls[1][1] == "10.79.64.1"

    # 第二个图标直接命中本地磁盘缓存（零新增 SSH）
    d2, mt2, etag2 = manager.get_app_icon("app_store")
    assert d2 == lottie_bytes and mt2.startswith("application/json") and etag2 == 'W/"2000:22"'
    assert len(ssh_calls) == 2

    # 无图标应用抛出 FileNotFoundError
    with pytest.raises(FileNotFoundError):
        manager.get_app_icon("modelbest_update")

    # 板端完全离线时，重启新实例依然能命中本地磁盘缓存
    offline_mgr = BoardSSHManager(cfg, product_root=tmp_path)
    monkeypatch.setattr(
        offline_mgr,
        "run_ssh",
        lambda *_a, **_kw: (_ for _ in ()).throw(BoardConnectionError("offline")),
    )
    off_data, off_mt, _ = offline_mgr.get_app_icon("pinea_deck")
    assert off_data == png_bytes and off_mt == "image/png"

    # 卸载移除缓存文件后不再命中
    manager._invalidate_cached_icons(["pinea_deck"], remove_files=True)
    assert not (tmp_path / "storage" / "icon_cache" / "files" / "pinea_deck.png").exists()

