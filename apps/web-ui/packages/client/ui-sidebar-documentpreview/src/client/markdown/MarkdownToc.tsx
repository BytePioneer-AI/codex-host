/** Collapsible Markdown Table of Contents panel with filtering and active-section sync. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, ReactNode, RefObject } from "react";
import clsx from "clsx";
import {
  IconCloseOutlineRegular,
  IconSearchOutlineRegular,
  useDismissOnOutsidePointer,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { SidebarDocumentPreviewKey } from "../locales.ts";
import { filterMarkdownHeadings, type MarkdownHeading } from "./markdown-toc.ts";
import css from "./MarkdownToc.module.css";

type Translate = (key: SidebarDocumentPreviewKey, params?: Record<string, unknown>) => string;

export interface MarkdownTocProps {
  readonly headings: readonly MarkdownHeading[];
  readonly activeIndex: number;
  readonly mode: "docked" | "overlay";
  readonly triggerRef?: RefObject<HTMLElement | null>;
  readonly onSelect: (heading: MarkdownHeading) => void;
  readonly onClose: () => void;
  readonly t: Translate;
}

export function MarkdownToc({
  headings,
  activeIndex,
  mode,
  triggerRef,
  onSelect,
  onClose,
  t,
}: MarkdownTocProps): ReactNode {
  const [query, setQuery] = useState("");
  const panelRef = useRef<HTMLElement | null>(null);
  const fallbackTriggerRef = useRef<HTMLElement | null>(null);
  const activeItemRef = useRef<HTMLButtonElement | null>(null);

  const handleDismiss = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen) onClose();
    },
    [onClose],
  );

  useDismissOnOutsidePointer(
    triggerRef ?? fallbackTriggerRef,
    mode === "overlay",
    handleDismiss,
    panelRef,
  );

  useEffect(() => {
    if (mode !== "overlay") return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [mode, onClose]);

  useEffect(() => {
    activeItemRef.current?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  const minDepth = useMemo(
    () =>
      headings.length === 0
        ? 1
        : headings.reduce((min, item) => (item.depth < min ? item.depth : min), headings[0]!.depth),
    [headings],
  );
  const filtered = useMemo(() => filterMarkdownHeadings(headings, query), [headings, query]);

  return (
    <aside
      ref={panelRef}
      className={clsx(css.panel, mode === "docked" ? css.docked : css.overlay)}
      aria-label={t("toc.title")}
      data-markdown-toc={mode}
    >
      <div className={css.header}>
        <div className={css.titleRow}>
          <h3 className={css.title}>{t("toc.title")}</h3>
          <span className={css.count}>{headings.length}</span>
        </div>
        <button
          type="button"
          className={css.close}
          aria-label={t("toc.close")}
          onClick={onClose}
          data-markdown-toc-close
        >
          <IconCloseOutlineRegular size={13} />
        </button>
      </div>
      <div className={css.searchWrap}>
        <IconSearchOutlineRegular size={13} className={css.searchIcon} />
        <input
          type="text"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={t("toc.searchPlaceholder")}
          aria-label={t("toc.searchPlaceholder")}
          className={css.searchInput}
          data-markdown-toc-search
        />
        {query.length > 0 && (
          <button
            type="button"
            className={css.searchClear}
            aria-label={t("toc.clearSearch")}
            onClick={() => setQuery("")}
          >
            <IconCloseOutlineRegular size={11} />
          </button>
        )}
      </div>
      {filtered.length === 0 ? (
        <p className={css.empty}>{t("toc.empty")}</p>
      ) : (
        <ul className={css.list} role="list">
          {filtered.map((heading) => {
            const active = heading.index === activeIndex;
            const indent = Math.min(4, Math.max(0, heading.depth - minDepth));
            return (
              <li key={heading.id}>
                <button
                  ref={active ? activeItemRef : undefined}
                  type="button"
                  className={clsx(css.item, active && css.itemActive)}
                  style={{ "--toc-indent": indent } as CSSProperties}
                  data-toc-depth={heading.depth}
                  data-toc-heading-index={heading.index}
                  aria-current={active ? "location" : undefined}
                  title={heading.text}
                  onClick={() => {
                    onSelect(heading);
                    if (mode === "overlay") onClose();
                  }}
                >
                  <span className={css.itemText}>{heading.text}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </aside>
  );
}
