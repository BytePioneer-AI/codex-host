/** Docked Table of Contents rail (or mobile sheet) for the Artifact document stage. */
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
  SlidingTabs,
  UiIcon,
  useDismissOnOutsidePointer,
  type SlidingTabOption,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { MarkdownHeading } from "@deepseek-ai/dsh-client-ui-sidebar-documentpreview/markdown-toc";
import type { ArtifactsTranslate } from "../locales.ts";
import {
  filterOutlineHeadings,
  normalizeHeadingSlug,
  type OutlineFilterMode,
} from "./viewer-reading-helpers.ts";
import css from "./ArtifactOutlineCard.module.css";

export interface ArtifactOutlineCardProps {
  readonly headings: readonly MarkdownHeading[];
  readonly activeIndex: number;
  readonly mode: "docked" | "floating" | "popover" | "sheet";
  readonly leaving?: boolean | undefined;
  readonly annotatedHeadingIds?: ReadonlySet<string> | undefined;
  readonly changedHeadingIds?: ReadonlySet<string> | undefined;
  readonly onSelect: (heading: MarkdownHeading) => void;
  readonly onClose: () => void;
  readonly t: ArtifactsTranslate;
}

export function ArtifactOutlineCard({
  headings,
  activeIndex,
  mode,
  leaving = false,
  annotatedHeadingIds,
  changedHeadingIds,
  onSelect,
  onClose,
  t,
}: ArtifactOutlineCardProps): ReactNode {
  const [query, setQuery] = useState("");
  const [filterMode, setFilterMode] = useState<OutlineFilterMode>("all");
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
    setFilterMode("all");
  }, [headings]);

  const annotatedCount = useMemo(() => {
    if (annotatedHeadingIds === undefined || annotatedHeadingIds.size === 0) return 0;
    let count = 0;
    for (const heading of headings) {
      if (annotatedHeadingIds.has(normalizeHeadingSlug(heading.id))) count += 1;
    }
    return count;
  }, [annotatedHeadingIds, headings]);

  const changedCount = useMemo(() => {
    if (changedHeadingIds === undefined || changedHeadingIds.size === 0) return 0;
    let count = 0;
    for (const heading of headings) {
      if (changedHeadingIds.has(normalizeHeadingSlug(heading.id))) count += 1;
    }
    return count;
  }, [changedHeadingIds, headings]);

  useEffect(() => {
    if (
      (filterMode === "annotated" && annotatedCount === 0) ||
      (filterMode === "changed" && changedCount === 0)
    ) {
      setFilterMode("all");
    }
  }, [annotatedCount, changedCount, filterMode]);

  const activeFilterMode: OutlineFilterMode =
    filterMode === "annotated" && annotatedCount > 0
      ? "annotated"
      : filterMode === "changed" && changedCount > 0
        ? "changed"
        : "all";

  const showFilterTabs = annotatedCount > 0 || changedCount > 0;
  const filterOptions = useMemo<readonly SlidingTabOption<OutlineFilterMode>[]>(() => {
    const opts: SlidingTabOption<OutlineFilterMode>[] = [
      { value: "all", label: t("viewer.outlineFilterAll"), count: headings.length },
    ];
    if (changedCount > 0) {
      opts.push({
        value: "changed",
        label: t("viewer.outlineFilterChanged"),
        count: changedCount,
      });
    }
    if (annotatedCount > 0) {
      opts.push({
        value: "annotated",
        label: t("viewer.outlineFilterAnnotated"),
        count: annotatedCount,
      });
    }
    return opts;
  }, [annotatedCount, changedCount, headings.length, t]);

  useEffect(() => {
    if (mode === "sheet" || mode === "docked") return;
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
  const filtered = useMemo(
    () =>
      filterOutlineHeadings(
        headings,
        query,
        activeFilterMode,
        annotatedHeadingIds,
        changedHeadingIds,
      ),
    [activeFilterMode, annotatedHeadingIds, changedHeadingIds, headings, query],
  );
  const showSearch = headings.length >= 3;

  return (
    <aside
      ref={cardRef}
      className={clsx(
        css.card,
        mode === "docked" && css.docked,
        mode === "popover" && css.popover,
        mode === "sheet" && css.sheet,
      )}
      aria-label={t("toc.title")}
      data-artifact-outline={mode}
      data-leaving={leaving ? "true" : undefined}
      inert={leaving || undefined}
    >
      {mode !== "sheet" && (
        <div className={css.header}>
          <div className={css.headerLead}>
            <h3 className={css.title}>{t("toc.title")}</h3>
            <span className={css.count}>{headings.length}</span>
          </div>
          <Button
            variant="ghost"
            size="sm"
            className={css.closeBtn}
            aria-label={t("toc.close")}
            icon={<UiIcon icon={Cancel01Icon} size={13} />}
            onClick={onClose}
          />
        </div>
      )}

      {showFilterTabs && (
        <div className={css.filterWrap} data-artifact-outline-filter="">
          <SlidingTabs
            variant="tray"
            size="sm"
            className={css.filterTabs}
            aria-label={t("toc.title")}
            value={activeFilterMode}
            options={filterOptions}
            onChange={setFilterMode}
          />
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
              const slug = normalizeHeadingSlug(heading.id);
              const hasAnnotation = annotatedHeadingIds?.has(slug) === true;
              const hasChange = changedHeadingIds?.has(slug) === true;
              return (
                <li key={heading.id}>
                  <button
                    ref={active ? activeItemRef : undefined}
                    type="button"
                    className={clsx(css.item, active && css.itemActive)}
                    style={{ "--toc-indent": indent } as CSSProperties}
                    data-slide-item=""
                    data-toc-depth={heading.depth}
                    data-toc-annotated={hasAnnotation ? "true" : undefined}
                    data-toc-changed={hasChange ? "true" : undefined}
                    aria-current={active ? "location" : undefined}
                    title={heading.text}
                    onClick={() => {
                      onSelect(heading);
                      if (mode !== "floating" && mode !== "docked") onClose();
                    }}
                  >
                    <span className={css.itemText}>{heading.text}</span>
                    {(hasChange || hasAnnotation) && (
                      <span className={css.itemDots} aria-hidden="true">
                        {hasChange && <span className={css.changedDot} />}
                        {hasAnnotation && <span className={css.annotatedDot} />}
                      </span>
                    )}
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
