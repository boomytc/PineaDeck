const DEFAULT_TIMEOUT_MS = 10_000;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/** 插件可调用的受限宿主命令。 */
export type PluginInvokeFn = <T = unknown>(
  command: string,
  args?: Record<string, unknown>,
) => Promise<T>;

/** @deprecated 请改用 PluginInvokeFn。 */
export type TauriInvokeFn = PluginInvokeFn;

/** RPC 错误分类编码。 */
export type PluginRpcErrorCode =
  | "INVALID_URL"
  | "INVOKE_UNAVAILABLE"
  | "HTTP_ERROR"
  | "TIMEOUT"
  | "NETWORK_ERROR"
  | "INVALID_JSON";

/** 插件安全 RPC 通信异常。 */
export class PluginRpcError extends Error {
  readonly code: PluginRpcErrorCode;
  readonly status?: number;

  constructor(
    code: PluginRpcErrorCode,
    message: string,
    options?: { status?: number; cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "PluginRpcError";
    this.code = code;
    this.status = options?.status;
  }
}

/** `PluginRpcClient` 构造选项。 */
export interface PluginRpcClientOptions {
  /** 当前插件 ID。 */
  pluginId: string;
  /** 可选守护进程回环基础地址（留空使用同源相对路径，如 `http://127.0.0.1:8895`）。 */
  baseUrl?: string;
  /** 可选自定义 `fetch` 实现（用于测试注入或受控封装）。 */
  fetchImpl?: typeof fetch;
  /** 可选的受限命令兼容接口。 */
  invokeImpl?: PluginInvokeFn;
  /** 默认单次请求超时（毫秒，默认 10000）。 */
  defaultTimeoutMs?: number;
}

/** 单次 HTTP RPC 请求选项。 */
export interface RpcRequestOptions {
  /** 单次请求超时（毫秒）。 */
  timeoutMs?: number;
  /** 可选取消信号。 */
  signal?: AbortSignal;
  /** 附加请求头。 */
  headers?: Record<string, string>;
}

/**
 * 校验并拼接安全请求地址：仅允许站内相对路径（以单 `/` 开头）或本机回环 HTTP(S) 地址，
 * 杜绝危险协议（如 `javascript:` / `data:`）与未授权外域请求。
 */
export function resolveSafeRpcUrl(baseUrl: string, path: string): string {
  const trimmedPath = path.trim();
  if (!trimmedPath) {
    throw new PluginRpcError("INVALID_URL", "请求路径不能为空");
  }

  // 禁止协议相对路径及反斜杠协议绕过（例如 //evil.example 或 /\evil.example）
  if (trimmedPath.startsWith("//") || trimmedPath.startsWith("/\\")) {
    throw new PluginRpcError(
      "INVALID_URL",
      `禁止使用协议相对路径: ${trimmedPath}`,
    );
  }

  // 相对路径用 WHATWG URL 解析校验 origin，防止任何形式的跨源绕过
  if (trimmedPath.startsWith("/")) {
    let probe: URL;
    try {
      probe = new URL(trimmedPath, "http://127.0.0.1");
    } catch (err) {
      throw new PluginRpcError("INVALID_URL", `非法相对路径: ${trimmedPath}`, {
        cause: err,
      });
    }
    if (probe.origin !== "http://127.0.0.1") {
      throw new PluginRpcError(
        "INVALID_URL",
        `拒绝可跨源解析的相对路径: ${trimmedPath}`,
      );
    }
    const cleanBase = normalizeLoopbackBaseUrl(baseUrl);
    return `${cleanBase}${trimmedPath}`;
  }

  // 绝对地址仅允许回环主机上的 http/https
  let parsed: URL;
  try {
    parsed = new URL(trimmedPath);
  } catch (err) {
    throw new PluginRpcError("INVALID_URL", `非法请求地址: ${trimmedPath}`, {
      cause: err,
    });
  }

  assertSafeLoopbackUrl(parsed);
  return parsed.toString();
}

function normalizeLoopbackBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  if (!trimmed) {
    return "";
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch (err) {
    throw new PluginRpcError("INVALID_URL", `非法基础地址: ${baseUrl}`, {
      cause: err,
    });
  }
  assertSafeLoopbackUrl(parsed);
  return parsed.toString().replace(/\/+$/, "");
}

function assertSafeLoopbackUrl(parsed: URL): void {
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new PluginRpcError(
      "INVALID_URL",
      `不支持的协议（仅允许 http/https 回环端点）: ${parsed.protocol}`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new PluginRpcError(
      "INVALID_URL",
      "拒绝包含认证凭据的请求地址",
    );
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new PluginRpcError(
      "INVALID_URL",
      `拒绝访问非回环地址: ${parsed.hostname}`,
    );
  }
}

/** 面向 PineaDeck 本地守护进程的安全 RPC 客户端。 */
export class PluginRpcClient {
  readonly pluginId: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly invokeImpl?: PluginInvokeFn;
  private readonly defaultTimeoutMs: number;

