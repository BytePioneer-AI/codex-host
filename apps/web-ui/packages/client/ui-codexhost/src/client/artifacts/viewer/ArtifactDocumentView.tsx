/** Document viewer surface: Markdown reader with TOC, DiffBlock comparison, and editor bridge. */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ArtifactDiffResult } from "@codexhost/shared-contracts/artifacts";
import {
  BottomSheet,
  DiffBlock,
  MarkdownText,
  Skeleton,
  type DiffHunk,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  collectRenderedMarkdownHeadings,
  MarkdownToc,
  type MarkdownHeading,
} from "@deepseek-ai/dsh-client-ui-sidebar-documentpreview/markdown-toc";
import type { ArtifactViewerMode } from "../artifacts-store.ts";
import { buildArtifactDiffLabels, buildArtifactMarkdownLabels } from "../artifact-format.ts";
import type { ArtifactsTranslate } from "../locales.ts";
import { ArtifactDocumentEditor, type ConflictState } from "./ArtifactDocumentEditor.tsx";
import type { ViewerLayoutTier } from "./ArtifactViewerBar.tsx";
import css from "./ArtifactDocumentView.module.css";

export type { ConflictState };

export interface ArtifactDocumentViewProps {
  readonly mode: ArtifactViewerMode;
  readonly layoutTier: ViewerLayoutTier;
  readonly canSplitEdit: boolean;
  readonly content: string;
  readonly entryPath: string;
  readonly headings: readonly MarkdownHeading[];
  readonly anchor?: string | undefined;
  readonly anchorSeq: number;
  readonly outlineOpen: boolean;
  readonly onCloseOutline: () => void;
  readonly diff: ArtifactDiffResult | null;
  readonly diffLoading: boolean;
  readonly compareFromVersion: number;
  readonly compareToVersion: number;
  readonly draft: string;
  readonly isDirty: boolean;
  readonly saving: boolean;
  readonly conflict: ConflictState | null;
  readonly onDraftChange: (next: string) => void;
  readonly onSave: (overrideBaseVersion?: number) => void;
  readonly onCancelEdit: () => void;
  readonly onNotify: (message: string, tone?: "success") => void;
  readonly t: ArtifactsTranslate;
}

