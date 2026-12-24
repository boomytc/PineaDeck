import {
  PluginRpcClient,
  PluginRpcError,
  resolveSafeRpcUrl,
  type CleanupFn,
  type DaemonEvent,
  type TauriInvokeFn,
} from "@pinea-deck/plugin-sdk";

import {
  DEFAULT_DAEMON_PORT,
  type AppPaths,
  type BoardAppInfo,
  type CredentialStatus,
  type DaemonStatusSnapshot,
  type DeviceScanResult,
  type DiagnosticsBundle,
  type ExternalPluginEntry,
  type InstallSshKeyRequest,
  type LogEntry,
  type MirrorKeyEvent,
  type MirrorStatus,
  type MirrorTouchEvent,
  type PineaConfig,
  type PluginConsoleItem,
} from "./types";

const PLUGIN_SAFE_INVOKE_COMMANDS = new Set([
  "daemon_status",
  "plugin_get_settings",
  "plugin_save_settings",
]);

interface TauriInternalsLike {
  invoke?: TauriInvokeFn;
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: TauriInternalsLike;
  }
}

export class PineaApiError extends Error {
  readonly status?: number;
  readonly transport: "tauri" | "http";

  constructor(message: string, transport: "tauri" | "http", status?: number) {
    super(message);
    this.name = "PineaApiError";
    this.transport = transport;
    this.status = status;
  }
}

/**
 * 构造安全的本机回环 HTTP 基础地址：
 * - 在浏览器运行于本机回环（如 Vite 开发端口 `1420` 或同源托管端口）且未显式指定端口时，
 *   返回 `""` 走同源 `/api` 代理，避免跨端口 `Origin` 被安全中间件拦截；
 * - 显式指定 `port` 且与当前页面端口不一致，或在 Tauri `tauri://` 源下，返回 `http://127.0.0.1:<port>`。
 */
export function resolveDaemonBaseUrl(port?: number): string {
  if (typeof window !== "undefined") {
    const loc = window.location;
    const isLoopbackHttp =
      (loc.protocol === "http:" || loc.protocol === "https:") &&
      (loc.hostname === "127.0.0.1" || loc.hostname === "localhost");
    if (isLoopbackHttp && (port === undefined || loc.port === String(port))) {
      return "";
    }
  }
  return `http://127.0.0.1:${port ?? DEFAULT_DAEMON_PORT}`;
}

export interface PineaClientOptions {
  baseUrl?: string;
  port?: number;
  fetchImpl?: typeof fetch;
  invokeImpl?: TauriInvokeFn;
  webSocketImpl?: typeof WebSocket;
}

/**
 * PineaDeck 统一前后端传输客户端：
 * - 在 Tauri 原生壳内优先走 `window.__TAURI_INTERNALS__.invoke`
 * - 在浏览器/开发模式下走回环 HTTP `/api/...` + WebSocket `/api/events`
 */
export class PineaClient {
  readonly transport: "tauri" | "http";
  private _baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly invokeImpl?: TauriInvokeFn;
  private readonly webSocketImpl?: typeof WebSocket;

  constructor(options: PineaClientOptions = {}) {
    const windowInternals =
      typeof window !== "undefined" ? window.__TAURI_INTERNALS__ : undefined;
    const detectedInvoke: TauriInvokeFn | undefined =
      options.invokeImpl ??
      (typeof windowInternals?.invoke === "function"
        ? <T = unknown>(command: string, args?: Record<string, unknown>) =>
            windowInternals.invoke!<T>(command, args)
        : undefined);
    this.invokeImpl = detectedInvoke;
    this.transport = detectedInvoke ? "tauri" : "http";

    this._baseUrl =
      options.baseUrl !== undefined
        ? options.baseUrl
        : detectedInvoke
          ? `http://127.0.0.1:${options.port ?? DEFAULT_DAEMON_PORT}`
          : resolveDaemonBaseUrl(options.port);

    if (options.fetchImpl) {
      this.fetchImpl = options.fetchImpl;
    } else {
      this.fetchImpl = (input, init) => globalThis.fetch(input, init);
    }

    this.webSocketImpl =
      options.webSocketImpl ??
      (typeof globalThis.WebSocket === "function" ? globalThis.WebSocket : undefined);
  }

  /** 当前指向守护进程回环 HTTP 网关的基础地址（如 `http://127.0.0.1:8895` 或同源空串）。 */
  get baseUrl(): string {
    return this._baseUrl;
  }

  /** 更新回环 HTTP 基础地址（严格校验本机回环约束，供 Tauri 动态端口回退同步）。 */
  setBaseUrl(nextBaseUrl: string): string {
    const trimmed = nextBaseUrl.trim().replace(/\/+$/, "");
    if (!trimmed) {
      this._baseUrl = "";
      return this._baseUrl;
    }
    // 复用插件 SDK 严格回环校验，拒绝任何非回环或危险协议地址
    const validated = resolveSafeRpcUrl(trimmed, "/").replace(/\/+$/, "");
    this._baseUrl = validated;
    return this._baseUrl;
  }

