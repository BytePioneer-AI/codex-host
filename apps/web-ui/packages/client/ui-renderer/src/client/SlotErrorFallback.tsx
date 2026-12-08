/// <reference path="../css-modules.d.ts" />
import type { ReactNode } from "react";
import type { LocaleFace } from "@deepseek-ai/dsh-client-ui-slots";
import css from "./SlotErrorFallback.module.css";

interface SlotErrorFallbackCardProps {
  readonly slotKey: string;
  readonly locale?: LocaleFace | undefined;
  readonly onReload?: (() => void) | undefined;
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

/**
 * Restrained recovery card shown when a primary view slot crashes during render.
 * Offers a single reload action so desktop shell users can reset without guessing
 * between component retry and full page reload.
 */
export function SlotErrorFallbackCard({
  slotKey,
  locale,
  onReload,
}: SlotErrorFallbackCardProps): ReactNode {
  const title = resolveCommonCopy(
    locale,
    "slot.viewErrorTitle",
    "View failed to load",
    "视图加载异常",
  );
  const description = resolveCommonCopy(
    locale,
    "slot.viewErrorDescription",
    "This conversation could not be displayed. Reload to recover.",
    "当前会话暂时无法显示，请刷新恢复。",
  );
  const reloadLabel = resolveCommonCopy(locale, "reload", "Reload", "刷新");

  return (
    <div className={css.container} data-slot-error={slotKey} role="alert">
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
          <button
            type="button"
            className={`${css.button} ${css.primary}`}
            data-slot-error-action="reload"
            onClick={onReload ?? reloadCurrentPage}
          >
            {reloadLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
