import type {
  CleanupFn,
  PineaPluginModule,
  PluginPageContribution,
  PluginRuntimeInfo,
  PluginUiContext,
} from "@pinea-deck/plugin-sdk";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

export interface RegisteredPluginPage extends PluginPageContribution {
  readonly pluginId: string;
  readonly pluginName: string;
  readonly key: string;
  readonly reloadToken: number;
}

export interface RegisteredExternalPanel {
  readonly pluginId: string;
  readonly pluginName: string;
  readonly url: string;
}

export interface LoadedPluginRecord {
  readonly pluginId: string;
  readonly pluginName: string;
  readonly version: string;
  readonly bundleUrl: string;
  readonly resolvedUrl: string;
  readonly reloadToken: number;
  readonly pages: readonly RegisteredPluginPage[];
  readonly cleanup?: CleanupFn;
}

export interface PluginRegistrySnapshot {
  readonly pages: readonly RegisteredPluginPage[];
  readonly externalPanels: readonly RegisteredExternalPanel[];
  readonly errors: Readonly<Record<string, string>>;
  readonly loadedIds: readonly string[];
}

export type DynamicModuleLoader = (url: string) => Promise<Record<string, unknown>>;

export class PluginUrlSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PluginUrlSecurityError";
  }
}

function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

/**
 * 校验动态 ESM 插件模块 URL：
 * 仅允许同源相对路径（严禁 `//` 或 `/\` 跨源绕过）或本机回环 `http(s)` 地址，且禁止携带认证凭据。
 */
