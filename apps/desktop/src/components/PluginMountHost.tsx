import type { CleanupFn, PluginUiContext } from "@pinea-deck/plugin-sdk";
import { useEffect, useRef, useState } from "react";

export type PluginMountVariant = "page" | "summary";

export interface PluginMountHostProps {
  mountKey: string;
  title: string;
  mount: (
    container: HTMLElement,
    ctx: PluginUiContext,
  ) => void | CleanupFn | Promise<void | CleanupFn>;
  createContext: () => PluginUiContext;
  /** 匹配最终布局形态的单阶段骨架占位尺寸。 */
  variant?: PluginMountVariant;
  className?: string;
}

function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    "then" in value &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function MountSkeleton({ variant, title }: { variant: PluginMountVariant; title: string }) {
  if (variant === "summary") {
    return (
      <div
        className="plugin-mount-skeleton plugin-mount-skeleton-summary"
        aria-busy="true"
        aria-label={`正在加载 ${title}`}
      >
        <div className="skeleton-row skeleton-row-summary" />
      </div>
    );
  }

  return (
    <div
      className="plugin-mount-skeleton plugin-mount-skeleton-page"
      aria-busy="true"
      aria-label={`正在加载 ${title}`}
    >
      <div className="skeleton-block skeleton-block-lg" />
      <div className="skeleton-row" />
      <div className="skeleton-row" />
    </div>
  );
}

/**
 * 动态插件 DOM 安全挂载宿主：
 * 隔离同步/异步挂载异常，为每次挂载分配独立子节点，确保在 React StrictMode
 * 与并发热重载场景下旧清理函数绝不误删新挂载 DOM；异步挂载期间展示匹配尺寸的单阶段骨架图。
 */
export function PluginMountHost({
  mountKey,
  title,
  mount,
  createContext,
  variant = "page",
  className,
}: PluginMountHostProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const createContextRef = useRef(createContext);
  createContextRef.current = createContext;

  const [mountError, setMountError] = useState<string | null>(null);
  const [mounting, setMounting] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) {
      return;
    }

    const mountNode = el.ownerDocument.createElement("div");
    el.replaceChildren(mountNode);

    let cancelled = false;
    let cleanupFn: CleanupFn | undefined;
    setMountError(null);

    const finalizeCleanup = (fn?: CleanupFn): void => {
      if (fn) {
        try {
          fn();
        } catch {
          // 忽略单个插件卸载异常，确保宿主稳定
        }
      }
      mountNode.replaceChildren();
      mountNode.remove();
    };

    const handleMountError = (err: unknown): void => {
      if (!cancelled) {
        const msg = err instanceof Error ? err.message : String(err);
        setMounting(false);
        setMountError(msg);
        mountNode.replaceChildren();
      }
    };

    try {
      const ctx = createContextRef.current();
      const result = mount(mountNode, ctx);
      if (isPromiseLike<void | CleanupFn>(result)) {
        setMounting(true);
        void Promise.resolve(result).then(
          (maybeCleanup) => {
            const resolvedCleanup =
              typeof maybeCleanup === "function" ? maybeCleanup : undefined;
            if (cancelled) {
              finalizeCleanup(resolvedCleanup);
            } else {
              cleanupFn = resolvedCleanup;
              setMounting(false);
            }
          },
          (err: unknown) => {
            handleMountError(err);
          },
        );
      } else {
        setMounting(false);
        if (typeof result === "function") {
          cleanupFn = result;
        }
      }
    } catch (err) {
      handleMountError(err);
    }

    return () => {
      cancelled = true;
      const fn = cleanupFn;
      cleanupFn = undefined;
      finalizeCleanup(fn);
    };
  }, [mountKey, mount, retryNonce]);

  const hostClass = className
    ? `plugin-mount-host plugin-mount-variant-${variant} ${className}`
    : `plugin-mount-host plugin-mount-variant-${variant}`;

  return (
    <div className={hostClass} data-mounting={mounting ? "true" : undefined}>
      {mountError ? (
        <div className="plugin-mount-error" role="alert">
          <div className="plugin-mount-error-head">
            <span>无法加载「{title}」视图，请重试或检查插件状态。</span>
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              onClick={() => {
                setMountError(null);
                setRetryNonce((n) => n + 1);
              }}
            >
              重试
            </button>
          </div>
          <details className="error-details">
            <summary>查看技术详情</summary>
            <pre className="error-details-code mono">{mountError}</pre>
          </details>
        </div>
      ) : null}
      {!mountError && mounting ? <MountSkeleton variant={variant} title={title} /> : null}
      <div
        ref={containerRef}
        className="plugin-mount-surface"
        data-pinea-plugin-surface=""
        data-plugin-mount={mountKey}
        hidden={Boolean(mountError)}
      />
    </div>
  );
}
