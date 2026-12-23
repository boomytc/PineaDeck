import { AnimatePresence, motion } from "motion/react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { isAppProtected } from "../api/protection";
import type { BoardAppInfo } from "../api/types";
import { HardwareOnboarding } from "../components/HardwareOnboarding";
import {
  AppFallbackIcon,
  MoreHorizontalIcon,
  PlayIcon,
  TrashIcon,
} from "../components/Icons";
import { ContextMenu, type ContextMenuItem } from "../components/ui/ContextMenu";
import { ConfirmDialog } from "../components/ui/Dialog";
import { Popover } from "../components/ui/Popover";
import { SegmentedControl, type SegmentedOption } from "../components/ui/SegmentedControl";
import { useUrlParam } from "../url_state";

const DEFAULT_VISIBLE_APPS = 24;
const DRAG_THRESHOLD_PX = 6;
const TILE_LAYOUT_SPRING = { type: "spring" as const, stiffness: 500, damping: 36 };
const FLOATING_BAR_SPRING = { type: "spring" as const, stiffness: 480, damping: 36 };

const DECK_TAB_OPTIONS: readonly SegmentedOption<AppsTab>[] = [
  { value: "all", label: "全部" },
  { value: "custom", label: "用户应用" },
];

export interface DeckViewProps {
  boardConnected: boolean;
  boardConnecting?: boolean;
  boardError?: string | null;
  defaultHostHint?: string | null;
  loading?: boolean;
  apps: readonly BoardAppInfo[];
  getAppIconUrl: (appId: string, iconHash?: string | null) => string;
  onQuickConnect?: (password: string) => Promise<void> | void;
  onOpenSettings?: () => void;
  onRefreshApps: () => Promise<void>;
  onLaunchApp: (appId: string) => Promise<void>;
  onUninstallApp: (appId: string) => Promise<void>;
  onSaveDesktopOrder: (orderedAppIds: string[]) => Promise<void>;
  /** 存在未保存拖拽排序变更时通知宿主协调全屏唯一主按钮。 */
  onReorderModeChange?: (hasPendingOrder: boolean) => void;
}

type AppsTab = "all" | "custom";

function normalizeAppsTab(raw: string): AppsTab {
  return raw === "custom" ? "custom" : "all";
}

function sortByOrder(apps: readonly BoardAppInfo[]): BoardAppInfo[] {
  return [...apps].sort((a, b) => {
    const ao = a.order_index ?? Number.MAX_SAFE_INTEGER;
    const bo = b.order_index ?? Number.MAX_SAFE_INTEGER;
    if (ao !== bo) {
      return ao - bo;
    }
    return a.name.localeCompare(b.name);
  });
}

function shouldSkipImageIcon(
  iconPath: string | null,
  iconHash: string | null,
): boolean {
  const trimmedPath = iconPath?.trim() ?? "";
  const trimmedHash = iconHash?.trim() ?? "";
  if (!trimmedPath && !trimmedHash) {
    return true;
  }
  return trimmedPath.toLowerCase().endsWith(".json");
}

function AppIcon({
  src,
  iconPath,
  iconHash,
  name,
}: {
  src: string;
  iconPath: string | null;
  iconHash: string | null;
  name: string;
}) {
  const [failed, setFailed] = useState(false);
  const skipImage = shouldSkipImageIcon(iconPath, iconHash);

  useEffect(() => {
    setFailed(false);
  }, [src, skipImage]);

  if (skipImage || failed || !src) {
    return (
      <div className="app-icon-box" aria-hidden="true">
        <AppFallbackIcon />
      </div>
    );
  }

  return (
    <div className="app-icon-box">
      <img
        src={src}
        alt={name}
        className="app-icon-img"
        loading="lazy"
        draggable={false}
        onError={() => setFailed(true)}
      />
    </div>
  );
}

