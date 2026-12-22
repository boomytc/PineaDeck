"""Pinea Deck 原生插件发现、生命周期托管、参数持久化与 SDK 自动内联打包部署引擎。"""

from __future__ import annotations

from dataclasses import dataclass
import importlib.util
import io
import json
import logging
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import threading
from typing import Any, Callable, Protocol

from fastapi import APIRouter
import yaml

from pinea_deck.config import AppConfig, ExternalPluginConfig
from pinea_deck.core.board_ssh import APP_ID_RE, BoardCommandError, BoardSSHManager, validate_app_id
from pinea_deck.core.net_endpoints import build_endpoint_urls, resolve_endpoint_pair

logger = logging.getLogger("pinea_deck.plugin_host")

VALID_SETTING_TYPES = frozenset({"string", "number", "integer", "boolean", "string_list"})


@dataclass(frozen=True)
class PluginSettingField:
    key: str
    label: str
    field_type: str
    default: Any
    description: str = ""
    placeholder: str = ""
    min_value: float | None = None
    max_value: float | None = None
    step: float | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "key": self.key,
            "label": self.label,
            "type": self.field_type,
            "default": self.default,
            "description": self.description,
            "placeholder": self.placeholder,
            "min": self.min_value,
            "max": self.max_value,
            "step": self.step,
        }


@dataclass(frozen=True)
class PluginManifest:
    id: str
    name: str
    version: str
    description: str
    author: str
    kind: str  # "native_app" | "external_command"
    source: str  # "builtin" | "external"
    root_dir: Path | None
    board_dir: Path | None = None
    board_app_id: str = ""
    bundle_sdk: bool = True
    host_entry: str = ""
    endpoint_path: str = ""
    auto_sync_endpoint: bool = True
    settings_schema: tuple[PluginSettingField, ...] = ()
    external_cwd: str = ""
    external_command: tuple[str, ...] = ()
    external_timeout_s: int = 120


class PineaHostPlugin(Protocol):
    """Host 端插件协议：可选挂载路由、生命周期钩子、动态参数更新与工作台摘要。"""

    def mount(self, router: APIRouter) -> None: ...

    def start(self) -> None: ...

    def stop(self) -> None: ...

    def on_settings_changed(self, settings: dict[str, Any]) -> None: ...

    def get_summary(self) -> dict[str, Any] | None: ...


@dataclass
class PluginContext:
    plugin_id: str
    manifest: PluginManifest
    settings: dict[str, Any]
    storage_dir: Path
    server_port: int
    endpoints_resolver: Callable[[str], dict[str, str]]


def _parse_settings_schema(raw_items: Any) -> tuple[PluginSettingField, ...]:
    if not isinstance(raw_items, list):
        return ()
    fields: list[PluginSettingField] = []
    seen: set[str] = set()
    for item in raw_items:
        if not isinstance(item, dict):
            continue
        key = str(item.get("key", "")).strip()
        if not key or key in seen:
            continue
        field_type = str(item.get("type", "string")).strip().lower()
        if field_type not in VALID_SETTING_TYPES:
            raise ValueError(f"不支持的插件配置字段类型: {field_type!r} (key={key})")
        seen.add(key)
        fields.append(
            PluginSettingField(
                key=key,
                label=str(item.get("label", key)).strip() or key,
                field_type=field_type,
                default=item.get("default"),
                description=str(item.get("description", "")).strip(),
                placeholder=str(item.get("placeholder", "")).strip(),
                min_value=float(item["min"]) if item.get("min") is not None else None,
                max_value=float(item["max"]) if item.get("max") is not None else None,
                step=float(item["step"]) if item.get("step") is not None else None,
            )
        )
    return tuple(fields)