  /**
   * 在 Tauri 原生壳环境下从同进程守护进程拉取实际绑定的回环 HTTP 基础地址，
   * 确保投屏 MJPEG 流、WebSocket 事件流、应用图标与动态插件 ESM 模块均指向真实监听端口。
   */
  async syncDaemonBaseUrl(): Promise<string> {
    if (!this.invokeImpl) {
      return this._baseUrl;
    }
    try {
      const resolved = await this.invokeImpl<string>("get_daemon_base_url");
      if (typeof resolved === "string" && resolved.trim()) {
        if (typeof window !== "undefined" && window.location.origin === "http://127.0.0.1:1420") {
          return this.setBaseUrl("");
        }
        return this.setBaseUrl(resolved);
      }
    } catch {
      // 兼容旧版或最小化测试 mock，未实现命令时保持当前回环地址
    }
    return this._baseUrl;
  }

  /** 为动态加载的插件创建受控安全 RPC 客户端（仅开放白名单命令，严禁透传任意宿主命令）。 */
  createPluginRpcClient(pluginId: string): PluginRpcClient {
    const normalizedPluginId = pluginId.trim();
    const rawInvoke = this.invokeImpl;
    const scopedInvoke: TauriInvokeFn | undefined = rawInvoke
      ? async <T = unknown>(command: string, args?: Record<string, unknown>) => {
          const trimmed = command.trim();
          if (!PLUGIN_SAFE_INVOKE_COMMANDS.has(trimmed)) {
            throw new PluginRpcError(
              "INVOKE_UNAVAILABLE",
              `插件无权调用宿主命令: ${trimmed}`,
            );
          }
          if (trimmed === "plugin_get_settings") {
            return rawInvoke<T>(trimmed, { plugin_id: normalizedPluginId });
          }
          if (trimmed === "plugin_save_settings") {
            const settings =
              args &&
              typeof args.settings === "object" &&
              args.settings !== null &&
              !Array.isArray(args.settings)
                ? (args.settings as Record<string, unknown>)
                : {};
            return rawInvoke<T>(trimmed, {
              plugin_id: normalizedPluginId,
              settings,
            });
          }
          return rawInvoke<T>(trimmed);
        }
      : undefined;

    return new PluginRpcClient({
      pluginId: normalizedPluginId,
      baseUrl: this._baseUrl,
      fetchImpl: this.fetchImpl,
      invokeImpl: scopedInvoke,
    });
  }

  // ==================== Daemon & 系统配置 ====================

  async getDaemonStatus(): Promise<DaemonStatusSnapshot> {
    return this.call("daemon_status", "GET", "/api/daemon/status");
  }

  async getPaths(): Promise<AppPaths> {
    return this.call("get_app_paths", "GET", "/api/paths");
  }

  async getConfig(): Promise<PineaConfig> {
    return this.call("get_config", "GET", "/api/config");
  }

  async updateConfig(config: Partial<PineaConfig>): Promise<PineaConfig> {
    return this.call("update_config", "PUT", "/api/config", config);
  }

  async getCredentialStatus(): Promise<CredentialStatus> {
    return this.call("get_credential_status", "GET", "/api/board/credential/status");
  }

  // ==================== 设备连接、认证与板端应用 ====================

  async scanDevice(): Promise<DeviceScanResult> {
    return this.call("device_scan", "POST", "/api/board/scan");
  }

  async installSshKey(request: InstallSshKeyRequest): Promise<{ ok: boolean; message?: string }> {
    return this.call("device_install_ssh_key", "POST", "/api/board/ssh-key/install", request);
  }

  async setRuntimePassword(
    password: string,
    persistKeychain: boolean,
  ): Promise<CredentialStatus> {
    return this.call("device_set_password", "POST", "/api/board/credential/password", {
      password,
      persist_keychain: persistKeychain,
    });
  }

  async clearRuntimePassword(): Promise<CredentialStatus> {
    return this.call("device_clear_password", "DELETE", "/api/board/credential/password");
  }

  async listBoardApps(): Promise<BoardAppInfo[]> {
    const res = await this.call<BoardAppInfo[] | { apps: BoardAppInfo[] }>(
      "board_list_apps",
      "GET",
      "/api/board/apps",
    );
    return Array.isArray(res) ? res : (res.apps ?? []);
  }

  getBoardAppIconUrl(appId: string, iconHash?: string | null): string {
    const encoded = encodeURIComponent(appId);
    const suffix = iconHash ? `?h=${encodeURIComponent(iconHash)}` : "";
    return resolveSafeRpcUrl(this.baseUrl, `/api/board/apps/${encoded}/icon${suffix}`);
  }

