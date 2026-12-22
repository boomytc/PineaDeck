# Pinea Deck 开发规范

## 架构边界

- **纯净基座（`src/pinea_deck/`）**：只负责设备连接/SSH（`core/board_ssh.py`）、实时投屏操控（`core/board_mirror.py`）、USB/LAN 端点探测（`core/net_endpoints.py`）、插件发现/托管/打包引擎（`core/plugin_host.py`）与极简 Web 工作台（`web/`）。严禁在基座核心硬编码任何具体业务插件逻辑。
- **原生板端 SDK（`board_sdk/pinea_board/`）**：纯标准库 + 懒加载 MaixPy API，确保在 macOS/Linux/Windows 桌面侧零硬件依赖可单测；部署时由 `PluginHost` 自动内联打包到每个插件的 MaixApp 目录，严禁修改板端全局 Python 环境。
- **插件模块（`plugins/<id>/`）**：每个插件必须提供 `plugin.yaml`；可选提供 `host/plugin.py`（暴露 `create_plugin(ctx)`）与 `board/`（含 `app.yaml` 与 `main.py`）。

## 安全与硬件铁律

1. **严格回环管控**：所有 `/api/board/*` 与 `/api/plugins` 管控路由强制校验回环 IP、回环 `Host`、同端口 `Origin` 与 `Sec-Fetch-Site`；仅各插件自行挂载的只读数据路由（如 `/api/plugins/sys_monitor/telemetry`）面向 USB/LAN 开放。
2. **凭据零落盘**：SSH 密码仅驻留进程内存并通过临时 `0700` `SSH_ASKPASS` 脚本传递给 OpenSSH，严禁写入 `config.local.yaml`、命令行参数或响应 JSON。
3. **无危险前端注入**：`web/static/*.js` 严禁使用 `innerHTML`、`outerHTML`、`insertAdjacentHTML`、`document.write`、`eval(`、`new Function`，严禁引入外部 CDN 资源。
4. **板端渲染与释放**：`MaixCanvas` 绘制文本必须使用 `thickness=-1`（实心填充）；所有板端应用退出时必须释放相机/按键/触控/屏幕句柄并执行 `os.sync()`；预装应用硬编码禁止卸载。

## 验证命令

```bash
make lint
make test
node --check src/pinea_deck/web/static/app.js
```
