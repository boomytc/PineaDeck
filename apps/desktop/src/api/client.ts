import {
  PluginRpcClient,
  PluginRpcError,
  resolveSafeRpcUrl,
  type CleanupFn,
  type DaemonEvent,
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

export class PineaApiError extends Error {
  readonly status?: number;
  readonly transport: "http";

  constructor(message: string, transport: "http", status?: number) {
    super(message);
    this.name = "PineaApiError";
    this.transport = transport;
    this.status = status;
  }
}

/** 桌面壳与浏览器开发服务器均使用当前页面的同源地址。 */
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
  webSocketImpl?: typeof WebSocket;
}

export class PineaClient {
  readonly transport = "http";
  readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly webSocketImpl?: typeof WebSocket;

  constructor(options: PineaClientOptions = {}) {
    const base = options.baseUrl ?? resolveDaemonBaseUrl(options.port);
    this.baseUrl = resolveSafeRpcUrl(base, "/").replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.webSocketImpl = options.webSocketImpl ?? globalThis.WebSocket;
  }

  /** 旧插件只保留三个已发布的调用，插件 ID 始终来自注册表。 */
  createPluginRpcClient(pluginId: string): PluginRpcClient {
    const id = pluginId.trim();
    return new PluginRpcClient({
      pluginId: id,
      baseUrl: this.baseUrl,
      fetchImpl: this.fetchImpl,
      invokeImpl: async <T>(command: string, args?: Record<string, unknown>): Promise<T> => {
        switch (command) {
          case "daemon_status":
            return (await this.getDaemonStatus()) as T;
          case "plugin_get_settings":
            return this.getPluginSettings<T>(id);
          case "plugin_save_settings": {
            const settings = args?.settings;
            if (settings && typeof settings === "object" && !Array.isArray(settings)) {
              await this.savePluginSettings(id, settings as Record<string, unknown>);
              return undefined as T;
            }
          }
        }
        throw new PluginRpcError("INVOKE_UNAVAILABLE", "插件请求未获授权或参数无效");
      },
    });
  }

  // ==================== Daemon & 系统配置 ====================

  async getDaemonStatus(): Promise<DaemonStatusSnapshot> {
    return this.call("GET", "/api/daemon/status");
  }

  async getPaths(): Promise<AppPaths> {
    return this.call("GET", "/api/paths");
  }

  async getConfig(): Promise<PineaConfig> {
    return this.call("GET", "/api/config");
  }

  async updateConfig(config: Partial<PineaConfig>): Promise<PineaConfig> {
    return this.call("PUT", "/api/config", config);
  }

  async getCredentialStatus(): Promise<CredentialStatus> {
    return this.call("GET", "/api/board/credential/status");
  }

  // ==================== 设备连接、认证与板端应用 ====================

  async scanDevice(): Promise<DeviceScanResult> {
    return this.call("POST", "/api/board/scan");
  }

  async installSshKey(request: InstallSshKeyRequest): Promise<{ ok: boolean; message?: string }> {
    return this.call("POST", "/api/board/ssh-key/install", request);
  }

  async setRuntimePassword(password: string, persistKeychain: boolean): Promise<CredentialStatus> {
    return this.call("POST", "/api/board/credential/password", {
      password,
      persist_keychain: persistKeychain,
    });
  }

  async clearRuntimePassword(): Promise<CredentialStatus> {
    return this.call("DELETE", "/api/board/credential/password");
  }

  async listBoardApps(): Promise<BoardAppInfo[]> {
    const res = await this.call<BoardAppInfo[] | { apps: BoardAppInfo[] }>("GET", "/api/board/apps");
    return Array.isArray(res) ? res : (res.apps ?? []);
  }

  getBoardAppIconUrl(appId: string, iconHash?: string | null): string {
    const encoded = encodeURIComponent(appId);
    const suffix = iconHash ? `?h=${encodeURIComponent(iconHash)}` : "";
    return resolveSafeRpcUrl(this.baseUrl, `/api/board/apps/${encoded}/icon${suffix}`);
  }

  async launchBoardApp(appId: string): Promise<void> {
    const encoded = encodeURIComponent(appId);
    await this.call("POST", `/api/board/apps/${encoded}/launch`);
  }

  async returnToDesktop(): Promise<void> {
    await this.call("POST", "/api/board/desktop/home");
  }

  async uninstallBoardApp(appId: string): Promise<void> {
    const encoded = encodeURIComponent(appId);
    await this.call("DELETE", `/api/board/apps/${encoded}`);
  }

