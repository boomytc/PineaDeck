import { motion } from "motion/react";

import type { DaemonStatusSnapshot } from "../api/types";
import type { ActiveRoute } from "../url_state";
import {
  AlertCircleIcon,
  CommandIcon,
  DeckIcon,
  LogsIcon,
  PanelRightIcon,
  PluginsIcon,
  SettingsIcon,
} from "./Icons";

export type { ActiveRoute };

export interface TopbarProps {
  activeRoute: ActiveRoute;
  onSelectRoute: (route: ActiveRoute) => void;
  daemonStatus: DaemonStatusSnapshot | null;
  /** 本地服务是否已完成首轮检测（默认 true，避免初始化瞬间闪现离线告警）。 */
  daemonReady?: boolean;
  errorLogCount: number;
  companionOpen: boolean;
  onToggleCompanion: () => void;
  /** 点击设备状态入口时回调，默认展开或切换伴随栏。 */
  onDeviceStatusClick?: () => void;
  /** 点击顶栏快捷入口唤出全局命令面板。 */
  onOpenCommandPalette?: () => void;
}

const NAV_PILL_SPRING = {
  type: "spring" as const,
  stiffness: 520,
  damping: 38,
};

function resolveDaemonAlert(
  status: DaemonStatusSnapshot | null,
  ready: boolean,
): { label: string; tone: "danger" | "warn" } | null {
  if (!ready) {
    return null;
  }
  if (!status) {
    return { label: "本地服务离线", tone: "danger" };
  }
  if (status.state === "running") {
    return null;
  }
  if (status.state === "starting") {
    return { label: "本地服务启动中", tone: "warn" };
  }
  if (status.state === "degraded") {
    return { label: "本地服务异常", tone: "warn" };
  }
  return { label: "本地服务已停止", tone: "danger" };
}

function resolveDeviceIndicator(status: DaemonStatusSnapshot | null): {
  label: string;
  host: string | null;
  dotClass: string;
  title: string;
} {
  const board = status?.board;
  if (!board || board.state === "disconnected") {
    return {
      label: "未连接",
      host: null,
      dotClass: "",
      title: "设备未连接，点击打开连接面板",
    };
  }
  if (board.state === "connecting") {
    return {
      label: "连接中",
      host: board.active_host,
      dotClass: "dot-warn",
      title: board.active_host ? `正在连接 ${board.active_host}` : "正在连接设备",
    };
  }
  if (board.state === "error") {
    return {
      label: "连接异常",
      host: board.active_host,
      dotClass: "dot-danger",
      title: board.last_error || "设备连接异常，点击查看",
    };
  }

  const isUsb = board.endpoint_kind === "usb";
  const label = isUsb ? "USB 直连" : "局域网";
  return {
    label,
    host: board.active_host,
    dotClass: isUsb ? "dot-ok" : "dot-accent",
    title: board.active_host ? `${label} (${board.active_host})` : label,
  };
}

function ActiveNavPill() {
  return (
    <motion.span
      layoutId="topbar-nav-pill"
      className="topbar-nav-pill"
      transition={NAV_PILL_SPRING}
      aria-hidden="true"
    />
  );
}

