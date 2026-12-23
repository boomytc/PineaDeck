# PineaDeck 开发规范

## 架构边界

- **Rust 核心工作区（`crates/`）**：
  - `crates/pinea-protocol/`：核心协议、配置模型、三切面插件清单与事件契约（零 IO / GUI 依赖）。
  - `crates/pinea-paths/`：跨平台 OS 标准目录解析（macOS / Linux XDG / Windows，支持 `PINEA_DECK_HOME` 与分项环境变量覆盖）。
  - `crates/pinea-device/`：纯 Rust `russh` SSH 传输与流式归档、凭据管理（内存 + 可选系统钥匙串）、USB/LAN 端点探测、实时投屏代理与 MaixApp 原子打包部署。
  - `crates/pinea-plugin-host/`：插件发现与错误隔离、配置原子持久化、外部进程托管与收紧至产物目录的动态 ESM 资产服务。
  - `crates/pinea-daemon/`：统一运行时 `DaemonRuntime`、Axum HTTP/WebSocket 网关、内置 `sys_monitor` 遥测采集与轮转日志中心（`<logs_dir>/daemon.log`）。
- **前端插件 SDK（`packages/plugin-sdk/`）**：`@pinea-deck/plugin-sdk`，提供动态 ESM 插件模块契约（`definePineaPlugin`、`PluginUiContext`）与受控回环 `PluginRpcClient`。
- **桌面工作台（`apps/desktop/`）**：Tauri v2 原生桌面壳（同进程托管 `DaemonRuntime`、系统托盘、单实例守护）+ React/TypeScript 工作台前端。
- **命令行工具（`apps/cli/`）**：`pinea` CLI，用于无头守护进程启停、跨平台标准目录查询、设备连接探测与插件管理。
- **原生板端 SDK（`board_sdk/pinea_board/`）**：纯 Python 标准库 + 懒加载 MaixPy API，零硬件依赖可桌面单测；部署时由 `pinea-device` 自动内联打包进每个插件的 MaixApp 目录，严禁修改板端全局 Python 环境。
- **插件与示范（`plugins/<id>/` + `examples/`）**：遵循三切面契约（`plugin.yaml` + 可选 `board/`、`service`、`ui/`），严禁在基座或桌面壳中硬编码具体业务插件的专属页面逻辑；`examples/external_process_plugin/` 提供零依赖外部进程插件范例。

## 安全与硬件铁律

1. **严格回环管控**：所有 `/api/daemon/*`、`/api/board/*`、`/api/plugins`、`/api/plugins/{id}/ui/*` 等管控与资产路由强制校验回环 TCP IP、回环 `Host`、同端口回环或 Tauri v2 可信 `Origin` 与 `Sec-Fetch-Site`，CORS 精确回显且严禁使用 `*`；仅各插件只读数据路由（如 `/api/plugins/sys_monitor/telemetry`）面向 USB/LAN 开放。
2. **凭据零落盘**：SSH 密码仅驻留进程内存（可选写入系统钥匙串 `keyring`），严禁写入 `config.yaml`、命令行参数、响应 JSON 或日志；板端通信统一走纯 Rust `russh`，严禁拼接外部 `ssh` 命令行。
3. **无危险前端注入**：`apps/desktop/`、`packages/plugin-sdk/` 与插件 `ui/` 严禁使用 `innerHTML`、`outerHTML`、`insertAdjacentHTML`、`document.write`、`eval(`、`new Function`，严禁引入外部 CDN 资源。
4. **板端渲染与释放**：`MaixCanvas` 绘制文本必须传 `thickness=-1`（实心填充）；所有板端应用退出时必须释放相机/按键/触控/屏幕句柄并执行 `os.sync()`；预装应用硬编码禁止卸载。

## 验证命令

```bash
make check
make test
make build
```
