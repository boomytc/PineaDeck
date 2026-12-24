# PineaDeck

面向松果 CAM（MaixCAM2 / AX630C）的跨平台桌面管控工作台、无头守护进程与 Pi 式三切面原生插件平台。

## 架构亮点

- **Pi 式分层 Rust 工作区（`crates/`）**：协议模型、跨平台 OS 目录、纯 Rust `russh` 设备直连与流式原子打包、错误隔离插件宿主、Axum HTTP/WS 守护进程逐层解耦；单二进制零外部 `ssh` 可执行文件依赖。
- **原生桌面工作台（`apps/desktop/`）**：Electron 主进程（独立 Rust 服务、系统托盘常驻、单实例保护）+ React/TypeScript 工作台，动态加载插件 ESM 页面、声明式表单与本机回环外部 Web 面板。
- **无头 CLI（`apps/cli/`）**：`pinea` 跨平台命令行工具，支持独立启动/停止后台守护进程，也支持直接附着桌面端或无头实例查询目录、探测设备、热重载与部署插件。
- **三切面插件与双端 SDK（`plugins/` + `examples/` + `board_sdk/pinea_board/` + `packages/plugin-sdk/`）**：每个插件按需自由组合 `board`（原生 MaixApp）、`service`（内置或外部托管进程）与 `ui`（动态 ESM / 声明式表单 / 外部回环面板）。仓库内置完整三切面样板 `plugins/sys_monitor/` 与零依赖外部进程示范 `examples/external_process_plugin/`。

## 快速开始

前置依赖：Rust 工具链（`cargo`）、Node.js 22.12+ 与 `pnpm` 11；如需运行板端 Python SDK 单测与 lint，准备 Python 3.10+（推荐仓库内 `.venv` 安装 `pyyaml`、`pytest`、`ruff`）。首次运行会自动在操作系统标准配置目录生成 `config.yaml`（支持 `PINEA_DECK_HOME` 覆写）。

```bash
# 1. 安装前端与插件 SDK 依赖
pnpm install

# 2. 启动原生桌面工作台（自动构建前端、Rust 服务和 Electron 主进程）
make dev
```

也可以以无头模式运行守护进程并通过 `pinea` CLI 操控（Windows PowerShell 请将 `./target/debug/pinea` 替换为 `.\target\debug\pinea.exe`）：

```bash
# 构建前端产物、pinea 与 Electron 主进程
make build

# 终端 1：启动无头守护进程（默认监听 0.0.0.0:8895，管控接口强制仅允许本机回环访问）
./target/debug/pinea daemon start

# 终端 2：查看跨平台标准目录、设备连接与插件状态
./target/debug/pinea paths --json
./target/debug/pinea daemon status --json
./target/debug/pinea device status --scan
./target/debug/pinea plugin list
./target/debug/pinea plugin deploy sys_monitor
./target/debug/pinea daemon stop
```

## 桌面运行与打包

Electron 启动随附的 `pinea desktop` 子进程。Rust 绑定端口后通过私有管道报告实际端口和托盘状态。工作台、插件资源、HTTP 和 WebSocket 共用同一回环源。窗口启用沙箱与上下文隔离，不加载原生桥接脚本。动态 ESM 插件与工作台共享页面上下文，只应安装可信插件。

- 开启静默启动后，托盘可用时按需创建窗口。最小化或隐藏窗口会停止投屏，重新打开后可手动启动。设备服务和板端遥测继续运行。
- 关窗收到托盘后，默认在 3 分钟后释放空闲窗口，重新打开时恢复页面地址。未保存的排序和检测到输入的页面会阻止自动释放。彻底退出时不保存表单内容。
- 退出时关闭父进程管道，Rust 释放投屏和托管插件。桌面端不接管其他 CLI 实例。子进程意外停止时，桌面端尝试一次自动重启，内存密码需重新输入。
- 只调试前端时可先启动无头服务，再运行 `pnpm --filter @pinea-deck/desktop run dev:web`。Vite 默认代理到 `127.0.0.1:8895`，可用 `PINEA_DEV_PORT` 指定其他端口。
- `make smoke` 需要图形会话，使用临时应用目录。执行 `make pack` 构建应用目录，或执行 `make package` 生成本机平台的 DMG、NSIS 或 AppImage。产物位于 `apps/desktop/release/`。每个平台使用本机架构的 Rust 二进制，默认不发布。
- 应用图标和托盘图标由 `apps/desktop/icons/mark.svg` 生成。macOS 安装 librsvg 和 ImageMagick 后可运行 `bash apps/desktop/icons/render.sh` 重新生成。

