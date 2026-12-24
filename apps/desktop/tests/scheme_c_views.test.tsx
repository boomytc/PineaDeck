import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { App } from "../src/App";
import type { PineaClient } from "../src/api/client";
import {
  DEFAULT_DAEMON_PORT,
  DEFAULT_USB_BOARD_FALLBACK_HOST,
  DEFAULT_USB_BOARD_HOST,
  DEFAULT_USB_BOARD_HOSTS,
  type LogEntry,
  type PineaConfig,
  type PluginConsoleItem,
} from "../src/api/types";
import { Topbar } from "../src/components/Topbar";
import {
  readCompanionPaneState,
  readRouteFromUrl,
  setQueryParam,
  subscribeUrlState,
  writeCompanionPaneState,
  writeRouteToUrl,
} from "../src/url_state";
import { LogsView } from "../src/views/LogsView";
import { PluginsView } from "../src/views/PluginsView";
import { SettingsView } from "../src/views/SettingsView";

const BASE_CONFIG: PineaConfig = {
  server: { host: "0.0.0.0", port: DEFAULT_DAEMON_PORT },
  board: {
    hosts: [...DEFAULT_USB_BOARD_HOSTS, "192.168.1.50"],
    port: 22,
    user: "root",
    auth_mode: "password_memory",
    ssh_key_path: "",
    connect_timeout_s: 4,
    apps_dir: "/maixapp/apps",
    preinstalled_authors: ["Sipeed"],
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

const SAMPLE_PLUGINS: PluginConsoleItem[] = [
  {
    id: "sys_monitor",
    name: "系统监控",
    version: "0.2.0",
    source: "builtin",
    enabled: true,
    lifecycle_state: "running",
    health: "healthy",
    board_installed: true,
    ui_bundle_url: "/api/plugins/sys_monitor/ui/index.js",
    external_web_url: null,
    last_error: null,
    description: "采集本机状态并在设备展示",
    has_board: true,
    has_service: true,
    settings_schema: [
      { key: "interval_s", label: "刷新间隔", type: "integer", default: 1, min: 1, max: 10 },
    ],
  },
  {
    id: "ext_demo",
    name: "自定义工具",
    version: "0.1.0",
    source: "external",
    enabled: true,
    lifecycle_state: "error",
    health: "unhealthy",
    board_installed: false,
    ui_bundle_url: null,
    external_web_url: null,
    last_error: "进程异常退出",
    description: "外部扩展服务",
    has_board: false,
    has_service: true,
  },
];

function createStubClient(overrides?: Partial<PineaClient>): PineaClient {
  return {
    baseUrl: "http://127.0.0.1:8895",
    transport: "http",
    syncDaemonBaseUrl: vi.fn(async () => "http://127.0.0.1:8895"),
    getDaemonStatus: vi.fn(async () => ({
      state: "running",
      version: "0.2.0",
      listen_url: "http://127.0.0.1:8895",
      uptime_s: 10,
      board: {
        state: "disconnected",
        active_host: null,
        endpoint_kind: null,
        last_error: null,
      },
      plugin_count: 0,
      running_plugins: 0,
    })),
    getConfig: vi.fn(async () => structuredClone(BASE_CONFIG)),
    getPaths: vi.fn(async () => ({
      config_dir: "/tmp/cfg",
      data_dir: "/tmp/data",
      state_dir: "/tmp/state",
      cache_dir: "/tmp/cache",
      logs_dir: "/tmp/logs",
    })),
    getCredentialStatus: vi.fn(async () => ({
      auth_mode: "password_memory",
      has_memory_password: false,
      has_keychain_password: false,
      detected_key_path: null,
    })),
    getMirrorStatus: vi.fn(async () => ({
      state: "idle",
      host: null,
      fps: 0,
      target_fps: 10,
      quality: 75,
      viewers: 0,
      osd_active: false,
      kbps: 0,
      last_error: null,
    })),
    getRecentLogs: vi.fn(async () => [
      {
        timestamp_ms: 1700000001000,
        level: "info",
        source: "daemon",
        plugin_id: null,
        message: "初始化完成",
      },
    ]),
    listPlugins: vi.fn(async () => []),
    listBoardApps: vi.fn(async () => []),
    subscribeEvents: vi.fn(() => () => {}),
    getMirrorStreamUrl: vi.fn((token = 1) => `/api/board/mirror/stream?t=${token}`),
    getMirrorWsUrl: vi.fn(() => "ws://127.0.0.1:8895/api/board/mirror/ws"),
    getBoardAppIconUrl: vi.fn((id: string) => `/api/board/apps/${id}/icon`),
    createPluginRpcClient: vi.fn(),
    ...overrides,
  } as unknown as PineaClient;
}

describe("v2 URL 状态、三大核心视图与主壳集成回归测试", () => {
  beforeEach(() => {
    window.history.replaceState(null, "", "/");
    if (typeof Element !== "undefined" && typeof Element.prototype.scrollIntoView !== "function") {
      Element.prototype.scrollIntoView = vi.fn();
    }
    if (typeof window !== "undefined" && typeof window.ResizeObserver !== "function") {
      window.ResizeObserver = class ResizeObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
  });

  afterEach(() => {
    cleanup();
    window.history.replaceState(null, "", "/");
  });

  it("url_state 双向同步路由、伴随栏状态与默认值清理并响应 popstate", () => {
    const listener = vi.fn();
    const unsub = subscribeUrlState(listener);

    expect(readRouteFromUrl()).toEqual({ kind: "builtin", id: "deck" });
    expect(readCompanionPaneState(true)).toBe(true);

    writeRouteToUrl({ kind: "builtin", id: "logs" });
    expect(window.location.search).toBe("?view=logs");
    expect(readRouteFromUrl()).toEqual({ kind: "builtin", id: "logs" });

    setQueryParam("level", "error", { defaultValue: "all" });
    expect(window.location.search).toBe("?view=logs&level=error");

    writeCompanionPaneState(false, true);
    expect(readCompanionPaneState(true)).toBe(false);
    expect(window.location.search).toBe("?view=logs&level=error&pane=0");

    writeRouteToUrl({ kind: "builtin", id: "deck" });
    expect(window.location.search).toBe("?pane=0");

    writeCompanionPaneState(true, true);
    expect(window.location.search).toBe("");

    window.dispatchEvent(new PopStateEvent("popstate"));
    expect(listener).toHaveBeenCalled();
    unsub();
  });

  it("SettingsView 使用 3 列地址网格、2 列偏好与目录网格、右键菜单、双 USB 保护且仅保留单一主按钮", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const onChangeTheme = vi.fn();
    const onSaveConfig = vi.fn(async () => {});
    const onScanAndConnect = vi.fn(async () => {});
    const onNotify = vi.fn();

    const { container } = render(
      <SettingsView
        config={BASE_CONFIG}
        paths={{
          config_dir: "/tmp/cfg",
          data_dir: "/tmp/data",
          state_dir: "/tmp/state",
          cache_dir: "/tmp/cache",
          logs_dir: "/tmp/logs",
        }}
        credentialStatus={{
          auth_mode: "password_memory",
          has_memory_password: false,
          has_keychain_password: false,
          detected_key_path: null,
        }}
        theme="system"
        onChangeTheme={onChangeTheme}
        onSaveConfig={onSaveConfig}
        onScanAndConnect={onScanAndConnect}
        onInstallSshKey={async () => {}}
        onSetPassword={async () => {}}
        onClearPassword={async () => {}}
        onNotify={onNotify}
      />,
    );

    expect(container.querySelector(".settings-hosts-grid")).not.toBeNull();
    expect(container.querySelector(".settings-prefs-grid")).not.toBeNull();
    expect(container.querySelector(".settings-paths-grid")).not.toBeNull();
    expect(container.querySelector(".view-header")).toBeNull();

    // 10.79.64.1 与 10.79.63.1 均受保护不可移除
    expect(screen.getByText(DEFAULT_USB_BOARD_HOST)).toBeDefined();
    expect(screen.getByText(DEFAULT_USB_BOARD_FALLBACK_HOST)).toBeDefined();
    expect(screen.queryByRole("button", { name: `移除地址 ${DEFAULT_USB_BOARD_HOST}` })).toBeNull();
    expect(
      screen.queryByRole("button", { name: `移除地址 ${DEFAULT_USB_BOARD_FALLBACK_HOST}` }),
    ).toBeNull();

    // USB 地址右键菜单仅有复制地址，无移除地址
    fireEvent.contextMenu(container.querySelector(`[data-host="${DEFAULT_USB_BOARD_HOST}"]`)!);
    expect(await screen.findByRole("menuitem", { name: "复制地址" })).toBeDefined();
    expect(screen.queryByRole("menuitem", { name: "移除地址" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "复制地址" }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(DEFAULT_USB_BOARD_HOST);
    });

    // 非 USB 地址右键可移除
    fireEvent.contextMenu(container.querySelector('[data-host="192.168.1.50"]')!);
    fireEvent.click(await screen.findByRole("menuitem", { name: "移除地址" }));
    expect(screen.queryByText("192.168.1.50")).toBeNull();

    // 添加局域网地址
    const addHostInput = screen.getByLabelText("添加局域网地址") as HTMLInputElement;
    fireEvent.change(addHostInput, { target: { value: "192.168.1.88" } });
    fireEvent.click(screen.getByRole("button", { name: "添加地址" }));
    expect(screen.getByText("192.168.1.88")).toBeDefined();

    // 全页唯一填充主按钮为「保存并连接」
    const primaryButtons = container.querySelectorAll("button.btn-primary");
    expect(primaryButtons.length).toBe(1);
    expect(primaryButtons[0]?.textContent).toBe("保存并连接");

    // 切换主题（SegmentedControl radio）与托盘开关立即自动持久化
    fireEvent.click(screen.getByRole("radio", { name: "深色" }));
    expect(onChangeTheme).toHaveBeenCalledWith("dark");
    expect(onSaveConfig).toHaveBeenCalledWith({ theme: "dark" }, { silent: true });

    const startMinToggle = screen.getByLabelText("启动时最小化到托盘") as HTMLInputElement;
    fireEvent.click(startMinToggle);
    expect(onSaveConfig).toHaveBeenCalledWith(
      {
        tray: {
          enabled: true,
          close_to_tray: true,
          start_minimized: true,
        },
      },
      { silent: true },
    );

    // 数据目录右键复制路径
    fireEvent.contextMenu(screen.getByText("/tmp/cfg"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "复制路径" }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("/tmp/cfg");
    });

    expect(container.textContent).not.toContain("守护进程");
  });

  it("SettingsView 切主题/托盘不覆写未提交设备表单、主题失败回滚、托盘连点串行合并且端口支持删空校验", async () => {
    const onChangeTheme = vi.fn();
    let trayResolve1: (() => void) | null = null;
    const savedPatches: Array<Partial<PineaConfig>> = [];
    let currentConfig: PineaConfig = structuredClone(BASE_CONFIG);

    const onSaveConfig = vi.fn(async (patch: Partial<PineaConfig>) => {
      savedPatches.push(patch);
      if (patch.theme === "light") {
        throw new Error("save theme failed");
      }
      if (patch.tray && !trayResolve1) {
        await new Promise<void>((resolve) => {
          trayResolve1 = resolve;
        });
      }
      currentConfig = {
        ...currentConfig,
        ...patch,
        board: patch.board ? { ...patch.board } : { ...currentConfig.board },
        tray: patch.tray ? { ...patch.tray } : { ...currentConfig.tray },
      };
    });

    const baseProps = {
      paths: null,
      credentialStatus: {
        auth_mode: "password_memory" as const,
        has_memory_password: false,
        has_keychain_password: false,
        detected_key_path: null,
      },
      onChangeTheme,
      onSaveConfig,
      onScanAndConnect: vi.fn(async () => {}),
      onInstallSshKey: vi.fn(async () => {}),
      onSetPassword: vi.fn(async () => {}),
      onClearPassword: vi.fn(async () => {}),
      onNotify: vi.fn(),
    };

    const { rerender } = render(
      <SettingsView config={currentConfig} theme="system" {...baseProps} />,
    );

    // paths 为空时渲染骨架网格
    expect(screen.getByLabelText("正在加载数据目录")).toBeDefined();

    // 1. 用户编辑设备连接表单但尚未提交
    const addHostInput = screen.getByLabelText("添加局域网地址") as HTMLInputElement;
    fireEvent.change(addHostInput, { target: { value: "192.168.9.99" } });
    fireEvent.click(screen.getByRole("button", { name: "添加地址" }));
    const portInput = screen.getByLabelText("端口") as HTMLInputElement;
    fireEvent.change(portInput, { target: { value: "2222" } });

    // 2. 切换主题成功后父组件传回全新 config 引用，不得覆写未保存的设备表单
    fireEvent.click(screen.getByRole("radio", { name: "深色" }));
    await waitFor(() => {
      expect(onSaveConfig).toHaveBeenCalledWith({ theme: "dark" }, { silent: true });
    });
    rerender(<SettingsView config={{ ...currentConfig }} theme="dark" {...baseProps} />);
    expect(screen.getByText("192.168.9.99")).toBeDefined();
    expect((screen.getByLabelText("端口") as HTMLInputElement).value).toBe("2222");

    // 3. 切换主题失败时回滚到服务端已保存主题
    onChangeTheme.mockClear();
    fireEvent.click(screen.getByRole("radio", { name: "浅色" }));
    expect(onChangeTheme).toHaveBeenNthCalledWith(1, "light");
    await waitFor(() => {
      expect(onChangeTheme).toHaveBeenNthCalledWith(2, "dark");
    });

    // 4. 托盘两开关快速连点串行合并最新草稿，防止乱序覆盖
    const closeToggle = screen.getByLabelText("最小化到托盘") as HTMLInputElement;
    const startMinToggle = screen.getByLabelText("启动时最小化到托盘") as HTMLInputElement;
    fireEvent.click(closeToggle);
    fireEvent.click(startMinToggle);

    expect(closeToggle.checked).toBe(false);
    expect(startMinToggle.checked).toBe(true);
    expect(trayResolve1).not.toBeNull();
    trayResolve1!();

    await waitFor(() => {
      const trayPatches = savedPatches.filter((p) => p.tray !== undefined);
      expect(trayPatches.length).toBe(2);
      expect(trayPatches[1]?.tray).toEqual({
        enabled: true,
        close_to_tray: false,
        start_minimized: true,
      });
    });

    // 5. 端口校验
    fireEvent.change(portInput, { target: { value: "" } });
    expect(portInput.value).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "保存并连接" }));
    expect(screen.getByRole("alert").textContent).toContain("1–65535");
    expect(portInput.getAttribute("aria-invalid")).toBe("true");

    // 6. SSH 密钥模式（SegmentedControl radio）标签对齐「设备密码」
    fireEvent.click(screen.getByRole("radio", { name: "SSH 密钥" }));
    expect(screen.getByLabelText("设备密码")).toBeDefined();
    expect(screen.queryByLabelText("引导密码")).toBeNull();
  });

  it("LogsView 使用中文映射、支持右键筛选来源与复制、双向同步 URL 并在诊断降级时发 warn 提示", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const onNotify = vi.fn();
    const entries: LogEntry[] = [
      {
        timestamp_ms: Date.now() - 2000,
        level: "info",
        source: "daemon",
        plugin_id: null,
        message: "服务启动完成",
      },
      {
        timestamp_ms: Date.now() - 1000,
        level: "error",
        source: "plugin",
        plugin_id: "sys_monitor",
        message: "采样超时",
      },
    ];

    const { container } = render(
      <LogsView
        logs={entries}
        daemonStatus={null}
        paths={null}
        plugins={SAMPLE_PLUGINS}
        transport="http"
        onFetchDiagnostics={async () => {
          throw new Error("offline");
        }}
        onClearLogs={() => {}}
        onNotify={onNotify}
      />,
    );

    const logSources = Array.from(container.querySelectorAll(".log-source")).map(
      (el) => el.textContent,
    );
    expect(logSources).toEqual(["本地服务", "系统监控"]);
    expect(screen.queryByText("ERROR")).toBeNull();
    expect(container.querySelector(".view-header")).toBeNull();

    // 右键日志行：「仅筛选此来源」立即切换来源筛选并同步 URL
    fireEvent.contextMenu(screen.getByText("采样超时"));
    expect(await screen.findByRole("menuitem", { name: "复制此条" })).toBeDefined();
    expect(screen.getByRole("menuitem", { name: "复制诊断信息" })).toBeDefined();
    fireEvent.click(screen.getByRole("menuitem", { name: "仅筛选此来源" }));

    expect(window.location.search).toContain("source=plugin%3Asys_monitor");
    expect(screen.getByText("匹配 1 条")).toBeDefined();

    // 后端诊断接口失败降级复制时发 warn 通知
    fireEvent.click(screen.getByRole("button", { name: "复制诊断信息" }));
    await waitFor(() => {
      expect(onNotify).toHaveBeenCalledWith("warn", expect.stringContaining("降级"));
    });
  });

  it("LogsView 滚动截断头部时保持展开行稳定，筛选缩短后重置回到底部浮钮并滚入底行详情", () => {
    const entryA: LogEntry = {
      timestamp_ms: 1700000001000,
      level: "info",
      source: "daemon",
      plugin_id: null,
      message: "第一条日志",
    };
    const entryB: LogEntry = {
      timestamp_ms: 1700000002000,
      level: "error",
      source: "device",
      plugin_id: null,
      message: "关键错误日志",
    };
    const entryC: LogEntry = {
      timestamp_ms: 1700000003000,
      level: "info",
      source: "daemon",
      plugin_id: null,
      message: "新增日志",
    };

    const props = {
      daemonStatus: null,
      paths: null,
      plugins: SAMPLE_PLUGINS,
      transport: "http" as const,
      onFetchDiagnostics: async () => {
        throw new Error("unused");
      },
      onClearLogs: () => {},
      onNotify: () => {},
    };

    const { container, rerender } = render(<LogsView logs={[entryA, entryB]} {...props} />);

    const consoleEl = container.querySelector(".logs-console") as HTMLDivElement;
    vi.spyOn(consoleEl, "getBoundingClientRect").mockReturnValue({
      top: 0,
      bottom: 200,
      left: 0,
      right: 400,
      width: 400,
      height: 200,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const scrollIntoViewSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewSpy;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      if (this.classList.contains("log-row-detail")) {
        return {
          top: 180,
          bottom: 240,
          left: 0,
          right: 400,
          width: 400,
          height: 60,
          x: 0,
          y: 180,
          toJSON: () => ({}),
        };
      }
      return {
        top: 0,
        bottom: 200,
        left: 0,
        right: 400,
        width: 400,
        height: 200,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      };
    });

    fireEvent.click(screen.getByText("关键错误日志"));
    expect(screen.getByRole("button", { name: "复制" })).toBeDefined();
    expect(scrollIntoViewSpy).toHaveBeenCalledWith({ block: "nearest" });

    rerender(<LogsView logs={[entryB, entryC]} {...props} />);
    expect(screen.getByRole("button", { name: "复制" })).toBeDefined();

    Object.defineProperty(consoleEl, "scrollHeight", { value: 600, configurable: true });
    Object.defineProperty(consoleEl, "clientHeight", { value: 200, configurable: true });
    Object.defineProperty(consoleEl, "scrollTop", { value: 100, writable: true, configurable: true });
    fireEvent.scroll(consoleEl);
    expect(screen.getByRole("button", { name: "回到底部" })).toBeDefined();

    Object.defineProperty(consoleEl, "scrollHeight", { value: 120, configurable: true });
    fireEvent.change(screen.getByLabelText("按日志级别筛选"), {
      target: { value: "error" },
    });
    expect(screen.queryByRole("button", { name: "回到底部" })).toBeNull();
    vi.restoreAllMocks();
  });

  it("PluginsView 使用 .plugin-grid、支持乐观启停开关失败回滚、右键/ConfirmDialog 移除与 ModalDialog 添加保留列表上下文", async () => {
    let failStop = true;
    const stopDeferred: { reject?: (err: Error) => void } = {};
    const onStopPlugin = vi.fn(
      () =>
        new Promise<void>((_, reject) => {
          if (failStop) {
            stopDeferred.reject = reject;
          }
        }),
    );
    const onAddExternalPlugin = vi.fn(async () => {});
    const onRemoveExternalPlugin = vi.fn(async () => {});

    const { container } = render(
      <PluginsView
        plugins={SAMPLE_PLUGINS}
        uiErrors={{}}
        boardConnected={false}
        onRefresh={async () => {}}
        onDeployBoard={async () => {}}
        onStartPlugin={async () => {}}
        onStopPlugin={onStopPlugin}
        onRestartPlugin={async () => {}}
        onReloadPluginUi={async () => {}}
        onOpenExternalPanel={() => {}}
        onLoadSettings={async () => ({ interval_s: 2 })}
        onSaveSettings={async () => {}}
        onAddExternalPlugin={onAddExternalPlugin}
        onRemoveExternalPlugin={onRemoveExternalPlugin}
      />,
    );

    expect(container.querySelector(".plugin-grid")).not.toBeNull();
    expect(container.querySelector(".view-header")).toBeNull();

    // 支持按关键词筛选插件并在无匹配时清除搜索
    const searchInput = screen.getByLabelText("筛选插件") as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: "自定义" } });
    expect(container.querySelectorAll(".plugin-tile").length).toBe(1);
    fireEvent.change(searchInput, { target: { value: "不存在的插件" } });
    expect(screen.getByText("没有匹配的插件")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "清除搜索" }));
    expect(container.querySelectorAll(".plugin-tile").length).toBe(2);

    // 仅异常插件显示徽章
    const badges = container.querySelectorAll(".badge");
    expect(badges.length).toBe(1);
    expect(badges[0]?.textContent).toBe("异常");

    // 乐观启停开关：点击立即翻转为 aria-checked=false，失败后原位回滚为 true
    const monitorSwitch = screen.getByRole("switch", { name: "停止 系统监控" });
    expect(monitorSwitch.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(monitorSwitch);
    expect(monitorSwitch.getAttribute("aria-checked")).toBe("false");

    stopDeferred.reject?.(new Error("stop failed"));
    await waitFor(() => {
      expect(monitorSwitch.getAttribute("aria-checked")).toBe("true");
    });
    failStop = false;

    // 「添加插件」打开居中 ModalDialog 且底层插件网格仍保持可见
    fireEvent.click(screen.getByRole("button", { name: "添加插件" }));
    expect(await screen.findByRole("dialog")).toBeDefined();
    expect(window.location.search).toContain("mode=add");
    expect(container.querySelector(".plugin-grid")).not.toBeNull();

    // 弹窗内使用 SegmentedControl 切换来源类型，且目录模式不夹带外部进程残留字段
    fireEvent.click(screen.getByRole("radio", { name: "外部进程" }));
    fireEvent.change(screen.getByLabelText("插件标识"), { target: { value: "stale_id" } });
    fireEvent.change(screen.getByLabelText("显示名称"), { target: { value: "残留名称" } });
    fireEvent.change(screen.getByLabelText("备注"), { target: { value: "残留备注" } });

    fireEvent.click(screen.getByRole("radio", { name: "插件目录" }));
    fireEvent.change(screen.getByLabelText("插件目录"), { target: { value: "/tmp/demo-plugin" } });
    const submitButtons = screen.getAllByRole("button", { name: "添加插件" });
    fireEvent.click(submitButtons[submitButtons.length - 1]!);

    await waitFor(() => {
      expect(onAddExternalPlugin).toHaveBeenCalledWith({
        id: "",
        name: "",
        description: "",
        path: "/tmp/demo-plugin",
        cwd: "",
        command: [],
        timeout_s: 120,
      });
    });

    // 右键外部插件格触发「移除插件...」唤起 ConfirmDialog 确认移除
    fireEvent.contextMenu(container.querySelector('[data-plugin-id="ext_demo"]')!);
    fireEvent.click(await screen.findByRole("menuitem", { name: "移除插件..." }));
    const confirmDialog = await screen.findByRole("alertdialog");
    expect(confirmDialog.textContent).toContain("自定义工具");
    fireEvent.click(screen.getByRole("button", { name: "移除" }));
    await waitFor(() => {
      expect(onRemoveExternalPlugin).toHaveBeenCalledWith("ext_demo");
    });
  });

  it("PluginsView 详情页保持骨架图防竞态、移除失败留页、移除成功 replace 清理 URL", async () => {
    const deferred: { resolve?: (val: Record<string, unknown>) => void } = {};
    const onLoadSettings = vi.fn(
      () =>
        new Promise<Record<string, unknown>>((resolve) => {
          deferred.resolve = resolve;
        }),
    );

    let failRemove = true;
    const onRemoveExternalPlugin = vi.fn(async () => {
      if (failRemove) {
        throw new Error("remove failed");
      }
    });

    const commonProps = {
      uiErrors: {},
      boardConnected: true,
      onRefresh: async () => {},
      onDeployBoard: async () => {},
      onStartPlugin: async () => {},
      onStopPlugin: async () => {},
      onRestartPlugin: async () => {},
      onReloadPluginUi: async () => {},
      onOpenExternalPanel: () => {},
      onLoadSettings,
      onSaveSettings: async () => {},
      onAddExternalPlugin: async () => {},
      onRemoveExternalPlugin,
    };

    const { container, rerender } = render(
      <PluginsView plugins={SAMPLE_PLUGINS} {...commonProps} />,
    );

    // 1. 进入含 schema 的 sys_monitor 详情
    fireEvent.click(container.querySelector('[data-plugin-id="sys_monitor"]')!);
    expect(screen.getByLabelText("正在加载插件设置")).toBeDefined();
    expect(onLoadSettings).toHaveBeenCalledTimes(1);

    deferred.resolve?.({ interval_s: 2 });
    const intervalInput = (await screen.findByLabelText("刷新间隔")) as HTMLInputElement;
    expect(intervalInput.value).toBe("2");
    fireEvent.change(intervalInput, { target: { value: "5" } });

    const updatedPlugins: PluginConsoleItem[] = SAMPLE_PLUGINS.map((p) =>
      p.id === "sys_monitor"
        ? {
            ...p,
            lifecycle_state: "stopped",
            settings_schema: p.settings_schema?.map((f) => ({ ...f })),
          }
        : { ...p },
    );
    rerender(<PluginsView plugins={updatedPlugins} {...commonProps} />);
    expect(onLoadSettings).toHaveBeenCalledTimes(1);
    expect((screen.getByLabelText("刷新间隔") as HTMLInputElement).value).toBe("5");

    // 2. 返回列表再进入 ext_demo 详情测试 ConfirmDialog 移除失败/成功流程
    fireEvent.click(screen.getByRole("button", { name: "返回插件列表" }));
    fireEvent.click(container.querySelector('[data-plugin-id="ext_demo"]')!);
    expect(window.location.search).toContain("plugin=ext_demo");

    fireEvent.click(screen.getByRole("button", { name: "移除插件" }));
    await screen.findByRole("alertdialog");
    fireEvent.click(screen.getByRole("button", { name: "移除" }));
    await waitFor(() => {
      expect(onRemoveExternalPlugin).toHaveBeenCalledTimes(1);
    });
    expect(window.location.search).toContain("plugin=ext_demo");

    failRemove = false;
    const replaceSpy = vi.spyOn(window.history, "replaceState");
    fireEvent.click(screen.getByRole("button", { name: "移除插件" }));
    await screen.findByRole("alertdialog");
    fireEvent.click(screen.getByRole("button", { name: "移除" }));
    await waitFor(() => {
      expect(window.location.search).not.toContain("plugin=ext_demo");
    });
    expect(replaceSpy).toHaveBeenCalled();
    replaceSpy.mockRestore();
  });

  it("应用排序回读失败或顺序不符时可重试，确认设备顺序后才收起草稿", async () => {
    const apps = ["first", "second"].map((id, order_index) => ({
      id, name: id, order_index, description: "", author: "", version: "1",
      running: false, protected: false, icon_path: null, icon_hash: null,
    }));
    const listBoardApps = vi.fn<PineaClient["listBoardApps"]>()
      .mockResolvedValueOnce(apps)
      .mockRejectedValueOnce(new Error("读取失败"))
      .mockResolvedValueOnce(apps)
      .mockResolvedValue(apps.map(app => ({ ...app, order_index: 1 - app.order_index })));
    const saveDesktopOrder = vi.fn(async () => {});
    const status = await createStubClient().getDaemonStatus();
    const client = createStubClient({
      listBoardApps, saveDesktopOrder,
      getDaemonStatus: async () => ({
        ...status,
        board: { ...status.board, state: "connected", active_host: "test" },
      }),
    });
    const { container } = render(<App client={client} />);
    const first = await screen.findByRole("button", { name: "启动 first" });
    const second = screen.getByRole("button", { name: "启动 second" });
    Object.defineProperties(second.closest(".app-tile-cell")!, {
      offsetLeft: { value: 90 },
      offsetWidth: { value: 90 },
      offsetHeight: { value: 68 },
    });
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => second });
    try {
      fireEvent(first, new MouseEvent("pointerdown", { bubbles: true, clientX: 10 }));
      fireEvent(window, new MouseEvent("pointermove", { clientX: 100 }));
      fireEvent(window, new MouseEvent("pointerup", { clientX: 100 }));
    } finally {
      Reflect.deleteProperty(document, "elementFromPoint");
    }
    for (let i = 1; i <= 3; i++) {
      fireEvent.click(await screen.findByRole("button", { name: "保存排序" }));
      await waitFor(() => expect(listBoardApps).toHaveBeenCalledTimes(i + 1));
      expect(saveDesktopOrder).toHaveBeenNthCalledWith(i, ["second", "first"]);
      expect(container.querySelector("[data-app-id]")?.getAttribute("data-app-id")).toBe("second");
    }
    await waitFor(() => expect(screen.queryByLabelText("桌面排序未保存变更")).toBeNull());
  });

  it("插件列表刷新乱序时忽略已经移除的旧记录", async () => {
    writeRouteToUrl({ kind: "builtin", id: "plugins" });
    const external = SAMPLE_PLUGINS[1]!;
    let resolveOld!: (plugins: PluginConsoleItem[]) => void;
    const delayed = new Promise<PluginConsoleItem[]>((resolve) => { resolveOld = resolve; });
    const listPlugins = vi.fn<PineaClient["listPlugins"]>()
      .mockResolvedValueOnce([external])
      .mockReturnValueOnce(delayed)
      .mockResolvedValueOnce([]);
    let emit!: Parameters<PineaClient["subscribeEvents"]>[0];
    const client = createStubClient({
      listPlugins,
      subscribeEvents: (listener) => { emit = listener; return () => {}; },
    });
    render(<App client={client} />);
    expect(await screen.findByText(external.name)).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "刷新列表" }));
    await act(async () => {
      emit({ type: "plugin_state_changed", payload: SAMPLE_PLUGINS[0]! });
    });
    expect(await screen.findByText("暂无插件")).toBeDefined();
    await act(async () => { resolveOld([external]); });
    expect(screen.queryByText(external.name)).toBeNull();
    expect(screen.getByText("暂无插件")).toBeDefined();
  });

  it("仅设置临时密码时不误报钥匙串读取失败", async () => {
    writeRouteToUrl({ kind: "builtin", id: "settings" });
    const client = createStubClient({
      getCredentialStatus: async () => ({
        auth_mode: "password_memory",
        has_memory_password: true,
        has_keychain_password: null,
        detected_key_path: null,
      }),
    });
    render(<App client={client} />);
    expect(await screen.findByText(/未查询系统钥匙串/)).toBeDefined();
    expect(screen.getByRole("button", { name: "清除密码" })).toBeDefined();
  });

  it("App 主壳：未连接应用页自动隐藏重复伴随栏、顶栏接入 ⌘K 命令面板、清空日志支持 5 秒撤销恢复", async () => {
    const stubClient = createStubClient();
    const { container } = render(<App client={stubClient} />);

    // 1. 等待初始化完成：未连接位于「应用」页时居中渲染 HardwareOnboarding 且隐藏右侧重复伴随栏
    expect(await screen.findByText("连接松果 CAM")).toBeDefined();
    expect(container.querySelector(".companion-pane")).toBeNull();
    expect(container.querySelectorAll("button.btn-primary").length).toBeLessThanOrEqual(1);
    expect(container.querySelector(".topbar-nav-pill")).not.toBeNull();

    // 2. 顶栏 ⌘K 按钮打开全局 CommandPalette
    fireEvent.click(screen.getByRole("button", { name: "打开命令面板" }));
    expect(await screen.findByPlaceholderText(/搜索设备应用/)).toBeDefined();
    fireEvent.keyDown(document, { key: "Escape" });

    // 3. 切至「日志」页：右侧未连接伴随栏正常显示，清空日志弹出带「撤销」的 Sonner Toast，点击撤销还原日志
    fireEvent.click(screen.getByRole("button", { name: /日志/ }));
    expect(await screen.findByText("初始化完成")).toBeDefined();
    expect(container.querySelector(".companion-pane")).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "清空日志" }));
    expect(await screen.findByText("暂无日志记录")).toBeDefined();

    const undoBtn = await screen.findByRole("button", { name: "撤销" });
    fireEvent.click(undoBtn);
    expect(await screen.findByText("初始化完成")).toBeDefined();
  });

  it("方案 1 收归：Topbar 固定 4 项且插件页高亮「插件」，PluginsView 卡片直达界面并通过右键/详情切换设置", async () => {
    const onSelectRoute = vi.fn();
    const { container: topbarContainer, unmount: unmountTopbar } = render(
      <Topbar
        activeRoute={{ kind: "plugin_page", key: "sys_monitor:monitor" }}
        onSelectRoute={onSelectRoute}
        daemonStatus={null}
        errorLogCount={0}
        companionOpen={false}
        onToggleCompanion={() => {}}
      />,
    );

    const navButtons = Array.from(topbarContainer.querySelectorAll(".topbar-nav-btn")).map(
      (el) => el.textContent?.trim(),
    );
    expect(navButtons).toEqual(["应用", "插件", "日志", "设置"]);
    const pluginsNav = screen.getByRole("button", { name: "插件" });
    expect(pluginsNav.getAttribute("aria-current")).toBe("page");
    unmountTopbar();

    const onOpenPluginPage = vi.fn();
    const { container } = render(
      <PluginsView
        plugins={SAMPLE_PLUGINS}
        pluginPages={[
          {
            key: "sys_monitor:monitor",
            pluginId: "sys_monitor",
            pluginName: "系统监控",
            id: "monitor",
            title: "系统监控",
            icon: "activity",
            order: 10,
            reloadToken: 1,
            mount: () => {},
          },
        ]}
        uiErrors={{}}
        boardConnected={true}
        onRefresh={async () => {}}
        onDeployBoard={async () => {}}
        onStartPlugin={async () => {}}
        onStopPlugin={async () => {}}
        onRestartPlugin={async () => {}}
        onReloadPluginUi={async () => {}}
        onOpenPluginPage={onOpenPluginPage}
        onOpenExternalPanel={() => {}}
        onLoadSettings={async () => ({ interval_s: 1 })}
        onSaveSettings={async () => {}}
        onAddExternalPlugin={async () => {}}
        onRemoveExternalPlugin={async () => {}}
      />,
    );

    // 点击带界面的插件卡片直接打开其页面
    fireEvent.click(container.querySelector('[data-plugin-id="sys_monitor"]')!);
    expect(onOpenPluginPage).toHaveBeenCalledWith("sys_monitor:monitor");

    // 右键菜单同时提供「打开界面」与「设置」，点击「设置」进入详情页并可从头部再次「打开界面」
    fireEvent.contextMenu(container.querySelector('[data-plugin-id="sys_monitor"]')!);
    expect(await screen.findByRole("menuitem", { name: "打开界面" })).toBeDefined();
    fireEvent.click(screen.getByRole("menuitem", { name: "设置" }));
    expect(await screen.findByRole("button", { name: "打开界面" })).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "打开界面" }));
    expect(onOpenPluginPage).toHaveBeenCalledTimes(2);
  });
});
