/** Document viewer surface: full-bleed centered paper with floating TOC, DiffBlock, and editor bridge. */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import type {
  ArtifactCommentAnchor,
  ArtifactDiffResult,
} from "@codexhost/shared-contracts/artifacts";
import {
  BottomSheet,
  DiffBlock,
  MarkdownText,
  SelectionActions,
  Skeleton,
  selectionAnswerClassName,
  usePresenceExit,
  type DiffHunk,
  type SelectionActionsLabels,
  type SelectionAnnotationDraft,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  collectRenderedMarkdownHeadings,
  type MarkdownHeading,
} from "@deepseek-ai/dsh-client-ui-sidebar-documentpreview/markdown-toc";
import type { ArtifactViewerMode } from "../artifacts-store.ts";
import { buildArtifactDiffLabels, buildArtifactMarkdownLabels } from "../artifact-format.ts";
import type { ArtifactsTranslate } from "../locales.ts";
import { ArtifactDocumentEditor, type ConflictState } from "./ArtifactDocumentEditor.tsx";
import { ArtifactOutlineCard } from "./ArtifactOutlineCard.tsx";
import type { ViewerLayoutTier } from "./ArtifactViewerBar.tsx";
import css from "./ArtifactDocumentView.module.css";

export type { ConflictState };

export interface ArtifactDocumentViewProps {
  readonly mode: ArtifactViewerMode;
  readonly layoutTier: ViewerLayoutTier;
  readonly containerWidth: number;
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
  readonly isDeleted?: boolean | undefined;
  readonly onCreateTextComment?:
    ((anchor: ArtifactCommentAnchor, body: string) => Promise<void>) | undefined;
  readonly t: ArtifactsTranslate;
}

export function ArtifactDocumentView({
  mode,
  layoutTier,
  containerWidth,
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
  isDeleted = false,
  onCreateTextComment,
  t,
}: ArtifactDocumentViewProps): ReactNode {
  const scrollportRef = useRef<HTMLDivElement | null>(null);
  const scrollFrameRef = useRef<number | null>(null);
  const [activeHeadingIndex, setActiveHeadingIndex] = useState(0);

  const markdownLabels = useMemo(() => buildArtifactMarkdownLabels(t), [t]);
  const diffLabels = useMemo(() => buildArtifactDiffLabels(t), [t]);
  const selectionLabels = useMemo<SelectionActionsLabels>(
    () => ({
      addToChat: t("annotations.addDraft"),
      comment: t("annotations.commentSelection"),
      placeholder: t("annotations.placeholder"),
      submit: t("annotations.addDraft"),
      cancel: t("action.cancel"),
      noteLabel: t("annotations.commentSelection"),
    }),
    [t],
  );

  const handleSelectionAdd = useCallback(
    (selected: SelectionAnnotationDraft): boolean => {
      if (onCreateTextComment === undefined || isDeleted) return false;
      const quote = selected.text.trim();
      if (quote.length === 0) return false;
      const body = selected.annotation?.trim() || quote;
      const headingSlug = headings[activeHeadingIndex]?.id;
      const anchorPayload: ArtifactCommentAnchor = {
        kind: "document_text",
        filePath: entryPath,
        quote: quote.slice(0, 320),
        ...(headingSlug !== undefined ? { headingSlug } : {}),
      };
      void onCreateTextComment(anchorPayload, body);
      return true;
    },
    [activeHeadingIndex, entryPath, headings, isDeleted, onCreateTextComment],
  );

  const syncActiveHeading = useCallback(() => {
    const scroller = scrollportRef.current;
    if (scroller === null || headings.length < 2) return;
    const elements = collectRenderedMarkdownHeadings(scroller);
    if (elements.length === 0) return;
    const scrollerTop = scroller.getBoundingClientRect().top;
    let active = 0;
    for (let i = 0; i < elements.length; i += 1) {
      const el = elements[i]!;
      if (el.getBoundingClientRect().top - scrollerTop <= 56) active = i;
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
    const top = Math.max(0, scroller.scrollTop + targetRect.top - scrollerRect.top - 24);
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
          <div className={css.compareInner}>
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

  const showFloatingToc = layoutTier === "wide" && outlineOpen && headings.length >= 2;
  const showPopoverToc = layoutTier === "medium" && outlineOpen && headings.length >= 2;
  const showSheetToc = layoutTier === "narrow" && outlineOpen && headings.length >= 2;
  const tocOpen = showFloatingToc || showPopoverToc;
  const tocPresence = usePresenceExit(tocOpen, 150);
  const lastTocModeRef = useRef<"floating" | "popover">(showFloatingToc ? "floating" : "popover");
  if (tocOpen) lastTocModeRef.current = showFloatingToc ? "floating" : "popover";

  return (
    <div className={css.stage}>
      {tocPresence.mounted && (
        <ArtifactOutlineCard
          headings={headings}
          activeIndex={activeHeadingIndex}
          mode={lastTocModeRef.current}
          leaving={tocPresence.leaving}
          onSelect={(heading) => scrollToHeadingIndex(heading.index, "smooth")}
          onClose={onCloseOutline}
          t={t}
        />
      )}

      <div
        ref={scrollportRef}
        className={css.readPane}
        onScroll={handleReadScroll}
        data-artifact-read-view=""
      >
        <div
          className={clsx(css.paper, selectionAnswerClassName)}
          data-document-markdown=""
          data-selection-answer=""
        >
          <MarkdownText text={content} streaming={false} labels={markdownLabels} />
        </div>
      </div>

      {!isDeleted && onCreateTextComment !== undefined && (
        <SelectionActions
          portalZIndex={90}
          labels={selectionLabels}
          canAdd={() => false}
          onAdd={handleSelectionAdd}
          container={scrollportRef}
        />
      )}

      {layoutTier === "narrow" && (
        <BottomSheet
          open={showSheetToc}
          title={t("toc.title")}
          onClose={onCloseOutline}
          dataSheet="artifact-toc"
        >
          <ArtifactOutlineCard
            headings={headings}
            activeIndex={activeHeadingIndex}
            mode="sheet"
            onSelect={(heading) => scrollToHeadingIndex(heading.index, "smooth")}
            onClose={onCloseOutline}
            t={t}
          />
        </BottomSheet>
      )}
    </div>
  );
}
