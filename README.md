# Pinea Deck

Pinea Deck 是一套面向桌面性能监控副屏与松果 CAM（MaixCAM / AX630C）板端管理的独立轻量工具，包含：

- **跨平台遥测采集与 FastAPI 服务**（macOS / Linux / Windows）：后台采集 CPU（总占用、单核、Load）、内存与 Swap、物理网卡实时吞吐（自动过滤虚拟网卡与板端 USB 虚拟段）、真实磁盘空间（适配 macOS APFS）、电池、温度与 GPU，通过 `GET/POST /api/telemetry` 提供只读 JSON 接口。
- **本机 Web 管理台**：深色磨砂工作台（默认 `http://127.0.0.1:8895/`），实时查看板端健康（OS 内存、CMM 池、芯片温度、存储、前台应用与忙锁）、**按需开启浏览器实时远程屏幕与鼠标点控/滑动/虚拟 Func 键**、切换或停止应用、一键部署板端副屏、归还前一键清理自建应用以及安全重启/软关机。
- **板端 MaixApp（`board/`）**：专为 2.4″ `640×480` 屏设计的深色 Bento 性能副屏与大时钟桌摆。

## 快速开始

```bash
# 1. 创建本地虚拟环境并安装依赖
make install

# 2. 按需创建 config.local.yaml 覆盖本机 SSH 密钥或板端 Wi-Fi 地址
#    示例见下方「本地配置」

# 3. 启动服务（Web 管理台仅允许本机回环访问管控接口）
make run
```

启动后在浏览器打开 `http://127.0.0.1:8895/`。

## 常用命令

| 命令 | 说明 |
| --- | --- |
| `make install` | 创建 `.venv` 并安装运行与开发依赖 |
| `make run` | 启动 FastAPI 遥测与本机管理服务 |
| `make deploy-board` | 打包 `board/` 并原子部署到板端 `/maixapp/apps/pinea_deck` |
| `make lint` | 运行 `ruff check` 与字节码编译检查 |
| `make test` | 运行 `pytest` 单元测试 |
| `make clean` | 清理缓存与临时运行产物（保留 `storage/.gitignore`） |
| `make clean-venv` | 删除本地 `.venv` |

CLI 快捷命令（通过 `.venv/bin/python -m pinea_deck.cli` 或 `.venv/bin/pinea-deck`）：

```bash
pinea-deck serve --port 8895
pinea-deck status --json
pinea-deck deploy-board
pinea-deck launch pinea_deck
pinea-deck cleanup --yes
```

## 本地配置（`config.local.yaml`）

`config.yaml` 为提交样板；本机私钥路径、板端 Wi-Fi 备用地址与外部项目部署指令请写入被忽略的 `config.local.yaml`：

```yaml
board:
  hosts:
    - "10.79.64.1"
    - "192.168.1.50"
  ssh_key_path: "~/.ssh/id_ed25519"

external_projects:
  - id: "demo_app"
    name: "自定义板端项目"
    description: "通过本地部署脚本同步并启动"
    cwd: "~/projects/demo_app"
    command: ["make", "deploy"]
    timeout_s: 120
```

支持的环境变量覆盖（均以 `PINEA_DECK_*` 开头）：
- `PINEA_DECK_CONFIG`：指定额外本地 YAML 覆盖文件路径
- `PINEA_DECK_HOST` / `PINEA_DECK_PORT`：服务监听地址与端口
- `PINEA_DECK_TELEMETRY_INTERVAL` / `PINEA_DECK_HOST_LABEL`：采样间隔与主机显示名
- `PINEA_DECK_BOARD_HOSTS`（逗号分隔）/ `PINEA_DECK_BOARD_USER` / `PINEA_DECK_SSH_KEY_PATH` / `PINEA_DECK_CONNECT_TIMEOUT`

## 安全边界

- `/api/telemetry` 仅提供只读性能快照，面向 USB 直连与局域网开放供副屏拉取。
- 所有 `/api/board/*` 管控路由（含 `WS /api/board/mirror/ws` 实时投屏、单帧截屏与远程输入注入）强制校验回环客户端 IP、回环 `Host` 头、同端口 `Origin` 头（WebSocket 强制非空）与 `Sec-Fetch-Site`，非本机或跨源访问统一拒绝；远程屏幕默认关闭，无观看者 3 秒自动停止板端采集进程。
- 预装应用（`launcher` 及 `Sipeed`、`ModelBest`、`neucrack` 等受保护应用）在服务端硬编码禁止卸载。
