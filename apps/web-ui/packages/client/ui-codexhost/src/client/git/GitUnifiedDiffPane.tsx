/**
 * Unified single-column Diff pane (used when user toggles Unified mode or on
 * narrow/390px mobile screens):
 * - Reuses `ComparisonModel` with Shiki syntax + word-level inline highlights
 * - Compact hatched unchanged fold bars (`⌄ N 行未改动`)
 * - Per-hunk tri-state stage checkbox and `>>` revert button when writable
 * - Preserved AI `InlineCommentComposer`
 * - Zero horizontal overflow on 390px screens
 */
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
  type Ref,
} from "react";
import { Tooltip, type HighlightSpan } from "@deepseek-ai/dsh-client-ui-primitives";
import {
  FOLD_EXPAND_STEP,
  resolveActiveFolds,
  type ComparisonHunk,
  type ComparisonModel,
  type EffectiveFoldSlice,
  type FoldExpandDirection,
  type FoldExpansionState,
  type HighlightGranularity,
  type HunkStagingInfo,
  type UnchangedFoldRegion,
} from "./diff-ribbons.ts";
import {
  InlineCommentComposer,
  renderHighlightedCodeLine,
  type CommentSelection,
} from "./git-diff-render-helpers.tsx";
import { GitTriCheckbox } from "./GitTriCheckbox.tsx";
import {
  CheckIcon,
  ChevronDownIcon,
  DoubleChevronRightIcon,
  NextHunkIcon,
  PrevHunkIcon,
  StageIcon,
} from "./git-workbench-icons.tsx";
import type { GitDiffCommentPayload, GitDiffViewLabels } from "./git-types.ts";
import css from "./GitDiffView.module.css";

export interface GitUnifiedDiffPaneHandle {
  scrollToHunk(hunkIndex: number): void;
}

