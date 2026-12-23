import * as DialogPrimitive from "@radix-ui/react-dialog";
import { Command } from "cmdk";
import { useEffect, useState, type ReactNode } from "react";

import type { BoardAppInfo, PluginConsoleItem, ThemeMode } from "../api/types";
import type { RegisteredExternalPanel, RegisteredPluginPage } from "../plugins/registry";
import type { ActiveRoute } from "../url_state";
import {
  CheckIcon,
  CopyIcon,
  DeckIcon,
  ExternalLinkIcon,
  HomeIcon,
  LogsIcon,
  MonitorIcon,
  MoonIcon,
  PanelRightIcon,
  PlayIcon,
  PluginsIcon,
  PowerIcon,
  PuzzlePageIcon,
  SearchIcon,
  SettingsIcon,
  SunIcon,
  UsbIcon,
} from "./Icons";

export interface CommandPaletteCustomAction {
  id: string;
  group: string;
  label: string;
  keywords?: readonly string[];
  icon?: ReactNode;
  meta?: string;
  onSelect: () => void | Promise<void>;
}

export interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  boardConnected: boolean;
  mirrorStreaming: boolean;
  companionOpen: boolean;
  theme: ThemeMode;
  apps: readonly BoardAppInfo[];
  plugins: readonly PluginConsoleItem[];
  pluginPages: readonly RegisteredPluginPage[];
  externalPanels?: readonly RegisteredExternalPanel[];
  onSelectRoute: (route: ActiveRoute) => void;
  onOpenPluginSettings: (pluginId: string) => void;
  onLaunchApp: (appId: string) => void | Promise<void>;
  onToggleMirror: () => void | Promise<void>;
  onReturnDesktop: () => void | Promise<void>;
  onToggleCompanion: () => void;
  onConnectDevice: () => void;
  onChangeTheme: (theme: ThemeMode) => void | Promise<void>;
  onCopyDiagnostics: () => void | Promise<void>;
  extraCommands?: readonly CommandPaletteCustomAction[];
}

const THEME_OPTIONS: ReadonlyArray<{
  value: ThemeMode;
  label: string;
  keywords: readonly string[];
}> = [
  { value: "system", label: "外观跟随系统", keywords: ["theme", "system", "主题", "自动"] },
  { value: "dark", label: "切换为深色外观", keywords: ["theme", "dark", "主题", "深色", "暗色"] },
  { value: "light", label: "切换为浅色外观", keywords: ["theme", "light", "主题", "浅色", "亮色"] },
];

/**
 * 全局命令面板（`⌘K` / `Ctrl+K`）：
 * - 基于 `cmdk` + Radix Dialog，支持实时模糊检索与键盘上下回车；
 * - 动态接入设备应用、已发现插件与插件页，严禁在桌面壳硬编码具体业务插件。
 */
