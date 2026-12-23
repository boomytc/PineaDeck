import { useEffect, useMemo, useState } from "react";

import { validateExternalWebUrl } from "../plugins/registry";
import { ArrowLeftIcon, ExternalLinkIcon } from "./Icons";

export interface ExternalWebPanelProps {
  title: string;
  url: string;
  onBack?: () => void;
  onOpenSettings?: () => void;
}

/**
 * 外部 Web 面板沙箱嵌入组件：
 * 严格限定仅允许本机回环 `http://127.0.0.1` / `localhost` / `[::1]` 地址，
 * 作为「插件」子视图展示，加载完成前展示单阶段骨架占位。
 */
export function ExternalWebPanel({
  title,
  url,
  onBack,
  onOpenSettings,
}: ExternalWebPanelProps) {
  const validation = useMemo(() => {
    try {
      return { safeUrl: validateExternalWebUrl(url), error: null };
    } catch (err) {
      return {
        safeUrl: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }, [url]);

  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    setLoaded(false);
  }, [validation.safeUrl]);

  if (validation.error || !validation.safeUrl) {
    return (
      <div className="notice-bar notice-danger" role="alert">
        <span>已拦截不安全的外部面板地址：{validation.error}</span>
      </div>
    );
  }

  const safeUrl = validation.safeUrl;

  return (
    <section className="external-web-wrap" aria-label={title}>
      <header className="subview-header">
        <div className="subview-header-left">
          {onBack ? (
            <button type="button" className="subview-back-btn" onClick={onBack}>
              <ArrowLeftIcon width={15} height={15} />
              <span>返回插件列表</span>
            </button>
          ) : null}
          <h1 className="subview-title">{title}</h1>
        </div>
        <div className="view-actions">
          {onOpenSettings ? (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={onOpenSettings}
            >
              插件设置
            </button>
          ) : null}
          <a
            className="btn btn-secondary btn-sm"
            href={safeUrl}
            target="_blank"
            rel="noopener noreferrer"
            title={`在浏览器中打开 ${safeUrl}`}
          >
            <ExternalLinkIcon />
            <span>在浏览器中打开</span>
          </a>
        </div>
      </header>

      <div className="external-web-stage">
        {!loaded ? (
          <div
            className="external-web-skeleton"
            aria-busy="true"
            aria-label={`正在加载 ${title}`}
          >
            <div className="skeleton-block skeleton-block-fill" />
          </div>
        ) : null}

        <iframe
          title={title}
          src={safeUrl}
          className={`external-web-frame${loaded ? " is-loaded" : ""}`}
          sandbox="allow-scripts allow-same-origin allow-forms"
          referrerPolicy="no-referrer"
          onLoad={() => setLoaded(true)}
        />
      </div>
    </section>
  );
}
