/**
 * JetBrains-style unaligned side-by-side Diff pane:
 * - Two independently scrollable panes with zero gray alignment padding
 * - Sticky right-aligned line numbers on the left pane, sticky left-aligned line
 *   numbers + per-hunk tri-state checkboxes on the right pane
 * - 30px center SVG Bezier ribbon gutter updated via rAF with floating `>>`
 *   hunk revert buttons and wheel scroll forwarding
 * - Unaligned synchronized scrolling anchored at 1/3 viewport (`computeFollowScrollTop`)
 * - Compact diagonal-hatched unchanged fold bars (`⌄ N 行未改动`), mirrored expand
 * - Moved code block indicators with one-click counterpart jump
 * - Preserved Shiki syntax highlighting + word-level diff + AI inline comment composer
 */
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
  type Ref,
} from "react";
import { Tooltip, type HighlightSpan } from "@deepseek-ai/dsh-client-ui-primitives";
import {
  bandPath,
  computeFollowScrollTop,
  FOLD_EXPAND_STEP,
  resolveActiveFolds,
  type ComparisonHunk,
  type ComparisonModel,
  type DiffSide,
  type EffectiveFoldSlice,
  type FoldExpandDirection,
  type FoldExpansionState,
  type FragmentExtent,
  type HighlightGranularity,
  type HunkStagingInfo,
  type UnchangedFoldRegion,
} from "./diff-ribbons.ts";
import {
  InlineCommentComposer,
  renderHighlightedCodeLine,
  type CommentSelection,
} from "./git-diff-render-helpers.tsx";
import { GitDiffOverviewRuler } from "./GitDiffOverviewRuler.tsx";
import { GitTriCheckbox } from "./GitTriCheckbox.tsx";
import {
  CheckIcon,
  ChevronDownIcon,
  DoubleChevronRightIcon,
  NextHunkIcon,
  PrevHunkIcon,
  StageIcon,
} from "./git-workbench-icons.tsx";
import type { TriCheckState } from "./git-tree-model.ts";
import type { GitDiffCommentPayload, GitDiffViewLabels } from "./git-types.ts";
import css from "./GitDiffView.module.css";

const RIBBON_WIDTH = 30;

export interface GitSplitDiffPaneHandle {
  scrollToHunk(hunkIndex: number): void;
  scrollToMovedBlock(movedId: number): void;
}

export interface GitSplitDiffPaneProps {
  readonly ref?: Ref<GitSplitDiffPaneHandle>;
  readonly path: string;
  readonly model: ComparisonModel;
  readonly stagingStates: readonly HunkStagingInfo[];
  readonly oldSyntaxMap: ReadonlyMap<number, readonly HighlightSpan[]>;
  readonly newSyntaxMap: ReadonlyMap<number, readonly HighlightSpan[]>;
  readonly granularity: HighlightGranularity;
  readonly syncScroll: boolean;
  readonly expandAllUnchanged: boolean;
  readonly foldExpansions: Readonly<Record<string, FoldExpansionState | undefined>>;
  readonly leftHeaderLabel: string;
  readonly rightHeaderLabel: string;
  readonly canStageHunks: boolean;
  readonly canRevertHunks: boolean;
  readonly busy: boolean;
  readonly fileStagedState?: TriCheckState;
  readonly activeHunkIndex: number;
  readonly commentSelection: CommentSelection | null;
  readonly labels: GitDiffViewLabels;
  readonly onExpandFold: (fold: UnchangedFoldRegion, direction: FoldExpandDirection) => void;
  readonly onToggleFileStage?: (stage: boolean) => void;
  readonly onToggleHunkStage?: (hunkIndex: number, nextChecked: boolean) => void;
  readonly onRevertHunk?: (hunkIndex: number) => void;
  readonly onSelectCommentLine?: (
    side: "old" | "new",
    lineNumber: number,
    shiftKey: boolean,
  ) => void;
  readonly onSubmitComment?: (payload: GitDiffCommentPayload) => void;
  readonly onCancelComment?: () => void;
}

type PaneItem =
  | { readonly kind: "line"; readonly lineIdx: number }
  | { readonly kind: "fold"; readonly slice: EffectiveFoldSlice };

function buildPaneItems(
  totalLines: number,
  activeFolds: readonly EffectiveFoldSlice[],
  side: DiffSide,
): PaneItem[] {
  const items: PaneItem[] = [];
  let cursor = 0;

  for (const slice of activeFolds) {
    const start = side === "a" ? slice.startLine1 : slice.startLine2;
    const end = side === "a" ? slice.endLine1 : slice.endLine2;
    while (cursor < start && cursor < totalLines) {
      items.push({ kind: "line", lineIdx: cursor });
      cursor += 1;
    }
    if (end > start) {
      items.push({ kind: "fold", slice });
      cursor = end;
    }
  }

  while (cursor < totalLines) {
    items.push({ kind: "line", lineIdx: cursor });
    cursor += 1;
  }

  return items;
}