  constructor(options: PluginRpcClientOptions) {
    if (!options.pluginId.trim()) {
      throw new PluginRpcError("INVALID_URL", "pluginId 不能为空");
    }
    this.pluginId = options.pluginId.trim();
    this.baseUrl = normalizeLoopbackBaseUrl(options.baseUrl ?? "");
    if (options.fetchImpl) {
      this.fetchImpl = options.fetchImpl;
    } else if (typeof globalThis.fetch === "function") {
      // 包装调用以避免在浏览器 / WebView 中因 this 绑定到实例触发 Illegal invocation
      this.fetchImpl = (input, init) => globalThis.fetch(input, init);
    } else {
      throw new PluginRpcError(
        "NETWORK_ERROR",
        "当前运行环境未提供可用的 fetch 实现",
      );
    }
    this.invokeImpl = options.invokeImpl;
    this.defaultTimeoutMs = Math.max(
      100,
      options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS,
    );
  }

  /** 发送 GET 请求并解析 JSON 响应。 */
  async getJson<T>(path: string, options?: RpcRequestOptions): Promise<T> {
    return this.requestJson<T>("GET", path, undefined, options);
  }

  /** 发送 POST JSON 请求并解析 JSON 响应。 */
  async postJson<T>(
    path: string,
    body?: unknown,
    options?: RpcRequestOptions,
  ): Promise<T> {
    return this.requestJson<T>("POST", path, body, options);
  }

  /** 发送 PUT JSON 请求并解析 JSON 响应。 */
  async putJson<T>(
    path: string,
    body?: unknown,
    options?: RpcRequestOptions,
  ): Promise<T> {
    return this.requestJson<T>("PUT", path, body, options);
  }

  /** 发送 DELETE 请求并解析 JSON 响应。 */
  async deleteJson<T>(path: string, options?: RpcRequestOptions): Promise<T> {
    return this.requestJson<T>("DELETE", path, undefined, options);
  }

  /** 调用宿主暴露的受限兼容命令。 */
  async invoke<T>(
    command: string,
    args?: Record<string, unknown>,
  ): Promise<T> {
    const trimmed = command.trim();
    if (!trimmed) {
      throw new PluginRpcError("INVOKE_UNAVAILABLE", "invoke 命令名不能为空");
    }
    if (!this.invokeImpl) {
      throw new PluginRpcError(
        "INVOKE_UNAVAILABLE",
        `当前上下文未注册 invoke 兼容接口，无法调用命令: ${trimmed}`,
      );
    }
    return this.invokeImpl<T>(trimmed, args);
  }

  /** 读取当前插件已持久化的配置项。 */
  async getPluginSettings<T = Record<string, unknown>>(): Promise<T> {
    const encodedId = encodeURIComponent(this.pluginId);
    return this.getJson<T>(`/api/plugins/${encodedId}/settings`);
  }

  /** 保存当前插件的配置项。 */
  async savePluginSettings(settings: Record<string, unknown>): Promise<void> {
    const encodedId = encodeURIComponent(this.pluginId);
    await this.postJson<unknown>(`/api/plugins/${encodedId}/settings`, settings);
  }

  private async requestJson<T>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    body: unknown,
    options?: RpcRequestOptions,
  ): Promise<T> {
    const url = resolveSafeRpcUrl(this.baseUrl, path);
    const timeoutMs = Math.max(100, options?.timeoutMs ?? this.defaultTimeoutMs);
    const controller = new AbortController();
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    const onExternalAbort = (): void => {
      controller.abort();
    };
    options?.signal?.addEventListener("abort", onExternalAbort, { once: true });

    const headers: Record<string, string> = {
      Accept: "application/json",
      ...(options?.headers ?? {}),
    };
    const init: RequestInit = {
      method,
      headers,
      signal: controller.signal,
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }

    let response: Response;
    const fetchFn = this.fetchImpl;
    try {
      response = await fetchFn(url, init);
    } catch (err) {
      if (timedOut) {
        throw new PluginRpcError(
          "TIMEOUT",
          `请求超时 (${timeoutMs}ms): ${method} ${url}`,
          { cause: err },
        );
      }
      throw new PluginRpcError("NETWORK_ERROR", `网络请求失败: ${method} ${url}`, {
        cause: err,
      });
    } finally {
      clearTimeout(timer);
      options?.signal?.removeEventListener("abort", onExternalAbort);
    }

    if (!response.ok) {
      const detail = await safeReadErrorText(response);
      throw new PluginRpcError(
        "HTTP_ERROR",
        `服务端返回错误 (${response.status}): ${detail || response.statusText}`,
        { status: response.status },
      );
    }

    if (response.status === 204) {
      return undefined as T;
    }

    const text = await response.text();
    if (!text.trim()) {
      return undefined as T;
    }

    try {
      return JSON.parse(text) as T;
    } catch (err) {
      throw new PluginRpcError(
        "INVALID_JSON",
        `解析 JSON 响应失败: ${method} ${url}`,
        { cause: err },
      );
    }
  }
}

async function safeReadErrorText(response: Response): Promise<string> {
  try {
    return (await response.text()).trim();
  } catch {
    return "";
  }
}