  async launchBoardApp(appId: string): Promise<void> {
    const encoded = encodeURIComponent(appId);
    await this.call("board_launch_app", "POST", `/api/board/apps/${encoded}/launch`, {
      app_id: appId,
    });
  }

  async returnToDesktop(): Promise<void> {
    await this.call("board_return_desktop", "POST", "/api/board/desktop/home");
  }

  async uninstallBoardApp(appId: string): Promise<void> {
    const encoded = encodeURIComponent(appId);
    await this.call(
      "board_uninstall_app",
      "DELETE",
      `/api/board/apps/${encoded}`,
      undefined,
      { app_id: appId },
    );
  }

  async saveDesktopOrder(appIds: string[]): Promise<void> {
    await this.call("board_save_desktop_order", "PUT", "/api/board/desktop/order", {
      order: appIds,
    });
  }

  // ==================== 实时投屏 ====================

  async getMirrorStatus(): Promise<MirrorStatus> {
    return this.call("mirror_status", "GET", "/api/board/mirror/status");
  }

  async startMirror(options?: { fps?: number; quality?: number }): Promise<MirrorStatus> {
    return this.call("mirror_start", "POST", "/api/board/mirror/start", options ?? {});
  }

  async stopMirror(): Promise<MirrorStatus> {
    return this.call("mirror_stop", "POST", "/api/board/mirror/stop");
  }

  async updateMirrorOptions(options: { fps?: number; quality?: number }): Promise<MirrorStatus> {
    return this.call("mirror_update_options", "PUT", "/api/board/mirror/options", options);
  }

  getMirrorStreamUrl(cacheToken?: number): string {
    const query = cacheToken ? `?v=${cacheToken}` : "";
    return resolveSafeRpcUrl(this.baseUrl, `/api/board/mirror/stream${query}`);
  }

  getMirrorWsUrl(): string {
    const httpUrl = resolveSafeRpcUrl(this.baseUrl, "/api/board/mirror/ws");
    return httpUrl.replace(/^http(s?):/i, "ws$1:");
  }

  async sendMirrorTouch(event: MirrorTouchEvent): Promise<void> {
    await this.call("mirror_touch", "POST", "/api/board/mirror/touch", event);
  }

  async sendMirrorKey(event: MirrorKeyEvent): Promise<void> {
    await this.call("mirror_key", "POST", "/api/board/mirror/key", event);
  }

  // ==================== 插件宿主与生命周期 ====================

  async listPlugins(): Promise<PluginConsoleItem[]> {
    const res = await this.call<PluginConsoleItem[] | { plugins: PluginConsoleItem[] }>(
      "plugin_list",
      "GET",
      "/api/plugins",
    );
    return Array.isArray(res) ? res : (res.plugins ?? []);
  }

  async deployPluginBoard(pluginId: string): Promise<{ ok: boolean; message?: string }> {
    const encoded = encodeURIComponent(pluginId);
    return this.call("plugin_deploy_board", "POST", `/api/plugins/${encoded}/deploy`, {
      plugin_id: pluginId,
    });
  }

  async startPlugin(pluginId: string): Promise<PluginConsoleItem> {
    const encoded = encodeURIComponent(pluginId);
    return this.call("plugin_start", "POST", `/api/plugins/${encoded}/start`, {
      plugin_id: pluginId,
    });
  }

  async stopPlugin(pluginId: string): Promise<PluginConsoleItem> {
    const encoded = encodeURIComponent(pluginId);
    return this.call("plugin_stop", "POST", `/api/plugins/${encoded}/stop`, {
      plugin_id: pluginId,
    });
  }

  async restartPlugin(pluginId: string): Promise<PluginConsoleItem> {
    const encoded = encodeURIComponent(pluginId);
    return this.call("plugin_restart", "POST", `/api/plugins/${encoded}/restart`, {
      plugin_id: pluginId,
    });
  }

  async reloadPlugin(pluginId: string): Promise<PluginConsoleItem> {
    const encoded = encodeURIComponent(pluginId);
    return this.call("plugin_reload", "POST", `/api/plugins/${encoded}/reload`, {
      plugin_id: pluginId,
    });
  }

  async getPluginSettings<T = Record<string, unknown>>(pluginId: string): Promise<T> {
    const encoded = encodeURIComponent(pluginId);
    return this.call(
      "plugin_get_settings",
      "GET",
      `/api/plugins/${encoded}/settings`,
      undefined,
      { plugin_id: pluginId },
    );
  }

  async savePluginSettings(
    pluginId: string,
    settings: Record<string, unknown>,
  ): Promise<void> {
    const encoded = encodeURIComponent(pluginId);
    await this.call(
      "plugin_save_settings",
      "POST",
      `/api/plugins/${encoded}/settings`,
      settings,
      { plugin_id: pluginId, settings },
    );
  }