  async saveDesktopOrder(appIds: string[]): Promise<void> {
    await this.call("PUT", "/api/board/desktop/order", {
      order: appIds,
    });
  }

  // ==================== 实时投屏 ====================

  async getMirrorStatus(): Promise<MirrorStatus> {
    return this.call("GET", "/api/board/mirror/status");
  }

  async startMirror(options?: { fps?: number; quality?: number }): Promise<MirrorStatus> {
    return this.call("POST", "/api/board/mirror/start", options ?? {});
  }

  async stopMirror(): Promise<MirrorStatus> {
    return this.call("POST", "/api/board/mirror/stop");
  }

  async updateMirrorOptions(options: { fps?: number; quality?: number }): Promise<MirrorStatus> {
    return this.call("PUT", "/api/board/mirror/options", options);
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
    await this.call("POST", "/api/board/mirror/touch", event);
  }

  async sendMirrorKey(event: MirrorKeyEvent): Promise<void> {
    await this.call("POST", "/api/board/mirror/key", event);
  }

  // ==================== 插件宿主与生命周期 ====================

  async listPlugins(): Promise<PluginConsoleItem[]> {
    const res = await this.call<PluginConsoleItem[] | { plugins: PluginConsoleItem[] }>(
      "GET",
      "/api/plugins",
    );
    return Array.isArray(res) ? res : (res.plugins ?? []);
  }

  async deployPluginBoard(pluginId: string): Promise<{ ok: boolean; message?: string }> {
    const encoded = encodeURIComponent(pluginId);
    return this.call("POST", `/api/plugins/${encoded}/deploy`);
  }

  async startPlugin(pluginId: string): Promise<PluginConsoleItem> {
    const encoded = encodeURIComponent(pluginId);
    return this.call("POST", `/api/plugins/${encoded}/start`);
  }

  async stopPlugin(pluginId: string): Promise<PluginConsoleItem> {
    const encoded = encodeURIComponent(pluginId);
    return this.call("POST", `/api/plugins/${encoded}/stop`);
  }

  async restartPlugin(pluginId: string): Promise<PluginConsoleItem> {
    const encoded = encodeURIComponent(pluginId);
    return this.call("POST", `/api/plugins/${encoded}/restart`);
  }

  async reloadPlugin(pluginId: string): Promise<PluginConsoleItem> {
    const encoded = encodeURIComponent(pluginId);
    return this.call("POST", `/api/plugins/${encoded}/reload`);
  }

  async getPluginSettings<T = Record<string, unknown>>(pluginId: string): Promise<T> {
    const encoded = encodeURIComponent(pluginId);
    return this.call("GET", `/api/plugins/${encoded}/settings`);
  }

  async savePluginSettings(pluginId: string, settings: Record<string, unknown>): Promise<void> {
    const encoded = encodeURIComponent(pluginId);
    await this.call("POST", `/api/plugins/${encoded}/settings`, settings);
  }

  async addExternalPlugin(entry: ExternalPluginEntry): Promise<PluginConsoleItem[]> {
    const res = await this.call<PluginConsoleItem[] | { plugins: PluginConsoleItem[] }>(
      "POST",
      "/api/plugins/external",
      entry,
    );
    return Array.isArray(res) ? res : (res.plugins ?? []);
  }

  async removeExternalPlugin(pluginId: string): Promise<void> {
    const encoded = encodeURIComponent(pluginId);
    await this.call("DELETE", `/api/plugins/external/${encoded}`);
  }

  // ==================== 实时日志与事件流 ====================

  async getRecentLogs(limit = 200): Promise<LogEntry[]> {
    const res = await this.call<LogEntry[] | { logs: LogEntry[] }>(
      "GET",
      `/api/logs?limit=${encodeURIComponent(String(limit))}`,
    );
    return Array.isArray(res) ? res : (res.logs ?? []);
  }

  async getDiagnostics(): Promise<DiagnosticsBundle> {
    return this.call("GET", "/api/diagnostics");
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
        const proto =
          typeof window !== "undefined" && window.location.protocol === "https:" ? "wss:" : "ws:";
        const host =
          typeof window !== "undefined" ? window.location.host : `127.0.0.1:${DEFAULT_DAEMON_PORT}`;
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
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    httpBody?: unknown,
  ): Promise<T> {
    const url = resolveSafeRpcUrl(this.baseUrl, path);
    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    const init: RequestInit = {
      redirect: "error",
      cache: "no-store",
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
      throw new PineaApiError(text.trim() || `请求失败 (${response.status})`, "http", response.status);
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