def load_plugin_manifest(plugin_dir: Path, *, source: str) -> PluginManifest:
    """读取并校验 `plugin.yaml` 插件清单。"""
    manifest_path = plugin_dir / "plugin.yaml"
    if not manifest_path.is_file():
        raise FileNotFoundError(f"缺少插件清单文件: {manifest_path}")
    raw = yaml.safe_load(manifest_path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise ValueError(f"plugin.yaml 顶层必须为字典: {manifest_path}")

    plugin_id = str(raw.get("id", "")).strip()
    if not APP_ID_RE.fullmatch(plugin_id):
        raise ValueError(f"非法插件 ID: {plugin_id!r} ({manifest_path})")

    name = str(raw.get("name", plugin_id)).strip() or plugin_id
    version = str(raw.get("version", "0.1.0")).strip() or "0.1.0"
    description = str(raw.get("description", "")).strip()
    author = str(raw.get("author", "PineaDeck")).strip() or "PineaDeck"

    board_raw = raw.get("board") if isinstance(raw.get("board"), dict) else {}
    board_rel = str(board_raw.get("dir", "board")).strip()
    board_dir = (plugin_dir / board_rel).resolve() if board_rel else None
    if board_dir is not None and not board_dir.is_dir():
        board_dir = None
    board_app_id = validate_app_id(str(board_raw.get("app_id", plugin_id)).strip() or plugin_id)
    bundle_sdk = bool(board_raw.get("bundle_sdk", True))

    host_raw = raw.get("host") if isinstance(raw.get("host"), dict) else {}
    host_entry = str(host_raw.get("entry", "")).strip()
    endpoint_path = str(host_raw.get("endpoint_path", "")).strip()
    if endpoint_path and not endpoint_path.startswith("/"):
        endpoint_path = "/" + endpoint_path
    auto_sync_endpoint = bool(host_raw.get("auto_sync_endpoint", bool(endpoint_path)))

    settings_schema = _parse_settings_schema(raw.get("settings_schema"))

    return PluginManifest(
        id=plugin_id,
        name=name,
        version=version,
        description=description,
        author=author,
        kind="native_app",
        source=source,
        root_dir=plugin_dir.resolve(),
        board_dir=board_dir,
        board_app_id=board_app_id,
        bundle_sdk=bundle_sdk,
        host_entry=host_entry,
        endpoint_path=endpoint_path,
        auto_sync_endpoint=auto_sync_endpoint,
        settings_schema=settings_schema,
    )


def validate_plugin_settings(
    schema: tuple[PluginSettingField, ...],
    incoming: dict[str, Any],
    *,
    base: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """按插件声明的 `settings_schema` 校验并规范化配置项。"""
    result: dict[str, Any] = {}
    base_map = base or {}
    schema_map = {f.key: f for f in schema}

    for key in incoming:
        if key not in schema_map:
            raise ValueError(f"未知插件配置项: {key}")

    for field in schema:
        raw_val = incoming.get(field.key, base_map.get(field.key, field.default))
        if field.field_type == "string":
            val: Any = "" if raw_val is None else str(raw_val).strip()
        elif field.field_type == "boolean":
            if isinstance(raw_val, bool):
                val = raw_val
            elif isinstance(raw_val, str):
                val = raw_val.strip().lower() in {"1", "true", "yes", "on"}
            else:
                val = bool(raw_val)
        elif field.field_type == "integer":
            try:
                val = int(raw_val)
            except (TypeError, ValueError) as exc:
                raise ValueError(f"{field.label} 必须为整数") from exc
            if field.min_value is not None and val < field.min_value:
                raise ValueError(f"{field.label} 不能小于 {int(field.min_value)}")
            if field.max_value is not None and val > field.max_value:
                raise ValueError(f"{field.label} 不能大于 {int(field.max_value)}")
        elif field.field_type == "number":
            try:
                val = float(raw_val)
            except (TypeError, ValueError) as exc:
                raise ValueError(f"{field.label} 必须为数字") from exc
            if field.min_value is not None and val < field.min_value:
                raise ValueError(f"{field.label} 不能小于 {field.min_value}")
            if field.max_value is not None and val > field.max_value:
                raise ValueError(f"{field.label} 不能大于 {field.max_value}")
        elif field.field_type == "string_list":
            if raw_val is None:
                val = []
            elif isinstance(raw_val, str):
                val = [part.strip() for part in raw_val.split(",") if part.strip()]
            elif isinstance(raw_val, list):
                val = [str(item).strip() for item in raw_val if str(item).strip()]
            else:
                raise ValueError(f"{field.label} 必须为逗号分隔字符串或列表")
        else:
            val = raw_val
        result[field.key] = val
    return result


def create_plugin_board_archive(
    board_dir: Path,
    *,
    sdk_package_dir: Path | None = None,
) -> bytes:
    """将插件的 `board/` 目录打包为 tar.gz，并按需内联 `board_sdk/pinea_board/`。"""
    if not board_dir.is_dir():
        raise FileNotFoundError(f"板端插件目录不存在: {board_dir}")
    for required in ("main.py", "app.yaml"):
        if not (board_dir / required).is_file():
            raise FileNotFoundError(f"板端插件目录缺少必需文件: {board_dir / required}")

    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        for path in sorted(board_dir.rglob("*")):
            rel = path.relative_to(board_dir)
            if any(part in {"__pycache__", ".pytest_cache", "data"} for part in rel.parts):
                continue
            if path.suffix in {".pyc", ".pyo"}:
                continue
            tar.add(path, arcname=rel.as_posix(), recursive=False)

        if sdk_package_dir is not None and sdk_package_dir.is_dir():
            sdk_name = sdk_package_dir.name
            for path in sorted(sdk_package_dir.rglob("*")):
                rel = path.relative_to(sdk_package_dir)
                if any(part in {"__pycache__", ".pytest_cache"} for part in rel.parts):
                    continue
                if path.suffix in {".pyc", ".pyo"}:
                    continue
                arcname = f"{sdk_name}/{rel.as_posix()}"
                tar.add(path, arcname=arcname, recursive=False)

    return buf.getvalue()


def _load_host_plugin_instance(manifest: PluginManifest, ctx: PluginContext) -> PineaHostPlugin | None:
    if not manifest.host_entry or manifest.root_dir is None:
        return None
    entry_path = (manifest.root_dir / manifest.host_entry).resolve()
    if not entry_path.is_file():
        raise FileNotFoundError(f"插件 Host 入口不存在: {entry_path}")

    plugin_root_str = str(manifest.root_dir)
    if plugin_root_str not in sys.path:
        sys.path.insert(0, plugin_root_str)

    # 注册独立命名空间包，避免不同插件的 host/*.py 互相冲突
    pkg_name = f"pinea_plugin_{manifest.id}"
    host_dir = entry_path.parent
    if host_dir.name == "host":
        host_pkg_name = f"{pkg_name}.host"
        for mod_name, mod_dir in ((pkg_name, manifest.root_dir), (host_pkg_name, host_dir)):
            if mod_name not in sys.modules:
                pkg_spec = importlib.util.spec_from_file_location(
                    mod_name,
                    str(mod_dir / "__init__.py") if (mod_dir / "__init__.py").is_file() else None,
                    submodule_search_locations=[str(mod_dir)],
                )
                if pkg_spec is not None:
                    pkg_mod = importlib.util.module_from_spec(pkg_spec)
                    sys.modules[mod_name] = pkg_mod
        module_name = f"{host_pkg_name}.{entry_path.stem}"
    else:
        module_name = f"{pkg_name}.{entry_path.stem}"

    spec = importlib.util.spec_from_file_location(module_name, str(entry_path))
    if spec is None or spec.loader is None:
        raise RuntimeError(f"无法加载插件模块: {entry_path}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[module_name] = module
    spec.loader.exec_module(module)

    factory = getattr(module, "create_plugin", None)
    if not callable(factory):
        raise RuntimeError(f"插件 Host 入口必须暴露 create_plugin(ctx): {entry_path}")
    return factory(ctx)


class PluginHost:
    """Pinea Deck 插件宿主：负责自动发现、Host 路由与生命周期挂载、设置持久化、打包部署与端点同步。"""

    def __init__(
        self,
        config: AppConfig,
        board_manager: BoardSSHManager,
        *,
        plugins_dir: Path | None = None,
        sdk_package_dir: Path | None = None,
    ) -> None:
        self._config = config
        self._board_manager = board_manager
        self._product_root = config.product_root.resolve()
        self._plugins_dir = (plugins_dir or (self._product_root / "plugins")).resolve()
        self._sdk_package_dir = (sdk_package_dir or (self._product_root / "board_sdk" / "pinea_board")).resolve()
        self._storage_dir = self._product_root / "storage" / "plugins"
        self._lock = threading.RLock()

        self._manifests: dict[str, PluginManifest] = {}
        self._settings: dict[str, dict[str, Any]] = {}
        self._instances: dict[str, PineaHostPlugin] = {}
        self._started = False

        self.discover()

    def _settings_file(self, plugin_id: str) -> Path:
        return self._storage_dir / f"{plugin_id}.json"

    def _load_saved_settings(self, manifest: PluginManifest) -> dict[str, Any]:
        saved: dict[str, Any] = {}
        path = self._settings_file(manifest.id)
        if path.is_file():
            try:
                raw = json.loads(path.read_text(encoding="utf-8"))
                if isinstance(raw, dict):
                    saved = raw
            except (OSError, ValueError):
                saved = {}
        return validate_plugin_settings(manifest.settings_schema, {}, base=saved)

    def _save_settings(self, plugin_id: str, values: dict[str, Any]) -> None:
        self._storage_dir.mkdir(parents=True, exist_ok=True)
        path = self._settings_file(plugin_id)
        tmp = path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(values, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        os.replace(tmp, path)

    def _register_manifest(self, manifest: PluginManifest) -> None:
        settings = self._load_saved_settings(manifest)
        self._manifests[manifest.id] = manifest
        self._settings[manifest.id] = settings
        if manifest.host_entry:
            ctx = PluginContext(
                plugin_id=manifest.id,
                manifest=manifest,
                settings=dict(settings),
                storage_dir=self._storage_dir / manifest.id,
                server_port=self._config.server.port,
                endpoints_resolver=lambda path: build_endpoint_urls(self._config.server.port, path),
            )
            instance = _load_host_plugin_instance(manifest, ctx)
            if instance is not None:
                self._instances[manifest.id] = instance

    def _register_external_command(self, ext: ExternalPluginConfig) -> None:
        if not ext.id or not APP_ID_RE.fullmatch(ext.id):
            logger.warning("忽略非法外部插件 ID: %r", ext.id)
            return
        manifest = PluginManifest(
            id=ext.id,
            name=ext.name or ext.id,
            version="external",
            description=ext.description,
            author="External",
            kind="external_command",
            source="external",
            root_dir=ext.resolved_cwd(),
            board_app_id=ext.id,
            bundle_sdk=False,
            external_cwd=ext.cwd,
            external_command=tuple(ext.command),
            external_timeout_s=ext.timeout_s,
        )
        self._manifests[manifest.id] = manifest
        self._settings[manifest.id] = {}

    def discover(self) -> None:
        """扫描内置 `plugins/*/plugin.yaml` 及 `config.external_plugins`。"""
        with self._lock:
            self._manifests.clear()
            self._settings.clear()
            self._instances.clear()

            if self._plugins_dir.is_dir():
                for child in sorted(self._plugins_dir.iterdir()):
                    if not child.is_dir() or not (child / "plugin.yaml").is_file():
                        continue
                    try:
                        manifest = load_plugin_manifest(child, source="builtin")
                        self._register_manifest(manifest)
                    except Exception as exc:
                        logger.warning("加载内置插件失败 (%s): %s", child.name, exc)

            for ext in self._config.external_plugins:
                ext_path = ext.resolved_path()
                if ext_path is not None and (ext_path / "plugin.yaml").is_file():
                    try:
                        manifest = load_plugin_manifest(ext_path, source="external")
                        self._register_manifest(manifest)
                    except Exception as exc:
                        logger.warning("加载外部原生插件失败 (%s): %s", ext_path, exc)
                else:
                    self._register_external_command(ext)

    def mount_routers(self, app_router: APIRouter) -> None:
        """将所有带 Host 模块的插件路由挂载到 `/api/plugins/<plugin_id>`。"""
        with self._lock:
            for plugin_id, instance in self._instances.items():
                sub_router = APIRouter(prefix=f"/api/plugins/{plugin_id}")
                instance.mount(sub_router)
                app_router.include_router(sub_router)

    def start(self) -> None:
        with self._lock:
            if self._started:
                return
            for plugin_id, instance in self._instances.items():
                try:
                    instance.start()
                except Exception as exc:
                    logger.warning("启动插件 %s 失败: %s", plugin_id, exc)
            self._started = True

    def stop(self) -> None:
        with self._lock:
            if not self._started:
                return
            for plugin_id, instance in self._instances.items():
                try:
                    instance.stop()
                except Exception as exc:
                    logger.warning("停止插件 %s 失败: %s", plugin_id, exc)
            self._started = False

    def get_manifest(self, plugin_id: str) -> PluginManifest:
        cleaned = validate_app_id(plugin_id)
        with self._lock:
            manifest = self._manifests.get(cleaned)
        if manifest is None:
            raise KeyError(f"未找到插件: {cleaned}")
        return manifest

    def get_instance(self, plugin_id: str) -> PineaHostPlugin | None:
        with self._lock:
            return self._instances.get(plugin_id)

    def get_plugin_pairing(self, plugin_id: str) -> dict[str, Any]:
        manifest = self.get_manifest(plugin_id)
        if not manifest.endpoint_path:
            return {"plugin_id": manifest.id, "primary": "", "usb": "", "lan": ""}
        endpoints = build_endpoint_urls(self._config.server.port, manifest.endpoint_path)
        primary = endpoints["usb"] or endpoints["lan"]
        return {
            "plugin_id": manifest.id,
            "primary": primary,
            "usb": endpoints["usb"],
            "lan": endpoints["lan"],
        }

    def list_plugins(self) -> list[dict[str, Any]]:
        """返回所有已发现插件的清单、配置、实时 Host 摘要与配对地址。"""
        with self._lock:
            items: list[dict[str, Any]] = []
            for plugin_id, manifest in self._manifests.items():
                instance = self._instances.get(plugin_id)
                summary = None
                if instance is not None:
                    try:
                        summary = instance.get_summary()
                    except Exception as exc:
                        logger.warning("读取插件 %s 摘要失败: %s", plugin_id, exc)

                pairing = self.get_plugin_pairing(plugin_id) if manifest.endpoint_path else None
                available = True
                if manifest.kind == "external_command":
                    cwd_path = Path(manifest.external_cwd).expanduser() if manifest.external_cwd else None
                    available = bool(cwd_path and cwd_path.is_dir() and manifest.external_command)

                items.append(
                    {
                        "id": manifest.id,
                        "name": manifest.name,
                        "version": manifest.version,
                        "description": manifest.description,
                        "author": manifest.author,
                        "kind": manifest.kind,
                        "source": manifest.source,
                        "board_app_id": manifest.board_app_id,
                        "has_board": manifest.board_dir is not None,
                        "has_host": instance is not None,
                        "endpoint_path": manifest.endpoint_path,
                        "pairing": pairing,
                        "settings_schema": [f.to_dict() for f in manifest.settings_schema],
                        "settings": dict(self._settings.get(plugin_id, {})),
                        "summary": summary,
                        "available": available,
                    }
                )
            return items

    def update_settings(self, plugin_id: str, values: dict[str, Any]) -> dict[str, Any]:
        """校验、持久化并热更新插件配置。"""
        manifest = self.get_manifest(plugin_id)
        with self._lock:
            current = dict(self._settings.get(manifest.id, {}))
            validated = validate_plugin_settings(manifest.settings_schema, values, base=current)
            self._save_settings(manifest.id, validated)
            self._settings[manifest.id] = validated
            instance = self._instances.get(manifest.id)
        if instance is not None:
            instance.on_settings_changed(dict(validated))
        return {
            "ok": True,
            "plugin_id": manifest.id,
            "settings": validated,
            "message": f"已保存 {manifest.name} 配置",
        }

    def deploy_plugin(self, plugin_id: str, *, launch: bool = True) -> dict[str, Any]:
        """将指定原生插件打包（自动内联 board_sdk）并原子部署至板端，或触发外部插件部署命令。"""
        manifest = self.get_manifest(plugin_id)
        if manifest.kind == "external_command":
            return self._deploy_external_command(manifest)

        if manifest.board_dir is None:
            raise ValueError(f"插件 {manifest.id} 不包含板端应用目录")

        sdk_dir = self._sdk_package_dir if manifest.bundle_sdk else None
        archive_bytes = create_plugin_board_archive(manifest.board_dir, sdk_package_dir=sdk_dir)

        active_host, _ = self._board_manager.run_ssh("true")
        endpoint_url = ""
        fallback_urls: list[str] = []
        if manifest.endpoint_path:
            endpoint_url, fallback_urls = resolve_endpoint_pair(
                active_host,
                self._config.server.port,
                manifest.endpoint_path,
            )

        result = self._board_manager.deploy_board_archive(
            manifest.board_app_id,
            archive_bytes,
            endpoint_url=endpoint_url,
            fallback_urls=fallback_urls,
            launch=launch,
            host=active_host,
        )
        result["plugin_id"] = manifest.id
        result["plugin_name"] = manifest.name
        return result

    def _deploy_external_command(self, manifest: PluginManifest) -> dict[str, Any]:
        cwd = Path(manifest.external_cwd).expanduser() if manifest.external_cwd else None
        if cwd is None or not cwd.is_dir() or not manifest.external_command:
            raise FileNotFoundError(f"外部插件 {manifest.id} 的目录或部署命令不可用: {manifest.external_cwd}")
        try:
            proc = subprocess.run(
                list(manifest.external_command),
                cwd=str(cwd),
                capture_output=True,
                text=True,
                timeout=manifest.external_timeout_s,
                check=False,
            )
        except subprocess.TimeoutExpired as exc:
            raise BoardCommandError(f"外部插件 {manifest.name} 部署超时（>{manifest.external_timeout_s}s）") from exc
        except OSError as exc:
            raise BoardCommandError(f"无法执行外部插件部署命令: {exc}") from exc

        output = (proc.stdout + "\n" + proc.stderr).strip()
        if proc.returncode != 0:
            raise BoardCommandError(f"外部插件 {manifest.name} 部署失败（exit={proc.returncode}）: {output[-400:]}")
        return {
            "ok": True,
            "plugin_id": manifest.id,
            "plugin_name": manifest.name,
            "output": output[-2000:],
            "message": f"已完成外部插件 {manifest.name} 部署",
        }

    def sync_all_board_endpoints(self, *, host: str | None = None) -> list[str]:
        """当设备连接变更时，为所有已安装且声明自动同步的板端原生插件推送最新主/备端点。"""
        synced: list[str] = []
        with self._lock:
            targets = [
                m
                for m in self._manifests.values()
                if m.kind == "native_app" and m.board_dir is not None and m.endpoint_path and m.auto_sync_endpoint
            ]
        if not targets:
            return synced

        try:
            active_host, _ = self._board_manager.run_ssh("true", host=host, timeout_s=8)
        except Exception:
            return synced

        for manifest in targets:
            primary, fallbacks = resolve_endpoint_pair(
                active_host,
                self._config.server.port,
                manifest.endpoint_path,
            )
            if not primary:
                continue
            if self._board_manager.sync_app_endpoints(
                manifest.board_app_id,
                primary,
                fallback_urls=fallbacks,
                host=active_host,
            ):
                synced.append(manifest.id)
        return synced
