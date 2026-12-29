/** Document viewer surface: docked TOC rail, centered paper, word/line diff compare, and editor bridge. */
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
import {
  Add01Icon,
  ArrowDown01Icon,
  ArrowUp01Icon,
  Remove01Icon,
} from "@hugeicons/core-free-icons";
import type {
  ArtifactAuthorKind,
  ArtifactCommentAnchor,
  ArtifactCommentRecord,
  ArtifactDiffResult,
} from "@codexhost/shared-contracts/artifacts";
import {
  BottomSheet,
  DiffBlock,
  MarkdownText,
  SelectionActions,
  Skeleton,
  SlidingTabs,
  UiIcon,
  selectionAnswerClassName,
  useDismissOnOutsidePointer,
  usePresenceExit,
  type DiffHunk,
  type SelectionActionsLabels,
  type SelectionAnnotationDraft,
  type SlidingTabOption,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  collectRenderedMarkdownHeadings,
  type MarkdownHeading,
} from "@deepseek-ai/dsh-client-ui-sidebar-documentpreview/markdown-toc";
import type { ArtifactAskTarget, ArtifactViewerMode } from "../artifacts-store.ts";
import { buildArtifactDiffLabels, buildArtifactMarkdownLabels } from "../artifact-format.ts";
import type { ArtifactsTranslate } from "../locales.ts";
import { ArtifactAskAgentPill } from "./ArtifactAskAgentPill.tsx";
import { ArtifactDocumentEditor, type ConflictState } from "./ArtifactDocumentEditor.tsx";
import { ArtifactOutlineCard } from "./ArtifactOutlineCard.tsx";
import type { ViewerLayoutTier } from "./ArtifactViewerBar.tsx";
import { ArtifactWordDiffView } from "./ArtifactWordDiffView.tsx";
import { applyDocumentAnnotationHighlights } from "./document-annotation-highlights.ts";
import {
  buildDocumentEditorialMetaItems,
  splitLeadingDocumentHeading,
} from "./document-editorial.ts";
import { applyDocumentReadEnhancements } from "./document-read-enhancements.ts";
import {
  DOCUMENT_ZOOM_DEFAULT,
  DOCUMENT_ZOOM_MAX,
  DOCUMENT_ZOOM_MIN,
  collectAnnotatedHeadingIds,
  normalizeHeadingSlug,
  readStoredDocumentZoom,
  stepDocumentZoomPercent,
  writeStoredDocumentZoom,
} from "./viewer-reading-helpers.ts";
import {
  buildWordDiffParagraphs,
  collectChangedHeadingIds,
  type WordDiffDocument,
} from "./word-diff-helpers.ts";
import css from "./ArtifactDocumentView.module.css";

export type { ConflictState };

type CompareViewMode = "inline" | "lines";

const ZOOM_PILL_MIN_WIDTH = 680;
const HEADING_SCROLL_LOCK_MS = 450;
const BREADCRUMB_SCROLL_THRESHOLD = 72;

function collectCompareHeadingElements(
  scroller: HTMLElement,
  headings: readonly MarkdownHeading[],
  wordDiffDoc: WordDiffDocument | null,
): HTMLElement[] {
  const byAttr = Array.from(scroller.querySelectorAll<HTMLElement>("[data-diff-heading-id]"));
  if (byAttr.length > 0) {
    const byId = new Map<string, HTMLElement>();
    for (const el of byAttr) {
      const rawId = el.getAttribute("data-diff-heading-id");
      if (rawId) {
        const normalized = normalizeHeadingSlug(rawId);
        if (!byId.has(normalized)) byId.set(normalized, el);
      }
    }
    const mapped = headings.map((heading, idx) => {
      const matched = byId.get(normalizeHeadingSlug(heading.id));
      return matched ?? byAttr[idx];
    });
    if (mapped.some((el) => el !== undefined)) {
      return mapped.filter((el): el is HTMLElement => el !== undefined);
    }
    return byAttr;
  }

  const wordDiffRoot = scroller.querySelector<HTMLElement>("[data-artifact-word-diff]");
  if (wordDiffRoot !== null) {
    const semantic = Array.from(
      wordDiffRoot.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6"),
    );
    if (semantic.length > 0) return semantic;

    if (wordDiffDoc !== null) {
      const children = Array.from(wordDiffRoot.children).filter(
        (child): child is HTMLElement => child instanceof HTMLElement,
      );
      if (children.length === wordDiffDoc.paragraphs.length) {
        const activeHeadings: HTMLElement[] = [];
        for (let i = 0; i < wordDiffDoc.paragraphs.length; i += 1) {
          const para = wordDiffDoc.paragraphs[i]!;
          if (para.blockKind === "heading" && para.status !== "removed") {
            const el = children[i];
            if (el !== undefined) activeHeadings.push(el);
          }
        }
        if (activeHeadings.length > 0) return activeHeadings;
      }
    }
  }

  return Array.from(scroller.querySelectorAll<HTMLElement>("h1, h2, h3, h4"));
}