/** 48px 单行顶栏：固定 4 项核心导航（应用 / 插件 / 日志 / 设置）、⌘K 命令入口与设备状态开关。 */
export function Topbar({
  activeRoute,
  onSelectRoute,
  daemonStatus,
  daemonReady = true,
  errorLogCount,
  companionOpen,
  onToggleCompanion,
  onDeviceStatusClick,
  onOpenCommandPalette,
}: TopbarProps) {
  const daemonAlert = resolveDaemonAlert(daemonStatus, daemonReady);
  const deviceIndicator = resolveDeviceIndicator(daemonStatus);

  const isBuiltin = (id: "deck" | "plugins" | "logs" | "settings"): boolean =>
    activeRoute.kind === "builtin" && activeRoute.id === id;
  const isPluginsSectionActive =
    isBuiltin("plugins") ||
    activeRoute.kind === "plugin_page" ||
    activeRoute.kind === "external_panel";

  return (
    <header className="topbar">
      <div className="topbar-left">
        <button
          type="button"
          className="topbar-brand"
          aria-label="返回应用首页"
          onClick={() => onSelectRoute({ kind: "builtin", id: "deck" })}
        >
          <span className="brand-mark" aria-hidden="true" />
          <span className="brand-name">PineaDeck</span>
        </button>

        <nav className="topbar-nav" aria-label="主导航">
          <button
            type="button"
            className={`topbar-nav-btn${isBuiltin("deck") ? " is-active" : ""}`}
            aria-current={isBuiltin("deck") ? "page" : undefined}
            onClick={() => onSelectRoute({ kind: "builtin", id: "deck" })}
          >
            {isBuiltin("deck") ? <ActiveNavPill /> : null}
            <span className="topbar-nav-content">
              <DeckIcon />
              <span>应用</span>
            </span>
          </button>

          <button
            type="button"
            className={`topbar-nav-btn${isPluginsSectionActive ? " is-active" : ""}`}
            aria-current={isPluginsSectionActive ? "page" : undefined}
            onClick={() => onSelectRoute({ kind: "builtin", id: "plugins" })}
          >
            {isPluginsSectionActive ? <ActiveNavPill /> : null}
            <span className="topbar-nav-content">
              <PluginsIcon />
              <span>插件</span>
            </span>
          </button>

          <button
            type="button"
            className={`topbar-nav-btn${isBuiltin("logs") ? " is-active" : ""}`}
            aria-current={isBuiltin("logs") ? "page" : undefined}
            onClick={() => onSelectRoute({ kind: "builtin", id: "logs" })}
          >
            {isBuiltin("logs") ? <ActiveNavPill /> : null}
            <span className="topbar-nav-content">
              <LogsIcon />
              <span>日志</span>
              {errorLogCount > 0 ? (
                <span
                  className="topbar-error-badge"
                  aria-label={`${errorLogCount} 条错误日志`}
                >
                  {errorLogCount > 99 ? "99+" : errorLogCount}
                </span>
              ) : null}
            </span>
          </button>

          <button
            type="button"
            className={`topbar-nav-btn${isBuiltin("settings") ? " is-active" : ""}`}
            aria-current={isBuiltin("settings") ? "page" : undefined}
            onClick={() => onSelectRoute({ kind: "builtin", id: "settings" })}
          >
            {isBuiltin("settings") ? <ActiveNavPill /> : null}
            <span className="topbar-nav-content">
              <SettingsIcon />
              <span>设置</span>
            </span>
          </button>
        </nav>
      </div>

      <div className="topbar-right">
        {daemonAlert ? (
          <button
            type="button"
            className={`topbar-alert-btn topbar-alert-${daemonAlert.tone}`}
            title="查看本地服务日志"
            onClick={() => onSelectRoute({ kind: "builtin", id: "logs" })}
          >
            <AlertCircleIcon width={15} height={15} />
            <span>{daemonAlert.label}</span>
          </button>
        ) : null}

        {onOpenCommandPalette ? (
          <button
            type="button"
            className="topbar-cmd-btn"
            aria-label="打开命令面板"
            title="命令面板 (⌘K / Ctrl+K)"
            onClick={onOpenCommandPalette}
          >
            <CommandIcon width={13} height={13} />
            <span className="mono">K</span>
          </button>
        ) : null}

        <button
          type="button"
          className="topbar-device-btn"
          title={deviceIndicator.title}
          onClick={() => {
            if (onDeviceStatusClick) {
              onDeviceStatusClick();
            } else {
              onToggleCompanion();
            }
          }}
        >
          <span className={`status-dot ${deviceIndicator.dotClass}`} />
          <span>{deviceIndicator.label}</span>
        </button>

        <button
          type="button"
          className={`topbar-pane-btn${companionOpen ? " is-active" : ""}`}
          aria-pressed={companionOpen}
          aria-label={companionOpen ? "收起投屏栏" : "展开投屏栏"}
          title={companionOpen ? "收起投屏栏" : "展开投屏栏"}
          onClick={onToggleCompanion}
        >
          <PanelRightIcon />
          <span className="topbar-pane-label">投屏栏</span>
        </button>
      </div>
    </header>
  );
}