export interface GitUnifiedDiffPaneProps {
  readonly ref?: Ref<GitUnifiedDiffPaneHandle>;
  readonly path: string;
  readonly model: ComparisonModel;
  readonly stagingStates: readonly HunkStagingInfo[];
  readonly oldSyntaxMap: ReadonlyMap<number, readonly HighlightSpan[]>;
  readonly newSyntaxMap: ReadonlyMap<number, readonly HighlightSpan[]>;
  readonly granularity: HighlightGranularity;
  readonly expandAllUnchanged: boolean;
  readonly foldExpansions: Readonly<Record<string, FoldExpansionState | undefined>>;
  readonly canStageHunks: boolean;
  readonly canRevertHunks: boolean;
  readonly busy: boolean;
  readonly activeHunkIndex: number;
  readonly commentSelection: CommentSelection | null;
  readonly labels: GitDiffViewLabels;
  readonly onExpandFold: (fold: UnchangedFoldRegion, direction: FoldExpandDirection) => void;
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

type UnifiedRow =
  | { readonly kind: "fold"; readonly slice: EffectiveFoldSlice }
  | {
      readonly kind: "context";
      readonly oldLine: number;
      readonly newLine: number;
      readonly text: string;
    }
  | {
      readonly kind: "hunk-bar";
      readonly hunk: ComparisonHunk;
    }
  | {
      readonly kind: "del";
      readonly hunk: ComparisonHunk;
      readonly oldLine: number;
      readonly text: string;
    }
  | {
      readonly kind: "add";
      readonly hunk: ComparisonHunk;
      readonly newLine: number;
      readonly text: string;
    };

export function GitUnifiedDiffPane({
  ref,
  path,
  model,
  stagingStates,
  oldSyntaxMap,
  newSyntaxMap,
  granularity,
  expandAllUnchanged,
  foldExpansions,
  canStageHunks,
  canRevertHunks,
  busy,
  activeHunkIndex,
  commentSelection,
  labels,
  onExpandFold,
  onToggleHunkStage,
  onRevertHunk,
  onSelectCommentLine,
  onSubmitComment,
  onCancelComment,
}: GitUnifiedDiffPaneProps): ReactNode {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [pendingRevertHunk, setPendingRevertHunk] = useState<number | null>(null);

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

  const activeFolds = useMemo(
    () =>
      resolveActiveFolds(model.folds, foldExpansions, expandAllUnchanged, model.oldLines.length),
    [model.folds, foldExpansions, expandAllUnchanged, model.oldLines.length],
  );

  const rows = useMemo<UnifiedRow[]>(() => {
    const foldByOldStart = new Map<number, EffectiveFoldSlice>();
    for (const f of activeFolds) foldByOldStart.set(f.startLine1, f);

    const out: UnifiedRow[] = [];
    let a = 0;
    let b = 0;

    const emitUnchanged = (targetA: number, targetB: number): void => {
      while (a < targetA && b < targetB) {
        const slice = foldByOldStart.get(a);
        if (slice && slice.endLine1 <= targetA && slice.endLine2 <= targetB) {
          out.push({ kind: "fold", slice });
          a = slice.endLine1;
          b = slice.endLine2;
          continue;
        }
        out.push({
          kind: "context",
          oldLine: a + 1,
          newLine: b + 1,
          text: model.newLines[b] ?? model.oldLines[a] ?? "",
        });
        a += 1;
        b += 1;
      }
    };

    for (const hunk of model.hunks) {
      emitUnchanged(hunk.startLine1, hunk.startLine2);
      if (canStageHunks || canRevertHunks) {
        out.push({ kind: "hunk-bar", hunk });
      }
      for (let i = hunk.startLine1; i < hunk.endLine1; i++) {
        out.push({ kind: "del", hunk, oldLine: i + 1, text: model.oldLines[i] ?? "" });
      }
      for (let j = hunk.startLine2; j < hunk.endLine2; j++) {
        out.push({ kind: "add", hunk, newLine: j + 1, text: model.newLines[j] ?? "" });
      }
      a = hunk.endLine1;
      b = hunk.endLine2;
    }

    emitUnchanged(model.oldLines.length, model.newLines.length);
    return out;
  }, [model, activeFolds, canStageHunks, canRevertHunks]);

  useImperativeHandle(
    ref,
    () => ({
      scrollToHunk(hunkIndex: number) {
        const container = scrollRef.current;
        if (!container) return;
        const target = container.querySelector<HTMLElement>(`[data-unified-hunk="${hunkIndex}"]`);
        if (target) {
          container.scrollTop = Math.max(0, target.offsetTop - 48);
        }
      },
    }),
    [],
  );

  const buildCommentSnippet = useCallback(
    (sel: CommentSelection): string => {
      const src = sel.side === "old" ? model.oldLines : model.newLines;
      return src.slice(Math.max(0, sel.lineStart - 1), sel.lineEnd).join("\n");
    },
    [model.oldLines, model.newLines],
  );

  const handleCommentClick = (
    event: MouseEvent<HTMLButtonElement>,
    side: "old" | "new",
    lineNumber: number,
  ): void => {
    event.stopPropagation();
    onSelectCommentLine?.(side, lineNumber, event.shiftKey);
  };

  return (
    <div ref={scrollRef} className={css.unifiedScroll} data-diff-pane="unified">
      <div className={css.unifiedInner}>
        {rows.map((row, idx) => {
          if (row.kind === "fold") {
            const { slice } = row;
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

          if (row.kind === "hunk-bar") {
            const stageInfo = stagingStates[row.hunk.index];
            return (
              <div
                key={`hb-${row.hunk.index}`}
                data-unified-hunk={row.hunk.index}
                className={
                  row.hunk.index === activeHunkIndex
                    ? `${css.unifiedHunkBar} ${css.unifiedHunkBarActive}`
                    : css.unifiedHunkBar
                }
              >
                <div className={css.unifiedHunkBarLeft}>
                  {canStageHunks && stageInfo && onToggleHunkStage && (
                    <GitTriCheckbox
                      state={stageInfo.state}
                      disabled={busy}
                      size="sm"
                      ariaLabel={
                        stageInfo.state === "checked" ? labels.unstageHunk : labels.stageHunk
                      }
                      onToggle={(nextChecked) => onToggleHunkStage(row.hunk.index, nextChecked)}
                    />
                  )}
                  <span className={css.unifiedHunkRange}>
                    @@ -{row.hunk.startLine1 + 1},{row.hunk.endLine1 - row.hunk.startLine1} +
                    {row.hunk.startLine2 + 1},{row.hunk.endLine2 - row.hunk.startLine2} @@
                  </span>
                  {canRevertHunks &&
                    onRevertHunk &&
                    (pendingRevertHunk === row.hunk.index ? (
                      <span className={css.unifiedRevertConfirmGroup}>
                        <button
                          type="button"
                          className={`${css.unifiedRevertBtn} ${css.unifiedRevertBtnConfirm}`}
                          disabled={busy}
                          aria-label={labels.revertHunkConfirm}
                          onClick={() => {
                            setPendingRevertHunk(null);
                            onRevertHunk(row.hunk.index);
                          }}
                        >
                          <CheckIcon size={12} />
                          <span>{labels.confirmRevertHunk}</span>
                        </button>
                        <button
                          type="button"
                          className={css.unifiedRevertCancelBtn}
                          onClick={() => setPendingRevertHunk(null)}
                        >
                          {labels.cancel}
                        </button>
                      </span>
                    ) : (
                      <Tooltip label={labels.revertHunk} side="top" portal>
                        <button
                          type="button"
                          className={css.unifiedRevertBtn}
                          disabled={busy}
                          aria-label={labels.revertHunk}
                          onClick={() => setPendingRevertHunk(row.hunk.index)}
                        >
                          <DoubleChevronRightIcon size={12} />
                          <span>{labels.revertHunk}</span>
                        </button>
                      </Tooltip>
                    ))}
                </div>
              </div>
            );
          }

          if (row.kind === "context") {
            const isSelected =
              commentSelection?.side === "new" &&
              row.newLine >= commentSelection.lineStart &&
              row.newLine <= commentSelection.lineEnd;
            const showBox =
              commentSelection?.side === "new" && commentSelection.lineEnd === row.newLine;
            return (
              <div key={`ctx-${row.oldLine}-${row.newLine}`}>
                <div className={`${css.unifiedRow} ${isSelected ? css.codeRowCommented : ""}`}>
                  <span
                    className={css.unifiedNum}
                    onClick={(e) => onSelectCommentLine?.("new", row.newLine, e.shiftKey)}
                  >
                    {row.oldLine}
                  </span>
                  <span
                    className={css.unifiedNum}
                    onClick={(e) => onSelectCommentLine?.("new", row.newLine, e.shiftKey)}
                  >
                    {row.newLine}
                  </span>
                  <span className={css.unifiedMarker}> </span>
                  {onSelectCommentLine && (
                    <button
                      type="button"
                      className={css.commentTrigger}
                      aria-label={`${labels.addCommentAria} L${row.newLine}`}
                      onClick={(e) => handleCommentClick(e, "new", row.newLine)}
                    >
                      <StageIcon size={11} />
                    </button>
                  )}
                  <span className={css.unifiedCode}>
                    {renderHighlightedCodeLine(
                      row.text,
                      "context",
                      newSyntaxMap.get(row.newLine),
                      [],
                    )}
                  </span>
                </div>
                {showBox && commentSelection && onSubmitComment && onCancelComment && (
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
          }

          const isDel = row.kind === "del";
          const lineNo = isDel ? row.oldLine : row.newLine;
          const side: "old" | "new" = isDel ? "old" : "new";
          const isSelected =
            commentSelection?.side === side &&
            lineNo >= commentSelection.lineStart &&
            lineNo <= commentSelection.lineEnd;
          const showBox = commentSelection?.side === side && commentSelection.lineEnd === lineNo;
          const wordRanges =
            granularity === "words"
              ? ((isDel ? model.oldWordRanges.get(lineNo) : model.newWordRanges.get(lineNo)) ?? [])
              : [];
          const rowClass = granularity === "none" ? "" : isDel ? css.lineDeleted : css.lineAdded;

          return (
            <div
              key={`${row.kind}-${lineNo}-${idx}`}
              data-unified-hunk={
                !(canStageHunks || canRevertHunks) &&
                ((isDel && lineNo === row.hunk.startLine1 + 1) ||
                  (!isDel &&
                    row.hunk.startLine1 === row.hunk.endLine1 &&
                    lineNo === row.hunk.startLine2 + 1))
                  ? row.hunk.index
                  : undefined
              }
            >
              <div
                className={`${css.unifiedRow} ${rowClass} ${isSelected ? css.codeRowCommented : ""}`}
              >
                <span
                  className={css.unifiedNum}
                  onClick={(e) => onSelectCommentLine?.(side, lineNo, e.shiftKey)}
                >
                  {isDel ? row.oldLine : ""}
                </span>
                <span
                  className={css.unifiedNum}
                  onClick={(e) => onSelectCommentLine?.(side, lineNo, e.shiftKey)}
                >
                  {isDel ? "" : row.newLine}
                </span>
                <span className={css.unifiedMarker}>{isDel ? "-" : "+"}</span>
                {onSelectCommentLine && (
                  <button
                    type="button"
                    className={css.commentTrigger}
                    aria-label={`${labels.addCommentAria} L${lineNo}`}
                    onClick={(e) => handleCommentClick(e, side, lineNo)}
                  >
                    <StageIcon size={11} />
                  </button>
                )}
                <span className={css.unifiedCode}>
                  {renderHighlightedCodeLine(
                    row.text,
                    isDel ? "del" : "add",
                    isDel ? oldSyntaxMap.get(lineNo) : newSyntaxMap.get(lineNo),
                    wordRanges,
                  )}
                </span>
              </div>
              {showBox && commentSelection && onSubmitComment && onCancelComment && (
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
  );
}
