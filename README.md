# Pinea Deck

面向松果 CAM（MaixCAM2 / AX630C）的**独立原生插件平台与桌面管控工作台**。

## 核心能力

- **设备连接与硬件管控**：支持 USB 直连与 Wi-Fi 局域网切换、在页面内配置 IP / 端口 / 账号、SSH 密钥或仅内存 `SSH_ASKPASS` 密码登录与一键写入免密公钥（密码永不落盘或回传）；实时监控板端 OS 内存、CMM 显存池、芯片温度与存储，支持安全重启与关机。
- **浏览器实时投屏与远程操控**：按需拉起板端低延迟画面流，支持鼠标点按/滑动、虚拟 Func 键短按/长按、截图与返回桌面；无观看者 3 秒自动停止采集进程。
- **原生应用管理与桌面编排**：读取板端全量应用与真实图标（含离线 Lottie 悬停动效），拖拽编排首屏 `3×2` 顺序并记忆续保，内置预装保护与自建应用一键清理。
- **原生插件平台（`plugins/` + `board_sdk/pinea_board/`）**：
  - 自动发现 `plugins/*/plugin.yaml` 及本地配置中的外部插件；
  - 部署时自动将 `board_sdk/pinea_board/`（实心字形画布、触控/Func 键、防掉电配置热重载、多端点轮询、按需扫码相机）内联打包为原生 MaixApp；
  - 插件可选挂载 PC 端 FastAPI 路由与声明式 `settings_schema`（工作台零前端代码自动渲染配置表单）。
- **内置首个参考插件 `sys_monitor`**：跨平台采集主机 CPU、内存、Swap、物理网卡、磁盘（适配 macOS APFS）、电池、温度与 GPU，配套 2.4″ `640×480` 深色 Bento 副屏与极简大时钟。

## 快速开始

```bash
# 1. 创建本地虚拟环境并安装依赖
make install

# 2. 启动工作台（默认监听 0.0.0.0:8895，管控接口强制仅本机回环访问）
make run
```

浏览器打开 `http://127.0.0.1:8895/`，点击顶栏状态胶囊配置板端连接（支持 USB 或 Wi-Fi），在右上角「插件」菜单一键部署 `系统监控副屏` 或调整其采集参数。

## 常用命令

| 命令 | 说明 |
| :--- | :--- |
| `make install` | 创建 `.venv` 并安装运行与开发依赖 |
| `make run` | 启动 Pinea Deck 基座与插件服务 |
| `make list-plugins` | 列出全部已发现的内置与外部插件 |
| `make deploy-plugin PLUGIN=sys_monitor` | 打包并原子部署指定原生插件到松果 CAM |
| `make lint` | 运行 `ruff` 静态检查与字节码编译校验 |
| `make test` | 运行全量 `pytest` 单元测试 |
| `make clean` | 清理缓存与临时运行产物（保留 `.venv` 与 `storage/.gitignore`） |
| `make clean-venv` | 删除本地 `.venv` |

## 延伸文档

- [插件开发指南](docs/插件开发指南.md)：开发新原生 MaixApp 插件、使用 `pinea_board` SDK 与挂载外部插件
- [松果 CAM 硬件与开发基线](docs/松果CAM硬件与开发基线.md)：实机内存/CMM 约束、实心字体、退出与刷盘铁律

## 许可证

[MIT](LICENSE)
