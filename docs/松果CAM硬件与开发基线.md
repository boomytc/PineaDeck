# 松果 CAM（MaixCAM2 / AX630C）硬件与开发基线

本文档沉淀 Pinea Deck 在松果 CAM 真机上实测验证的硬件边界与避坑结论，供后续原生插件开发直接复用。

## 1. 硬件与显示基线

- **屏幕**：2.4″ IPS 触控屏，物理分辨率 `640×480`（横屏，333 PPI），触控驱动坐标与逻辑坐标映射由 `board_mirror_agent.py` 和 MaixPy `touchscreen.TouchScreen()` 处理。
- **内存与显存**：OS 内存约 480 MB，独立 CMM 媒体显存池 `512 MiB`。
  - **摄像头铁律**：非视觉/非扫码态严禁打开摄像头，按需开启 `320×240` 并在成功、取消、异常或退出时严格调用 `cam.close()`，避免占用 CMM 或导致其他应用启动失败。
- **字体渲染铁律**：
  - 优先加载板端预装中文字体 `/maixapp/share/font/SourceHanSansCN-Regular.otf`。
  - 调用 `maix.image.Image.draw_string()` 与 `string_size()` **必须传 `thickness=-1`**（实心填充字形）；传正数（如 `thickness=1`）会画成空心描边字，大字号尤为明显。已封装在 `pinea_board.canvas.MaixCanvas` 中。

## 2. 系统应用管理与生命周期避坑

- **应用清单与桌面排序**：`/maixapp/apps/app.info` 控制桌面图标顺序与首屏 `3×2` 展示。重排后若当前前台为 `launcher`，必须通过 `systemctl restart launcher` 平滑重载（严禁直接对 `launcher` 子进程发 `SIGTERM`，否则 `launcher_daemon` 会弹 `APP launcher Error: code -1`）。
- **优雅退出返回桌面**：
  - 远程停止前台应用时，先清理 `/tmp/run_app.txt` 与 `/maixapp/tmp/app_exit_msg.txt`，优先发送 `SIGINT` 让应用走正常退出路径，严禁调用 `app.switch_app("launcher")`（会触发 `code 127` 弹窗）。
  - 所有原生插件必须接入 `pinea_board.app_runner.run_board_app()`，捕获 `SIGINT` / `SIGTERM` 后按序释放摄像头、按键、触控、屏幕句柄并调用 `os.sync()`。
- **掉电刷盘**：板端频繁插拔电源，写 `data/config.json` 必须走 `tmp` → `flush` + `fsync` → `os.replace` → `os.sync()`（直接使用 `pinea_board.config_store.JsonConfigStore`）。

## 3. 网络与连接策略

- **双链路共存**：USB 直连网段通常为 `10.79.64.1`（主机侧 `10.79.64.x`），无线为局域网 Wi-Fi IP。
- **无感热切**：原生插件统一将主机采集地址写入 `data/config.json` 的 `endpoint_url` 与 `fallback_urls` 字段。桌面端切换设备连接或部署插件时自动同步双端点，板端 `EndpointPoller` 在 1 秒内无感检测变更并自动回退可用链路。
- **预装保护**：`launcher`、`settings`、`app_store` 及 `Sipeed` / `ModelBest` / `neucrack` 预装应用在服务端强制禁止卸载，保证设备可随时一键复原归还。