  async addExternalPlugin(entry: ExternalPluginEntry): Promise<PluginConsoleItem[]> {
    const res = await this.call<PluginConsoleItem[] | { plugins: PluginConsoleItem[] }>(
      "plugin_add_external",
      "POST",
      "/api/plugins/external",
      entry,
    );
    return Array.isArray(res) ? res : (res.plugins ?? []);
  }

  async removeExternalPlugin(pluginId: string): Promise<void> {
    const encoded = encodeURIComponent(pluginId);
    await this.call(
      "plugin_remove_external",
      "DELETE",
      `/api/plugins/external/${encoded}`,
      undefined,
      { plugin_id: pluginId },
    );
  }

  // ==================== 实时日志与事件流 ====================

  async getRecentLogs(limit = 200): Promise<LogEntry[]> {
    const res = await this.call<LogEntry[] | { logs: LogEntry[] }>(
      "logs_recent",
      "GET",
      `/api/logs?limit=${encodeURIComponent(String(limit))}`,
      undefined,
      { limit },
    );
    return Array.isArray(res) ? res : (res.logs ?? []);
  }

  async getDiagnostics(): Promise<DiagnosticsBundle> {
    return this.call("get_diagnostics", "GET", "/api/diagnostics");
  }

  /** 订阅守护进程 `/api/events` WebSocket 事件流，断连自动指数退避重连。 */
  subscribeEvents(listener: (event: DaemonEvent) => void): CleanupFn {
    const WsCtor = this.webSocketImpl;
    if (!WsCtor) {
      return () => {};
    }

    let closed = false;
    let socket: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let backoffMs = 1000;

    const resolveWsUrl = (): string => {
      const httpUrl = resolveSafeRpcUrl(this.baseUrl, "/api/events");
      if (httpUrl.startsWith("/")) {
        const proto = typeof window !== "undefined" && window.location.protocol === "https:" ? "wss:" : "ws:";
        const host = typeof window !== "undefined" ? window.location.host : `127.0.0.1:${DEFAULT_DAEMON_PORT}`;
        return `${proto}//${host}${httpUrl}`;
      }
      return httpUrl.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:");
    };

    const connect = (): void => {
      if (closed) {
        return;
      }
      try {
        socket = new WsCtor(resolveWsUrl());
      } catch {
        scheduleReconnect();
        return;
      }

      socket.addEventListener("open", () => {
        backoffMs = 1000;
      });

      socket.addEventListener("message", (msgEvent) => {
        if (typeof msgEvent.data !== "string") {
          return;
        }
        try {
          const parsed = JSON.parse(msgEvent.data) as DaemonEvent;
          if (parsed && typeof parsed === "object" && typeof parsed.type === "string") {
            listener(parsed);
          }
        } catch {
          // 忽略非标准 JSON 心跳帧
        }
      });

      socket.addEventListener("close", () => {
        socket = null;
        scheduleReconnect();
      });

      socket.addEventListener("error", () => {
        socket?.close();
      });
    };

    const scheduleReconnect = (): void => {
      if (closed || reconnectTimer !== null) {
        return;
      }
      const delay = backoffMs;
      backoffMs = Math.min(10_000, backoffMs * 2);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, delay);
    };

    connect();

    return () => {
      closed = true;
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (socket) {
        socket.close();
        socket = null;
      }
    };
  }

  // ==================== 底层统一调用封装 ====================

  private async call<T>(
    tauriCommand: string,
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    httpBody?: unknown,
    tauriArgs?: Record<string, unknown>,
  ): Promise<T> {
    if (this.invokeImpl) {
      try {
        const args =
          tauriArgs ??
          (httpBody !== undefined && typeof httpBody === "object" && httpBody !== null
            ? (httpBody as Record<string, unknown>)
            : undefined);
        return await this.invokeImpl<T>(tauriCommand, args);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new PineaApiError(message, "tauri");
      }
    }

    const url = resolveSafeRpcUrl(this.baseUrl, path);
    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    const init: RequestInit = {
      method,
      headers,
    };
    if (httpBody !== undefined && method !== "GET") {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(httpBody);
    }

    const fetchFn = this.fetchImpl;
    let response: Response;
    try {
      response = await fetchFn(url, init);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "本地服务未连接";
      throw new PineaApiError(`无法连接本地服务：${msg}`, "http");
    }

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new PineaApiError(
        text.trim() || `请求失败 (${response.status})`,
        "http",
        response.status,
      );
    }

    if (response.status === 204) {
      return undefined as T;
    }
    const text = await response.text();
    if (!text.trim()) {
      return undefined as T;
    }
    return JSON.parse(text) as T;
  }
}