export interface ArtifactDocumentViewProps {
  readonly artifactId?: string | undefined;
  readonly hostId?: string | undefined;
  readonly mode: ArtifactViewerMode;
  readonly layoutTier: ViewerLayoutTier;
  readonly containerWidth: number;
  readonly canSplitEdit: boolean;
  readonly title?: string | undefined;
  readonly activeVersion?: number | undefined;
  readonly authorKind?: ArtifactAuthorKind | undefined;
  readonly projectPath?: string | null | undefined;
  readonly updatedAt?: string | undefined;
  readonly content: string;
  readonly entryPath: string;
  readonly headings: readonly MarkdownHeading[];
  readonly comments?: readonly ArtifactCommentRecord[] | undefined;
  readonly selectedCommentId?: string | null | undefined;
  readonly onSelectComment?: ((commentId: string) => void) | undefined;
  readonly originThreadId?: string | null | undefined;
  readonly pendingDraftCount?: number | undefined;
  readonly onSendPendingDrafts?:
    ((target: ArtifactAskTarget, extraPrompt: string) => Promise<boolean>) | undefined;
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
  readonly onReloadLatest?: (() => void) | undefined;
  readonly onNotify: (message: string, tone?: "success") => void;
  readonly isDeleted?: boolean | undefined;
  readonly onCreateTextComment?:
    ((anchor: ArtifactCommentAnchor, body: string) => Promise<void>) | undefined;
  readonly t: ArtifactsTranslate;
}

