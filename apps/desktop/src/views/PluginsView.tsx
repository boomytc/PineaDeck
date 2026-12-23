import { useEffect, useId, useMemo, useRef, useState } from "react";

import type {
  ExternalPluginEntry,
  PluginConsoleItem,
  PluginLifecycleState,
  SettingFieldSchema,
} from "../api/types";
import {
  ArrowLeftIcon,
  ExternalLinkIcon,
  HelpCircleIcon,
  MoreHorizontalIcon,
  PuzzlePageIcon,
  RotateCcwIcon,
  SettingsIcon,
  TrashIcon,
  UsbIcon,
} from "../components/Icons";
import { SettingsSchemaForm } from "../components/SettingsSchemaForm";
import { ContextMenu, type ContextMenuItem } from "../components/ui/ContextMenu";
import { ConfirmDialog, ModalDialog } from "../components/ui/Dialog";
import { Popover } from "../components/ui/Popover";
import { SegmentedControl, type SegmentedOption } from "../components/ui/SegmentedControl";
import type { RegisteredPluginPage } from "../plugins/registry";
import { updateQueryParams, useUrlParam } from "../url_state";

const ADD_MODE_OPTIONS: readonly SegmentedOption<"dir" | "command">[] = [
  { value: "dir", label: "插件目录" },
  { value: "command", label: "外部进程" },
];

export interface PluginsViewProps {
  plugins: readonly PluginConsoleItem[];
  pluginPages?: readonly RegisteredPluginPage[];
  uiErrors: Readonly<Record<string, string>>;
  boardConnected: boolean;
  loading?: boolean;
  onRefresh: () => Promise<void>;
  onDeployBoard: (pluginId: string) => Promise<void>;
  onStartPlugin: (pluginId: string) => Promise<void>;
  onStopPlugin: (pluginId: string) => Promise<void>;
  onRestartPlugin: (pluginId: string) => Promise<void>;
  onReloadPluginUi: (plugin: PluginConsoleItem) => Promise<void>;
  onOpenPluginPage?: (pageKey: string) => void;
  onOpenExternalPanel: (pluginId: string) => void;
  onLoadSettings: (pluginId: string) => Promise<Record<string, unknown>>;
  onSaveSettings: (pluginId: string, settings: Record<string, unknown>) => Promise<void>;
  onAddExternalPlugin: (entry: ExternalPluginEntry) => Promise<void>;
  onRemoveExternalPlugin: (pluginId: string) => Promise<void>;
}

/** 支持单/双引号包裹的命令行拆分，兼容 Windows / macOS 含空格路径。 */
export function splitCommandLine(raw: string): string[] {
  const args: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let escaping = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      const next = raw[i + 1];
      if (next === '"' || next === "'" || next === "\\") {
        escaping = true;
        continue;
      }
      current += ch;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        args.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }

  if (current.length > 0) {
    args.push(current);
  }
  return args;
}

function resolveLifecycleDisplay(state: PluginLifecycleState): {
  label: string;
  anomalyTone: "danger" | "warn" | null;
  running: boolean;
} {
  switch (state) {
    case "running":
      return { label: "运行中", anomalyTone: null, running: true };
    case "starting":
      return { label: "启动中", anomalyTone: null, running: false };
    case "stopping":
      return { label: "停止中", anomalyTone: null, running: false };
    case "degraded":
      return { label: "降级", anomalyTone: "warn", running: false };
    case "error":
      return { label: "异常", anomalyTone: "danger", running: false };
    case "disabled":
      return { label: "已禁用", anomalyTone: null, running: false };
    default:
      return { label: "已停止", anomalyTone: null, running: false };
  }
}

function InlineInfoTip({ label, text }: { label: string; text: string }) {
  const tipId = useId();
  const [pinned, setPinned] = useState(false);

  return (
    <span className={`info-tip${pinned ? " is-open" : ""}`}>
      <button
        type="button"
        className="info-tip-btn"
        aria-label={`${label}说明`}
        aria-describedby={tipId}
        aria-expanded={pinned}
        title={text}
        onClick={() => setPinned((prev) => !prev)}
        onBlur={() => setPinned(false)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            setPinned(false);
          }
        }}
      >
        <HelpCircleIcon width={14} height={14} />
      </button>
      <span id={tipId} role="tooltip" className="info-tip-bubble">
        {text}
      </span>
    </span>
  );
}

