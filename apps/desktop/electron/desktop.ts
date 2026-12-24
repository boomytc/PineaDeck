import { app, BrowserWindow, dialog, Menu, nativeImage, session, Tray } from "electron";
import { join } from "node:path";
import { DesktopHost, type HostState } from "./host.js";
import { restrictNavigation, restrictSession } from "./security.js";

const icon = (name: string) => join(import.meta.dirname, "..", "icons", name);
const IDLE_WINDOW_MS = 3 * 60_000;

export class Desktop {
  private host?: DesktopHost;
  private state?: HostState;
  private tray?: Tray;
  private win?: BrowserWindow;
  private idle?: NodeJS.Timeout;
  private search = "";
  private quitting = false;
  private wantWindow = false;
  private recovering = false;
  private rendererCrashes = 0;

  constructor(
    private readonly root: string,
    private readonly idleMs = IDLE_WINDOW_MS,
  ) {}

  start(): void {
    if (this.quitting) return;
    this.host = new DesktopHost(
      this.root,
      app.isPackaged,
      (state) => {
        const initial = !this.state;
        this.state = state;
        if (initial) {
          restrictSession(session.fromPartition("workbench"), this.origin);
        }
        this.updateTray(state);
        const needsWindow = !this.tray && !this.win?.isVisible() && !this.win?.isMinimized();
        const launchVisible = this.recovering ? this.wantWindow : !state.tray.start_minimized || this.wantWindow;
        if (needsWindow || (initial && launchVisible)) this.show();
      },
      (reason) => {
        if (this.quitting) return;
        this.host = undefined;
        if (!reason) {
          app.quit();
          return;
        }
        this.wantWindow = this.win?.isVisible() ?? false;
        if (this.win) this.search = this.currentSearch(this.win);
        this.disposeWindows();
        this.state = undefined;
        if (!this.recovering) {
          this.recovering = true;
          this.start();
        } else {
          dialog.showErrorBox("PineaDeck 无法继续运行", reason + "，请检查配置与守护进程日志。");
          app.quit();
        }
      },
    );
  }

  private currentSearch(win: BrowserWindow): string {
    const url = win.webContents.getURL();
    return url.startsWith(this.origin + "/") ? new URL(url).search : "";
  }

  private get origin(): string {
    return "http://127.0.0.1:" + this.state!.port;
  }

  private async command(path: string): Promise<void> {
    if (!this.state || this.quitting) return;
    try {
      const response = await fetch(this.origin + "/api/" + path, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
      await response.body?.cancel();
      if (!response.ok) throw new Error();
    } catch {
      if (!this.quitting) console.warn("本地服务操作未完成", path);
    }
  }

  private updateTray(state: HostState): void {
    if (!state.tray.enabled) {
      this.tray?.destroy();
      this.tray = undefined;
      return;
    }
    if (!this.tray) {
      const mac = process.platform === "darwin";
      const badge = nativeImage.createFromPath(icon(mac ? "trayTemplate.png" : "icon.png"));
      if (badge.isEmpty()) return;
      try {
        this.tray = new Tray(mac ? badge : badge.resize({ width: 32, height: 32 }));
      } catch {
        console.warn("系统托盘不可用，保留工作台窗口");
        return;
      }
      this.tray.setToolTip("PineaDeck");
      this.tray.on("click", () => this.show());
    }
    this.tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: state.label, enabled: false },
        { type: "separator" },
        { label: "显示主窗口", click: () => this.show() },
        { label: "重新扫描设备", click: () => void this.command("board/scan") },
        { label: "重载全部插件", click: () => void this.command("plugins/reload") },
        { type: "separator" },
        { label: "彻底退出", click: () => app.quit() },
      ]),
    );
  }

  show(): void {
    if (this.quitting) return;
    clearTimeout(this.idle);
    this.wantWindow = true;
    if (!this.state) return;
    if (this.win) {
      if (this.win.isMinimized()) this.win.restore();
      this.win.show();
      this.win.focus();
      return;
    }
    const win = (this.win = new BrowserWindow({
      title: "PineaDeck",
      width: 1200,
      height: 740,
      minWidth: 760,
      minHeight: 600,
      icon: icon("icon.png"),
      show: false,
      autoHideMenuBar: true,
      webPreferences: {
        partition: "workbench",
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webviewTag: false,
        webSecurity: true,
        devTools: !app.isPackaged,
        backgroundThrottling: true,
      },
    }));
    restrictNavigation(win.webContents, this.origin);
    let retiring = false;
    win.on("close", (event) => {
      if (this.quitting || retiring) return;
      event.preventDefault();
      if (this.tray && this.state?.tray.close_to_tray) win.hide();
      else app.quit();
    });
    win.on("minimize", () => void this.command("board/mirror/stop"));
    win.on("hide", () => {
      if (this.quitting || !this.tray) return;
      void this.command("board/mirror/stop");
      clearTimeout(this.idle);
      this.idle = setTimeout(() => {
        if (this.win !== win || win.isVisible() || !this.tray) return;
        this.search = this.currentSearch(win);
        // Respect beforeunload for in-progress edits. The Rust service stays alive.
        retiring = true;
        win.close();
        retiring = false;
      }, this.idleMs);
    });
    win.on("closed", () => {
      if (this.win === win) this.win = undefined;
    });
    win.webContents.on("render-process-gone", () => {
      if (this.win !== win || this.quitting) return;
      const visible = win.isVisible();
      this.search = this.currentSearch(win);
      win.destroy();
      void this.command("board/mirror/stop");
      if (!visible && this.tray) return;
      if (++this.rendererCrashes <= 1) this.show();
      else {
        dialog.showErrorBox("PineaDeck", "工作台渲染进程多次停止，请重新启动应用。");
        app.quit();
      }
    });
    void win
      .loadURL(this.origin + "/" + this.search)
      .then(() => {
        if (this.win === win && !this.quitting) win.show();
      })
      .catch(() => {
        if (this.win === win && !this.quitting) {
          dialog.showErrorBox("PineaDeck", "无法加载本地工作台，请检查应用资源。");
          app.quit();
        }
      });
  }

  private disposeWindows(): void {
    clearTimeout(this.idle);
    this.tray?.destroy();
    this.tray = undefined;
    this.win?.destroy();
    this.win = undefined;
  }

  async shutdown(): Promise<void> {
    this.quitting = true;
    this.disposeWindows();
    await this.host?.stop();
  }
}