export function ArtifactDocumentView({
  mode,
  layoutTier,
  canSplitEdit,
  content,
  entryPath,
  headings,
  anchor,
  anchorSeq,
  outlineOpen,
  onCloseOutline,
  diff,
  diffLoading,
  compareFromVersion,
  compareToVersion,
  draft,
  isDirty,
  saving,
  conflict,
  onDraftChange,
  onSave,
  onCancelEdit,
  onNotify,
  t,
}: ArtifactDocumentViewProps): ReactNode {
  const scrollportRef = useRef<HTMLDivElement | null>(null);
  const scrollFrameRef = useRef<number | null>(null);
  const [activeHeadingIndex, setActiveHeadingIndex] = useState(0);

  const markdownLabels = useMemo(() => buildArtifactMarkdownLabels(t), [t]);
  const diffLabels = useMemo(() => buildArtifactDiffLabels(t), [t]);

  const syncActiveHeading = useCallback(() => {
    const scroller = scrollportRef.current;
    if (scroller === null || headings.length < 2) return;
    const elements = collectRenderedMarkdownHeadings(scroller);
    if (elements.length === 0) return;
    const scrollerTop = scroller.getBoundingClientRect().top;
    let active = 0;
    for (let i = 0; i < elements.length; i += 1) {
      const el = elements[i]!;
      if (el.getBoundingClientRect().top - scrollerTop <= 48) active = i;
      else break;
    }
    setActiveHeadingIndex((prev) => (prev === active ? prev : active));
  }, [headings.length]);

  const handleReadScroll = useCallback(() => {
    if (scrollFrameRef.current !== null) return;
    scrollFrameRef.current = requestAnimationFrame(() => {
      scrollFrameRef.current = null;
      syncActiveHeading();
    });
  }, [syncActiveHeading]);

  useEffect(
    () => () => {
      if (scrollFrameRef.current !== null) cancelAnimationFrame(scrollFrameRef.current);
    },
    [],
  );

  const scrollToHeadingIndex = useCallback((index: number, behavior: ScrollBehavior = "smooth") => {
    const scroller = scrollportRef.current;
    if (scroller === null) return;
    const elements = collectRenderedMarkdownHeadings(scroller);
    const targetEl = elements[index];
    if (targetEl === undefined) return;
    const scrollerRect = scroller.getBoundingClientRect();
    const targetRect = targetEl.getBoundingClientRect();
    const top = Math.max(0, scroller.scrollTop + targetRect.top - scrollerRect.top - 16);
    scroller.scrollTo({ top, behavior });
    setActiveHeadingIndex(index);
  }, []);

  useEffect(() => {
    if (mode !== "read" || !anchor || headings.length === 0) return;
    const needle = anchor.trim().toLowerCase();
    const match = headings.find(
      (item) => item.id.toLowerCase() === needle || item.text.toLowerCase() === needle,
    );
    if (match === undefined) return;
    const frame = requestAnimationFrame(() => {
      scrollToHeadingIndex(match.index, "smooth");
    });
    return () => cancelAnimationFrame(frame);
  }, [anchor, anchorSeq, headings, mode, scrollToHeadingIndex]);

  const tocTranslate = useCallback(
    (key: string): string => {
      switch (key) {
        case "toc.title":
          return t("toc.title");
        case "toc.close":
          return t("toc.close");
        case "toc.searchPlaceholder":
          return t("toc.searchPlaceholder");
        case "toc.clearSearch":
          return t("toc.clearSearch");
        case "toc.empty":
          return t("toc.empty");
        default:
          return key;
      }
    },
    [t],
  );

  const diffHunks = useMemo<DiffHunk[]>(() => {
    if (diff === null) return [];
    return diff.files
      .filter((file) => !file.binary)
      .map((file) => ({
        path: file.path,
        oldText: file.oldText ?? null,
        newText: file.newText ?? "",
        stats: { added: file.additions, removed: file.deletions },
      }));
  }, [diff]);

  const diffTotalsCount = useMemo(() => {
    if (diff === null) return { added: 0, removed: 0 };
    return diff.files.reduce(
      (acc, file) => ({
        added: acc.added + file.additions,
        removed: acc.removed + file.deletions,
      }),
      { added: 0, removed: 0 },
    );
  }, [diff]);

  if (mode === "compare") {
    if (compareToVersion <= 1 || compareFromVersion === compareToVersion) {
      return (
        <div className={css.stage}>
          <div className={css.emptyState}>{t("diff.noPrevious")}</div>
        </div>
      );
    }
    return (
      <div className={css.stage}>
        <div className={css.comparePane} data-artifact-compare-view="">
          <div className={css.compareBar}>
            <span>
              {t("diff.compareLabel", { from: compareFromVersion, to: compareToVersion })}
            </span>
            {diff !== null && (
              <span className={css.compareStats}>
                <span className={css.addedStat}>+{diffTotalsCount.added}</span>
                <span className={css.removedStat}>-{diffTotalsCount.removed}</span>
              </span>
            )}
          </div>
          {diffLoading ? (
            <div className={css.emptyState}>
              <Skeleton height={22} />
              <Skeleton height={120} />
            </div>
          ) : diffHunks.length === 0 ? (
            <div className={css.emptyState}>
              {t("diff.empty", { from: compareFromVersion, to: compareToVersion })}
            </div>
          ) : (
            <DiffBlock diffs={diffHunks} labels={diffLabels} maxLines={400} />
          )}
        </div>
      </div>
    );
  }

  if (mode === "edit") {
    return (
      <ArtifactDocumentEditor
        entryPath={entryPath}
        canSplitEdit={canSplitEdit}
        draft={draft}
        isDirty={isDirty}
        saving={saving}
        conflict={conflict}
        markdownLabels={markdownLabels}
        diffLabels={diffLabels}
        onDraftChange={onDraftChange}
        onSave={onSave}
        onCancelEdit={onCancelEdit}
        onNotify={onNotify}
        t={t}
      />
    );
  }

  const showDockedToc = layoutTier === "wide" && outlineOpen && headings.length >= 2;
  const showOverlayToc = layoutTier === "medium" && outlineOpen && headings.length >= 2;
  const showSheetToc = layoutTier === "narrow" && outlineOpen && headings.length >= 2;

  return (
    <div className={css.stage}>
      {(showDockedToc || showOverlayToc) && (
        <MarkdownToc
          headings={headings}
          activeIndex={activeHeadingIndex}
          mode={showDockedToc ? "docked" : "overlay"}
          onSelect={(heading) => scrollToHeadingIndex(heading.index, "smooth")}
          onClose={onCloseOutline}
          t={tocTranslate as never}
        />
      )}

      <div
        ref={scrollportRef}
        className={css.readPane}
        onScroll={handleReadScroll}
        data-artifact-read-view=""
      >
        <div className={css.paper} data-document-markdown="">
          <MarkdownText text={content} streaming={false} labels={markdownLabels} />
        </div>
      </div>

      {showSheetToc && (
        <BottomSheet open title={t("toc.title")} onClose={onCloseOutline} dataSheet="artifact-toc">
          <MarkdownToc
            headings={headings}
            activeIndex={activeHeadingIndex}
            mode="docked"
            onSelect={(heading) => {
              scrollToHeadingIndex(heading.index, "smooth");
              onCloseOutline();
            }}
            onClose={onCloseOutline}
            t={tocTranslate as never}
          />
        </BottomSheet>
      )}
    </div>
  );
}
