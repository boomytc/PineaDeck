import { useCallback, useSyncExternalStore } from "react";

export type BuiltinViewId = "deck" | "plugins" | "logs" | "settings";

export type ActiveRoute =
  | { kind: "builtin"; id: BuiltinViewId }
  | { kind: "plugin_page"; key: string }
  | { kind: "external_panel"; pluginId: string };

export type KnownUrlParamKey =
  | "view"
  | "page"
  | "panel"
  | "pane"
  | "plugin"
  | "mode"
  | "tab"
  | "q"
  | "level"
  | "source"
  | "metric"
  | "nic";

const VALID_BUILTIN_VIEWS = new Set<string>(["deck", "plugins", "logs", "settings"]);

const VIEW_SCOPED_PARAM_KEYS: readonly KnownUrlParamKey[] = [
  "plugin",
  "mode",
  "tab",
  "q",
  "level",
  "source",
  "metric",
  "nic",
];

type UrlListener = () => void;

const listeners = new Set<UrlListener>();
let popstateBound = false;

function hasBrowserLocation(): boolean {
  return typeof window !== "undefined" && typeof window.location !== "undefined";
}

function notifyListeners(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // 隔离单个订阅者回调异常
    }
  }
}

function handlePopState(): void {
  notifyListeners();
}

function ensurePopstateBinding(): void {
  if (popstateBound || typeof window === "undefined") {
    return;
  }
  window.addEventListener("popstate", handlePopState);
  popstateBound = true;
}

function readSearchString(): string {
  if (!hasBrowserLocation()) {
    return "";
  }
  return window.location.search || "";
}

function commitSearchParams(
  params: URLSearchParams,
  options?: { replace?: boolean },
): void {
  if (!hasBrowserLocation() || typeof window.history === "undefined") {
    return;
  }
  const serialized = params.toString();
  const nextSearch = serialized ? `?${serialized}` : "";
  const currentSearch = window.location.search || "";
  if (nextSearch === currentSearch) {
    return;
  }

  const nextUrl = `${window.location.pathname}${nextSearch}${window.location.hash}`;
  const replace = options?.replace ?? true;
  if (replace) {
    window.history.replaceState(window.history.state, "", nextUrl);
  } else {
    window.history.pushState(window.history.state, "", nextUrl);
  }
  notifyListeners();
}

/** 订阅浏览器 URL query 变化（同时响应 history 导航与程序写入）。 */
export function subscribeUrlState(listener: UrlListener): () => void {
  ensurePopstateBinding();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 读取单个 URL query 参数，不存在或为空串时返回 null。 */
export function getQueryParam(key: string): string | null {
  const params = new URLSearchParams(readSearchString());
  const raw = params.get(key);
  return raw !== null && raw.length > 0 ? raw : null;
}

/** 写入单个 URL query 参数；值为空或等于默认值时移除该键以保持 URL 干净。 */
export function setQueryParam(
  key: string,
  value: string | null | undefined,
  options?: { defaultValue?: string; replace?: boolean },
): void {
  const params = new URLSearchParams(readSearchString());
  const normalized = value === null || value === undefined ? "" : value;
  if (!normalized || (options?.defaultValue !== undefined && normalized === options.defaultValue)) {
    params.delete(key);
  } else {
    params.set(key, normalized);
  }
  commitSearchParams(params, { replace: options?.replace ?? true });
}

/** 原子批量更新多个 URL query 参数，空值或默认值自动清除。 */
export function updateQueryParams(
  patch: Record<string, string | null | undefined>,
  options?: { defaults?: Record<string, string>; replace?: boolean },
): void {
  const params = new URLSearchParams(readSearchString());
  const defaults = options?.defaults;

  for (const [key, value] of Object.entries(patch)) {
    const normalized = value === null || value === undefined ? "" : value;
    const defaultVal = defaults?.[key];
    if (!normalized || (defaultVal !== undefined && normalized === defaultVal)) {
      params.delete(key);
    } else {
      params.set(key, normalized);
    }
  }

  commitSearchParams(params, { replace: options?.replace ?? true });
}

/** 从当前 URL 解析激活路由（默认回到应用主页 `deck`）。 */
export function readRouteFromUrl(): ActiveRoute {
  const params = new URLSearchParams(readSearchString());
  const page = params.get("page")?.trim();
  if (page) {
    return { kind: "plugin_page", key: page };
  }
  const panel = params.get("panel")?.trim();
  if (panel) {
    return { kind: "external_panel", pluginId: panel };
  }
  const view = params.get("view")?.trim();
  if (view && VALID_BUILTIN_VIEWS.has(view)) {
    return { kind: "builtin", id: view as BuiltinViewId };
  }
  return { kind: "builtin", id: "deck" };
}

export function routesEqual(a: ActiveRoute, b: ActiveRoute): boolean {
  if (a.kind !== b.kind) {
    return false;
  }
  if (a.kind === "builtin" && b.kind === "builtin") {
    return a.id === b.id;
  }
  if (a.kind === "plugin_page" && b.kind === "plugin_page") {
    return a.key === b.key;
  }
  if (a.kind === "external_panel" && b.kind === "external_panel") {
    return a.pluginId === b.pluginId;
  }
  return false;
}

/** 将路由写入 URL；跨视图切换时自动清理上一视图的局部查询参数并保留伴随栏 `pane` 状态。 */
export function writeRouteToUrl(
  route: ActiveRoute,
  options?: { replace?: boolean; clearViewParams?: boolean },
): void {
  const prevRoute = readRouteFromUrl();
  const routeChanged = !routesEqual(prevRoute, route);
  const shouldClear = options?.clearViewParams ?? routeChanged;

  const params = new URLSearchParams(readSearchString());
  if (shouldClear) {
    for (const key of VIEW_SCOPED_PARAM_KEYS) {
      params.delete(key);
    }
  }

  params.delete("view");
  params.delete("page");
  params.delete("panel");

  if (route.kind === "builtin") {
    if (route.id !== "deck") {
      params.set("view", route.id);
    }
  } else if (route.kind === "plugin_page") {
    params.set("page", route.key);
  } else {
    params.set("panel", route.pluginId);
  }

  commitSearchParams(params, { replace: options?.replace ?? false });
}

/** 读取右侧设备伴随栏开关状态（缺省时返回 `defaultOpen`）。 */
export function readCompanionPaneState(defaultOpen: boolean): boolean {
  const raw = getQueryParam("pane");
  if (raw === "1" || raw === "true") {
    return true;
  }
  if (raw === "0" || raw === "false") {
    return false;
  }
  return defaultOpen;
}

/** 持久化右侧设备伴随栏开关状态（与当前视口默认态一致时移除 `pane` 参数保持 URL 干净）。 */
export function writeCompanionPaneState(open: boolean, defaultOpen: boolean): void {
  if (open === defaultOpen) {
    setQueryParam("pane", null, { replace: true });
    return;
  }
  setQueryParam("pane", open ? "1" : "0", { replace: true });
}

/** React Hook：双向绑定单个 URL query 参数。 */
export function useUrlParam(
  key: string,
  defaultValue = "",
  options?: { replace?: boolean },
): [string, (nextValue: string | null | undefined) => void] {
  const replace = options?.replace ?? true;

  const value = useSyncExternalStore(
    subscribeUrlState,
    () => getQueryParam(key) ?? defaultValue,
    () => defaultValue,
  );

  const setValue = useCallback(
    (nextValue: string | null | undefined) => {
      setQueryParam(key, nextValue, { defaultValue, replace });
    },
    [key, defaultValue, replace],
  );

  return [value, setValue];
}
