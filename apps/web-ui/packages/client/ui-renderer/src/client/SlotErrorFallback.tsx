/// <reference path="../css-modules.d.ts" />
import { useState, type ReactNode } from "react";
import type { LocaleFace } from "@deepseek-ai/dsh-client-ui-slots";
import css from "./SlotErrorFallback.module.css";

interface SlotErrorFallbackCardProps {
  readonly slotKey: string;
  readonly locale?: LocaleFace | undefined;
  readonly onReload?: (() => void) | undefined;
  readonly onRetry?: (() => void) | undefined;
  readonly errorDetails?: string | undefined;
}

function resolveCommonCopy(
  locale: LocaleFace | undefined,
  key: string,
  fallbackEn: string,
  fallbackZh: string,
): string {
  if (locale !== undefined) {
    try {
      const value = locale.bind("common")(key);
      if (value !== key && value.trim() !== "") return value;
    } catch {
      // Fall back to safe static copy when the locale bridge itself throws.
    }
  }
  const language = typeof navigator !== "undefined" ? navigator.language.toLowerCase() : "";
  return language.startsWith("zh") ? fallbackZh : fallbackEn;
}

function reloadCurrentPage(): void {
  if (typeof window !== "undefined") {
    window.location.reload();
  }
}

async function copyErrorDetails(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to execCommand fallback for restricted WebView contexts.
  }
  if (typeof document === "undefined") return false;
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand("copy");
    textarea.remove();
    return ok;
  } catch {
    return false;
  }
}

/**
 * Restrained recovery card shown when a primary view or sidebar slot crashes during render.
 * Supports in-place retry, page reload, and copying the captured diagnostic stack trace.
 */
export function SlotErrorFallbackCard({
  slotKey,
  locale,
  onReload,
  onRetry,
  errorDetails,
}: SlotErrorFallbackCardProps): ReactNode {
  const [copied, setCopied] = useState(false);
  const compact = slotKey === "sidebar.workspaces";
  const title = resolveCommonCopy(
    locale,
    "slot.viewErrorTitle",
    "View failed to load",
    "视图加载异常",
  );
  const description = compact
    ? resolveCommonCopy(
        locale,
        "slot.sidebarErrorDescription",
        "Session list could not be displayed. Retry or reload to recover.",
        "会话列表暂时无法显示，可重试或刷新恢复。",
      )
    : resolveCommonCopy(
        locale,
        "slot.viewErrorDescription",
        "This conversation could not be displayed. Reload to recover.",
        "当前会话暂时无法显示，请刷新恢复。",
      );
  const retryLabel = resolveCommonCopy(locale, "retry", "Retry", "重试");
  const reloadLabel = resolveCommonCopy(locale, "reload", "Reload", "刷新");
  const copyLabel = resolveCommonCopy(locale, "slot.copyError", "Copy error", "复制错误");
  const copiedLabel = resolveCommonCopy(locale, "copied", "Copied", "复制成功");

  const handleCopy = (): void => {
    if (!errorDetails) return;
    void copyErrorDetails(errorDetails).then((ok) => {
      if (!ok) return;
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    });
  };

  return (
    <div
      className={compact ? `${css.container} ${css.compact}` : css.container}
      data-slot-error={slotKey}
      role="alert"
    >
      <div className={css.card}>
        <div className={css.header}>
          <span className={css.iconBadge} aria-hidden="true">
            <svg
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <circle cx="12" cy="12" r="9.25" />
              <line x1="12" y1="8" x2="12" y2="12.5" />
              <circle cx="12" cy="16" r="0.75" fill="currentColor" stroke="none" />
            </svg>
          </span>
          <div className={css.copy}>
            <h3 className={css.title}>{title}</h3>
            <p className={css.description}>{description}</p>
          </div>
        </div>
        <div className={css.actions}>
          {onRetry !== undefined && (
            <button
              type="button"
              className={`${css.button} ${css.primary}`}
              data-slot-error-action="retry"
              onClick={onRetry}
            >
              {retryLabel}
            </button>
          )}
          <button
            type="button"
            className={`${css.button} ${onRetry !== undefined ? css.secondary : css.primary}`}
            data-slot-error-action="reload"
            onClick={onReload ?? reloadCurrentPage}
          >
            {reloadLabel}
          </button>
          {errorDetails && (
            <button
              type="button"
              className={`${css.button} ${css.secondary}`}
              data-slot-error-action="copy-error"
              onClick={handleCopy}
            >
              {copied ? copiedLabel : copyLabel}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
