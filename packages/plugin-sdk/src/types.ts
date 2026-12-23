import type { PluginRpcClient } from "./rpc.js";

/** 界面主题模式（与 Rust `pinea_protocol::ThemeMode` 保持一致）。 */
export type ThemeMode = "system" | "dark" | "light";

/** 守护进程状态机。 */
export type DaemonState =
  | "stopped"
  | "starting"
  | "running"
  | "degraded"
  | "stopping";

/** 板端连接状态。 */
export type BoardConnectionState =
  | "disconnected"
  | "connecting"
  | "connected"
  | "error";

/** 板端链路类型。 */
export type BoardEndpointKind = "usb" | "lan";

/** 板端连接态摘要。 */
export interface BoardConnectionSummary {
  state: BoardConnectionState;
  active_host: string | null;
  endpoint_kind: BoardEndpointKind | null;
  last_error: string | null;
}

/** 插件来源类型。 */
export type PluginSource = "builtin" | "external";

/** 插件运行生命周期状态。 */
export type PluginLifecycleState =
  | "disabled"
  | "stopped"
  | "starting"
  | "running"
  | "degraded"
  | "stopping"
  | "error";

/** 插件健康度。 */
export type PluginHealth = "unknown" | "healthy" | "degraded" | "unhealthy";

/** 守护进程快照中的插件摘要。 */
export interface PluginSummary {
  id: string;
  name: string;
  lifecycle_state: PluginLifecycleState;
  health: PluginHealth;
}

/** 守护进程运行态完整快照。 */
export interface DaemonStatusSnapshot {
  state: DaemonState;
  pid: number;
  version: string;
  http_port: number;
  started_at_ms: number | null;
  board: BoardConnectionSummary;
  running_plugins: PluginSummary[];
  degraded_reason: string | null;
}

/** 单个插件运行态完整视图。 */
export interface PluginRuntimeInfo {
  id: string;
  name: string;
  version: string;
  source: PluginSource;
  enabled: boolean;
  lifecycle_state: PluginLifecycleState;
  health: PluginHealth;
  board_installed: boolean;
  ui_bundle_url: string | null;
  external_web_url: string | null;
  last_error: string | null;
}

/** 投屏会话状态。 */
export type MirrorState =
  | "idle"
  | "starting"
  | "streaming"
  | "switching"
  | "error";

/** 实时投屏运行态快照。 */
export interface MirrorStatus {
  state: MirrorState;
  host: string | null;
  fps: number;
  target_fps: number;
  quality: number;
  viewers: number;
  osd_active: boolean;
  kbps: number;
  last_error: string | null;
}

/** 日志级别。 */
export type LogLevel = "trace" | "debug" | "info" | "warn" | "error";

/** 结构化日志条目。 */
export interface LogEntry {
  timestamp_ms: number;
  level: LogLevel;
  source: string;
  plugin_id: string | null;
  message: string;
}

/** 守护进程统一推送事件判别联合（与 Rust `pinea_protocol::DaemonEvent` 严格对应）。 */
export type DaemonEvent =
  | { type: "daemon_state_changed"; payload: DaemonStatusSnapshot }
  | { type: "device_status_changed"; payload: BoardConnectionSummary }
  | { type: "plugin_state_changed"; payload: PluginRuntimeInfo }
  | { type: "log_appended"; payload: LogEntry }
  | { type: "mirror_state_changed"; payload: MirrorStatus };

/** 插件设置项字段类型。 */
export type SettingFieldType =
  | "string"
  | "number"
  | "integer"
  | "boolean"
  | "string_list"
  | "select";

/** 下拉选项定义。 */
export interface SettingSelectOption {
  label: string;
  value: string;
}

/** 插件设置项 Schema（与 Rust `pinea_protocol::SettingFieldSchema` 保持一致）。 */
export interface SettingFieldSchema {
  key: string;
  label: string;
  type: SettingFieldType;
  default?: unknown;
  description?: string;
  placeholder?: string;
  min?: number;
  max?: number;
  step?: number;
  options?: readonly SettingSelectOption[];
}

/** 卸载清理函数。 */
export type CleanupFn = () => void;

/** 插件通知级别。 */
export type NotificationLevel = "info" | "warn" | "error";

/** 插件页内跳转目标。 */
export interface PluginNavigateTarget {
  pageId: string;
  params?: Record<string, string>;
}

/** 宿主向插件前端切面注入的受控运行时上下文。 */
export interface PluginUiContext {
  /** 当前插件 ID。 */
  readonly pluginId: string;
  /** 当前界面主题模式。 */
  readonly theme: ThemeMode;
  /** 面向本地守护进程的安全 RPC 客户端。 */
  readonly rpc: PluginRpcClient;
  /** 订阅守护进程统一推送事件，返回取消订阅函数。 */
  subscribeEvents(listener: (event: DaemonEvent) => void): CleanupFn;
  /** 读取当前插件的已持久化设置。 */
  getSettings<T = Record<string, unknown>>(): Promise<T>;
  /** 持久化更新当前插件设置。 */
  saveSettings(settings: Record<string, unknown>): Promise<void>;
  /** 向工作台发送非阻塞提示通知。 */
  notify(level: NotificationLevel, message: string): void;
  /** 读取当前最新的界面主题模式。 */
  getTheme?(): ThemeMode;
  /** 订阅界面主题变化，返回取消订阅函数。 */
  subscribeTheme?(listener: (theme: ThemeMode) => void): CleanupFn;
  /** 跳转到当前插件声明的指定页面，可附带查询参数。 */
  navigate?(target: PluginNavigateTarget): void;
  /** 读取当前视图关联的 URL 查询参数快照。 */
  getQueryParams?(): URLSearchParams;
  /** 更新或移除单个 URL 查询参数（`null` 表示清除）。 */
  setQueryParam?(key: string, value: string | null): void;
}

/** 插件向侧栏「插件视图」贡献的独立页面定义。 */
export interface PluginPageContribution {
  /** 页面唯一 ID（插件内唯一）。 */
  readonly id: string;
  /** 侧边栏展示标题。 */
  readonly title: string;
  /** 可选图标标识。 */
  readonly icon?: string;
  /** 排序权重（数值越小越靠前）。 */
  readonly order?: number;
  /** 将页面内容安全挂载到宿主提供的容器节点，可返回卸载清理函数。 */
  mount(
    container: HTMLElement,
    ctx: PluginUiContext,
  ): void | CleanupFn | Promise<void | CleanupFn>;
}

/** 动态 ESM 插件模块标准契约。 */
export interface PineaPluginModule {
  /** 插件唯一 ID（需与 `plugin.yaml` 中 `id` 一致）。 */
  readonly id: string;
  /** 可选显示名称。 */
  readonly name?: string;
  /** 可选版本号。 */
  readonly version?: string;
  /** 贡献的独立页面列表。 */
  readonly pages?: readonly PluginPageContribution[];
  /** 插件加载完成时的可选初始化钩子，可返回卸载清理函数。 */
  setup?(ctx: PluginUiContext): void | CleanupFn | Promise<void | CleanupFn>;
}
