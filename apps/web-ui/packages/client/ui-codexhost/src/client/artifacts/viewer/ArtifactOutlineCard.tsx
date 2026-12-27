/** Floating rounded Table of Contents card for the full-bleed Artifact document stage. */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import clsx from "clsx";
import { Cancel01Icon } from "@hugeicons/core-free-icons";
import {
  Button,
  SearchField,
  SlidingListHighlight,
  UiIcon,
  useDismissOnOutsidePointer,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  filterMarkdownHeadings,
  type MarkdownHeading,
} from "@deepseek-ai/dsh-client-ui-sidebar-documentpreview/markdown-toc";
import type { ArtifactsTranslate } from "../locales.ts";
import css from "./ArtifactOutlineCard.module.css";

export interface ArtifactOutlineCardProps {
  readonly headings: readonly MarkdownHeading[];
  readonly activeIndex: number;
  readonly mode: "floating" | "popover" | "sheet";
  readonly leaving?: boolean | undefined;
  readonly onSelect: (heading: MarkdownHeading) => void;
  readonly onClose: () => void;
  readonly t: ArtifactsTranslate;
}

export function ArtifactOutlineCard({
  headings,
  activeIndex,
  mode,
  leaving = false,
  onSelect,
  onClose,
  t,
}: ArtifactOutlineCardProps): ReactNode {
  const [query, setQuery] = useState("");
  const cardRef = useRef<HTMLElement | null>(null);
  const anchorRef = useRef<HTMLElement | null>(null);
  const activeItemRef = useRef<HTMLButtonElement | null>(null);

  const handleDismiss = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen) onClose();
    },
    [onClose],
  );

  useDismissOnOutsidePointer(anchorRef, mode === "popover" && !leaving, handleDismiss, cardRef);

  useEffect(() => {
    setQuery("");
  }, [headings]);

  useEffect(() => {
    if (mode !== "popover") return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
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
  const showSearch = headings.length >= 6;

  return (
    <aside
      ref={cardRef}
      className={clsx(css.card, mode === "popover" && css.popover, mode === "sheet" && css.sheet)}
      aria-label={t("toc.title")}
      data-artifact-outline={mode}
      data-leaving={leaving ? "true" : undefined}
      inert={leaving || undefined}
    >
      {mode !== "sheet" && (
        <div className={css.header}>
          <h3 className={css.title}>{t("toc.title")}</h3>
          <div className={css.headerRight}>
            <span className={css.count}>{headings.length}</span>
            {mode === "popover" && (
              <Button
                variant="ghost"
                size="sm"
                className={css.closeBtn}
                aria-label={t("toc.close")}
                icon={<UiIcon icon={Cancel01Icon} size={13} />}
                onClick={onClose}
              />
            )}
          </div>
        </div>
      )}

      {showSearch && (
        <div className={css.searchWrap}>
          <SearchField
            value={query}
            onChange={setQuery}
            onClear={() => setQuery("")}
            placeholder={t("toc.searchPlaceholder")}
            clearLabel={t("toc.clearSearch")}
            aria-label={t("toc.searchPlaceholder")}
          />
        </div>
      )}

      {filtered.length === 0 ? (
        <p className={css.empty}>{t("toc.empty")}</p>
      ) : (
        <SlidingListHighlight className={css.list} itemSelector="[data-slide-item]">
          <ul className={css.listInner} role="list">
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
                    data-slide-item=""
                    data-toc-depth={heading.depth}
                    aria-current={active ? "location" : undefined}
                    title={heading.text}
                    onClick={() => {
                      onSelect(heading);
                      if (mode !== "floating") onClose();
                    }}
                  >
                    <span className={css.itemText}>{heading.text}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </SlidingListHighlight>
      )}
    </aside>
  );
}