export function validatePluginBundleUrl(rawUrl: string, currentOrigin?: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new PluginUrlSecurityError("插件界面地址不能为空");
  }
  if (trimmed.startsWith("//") || trimmed.startsWith("/\\")) {
    throw new PluginUrlSecurityError(`拒绝协议相对地址: ${trimmed}`);
  }

  if (trimmed.startsWith("/")) {
    const probeOrigin =
      currentOrigin && /^https?:\/\//i.test(currentOrigin)
        ? currentOrigin
        : "http://127.0.0.1";
    let probe: URL;
    try {
      probe = new URL(trimmed, probeOrigin);
    } catch {
      throw new PluginUrlSecurityError(`非法插件相对路径: ${trimmed}`);
    }
    if (probe.origin !== new URL(probeOrigin).origin) {
      throw new PluginUrlSecurityError(`拒绝跨源解析路径: ${trimmed}`);
    }
    return trimmed;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new PluginUrlSecurityError(`非法插件入口地址: ${trimmed}`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new PluginUrlSecurityError(`拒绝非 HTTP(S) 协议: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new PluginUrlSecurityError("禁止在插件地址中携带认证凭据");
  }
  if (!isLoopbackHost(parsed.hostname)) {
    throw new PluginUrlSecurityError(`拒绝加载非本机回环插件资源: ${parsed.hostname}`);
  }
  return parsed.toString();
}

/**
 * 校验外部 Web 面板嵌入地址：
 * 仅允许本机回环 `http://127.0.0.1` / `localhost` / `[::1]`，严禁将远端不可信页面直接嵌入沙箱 iframe。
 */
export function validateExternalWebUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new PluginUrlSecurityError("外部面板地址不能为空");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new PluginUrlSecurityError(`非法外部面板地址: ${trimmed}`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new PluginUrlSecurityError(`外部面板仅支持 HTTP(S) 协议: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new PluginUrlSecurityError("外部面板地址禁止包含用户名或密码");
  }
  if (!isLoopbackHost(parsed.hostname)) {
    throw new PluginUrlSecurityError(`外部 Web 面板仅允许本机回环地址，已拒绝: ${parsed.hostname}`);
  }
  return parsed.toString();
}

function appendReloadToken(safeUrl: string, token: number): string {
  if (safeUrl.startsWith("/")) {
    const parsed = new URL(safeUrl, "http://127.0.0.1");
    parsed.searchParams.set("v", String(token));
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  }
  const parsed = new URL(safeUrl);
  parsed.searchParams.set("v", String(token));
  return parsed.toString();
}

function defaultModuleLoader(url: string): Promise<Record<string, unknown>> {
  return import(/* @vite-ignore */ url) as Promise<Record<string, unknown>>;
}

function isPluginModuleCandidate(value: unknown): value is PineaPluginModule {
  if (!value || typeof value !== "object") {
    return false;
  }
  const rec = value as Record<string, unknown>;
  return typeof rec.id === "string" && rec.id.trim().length > 0;
}

interface NormalizedPluginContribution {
  id: string;
  name?: string;
  version?: string;
  pages: readonly PluginPageContribution[];
  cleanup?: CleanupFn;
}

async function resolveModuleContributions(
  imported: Record<string, unknown>,
  ctx: PluginUiContext,
): Promise<NormalizedPluginContribution> {
  const defaultExport = imported.default;
  const namedPlugin = imported.plugin;
  const moduleObj = isPluginModuleCandidate(defaultExport)
    ? defaultExport
    : isPluginModuleCandidate(namedPlugin)
      ? namedPlugin
      : null;

  if (moduleObj) {
    let cleanup: CleanupFn | undefined;
    if (typeof moduleObj.setup === "function") {
      const maybeCleanup = await moduleObj.setup(ctx);
      if (typeof maybeCleanup === "function") {
        cleanup = maybeCleanup;
      }
    }
    return {
      id: moduleObj.id,
      name: moduleObj.name,
      version: moduleObj.version,
      pages: moduleObj.pages ?? [],
      cleanup,
    };
  }

  throw new Error("插件界面模块格式不受支持，缺少有效的插件导出定义");
}

export interface PluginUiRegistryOptions {
  createContext: (pluginId: string) => PluginUiContext;
  moduleLoader?: DynamicModuleLoader;
  currentOrigin?: string;
  /**
   * 可选守护进程回环基础地址解析器（如 `() => "http://127.0.0.1:8895"`）。
   * 在 Tauri 生产 WebView 环境下将相对路径 `/api/plugins/...` 自动解析为本机回环绝对地址，
   * 避免动态 ESM `import()` 错误请求静态打包源。
   */
  resolveBaseUrl?: () => string;
}

/**
 * 动态 ESM 插件 UI 注册中心：
 * 负责回环 URL 校验、按需动态加载、一键热重载、外部 Web 面板登记与单插件错误隔离。
 */
export class PluginUiRegistry {
  private readonly createContext: (pluginId: string) => PluginUiContext;
  private readonly moduleLoader: DynamicModuleLoader;
  private readonly currentOrigin?: string;
  private readonly resolveBaseUrl?: () => string;

  private readonly loaded = new Map<string, LoadedPluginRecord>();
  private readonly externalPanels = new Map<string, RegisteredExternalPanel>();
  private readonly errors = new Map<string, string>();
  private syncGeneration = 0;
  private readonly pending = new Map<string, number>();
  private readonly reloadCounters = new Map<string, number>();
  private readonly listeners = new Set<(snapshot: PluginRegistrySnapshot) => void>();

  constructor(options: PluginUiRegistryOptions) {
    this.createContext = options.createContext;
    this.moduleLoader = options.moduleLoader ?? defaultModuleLoader;
    this.currentOrigin = options.currentOrigin;
    this.resolveBaseUrl = options.resolveBaseUrl;
  }

  subscribe(listener: (snapshot: PluginRegistrySnapshot) => void): CleanupFn {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getSnapshot(): PluginRegistrySnapshot {
    const pages: RegisteredPluginPage[] = [];

    for (const record of this.loaded.values()) {
      pages.push(...record.pages);
    }

    pages.sort((a, b) => (a.order ?? 100) - (b.order ?? 100) || a.title.localeCompare(b.title));

    const errorObj: Record<string, string> = {};
    for (const [key, val] of this.errors.entries()) {
      errorObj[key] = val;
    }

    return {
      pages,
      externalPanels: Array.from(this.externalPanels.values()),
      errors: errorObj,
      loadedIds: Array.from(this.loaded.keys()),
    };
  }

  /** 根据后端最新 `PluginRuntimeInfo[]` 同步加载/清理各插件前端切面（单插件错误完全隔离）。 */
  async syncPlugins(plugins: readonly PluginRuntimeInfo[]): Promise<PluginRegistrySnapshot> {
    const generation = ++this.syncGeneration;
    const active = new Map(plugins.map((info) => [info.id, info]));
    this.pending.clear();
    for (const id of this.errors.keys()) {
      if (!active.get(id)?.enabled) this.errors.delete(id);
    }

    // 先撤销旧资源，避免无关模块的 import 或 setup 卡住卸载。
    let removed = false;
    for (const id of this.loaded.keys()) {
      const info = active.get(id);
      if (!info?.enabled || !info.ui_bundle_url) {
        this.unloadPluginInternal(id);
        removed = true;
      }
    }
    for (const id of this.externalPanels.keys()) {
      if (!active.has(id)) {
        this.externalPanels.delete(id);
        removed = true;
      }
    }

    for (const info of plugins) {
      // 处理外部回环 Web 面板声明
      if (info.enabled && info.external_web_url) {
        try {
          const safeWebUrl = validateExternalWebUrl(info.external_web_url);
          this.externalPanels.set(info.id, {
            pluginId: info.id,
            pluginName: info.name,
            url: safeWebUrl,
          });
        } catch (err) {
          if (this.externalPanels.delete(info.id)) removed = true;
          this.errors.set(info.id, err instanceof Error ? err.message : String(err));
        }
      } else if (this.externalPanels.delete(info.id)) {
        removed = true;
      }
    }
    if (removed) this.emit(this.getSnapshot());

    for (const info of plugins) {
      if (!info.enabled || !info.ui_bundle_url) continue;

      const existing = this.loaded.get(info.id);
      let expectedResolvedUrl: string | null = null;
      try {
        expectedResolvedUrl = this.resolveEffectiveBundleUrl(info.ui_bundle_url);
      } catch {
        // 安全校验异常交由 loadSinglePlugin 统一捕获并隔离记录
      }
      if (
        existing &&
        expectedResolvedUrl !== null &&
        existing.resolvedUrl === expectedResolvedUrl
      ) {
        continue;
      }

      await this.loadSinglePlugin(info, false);
      if (generation !== this.syncGeneration) return this.getSnapshot();
    }

    const snap = this.getSnapshot();
    this.emit(snap);
    return snap;
  }

  /** 热重载指定插件的动态 ESM 前端模块（递增 `?v=` 破除浏览器模块缓存）。 */
  async reloadPlugin(info: PluginRuntimeInfo): Promise<PluginRegistrySnapshot> {
    this.pending.delete(info.id);
    if (!info.enabled || !info.ui_bundle_url) {
      this.unloadPluginInternal(info.id);
      const snap = this.getSnapshot();
      this.emit(snap);
      return snap;
    }
    await this.loadSinglePlugin(info, true);
    const snap = this.getSnapshot();
    this.emit(snap);
    return snap;
  }

  /** 清理全部已加载插件的 `setup` 回调与状态。 */
  disposeAll(): void {
    ++this.syncGeneration;
    this.pending.clear();
    for (const id of Array.from(this.loaded.keys())) {
      this.unloadPluginInternal(id);
    }
    this.externalPanels.clear();
    this.errors.clear();
    this.emit(this.getSnapshot());
  }

  private resolveEffectiveBundleUrl(rawUrl: string): string {
    const safeBase = validatePluginBundleUrl(rawUrl, this.currentOrigin);
    const basePrefix = this.resolveBaseUrl?.().trim().replace(/\/+$/, "") ?? "";
    return safeBase.startsWith("/") && basePrefix
      ? validatePluginBundleUrl(`${basePrefix}${safeBase}`, this.currentOrigin)
      : safeBase;
  }

  private async loadSinglePlugin(info: PluginRuntimeInfo, forceReload: boolean): Promise<void> {
    const rawUrl = info.ui_bundle_url;
    if (!rawUrl) {
      return;
    }

    if (forceReload) {
      this.unloadPluginInternal(info.id);
    }

    const nextToken = (this.reloadCounters.get(info.id) ?? 0) + 1;
    this.reloadCounters.set(info.id, nextToken);
    this.pending.set(info.id, nextToken);
    const current = () => this.pending.get(info.id) === nextToken;

    try {
      const effectiveUrl = this.resolveEffectiveBundleUrl(rawUrl);
      const versionedUrl = appendReloadToken(effectiveUrl, nextToken);
      const imported = await this.moduleLoader(versionedUrl);
      if (!current()) return;
      const ctx = this.createContext(info.id);
      const normalized = await resolveModuleContributions(imported, ctx);

      if (!current()) {
        normalized.cleanup?.();
        return;
      }
      const pluginName = normalized.name ?? info.name;
      const pages: RegisteredPluginPage[] = normalized.pages.map((page) => ({
        ...page,
        pluginId: info.id,
        pluginName,
        key: `${info.id}:${page.id}`,
        reloadToken: nextToken,
      }));

      this.unloadPluginInternal(info.id);
      this.loaded.set(info.id, {
        pluginId: info.id,
        pluginName,
        version: normalized.version ?? info.version,
        bundleUrl: rawUrl,
        resolvedUrl: effectiveUrl,
        reloadToken: nextToken,
        pages,
        cleanup: normalized.cleanup,
      });
      this.errors.delete(info.id);
    } catch (err) {
      if (!current()) return;
      const msg = err instanceof Error ? err.message : String(err);
      this.errors.set(info.id, `加载插件界面失败：${msg}`);
    } finally {
      if (current()) this.pending.delete(info.id);
    }
  }

  private unloadPluginInternal(pluginId: string): void {
    const prev = this.loaded.get(pluginId);
    if (!prev) {
      return;
    }
    this.loaded.delete(pluginId);
    if (prev.cleanup) {
      try {
        prev.cleanup();
      } catch {
        // 单个插件清理异常不得阻断宿主卸载流程
      }
    }
  }

  private emit(snapshot: PluginRegistrySnapshot): void {
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }
}
