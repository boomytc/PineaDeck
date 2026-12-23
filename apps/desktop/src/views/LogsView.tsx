import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type {
  AppPaths,
  DaemonStatusSnapshot,
  DiagnosticsBundle,
  LogEntry,
  LogLevel,
  PluginConsoleItem,
} from "../api/types";
import { CopyIcon, SearchIcon } from "../components/Icons";
import { ContextMenu, type ContextMenuItem } from "../components/ui/ContextMenu";
import { updateQueryParams, useUrlParam } from "../url_state";

const DEFAULT_VISIBLE_LOGS = 50;
const LOAD_MORE_STEP = 50;

export interface LogsViewProps {
  logs: readonly LogEntry[];
  daemonStatus: DaemonStatusSnapshot | null;
  paths: AppPaths | null;
  plugins: readonly PluginConsoleItem[];
  transport: "tauri" | "http";
  loading?: boolean;
  onFetchDiagnostics: () => Promise<DiagnosticsBundle>;
  onClearLogs: () => void;
  onNotify: (level: "info" | "warn" | "error", message: string) => void;
}

const LEVEL_LABELS: Readonly<Record<LogLevel, string>> = {
  error: "错误",
  warn: "警告",
  info: "信息",
  debug: "调试",
  trace: "详细",
};

const LEVEL_OPTIONS: ReadonlyArray<{ value: "all" | LogLevel; label: string }> = [
  { value: "all", label: "全部级别" },
  { value: "error", label: "错误" },
  { value: "warn", label: "警告" },
  { value: "info", label: "信息" },
  { value: "debug", label: "调试" },
  { value: "trace", label: "详细" },
];

const BUILTIN_SOURCE_LABELS: Readonly<Record<string, string>> = {
  daemon: "本地服务",
  device: "设备连接",
  mirror: "实时投屏",
};

function normalizeLevelFilter(raw: string): "all" | LogLevel {
  if (
    raw === "error" ||
    raw === "warn" ||
    raw === "info" ||
    raw === "debug" ||
    raw === "trace"
  ) {
    return raw;
  }
  return "all";
}

function formatLogTime(timestampMs: number): string {
  const dt = new Date(timestampMs);
  const hh = String(dt.getHours()).padStart(2, "0");
  const mm = String(dt.getMinutes()).padStart(2, "0");
  const ss = String(dt.getSeconds()).padStart(2, "0");
  const ms = String(dt.getMilliseconds()).padStart(3, "0");
  return `${hh}:${mm}:${ss}.${ms}`;
}

function formatFullTimestamp(timestampMs: number): string {
  const dt = new Date(timestampMs);
  const yyyy = dt.getFullYear();
  const mo = String(dt.getMonth() + 1).padStart(2, "0");
  const dd = String(dt.getDate()).padStart(2, "0");
  return `${yyyy}-${mo}-${dd} ${formatLogTime(timestampMs)}`;
}