export function CommandPalette({
  open,
  onOpenChange,
  boardConnected,
  mirrorStreaming,
  companionOpen,
  theme,
  apps,
  plugins,
  pluginPages,
  externalPanels = [],
  onSelectRoute,
  onOpenPluginSettings,
  onLaunchApp,
  onToggleMirror,
  onReturnDesktop,
  onToggleCompanion,
  onConnectDevice,
  onChangeTheme,
  onCopyDiagnostics,
  extraCommands = [],
}: CommandPaletteProps) {
  const [search, setSearch] = useState("");

  useEffect(() => {
    const handleGlobalKeyDown = (event: KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "k") {
        event.preventDefault();
        onOpenChange(!open);
      }
    };

    window.addEventListener("keydown", handleGlobalKeyDown);
    return () => window.removeEventListener("keydown", handleGlobalKeyDown);
  }, [open, onOpenChange]);

  useEffect(() => {
    if (!open) {
      setSearch("");
    }
  }, [open]);

  const runAndClose = (action: () => void | Promise<void>): void => {
    onOpenChange(false);
    void action();
  };

  const customGroups = extraCommands.reduce<Map<string, CommandPaletteCustomAction[]>>(
    (acc, item) => {
      const list = acc.get(item.group) ?? [];
      list.push(item);
      acc.set(item.group, list);
      return acc;
    },
    new Map(),
  );

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="cmdk-overlay" />
        <DialogPrimitive.Content
          className="cmdk-dialog"
          aria-describedby={undefined}
        >
          <DialogPrimitive.Title className="sr-only">全局命令面板</DialogPrimitive.Title>

          <Command className="cmdk-root" label="全局命令面板">
            <div className="cmdk-input-wrap">
              <SearchIcon className="cmdk-input-icon" />
              <Command.Input
                value={search}
                onValueChange={setSearch}
                className="cmdk-input"
                placeholder="搜索设备应用、插件设置或快捷操作..."
                autoFocus
              />
              <kbd className="cmdk-kbd mono" aria-hidden="true">
                Esc
              </kbd>
            </div>

            <Command.List className="cmdk-list">
              <Command.Empty className="cmdk-empty">未找到匹配的命令</Command.Empty>

              {boardConnected && apps.length > 0 ? (
                <Command.Group heading="设备应用" className="cmdk-group">
                  {apps.map((app) => (
                    <Command.Item
                      key={`app:${app.id}`}
                      value={`启动应用 ${app.name} ${app.id}`}
                      keywords={[app.id, app.name, app.description, "app", "应用", "启动"]}
                      className="cmdk-item"
                      onSelect={() => runAndClose(() => onLaunchApp(app.id))}
                    >
                      <PlayIcon className="cmdk-item-icon" />
                      <span className="cmdk-item-label">{app.name}</span>
                      {app.running ? (
                        <span className="cmdk-item-badge">运行中</span>
                      ) : app.description ? (
                        <span className="cmdk-item-meta">{app.description}</span>
                      ) : null}
                    </Command.Item>
                  ))}
                </Command.Group>
              ) : null}

              <Command.Group heading="设备与投屏控制" className="cmdk-group">
                {boardConnected ? (
                  <>
                    <Command.Item
                      value={mirrorStreaming ? "停止实时投屏" : "开启实时投屏"}
                      keywords={["mirror", "stream", "投屏", "画面"]}
                      className="cmdk-item"
                      onSelect={() => runAndClose(onToggleMirror)}
                    >
                      {mirrorStreaming ? (
                        <PowerIcon className="cmdk-item-icon" />
                      ) : (
                        <PlayIcon className="cmdk-item-icon" />
                      )}
                      <span className="cmdk-item-label">
                        {mirrorStreaming ? "停止实时投屏" : "开启实时投屏"}
                      </span>
                    </Command.Item>

                    <Command.Item
                      value="返回设备桌面"
                      keywords={["home", "launcher", "desktop", "桌面", "主页"]}
                      className="cmdk-item"
                      onSelect={() => runAndClose(onReturnDesktop)}
                    >
                      <HomeIcon className="cmdk-item-icon" />
                      <span className="cmdk-item-label">返回设备桌面</span>
                    </Command.Item>
                  </>
                ) : (
                  <Command.Item
                    value="连接设备"
                    keywords={["connect", "board", "usb", "ssh", "连接"]}
                    className="cmdk-item"
                    onSelect={() => runAndClose(onConnectDevice)}
                  >
                    <UsbIcon className="cmdk-item-icon" />
                    <span className="cmdk-item-label">连接设备</span>
                  </Command.Item>
                )}

                <Command.Item
                  value={companionOpen ? "收起投屏伴随栏" : "展开投屏伴随栏"}
                  keywords={["pane", "companion", "sidebar", "伴随栏", "投屏栏"]}
                  className="cmdk-item"
                  onSelect={() => runAndClose(onToggleCompanion)}
                >
                  <PanelRightIcon className="cmdk-item-icon" />
                  <span className="cmdk-item-label">
                    {companionOpen ? "收起投屏伴随栏" : "展开投屏伴随栏"}
                  </span>
                </Command.Item>
              </Command.Group>

              <Command.Group heading="页面导航" className="cmdk-group">
                <Command.Item
                  value="前往应用"
                  keywords={["deck", "apps", "应用", "首页"]}
                  className="cmdk-item"
                  onSelect={() => runAndClose(() => onSelectRoute({ kind: "builtin", id: "deck" }))}
                >
                  <DeckIcon className="cmdk-item-icon" />
                  <span className="cmdk-item-label">应用</span>
                </Command.Item>

                <Command.Item
                  value="前往插件"
                  keywords={["plugins", "插件", "扩展"]}
                  className="cmdk-item"
                  onSelect={() =>
                    runAndClose(() => onSelectRoute({ kind: "builtin", id: "plugins" }))
                  }
                >
                  <PluginsIcon className="cmdk-item-icon" />
                  <span className="cmdk-item-label">插件</span>
                </Command.Item>

                {pluginPages.map((page) => (
                  <Command.Item
                    key={`page:${page.key}`}
                    value={`打开插件页 ${page.title} ${page.pluginName}`}
                    keywords={[page.pluginId, page.pluginName, page.title, "页面"]}
                    className="cmdk-item"
                    onSelect={() =>
                      runAndClose(() =>
                        onSelectRoute({ kind: "plugin_page", key: page.key }),
                      )
                    }
                  >
                    <PuzzlePageIcon className="cmdk-item-icon" />
                    <span className="cmdk-item-label">{page.title}</span>
                    <span className="cmdk-item-meta">{page.pluginName}</span>
                  </Command.Item>
                ))}

                {externalPanels.map((panel) => (
                  <Command.Item
                    key={`panel:${panel.pluginId}`}
                    value={`打开外部面板 ${panel.pluginName}`}
                    keywords={[panel.pluginId, panel.pluginName, "panel", "面板"]}
                    className="cmdk-item"
                    onSelect={() =>
                      runAndClose(() =>
                        onSelectRoute({ kind: "external_panel", pluginId: panel.pluginId }),
                      )
                    }
                  >
                    <ExternalLinkIcon className="cmdk-item-icon" />
                    <span className="cmdk-item-label">{panel.pluginName}</span>
                    <span className="cmdk-item-meta">外部面板</span>
                  </Command.Item>
                ))}

                <Command.Item
                  value="前往日志"
                  keywords={["logs", "日志", "诊断"]}
                  className="cmdk-item"
                  onSelect={() => runAndClose(() => onSelectRoute({ kind: "builtin", id: "logs" }))}
                >
                  <LogsIcon className="cmdk-item-icon" />
                  <span className="cmdk-item-label">日志</span>
                </Command.Item>

                <Command.Item
                  value="前往设置"
                  keywords={["settings", "preferences", "设置", "配置"]}
                  className="cmdk-item"
                  onSelect={() =>
                    runAndClose(() => onSelectRoute({ kind: "builtin", id: "settings" }))
                  }
                >
                  <SettingsIcon className="cmdk-item-icon" />
                  <span className="cmdk-item-label">设置</span>
                </Command.Item>
              </Command.Group>

              {plugins.length > 0 ? (
                <Command.Group heading="插件设置" className="cmdk-group">
                  {plugins.map((plugin) => (
                    <Command.Item
                      key={`plugin-settings:${plugin.id}`}
                      value={`插件设置 ${plugin.name} ${plugin.id}`}
                      keywords={[plugin.id, plugin.name, plugin.description ?? "", "设置", "插件"]}
                      className="cmdk-item"
                      onSelect={() => runAndClose(() => onOpenPluginSettings(plugin.id))}
                    >
                      <SettingsIcon className="cmdk-item-icon" />
                      <span className="cmdk-item-label">{plugin.name} 设置</span>
                      {plugin.description ? (
                        <span className="cmdk-item-meta">{plugin.description}</span>
                      ) : null}
                    </Command.Item>
                  ))}
                </Command.Group>
              ) : null}

              <Command.Group heading="外观主题" className="cmdk-group">
                {THEME_OPTIONS.map((option) => {
                  const isCurrent = theme === option.value;
                  const icon =
                    option.value === "dark" ? (
                      <MoonIcon className="cmdk-item-icon" />
                    ) : option.value === "light" ? (
                      <SunIcon className="cmdk-item-icon" />
                    ) : (
                      <MonitorIcon className="cmdk-item-icon" />
                    );

                  return (
                    <Command.Item
                      key={`theme:${option.value}`}
                      value={option.label}
                      keywords={[...option.keywords]}
                      className="cmdk-item"
                      onSelect={() => runAndClose(() => onChangeTheme(option.value))}
                    >
                      {icon}
                      <span className="cmdk-item-label">{option.label}</span>
                      {isCurrent ? (
                        <CheckIcon className="cmdk-item-check" aria-label="当前主题" />
                      ) : null}
                    </Command.Item>
                  );
                })}
              </Command.Group>

              <Command.Group heading="诊断操作" className="cmdk-group">
                <Command.Item
                  value="复制诊断信息"
                  keywords={["diagnostics", "copy", "debug", "诊断", "复制"]}
                  className="cmdk-item"
                  onSelect={() => runAndClose(onCopyDiagnostics)}
                >
                  <CopyIcon className="cmdk-item-icon" />
                  <span className="cmdk-item-label">复制诊断信息</span>
                </Command.Item>
              </Command.Group>

              {Array.from(customGroups.entries()).map(([groupName, actions]) => (
                <Command.Group key={`custom:${groupName}`} heading={groupName} className="cmdk-group">
                  {actions.map((action) => (
                    <Command.Item
                      key={action.id}
                      value={action.label}
                      keywords={action.keywords ? [...action.keywords] : undefined}
                      className="cmdk-item"
                      onSelect={() => runAndClose(action.onSelect)}
                    >
                      {action.icon ? <span className="cmdk-item-icon">{action.icon}</span> : null}
                      <span className="cmdk-item-label">{action.label}</span>
                      {action.meta ? <span className="cmdk-item-meta">{action.meta}</span> : null}
                    </Command.Item>
                  ))}
                </Command.Group>
              ))}
            </Command.List>

            <div className="cmdk-footer" aria-hidden="true">
              <span className="cmdk-footer-hint">方向键选择</span>
              <span className="cmdk-footer-hint">回车执行</span>
              <span className="cmdk-footer-hint">Esc 关闭</span>
            </div>
          </Command>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