/** v2「插件」主工作区：2–3 列独立对象网格、乐观启停开关、右键与 ⋯ 菜单、居中弹窗添加与主区内详情设置。 */
export function PluginsView({
  plugins,
  pluginPages = [],
  uiErrors,
  boardConnected,
  loading = false,
  onRefresh,
  onDeployBoard,
  onStartPlugin,
  onStopPlugin,
  onRestartPlugin,
  onReloadPluginUi,
  onOpenPluginPage,
  onOpenExternalPanel,
  onLoadSettings,
  onSaveSettings,
  onAddExternalPlugin,
  onRemoveExternalPlugin,
}: PluginsViewProps) {
  const [selectedPluginId] = useUrlParam("plugin", "");
  const [viewMode] = useUrlParam("mode", "");
  const [query, setQuery] = useUrlParam("q", "");

  const pagesByPluginId = useMemo(() => {
    const map = new Map<string, RegisteredPluginPage[]>();
    for (const page of pluginPages) {
      const existing = map.get(page.pluginId);
      if (existing) {
        existing.push(page);
      } else {
        map.set(page.pluginId, [page]);
      }
    }
    return map;
  }, [pluginPages]);

  const trimmedQuery = query.trim().toLowerCase();
  const filteredPlugins = useMemo(() => {
    if (!trimmedQuery) {
      return plugins;
    }
    return plugins.filter((item) => {
      return (
        item.name.toLowerCase().includes(trimmedQuery) ||
        item.id.toLowerCase().includes(trimmedQuery) ||
        (item.description ?? "").toLowerCase().includes(trimmedQuery)
      );
    });
  }, [plugins, trimmedQuery]);

  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [removeTarget, setRemoveTarget] = useState<PluginConsoleItem | null>(null);
  const [optimisticRunning, setOptimisticRunning] = useState<Record<string, boolean>>({});
  const [settingsCache, setSettingsCache] = useState<Record<string, Record<string, unknown>>>({});

  // 添加插件表单状态
  const [extMode, setExtMode] = useState<"dir" | "command">("dir");
  const [extId, setExtId] = useState("");
  const [extName, setExtName] = useState("");
  const [extDesc, setExtDesc] = useState("");
  const [extPath, setExtPath] = useState("");
  const [extCwd, setExtCwd] = useState("");
  const [extCommand, setExtCommand] = useState("");
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  const onLoadSettingsRef = useRef(onLoadSettings);
  onLoadSettingsRef.current = onLoadSettings;

  const isAddDialogOpen = viewMode === "add" && !selectedPluginId;
  const selectedPlugin = selectedPluginId
    ? plugins.find((item) => item.id === selectedPluginId) ?? null
    : null;

  // 切换详情插件时按需加载插件设置（仅依赖稳定插件标识与布尔标志，避免状态推送重置用户未保存输入）
  const selectedId = selectedPlugin?.id ?? null;
  const selectedHasSchema = (selectedPlugin?.settings_schema?.length ?? 0) > 0;
  const selectedSchemaKey = selectedPlugin?.settings_schema
    ? JSON.stringify(selectedPlugin.settings_schema)
    : "";
  const stableSelectedSchema = useMemo<SettingFieldSchema[] | null>(
    () => (selectedSchemaKey ? (JSON.parse(selectedSchemaKey) as SettingFieldSchema[]) : null),
    [selectedSchemaKey],
  );

  useEffect(() => {
    if (!selectedId || !selectedHasSchema) {
      return;
    }
    let cancelled = false;
    void onLoadSettingsRef
      .current(selectedId)
      .then((current) => {
        if (!cancelled) {
          setSettingsCache((prev) => ({ ...prev, [selectedId]: current }));
        }
      })
      .catch(() => {
        if (!cancelled) {
          setSettingsCache((prev) =>
            prev[selectedId] ? prev : { ...prev, [selectedId]: {} },
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId, selectedHasSchema]);

  const runAction = async (key: string, fn: () => Promise<void>): Promise<void> => {
    setBusyKey(key);
    try {
      await fn();
    } finally {
      setBusyKey(null);
    }
  };

  const openListView = (): void => {
    setOpenMenuId(null);
    updateQueryParams({ plugin: null, mode: null }, { replace: false });
  };

  const openPluginDetail = (pluginId: string): void => {
    setOpenMenuId(null);
    updateQueryParams({ plugin: pluginId, mode: null }, { replace: false });
  };

  const openAddDialog = (): void => {
    setOpenMenuId(null);
    setFieldErrors({});
    updateQueryParams({ mode: "add", plugin: null }, { replace: false });
  };

  const closeAddDialog = (): void => {
    setFieldErrors({});
    updateQueryParams({ mode: null }, { replace: false });
  };

  const clearFieldError = (key: string): void => {
    setFieldErrors((prev) => {
      if (!(key in prev)) {
        return prev;
      }
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const handleTogglePluginService = async (
    plugin: PluginConsoleItem,
    currentlyRunning: boolean,
  ): Promise<void> => {
    const toggleKey = `toggle:${plugin.id}`;
    if (busyKey === toggleKey) {
      return;
    }
    const nextRunning = !currentlyRunning;
    // 乐观翻转状态，若后端启停失败则在 finally 清除覆盖位自动原位回滚
    setOptimisticRunning((prev) => ({ ...prev, [plugin.id]: nextRunning }));
    try {
      await runAction(toggleKey, () =>
        nextRunning ? onStartPlugin(plugin.id) : onStopPlugin(plugin.id),
      );
    } catch {
      // 错误提示已由宿主统一通知
    } finally {
      setOptimisticRunning((prev) => {
        if (!(plugin.id in prev)) {
          return prev;
        }
        const next = { ...prev };
        delete next[plugin.id];
        return next;
      });
    }
  };

  const handleCreateExternal = async (
    e: React.FormEvent<HTMLFormElement>,
  ): Promise<void> => {
    e.preventDefault();
    const nextErrors: Record<string, string> = {};

    if (extMode === "dir") {
      if (!extPath.trim()) {
        nextErrors.path = "请填写插件目录路径";
      }
    } else {
      if (!extId.trim()) {
        nextErrors.id = "请填写插件标识";
      }
      if (!extCommand.trim() || splitCommandLine(extCommand.trim()).length === 0) {
        nextErrors.command = "请填写启动命令";
      }
    }

    if (Object.keys(nextErrors).length > 0) {
      setFieldErrors(nextErrors);
      return;
    }

    setFieldErrors({});
    const commandParts = splitCommandLine(extCommand.trim());

    try {
      await runAction("add-external", async () => {
        await onAddExternalPlugin(
          extMode === "dir"
            ? {
                id: "",
                name: "",
                description: "",
                path: extPath.trim(),
                cwd: "",
                command: [],
                timeout_s: 120,
              }
            : {
                id: extId.trim(),
                name: extName.trim() || extId.trim(),
                description: extDesc.trim(),
                path: "",
                cwd: extCwd.trim(),
                command: commandParts,
                timeout_s: 120,
              },
        );
        setExtId("");
        setExtName("");
        setExtDesc("");
        setExtPath("");
        setExtCwd("");
        setExtCommand("");
        updateQueryParams({ mode: null, plugin: null }, { replace: false });
      });
    } catch {
      // 错误提示已由宿主统一通知，保留输入内容便于修正重试
    }
  };

  const handleConfirmRemove = async (pluginId: string): Promise<void> => {
    try {
      await runAction(`remove:${pluginId}`, async () => {
        await onRemoveExternalPlugin(pluginId);
        setOpenMenuId(null);
        if (selectedPluginId === pluginId) {
          updateQueryParams({ plugin: null, mode: null }, { replace: true });
        }
      });
    } catch {
      // 错误提示已由宿主统一通知，保留当前详情页便于重试
    }
  };

  const buildPluginMenuItems = (
    plugin: PluginConsoleItem,
    isRunning: boolean,
  ): ContextMenuItem[] => {
    const items: ContextMenuItem[] = [];
    const pages = pagesByPluginId.get(plugin.id) ?? [];

    if (onOpenPluginPage && pages.length > 0) {
      for (const page of pages) {
        items.push({
          id: `open-page:${page.key}`,
          label: pages.length === 1 ? "打开界面" : `打开 ${page.title}`,
          icon: <PuzzlePageIcon width={14} height={14} />,
          onSelect: () => {
            onOpenPluginPage(page.key);
          },
        });
      }
    }

    if (plugin.external_web_url) {
      items.push({
        id: "open-panel",
        label: "打开面板",
        icon: <ExternalLinkIcon width={14} height={14} />,
        onSelect: () => {
          onOpenExternalPanel(plugin.id);
        },
      });
    }

    items.push({
      id: "settings",
      label: "设置",
      icon: <SettingsIcon width={14} height={14} />,
      onSelect: () => {
        openPluginDetail(plugin.id);
      },
    });

    if (plugin.has_board !== false) {
      items.push({
        id: "deploy",
        label: "安装到设备",
        icon: <UsbIcon width={14} height={14} />,
        disabled: !boardConnected || busyKey === `deploy:${plugin.id}`,
        onSelect: () => {
          void runAction(`deploy:${plugin.id}`, () => onDeployBoard(plugin.id));
        },
      });
    }

    if (plugin.has_service !== false && isRunning) {
      items.push({
        id: "restart",
        label: "重启",
        icon: <RotateCcwIcon width={14} height={14} />,
        disabled: busyKey === `restart:${plugin.id}`,
        onSelect: () => {
          void runAction(`restart:${plugin.id}`, () => onRestartPlugin(plugin.id));
        },
      });
    }

    if (plugin.ui_bundle_url) {
      items.push({
        id: "reload-ui",
        label: "刷新界面",
        icon: <RotateCcwIcon width={14} height={14} />,
        disabled: busyKey === `reload-ui:${plugin.id}`,
        onSelect: () => {
          void runAction(`reload-ui:${plugin.id}`, () => onReloadPluginUi(plugin));
        },
      });
    }

    if (plugin.source === "external") {
      items.push({
        id: "remove",
        label: "移除插件...",
        icon: <TrashIcon width={14} height={14} />,
        danger: true,
        separatorBefore: true,
        onSelect: () => {
          setRemoveTarget(plugin);
        },
      });
    }

    return items;
  };

  const confirmRemoveDialog = (
    <ConfirmDialog
      open={removeTarget !== null}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          setRemoveTarget(null);
        }
      }}
      title={removeTarget ? `移除 ${removeTarget.name}` : "移除插件"}
      description={
        removeTarget
          ? `确定要移除外部插件「${removeTarget.name}」吗？移除后将从工作台注销该插件，不会删除磁盘上的源码目录。`
          : ""
      }
      confirmLabel="移除"
      cancelLabel="取消"
      tone="danger"
      busy={removeTarget !== null && busyKey === `remove:${removeTarget.id}`}
      onConfirm={async () => {
        if (removeTarget) {
          await handleConfirmRemove(removeTarget.id);
        }
      }}
    />
  );

  // ==================== 子视图：插件详情与设置 ====================
  if (selectedPluginId) {
    if (!selectedPlugin) {
      return (
        <>
          <header key="plugins-missing-header" className="subview-header">
            <div className="subview-header-left">
              <button
                type="button"
                className="subview-back-btn"
                onClick={openListView}
              >
                <ArrowLeftIcon width={15} height={15} />
                <span>返回插件列表</span>
              </button>
              <h1 className="subview-title">插件详情</h1>
            </div>
          </header>
          <div className="empty-placeholder">
            <span>未找到该插件或插件已被移除</span>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={openListView}
            >
              返回插件列表
            </button>
          </div>
          {confirmRemoveDialog}
        </>
      );
    }

    const stateMeta = resolveLifecycleDisplay(selectedPlugin.lifecycle_state);
    const isRunning = selectedPlugin.lifecycle_state === "running";
    const uiError = uiErrors[selectedPlugin.id];
    const hasSchema = (selectedPlugin.settings_schema?.length ?? 0) > 0;
    const selectedPages = pagesByPluginId.get(selectedPlugin.id) ?? [];

    return (
      <>
        <header
          key={`plugins-detail-header:${selectedPlugin.id}`}
          className="subview-header"
        >
          <div className="subview-header-left">
            <button
              type="button"
              className="subview-back-btn"
              onClick={openListView}
            >
              <ArrowLeftIcon width={15} height={15} />
              <span>返回插件列表</span>
            </button>
            <h1 className="subview-title">{selectedPlugin.name}</h1>
            {stateMeta.anomalyTone ? (
              <span
                className={`badge ${
                  stateMeta.anomalyTone === "danger" ? "badge-danger" : "badge-warn"
                }`}
              >
                {stateMeta.label}
              </span>
            ) : (
              <span
                className={`meta-status${
                  stateMeta.running ? " meta-status-running" : ""
                }`}
              >
                {stateMeta.label}
              </span>
            )}
            <span className="meta-status">v{selectedPlugin.version}</span>
          </div>

          {(onOpenPluginPage && selectedPages.length > 0) ||
          selectedPlugin.external_web_url ? (
            <div className="view-actions">
              {onOpenPluginPage
                ? selectedPages.map((page) => (
                    <button
                      key={page.key}
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => onOpenPluginPage(page.key)}
                    >
                      {selectedPages.length === 1 ? "打开界面" : `打开 ${page.title}`}
                    </button>
                  ))
                : null}
              {selectedPlugin.external_web_url ? (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => onOpenExternalPanel(selectedPlugin.id)}
                >
                  打开面板
                </button>
              ) : null}
            </div>
          ) : null}
        </header>

        <div className="subview-body">
          {selectedPlugin.description || selectedPlugin.last_error || uiError ? (
            <div className="subview-section">
              {selectedPlugin.description ? (
                <p className="plugin-detail-desc">{selectedPlugin.description}</p>
              ) : null}
              {selectedPlugin.last_error ? (
                <div className="notice-bar notice-danger" role="alert">
                  <span>服务异常：{selectedPlugin.last_error}</span>
                </div>
              ) : null}
              {uiError ? (
                <div className="notice-bar notice-warn" role="alert">
                  <span>{uiError}</span>
                </div>
              ) : null}
            </div>
          ) : null}

          {hasSchema && stableSelectedSchema ? (
            <section className="subview-section" aria-label="插件设置">
              <h2 className="subview-section-title">设置</h2>
              {!(selectedPlugin.id in settingsCache) ? (
                <div
                  className="skeleton-group"
                  aria-busy="true"
                  aria-label="正在加载插件设置"
                >
                  <div className="skeleton-line skeleton-line-short" />
                  <div className="skeleton-row" />
                </div>
              ) : (
                <SettingsSchemaForm
                  key={selectedPlugin.id}
                  schema={stableSelectedSchema}
                  initialValues={settingsCache[selectedPlugin.id] ?? {}}
                  saving={busyKey === `save:${selectedPlugin.id}`}
                  primarySubmit={true}
                  onSave={async (nextValues) => {
                    await runAction(`save:${selectedPlugin.id}`, async () => {
                      await onSaveSettings(selectedPlugin.id, nextValues);
                      setSettingsCache((prev) => ({
                        ...prev,
                        [selectedPlugin.id]: nextValues,
                      }));
                    });
                  }}
                />
              )}
            </section>
          ) : null}

          <section className="subview-section" aria-label="插件操作">
            <h2 className="subview-section-title">操作</h2>
            <div className="view-actions">
              {selectedPlugin.has_service !== false ? (
                isRunning ? (
                  <>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={busyKey === `stop:${selectedPlugin.id}`}
                      onClick={() =>
                        void runAction(`stop:${selectedPlugin.id}`, async () => {
                          try {
                            await onStopPlugin(selectedPlugin.id);
                          } catch {
                            // 错误提示已由宿主统一通知
                          }
                        })
                      }
                    >
                      停止
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={busyKey === `restart:${selectedPlugin.id}`}
                      onClick={() =>
                        void runAction(`restart:${selectedPlugin.id}`, () =>
                          onRestartPlugin(selectedPlugin.id),
                        )
                      }
                    >
                      重启
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={busyKey === `start:${selectedPlugin.id}`}
                    onClick={() =>
                      void runAction(`start:${selectedPlugin.id}`, async () => {
                        try {
                          await onStartPlugin(selectedPlugin.id);
                        } catch {
                          // 错误提示已由宿主统一通知
                        }
                      })
                    }
                  >
                    启动
                  </button>
                )
              ) : null}

              {selectedPlugin.has_board !== false ? (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={!boardConnected || busyKey === `deploy:${selectedPlugin.id}`}
                  title={!boardConnected ? "请先连接设备后再安装" : undefined}
                  onClick={() =>
                    void runAction(`deploy:${selectedPlugin.id}`, () =>
                      onDeployBoard(selectedPlugin.id),
                    )
                  }
                >
                  {busyKey === `deploy:${selectedPlugin.id}` ? "安装中..." : "安装到设备"}
                </button>
              ) : null}

              {selectedPlugin.ui_bundle_url ? (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={busyKey === `reload-ui:${selectedPlugin.id}`}
                  onClick={() =>
                    void runAction(`reload-ui:${selectedPlugin.id}`, () =>
                      onReloadPluginUi(selectedPlugin),
                    )
                  }
                >
                  刷新界面
                </button>
              ) : null}

              {selectedPlugin.external_web_url ? (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => onOpenExternalPanel(selectedPlugin.id)}
                >
                  打开面板
                </button>
              ) : null}

              {selectedPlugin.source === "external" ? (
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  disabled={busyKey === `remove:${selectedPlugin.id}`}
                  onClick={() => setRemoveTarget(selectedPlugin)}
                >
                  移除插件
                </button>
              ) : null}
            </div>
          </section>
        </div>

        {confirmRemoveDialog}
      </>
    );
  }

  // ==================== 主视图：插件网格 + 添加插件弹窗 ====================
  const showToolbar = loading || plugins.length > 0;
  const headerAddBtnClass = isAddDialogOpen ? "btn-secondary" : "btn-primary";

  return (
    <>
      {showToolbar ? (
        <div key="plugins-list-toolbar" className="plugins-toolbar">
          <input
            type="search"
            className="input plugins-search"
            placeholder="搜索插件..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="筛选插件"
          />
          <div className="plugins-toolbar-actions">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={busyKey === "refresh"}
              onClick={() => void runAction("refresh", onRefresh)}
            >
              {busyKey === "refresh" ? "刷新中..." : "刷新列表"}
            </button>
            <button
              type="button"
              className={`btn btn-sm ${headerAddBtnClass}`}
              onClick={openAddDialog}
            >
              添加插件
            </button>
          </div>
        </div>
      ) : null}

      {loading ? (
        <div
          className="plugin-grid"
          aria-busy="true"
          aria-label="正在加载插件列表"
        >
          {Array.from({ length: 6 }, (_, idx) => (
            <div key={idx} className="plugin-tile-skeleton" />
          ))}
        </div>
      ) : plugins.length === 0 ? (
        <div className="empty-placeholder">
          <span>暂无插件</span>
          <div className="empty-placeholder-actions">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={busyKey === "refresh"}
              onClick={() => void runAction("refresh", onRefresh)}
            >
              {busyKey === "refresh" ? "刷新中..." : "刷新列表"}
            </button>
            <button
              type="button"
              className={`btn btn-sm ${headerAddBtnClass}`}
              onClick={openAddDialog}
            >
              添加插件
            </button>
          </div>
        </div>
      ) : filteredPlugins.length === 0 ? (
        <div className="empty-placeholder">
          <span>没有匹配的插件</span>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => setQuery(null)}
          >
            清除搜索
          </button>
        </div>
      ) : (
        <section className="plugin-grid" role="list" aria-label="插件列表">
          {filteredPlugins.map((plugin) => {
            const hasOptimistic = plugin.id in optimisticRunning;
            const effectiveRunning = hasOptimistic
              ? optimisticRunning[plugin.id]!
              : plugin.lifecycle_state === "running";
            const stateMeta = hasOptimistic
              ? {
                  label: effectiveRunning ? "运行中" : "已停止",
                  anomalyTone: null,
                  running: effectiveRunning,
                }
              : resolveLifecycleDisplay(plugin.lifecycle_state);
            const uiError = uiErrors[plugin.id];
            const menuItems = buildPluginMenuItems(plugin, effectiveRunning);
            const isToggling = busyKey === `toggle:${plugin.id}`;
            const primaryPage = pagesByPluginId.get(plugin.id)?.[0] ?? null;
            const handleOpenPrimary = () => {
              if (primaryPage && onOpenPluginPage) {
                onOpenPluginPage(primaryPage.key);
                return;
              }
              if (plugin.external_web_url) {
                onOpenExternalPanel(plugin.id);
                return;
              }
              openPluginDetail(plugin.id);
            };

            return (
              <ContextMenu key={plugin.id} items={menuItems}>
                <div
                  role="listitem"
                  className="plugin-tile"
                  data-plugin-id={plugin.id}
                  onClick={handleOpenPrimary}
                >
                  <div className="plugin-tile-top">
                    <div
                      className="plugin-tile-title-wrap"
                      role="button"
                      tabIndex={0}
                      aria-label={
                        primaryPage && onOpenPluginPage
                          ? `打开插件 ${plugin.name}`
                          : `查看插件 ${plugin.name}`
                      }
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          handleOpenPrimary();
                        }
                      }}
                    >
                      <div className="plugin-tile-title-row">
                        <span className="plugin-tile-name">{plugin.name}</span>
                        {stateMeta.anomalyTone ? (
                          <span
                            className={`badge ${
                              stateMeta.anomalyTone === "danger"
                                ? "badge-danger"
                                : "badge-warn"
                            }`}
                          >
                            {stateMeta.label}
                          </span>
                        ) : null}
                      </div>

                      <div className="plugin-tile-meta">
                        {!stateMeta.anomalyTone ? (
                          <span
                            className={`meta-status${
                              stateMeta.running ? " meta-status-running" : ""
                            }`}
                          >
                            {stateMeta.label}
                          </span>
                        ) : null}
                        <span className="meta-status">v{plugin.version}</span>
                        {plugin.board_installed ? (
                          <span className="meta-status">已安装</span>
                        ) : null}
                      </div>
                    </div>

                    <div
                      className="plugin-tile-actions"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <Popover
                        open={openMenuId === plugin.id}
                        onOpenChange={(nextOpen) =>
                          setOpenMenuId(nextOpen ? plugin.id : null)
                        }
                        side="bottom"
                        align="end"
                        ariaLabel={`${plugin.name} 操作菜单`}
                        className="action-popover-menu"
                        trigger={
                          <button
                            type="button"
                            className="btn btn-ghost btn-icon-xs plugin-tile-more"
                            aria-label={`${plugin.name} 更多操作`}
                            title="更多操作"
                          >
                            <MoreHorizontalIcon width={14} height={14} />
                          </button>
                        }
                      >
                        {menuItems.map((item, idx) => (
                          <div key={item.id ?? `${item.label}-${idx}`}>
                            {item.separatorBefore && idx > 0 ? (
                              <div className="action-popover-separator" role="separator" />
                            ) : null}
                            <button
                              type="button"
                              className={`action-popover-item${item.danger ? " is-danger" : ""}`}
                              disabled={item.disabled}
                              onClick={() => {
                                setOpenMenuId(null);
                                item.onSelect();
                              }}
                            >
                              {item.icon}
                              <span>{item.label}</span>
                            </button>
                          </div>
                        ))}
                      </Popover>

                      {plugin.has_service !== false ? (
                        <button
                          type="button"
                          role="switch"
                          aria-checked={effectiveRunning}
                          aria-label={`${effectiveRunning ? "停止" : "启动"} ${plugin.name}`}
                          title={effectiveRunning ? "点击停止插件" : "点击启动插件"}
                          className="switch-btn"
                          disabled={isToggling}
                          onClick={() =>
                            void handleTogglePluginService(plugin, effectiveRunning)
                          }
                        />
                      ) : null}
                    </div>
                  </div>

                  {plugin.last_error || uiError ? (
                    <p className="plugin-tile-desc plugin-inline-error">
                      {plugin.last_error || uiError}
                    </p>
                  ) : plugin.description ? (
                    <p className="plugin-tile-desc">{plugin.description}</p>
                  ) : null}
                </div>
              </ContextMenu>
            );
          })}
        </section>
      )}

      <ModalDialog
        open={isAddDialogOpen}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            closeAddDialog();
          }
        }}
        title="添加插件"
        size="md"
      >
        <div className="plugin-add-mode-row">
          <SegmentedControl
            id="plugin-add-mode"
            ariaLabel="插件来源类型"
            options={ADD_MODE_OPTIONS}
            value={extMode}
            onChange={(nextMode) => {
              setExtMode(nextMode);
              setFieldErrors({});
            }}
          />
        </div>

        <form
          className="schema-form"
          noValidate
          onSubmit={(e) => void handleCreateExternal(e)}
        >
          {extMode === "dir" ? (
            <div className="schema-field">
              <div className="schema-label-row">
                <label className="schema-label" htmlFor="ext-dir-path">
                  插件目录
                </label>
                <InlineInfoTip
                  label="插件目录"
                  text="目录根目录需包含有效的 plugin.yaml 插件清单文件。"
                />
              </div>
              <input
                id="ext-dir-path"
                className={`input mono${fieldErrors.path ? " is-invalid" : ""}`}
                type="text"
                value={extPath}
                placeholder="/path/to/my-pinea-plugin"
                aria-invalid={Boolean(fieldErrors.path) || undefined}
                aria-describedby={fieldErrors.path ? "ext-dir-path-err" : undefined}
                onChange={(e) => {
                  setExtPath(e.target.value);
                  clearFieldError("path");
                }}
              />
              {fieldErrors.path ? (
                <span id="ext-dir-path-err" className="field-error" role="alert">
                  {fieldErrors.path}
                </span>
              ) : null}
            </div>
          ) : (
            <>
              <div className="field-grid-2">
                <div className="schema-field">
                  <label className="schema-label" htmlFor="ext-id">
                    插件标识
                  </label>
                  <input
                    id="ext-id"
                    className={`input mono${fieldErrors.id ? " is-invalid" : ""}`}
                    type="text"
                    value={extId}
                    placeholder="my_service"
                    aria-invalid={Boolean(fieldErrors.id) || undefined}
                    aria-describedby={fieldErrors.id ? "ext-id-err" : undefined}
                    onChange={(e) => {
                      setExtId(e.target.value);
                      clearFieldError("id");
                    }}
                  />
                  {fieldErrors.id ? (
                    <span id="ext-id-err" className="field-error" role="alert">
                      {fieldErrors.id}
                    </span>
                  ) : null}
                </div>
                <div className="schema-field">
                  <label className="schema-label" htmlFor="ext-name">
                    显示名称
                  </label>
                  <input
                    id="ext-name"
                    className="input"
                    type="text"
                    value={extName}
                    placeholder="自定义服务名称"
                    onChange={(e) => setExtName(e.target.value)}
                  />
                </div>
              </div>

              <div className="field-grid-2">
                <div className="schema-field">
                  <label className="schema-label" htmlFor="ext-cmd">
                    启动命令
                  </label>
                  <input
                    id="ext-cmd"
                    className={`input mono${fieldErrors.command ? " is-invalid" : ""}`}
                    type="text"
                    value={extCommand}
                    placeholder="python3 server.py --port 9100"
                    aria-invalid={Boolean(fieldErrors.command) || undefined}
                    aria-describedby={fieldErrors.command ? "ext-cmd-err" : undefined}
                    onChange={(e) => {
                      setExtCommand(e.target.value);
                      clearFieldError("command");
                    }}
                  />
                  {fieldErrors.command ? (
                    <span id="ext-cmd-err" className="field-error" role="alert">
                      {fieldErrors.command}
                    </span>
                  ) : null}
                </div>
                <div className="schema-field">
                  <label className="schema-label" htmlFor="ext-cwd">
                    工作目录
                  </label>
                  <input
                    id="ext-cwd"
                    className="input mono"
                    type="text"
                    value={extCwd}
                    placeholder="/path/to/workdir"
                    onChange={(e) => setExtCwd(e.target.value)}
                  />
                </div>
              </div>

              <div className="schema-field">
                <label className="schema-label" htmlFor="ext-desc">
                  备注
                </label>
                <input
                  id="ext-desc"
                  className="input"
                  type="text"
                  value={extDesc}
                  placeholder="简要说明插件用途"
                  onChange={(e) => setExtDesc(e.target.value)}
                />
              </div>
            </>
          )}

          <div className="schema-actions">
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={closeAddDialog}
            >
              取消
            </button>
            <button
              type="submit"
              className="btn btn-primary btn-sm"
              disabled={busyKey === "add-external"}
            >
              {busyKey === "add-external" ? "添加中..." : "添加插件"}
            </button>
          </div>
        </form>
      </ModalDialog>

      {confirmRemoveDialog}
    </>
  );
}
