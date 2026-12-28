/** Compact floating search bar for opened files (preview, diff, and inline edit). */
import type { KeyboardEvent, ReactNode, RefObject } from "react";
import clsx from "clsx";
import {
  IconChevronDownOutlineRegular,
  IconChevronUpOutlineRegular,
  IconCloseOutlineRegular,
  IconSearchOutlineRegular,
  Tooltip,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { SidebarDocumentPreviewKey } from "./locales.ts";
import css from "./DocumentFindBar.module.css";

type SidebarTranslate = (
  key: SidebarDocumentPreviewKey,
  params?: Record<string, unknown>,
) => string;

export interface DocumentFindBarProps {
  readonly query: string;
  readonly matchCase: boolean;
  readonly matchCount: number;
  readonly activeIndex: number;
  readonly truncated?: boolean;
  readonly partialContent?: boolean;
  readonly onLoadMore?: (() => void) | undefined;
  readonly inputRef: RefObject<HTMLInputElement | null>;
  readonly onQueryChange: (query: string) => void;
  readonly onToggleMatchCase: () => void;
  readonly onNext: () => void;
  readonly onPrev: () => void;
  readonly onClose: () => void;
  readonly t: SidebarTranslate;
}

export function DocumentFindBar({
  query,
  matchCase,
  matchCount,
  activeIndex,
  truncated = false,
  partialContent = false,
  onLoadMore,
  inputRef,
  onQueryChange,
  onToggleMatchCase,
  onNext,
  onPrev,
  onClose,
  t,
}: DocumentFindBarProps): ReactNode {
  const hasQuery = query.length > 0;
  const noMatches = hasQuery && matchCount === 0;
  const countLabel = !hasQuery
    ? ""
    : matchCount === 0
      ? t("find.noResults")
      : `${activeIndex + 1} / ${truncated ? `${matchCount}+` : matchCount}`;

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      if (matchCount === 0) return;
      if (event.shiftKey) onPrev();
      else onNext();
    }
  };

  return (
    <div className={css.bar} role="search" aria-label={t("find.ariaLabel")} data-document-find-bar>
      <div className={css.row}>
        <div className={css.inputWrap}>
          <IconSearchOutlineRegular size={14} className={css.searchIcon} />
          <input
            ref={inputRef}
            type="text"
            className={css.input}
            value={query}
            placeholder={t("find.placeholder")}
            aria-label={t("find.ariaLabel")}
            data-document-find-input
            onChange={(event) => onQueryChange(event.target.value)}
            onKeyDown={handleKeyDown}
          />
          {hasQuery && (
            <span
              className={clsx(css.count, noMatches && css.countEmpty)}
              aria-live="polite"
              data-document-find-count
            >
              {countLabel}
            </span>
          )}
        </div>
        <div className={css.controls}>
          <Tooltip label={t("find.matchCase")} side="bottom" delayMs={400}>
            <button
              type="button"
              className={css.caseButton}
              aria-label={t("find.matchCase")}
              aria-pressed={matchCase}
              data-document-find-case
              onClick={onToggleMatchCase}
            >
              Aa
            </button>
          </Tooltip>
          <Tooltip label={t("find.previous")} side="bottom" delayMs={400}>
            <button
              type="button"
              className={css.iconButton}
              aria-label={t("find.previous")}
              disabled={matchCount === 0}
              data-document-find-prev
              onClick={onPrev}
            >
              <IconChevronUpOutlineRegular size={14} />
            </button>
          </Tooltip>
          <Tooltip label={t("find.next")} side="bottom" delayMs={400}>
            <button
              type="button"
              className={css.iconButton}
              aria-label={t("find.next")}
              disabled={matchCount === 0}
              data-document-find-next
              onClick={onNext}
            >
              <IconChevronDownOutlineRegular size={14} />
            </button>
          </Tooltip>
          <Tooltip label={t("find.close")} side="bottom" delayMs={400}>
            <button
              type="button"
              className={css.iconButton}
              aria-label={t("find.close")}
              data-document-find-close
              onClick={onClose}
            >
              <IconCloseOutlineRegular size={14} />
            </button>
          </Tooltip>
        </div>
      </div>
      {partialContent && hasQuery && (
        <div className={css.partialNote} data-document-find-partial>
          <span>{t("find.partialHint")}</span>
          {onLoadMore !== undefined && (
            <button type="button" className={css.loadMoreAction} onClick={onLoadMore}>
              {t("loadMore")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
