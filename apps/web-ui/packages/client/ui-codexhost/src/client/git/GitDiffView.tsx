/**
 * JetBrains-style Git Diff View orchestrator:
 * - Uses the ported OpenIdea/IntelliJ `comparison/` engine (`buildComparisonModel`)
 *   with 4 whitespace-ignore modes, 3 highlight granularities, word-level diffs,
 *   and moved-code-block detection
 * - Renders `GitDiffToolbar`, `GitSplitDiffPane` (30px SVG Bezier ribbons, `>>`
 *   hunk revert, hunk tri-state staging checkboxes, Overview Ruler), or
 *   `GitUnifiedDiffPane` (single-column / mobile)
 * - Preserves Shiki syntax highlighting and AI `InlineCommentComposer`
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Button,
  FileTypeIcon,
  languageForPath,
  useCodeHighlighter,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  buildComparisonModel,
  buildHunkPatch,
  computeHunkStagingStates,
  stepExpandFold,
  type FoldExpandDirection,
  type FoldExpansionState,
  type HighlightGranularity,
  type UnchangedFoldRegion,
  type WhitespaceIgnoreMode,
} from "./diff-ribbons.ts";
import { parseUnifiedPatch } from "./git-diff-parser.ts";
import { buildDocumentSyntaxMaps, type CommentSelection } from "./git-diff-render-helpers.tsx";
import { GitDiffToolbar } from "./GitDiffToolbar.tsx";
import { GitSplitDiffPane, type GitSplitDiffPaneHandle } from "./GitSplitDiffPane.tsx";
import { GitUnifiedDiffPane, type GitUnifiedDiffPaneHandle } from "./GitUnifiedDiffPane.tsx";
import { DiffEmptyIcon } from "./git-workbench-icons.tsx";
import type { GitDiffCommentPayload, GitDiffViewLabels, GitDiffViewProps } from "./git-types.ts";
import { GitDiffFeedbackContext } from "./room-feedback-context.ts";
import { resolveRoomFeedbackIdentity } from "./room-feedback-model.ts";
import css from "./GitDiffView.module.css";

const DEFAULT_LABELS: GitDiffViewLabels = {
  back: "Back",
  unified: "Unified",
  split: "Split",
  viewModeAria: "Diff view mode",
  emptyTitle: "No file selected",
  emptyDescription: "Choose a changed file or commit file to inspect its diff.",
  loading: "Loading diff…",
  errorTitle: "Failed to load diff",
  binaryTitle: "Binary file",
  binaryDescription: "Text diff preview is not available for binary files.",
  tooLargeTitle: "Diff hidden for performance",
  tooLargeDescription: (totalLines: number) =>
    `This diff spans ${totalLines.toLocaleString()} lines and was paused to keep the editor responsive.`,
  forceLoad: "Load full diff",
  noChanges: "No textual changes in this file.",
  expandUp: (count: number) => `Expand ${count} lines above`,
  expandDown: (count: number) => `Expand ${count} lines below`,
  expandAll: (count: number) => `Expand all ${count} lines`,
  addCommentAria: "Add inline comment for AI",
  commentRangeHint: "Shift-click another line number to select a range",
  commentPlaceholder: "Describe what to change or ask AI about these lines…",
  sendToChat: "Send to AI",
  cancel: "Cancel",
  draftForOwner: "Draft for owner",
  feedbackPreviewing: "Matching owner…",
  feedbackSend: "Send",
  feedbackOwner: "Owner",
  feedbackThread: "Thread",
  feedbackTask: "Task",
  feedbackMessage: "Message",
  feedbackRange: "Range",
  feedbackRoom: "Room",
  feedbackStale: "The diff or owner changed.",
  feedbackAmbiguous: "More than one owner matches.",
  feedbackUnavailable: "No matching task owner is available. You can still add this to chat.",
  feedbackUnknown: "Send status is unknown. Do not resend.",
  feedbackFailed: "Could not preview owner feedback.",
  feedbackRangeTooLong: "Select at most 100 lines.",
  feedbackReselect: "Select the lines again.",
  scopeStaged: "Staged",
  scopeUnstaged: "Working tree",
  scopeHead: "HEAD ↔ Your version",
  scopeCommit: "Commit",
  statusLabels: {
    added: "A",
    modified: "M",
    deleted: "D",
    renamed: "R",
    copied: "C",
    untracked: "U",
    conflicted: "!",
  },
  oldSideLabel: "HEAD",
  newSideLabel: "Your version",
  prevChange: "Previous difference",
  nextChange: "Next difference",
  prevFile: "Previous file",
  nextFile: "Next file",
  fileProgress: (current, total) => `${current}/${total} files`,
  whitespaceNone: "Do not ignore",
  whitespaceTrim: "Trim leading/trailing",
  whitespaceChanges: "Ignore whitespace changes",
  whitespaceAll: "Ignore all whitespace",
  highlightWords: "Highlight words",
  highlightLines: "Highlight lines",
  highlightNone: "Do not highlight",
  syncScroll: "Synchronize scrolling",
  refresh: "Refresh diff",
  diffSummary: (count) => `${count} differences`,
  movedSummary: (count) => `${count} moved block(s)`,
  unchangedLines: (count) => `${count} unchanged lines`,
  expandAllUnchanged: "Expand all unchanged lines",
  collapseAllUnchanged: "Collapse unchanged lines",
  revertHunk: "Revert this change",
  confirmRevertHunk: "Confirm",
  revertHunkConfirm: "Click again to confirm revert",
  stageHunk: "Stage this hunk",
  unstageHunk: "Unstage this hunk",
  stageFile: "Stage entire file",
  unstageFile: "Unstage entire file",
  yourVersion: "Your version",
  movedFrom: (line) => `Moved from line ${line}`,
  movedTo: (line) => `Moved to line ${line}`,
};

function reconstructFallbackTexts(patch: string): { oldText: string; newText: string } {
  const hunks = parseUnifiedPatch(patch);
  const oldLines: string[] = [];
  const newLines: string[] = [];
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.kind === "context") {
        oldLines.push(line.text);
        newLines.push(line.text);
      } else if (line.kind === "del") {
        oldLines.push(line.text);
      } else {
        newLines.push(line.text);
      }
    }
  }
  return {
    oldText: oldLines.length > 0 ? `${oldLines.join("\n")}\n` : "",
    newText: newLines.length > 0 ? `${newLines.join("\n")}\n` : "",
  };
}

export function GitDiffView({
  diff,
  loading,
  error,
  mode,
  onModeChange,
  onForceLoad,
  onSendCommentToChat,
  onFeedbackReceipt,
  onBack,
  compactHeader = false,
  headSha,
  repoRoot,
  branch,
  detached = false,
  canWrite = false,
  busy = false,
  fileStagedState,
  fileIndex,
  fileCount,
  onPrevFile,
  onNextFile,
  onToggleFileStage,
  onApplyPatch,
  onRefresh,
  labels: labelOverrides,
}: GitDiffViewProps): ReactNode {
  const labels = useMemo<GitDiffViewLabels>(
    () => ({
      ...DEFAULT_LABELS,
      ...labelOverrides,
      statusLabels: {
        ...DEFAULT_LABELS.statusLabels,
        ...labelOverrides?.statusLabels,
      },
    }),
    [labelOverrides],
  );

  const [whitespace, setWhitespace] = useState<WhitespaceIgnoreMode>("none");
  const [granularity, setGranularity] = useState<HighlightGranularity>("words");
  const [syncScroll, setSyncScroll] = useState(true);
  const [expandAllUnchanged, setExpandAllUnchanged] = useState(false);
  const [foldExpansions, setFoldExpansions] = useState<
    Readonly<Record<string, FoldExpansionState | undefined>>
  >({});
  const [activeHunkIndex, setActiveHunkIndex] = useState<number>(0);
  const [activeMovedIdx, setActiveMovedIdx] = useState<number>(0);
  const [commentSelection, setCommentSelection] = useState<CommentSelection | null>(null);
  const [feedbackUnsupported, setFeedbackUnsupported] = useState(false);

  const splitRef = useRef<GitSplitDiffPaneHandle | null>(null);
  const unifiedRef = useRef<GitUnifiedDiffPaneHandle | null>(null);

  const feedbackIdentity = useMemo(
    () =>
      resolveRoomFeedbackIdentity({
        diff,
        repoRoot,
        branch,
        detached,
        headSha,
      }),
    [diff, repoRoot, branch, detached, headSha],
  );

  // Reset hunk cursor, per-fold step expansions & inline comment draft when switching files or scopes.
  useEffect(() => {
    setActiveHunkIndex(0);
    setActiveMovedIdx(0);
    setCommentSelection(null);
    setFoldExpansions({});
  }, [diff?.path, diff?.scope, diff?.commitSha, diff?.patch, headSha, repoRoot, branch]);

  const handleToggleExpandAllUnchanged = useCallback(() => {
    setExpandAllUnchanged((prev) => {
      if (prev) setFoldExpansions({});
      return !prev;
    });
  }, []);

  const handleExpandFold = useCallback(
    (fold: UnchangedFoldRegion, direction: FoldExpandDirection) => {
      setFoldExpansions((prev) => stepExpandFold(prev, fold, direction));
    },
    [],
  );

  const lang = useMemo(() => (diff?.path ? languageForPath(diff.path) : undefined), [diff?.path]);
  const highlighter = useCodeHighlighter(lang);

  const hasFullContent =
    diff !== undefined && (diff.oldContent !== undefined || diff.newContent !== undefined);

  const { oldRaw, newRaw } = useMemo(() => {
    if (!diff || diff.binary || diff.tooLarge) {
      return { oldRaw: "", newRaw: "" };
    }
    if (hasFullContent) {
      return {
        oldRaw: diff.oldContent ?? "",
        newRaw: diff.newContent ?? "",
      };
    }
    const fallback = reconstructFallbackTexts(diff.patch);
    return { oldRaw: fallback.oldText, newRaw: fallback.newText };
  }, [diff, hasFullContent]);

  const model = useMemo(
    () => buildComparisonModel(oldRaw, newRaw, { whitespace, granularity }),
    [oldRaw, newRaw, whitespace, granularity],
  );

  // Compute exact (default-whitespace) hunks & staging states for accurate `git apply`.
  const exactModel = useMemo(
    () =>
      whitespace === "none"
        ? model
        : buildComparisonModel(oldRaw, newRaw, { whitespace: "none", granularity: "lines" }),
    [whitespace, model, oldRaw, newRaw],
  );

  const stagingStates = useMemo(
    () =>
      computeHunkStagingStates(
        oldRaw,
        diff?.indexContent,
        newRaw,
        model.hunks,
        fileStagedState === "checked" || diff?.scope === "staged",
      ),
    [oldRaw, diff?.indexContent, diff?.scope, newRaw, model.hunks, fileStagedState],
  );

  const { oldMap: oldSyntaxMap, newMap: newSyntaxMap } = useMemo(
    () => buildDocumentSyntaxMaps(highlighter, model.oldLines, model.newLines),
    [highlighter, model.oldLines, model.newLines],
  );

  const handleJumpHunk = useCallback(
    (nextIndex: number) => {
      if (model.hunks.length === 0) return;
      const wrapped = ((nextIndex % model.hunks.length) + model.hunks.length) % model.hunks.length;
      setActiveHunkIndex(wrapped);
      if (mode === "split") {
        splitRef.current?.scrollToHunk(wrapped);
      } else {
        unifiedRef.current?.scrollToHunk(wrapped);
      }
    },
    [model.hunks.length, mode],
  );

  const handlePrevDiff = useCallback(() => {
    handleJumpHunk(activeHunkIndex - 1);
  }, [activeHunkIndex, handleJumpHunk]);

  const handleNextDiff = useCallback(() => {
    handleJumpHunk(activeHunkIndex + 1);
  }, [activeHunkIndex, handleJumpHunk]);

  const handleJumpNextMoved = useCallback(() => {
    if (model.movedBlocks.length === 0) return;
    const nextIdx = activeMovedIdx % model.movedBlocks.length;
    const mb = model.movedBlocks[nextIdx];
    setActiveMovedIdx((nextIdx + 1) % model.movedBlocks.length);
    if (mb) {
      splitRef.current?.scrollToMovedBlock(mb.id);
    }
  }, [activeMovedIdx, model.movedBlocks]);

  // Writable flags for hunk checkboxes and `>>` revert arrows.
  const isWorkingScope = diff?.scope === "head" || diff?.scope === "unstaged";
  const canStageHunks =
    canWrite &&
    hasFullContent &&
    diff?.scope === "head" &&
    diff.status !== "conflicted" &&
    (onApplyPatch !== undefined || onToggleFileStage !== undefined);
  const canRevertHunks =
    canWrite &&
    hasFullContent &&
    isWorkingScope &&
    diff !== undefined &&
    diff.status !== "untracked" &&
    diff.status !== "added" &&
    diff.status !== "deleted" &&
    diff.status !== "conflicted" &&
    onApplyPatch !== undefined;

  const handleToggleHunkStage = useCallback(
    (hunkIndex: number, nextChecked: boolean) => {
      if (!diff) return;
      if (diff.status === "untracked" || diff.status === "added" || diff.status === "deleted") {
        onToggleFileStage?.(nextChecked);
        return;
      }
      if (!onApplyPatch) return;

      const hunk = model.hunks[hunkIndex];
      const stageInfo = stagingStates[hunkIndex];
      if (!hunk) return;

      // When whitespace ignore is active, match against exact-whitespace hunk if possible.
      const targetHunk =
        whitespace === "none"
          ? hunk
          : (exactModel.hunks.find(
              (eh) => eh.startLine1 <= hunk.endLine1 && eh.endLine1 >= hunk.startLine1,
            ) ?? hunk);
      const targetStageInfo =
        whitespace === "none"
          ? stageInfo
          : computeHunkStagingStates(
              oldRaw,
              diff.indexContent,
              newRaw,
              [targetHunk],
              fileStagedState === "checked",
            )[0];

      const patch = buildHunkPatch({
        path: diff.path,
        mode: nextChecked ? "stage" : "unstage",
        oldRaw,
        indexRaw: diff.indexContent,
        newRaw,
        hunk: targetHunk,
        stagingInfo: targetStageInfo,
      });
      if (patch) {
        onApplyPatch(patch, nextChecked ? "stage" : "unstage");
      } else {
        onToggleFileStage?.(nextChecked);
      }
    },
    [
      diff,
      exactModel.hunks,
      fileStagedState,
      model.hunks,
      newRaw,
      oldRaw,
      onApplyPatch,
      onToggleFileStage,
      stagingStates,
      whitespace,
    ],
  );

  const handleRevertHunk = useCallback(
    (hunkIndex: number) => {
      if (!diff || !onApplyPatch) return;
      const hunk = model.hunks[hunkIndex];
      if (!hunk) return;
      const targetHunk =
        whitespace === "none"
          ? hunk
          : (exactModel.hunks.find(
              (eh) => eh.startLine2 <= hunk.endLine2 && eh.endLine2 >= hunk.startLine2,
            ) ?? hunk);

      const patch = buildHunkPatch({
        path: diff.path,
        mode: "revert",
        oldRaw,
        indexRaw: diff.indexContent,
        newRaw,
        hunk: targetHunk,
      });
      if (patch) {
        onApplyPatch(patch, "revert");
      }
    },
    [diff, exactModel.hunks, model.hunks, newRaw, oldRaw, onApplyPatch, whitespace],
  );

  const handleSelectCommentLine = useCallback(
    (side: "old" | "new", lineNumber: number, shiftKey: boolean) => {
      setCommentSelection((prev) => {
        if (shiftKey && prev && prev.side === side) {
          return {
            side,
            anchorLine: prev.anchorLine,
            lineStart: Math.min(prev.anchorLine, lineNumber),
            lineEnd: Math.max(prev.anchorLine, lineNumber),
          };
        }
        return { side, anchorLine: lineNumber, lineStart: lineNumber, lineEnd: lineNumber };
      });
    },
    [],
  );

  const handleSubmitComment = useCallback(
    (payload: GitDiffCommentPayload) => {
      onSendCommentToChat?.(payload);
      setCommentSelection(null);
    },
    [onSendCommentToChat],
  );

  const handleCancelComment = () => {
    setCommentSelection((current) => (current === commentSelection ? null : current));
  };

  // Left/right version headers matching Screenshot 2 (`c9f223e7 path` | `[✓] 当前版本`).
  const leftHeaderLabel = useMemo(() => {
    if (!diff) return "";
    const oldPath = diff.originalPath ?? diff.path;
    if (diff.scope === "commit") {
      const parentRef = diff.commitSha ? `${diff.commitSha.slice(0, 7)}^` : labels.oldSideLabel;
      return `${parentRef} ${oldPath}`;
    }
    const shortHead = headSha ? headSha.slice(0, 7) : "HEAD";
    return `${shortHead} ${oldPath}`;
  }, [diff, headSha, labels.oldSideLabel]);

  const rightHeaderLabel = useMemo(() => {
    if (!diff) return "";
    if (diff.scope === "commit") {
      return diff.commitSha ? `${diff.commitSha.slice(0, 7)} ${diff.path}` : diff.path;
    }
    if (diff.scope === "staged") return labels.scopeStaged;
    return labels.yourVersion;
  }, [diff, labels.scopeStaged, labels.yourVersion]);

  const showModeToggle = onBack === undefined;

  if (!diff && !loading && !error) {
    return (
      <div className={css.root}>
        <div className={css.centerState}>
          <DiffEmptyIcon size={28} className={css.emptyIcon} />
          <div className={css.stateTitle}>{labels.emptyTitle}</div>
          <div className={css.stateDesc}>{labels.emptyDescription}</div>
        </div>
      </div>
    );
  }

  return (
    <GitDiffFeedbackContext.Provider
      value={{
        identity: feedbackIdentity,
        unsupported: feedbackUnsupported,
        onUnsupported: () => setFeedbackUnsupported(true),
        onReceipt: onFeedbackReceipt,
      }}
    >
    <div className={css.root}>
      {/* Compact mobile/single-pane file header when open-tab bar is not shown */}
      {!compactHeader && diff && (
        <div className={css.fileTitleBar}>
          <FileTypeIcon path={diff.path} size={14} className={css.fileTitleIcon} />
          <span className={css.fileTitlePath} title={diff.path}>
            {diff.path}
          </span>
          <span className={css.fileTitleStats}>
            {diff.additions > 0 && <span className={css.statAdd}>+{diff.additions}</span>}
            {diff.deletions > 0 && <span className={css.statDel}>-{diff.deletions}</span>}
          </span>
        </div>
      )}

      <GitDiffToolbar
        mode={mode}
        showModeToggle={showModeToggle}
        whitespace={whitespace}
        granularity={granularity}
        syncScroll={syncScroll}
        expandAllUnchanged={expandAllUnchanged}
        hasFolds={model.folds.length > 0}
        diffCount={model.hunks.length}
        activeHunkIndex={model.hunks.length > 0 ? activeHunkIndex : -1}
        movedCount={model.movedBlocks.length}
        fileIndex={fileIndex}
        fileCount={fileCount}
        loading={loading}
        labels={labels}
        onBack={onBack}
        onPrevDiff={handlePrevDiff}
        onNextDiff={handleNextDiff}
        onPrevFile={onPrevFile}
        onNextFile={onNextFile}
        onModeChange={onModeChange}
        onWhitespaceChange={setWhitespace}
        onGranularityChange={setGranularity}
        onToggleSyncScroll={() => setSyncScroll((prev) => !prev)}
        onToggleExpandAllUnchanged={handleToggleExpandAllUnchanged}
        onJumpNextMoved={handleJumpNextMoved}
        onRefresh={onRefresh}
      />

      {loading && !diff ? (
        <div className={css.centerState}>{labels.loading}</div>
      ) : error ? (
        <div className={css.centerState}>
          <div className={css.stateTitle}>{labels.errorTitle}</div>
          <div className={css.stateDesc}>{error}</div>
        </div>
      ) : !diff ? (
        <div className={css.centerState}>{labels.emptyTitle}</div>
      ) : diff.binary ? (
        <div className={css.centerState}>
          <div className={css.stateTitle}>{labels.binaryTitle}</div>
          <div className={css.stateDesc}>{labels.binaryDescription}</div>
        </div>
      ) : diff.tooLarge ? (
        <div className={css.centerState}>
          <div className={css.stateTitle}>{labels.tooLargeTitle}</div>
          <div className={css.stateDesc}>{labels.tooLargeDescription(diff.totalLines)}</div>
          {onForceLoad && (
            <Button size="sm" variant="ghost" onClick={onForceLoad}>
              {labels.forceLoad}
            </Button>
          )}
        </div>
      ) : model.hunks.length === 0 && model.oldLines.length === 0 && model.newLines.length === 0 ? (
        <div className={css.centerState}>{labels.noChanges}</div>
      ) : mode === "split" && showModeToggle ? (
        <GitSplitDiffPane
          ref={splitRef}
          path={diff.path}
          model={model}
          stagingStates={stagingStates}
          oldSyntaxMap={oldSyntaxMap}
          newSyntaxMap={newSyntaxMap}
          granularity={granularity}
          syncScroll={syncScroll}
          expandAllUnchanged={expandAllUnchanged}
          foldExpansions={foldExpansions}
          leftHeaderLabel={leftHeaderLabel}
          rightHeaderLabel={rightHeaderLabel}
          canStageHunks={canStageHunks}
          canRevertHunks={canRevertHunks}
          busy={busy}
          fileStagedState={fileStagedState}
          activeHunkIndex={activeHunkIndex}
          commentSelection={commentSelection}
          labels={labels}
          onExpandFold={handleExpandFold}
          onToggleFileStage={onToggleFileStage}
          onToggleHunkStage={handleToggleHunkStage}
          onRevertHunk={handleRevertHunk}
          onSelectCommentLine={onSendCommentToChat ? handleSelectCommentLine : undefined}
          onSubmitComment={handleSubmitComment}
          onCancelComment={handleCancelComment}
        />
      ) : (
        <GitUnifiedDiffPane
          ref={unifiedRef}
          path={diff.path}
          model={model}
          stagingStates={stagingStates}
          oldSyntaxMap={oldSyntaxMap}
          newSyntaxMap={newSyntaxMap}
          granularity={granularity}
          expandAllUnchanged={expandAllUnchanged}
          foldExpansions={foldExpansions}
          canStageHunks={canStageHunks}
          canRevertHunks={canRevertHunks}
          busy={busy}
          activeHunkIndex={activeHunkIndex}
          commentSelection={commentSelection}
          labels={labels}
          onExpandFold={handleExpandFold}
          onToggleHunkStage={handleToggleHunkStage}
          onRevertHunk={handleRevertHunk}
          onSelectCommentLine={onSendCommentToChat ? handleSelectCommentLine : undefined}
          onSubmitComment={handleSubmitComment}
          onCancelComment={handleCancelComment}
        />
      )}
    </div>
    </GitDiffFeedbackContext.Provider>
  );
}