## 设备连接与升级

首次连接时，PineaDeck 会按主机地址和 SSH 端口自动记录主机公钥指纹，记录位于 `<config_dir>/host_keys/`。首次连接请使用可信链路。USB 与局域网地址分别记录。指纹变化时，客户端会在发送登录凭据前停止连接。更换设备或重刷系统后，请先独立核对新设备的身份，再移走错误提示中的单个旧记录并重新连接。

桌面端口被占用时，工作台临时改用回环端口。此时可继续本地管理，连接和部署会保留已有板端遥测地址。要恢复自动同步，请释放原端口并重启工作台。CLI 的 `--host` 和 `--port` 只影响本次运行。

## 目录结构

| 路径 | 职责 |
| :--- | :--- |
| `crates/pinea-protocol` | 协议契约、配置模型、三切面插件清单与事件定义（零 IO/GUI 依赖） |
| `crates/pinea-paths` | macOS / Linux XDG / Windows 标准应用目录与环境变量覆盖 |
| `crates/pinea-device` | 纯 Rust `russh` 连接与流式归档、凭据管理、端点探测、投屏代理与 MaixApp 原子打包 |
| `crates/pinea-plugin-host` | 插件发现与错误隔离、配置原子持久化、外部进程托管与受限 ESM 资产服务 |
| `crates/pinea-daemon` | 统一后台运行时、Axum HTTP/WebSocket 网关、内置 `sys_monitor` 采集与轮转日志中心 |
| `packages/plugin-sdk` | `@pinea-deck/plugin-sdk` 动态 ESM 插件契约与安全回环 RPC 客户端 |
| `apps/desktop` | Electron 桌面壳与 React + TypeScript 工作台 |
| `apps/cli` | `pinea` 跨平台命令行工具 |
| `board_sdk/pinea_board` | 松果 CAM 原生板端 Python SDK（部署时自动内联打包，零全局环境污染） |
| `plugins/sys_monitor` | 内置三切面参考插件（板端副屏 + 遥测服务 + 动态 ESM 前端） |
| `examples/external_process_plugin` | 零外部依赖的外部托管进程插件最小范例（健康探活 + 日志流 + 外部 Web 面板） |
| `tests/` | 板端 SDK 与 `sys_monitor` 板端全生命周期单测 |

## 常用命令

| 命令（macOS / Linux） | Windows（PowerShell 等价命令） | 说明 |
| :--- | :--- | :--- |
| `make check` | `cargo clippy --workspace --all-targets -- -D warnings; pnpm run check; python -m ruff check board_sdk plugins tests examples` | 静态检查与类型校验 |
| `make test` | `cargo test --workspace; pnpm run test; python -m pytest tests/test_board_sdk_and_sys_monitor.py` | 全量离线单元测试（含零危险 DOM/CDN 扫描） |
| `make build` | `pnpm run build; cargo build --workspace` | 构建工作台、Electron 主进程和 `pinea` |
| `make dev` | `pnpm run build; cargo build --workspace; pnpm --filter @pinea-deck/desktop run dev` | 启动 Electron 工作台 |
| `make run-daemon` | `cargo run -p pinea-cli -- daemon start` | 前台启动无头守护进程 |
| `make clean` | 手动清理 `packages/*/dist`、`apps/desktop/dist`、`plugins/*/ui/dist` | 清理 Python 与前端构建缓存（保留 `.venv`、`node_modules` 与 `target`） |

## 延伸文档

- [插件开发指南](docs/插件开发指南.md)：三切面插件契约、`@pinea-deck/plugin-sdk` 打包规范、`pinea_board` SDK 与外部进程插件 1 分钟接入
- [松果 CAM 硬件与开发基线](docs/松果CAM硬件与开发基线.md)：实机内存/CMM 约束、实心字体、退出与刷盘铁律
- [外部进程插件示范](examples/external_process_plugin/plugin.yaml)：直接挂载即可运行、探活、采日志与打开回环状态页的最小范例

## 许可证

[MIT](LICENSE)