/** v2「应用」主工作区：未连接硬件引导舞台 + 3–4 列无边框应用网格、直接拖拽重排与右键/弹窗卸载。 */
export function DeckView({
  boardConnected,
  boardConnecting = false,
  boardError = null,
  defaultHostHint = null,
  loading = false,
  apps,
  getAppIconUrl,
  onQuickConnect,
  onOpenSettings,
  onRefreshApps,
  onLaunchApp,
  onUninstallApp,
  onSaveDesktopOrder,
  onReorderModeChange,
}: DeckViewProps) {
  const [rawTab, setRawTab] = useUrlParam("tab", "all");
  const [query, setQuery] = useUrlParam("q", "");
  const tab = normalizeAppsTab(rawTab);

  const [refreshing, setRefreshing] = useState(false);
  const [busyAppId, setBusyAppId] = useState<string | null>(null);
  const [uninstallTarget, setUninstallTarget] = useState<BoardAppInfo | null>(null);
  const [openMenuAppId, setOpenMenuAppId] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);

  // 直接拖拽重排草稿（drag-commit + FLIP）
  const [orderedIds, setOrderedIds] = useState<string[]>(() =>
    sortByOrder(apps).map((a) => a.id),
  );
  const [orderDirty, setOrderDirty] = useState(false);
  const [savingOrder, setSavingOrder] = useState(false);
  const [draggedId, setDraggedId] = useState<string | null>(null);

  const draggedIdRef = useRef<string | null>(null);
  const pointerDragRef = useRef<{
    appId: string;
    pointerId: number;
    startX: number;
    startY: number;
    active: boolean;
  } | null>(null);
  const suppressClickRef = useRef(false);

  draggedIdRef.current = draggedId;

  // 通知宿主当前是否弹出浮动保存排序条，协调全屏唯一主按钮
  useLayoutEffect(() => {
    const hasFloatingPrimary = boardConnected && !loading && orderDirty;
    onReorderModeChange?.(hasFloatingPrimary);
  }, [boardConnected, loading, orderDirty, onReorderModeChange]);

  useLayoutEffect(() => {
    return () => {
      onReorderModeChange?.(false);
    };
  }, [onReorderModeChange]);

  useEffect(() => {
    if (!orderDirty) {
      setOrderedIds(sortByOrder(apps).map((a) => a.id));
    }
  }, [apps, orderDirty]);

  const appById = useMemo(() => {
    const map = new Map<string, BoardAppInfo>();
    for (const app of apps) {
      map.set(app.id, app);
    }
    return map;
  }, [apps]);

  const orderedApps = useMemo(() => {
    const list: BoardAppInfo[] = [];
    const seen = new Set<string>();
    for (const id of orderedIds) {
      const app = appById.get(id);
      if (app) {
        list.push(app);
        seen.add(id);
      }
    }
    for (const app of apps) {
      if (!seen.has(app.id)) {
        list.push(app);
      }
    }
    return list;
  }, [orderedIds, appById, apps]);

  const trimmedQuery = query.trim();

  const filteredApps = useMemo(() => {
    const normalized = trimmedQuery.toLowerCase();
    const source =
      tab === "custom"
        ? orderedApps.filter((a) => !isAppProtected(a))
        : orderedApps;

    if (!normalized) {
      return source;
    }
    return source.filter(
      (a) =>
        a.name.toLowerCase().includes(normalized) ||
        a.id.toLowerCase().includes(normalized) ||
        a.description.toLowerCase().includes(normalized) ||
        a.author.toLowerCase().includes(normalized),
    );
  }, [orderedApps, tab, trimmedQuery]);

  const shouldTruncate = trimmedQuery.length === 0 && !showAll;
  const visibleApps = shouldTruncate
    ? filteredApps.slice(0, DEFAULT_VISIBLE_APPS)
    : filteredApps;
  const hasMoreApps = shouldTruncate && filteredApps.length > DEFAULT_VISIBLE_APPS;

  const reorderAppIds = useCallback((sourceId: string, targetId: string): void => {
    if (!sourceId || !targetId || sourceId === targetId) {
      return;
    }
    setOrderedIds((prev) => {
      const base = prev.length > 0 ? prev : sortByOrder(apps).map((a) => a.id);
      const fromIdx = base.indexOf(sourceId);
      const toIdx = base.indexOf(targetId);
      if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) {
        return prev;
      }
      const next = [...base];
      const [moved] = next.splice(fromIdx, 1);
      next.splice(toIdx, 0, moved!);
      return next;
    });
    setOrderDirty(true);
  }, [apps]);

  const armSuppressClick = useCallback(() => {
    suppressClickRef.current = true;
    setTimeout(() => {
      suppressClickRef.current = false;
    }, 80);
  }, []);

  const handleSelectTab = (nextTab: AppsTab): void => {
    setOpenMenuAppId(null);
    setRawTab(nextTab === "all" ? null : nextTab);
  };

  const handleRefresh = async (): Promise<void> => {
    if (refreshing) {
      return;
    }
    setRefreshing(true);
    try {
      await onRefreshApps();
    } finally {
      setRefreshing(false);
    }
  };

  const handleLaunch = async (app: BoardAppInfo): Promise<void> => {
    if (busyAppId === app.id) {
      return;
    }
    setBusyAppId(app.id);
    try {
      await onLaunchApp(app.id);
    } finally {
      setBusyAppId(null);
    }
  };

  const handleConfirmUninstall = async (app: BoardAppInfo): Promise<void> => {
    if (isAppProtected(app) || busyAppId === app.id) {
      return;
    }
    setBusyAppId(app.id);
    try {
      await onUninstallApp(app.id);
    } finally {
      setBusyAppId(null);
    }
  };

  const handleResetOrder = (): void => {
    setOrderedIds(sortByOrder(apps).map((a) => a.id));
    setOrderDirty(false);
  };

  const handleSaveOrder = async (): Promise<void> => {
    setSavingOrder(true);
    try {
      await onSaveDesktopOrder(orderedApps.map((a) => a.id));
      setOrderDirty(false);
    } catch {
      // 错误提示已由宿主统一通知，保留未保存状态便于重试
    } finally {
      setSavingOrder(false);
    }
  };

  const handleTilePointerDown = (
    event: React.PointerEvent<HTMLDivElement>,
    appId: string,
  ): void => {
    if (typeof event.button === "number" && event.button !== 0) {
      return;
    }
    const target = event.target as HTMLElement | null;
    if (target?.closest("[data-tile-menu-trigger='true']")) {
      return;
    }
    pointerDragRef.current = {
      appId,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      active: false,
    };
  };

  const handleTilePointerMove = (event: React.PointerEvent<HTMLDivElement>): void => {
    const state = pointerDragRef.current;
    if (!state || state.pointerId !== event.pointerId) {
      return;
    }
    const dist = Math.hypot(event.clientX - state.startX, event.clientY - state.startY);
    if (!state.active) {
      if (dist <= DRAG_THRESHOLD_PX) {
        return;
      }
      state.active = true;
      setDraggedId(state.appId);
    }

    if (typeof document.elementFromPoint === "function") {
      const hovered = document.elementFromPoint(event.clientX, event.clientY);
      const targetTile = hovered?.closest<HTMLElement>("[data-app-id]");
      const targetId = targetTile?.dataset.appId;
      if (targetId && targetId !== state.appId) {
        reorderAppIds(state.appId, targetId);
      }
    }
  };

  const finishPointerDrag = (event: React.PointerEvent<HTMLDivElement>): void => {
    const state = pointerDragRef.current;
    if (!state || state.pointerId !== event.pointerId) {
      return;
    }
    const wasActive = state.active;
    pointerDragRef.current = null;
    if (wasActive) {
      setDraggedId(null);
      armSuppressClick();
    }
  };

  const cancelPointerDrag = (): void => {
    const state = pointerDragRef.current;
    if (!state) {
      return;
    }
    pointerDragRef.current = null;
    if (state.active) {
      setDraggedId(null);
    }
  };

  return (
    <>
      {loading ? (
        <div
          className="app-grid"
          aria-busy="true"
          aria-label="正在加载应用列表"
        >
          {Array.from({ length: 8 }, (_, idx) => (
            <div key={idx} className="app-tile-skeleton" />
          ))}
        </div>
      ) : !boardConnected ? (
        <HardwareOnboarding
          connecting={boardConnecting}
          boardError={boardError}
          defaultHostHint={defaultHostHint}
          onConnect={(password) => onQuickConnect?.(password)}
          onOpenSettings={() => onOpenSettings?.()}
        />
      ) : (
        <section className="apps-column" aria-label="设备应用管理">
          <div className="apps-toolbar">
            <SegmentedControl
              id="deck-tab"
              ariaLabel="应用分组"
              options={DECK_TAB_OPTIONS}
              value={tab}
              onChange={handleSelectTab}
            />

            <input
              type="search"
              className="input apps-search"
              placeholder="搜索应用..."
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              aria-label="筛选设备应用"
            />

            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={refreshing}
              onClick={() => void handleRefresh()}
            >
              {refreshing ? "刷新中..." : "刷新应用"}
            </button>
          </div>

          {filteredApps.length === 0 ? (
            <div className="empty-placeholder">
              <span>
                {apps.length === 0
                  ? "设备上暂无已安装应用"
                  : tab === "custom" && !trimmedQuery
                    ? "暂无用户安装的应用"
                    : "没有匹配的应用"}
              </span>
              {trimmedQuery ? (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => setQuery(null)}
                >
                  清除搜索
                </button>
              ) : null}
            </div>
          ) : (
            <>
              <div className="app-grid" role="list" aria-label="设备应用列表">
                {visibleApps.map((app) => {
                  const locked = isAppProtected(app);
                  const isBusy = busyAppId === app.id;
                  const isDragging = draggedId === app.id;
                  const subtitle = app.description.trim() || app.author.trim();

                  const menuItems: ContextMenuItem[] = [
                    {
                      id: "launch",
                      label: "启动应用",
                      icon: <PlayIcon width={14} height={14} />,
                      disabled: isBusy,
                      onSelect: () => {
                        void handleLaunch(app);
                      },
                    },
                  ];

                  if (!locked) {
                    menuItems.push({
                      id: "uninstall",
                      label: "卸载...",
                      icon: <TrashIcon width={14} height={14} />,
                      danger: true,
                      disabled: isBusy,
                      separatorBefore: true,
                      onSelect: () => {
                        setUninstallTarget(app);
                      },
                    });
                  }

                  return (
                    <motion.div
                      key={app.id}
                      layout="position"
                      transition={TILE_LAYOUT_SPRING}
                      role="listitem"
                      className="app-tile-cell"
                    >
                      <ContextMenu items={menuItems}>
                        <div
                          className={`app-tile${isDragging ? " is-dragging" : ""}${
                            isBusy ? " is-launching" : ""
                          }`}
                          data-app-id={app.id}
                          draggable
                          title={
                            locked
                              ? "系统预装应用不可卸载，可拖拽排序或点击启动"
                              : `点击启动 ${app.name}，拖拽调整顺序`
                          }
                          onPointerDown={(e) => handleTilePointerDown(e, app.id)}
                          onPointerMove={handleTilePointerMove}
                          onPointerUp={finishPointerDrag}
                          onPointerCancel={cancelPointerDrag}
                          onDragStart={(e) => {
                            pointerDragRef.current = null;
                            setDraggedId(app.id);
                            if (e.dataTransfer) {
                              e.dataTransfer.effectAllowed = "move";
                              try {
                                e.dataTransfer.setData("text/plain", app.id);
                              } catch {
                                // 忽略部分测试环境 dataTransfer 限制
                              }
                            }
                          }}
                          onDragOver={(e) => {
                            e.preventDefault();
                            const activeDragId = draggedIdRef.current;
                            if (activeDragId && activeDragId !== app.id) {
                              reorderAppIds(activeDragId, app.id);
                            }
                          }}
                          onDrop={(e) => {
                            e.preventDefault();
                            const activeDragId = draggedIdRef.current;
                            if (activeDragId && activeDragId !== app.id) {
                              reorderAppIds(activeDragId, app.id);
                            }
                            setDraggedId(null);
                            armSuppressClick();
                          }}
                          onDragEnd={() => {
                            setDraggedId(null);
                            armSuppressClick();
                          }}
                          onClick={() => {
                            if (suppressClickRef.current) {
                              return;
                            }
                            void handleLaunch(app);
                          }}
                        >
                          <div
                            className="app-tile-trigger"
                            role="button"
                            tabIndex={0}
                            aria-label={`启动 ${app.name}`}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                void handleLaunch(app);
                              }
                            }}
                          >
                            <AppIcon
                              src={getAppIconUrl(app.id, app.icon_hash)}
                              iconPath={app.icon_path}
                              iconHash={app.icon_hash}
                              name={app.name}
                            />

                            <div className="app-tile-body">
                              <div className="app-tile-head">
                                <span className="app-tile-name">{app.name}</span>
                                {app.running ? (
                                  <span className="app-tile-running">
                                    <span className="status-dot dot-ok" aria-hidden="true" />
                                    <span>运行中</span>
                                  </span>
                                ) : null}
                                {isBusy ? (
                                  <span className="app-tile-status">处理中...</span>
                                ) : null}
                              </div>
                              {subtitle ? (
                                <span className="app-tile-desc">{subtitle}</span>
                              ) : null}
                            </div>
                          </div>

                          {!locked ? (
                            <div
                              className="app-tile-more-wrap"
                              data-tile-menu-trigger="true"
                              onClick={(e) => e.stopPropagation()}
                              onPointerDown={(e) => e.stopPropagation()}
                              onDragStart={(e) => e.preventDefault()}
                            >
                              <Popover
                                open={openMenuAppId === app.id}
                                onOpenChange={(nextOpen) =>
                                  setOpenMenuAppId(nextOpen ? app.id : null)
                                }
                                side="bottom"
                                align="end"
                                ariaLabel={`${app.name} 更多操作`}
                                className="action-popover-menu"
                                trigger={
                                  <button
                                    type="button"
                                    className="btn btn-ghost btn-icon-xs app-tile-more"
                                    aria-label={`${app.name} 更多操作`}
                                    title="更多操作"
                                  >
                                    <MoreHorizontalIcon width={14} height={14} />
                                  </button>
                                }
                              >
                                <button
                                  type="button"
                                  className="action-popover-item"
                                  disabled={isBusy}
                                  onClick={() => {
                                    setOpenMenuAppId(null);
                                    void handleLaunch(app);
                                  }}
                                >
                                  <PlayIcon width={14} height={14} />
                                  <span>启动应用</span>
                                </button>
                                <div className="action-popover-separator" role="separator" />
                                <button
                                  type="button"
                                  className="action-popover-item is-danger"
                                  disabled={isBusy}
                                  onClick={() => {
                                    setOpenMenuAppId(null);
                                    setUninstallTarget(app);
                                  }}
                                >
                                  <TrashIcon width={14} height={14} />
                                  <span>卸载...</span>
                                </button>
                              </Popover>
                            </div>
                          ) : null}
                        </div>
                      </ContextMenu>
                    </motion.div>
                  );
                })}
              </div>

              {hasMoreApps ? (
                <div className="list-show-more">
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => setShowAll(true)}
                  >
                    显示更多
                  </button>
                </div>
              ) : null}
            </>
          )}

          <AnimatePresence>
            {orderDirty ? (
              <motion.div
                key="deck-floating-order-bar"
                className="floating-order-bar"
                role="region"
                aria-label="桌面排序未保存变更"
                initial={{ opacity: 0, y: 18 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: 18 }}
                transition={FLOATING_BAR_SPRING}
              >
                <span className="floating-order-text">已调整桌面顺序</span>
                <div className="floating-order-actions">
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={savingOrder}
                    onClick={handleResetOrder}
                  >
                    还原
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={savingOrder}
                    onClick={() => void handleSaveOrder()}
                  >
                    {savingOrder ? "保存中..." : "保存排序"}
                  </button>
                </div>
              </motion.div>
            ) : null}
          </AnimatePresence>
        </section>
      )}

      <ConfirmDialog
        open={uninstallTarget !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            setUninstallTarget(null);
          }
        }}
        title={uninstallTarget ? `卸载 ${uninstallTarget.name}` : "卸载应用"}
        description={
          uninstallTarget
            ? `确定要从设备中卸载「${uninstallTarget.name}」吗？卸载后该应用及其板端文件将被移除。`
            : ""
        }
        confirmLabel="卸载"
        cancelLabel="取消"
        tone="danger"
        busy={uninstallTarget !== null && busyAppId === uninstallTarget.id}
        onConfirm={async () => {
          if (uninstallTarget) {
            await handleConfirmUninstall(uninstallTarget);
          }
        }}
      />
    </>
  );
}
