import type {
  BoardConnectionSummary,
  BoardEndpointKind,
  DaemonEvent,
  DaemonStatusSnapshot,
  LogEntry,
  LogLevel,
  MirrorStatus,
  NotificationLevel,
  PluginLifecycleState,
  PluginRuntimeInfo,
  SettingFieldSchema,
  ThemeMode,
} from "@pinea-deck/plugin-sdk";

export type {
  BoardConnectionSummary,
  BoardEndpointKind,
  DaemonEvent,
  DaemonStatusSnapshot,
  LogEntry,
  LogLevel,
  MirrorStatus,
  NotificationLevel,
  PluginLifecycleState,
  PluginRuntimeInfo,
  SettingFieldSchema,
  ThemeMode,
};

/** 跨平台应用标准目录（对齐 `pinea_protocol::AppPaths`）。 */
export interface AppPaths {
  config_dir: string;
  data_dir: string;
  state_dir: string;
  cache_dir: string;
  logs_dir: string;
}

/** SSH 认证模式（对齐 `pinea_protocol::SshAuthMode`，绝不含明文密码字段）。 */
export type SshAuthMode = "key" | "password_memory" | "password_keychain";

/** 设备非密连接配置（对齐 `pinea_protocol::DeviceConfig`）。 */
export interface DeviceConfig {
  hosts: string[];
  port: number;
  user: string;
  auth_mode: SshAuthMode;
  ssh_key_path: string;
  connect_timeout_s: number;
  apps_dir: string;
  preinstalled_authors: string[];
  protected_app_ids: string[];
}

/** 主机与板端互通端点（对齐 `pinea_protocol::BoardEndpoint`）。 */
export interface BoardEndpoint {
  kind: BoardEndpointKind;
  board_host: string;
  host_ip: string;
  base_url: string;
  reachable: boolean;
}

/** 板端已安装 MaixApp 元信息（对齐 `pinea_protocol::BoardAppInfo`）。 */
export interface BoardAppInfo {
  id: string;
  name: string;
  version: string;
  author: string;
  description: string;
  icon_path: string | null;
  icon_hash: string | null;
  running: boolean;
  protected: boolean;
  order_index: number | null;
}

/** 远程触控事件（对齐 `pinea_protocol::MirrorTouchEvent`）。 */
export type MirrorTouchAction = "down" | "move" | "up" | "tap";

export interface MirrorTouchEvent {
  action: MirrorTouchAction;
  x: number;
  y: number;
  duration_ms?: number;
}

/** 远程物理按键事件（对齐 `pinea_protocol::MirrorKeyEvent`）。 */
export type MirrorKeyAction = "short_press" | "long_press" | "hold";

export interface MirrorKeyEvent {
  key?: string;
  action: MirrorKeyAction;
  hold_ms?: number;
}

/** 服务监听配置。 */
export interface ServerConfig {
  host: string;
  port: number;
}

/** 投屏参数配置。 */
export interface MirrorConfig {
  default_fps: number;
  default_quality: number;
  max_viewers: number;
  idle_stop_delay_s: number;
  touch_watchdog_s: number;
  min_tap_ms: number;
}

/** 系统托盘行为配置。 */
export interface TrayConfig {
  enabled: boolean;
  close_to_tray: boolean;
  start_minimized: boolean;
}

/** 外部插件条目（对齐 `pinea_protocol::ExternalPluginEntry`）。 */
export interface ExternalPluginEntry {
  id: string;
  name: string;
  description: string;
  path: string;
  cwd: string;
  command: string[];
  timeout_s: number;
}

/** 顶层配置结构（对齐 `pinea_protocol::PineaConfig`）。 */
export interface PineaConfig {
  server: ServerConfig;
  board: DeviceConfig;
  mirror: MirrorConfig;
  tray: TrayConfig;
  theme: ThemeMode;
  external_plugins: ExternalPluginEntry[];
}

/** 面向插件总控台的扩展插件视图（兼容基础 `PluginRuntimeInfo` 响应）。 */
export interface PluginConsoleItem extends PluginRuntimeInfo {
  description?: string;
  author?: string;
  has_board?: boolean;
  has_service?: boolean;
  service_type?: "builtin" | "external_process" | null;
  settings_schema?: SettingFieldSchema[];
}

/** 设备扫描与连接探测结果。 */
export interface DeviceScanResult {
  board: BoardConnectionSummary;
  endpoints: BoardEndpoint[];
}

/** 凭据设置状态（仅返回是否已设置，永不回显密码明文）。 */
export interface CredentialStatus {
  auth_mode: SshAuthMode;
  has_memory_password: boolean;
  has_keychain_password: boolean | null;
  detected_key_path: string | null;
}

/** 免密公钥下发请求（一次性引导密码仅内存传递，调用后立即丢弃）。 */
export interface InstallSshKeyRequest {
  host?: string;
  public_key_path?: string;
  bootstrap_password?: string;
}

/** 一键复制诊断包结构（对齐后端 `GET /api/diagnostics`）。 */
export interface DiagnosticsBundle {
  generated_at_ms: number;
  transport?: "tauri" | "http";
  daemon: DaemonStatusSnapshot | null;
  paths: AppPaths | null;
  plugins: PluginConsoleItem[];
  recent_logs: LogEntry[];
}

export interface ToastMessage {
  id: string;
  level: NotificationLevel;
  message: string;
}

export const DEFAULT_USB_BOARD_HOST = "10.79.64.1";
export const DEFAULT_USB_BOARD_FALLBACK_HOST = "10.79.63.1";
export const DEFAULT_USB_BOARD_HOSTS = [
  DEFAULT_USB_BOARD_HOST,
  DEFAULT_USB_BOARD_FALLBACK_HOST,
] as const;
export const DEFAULT_DAEMON_PORT = 8895;
export const BOARD_SCREEN_WIDTH = 640;
export const BOARD_SCREEN_HEIGHT = 480;