function measureRangeExtent(
  paneEl: HTMLElement,
  startLine: number,
  endLine: number,
  totalLines: number,
  activeFolds: readonly EffectiveFoldSlice[],
  side: DiffSide,
): [number, number] {
  const queryLine = (idx: number): HTMLElement | null =>
    paneEl.querySelector<HTMLElement>(`[data-line-idx="${idx}"]`);

  if (startLine < endLine) {
    const firstEl = queryLine(startLine);
    const lastEl = queryLine(endLine - 1);
    if (firstEl && lastEl) {
      return [firstEl.offsetTop, lastEl.offsetTop + lastEl.offsetHeight];
    }
    if (firstEl) {
      return [firstEl.offsetTop, firstEl.offsetTop + firstEl.offsetHeight];
    }
  } else {
    // Empty range (pure insertion on opposite side or pure deletion here): anchor on boundary.
    if (startLine < totalLines) {
      const nextEl = queryLine(startLine);
      if (nextEl) return [nextEl.offsetTop, nextEl.offsetTop];
    }
    if (startLine > 0) {
      const prevEl = queryLine(startLine - 1);
      if (prevEl) {
        const y = prevEl.offsetTop + prevEl.offsetHeight;
        return [y, y];
      }
    }
    // Check if boundary sits right against a collapsed fold.
    for (const slice of activeFolds) {
      const fStart = side === "a" ? slice.startLine1 : slice.startLine2;
      const fEnd = side === "a" ? slice.endLine1 : slice.endLine2;
      if (startLine >= fStart && startLine <= fEnd) {
        const foldEl = paneEl.querySelector<HTMLElement>(`[data-fold-id="${slice.id}"]`);
        if (foldEl) {
          const y =
            startLine === fStart ? foldEl.offsetTop : foldEl.offsetTop + foldEl.offsetHeight;
          return [y, y];
        }
      }
    }
  }

  return [0, 0];
}

