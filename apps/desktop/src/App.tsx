import type {
  DaemonEvent,
  NotificationLevel,
  PluginNavigateTarget,
  PluginUiContext,
} from "@pinea-deck/plugin-sdk";
import { MotionConfig } from "motion/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Toaster, toast } from "sonner";

import { PineaClient } from "./api/client";
import {
  DEFAULT_DAEMON_PORT,
  DEFAULT_USB_BOARD_HOST,
  DEFAULT_USB_BOARD_HOSTS,
  type AppPaths,
  type BoardAppInfo,
  type CredentialStatus,
  type DaemonStatusSnapshot,
  type DiagnosticsBundle,
  type ExternalPluginEntry,
  type InstallSshKeyRequest,
  type LogEntry,
  type MirrorKeyEvent,
  type MirrorStatus,
  type MirrorTouchEvent,
  type PineaConfig,
  type PluginConsoleItem,
  type ThemeMode,
} from "./api/types";
import { CommandPalette } from "./components/CommandPalette";
import { DeviceCompanionPane } from "./components/DeviceCompanionPane";
import { ExternalWebPanel } from "./components/ExternalWebPanel";
import { ArrowLeftIcon } from "./components/Icons";
import { PluginMountHost } from "./components/PluginMountHost";
import { Topbar } from "./components/Topbar";
import { PluginUiRegistry, type PluginRegistrySnapshot } from "./plugins/registry";
import {
  getQueryParam,
  readCompanionPaneState,
  readRouteFromUrl,
  routesEqual,
  setQueryParam,
  subscribeUrlState,
  updateQueryParams,
  writeCompanionPaneState,
  writeRouteToUrl,
  type ActiveRoute,
} from "./url_state";
import { DeckView, sortByOrder } from "./views/DeckView";
import { LogsView } from "./views/LogsView";
import { PluginsView } from "./views/PluginsView";
import { SettingsView } from "./views/SettingsView";

const MAX_LOG_ENTRIES = 500;
const DRAWER_MEDIA_QUERY = "(max-width: 999px)";
const HOST_RESERVED_QUERY_KEYS: ReadonlySet<string> = new Set([
  "view",
  "page",
  "panel",
  "pane",
]);
const TOAST_DURATION_MS: Readonly<Record<NotificationLevel, number>> = {
  info: 3600,
  warn: 4500,
  error: 6000,
};

type ResolvedTheme = "dark" | "light";

export interface NotifyOptions {
  action?: { label: string; onClick: () => void };
  duration?: number;
}

const DEFAULT_CONFIG: PineaConfig = {
  server: { host: "0.0.0.0", port: DEFAULT_DAEMON_PORT },
  board: {
    hosts: [...DEFAULT_USB_BOARD_HOSTS],
    port: 22,
    user: "root",
    auth_mode: "password_memory",
    ssh_key_path: "",
    connect_timeout_s: 4,
    apps_dir: "/maixapp/apps",
    preinstalled_authors: ["Sipeed", "Sipeed Ltd", "ModelBest", "neucrack"],
    protected_app_ids: ["launcher", "settings", "app_store"],
  },
  mirror: {
    default_fps: 10,
    default_quality: 75,
    max_viewers: 4,
    idle_stop_delay_s: 3,
    touch_watchdog_s: 10,
    min_tap_ms: 50,
  },
  tray: {
    enabled: true,
    close_to_tray: true,
    start_minimized: false,
  },
  theme: "system",
  external_plugins: [],
};

const DEFAULT_MIRROR_STATUS: MirrorStatus = {
  state: "idle",
  host: null,
  fps: 0,
  target_fps: 10,
  quality: 75,
  viewers: 0,
  osd_active: false,
  kbps: 0,
  last_error: null,
};

function detectIsDrawerViewport(): boolean {
  if (typeof window === "undefined") {
    return false;
  }
  if (typeof window.matchMedia === "function") {
    return window.matchMedia(DRAWER_MEDIA_QUERY).matches;
  }
  return window.innerWidth < 1000;
}

function resolveThemeMode(mode: ThemeMode): ResolvedTheme {
  if (mode === "dark" || mode === "light") {
    return mode;
  }
  const prefersDark =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches;
  return prefersDark ? "dark" : "light";
}

function applyResolvedThemeClass(resolved: ResolvedTheme): void {
  if (typeof document === "undefined") {
    return;
  }
  const root = document.documentElement;
  root.classList.remove("dark", "light");
  root.classList.add(resolved);
}

export interface AppProps {
  client?: PineaClient;
}