/** v2「日志」主工作区：单列时间流、中文映射、右键快捷菜单、自动暂停/底行滚入视口与可撤销清空。 */
export function LogsView({
  logs,
  daemonStatus,
  paths,
  plugins,
  transport,
  loading = false,
  onFetchDiagnostics,
  onClearLogs,
  onNotify,
}: LogsViewProps) {
  const [rawLevel, setRawLevel] = useUrlParam("level", "all");
  const [sourceFilter, setSourceFilter] = useUrlParam("source", "all");
  const [keyword, setKeyword] = useUrlParam("q", "");

  const levelFilter = normalizeLevelFilter(rawLevel);
  const [visibleLimit, setVisibleLimit] = useState(DEFAULT_VISIBLE_LOGS);
  const [atBottom, setAtBottom] = useState(true);
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set());
  const [exporting, setExporting] = useState(false);

  const consoleRef = useRef<HTMLDivElement | null>(null);
  const entryKeyMapRef = useRef<WeakMap<LogEntry, string>>(new WeakMap());
  const nextEntrySeqRef = useRef(1);
  const lastExpandedKeyRef = useRef<string | null>(null);
  const rowDetailRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  const getStableEntryKey = useCallback((entry: LogEntry): string => {
    const existing = entryKeyMapRef.current.get(entry);
    if (existing) {
      return existing;
    }
    const assigned = `log-${nextEntrySeqRef.current}`;
    nextEntrySeqRef.current += 1;
    entryKeyMapRef.current.set(entry, assigned);
    return assigned;
  }, []);

  const pluginNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const plugin of plugins) {
      map.set(plugin.id, plugin.name);
    }
    return map;
  }, [plugins]);

  const resolveSourceLabel = useCallback(
    (sourceKey: string): string => {
      if (sourceKey in BUILTIN_SOURCE_LABELS) {
        return BUILTIN_SOURCE_LABELS[sourceKey]!;
      }
      if (sourceKey.startsWith("plugin:")) {
        const pluginId = sourceKey.slice("plugin:".length);
        return pluginNameById.get(pluginId) ?? pluginId;
      }
      return sourceKey;
    },
    [pluginNameById],
  );

  const sourceOptions = useMemo(() => {
    const set = new Set<string>(["daemon", "device", "mirror"]);
    for (const plugin of plugins) {
      set.add(`plugin:${plugin.id}`);
    }
    for (const entry of logs) {
      if (entry.plugin_id) {
        set.add(`plugin:${entry.plugin_id}`);
      } else if (entry.source) {
        set.add(entry.source);
      }
    }
    return Array.from(set).map((value) => ({
      value,
      label: resolveSourceLabel(value),
    }));
  }, [logs, plugins, resolveSourceLabel]);

  const trimmedKeyword = keyword.trim();
  const hasActiveFilter =
    levelFilter !== "all" || sourceFilter !== "all" || trimmedKeyword.length > 0;

  const filteredEntries = useMemo(() => {
    const kw = trimmedKeyword.toLowerCase();
    const list: Array<{ entry: LogEntry; key: string; rawSource: string; displaySource: string }> =
      [];

    logs.forEach((entry) => {
      if (levelFilter !== "all" && entry.level !== levelFilter) {
        return;
      }
      if (sourceFilter !== "all") {
        if (sourceFilter.startsWith("plugin:")) {
          const targetId = sourceFilter.slice("plugin:".length);
          if (entry.plugin_id !== targetId) {
            return;
          }
        } else if (entry.source !== sourceFilter || entry.plugin_id) {
          return;
        }
      }
      const rawSource = entry.plugin_id ? `plugin:${entry.plugin_id}` : entry.source;
      const displaySource = resolveSourceLabel(rawSource);
      if (kw) {
        const hay =
          `${rawSource} ${displaySource} ${LEVEL_LABELS[entry.level]} ${entry.message}`.toLowerCase();
        if (!hay.includes(kw)) {
          return;
        }
      }
      list.push({
        entry,
        key: getStableEntryKey(entry),
        rawSource,
        displaySource,
      });
    });

    return list;
  }, [logs, levelFilter, sourceFilter, trimmedKeyword, resolveSourceLabel, getStableEntryKey]);

  // 筛选条件变化时重置可见窗口
  useEffect(() => {
    setVisibleLimit(DEFAULT_VISIBLE_LOGS);
  }, [levelFilter, sourceFilter, trimmedKeyword]);

  const hiddenOlderCount = Math.max(0, filteredEntries.length - visibleLimit);
  const visibleEntries =
    hiddenOlderCount > 0 ? filteredEntries.slice(hiddenOlderCount) : filteredEntries;

  // 筛选/条目变化后重算是否需要滚动条，仅在底部时自动跟随新日志
  useEffect(() => {
    const el = consoleRef.current;
    if (!el) {
      return;
    }
    if (el.scrollHeight <= el.clientHeight + 24) {
      setAtBottom(true);
      return;
    }
    if (atBottom) {
      el.scrollTop = el.scrollHeight;
    }
  }, [visibleEntries.length, levelFilter, sourceFilter, trimmedKeyword, atBottom]);

  // 展开日志详情后若超出日志容器可视区域，自动滚入视口
  useEffect(() => {
    const key = lastExpandedKeyRef.current;
    if (!key || !expandedKeys.has(key)) {
      return;
    }
    lastExpandedKeyRef.current = null;
    const detailEl = rowDetailRefs.current.get(key);
    const consoleEl = consoleRef.current;
    if (!detailEl || !consoleEl) {
      return;
    }
    const detailRect = detailEl.getBoundingClientRect();
    const consoleRect = consoleEl.getBoundingClientRect();
    if (detailRect.bottom > consoleRect.bottom || detailRect.top < consoleRect.top) {
      if (typeof detailEl.scrollIntoView === "function") {
        detailEl.scrollIntoView({ block: "nearest" });
      } else {
        consoleEl.scrollTop += detailRect.bottom - consoleRect.bottom;
      }
    }
  }, [expandedKeys]);

  const handleConsoleScroll = (): void => {
    const el = consoleRef.current;
    if (!el) {
      return;
    }
    const distanceToBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    setAtBottom(distanceToBottom <= 24);
  };

  const scrollToBottom = (): void => {
    const el = consoleRef.current;
    if (!el) {
      return;
    }
    el.scrollTop = el.scrollHeight;
    setAtBottom(true);
  };

  const toggleExpand = (key: string): void => {
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
        if (lastExpandedKeyRef.current === key) {
          lastExpandedKeyRef.current = null;
        }
      } else {
        next.add(key);
        lastExpandedKeyRef.current = key;
      }
      return next;
    });
  };

  const handleCopyEntry = async (entry: LogEntry, rawSource: string): Promise<void> => {
    const text = `[${formatFullTimestamp(entry.timestamp_ms)}] [${entry.level}] [${rawSource}] ${entry.message}`;
    try {
      await navigator.clipboard.writeText(text);
      onNotify("info", "已复制日志内容");
    } catch {
      onNotify("warn", "当前环境无法访问剪贴板");
    }
  };

  const handleClearFilters = (): void => {
    updateQueryParams(
      { level: null, source: null, q: null },
      { replace: true },
    );
  };

  const handleCopyDiagnostics = async (): Promise<void> => {
    if (exporting) {
      return;
    }
    setExporting(true);
    let bundle: DiagnosticsBundle;
    let degraded = false;

    try {
      const serverBundle = await onFetchDiagnostics();
      bundle = {
        ...serverBundle,
        transport,
      };
    } catch {
      degraded = true;
      bundle = {
        generated_at_ms: Date.now(),
        transport,
        daemon: daemonStatus,
        paths,
        plugins: [...plugins],
        recent_logs: logs.slice(-80),
      };
    }

    try {
      await navigator.clipboard.writeText(JSON.stringify(bundle, null, 2));
      if (degraded) {
        onNotify("warn", "本地服务诊断接口不可用，已降级复制客户端基础诊断信息");
      } else {
        onNotify("info", "已复制诊断信息到剪贴板");
      }
    } catch {
      onNotify("warn", "当前环境无法访问剪贴板");
    } finally {
      setExporting(false);
    }
  };

  return (
    <section className="logs-view" aria-label="系统日志">
      <div className="logs-toolbar">
        <div className="logs-filters">
          <select
            className="select logs-select"
            aria-label="按日志级别筛选"
            value={levelFilter}
            onChange={(e) => setRawLevel(e.target.value)}
          >
            {LEVEL_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>

          <select
            className="select logs-select"
            aria-label="按日志来源筛选"
            value={sourceFilter}
            onChange={(e) => setSourceFilter(e.target.value)}
          >
            <option value="all">全部来源</option>
            {sourceOptions.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>

          <input
            type="search"
            className="input logs-search"
            placeholder="搜索日志内容..."
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            aria-label="搜索日志关键词"
          />
        </div>

        <div className="logs-actions">
          {hasActiveFilter ? (
            <span className="logs-match-meta">匹配 {filteredEntries.length} 条</span>
          ) : null}
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={logs.length === 0}
            onClick={onClearLogs}
          >
            清空日志
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={exporting}
            onClick={() => void handleCopyDiagnostics()}
          >
            {exporting ? "复制中..." : "复制诊断信息"}
          </button>
        </div>
      </div>

      <div className="logs-console-wrap">
        <div
          ref={consoleRef}
          className="logs-console"
          role="log"
          aria-live="off"
          onScroll={handleConsoleScroll}
        >
          {loading ? (
            <div
              className="skeleton-group"
              aria-busy="true"
              aria-label="正在加载日志"
            >
              <div className="skeleton-line" />
              <div className="skeleton-line" />
              <div className="skeleton-line" />
              <div className="skeleton-line" />
              <div className="skeleton-line skeleton-line-short" />
            </div>
          ) : logs.length === 0 ? (
            <div className="empty-placeholder">
              <span>暂无日志记录</span>
            </div>
          ) : filteredEntries.length === 0 ? (
            <div className="empty-placeholder">
              <span>没有符合筛选条件的日志</span>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={handleClearFilters}
              >
                清除筛选
              </button>
            </div>
          ) : (
            <>
              {hiddenOlderCount > 0 ? (
                <div className="logs-load-more">
                  <button
                    type="button"
                    className="btn btn-ghost btn-xs"
                    onClick={() => setVisibleLimit((prev) => prev + LOAD_MORE_STEP)}
                  >
                    显示更早日志（还有 {hiddenOlderCount} 条）
                  </button>
                </div>
              ) : null}

              {visibleEntries.map(({ entry, key, rawSource, displaySource }) => {
                const expanded = expandedKeys.has(key);
                const rowMenuItems: ContextMenuItem[] = [
                  {
                    id: "copy-entry",
                    label: "复制此条",
                    icon: <CopyIcon width={14} height={14} />,
                    onSelect: () => {
                      void handleCopyEntry(entry, rawSource);
                    },
                  },
                  {
                    id: "filter-source",
                    label: "仅筛选此来源",
                    icon: <SearchIcon width={14} height={14} />,
                    onSelect: () => {
                      setSourceFilter(rawSource);
                    },
                  },
                  {
                    id: "copy-diagnostics",
                    label: "复制诊断信息",
                    icon: <CopyIcon width={14} height={14} />,
                    separatorBefore: true,
                    onSelect: () => {
                      void handleCopyDiagnostics();
                    },
                  },
                ];

                return (
                  <ContextMenu key={key} items={rowMenuItems}>
                    <div className={`log-row${expanded ? " is-expanded" : ""}`}>
                      <button
                        type="button"
                        className="log-row-btn"
                        aria-expanded={expanded}
                        onClick={() => toggleExpand(key)}
                      >
                        <span className="log-time">{formatLogTime(entry.timestamp_ms)}</span>
                        <span className={`log-level log-level-${entry.level}`}>
                          {LEVEL_LABELS[entry.level]}
                        </span>
                        <span className="log-source" title={displaySource}>
                          {displaySource}
                        </span>
                        <span className="log-msg">{entry.message}</span>
                      </button>

                      {expanded ? (
                        <div
                          className="log-row-detail"
                          ref={(node) => {
                            if (node) {
                              rowDetailRefs.current.set(key, node);
                            } else {
                              rowDetailRefs.current.delete(key);
                            }
                          }}
                        >
                          <div className="log-detail-meta">
                            <span className="mono">{formatFullTimestamp(entry.timestamp_ms)}</span>
                            <span className="mono">{entry.level}</span>
                            <span className="mono">{rawSource}</span>
                          </div>
                          <button
                            type="button"
                            className="btn btn-secondary btn-xs"
                            onClick={() => void handleCopyEntry(entry, rawSource)}
                          >
                            复制
                          </button>
                        </div>
                      ) : null}
                    </div>
                  </ContextMenu>
                );
              })}
            </>
          )}
        </div>

        {!loading && !atBottom && visibleEntries.length > 0 ? (
          <button
            type="button"
            className="btn btn-secondary btn-xs logs-scroll-bottom"
            onClick={scrollToBottom}
          >
            回到底部
          </button>
        ) : null}
      </div>
    </section>
  );
}