export function GitSplitDiffPane({
  ref,
  path,
  model,
  stagingStates,
  oldSyntaxMap,
  newSyntaxMap,
  granularity,
  syncScroll,
  expandAllUnchanged,
  foldExpansions,
  leftHeaderLabel,
  rightHeaderLabel,
  canStageHunks,
  canRevertHunks,
  busy,
  fileStagedState,
  activeHunkIndex,
  commentSelection,
  labels,
  onExpandFold,
  onToggleFileStage,
  onToggleHunkStage,
  onRevertHunk,
  onSelectCommentLine,
  onSubmitComment,
  onCancelComment,
}: GitSplitDiffPaneProps): ReactNode {
  const [scrollState, setScrollState] = useState({
    leftTop: 0,
    rightTop: 0,
    viewportHeight: 400,
    gutterHeight: 400,
    rightScrollHeight: 400,
  });
  const [extents, setExtents] = useState<readonly FragmentExtent[]>([]);
  const [docEnds, setDocEnds] = useState<{ a: number; b: number }>({ a: 400, b: 400 });
  const [pendingRevertHunk, setPendingRevertHunk] = useState<number | null>(null);

  const leftPaneRef = useRef<HTMLDivElement | null>(null);
  const rightPaneRef = useRef<HTMLDivElement | null>(null);
  const leftInnerRef = useRef<HTMLDivElement | null>(null);
  const rightInnerRef = useRef<HTMLDivElement | null>(null);
  const dividerRef = useRef<HTMLDivElement | null>(null);
  const extentsRef = useRef<readonly FragmentExtent[]>([]);
  const docEndsRef = useRef<{ a: number; b: number }>({ a: 400, b: 400 });
  const rafRef = useRef<number | null>(null);
  const echoRef = useRef<{ a: number | null; b: number | null }>({ a: null, b: null });

  const activeFolds = useMemo(
    () =>
      resolveActiveFolds(model.folds, foldExpansions, expandAllUnchanged, model.oldLines.length),
    [model.folds, foldExpansions, expandAllUnchanged, model.oldLines.length],
  );

  const leftItems = useMemo(
    () => buildPaneItems(model.oldLines.length, activeFolds, "a"),
    [model.oldLines.length, activeFolds],
  );
  const rightItems = useMemo(
    () => buildPaneItems(model.newLines.length, activeFolds, "b"),
    [model.newLines.length, activeFolds],
  );

  // Fast O(1) lookup from 0-based line index to its owning hunk.
  const { leftHunkByLine, rightHunkByLine, rightFirstLineHunk, leftPureDelHunk } = useMemo(() => {
    const leftMap = new Map<number, ComparisonHunk>();
    const rightMap = new Map<number, ComparisonHunk>();
    const rightFirst = new Map<number, ComparisonHunk>();
    const leftDelFirst = new Map<number, ComparisonHunk>();

    for (const hunk of model.hunks) {
      for (let i = hunk.startLine1; i < hunk.endLine1; i++) {
        leftMap.set(i, hunk);
      }
      for (let i = hunk.startLine2; i < hunk.endLine2; i++) {
        rightMap.set(i, hunk);
      }
      if (hunk.startLine2 < hunk.endLine2) {
        rightFirst.set(hunk.startLine2, hunk);
      } else if (hunk.startLine1 < hunk.endLine1) {
        // Pure deletion hunk has no right lines; place its stage checkbox on its first left line.
        leftDelFirst.set(hunk.startLine1, hunk);
      }
    }

    return {
      leftHunkByLine: leftMap,
      rightHunkByLine: rightMap,
      rightFirstLineHunk: rightFirst,
      leftPureDelHunk: leftDelFirst,
    };
  }, [model.hunks]);

  const movedById = useMemo(() => {
    const map = new Map<number, (typeof model.movedBlocks)[number]>();
    for (const mb of model.movedBlocks) map.set(mb.id, mb);
    return map;
  }, [model.movedBlocks]);

  const measureGeometry = useCallback(() => {
    const leftEl = leftPaneRef.current;
    const rightEl = rightPaneRef.current;
    if (!leftEl || !rightEl) return;

    const measured: FragmentExtent[] = model.hunks.map((hunk) => {
      const [a0, a1] = measureRangeExtent(
        leftEl,
        hunk.startLine1,
        hunk.endLine1,
        model.oldLines.length,
        activeFolds,
        "a",
      );
      const [b0, b1] = measureRangeExtent(
        rightEl,
        hunk.startLine2,
        hunk.endLine2,
        model.newLines.length,
        activeFolds,
        "b",
      );
      return { a0, a1, b0, b1 };
    });

    const endA = leftEl.scrollHeight;
    const endB = rightEl.scrollHeight;
    const gutterHeight = Math.max(1, dividerRef.current?.clientHeight ?? rightEl.clientHeight);
    extentsRef.current = measured;
    docEndsRef.current = { a: endA, b: endB };
    setExtents(measured);
    setDocEnds({ a: endA, b: endB });
    setScrollState({
      leftTop: leftEl.scrollTop,
      rightTop: rightEl.scrollTop,
      viewportHeight: Math.max(1, rightEl.clientHeight),
      gutterHeight,
      rightScrollHeight: Math.max(1, rightEl.scrollHeight),
    });
  }, [model, activeFolds]);

  useLayoutEffect(() => {
    measureGeometry();
  }, [measureGeometry, commentSelection, expandAllUnchanged, foldExpansions]);

  useEffect(() => {
    const leftEl = leftPaneRef.current;
    const rightEl = rightPaneRef.current;
    const dividerEl = dividerRef.current;
    const leftInnerEl = leftInnerRef.current;
    const rightInnerEl = rightInnerRef.current;
    if (!leftEl || !rightEl || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => measureGeometry());
    ro.observe(leftEl);
    ro.observe(rightEl);
    if (dividerEl) ro.observe(dividerEl);
    if (leftInnerEl) ro.observe(leftInnerEl);
    if (rightInnerEl) ro.observe(rightInnerEl);
    return () => ro.disconnect();
  }, [measureGeometry]);

  useEffect(() => {
    let cancelled = false;
    void document.fonts?.ready?.then(() => {
      if (!cancelled) measureGeometry();
    });
    return () => {
      cancelled = true;
    };
  }, [measureGeometry]);

  useEffect(() => {
    setPendingRevertHunk(null);
  }, [path, model, canRevertHunks]);

  useEffect(() => {
    if (pendingRevertHunk === null) return;
    const timer = window.setTimeout(() => setPendingRevertHunk(null), 5000);
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setPendingRevertHunk(null);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [pendingRevertHunk]);

  const scheduleScrollSyncState = useCallback(() => {
    if (rafRef.current !== null) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      const leftEl = leftPaneRef.current;
      const rightEl = rightPaneRef.current;
      if (!leftEl || !rightEl) return;
      const gutterHeight = Math.max(1, dividerRef.current?.clientHeight ?? rightEl.clientHeight);
      setScrollState({
        leftTop: leftEl.scrollTop,
        rightTop: rightEl.scrollTop,
        viewportHeight: Math.max(1, rightEl.clientHeight),
        gutterHeight,
        rightScrollHeight: Math.max(1, rightEl.scrollHeight),
      });
    });
  }, []);

  useEffect(
    () => () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    },
    [],
  );

  const handlePaneScroll = useCallback(
    (side: DiffSide) => {
      const master = side === "a" ? leftPaneRef.current : rightPaneRef.current;
      const slave = side === "a" ? rightPaneRef.current : leftPaneRef.current;
      if (!master || !slave) return;

      const expected = echoRef.current[side];
      if (expected !== null && Math.abs(master.scrollTop - expected) <= 1.5) {
        echoRef.current[side] = null;
        scheduleScrollSyncState();
        return;
      }
      echoRef.current[side] = null;

      if (syncScroll) {
        const nextSlaveTop = computeFollowScrollTop({
          masterScrollTop: master.scrollTop,
          masterClientHeight: master.clientHeight,
          slaveScrollHeight: slave.scrollHeight,
          slaveClientHeight: slave.clientHeight,
          extents: extentsRef.current,
          endA: docEndsRef.current.a,
          endB: docEndsRef.current.b,
          from: side,
        });
        if (Math.abs(slave.scrollTop - nextSlaveTop) > 0.5) {
          const otherSide: DiffSide = side === "a" ? "b" : "a";
          echoRef.current[otherSide] = nextSlaveTop;
          slave.scrollTop = nextSlaveTop;
        }
      }

      scheduleScrollSyncState();
    },
    [syncScroll, scheduleScrollSyncState],
  );

  // Forward wheel scroll on the 30px center ribbon gutter to the right pane.
  useEffect(() => {
    const divider = dividerRef.current;
    if (!divider) return;
    const onWheel = (event: WheelEvent): void => {
      const rightEl = rightPaneRef.current;
      if (!rightEl || event.defaultPrevented) return;
      event.preventDefault();
      rightEl.scrollTop += event.deltaY;
    };
    divider.addEventListener("wheel", onWheel, { passive: false });
    return () => divider.removeEventListener("wheel", onWheel);
  }, []);

  const scrollToLinePair = useCallback(
    (line1: number, line2: number) => {
      const leftEl = leftPaneRef.current;
      const rightEl = rightPaneRef.current;
      if (!leftEl || !rightEl) return;

      // Expand any active fold slice that hides either target line.
      const neededSlices = activeFolds.filter(
        (s) =>
          (line1 >= s.startLine1 && line1 < s.endLine1) ||
          (line2 >= s.startLine2 && line2 < s.endLine2),
      );
      for (const slice of neededSlices) {
        onExpandFold(slice.fold, "all");
      }

      requestAnimationFrame(() => {
        const lTarget = leftEl.querySelector<HTMLElement>(
          `[data-line-idx="${Math.max(0, Math.min(model.oldLines.length - 1, line1))}"]`,
        );
        const rTarget = rightEl.querySelector<HTMLElement>(
          `[data-line-idx="${Math.max(0, Math.min(model.newLines.length - 1, line2))}"]`,
        );
        if (rTarget) {
          const maxRight = Math.max(0, rightEl.scrollHeight - rightEl.clientHeight);
          const nextRight = Math.min(
            maxRight,
            Math.max(0, rTarget.offsetTop - rightEl.clientHeight / 3),
          );
          echoRef.current.b = nextRight;
          rightEl.scrollTop = nextRight;
        }
        if (lTarget) {
          const maxLeft = Math.max(0, leftEl.scrollHeight - leftEl.clientHeight);
          const nextLeft = Math.min(
            maxLeft,
            Math.max(0, lTarget.offsetTop - leftEl.clientHeight / 3),
          );
          echoRef.current.a = nextLeft;
          leftEl.scrollTop = nextLeft;
        }
        scheduleScrollSyncState();
      });
    },
    [
      activeFolds,
      model.newLines.length,
      model.oldLines.length,
      onExpandFold,
      scheduleScrollSyncState,
    ],
  );

  useImperativeHandle(
    ref,
    () => ({
      scrollToHunk(hunkIndex: number) {
        const hunk = model.hunks[hunkIndex];
        if (!hunk) return;
        scrollToLinePair(hunk.startLine1, hunk.startLine2);
      },
      scrollToMovedBlock(movedId: number) {
        const mb = movedById.get(movedId);
        if (!mb) return;
        scrollToLinePair(mb.startLine1 - 1, mb.startLine2 - 1);
      },
    }),
    [model.hunks, movedById, scrollToLinePair],
  );

  const handleOverviewJump = useCallback(
    (fraction: number) => {
      const rightEl = rightPaneRef.current;
      if (!rightEl) return;
      const targetTop = Math.max(0, fraction * rightEl.scrollHeight - rightEl.clientHeight / 2);
      rightEl.scrollTop = targetTop;
      handlePaneScroll("b");
    },
    [handlePaneScroll],
  );

  const buildCommentSnippet = useCallback(
    (sel: CommentSelection): string => {
      const src = sel.side === "old" ? model.oldLines : model.newLines;
      return src.slice(Math.max(0, sel.lineStart - 1), sel.lineEnd).join("\n");
    },
    [model.oldLines, model.newLines],
  );

  const handleLineCommentClick = (
    event: MouseEvent<HTMLButtonElement>,
    side: "old" | "new",
    lineNumber: number,
  ): void => {
    event.stopPropagation();
    onSelectCommentLine?.(side, lineNumber, event.shiftKey);
  };

  const renderLineTintClass = (hunk: ComparisonHunk | undefined, side: DiffSide): string => {
    if (!hunk || granularity === "none") return "";
    const isMoved =
      (side === "a" && hunk.movedOutId !== undefined) ||
      (side === "b" && hunk.movedInId !== undefined);
    if (isMoved) return css.lineMoved;
    if (hunk.kind === "added") return css.lineAdded;
    if (hunk.kind === "deleted") return css.lineDeleted;
    return css.lineModified;
  };

  const renderGutterTintClass = (hunk: ComparisonHunk | undefined, side: DiffSide): string => {
    if (!hunk || granularity === "none") return "";
    const isMoved =
      (side === "a" && hunk.movedOutId !== undefined) ||
      (side === "b" && hunk.movedInId !== undefined);
    if (isMoved) return css.gutterMoved;
    if (hunk.kind === "added") return css.gutterAdded;
    if (hunk.kind === "deleted") return css.gutterDeleted;
    return css.gutterModified;
  };

  const viewportTopFrac = scrollState.rightTop / Math.max(1, scrollState.rightScrollHeight);
  const viewportHeightFrac =
    scrollState.viewportHeight / Math.max(1, scrollState.rightScrollHeight);

  return (
    <div className={css.splitRoot}>
      {/* Dual-pane column headers matching JetBrains (`HEAD path` | `[✓] 当前版本`) */}
      <div className={css.splitHeaders}>
        <div className={css.splitHeaderLeft} title={leftHeaderLabel}>
          <span className={css.splitHeaderText}>{leftHeaderLabel}</span>
        </div>
        <div className={css.splitHeaderCenter} aria-hidden="true" />
        <div className={css.splitHeaderRight}>
          {canStageHunks && fileStagedState !== undefined && onToggleFileStage && (
            <GitTriCheckbox
              state={fileStagedState}
              disabled={busy}
              size="sm"
              ariaLabel={fileStagedState === "checked" ? labels.unstageFile : labels.stageFile}
              onToggle={onToggleFileStage}
            />
          )}
          <span className={css.splitHeaderText} title={rightHeaderLabel}>
            {rightHeaderLabel}
          </span>
        </div>
        <div className={css.splitHeaderRulerSpacer} aria-hidden="true" />
      </div>

      {/* Main split body: Left pane | 30px SVG Bezier Ribbon Gutter | Right pane | Overview Ruler */}
      <div className={css.splitBody}>
        {/* LEFT PANE (HEAD / Old) */}
        <div
          ref={leftPaneRef}
          className={css.codePane}
          data-diff-pane="left"
          onScroll={() => handlePaneScroll("a")}
        >
          <div ref={leftInnerRef} className={css.codePaneInner}>
            {leftItems.map((item) => {
              if (item.kind === "fold") {
                const { slice } = item;
                return (
                  <div key={slice.id} data-fold-id={slice.id} className={css.foldRow}>
                    <button
                      type="button"
                      className={css.foldMainBtn}
                      onClick={() => onExpandFold(slice.fold, "all")}
                    >
                      <ChevronDownIcon size={12} />
                      <span>{labels.unchangedLines(slice.remainingLines)}</span>
                    </button>
                    {slice.canExpandDown && (
                      <button
                        type="button"
                        className={css.foldStepBtn}
                        title={labels.expandDown(FOLD_EXPAND_STEP)}
                        onClick={() => onExpandFold(slice.fold, "down")}
                      >
                        <NextHunkIcon size={11} />
                        <span>+{FOLD_EXPAND_STEP}</span>
                      </button>
                    )}
                    {slice.canExpandUp && (
                      <button
                        type="button"
                        className={css.foldStepBtn}
                        title={labels.expandUp(FOLD_EXPAND_STEP)}
                        onClick={() => onExpandFold(slice.fold, "up")}
                      >
                        <PrevHunkIcon size={11} />
                        <span>+{FOLD_EXPAND_STEP}</span>
                      </button>
                    )}
                    <span
                      className={css.foldHatch}
                      aria-hidden="true"
                      onClick={() => onExpandFold(slice.fold, "all")}
                    />
                  </div>
                );
              }

              const lineIdx = item.lineIdx;
              const lineNo = lineIdx + 1;
              const text = model.oldLines[lineIdx] ?? "";
              const hunk = leftHunkByLine.get(lineIdx);
              const pureDelHunk = leftPureDelHunk.get(lineIdx);
              const pureDelStage = pureDelHunk ? stagingStates[pureDelHunk.index] : undefined;
              const isActiveHunk = hunk !== undefined && hunk.index === activeHunkIndex;
              const isSelectedComment =
                commentSelection?.side === "old" &&
                lineNo >= commentSelection.lineStart &&
                lineNo <= commentSelection.lineEnd;
              const showCommentBox =
                commentSelection?.side === "old" && commentSelection.lineEnd === lineNo;
              const wordRanges =
                granularity === "words" ? (model.oldWordRanges.get(lineNo) ?? []) : [];
              const codeTone =
                hunk?.kind === "deleted" ? "del" : hunk?.kind === "modified" ? "mod" : "context";
              const movedTarget =
                hunk?.movedOutId !== undefined && lineIdx === hunk.startLine1
                  ? movedById.get(hunk.movedOutId)
                  : undefined;

              return (
                <div key={`L-${lineIdx}`} data-line-idx={lineIdx}>
                  <div
                    className={`${css.codeRow} ${css.codeRowLeft} ${renderLineTintClass(hunk, "a")} ${
                      isActiveHunk ? css.codeRowActiveHunk : ""
                    } ${isSelectedComment ? css.codeRowCommented : ""}`}
                  >
                    <div className={css.codeCell}>
                      {renderHighlightedCodeLine(
                        text,
                        codeTone,
                        oldSyntaxMap.get(lineNo),
                        wordRanges,
                      )}
                    </div>
                    {movedTarget && (
                      <button
                        type="button"
                        className={css.movedJumpPillLeft}
                        onClick={() =>
                          scrollToLinePair(movedTarget.startLine1 - 1, movedTarget.startLine2 - 1)
                        }
                      >
                        {labels.movedTo(movedTarget.startLine2)}
                      </button>
                    )}
                    <div className={`${css.gutterLeftSticky} ${renderGutterTintClass(hunk, "a")}`}>
                      {canStageHunks && pureDelHunk && pureDelStage && onToggleHunkStage && (
                        <GitTriCheckbox
                          state={pureDelStage.state}
                          disabled={busy}
                          size="sm"
                          ariaLabel={
                            pureDelStage.state === "checked" ? labels.unstageHunk : labels.stageHunk
                          }
                          onToggle={(nextChecked) =>
                            onToggleHunkStage(pureDelHunk.index, nextChecked)
                          }
                        />
                      )}
                      {onSelectCommentLine && (
                        <Tooltip label={labels.addCommentAria} side="top" portal>
                          <button
                            type="button"
                            className={css.commentTrigger}
                            aria-label={`${labels.addCommentAria} L${lineNo}`}
                            onClick={(e) => handleLineCommentClick(e, "old", lineNo)}
                          >
                            <StageIcon size={11} />
                          </button>
                        </Tooltip>
                      )}
                      <span className={css.lineNum}>{lineNo}</span>
                    </div>
                  </div>
                  {showCommentBox && commentSelection && onSubmitComment && onCancelComment && (
                    <InlineCommentComposer
                      path={path}
                      selection={commentSelection}
                      codeSnippet={buildCommentSnippet(commentSelection)}
                      labels={labels}
                      onSubmit={onSubmitComment}
                      onCancel={onCancelComment}
                    />
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* 30px CENTER SVG BEZIER RIBBON GUTTER */}
        <div ref={dividerRef} className={css.ribbonGutter} data-diff-ribbon="true">
          <svg
            className={css.ribbonSvg}
            width={RIBBON_WIDTH}
            height={scrollState.gutterHeight}
            viewBox={`0 0 ${RIBBON_WIDTH} ${scrollState.gutterHeight}`}
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            {model.hunks.map((hunk, idx) => {
              const ext = extents[idx];
              if (!ext) return null;
              const a0 = ext.a0 - scrollState.leftTop;
              const a1 = ext.a1 - scrollState.leftTop;
              const b0 = ext.b0 - scrollState.rightTop;
              const b1 = ext.b1 - scrollState.rightTop;
              if (Math.max(a1, b1) < -40 || Math.min(a0, b0) > scrollState.gutterHeight + 40) {
                return null;
              }
              const isMoved = hunk.movedInId !== undefined || hunk.movedOutId !== undefined;
              const tone = isMoved ? "moved" : hunk.kind;
              return (
                <path
                  key={hunk.index}
                  d={bandPath(RIBBON_WIDTH, a0, a1, b0, b1)}
                  className={css.ribbonBand}
                  data-tone={tone}
                  data-active={hunk.index === activeHunkIndex ? "true" : undefined}
                />
              );
            })}
          </svg>

          {/* Floating `>>` hunk revert buttons inside the 30px center gutter */}
          {canRevertHunks &&
            onRevertHunk &&
            model.hunks.map((hunk, idx) => {
              const ext = extents[idx];
              if (!ext) return null;
              const a0 = ext.a0 - scrollState.leftTop;
              const b0 = ext.b0 - scrollState.rightTop;
              const anchorY = hunk.startLine1 < hunk.endLine1 ? a0 : b0;
              if (anchorY < -14 || anchorY > scrollState.gutterHeight - 6) return null;
              const isConfirming = pendingRevertHunk === hunk.index;

              return (
                <Tooltip
                  key={`rev-${hunk.index}`}
                  label={isConfirming ? labels.revertHunkConfirm : labels.revertHunk}
                  side="top"
                  portal
                >
                  <button
                    type="button"
                    className={
                      isConfirming
                        ? `${css.revertArrowBtn} ${css.revertArrowBtnConfirm}`
                        : css.revertArrowBtn
                    }
                    style={{ top: `${Math.max(1, anchorY + 1)}px` }}
                    disabled={busy}
                    aria-label={isConfirming ? labels.revertHunkConfirm : labels.revertHunk}
                    data-confirming={isConfirming ? "true" : undefined}
                    data-hunk-revert={hunk.index}
                    onClick={() => {
                      if (pendingRevertHunk === hunk.index) {
                        setPendingRevertHunk(null);
                        onRevertHunk(hunk.index);
                      } else {
                        setPendingRevertHunk(hunk.index);
                      }
                    }}
                  >
                    {isConfirming ? <CheckIcon size={12} /> : <DoubleChevronRightIcon size={12} />}
                  </button>
                </Tooltip>
              );
            })}
        </div>

        {/* Non-blocking inline revert confirmation pill */}
        {canRevertHunks && onRevertHunk && pendingRevertHunk !== null && (
          <div className={css.revertConfirmPill} role="alert">
            <span className={css.revertConfirmText}>{labels.revertHunkConfirm}</span>
            <button
              type="button"
              className={css.revertConfirmActionBtn}
              disabled={busy}
              onClick={() => {
                const idx = pendingRevertHunk;
                setPendingRevertHunk(null);
                onRevertHunk(idx);
              }}
            >
              {labels.confirmRevertHunk}
            </button>
            <button
              type="button"
              className={css.revertConfirmCancelBtn}
              onClick={() => setPendingRevertHunk(null)}
            >
              {labels.cancel}
            </button>
          </div>
        )}

        {/* RIGHT PANE (Working Tree / New) */}
        <div
          ref={rightPaneRef}
          className={css.codePane}
          data-diff-pane="right"
          onScroll={() => handlePaneScroll("b")}
        >
          <div ref={rightInnerRef} className={css.codePaneInner}>
            {rightItems.map((item) => {
              if (item.kind === "fold") {
                const { slice } = item;
                return (
                  <div key={slice.id} data-fold-id={slice.id} className={css.foldRow}>
                    <button
                      type="button"
                      className={css.foldMainBtn}
                      onClick={() => onExpandFold(slice.fold, "all")}
                    >
                      <ChevronDownIcon size={12} />
                      <span>{labels.unchangedLines(slice.remainingLines)}</span>
                    </button>
                    {slice.canExpandDown && (
                      <button
                        type="button"
                        className={css.foldStepBtn}
                        title={labels.expandDown(FOLD_EXPAND_STEP)}
                        onClick={() => onExpandFold(slice.fold, "down")}
                      >
                        <NextHunkIcon size={11} />
                        <span>+{FOLD_EXPAND_STEP}</span>
                      </button>
                    )}
                    {slice.canExpandUp && (
                      <button
                        type="button"
                        className={css.foldStepBtn}
                        title={labels.expandUp(FOLD_EXPAND_STEP)}
                        onClick={() => onExpandFold(slice.fold, "up")}
                      >
                        <PrevHunkIcon size={11} />
                        <span>+{FOLD_EXPAND_STEP}</span>
                      </button>
                    )}
                    <span
                      className={css.foldHatch}
                      aria-hidden="true"
                      onClick={() => onExpandFold(slice.fold, "all")}
                    />
                  </div>
                );
              }

              const lineIdx = item.lineIdx;
              const lineNo = lineIdx + 1;
              const text = model.newLines[lineIdx] ?? "";
              const hunk = rightHunkByLine.get(lineIdx);
              const firstHunk = rightFirstLineHunk.get(lineIdx);
              const stageInfo = firstHunk ? stagingStates[firstHunk.index] : undefined;
              const isActiveHunk = hunk !== undefined && hunk.index === activeHunkIndex;
              const isSelectedComment =
                commentSelection?.side === "new" &&
                lineNo >= commentSelection.lineStart &&
                lineNo <= commentSelection.lineEnd;
              const showCommentBox =
                commentSelection?.side === "new" && commentSelection.lineEnd === lineNo;
              const wordRanges =
                granularity === "words" ? (model.newWordRanges.get(lineNo) ?? []) : [];
              const codeTone =
                hunk?.kind === "added" ? "add" : hunk?.kind === "modified" ? "mod" : "context";
              const movedSource =
                hunk?.movedInId !== undefined && lineIdx === hunk.startLine2
                  ? movedById.get(hunk.movedInId)
                  : undefined;

              return (
                <div key={`R-${lineIdx}`} data-line-idx={lineIdx}>
                  <div
                    className={`${css.codeRow} ${css.codeRowRight} ${renderLineTintClass(hunk, "b")} ${
                      isActiveHunk ? css.codeRowActiveHunk : ""
                    } ${isSelectedComment ? css.codeRowCommented : ""}`}
                  >
                    <div className={`${css.gutterRightSticky} ${renderGutterTintClass(hunk, "b")}`}>
                      <span className={css.lineNum}>{lineNo}</span>
                      <span className={css.hunkCheckSlot}>
                        {canStageHunks && firstHunk && stageInfo && onToggleHunkStage && (
                          <GitTriCheckbox
                            state={stageInfo.state}
                            disabled={busy}
                            size="sm"
                            ariaLabel={
                              stageInfo.state === "checked" ? labels.unstageHunk : labels.stageHunk
                            }
                            onToggle={(nextChecked) =>
                              onToggleHunkStage(firstHunk.index, nextChecked)
                            }
                          />
                        )}
                      </span>
                      {onSelectCommentLine && (
                        <Tooltip label={labels.addCommentAria} side="top" portal>
                          <button
                            type="button"
                            className={css.commentTrigger}
                            aria-label={`${labels.addCommentAria} L${lineNo}`}
                            onClick={(e) => handleLineCommentClick(e, "new", lineNo)}
                          >
                            <StageIcon size={11} />
                          </button>
                        </Tooltip>
                      )}
                    </div>
                    <div className={css.codeCell}>
                      {renderHighlightedCodeLine(
                        text,
                        codeTone,
                        newSyntaxMap.get(lineNo),
                        wordRanges,
                      )}
                    </div>
                    {movedSource && (
                      <button
                        type="button"
                        className={css.movedJumpPillRight}
                        onClick={() =>
                          scrollToLinePair(movedSource.startLine1 - 1, movedSource.startLine2 - 1)
                        }
                      >
                        {labels.movedFrom(movedSource.startLine1)}
                      </button>
                    )}
                  </div>
                  {showCommentBox && commentSelection && onSubmitComment && onCancelComment && (
                    <InlineCommentComposer
                      path={path}
                      selection={commentSelection}
                      codeSnippet={buildCommentSnippet(commentSelection)}
                      labels={labels}
                      onSubmit={onSubmitComment}
                      onCancel={onCancelComment}
                    />
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* OVERVIEW RULER (Right-edge diff minimap) */}
        <GitDiffOverviewRuler
          totalLines={Math.max(model.oldLines.length, model.newLines.length, 1)}
          hunks={model.hunks}
          viewportTop={viewportTopFrac}
          viewportHeight={viewportHeightFrac}
          onJumpFraction={handleOverviewJump}
        />
      </div>
    </div>
  );
}