export function App({ client: injectedClient }: AppProps) {
  const client = useMemo(() => injectedClient ?? new PineaClient(), [injectedClient]);

  const [isDrawer, setIsDrawer] = useState<boolean>(() => detectIsDrawerViewport());
  const [route, setRoute] = useState<ActiveRoute>(() => readRouteFromUrl());
  const [companionOpen, setCompanionOpen] = useState<boolean>(() =>
    readCompanionPaneState(!detectIsDrawerViewport()),
  );
  const [commandPaletteOpen, setCommandPaletteOpen] = useState<boolean>(false);
  const [deckOrderDirty, setDeckOrderDirty] = useState<boolean>(false);

  // 托盘空闲回收只关闭未编辑的页面，不持久化表单内容。
  useEffect(() => {
    let edited = false;
    const markEdited = () => { edited = true; };
    const protectDraft = (event: BeforeUnloadEvent) => {
      if (document.hidden && (edited || deckOrderDirty)) {
        event.preventDefault();
        event.returnValue = true;
      }
    };
    document.addEventListener("input", markEdited, true);
    window.addEventListener("beforeunload", protectDraft);
    return () => {
      document.removeEventListener("input", markEdited, true);
      window.removeEventListener("beforeunload", protectDraft);
    };
  }, [deckOrderDirty, route]);

  const [bootstrapping, setBootstrapping] = useState<boolean>(true);
  const [appsLoading, setAppsLoading] = useState<boolean>(false);
  const [theme, setTheme] = useState<ThemeMode>("system");
  const [resolvedTheme, setResolvedTheme] = useState<ResolvedTheme>(() =>
    resolveThemeMode("system"),
  );
  const [daemonStatus, setDaemonStatus] = useState<DaemonStatusSnapshot | null>(null);
  const [config, setConfig] = useState<PineaConfig>(DEFAULT_CONFIG);
  const [paths, setPaths] = useState<AppPaths | null>(null);
  const [credentialStatus, setCredentialStatus] = useState<CredentialStatus | null>(null);
  const [apps, setApps] = useState<BoardAppInfo[]>([]);
  const [mirrorStatus, setMirrorStatus] = useState<MirrorStatus>(DEFAULT_MIRROR_STATUS);
  const [mirrorStreamToken, setMirrorStreamToken] = useState(1);
  const [plugins, setPlugins] = useState<PluginConsoleItem[]>([]);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [registrySnap, setRegistrySnap] = useState<PluginRegistrySnapshot>({
    pages: [],
    externalPanels: [],
    errors: {},
    loadedIds: [],
  });

  const eventListenersRef = useRef<Set<(event: DaemonEvent) => void>>(new Set());
  const themeListenersRef = useRef<Set<(nextTheme: ThemeMode) => void>>(new Set());
  const pluginListRequest = useRef(0);
  const appListRequest = useRef(0);
  const knownPluginIdsRef = useRef<Set<string>>(new Set());
  const appsRef = useRef<readonly BoardAppInfo[]>(apps);
  const pluginsRef = useRef<readonly PluginConsoleItem[]>(plugins);
  const logsRef = useRef<readonly LogEntry[]>(logs);
  const resolvedThemeRef = useRef<ResolvedTheme>(resolvedTheme);
  const isDrawerRef = useRef<boolean>(isDrawer);
  const companionOpenRef = useRef<boolean>(companionOpen);
  const configRef = useRef<PineaConfig>(config);

  appsRef.current = apps;
  pluginsRef.current = plugins;
  logsRef.current = logs;
  resolvedThemeRef.current = resolvedTheme;
  isDrawerRef.current = isDrawer;
  companionOpenRef.current = companionOpen;
  configRef.current = config;
  knownPluginIdsRef.current = new Set(plugins.map((item) => item.id));

  const resolveAppDisplayName = useCallback((appId: string): string => {
    return appsRef.current.find((item) => item.id === appId)?.name || appId;
  }, []);

  const resolvePluginDisplayName = useCallback((pluginId: string): string => {
    return pluginsRef.current.find((item) => item.id === pluginId)?.name || pluginId;
  }, []);

  const notify = useCallback(
    (level: NotificationLevel, message: string, options?: NotifyOptions) => {
      const duration = options?.duration ?? TOAST_DURATION_MS[level];
      const toastOptions = {
        duration,
        ...(options?.action ? { action: options.action } : {}),
      };
      if (level === "error") {
        toast.error(message, toastOptions);
      } else if (level === "warn") {
        toast.warning(message, toastOptions);
      } else {
        toast(message, toastOptions);
      }
    },
    [],
  );

  // 视口宽度监听（<1000px 切换为浮层抽屉，默认状态随视口自适应）
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mq = window.matchMedia(DRAWER_MEDIA_QUERY);
    const onChange = (): void => {
      const nextDrawer = mq.matches;
      setIsDrawer(nextDrawer);
      if (getQueryParam("pane") === null) {
        setCompanionOpen(!nextDrawer);
      }
    };
    onChange();
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  // 订阅 URL 状态与浏览器前进/后退
  useEffect(() => {
    return subscribeUrlState(() => {
      const nextRoute = readRouteFromUrl();
      setRoute((prev) => (routesEqual(prev, nextRoute) ? prev : nextRoute));
      setCompanionOpen(readCompanionPaneState(!isDrawerRef.current));
    });
  }, []);

  const handleSelectRoute = useCallback((nextRoute: ActiveRoute) => {
    if (nextRoute.kind !== "builtin" || nextRoute.id !== "deck") {
      setDeckOrderDirty(false);
    }
    setRoute((prev) => (routesEqual(prev, nextRoute) ? prev : nextRoute));
    writeRouteToUrl(nextRoute, { replace: false, clearViewParams: true });
  }, []);

  const setCompanionOpenWithUrl = useCallback((nextOpen: boolean) => {
    companionOpenRef.current = nextOpen;
    setCompanionOpen(nextOpen);
    writeCompanionPaneState(nextOpen, !isDrawerRef.current);
  }, []);

  const handleToggleCompanion = useCallback(() => {
    const next = !companionOpenRef.current;
    companionOpenRef.current = next;
    setCompanionOpen(next);
    writeCompanionPaneState(next, !isDrawerRef.current);
  }, []);

  const subscribePluginEvents = useCallback(
    (listener: (event: DaemonEvent) => void) => {
      eventListenersRef.current.add(listener);
      return () => {
        eventListenersRef.current.delete(listener);
      };
    },
    [],
  );

  const subscribePluginTheme = useCallback(
    (listener: (nextTheme: ThemeMode) => void) => {
      themeListenersRef.current.add(listener);
      return () => {
        themeListenersRef.current.delete(listener);
      };
    },
    [],
  );

  const createPluginContext = useCallback(
    (pluginId: string): PluginUiContext => ({
      pluginId,
      get theme(): ThemeMode {
        return resolvedThemeRef.current;
      },
      getTheme: () => resolvedThemeRef.current,
      subscribeTheme: subscribePluginTheme,
      rpc: client.createPluginRpcClient(pluginId),
      subscribeEvents: subscribePluginEvents,
      getSettings: <T = Record<string, unknown>>() => client.getPluginSettings<T>(pluginId),
      saveSettings: (settings) => client.savePluginSettings(pluginId, settings),
      notify: (level, message) => notify(level, message),
      navigate: (target: PluginNavigateTarget) => {
        const rawPageId = target.pageId.trim();
        if (!rawPageId) {
          return;
        }
        const pageKey = rawPageId.includes(":") ? rawPageId : `${pluginId}:${rawPageId}`;
        const nextRoute: ActiveRoute = { kind: "plugin_page", key: pageKey };
        setDeckOrderDirty(false);
        setRoute((prev) => (routesEqual(prev, nextRoute) ? prev : nextRoute));
        writeRouteToUrl(nextRoute, { replace: false, clearViewParams: true });
        if (target.params && Object.keys(target.params).length > 0) {
          const safeParams: Record<string, string> = {};
          for (const [key, val] of Object.entries(target.params)) {
            const trimmedKey = key.trim();
            if (trimmedKey && !HOST_RESERVED_QUERY_KEYS.has(trimmedKey)) {
              safeParams[trimmedKey] = val;
            }
          }
          if (Object.keys(safeParams).length > 0) {
            updateQueryParams(safeParams, { replace: true });
          }
        }
      },
      getQueryParams: () =>
        new URLSearchParams(typeof window !== "undefined" ? window.location.search : ""),
      setQueryParam: (key: string, value: string | null) => {
        const trimmedKey = key.trim();
        if (!trimmedKey || HOST_RESERVED_QUERY_KEYS.has(trimmedKey)) {
          return;
        }
        setQueryParam(trimmedKey, value);
      },
    }),
    [client, subscribePluginEvents, subscribePluginTheme, notify],
  );

  const registry = useMemo(
    () =>
      new PluginUiRegistry({
        createContext: createPluginContext,
        resolveBaseUrl: () => client.baseUrl,
      }),
    [createPluginContext, client],
  );

  useEffect(() => {
    const unsub = registry.subscribe(setRegistrySnap);
    return () => {
      unsub();
      registry.disposeAll();
    };
  }, [registry]);

  // 实时解析主题、更新根节点类名并向全部已挂载插件广播主题变化
  useEffect(() => {
    const syncResolvedTheme = (): void => {
      const nextResolved = resolveThemeMode(theme);
      resolvedThemeRef.current = nextResolved;
      setResolvedTheme(nextResolved);
      applyResolvedThemeClass(nextResolved);
      for (const listener of themeListenersRef.current) {
        try {
          listener(nextResolved);
        } catch {
          // 隔离单个插件主题订阅回调异常
        }
      }
    };

    syncResolvedTheme();

    if (theme !== "system" || typeof window.matchMedia !== "function") {
      return;
    }
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    mq.addEventListener("change", syncResolvedTheme);
    return () => mq.removeEventListener("change", syncResolvedTheme);
  }, [theme]);

  const clearApps = useCallback(() => {
    ++appListRequest.current;
    setAppsLoading(false);
    setApps([]);
  }, []);

  const refreshApps = useCallback(async (expected?: readonly string[]) => {
    const request = ++appListRequest.current;
    setAppsLoading(true);
    try {
      const next = await client.listBoardApps();
      if (request !== appListRequest.current) {
        if (expected) throw new Error("应用列表已变化");
        return;
      }
      setApps(next);
      if (expected) {
        const actual = sortByOrder(next);
        if (actual.length !== expected.length || actual.some((app, i) => app.id !== expected[i])) {
          throw new Error("设备返回的应用顺序不一致");
        }
      }
    } catch (error) {
      // 后台刷新可以保留旧列表，保存操作必须得到设备回读确认。
      if (expected) {
        const detail = error instanceof Error ? error.message : "读取设备列表失败";
        throw new Error(`排序已提交，未能确认保存结果（${detail}）。请刷新核对或重试。`);
      }
    } finally {
      if (request === appListRequest.current) setAppsLoading(false);
    }
  }, [client]);

  const refreshPlugins = useCallback(async () => {
    const request = ++pluginListRequest.current;
    try {
      const next = await client.listPlugins();
      if (request === pluginListRequest.current) setPlugins(next);
    } catch {
      // 本地服务未就绪时静默等待事件恢复
    }
  }, [client]);

  // 独立副作用同步插件前端切面，避免在 React setState updater 中触发异步加载
  useEffect(() => {
    void registry.syncPlugins(plugins);
  }, [plugins, registry]);

  useEffect(() => {
    let active = true;
    const bootstrap = async (): Promise<void> => {
      try {
        const [statusRes, cfgRes, pathsRes, credRes, mirrorRes, logsRes] =
          await Promise.allSettled([
            client.getDaemonStatus(),
            client.getConfig(),
            client.getPaths(),
            client.getCredentialStatus(),
            client.getMirrorStatus(),
            client.getRecentLogs(200),
          ]);

        if (!active) {
          return;
        }
        if (statusRes.status === "fulfilled") {
          setDaemonStatus(statusRes.value);
        }
        if (cfgRes.status === "fulfilled") {
          setConfig(cfgRes.value);
          setTheme(cfgRes.value.theme);
        }
        if (pathsRes.status === "fulfilled") {
          setPaths(pathsRes.value);
        }
        if (credRes.status === "fulfilled") {
          setCredentialStatus(credRes.value);
        } else {
          notify("warn", "无法读取设备凭据状态，请检查系统钥匙串权限");
        }
        if (mirrorRes.status === "fulfilled") {
          setMirrorStatus(mirrorRes.value);
        }
        if (logsRes.status === "fulfilled") {
          setLogs(logsRes.value.slice(-MAX_LOG_ENTRIES));
        }

        const initialTasks: Array<Promise<unknown>> = [refreshPlugins()];
        if (
          statusRes.status === "fulfilled" &&
          statusRes.value.board.state === "connected"
        ) {
          initialTasks.push(refreshApps());
        }
        await Promise.allSettled(initialTasks);
      } finally {
        if (active) {
          setBootstrapping(false);
        }
      }
    };

    void bootstrap();
    return () => {
      active = false;
      ++pluginListRequest.current;
    };
  }, [client, notify, refreshPlugins, refreshApps]);

  // 订阅本地服务实时事件流
  useEffect(() => {
    return client.subscribeEvents((event) => {
      for (const listener of eventListenersRef.current) {
        try {
          listener(event);
        } catch {
          // 隔离单个插件事件处理异常
        }
      }

      switch (event.type) {
        case "daemon_state_changed":
          setDaemonStatus(event.payload);
          if (event.payload.board.state !== "connected") {
            clearApps();
          }
          break;
        case "device_status_changed":
          setDaemonStatus((prev) =>
            prev ? { ...prev, board: event.payload } : prev,
          );
          if (event.payload.state === "connected") {
            void refreshApps();
          } else {
            clearApps();
          }
          break;
        case "mirror_state_changed":
          setMirrorStatus(event.payload);
          break;
        case "plugin_state_changed":
          if (!knownPluginIdsRef.current.has(event.payload.id)) {
            void refreshPlugins();
          } else {
            setPlugins((prev) =>
              prev.map((item) =>
                item.id === event.payload.id ? { ...item, ...event.payload } : item,
              ),
            );
          }
          break;
        case "log_appended":
          setLogs((prev) => [...prev.slice(-(MAX_LOG_ENTRIES - 1)), event.payload]);
          break;
      }
    });
  }, [clearApps, client, refreshApps, refreshPlugins]);

  const boardConnected = daemonStatus?.board.state === "connected";
  const boardConnecting = daemonStatus?.board.state === "connecting";
  const mirrorStreaming =
    mirrorStatus.state === "streaming" || mirrorStatus.state === "switching";

  const handleOpenPluginSettings = useCallback(
    (pluginId: string) => {
      handleSelectRoute({ kind: "builtin", id: "plugins" });
      updateQueryParams({ plugin: pluginId, mode: null }, { replace: true });
    },
    [handleSelectRoute],
  );

  const errorLogCount = useMemo(
    () => logs.reduce((acc, item) => (item.level === "error" ? acc + 1 : acc), 0),
    [logs],
  );

  const handleActionError = useCallback(
    (err: unknown, fallback: string) => {
      const msg = err instanceof Error ? err.message : fallback;
      notify("error", msg);
    },
    [notify],
  );

  const activePluginPage =
    route.kind === "plugin_page"
      ? registrySnap.pages.find((p) => p.key === route.key) ?? null
      : null;

  const activeExternalPanel =
    route.kind === "external_panel"
      ? registrySnap.externalPanels.find((p) => p.pluginId === route.pluginId) ?? null
      : null;

  const handleScanAndConnect = useCallback(async () => {
    try {
      const res = await client.scanDevice();
      setDaemonStatus((prev) => (prev ? { ...prev, board: res.board } : prev));
      notify(
        res.board.state === "connected" ? "info" : "warn",
        res.board.state === "connected"
          ? `已连接设备 ${res.board.active_host ?? ""}`.trim()
          : res.board.last_error || "未探测到在线设备",
      );
      if (res.board.state === "connected") {
        await refreshApps();
      } else {
        clearApps();
      }
    } catch (err) {
      handleActionError(err, "连接设备失败");
    }
  }, [clearApps, client, handleActionError, notify, refreshApps]);

  const handleQuickConnect = useCallback(
    async (password: string) => {
      if (password) {
        try {
          const targetMode =
            config.board.auth_mode === "password_keychain"
              ? "password_keychain"
              : "password_memory";
          if (config.board.auth_mode !== targetMode) {
            const updated = await client.updateConfig({
              board: { ...config.board, auth_mode: targetMode },
            });
            setConfig(updated);
          }
          const cred = await client.setRuntimePassword(
            password,
            targetMode === "password_keychain",
          );
          setCredentialStatus(cred);
        } catch (err) {
          handleActionError(err, "设置设备密码失败");
          return;
        }
      }
      await handleScanAndConnect();
    },
    [client, config.board, handleActionError, handleScanAndConnect],
  );

  const handleLaunchApp = useCallback(
    async (appId: string) => {
      try {
        await client.launchBoardApp(appId);
        notify("info", `已启动 ${resolveAppDisplayName(appId)}`);
        await refreshApps();
      } catch (err) {
        handleActionError(err, "启动应用失败");
      }
    },
    [client, handleActionError, notify, refreshApps, resolveAppDisplayName],
  );

  const handleReturnDesktop = useCallback(async () => {
    try {
      await client.returnToDesktop();
      notify("info", "已返回设备桌面");
      await refreshApps();
    } catch (err) {
      handleActionError(err, "返回设备桌面失败");
    }
  }, [client, handleActionError, notify, refreshApps]);

  const handleStartMirror = useCallback(
    async (opts: { fps: number; quality: number }) => {
      try {
        const st = await client.startMirror(opts);
        setMirrorStatus(st);
        setMirrorStreamToken((t) => t + 1);
      } catch (err) {
        handleActionError(err, "开启投屏失败");
      }
    },
    [client, handleActionError],
  );

  const handleStopMirror = useCallback(async () => {
    try {
      const st = await client.stopMirror();
      setMirrorStatus(st);
    } catch (err) {
      handleActionError(err, "停止投屏失败");
    }
  }, [client, handleActionError]);

  const handleToggleMirrorFromCommand = useCallback(async () => {
    if (mirrorStreaming || mirrorStatus.state === "starting") {
      await handleStopMirror();
      return;
    }
    if (!companionOpenRef.current) {
      setCompanionOpenWithUrl(true);
    }
    await handleStartMirror({
      fps: mirrorStatus.target_fps || configRef.current.mirror.default_fps || 10,
      quality: mirrorStatus.quality || configRef.current.mirror.default_quality || 75,
    });
  }, [
    mirrorStreaming,
    mirrorStatus.state,
    mirrorStatus.target_fps,
    mirrorStatus.quality,
    handleStopMirror,
    setCompanionOpenWithUrl,
    handleStartMirror,
  ]);

  const handleCopyDiagnosticsGlobal = useCallback(async () => {
    let bundle: DiagnosticsBundle;
    let degraded = false;
    try {
      const serverBundle = await client.getDiagnostics();
      bundle = { ...serverBundle, transport: client.transport };
    } catch {
      degraded = true;
      bundle = {
        generated_at_ms: Date.now(),
        transport: client.transport,
        daemon: daemonStatus,
        paths,
        plugins: [...pluginsRef.current],
        recent_logs: logsRef.current.slice(-80),
      };
    }

    try {
      await navigator.clipboard.writeText(JSON.stringify(bundle, null, 2));
      if (degraded) {
        notify("warn", "本地服务诊断接口不可用，已降级复制客户端基础诊断信息");
      } else {
        notify("info", "已复制诊断信息到剪贴板");
      }
    } catch {
      notify("warn", "当前环境无法访问剪贴板");
    }
  }, [client, daemonStatus, paths, notify]);

  const handleChangeThemeFromCommand = useCallback(
    async (nextTheme: ThemeMode) => {
      const prevTheme = configRef.current.theme;
      setTheme(nextTheme);
      try {
        const updated = await client.updateConfig({ theme: nextTheme });
        setConfig(updated);
        setTheme(updated.theme);
      } catch (err) {
        setTheme(prevTheme);
        handleActionError(err, "切换外观主题失败");
      }
    },
    [client, handleActionError],
  );

  // 清空日志支持 5 秒可撤销 Sonner Toast
  const handleClearLogs = useCallback(() => {
    const snapshot = logsRef.current;
    if (snapshot.length === 0) {
      return;
    }
    let restored = false;
    setLogs([]);
    notify("info", `已清空 ${snapshot.length} 条日志`, {
      duration: 5000,
      action: {
        label: "撤销",
        onClick: () => {
          if (restored) {
            return;
          }
          restored = true;
          setLogs((current) => [...snapshot, ...current].slice(-MAX_LOG_ENTRIES));
        },
      },
    });
  }, [notify]);

  // 未连接且位于应用主页时，DeckView 居中渲染 HardwareOnboarding，隐藏右侧重复的未连接伴随栏
  const suppressCompanionForOnboarding =
    !bootstrapping &&
    !boardConnected &&
    route.kind === "builtin" &&
    route.id === "deck";
  const effectiveCompanionOpen = companionOpen && !suppressCompanionForOnboarding;

  // 协调全屏唯一 .btn-primary（DeckView 拖拽排序弹出浮动保存条时自动降级右侧伴随栏主按钮）
  const promoteCompanionPrimaryCta =
    !bootstrapping &&
    route.kind === "builtin" &&
    route.id === "deck" &&
    boardConnected &&
    !deckOrderDirty;

  const defaultHostHint = config.board.hosts[0] ?? DEFAULT_USB_BOARD_HOST;

  return (
    <MotionConfig reducedMotion="user">
      <div className="app-shell">
        <Topbar
          activeRoute={route}
          onSelectRoute={handleSelectRoute}
          daemonStatus={daemonStatus}
          daemonReady={!bootstrapping}
          errorLogCount={errorLogCount}
          companionOpen={effectiveCompanionOpen}
          onToggleCompanion={handleToggleCompanion}
          onDeviceStatusClick={() => {
            if (suppressCompanionForOnboarding) {
              handleSelectRoute({ kind: "builtin", id: "settings" });
              return;
            }
            setCompanionOpenWithUrl(!companionOpen);
          }}
          onOpenCommandPalette={() => setCommandPaletteOpen(true)}
        />

        <div className="workspace-body">
          <main className="workspace-main">
            {bootstrapping ? (
              <div
                className="skeleton-group"
                aria-busy="true"
                aria-label="正在初始化工作台"
              >
                <div className="skeleton-line skeleton-line-short" />
                <div className="skeleton-row" />
                <div className="skeleton-row" />
                <div className="skeleton-row" />
                <div className="skeleton-row" />
              </div>
            ) : (
              <>
                {route.kind === "builtin" && route.id === "deck" ? (
                  <DeckView
                    key={daemonStatus?.board.active_host ?? "disconnected"}
                    boardConnected={boardConnected}
                    boardConnecting={boardConnecting}
                    boardError={daemonStatus?.board.last_error ?? null}
                    defaultHostHint={defaultHostHint}
                    loading={appsLoading && apps.length === 0}
                    apps={apps}
                    getAppIconUrl={(appId, hash) => client.getBoardAppIconUrl(appId, hash)}
                    onQuickConnect={handleQuickConnect}
                    onOpenSettings={() =>
                      handleSelectRoute({ kind: "builtin", id: "settings" })
                    }
                    onRefreshApps={refreshApps}
                    onLaunchApp={handleLaunchApp}
                    onUninstallApp={async (appId) => {
                      const displayName = resolveAppDisplayName(appId);
                      try {
                        await client.uninstallBoardApp(appId);
                        notify("info", `已卸载 ${displayName}`);
                        await refreshApps();
                      } catch (err) {
                        handleActionError(err, "卸载应用失败");
                      }
                    }}
                    onSaveDesktopOrder={async (orderedIds) => {
                      try {
                        await client.saveDesktopOrder(orderedIds);
                        await refreshApps(orderedIds);
                        notify("info", "设备桌面排序已保存");
                      } catch (err) {
                        handleActionError(err, "保存排序失败");
                        throw err;
                      }
                    }}
                    onReorderModeChange={setDeckOrderDirty}
                  />
                ) : null}

                {route.kind === "builtin" && route.id === "plugins" ? (
                  <PluginsView
                    plugins={plugins}
                    pluginPages={registrySnap.pages}
                    uiErrors={registrySnap.errors}
                    boardConnected={boardConnected}
                    onRefresh={refreshPlugins}
                    onDeployBoard={async (pluginId) => {
                      try {
                        const result = await client.deployPluginBoard(pluginId);
                        notify("info", result.message || `${resolvePluginDisplayName(pluginId)} 已安装到设备`);
                        await Promise.allSettled([refreshPlugins(), refreshApps()]);
                      } catch (err) {
                        handleActionError(err, "安装到设备失败");
                      }
                    }}
                    onStartPlugin={async (pluginId) => {
                      try {
                        await client.startPlugin(pluginId);
                        notify("info", `已启动 ${resolvePluginDisplayName(pluginId)}`);
                        await refreshPlugins();
                      } catch (err) {
                        handleActionError(err, "启动插件失败");
                        throw err;
                      }
                    }}
                    onStopPlugin={async (pluginId) => {
                      try {
                        await client.stopPlugin(pluginId);
                        notify("info", `已停止 ${resolvePluginDisplayName(pluginId)}`);
                        await refreshPlugins();
                      } catch (err) {
                        handleActionError(err, "停止插件失败");
                        throw err;
                      }
                    }}
                    onRestartPlugin={async (pluginId) => {
                      try {
                        await client.restartPlugin(pluginId);
                        notify("info", `已重启 ${resolvePluginDisplayName(pluginId)}`);
                        await refreshPlugins();
                      } catch (err) {
                        handleActionError(err, "重启插件失败");
                      }
                    }}
                    onReloadPluginUi={async (plugin) => {
                      try {
                        const refreshed = await client.reloadPlugin(plugin.id);
                        if (!knownPluginIdsRef.current.has(plugin.id)) return;
                        await registry.reloadPlugin(refreshed);
                        notify("info", `已刷新 ${plugin.name} 界面`);
                      } catch (err) {
                        handleActionError(err, "刷新界面失败");
                      }
                    }}
                    onOpenPluginPage={(pageKey) =>
                      handleSelectRoute({ kind: "plugin_page", key: pageKey })
                    }
                    onOpenExternalPanel={(pluginId) =>
                      handleSelectRoute({ kind: "external_panel", pluginId })
                    }
                    onLoadSettings={(pluginId) => client.getPluginSettings(pluginId)}
                    onSaveSettings={async (pluginId, values) => {
                      try {
                        await client.savePluginSettings(pluginId, values);
                        notify("info", `已保存 ${resolvePluginDisplayName(pluginId)} 设置`);
                      } catch (err) {
                        handleActionError(err, "保存插件设置失败");
                        throw err;
                      }
                    }}
                    onAddExternalPlugin={async (entry: ExternalPluginEntry) => {
                      try {
                        await client.addExternalPlugin(entry);
                        await refreshPlugins();
                        notify("info", "已添加插件");
                      } catch (err) {
                        handleActionError(err, "添加插件失败");
                        throw err;
                      }
                    }}
                    onRemoveExternalPlugin={async (pluginId) => {
                      const displayName = resolvePluginDisplayName(pluginId);
                      try {
                        await client.removeExternalPlugin(pluginId);
                        notify("info", `已移除 ${displayName}`);
                        await refreshPlugins();
                      } catch (err) {
                        handleActionError(err, "移除插件失败");
                        throw err;
                      }
                    }}
                  />
                ) : null}

                {route.kind === "builtin" && route.id === "logs" ? (
                  <LogsView
                    logs={logs}
                    daemonStatus={daemonStatus}
                    paths={paths}
                    plugins={plugins}
                    transport={client.transport}
                    onFetchDiagnostics={() => client.getDiagnostics()}
                    onClearLogs={handleClearLogs}
                    onNotify={notify}
                  />
                ) : null}

                {route.kind === "builtin" && route.id === "settings" ? (
                  <SettingsView
                    config={config}
                    paths={paths}
                    credentialStatus={credentialStatus}
                    theme={theme}
                    onChangeTheme={(nextTheme) => {
                      setTheme(nextTheme);
                    }}
                    onSaveConfig={async (patch, options) => {
                      try {
                        const updated = await client.updateConfig(patch);
                        setConfig(updated);
                        if (patch.theme !== undefined) {
                          setTheme(updated.theme);
                        }
                        if (!options?.silent) {
                          notify("info", "设置已保存");
                        }
                      } catch (err) {
                        handleActionError(err, "保存设置失败");
                        throw err;
                      }
                    }}
                    onScanAndConnect={handleScanAndConnect}
                    onInstallSshKey={async (req: InstallSshKeyRequest) => {
                      try {
                        const res = await client.installSshKey(req);
                        notify("info", res.message || "已配置免密登录");
                        const cred = await client.getCredentialStatus().catch(() => null);
                        if (cred) {
                          setCredentialStatus(cred);
                        }
                      } catch (err) {
                        handleActionError(err, "配置免密登录失败");
                        throw err;
                      }
                    }}
                    onSetPassword={async (password, persistKeychain) => {
                      try {
                        const cred = await client.setRuntimePassword(password, persistKeychain);
                        setCredentialStatus(cred);
                        notify(
                          "info",
                          persistKeychain
                            ? "设备密码已保存到系统钥匙串"
                            : "设备密码已生效",
                        );
                      } catch (err) {
                        handleActionError(err, "设置设备密码失败");
                        throw err;
                      }
                    }}
                    onClearPassword={async () => {
                      try {
                        const cred = await client.clearRuntimePassword();
                        setCredentialStatus(cred);
                        notify("info", "已清除设备密码");
                      } catch (err) {
                        handleActionError(err, "清除设备密码失败");
                      }
                    }}
                    onNotify={notify}
                  />
                ) : null}

                {route.kind === "plugin_page" ? (
                  activePluginPage ? (
                    <section className="plugin-page-view" aria-label={activePluginPage.title}>
                      <header className="subview-header">
                        <div className="subview-header-left">
                          <button
                            type="button"
                            className="subview-back-btn"
                            onClick={() => handleSelectRoute({ kind: "builtin", id: "plugins" })}
                          >
                            <ArrowLeftIcon width={15} height={15} />
                            <span>返回插件列表</span>
                          </button>
                          <h1 className="subview-title">{activePluginPage.title}</h1>
                        </div>
                        <div className="view-actions">
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => handleOpenPluginSettings(activePluginPage.pluginId)}
                          >
                            插件设置
                          </button>
                        </div>
                      </header>
                      <PluginMountHost
                        mountKey={`${activePluginPage.key}:${activePluginPage.reloadToken}`}
                        title={activePluginPage.title}
                        mount={activePluginPage.mount}
                        createContext={() => createPluginContext(activePluginPage.pluginId)}
                        variant="page"
                      />
                    </section>
                  ) : (
                    <div className="empty-placeholder">
                      <span>该插件视图已卸载或尚未加载</span>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => handleSelectRoute({ kind: "builtin", id: "plugins" })}
                      >
                        返回插件列表
                      </button>
                    </div>
                  )
                ) : null}

                {route.kind === "external_panel" ? (
                  activeExternalPanel ? (
                    <ExternalWebPanel
                      title={activeExternalPanel.pluginName}
                      url={activeExternalPanel.url}
                      onBack={() => handleSelectRoute({ kind: "builtin", id: "plugins" })}
                      onOpenSettings={() =>
                        handleOpenPluginSettings(activeExternalPanel.pluginId)
                      }
                    />
                  ) : (
                    <div className="empty-placeholder">
                      <span>外部面板当前不可用</span>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => handleSelectRoute({ kind: "builtin", id: "plugins" })}
                      >
                        返回插件列表
                      </button>
                    </div>
                  )
                ) : null}
              </>
            )}
          </main>

          {bootstrapping ? (
            companionOpen && !isDrawer ? (
              <aside
                className="companion-pane"
                aria-busy="true"
                aria-label="正在加载设备连接状态"
              >
                <div className="companion-body">
                  <div className="skeleton-block skeleton-block-lg" />
                  <div className="skeleton-line skeleton-line-short" />
                </div>
              </aside>
            ) : null
          ) : (
            <DeviceCompanionPane
              open={effectiveCompanionOpen}
              isDrawer={isDrawer}
              boardConnected={boardConnected}
              boardHost={daemonStatus?.board.active_host ?? null}
              boardEndpointKind={daemonStatus?.board.endpoint_kind ?? null}
              boardError={daemonStatus?.board.last_error ?? null}
              mirrorStatus={mirrorStatus}
              mirrorStreamUrl={client.getMirrorStreamUrl(mirrorStreamToken)}
              mirrorWsUrl={client.getMirrorWsUrl()}
              promotePrimaryCta={promoteCompanionPrimaryCta}
              onClose={() => setCompanionOpenWithUrl(false)}
              onQuickConnect={handleQuickConnect}
              onOpenSettings={() => {
                if (isDrawerRef.current) {
                  setCompanionOpenWithUrl(false);
                }
                handleSelectRoute({ kind: "builtin", id: "settings" });
              }}
              onReturnDesktop={handleReturnDesktop}
              onStartMirror={handleStartMirror}
              onStopMirror={handleStopMirror}
              onUpdateMirrorOptions={async (opts) => {
                try {
                  const st = await client.updateMirrorOptions(opts);
                  setMirrorStatus(st);
                } catch (err) {
                  handleActionError(err, "更新投屏画质失败");
                }
              }}
              onSendTouch={async (ev: MirrorTouchEvent) => {
                try {
                  await client.sendMirrorTouch(ev);
                } catch {
                  // 高频触控失败不刷屏弹窗
                }
              }}
              onSendKey={async (ev: MirrorKeyEvent) => {
                try {
                  await client.sendMirrorKey(ev);
                } catch (err) {
                  handleActionError(err, "发送物理键失败");
                }
              }}
              onNotify={notify}
            />
          )}
        </div>

        <CommandPalette
          open={commandPaletteOpen}
          onOpenChange={setCommandPaletteOpen}
          boardConnected={boardConnected}
          mirrorStreaming={mirrorStreaming}
          companionOpen={effectiveCompanionOpen}
          theme={theme}
          apps={apps}
          plugins={plugins}
          pluginPages={registrySnap.pages}
          externalPanels={registrySnap.externalPanels}
          onSelectRoute={handleSelectRoute}
          onOpenPluginSettings={handleOpenPluginSettings}
          onLaunchApp={handleLaunchApp}
          onToggleMirror={handleToggleMirrorFromCommand}
          onReturnDesktop={handleReturnDesktop}
          onToggleCompanion={handleToggleCompanion}
          onConnectDevice={() => {
            if (route.kind === "builtin" && route.id === "deck") {
              void handleScanAndConnect();
            } else {
              setCompanionOpenWithUrl(true);
            }
          }}
          onChangeTheme={handleChangeThemeFromCommand}
          onCopyDiagnostics={handleCopyDiagnosticsGlobal}
        />

        <Toaster position="bottom-right" theme={resolvedTheme} className="pinea-toaster" />
      </div>
    </MotionConfig>
  );
}