export function ArtifactDocumentView({
  artifactId,
  hostId,
  mode,
  layoutTier,
  containerWidth,
  canSplitEdit,
  title,
  activeVersion,
  authorKind,
  projectPath,
  updatedAt,
  content,
  entryPath,
  headings,
  comments,
  selectedCommentId,
  onSelectComment,
  originThreadId,
  pendingDraftCount,
  onSendPendingDrafts,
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
  onReloadLatest,
  onNotify,
  isDeleted = false,
  onCreateTextComment,
  t,
}: ArtifactDocumentViewProps): ReactNode {
  const scrollportRef = useRef<HTMLDivElement | null>(null);
  const markdownBodyRef = useRef<HTMLDivElement | null>(null);
  const scrollFrameRef = useRef<number | null>(null);
  const headingScrollLockUntilRef = useRef<number>(0);
  const breadcrumbTriggerRef = useRef<HTMLButtonElement | null>(null);
  const breadcrumbMenuRef = useRef<HTMLDivElement | null>(null);
  const breadcrumbActiveItemRef = useRef<HTMLButtonElement | null>(null);
  const [activeHeadingIndex, setActiveHeadingIndex] = useState(0);
  const [scrolledPastHeader, setScrolledPastHeader] = useState(false);
  const [breadcrumbOpen, setBreadcrumbOpen] = useState(false);
  const [zoomPercent, setZoomPercent] = useState<number>(() => readStoredDocumentZoom());
  const [compareViewMode, setCompareViewMode] = useState<CompareViewMode>("inline");
  const [activeChangeIndex, setActiveChangeIndex] = useState(0);
  const [changeScrollSeq, setChangeScrollSeq] = useState(0);

  const updateZoom = useCallback((next: number) => {
    setZoomPercent(next);
    writeStoredDocumentZoom(next);
  }, []);

  const annotatedHeadingIds = useMemo(
    () =>
      comments !== undefined && comments.length > 0
        ? collectAnnotatedHeadingIds(comments)
        : undefined,
    [comments],
  );

  const entryDiffFile = useMemo(() => {
    if (diff === null) return undefined;
    return (
      diff.files.find((file) => !file.binary && file.path === entryPath) ??
      diff.files.find((file) => !file.binary)
    );
  }, [diff, entryPath]);

  const readDiffForActiveVersion =
    mode === "read" &&
    activeVersion !== undefined &&
    activeVersion > 1 &&
    diff !== null &&
    entryDiffFile !== undefined &&
    (artifactId === undefined || diff.artifactId === artifactId) &&
    diff.toVersion === activeVersion &&
    diff.fromVersion === activeVersion - 1
      ? entryDiffFile
      : null;
  const readDiffOldText =
    readDiffForActiveVersion !== null ? (readDiffForActiveVersion.oldText ?? null) : null;
  const readDiffNewText =
    readDiffForActiveVersion !== null ? (readDiffForActiveVersion.newText ?? content) : null;

  const changedHeadingIds = useMemo(() => {
    if (
      (mode !== "read" && mode !== "compare") ||
      diff === null ||
      headings.length < 2 ||
      entryDiffFile === undefined
    ) {
      return undefined;
    }
    if (artifactId !== undefined && diff.artifactId !== artifactId) return undefined;
    if (mode === "read") {
      if (activeVersion === undefined || activeVersion <= 1) return undefined;
      if (diff.toVersion !== activeVersion || diff.fromVersion !== activeVersion - 1) {
        return undefined;
      }
    } else {
      if (compareToVersion <= 1 || compareFromVersion === compareToVersion) return undefined;
      if (diff.fromVersion !== compareFromVersion || diff.toVersion !== compareToVersion) {
        return undefined;
      }
    }
    const changed = collectChangedHeadingIds(
      entryDiffFile.oldText ?? "",
      entryDiffFile.newText ?? content,
      headings,
    );
    return changed.size > 0 ? changed : undefined;
  }, [
    activeVersion,
    artifactId,
    compareFromVersion,
    compareToVersion,
    content,
    diff,
    entryDiffFile,
    headings,
    mode,
  ]);

  const wordDiffDoc = useMemo(() => {
    if (mode !== "compare" || compareViewMode !== "inline" || entryDiffFile === undefined) {
      return null;
    }
    return buildWordDiffParagraphs(entryDiffFile.oldText ?? "", entryDiffFile.newText ?? "");
  }, [compareViewMode, entryDiffFile, mode]);

  const totalChanges = wordDiffDoc?.totalChanges ?? 0;
  const safeActiveChangeIndex =
    totalChanges > 0 ? Math.min(activeChangeIndex, totalChanges - 1) : 0;

  useEffect(() => {
    setActiveChangeIndex(0);
  }, [compareFromVersion, compareToVersion, compareViewMode, diff]);

  const handleStepChange = useCallback(
    (delta: -1 | 1) => {
      if (totalChanges <= 0) return;
      setActiveChangeIndex((prev) => (prev + delta + totalChanges) % totalChanges);
      setChangeScrollSeq((seq) => seq + 1);
    },
    [totalChanges],
  );

  const compareViewOptions = useMemo<readonly SlidingTabOption<CompareViewMode>[]>(
    () => [
      { value: "inline", label: t("diff.viewInline") },
      { value: "lines", label: t("diff.viewLines") },
    ],
    [t],
  );

  const markdownLabels = useMemo(() => buildArtifactMarkdownLabels(t), [t]);
  const diffLabels = useMemo(() => buildArtifactDiffLabels(t), [t]);
  const editorialHeading = useMemo(() => splitLeadingDocumentHeading(content), [content]);
  const editorialMetaItems = useMemo(
    () =>
      activeVersion !== undefined
        ? buildDocumentEditorialMetaItems({
            authorKind,
            projectPath,
            version: activeVersion,
            timestamp: updatedAt,
            t,
          })
        : [],
    [activeVersion, authorKind, projectPath, t, updatedAt],
  );
  const editorialTimestampTitle = useMemo(() => {
    if (!updatedAt) return undefined;
    const parsed = Date.parse(updatedAt);
    return Number.isFinite(parsed) ? new Date(parsed).toLocaleString() : undefined;
  }, [updatedAt]);
  const selectionLabels = useMemo<SelectionActionsLabels>(
    () => ({
      addToChat: t("annotations.addDraft"),
      comment: t("annotations.commentSelection"),
      placeholder: t("annotations.placeholder"),
      submit: t("annotations.addDraft"),
      cancel: t("action.cancel"),
      unavailable: t("annotations.actionFailed"),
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

  const collectHeadingElements = useCallback(
    (scroller: HTMLElement): HTMLElement[] => {
      if (mode === "compare") {
        return collectCompareHeadingElements(scroller, headings, wordDiffDoc);
      }
      return collectRenderedMarkdownHeadings(scroller);
    },
    [headings, mode, wordDiffDoc],
  );

  const syncActiveHeading = useCallback(() => {
    if (Date.now() < headingScrollLockUntilRef.current) return;
    const scroller = scrollportRef.current;
    if (scroller === null || headings.length < 2) return;
    const elements = collectHeadingElements(scroller);
    if (elements.length === 0) return;
    const scrollerTop = scroller.getBoundingClientRect().top;
    let active = 0;
    for (let i = 0; i < elements.length; i += 1) {
      const el = elements[i]!;
      if (el.getBoundingClientRect().top - scrollerTop <= 56) active = i;
      else break;
    }
    setActiveHeadingIndex((prev) => (prev === active ? prev : active));
  }, [collectHeadingElements, headings.length]);

  const handleReadScroll = useCallback(() => {
    if (scrollFrameRef.current !== null) return;
    scrollFrameRef.current = requestAnimationFrame(() => {
      scrollFrameRef.current = null;
      const scroller = scrollportRef.current;
      if (scroller !== null && mode === "read") {
        const past = scroller.scrollTop > BREADCRUMB_SCROLL_THRESHOLD;
        setScrolledPastHeader((prev) => (prev === past ? prev : past));
      }
      syncActiveHeading();
    });
  }, [mode, syncActiveHeading]);

  useEffect(
    () => () => {
      if (scrollFrameRef.current !== null) cancelAnimationFrame(scrollFrameRef.current);
    },
    [],
  );

  const scrollToHeadingIndex = useCallback(
    (index: number, behavior: ScrollBehavior = "smooth") => {
      setActiveHeadingIndex(index);
      headingScrollLockUntilRef.current = Date.now() + HEADING_SCROLL_LOCK_MS;
      const scroller = scrollportRef.current;
      if (scroller === null) return;
      const elements = collectHeadingElements(scroller);
      const heading = headings[index];
      let targetEl: HTMLElement | undefined = elements[index];
      if (targetEl === undefined && mode === "compare" && heading !== undefined) {
        const slug = normalizeHeadingSlug(heading.id);
        targetEl =
          scroller.querySelector<HTMLElement>(`[data-diff-heading-id="${slug}"]`) ?? undefined;
      }
      if (targetEl === undefined) return;
      const scrollerRect = scroller.getBoundingClientRect();
      const targetRect = targetEl.getBoundingClientRect();
      const topOffset = mode === "read" && headings.length >= 2 ? 52 : 24;
      const top = Math.max(0, scroller.scrollTop + targetRect.top - scrollerRect.top - topOffset);
      scroller.scrollTo({ top, behavior });
    },
    [collectHeadingElements, headings, mode],
  );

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

  useEffect(() => {
    if (mode !== "read") return;
    const bodyEl = markdownBodyRef.current;
    if (bodyEl === null) return;
    return applyDocumentReadEnhancements(bodyEl, {
      activeVersion,
      oldText: readDiffOldText,
      newText: readDiffNewText,
    });
  }, [activeVersion, content, mode, readDiffNewText, readDiffOldText]);

  useEffect(() => {
    if (mode !== "read") return;
    const bodyEl = markdownBodyRef.current;
    if (bodyEl === null) return;
    return applyDocumentAnnotationHighlights(bodyEl, comments ?? [], {
      selectedCommentId,
      onSelectComment,
    });
  }, [mode, content, comments, selectedCommentId, onSelectComment]);

  useEffect(() => {
    if (mode !== "read" || !selectedCommentId) return;
    const bodyEl = markdownBodyRef.current;
    if (bodyEl === null) return;
    const highlights = bodyEl.querySelectorAll<HTMLElement>("[data-artifact-comment-highlight]");
    for (const el of highlights) {
      if (el.dataset.artifactCommentHighlight === selectedCommentId) {
        const reducedMotion =
          typeof window !== "undefined" &&
          window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
        el.scrollIntoView({ behavior: reducedMotion ? "auto" : "smooth", block: "center" });
        break;
      }
    }
  }, [mode, selectedCommentId]);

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

  const showDockedToc =
    (mode === "read" || mode === "compare") &&
    layoutTier !== "narrow" &&
    outlineOpen &&
    headings.length >= 2;
  const showSheetToc =
    (mode === "read" || mode === "compare") &&
    layoutTier === "narrow" &&
    outlineOpen &&
    headings.length >= 2;
  const showZoomPill = layoutTier !== "narrow" && containerWidth >= ZOOM_PILL_MIN_WIDTH;
  const tocPresence = usePresenceExit(showDockedToc, 150);

  const safeActiveHeadingIndex =
    headings.length > 0 ? Math.min(Math.max(0, activeHeadingIndex), headings.length - 1) : 0;
  const activeHeading = headings[safeActiveHeadingIndex];
  const minHeadingDepth = useMemo(
    () =>
      headings.length === 0
        ? 1
        : headings.reduce((min, item) => (item.depth < min ? item.depth : min), headings[0]!.depth),
    [headings],
  );
  const showBreadcrumb = mode === "read" && headings.length >= 2 && scrolledPastHeader;
  const breadcrumbPresence = usePresenceExit(showBreadcrumb, 150);

  useEffect(() => {
    const scroller = scrollportRef.current;
    const past =
      mode === "read" &&
      headings.length >= 2 &&
      scroller !== null &&
      scroller.scrollTop > BREADCRUMB_SCROLL_THRESHOLD;
    setScrolledPastHeader((prev) => (prev === past ? prev : past));
  }, [activeVersion, artifactId, headings.length, mode]);

  useEffect(() => {
    if (!showBreadcrumb) setBreadcrumbOpen(false);
  }, [showBreadcrumb]);

  const handleDismissBreadcrumb = useCallback((nextOpen: boolean) => {
    if (!nextOpen) setBreadcrumbOpen(false);
  }, []);

  useDismissOnOutsidePointer(
    breadcrumbTriggerRef,
    breadcrumbOpen && showBreadcrumb,
    handleDismissBreadcrumb,
    breadcrumbMenuRef,
  );

  useEffect(() => {
    if (!breadcrumbOpen) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setBreadcrumbOpen(false);
        breadcrumbTriggerRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [breadcrumbOpen]);

  useEffect(() => {
    if (breadcrumbOpen) {
      breadcrumbActiveItemRef.current?.scrollIntoView({ block: "nearest" });
    }
  }, [breadcrumbOpen]);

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
        {tocPresence.mounted && (
          <ArtifactOutlineCard
            headings={headings}
            activeIndex={activeHeadingIndex}
            mode="docked"
            leaving={tocPresence.leaving}
            annotatedHeadingIds={annotatedHeadingIds}
            changedHeadingIds={changedHeadingIds}
            onSelect={(heading) => scrollToHeadingIndex(heading.index, "smooth")}
            onClose={onCloseOutline}
            t={t}
          />
        )}

        <div
          ref={scrollportRef}
          className={css.comparePane}
          onScroll={handleReadScroll}
          data-artifact-compare-view=""
        >
          <div className={css.compareInner}>
            <div className={css.compareBar} data-artifact-compare-bar="">
              <div className={css.compareLead}>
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

              <div className={css.compareControls}>
                {compareViewMode === "inline" && !diffLoading && totalChanges > 0 && (
                  <div
                    className={css.changeStepper}
                    role="group"
                    aria-label={t("diff.changesCount", { count: totalChanges })}
                    data-artifact-diff-stepper=""
                  >
                    <span className={css.changeCounter}>
                      {t("diff.changeCounter", {
                        current: safeActiveChangeIndex + 1,
                        total: totalChanges,
                      })}
                    </span>
                    <button
                      type="button"
                      className={css.stepBtn}
                      aria-label={t("diff.prevChange")}
                      title={t("diff.prevChange")}
                      onClick={() => handleStepChange(-1)}
                    >
                      <UiIcon icon={ArrowUp01Icon} size={13} />
                    </button>
                    <button
                      type="button"
                      className={css.stepBtn}
                      aria-label={t("diff.nextChange")}
                      title={t("diff.nextChange")}
                      onClick={() => handleStepChange(1)}
                    >
                      <UiIcon icon={ArrowDown01Icon} size={13} />
                    </button>
                  </div>
                )}

                <SlidingTabs
                  variant="tray"
                  size="sm"
                  aria-label={t("mode.compare")}
                  value={compareViewMode}
                  options={compareViewOptions}
                  onChange={setCompareViewMode}
                />
              </div>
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
            ) : compareViewMode === "inline" && wordDiffDoc !== null ? (
              wordDiffDoc.totalChanges === 0 ? (
                <div className={css.emptyState}>
                  {t("diff.empty", { from: compareFromVersion, to: compareToVersion })}
                </div>
              ) : (
                <ArtifactWordDiffView
                  document={wordDiffDoc}
                  activeChangeIndex={safeActiveChangeIndex}
                  scrollSeq={changeScrollSeq}
                  onSelectChange={setActiveChangeIndex}
                />
              )
            ) : (
              <DiffBlock diffs={diffHunks} labels={diffLabels} maxLines={400} />
            )}
          </div>
        </div>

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
              annotatedHeadingIds={annotatedHeadingIds}
              changedHeadingIds={changedHeadingIds}
              onSelect={(heading) => scrollToHeadingIndex(heading.index, "smooth")}
              onClose={onCloseOutline}
              t={t}
            />
          </BottomSheet>
        )}
      </div>
    );
  }

  if (mode === "edit") {
    const editAskAgentSlot =
      !isDeleted && artifactId !== undefined ? (
        <ArtifactAskAgentPill
          artifactId={artifactId}
          hostId={hostId}
          title={title ?? artifactId}
          version={activeVersion ?? 1}
          variant="floating"
          pendingDraftCount={pendingDraftCount}
          onSendPendingDrafts={onSendPendingDrafts}
          onNotify={onNotify}
          t={t}
        />
      ) : undefined;

    return (
      <ArtifactDocumentEditor
        artifactId={artifactId}
        hostId={hostId}
        originThreadId={originThreadId}
        title={title}
        projectPath={projectPath}
        entryPath={entryPath}
        canSplitEdit={canSplitEdit}
        draft={draft}
        isDirty={isDirty}
        saving={saving}
        conflict={conflict}
        markdownLabels={markdownLabels}
        diffLabels={diffLabels}
        askAgentSlot={editAskAgentSlot}
        onDraftChange={onDraftChange}
        onSave={onSave}
        onCancelEdit={onCancelEdit}
        onReloadLatest={onReloadLatest}
        onNotify={onNotify}
        t={t}
      />
    );
  }

  return (
    <div className={css.stage}>
      {tocPresence.mounted && (
        <ArtifactOutlineCard
          headings={headings}
          activeIndex={activeHeadingIndex}
          mode="docked"
          leaving={tocPresence.leaving}
          annotatedHeadingIds={annotatedHeadingIds}
          changedHeadingIds={changedHeadingIds}
          onSelect={(heading) => scrollToHeadingIndex(heading.index, "smooth")}
          onClose={onCloseOutline}
          t={t}
        />
      )}

      <div
        className={css.readStage}
        data-artifact-read-stage=""
        data-has-zoom-pill={showZoomPill ? "true" : undefined}
      >
        {breadcrumbPresence.mounted && activeHeading !== undefined && (
          <div
            className={css.breadcrumbDock}
            data-artifact-reading-breadcrumb=""
            data-leaving={breadcrumbPresence.leaving ? "true" : undefined}
            inert={breadcrumbPresence.leaving || undefined}
          >
            <button
              ref={breadcrumbTriggerRef}
              type="button"
              className={clsx(css.breadcrumbPill, breadcrumbOpen && css.breadcrumbPillOpen)}
              aria-label={t("toc.title")}
              aria-haspopup="menu"
              aria-expanded={breadcrumbOpen}
              title={activeHeading.text}
              data-artifact-reading-breadcrumb-trigger=""
              onClick={() => setBreadcrumbOpen((prev) => !prev)}
            >
              <span className={css.breadcrumbTitle}>{activeHeading.text}</span>
              <span className={css.breadcrumbSep} aria-hidden="true">
                ·
              </span>
              <span className={css.breadcrumbCount}>
                {`${safeActiveHeadingIndex + 1} / ${headings.length}`}
              </span>
              <span
                className={clsx(css.breadcrumbChevron, breadcrumbOpen && css.breadcrumbChevronOpen)}
                aria-hidden="true"
              >
                <UiIcon icon={ArrowDown01Icon} size={12} />
              </span>
            </button>

            {breadcrumbOpen && (
              <div
                ref={breadcrumbMenuRef}
                className={css.breadcrumbMenu}
                role="menu"
                aria-label={t("toc.title")}
                data-artifact-reading-breadcrumb-menu=""
              >
                {headings.map((heading) => {
                  const active = heading.index === safeActiveHeadingIndex;
                  const indent = Math.min(4, Math.max(0, heading.depth - minHeadingDepth));
                  const slug = normalizeHeadingSlug(heading.id);
                  const hasAnnotation = annotatedHeadingIds?.has(slug) === true;
                  const hasChange = changedHeadingIds?.has(slug) === true;
                  return (
                    <button
                      key={heading.id}
                      ref={active ? breadcrumbActiveItemRef : undefined}
                      type="button"
                      role="menuitem"
                      className={clsx(
                        css.breadcrumbMenuItem,
                        active && css.breadcrumbMenuItemActive,
                      )}
                      style={{ "--crumb-indent": indent } as CSSProperties}
                      aria-current={active ? "location" : undefined}
                      title={heading.text}
                      data-breadcrumb-heading-index={heading.index}
                      onClick={() => {
                        setBreadcrumbOpen(false);
                        scrollToHeadingIndex(heading.index, "smooth");
                      }}
                    >
                      <span className={css.breadcrumbMenuItemText}>{heading.text}</span>
                      {(hasChange || hasAnnotation) && (
                        <span className={css.breadcrumbMenuItemDots} aria-hidden="true">
                          {hasChange && <span className={css.breadcrumbChangedDot} />}
                          {hasAnnotation && <span className={css.breadcrumbAnnotatedDot} />}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}

        <div
          ref={scrollportRef}
          className={css.readPane}
          onScroll={handleReadScroll}
          data-artifact-read-view=""
        >
          <div
            className={clsx(css.paper, selectionAnswerClassName)}
            style={{ "--artifact-doc-zoom": String(zoomPercent / 100) } as CSSProperties}
            data-document-markdown=""
            data-selection-answer=""
          >
            {editorialHeading.heading !== null ? (
              <header className={css.editorialHeader} data-artifact-editorial-header="">
                <h1 className={css.editorialHeading}>{editorialHeading.heading}</h1>
                {editorialMetaItems.length > 0 && (
                  <div className={css.editorialMeta} title={editorialTimestampTitle}>
                    {editorialMetaItems.map((item, idx) => (
                      <span key={`${idx}:${item}`} className={css.editorialMetaItem}>
                        {idx > 0 && (
                          <span className={css.editorialMetaSep} aria-hidden="true">
                            ·
                          </span>
                        )}
                        <span>{item}</span>
                      </span>
                    ))}
                  </div>
                )}
              </header>
            ) : editorialHeading.hasLeadingH1 ? (
              editorialMetaItems.length > 0 && (
                <div
                  className={clsx(css.editorialHeader, css.editorialHeaderCompact)}
                  data-artifact-editorial-header=""
                >
                  <div className={css.editorialMeta} title={editorialTimestampTitle}>
                    {editorialMetaItems.map((item, idx) => (
                      <span key={`${idx}:${item}`} className={css.editorialMetaItem}>
                        {idx > 0 && (
                          <span className={css.editorialMetaSep} aria-hidden="true">
                            ·
                          </span>
                        )}
                        <span>{item}</span>
                      </span>
                    ))}
                  </div>
                </div>
              )
            ) : title || editorialMetaItems.length > 0 ? (
              <header className={css.editorialHeader} data-artifact-editorial-header="">
                {title && <div className={css.editorialHeading}>{title}</div>}
                {editorialMetaItems.length > 0 && (
                  <div className={css.editorialMeta} title={editorialTimestampTitle}>
                    {editorialMetaItems.map((item, idx) => (
                      <span key={`${idx}:${item}`} className={css.editorialMetaItem}>
                        {idx > 0 && (
                          <span className={css.editorialMetaSep} aria-hidden="true">
                            ·
                          </span>
                        )}
                        <span>{item}</span>
                      </span>
                    ))}
                  </div>
                )}
              </header>
            ) : null}

            <div ref={markdownBodyRef} className={css.markdownBody}>
              <MarkdownText
                text={editorialHeading.body}
                streaming={false}
                labels={markdownLabels}
              />
            </div>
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

        {!isDeleted && artifactId !== undefined && (
          <ArtifactAskAgentPill
            artifactId={artifactId}
            hostId={hostId}
            title={title ?? artifactId}
            version={activeVersion ?? 1}
            variant="floating"
            pendingDraftCount={pendingDraftCount}
            onSendPendingDrafts={onSendPendingDrafts}
            onNotify={onNotify}
            t={t}
          />
        )}

        {showZoomPill && (
          <div
            className={css.zoomPill}
            role="group"
            aria-label={t("viewer.zoomReset")}
            data-artifact-doc-zoom-pill=""
          >
            <button
              type="button"
              className={css.zoomBtn}
              disabled={zoomPercent <= DOCUMENT_ZOOM_MIN}
              aria-label={t("viewer.zoomOut")}
              title={t("viewer.zoomOut")}
              onClick={() => updateZoom(stepDocumentZoomPercent(zoomPercent, -1))}
            >
              <UiIcon icon={Remove01Icon} size={13} />
            </button>
            <button
              type="button"
              className={css.zoomReset}
              aria-label={t("viewer.zoomReset")}
              title={t("viewer.zoomReset")}
              onClick={() => updateZoom(DOCUMENT_ZOOM_DEFAULT)}
            >
              {`${zoomPercent}%`}
            </button>
            <button
              type="button"
              className={css.zoomBtn}
              disabled={zoomPercent >= DOCUMENT_ZOOM_MAX}
              aria-label={t("viewer.zoomIn")}
              title={t("viewer.zoomIn")}
              onClick={() => updateZoom(stepDocumentZoomPercent(zoomPercent, 1))}
            >
              <UiIcon icon={Add01Icon} size={13} />
            </button>
          </div>
        )}
      </div>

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
            annotatedHeadingIds={annotatedHeadingIds}
            changedHeadingIds={changedHeadingIds}
            onSelect={(heading) => scrollToHeadingIndex(heading.index, "smooth")}
            onClose={onCloseOutline}
            t={t}
          />
        </BottomSheet>
      )}
    </div>
  );
}
