/**
 * Connects the Git workbench shell slots to the full `GitDiffView` (Shiki + word-level diff)
 * and `GitCommitGraph` (SVG branch-lane graph) renderers with localized labels.
 */
import type { ReactNode } from "react";
import { GitCommitGraph } from "./GitCommitGraph.tsx";
import { GitDiffView } from "./GitDiffView.tsx";
import type {
  GitCommitGraphLabels as RichGraphLabels,
  GitDiffViewLabels as RichDiffLabels,
} from "./git-types.ts";
import type {
  GitCommitGraphLabels,
  GitCommitGraphProps,
  GitDiffViewLabels,
  GitDiffViewProps,
} from "./git-workbench-types.ts";

function mapDiffLabels(labels?: Partial<GitDiffViewLabels>): Partial<RichDiffLabels> | undefined {
  if (!labels) return undefined;
  return {
    ...(labels.back ? { back: labels.back } : {}),
    ...(labels.unified ? { unified: labels.unified } : {}),
    ...(labels.split ? { split: labels.split } : {}),
    ...(labels.viewModeAria ? { viewModeAria: labels.viewModeAria } : {}),
    ...(labels.loading ? { loading: labels.loading } : {}),
    ...(labels.empty ? { emptyTitle: labels.empty } : {}),
    ...(labels.emptyDescription ? { emptyDescription: labels.emptyDescription } : {}),
    ...(labels.errorTitle ? { errorTitle: labels.errorTitle } : {}),
    ...(labels.binaryTitle ? { binaryTitle: labels.binaryTitle } : {}),
    ...(labels.binaryFile ? { binaryDescription: labels.binaryFile } : {}),
    ...(labels.tooLargeTitle
      ? { tooLargeTitle: labels.tooLargeTitle.replace(/\s*[（(][^）)]*\{lines\}[^）)]*[）)]/u, "") }
      : {}),
    ...(labels.tooLargeDescription
      ? { tooLargeDescription: () => labels.tooLargeDescription! }
      : {}),
    ...(labels.forceLoad ? { forceLoad: labels.forceLoad } : {}),
    ...(labels.noChanges ? { noChanges: labels.noChanges } : {}),
    ...(labels.addComment ? { addCommentAria: labels.addComment } : {}),
    ...(labels.commentRangeHint ? { commentRangeHint: labels.commentRangeHint } : {}),
    ...(labels.commentPlaceholder ? { commentPlaceholder: labels.commentPlaceholder } : {}),
    ...(labels.sendToChat ? { sendToChat: labels.sendToChat } : {}),
    ...(labels.cancel ? { cancel: labels.cancel } : {}),
    ...(labels.draftForOwner ? { draftForOwner: labels.draftForOwner } : {}),
    ...(labels.feedbackPreviewing ? { feedbackPreviewing: labels.feedbackPreviewing } : {}),
    ...(labels.feedbackSend ? { feedbackSend: labels.feedbackSend } : {}),
    ...(labels.feedbackOwner ? { feedbackOwner: labels.feedbackOwner } : {}),
    ...(labels.feedbackThread ? { feedbackThread: labels.feedbackThread } : {}),
    ...(labels.feedbackTask ? { feedbackTask: labels.feedbackTask } : {}),
    ...(labels.feedbackMessage ? { feedbackMessage: labels.feedbackMessage } : {}),
    ...(labels.feedbackRange ? { feedbackRange: labels.feedbackRange } : {}),
    ...(labels.feedbackRoom ? { feedbackRoom: labels.feedbackRoom } : {}),
    ...(labels.feedbackStale ? { feedbackStale: labels.feedbackStale } : {}),
    ...(labels.feedbackAmbiguous ? { feedbackAmbiguous: labels.feedbackAmbiguous } : {}),
    ...(labels.feedbackUnavailable ? { feedbackUnavailable: labels.feedbackUnavailable } : {}),
    ...(labels.feedbackUnknown ? { feedbackUnknown: labels.feedbackUnknown } : {}),
    ...(labels.feedbackFailed ? { feedbackFailed: labels.feedbackFailed } : {}),
    ...(labels.feedbackRangeTooLong ? { feedbackRangeTooLong: labels.feedbackRangeTooLong } : {}),
    ...(labels.feedbackReselect ? { feedbackReselect: labels.feedbackReselect } : {}),
    ...(labels.stagedBadge ? { scopeStaged: labels.stagedBadge } : {}),
    ...(labels.unstagedBadge ? { scopeUnstaged: labels.unstagedBadge } : {}),
    ...(labels.headBadge ? { scopeHead: labels.headBadge } : {}),
    ...(labels.commitBadge ? { scopeCommit: labels.commitBadge } : {}),
    ...(labels.prevChange ? { prevChange: labels.prevChange } : {}),
    ...(labels.nextChange ? { nextChange: labels.nextChange } : {}),
    ...(labels.prevFile ? { prevFile: labels.prevFile } : {}),
    ...(labels.nextFile ? { nextFile: labels.nextFile } : {}),
    ...(labels.fileProgress ? { fileProgress: labels.fileProgress } : {}),
    ...(labels.whitespaceNone ? { whitespaceNone: labels.whitespaceNone } : {}),
    ...(labels.whitespaceTrim ? { whitespaceTrim: labels.whitespaceTrim } : {}),
    ...(labels.whitespaceChanges ? { whitespaceChanges: labels.whitespaceChanges } : {}),
    ...(labels.whitespaceAll ? { whitespaceAll: labels.whitespaceAll } : {}),
    ...(labels.highlightWords ? { highlightWords: labels.highlightWords } : {}),
    ...(labels.highlightLines ? { highlightLines: labels.highlightLines } : {}),
    ...(labels.highlightNone ? { highlightNone: labels.highlightNone } : {}),
    ...(labels.syncScroll ? { syncScroll: labels.syncScroll } : {}),
    ...(labels.refresh ? { refresh: labels.refresh } : {}),
    ...(labels.diffSummary ? { diffSummary: labels.diffSummary } : {}),
    ...(labels.movedSummary ? { movedSummary: labels.movedSummary } : {}),
    ...(labels.unchangedLines ? { unchangedLines: labels.unchangedLines } : {}),
    ...(labels.expandAllUnchanged ? { expandAllUnchanged: labels.expandAllUnchanged } : {}),
    ...(labels.collapseAllUnchanged ? { collapseAllUnchanged: labels.collapseAllUnchanged } : {}),
    ...(labels.expandUp ? { expandUp: labels.expandUp } : {}),
    ...(labels.expandDown ? { expandDown: labels.expandDown } : {}),
    ...(labels.revertHunk ? { revertHunk: labels.revertHunk } : {}),
    ...(labels.confirmRevertHunk ? { confirmRevertHunk: labels.confirmRevertHunk } : {}),
    ...(labels.revertHunkConfirm ? { revertHunkConfirm: labels.revertHunkConfirm } : {}),
    ...(labels.stageHunk ? { stageHunk: labels.stageHunk } : {}),
    ...(labels.unstageHunk ? { unstageHunk: labels.unstageHunk } : {}),
    ...(labels.stageFile ? { stageFile: labels.stageFile } : {}),
    ...(labels.unstageFile ? { unstageFile: labels.unstageFile } : {}),
    ...(labels.yourVersion ? { yourVersion: labels.yourVersion } : {}),
    ...(labels.movedFrom ? { movedFrom: labels.movedFrom } : {}),
    ...(labels.movedTo ? { movedTo: labels.movedTo } : {}),
  };
}

function mapGraphLabels(
  labels?: Partial<GitCommitGraphLabels>,
): Partial<RichGraphLabels> | undefined {
  if (!labels) return undefined;
  return {
    ...(labels.loading ? { loading: labels.loading } : {}),
    ...(labels.empty ? { emptyTitle: labels.empty } : {}),
    ...(labels.emptyDescription ? { emptyDescription: labels.emptyDescription } : {}),
    ...(labels.errorTitle ? { errorTitle: labels.errorTitle } : {}),
    ...(labels.loadMore ? { loadMore: labels.loadMore } : {}),
    ...(labels.loadingMore ? { loadingMore: labels.loadingMore } : {}),
    ...(labels.loadingFiles ? { loadingFiles: labels.loadingFiles } : {}),
    ...(labels.noFiles ? { noChangedFiles: labels.noFiles } : {}),
    ...(labels.filesChanged ? { filesChanged: labels.filesChanged } : {}),
    ...(labels.mergeCommit ? { mergeCommit: labels.mergeCommit } : {}),
    ...(labels.copySha ? { copySha: labels.copySha } : {}),
    ...(labels.copiedSha ? { copiedSha: labels.copiedSha } : {}),
    ...(labels.relativeNow ? { relativeNow: labels.relativeNow } : {}),
    ...(labels.relativeMinutes ? { relativeMinutes: labels.relativeMinutes } : {}),
    ...(labels.relativeHours ? { relativeHours: labels.relativeHours } : {}),
    ...(labels.relativeDays ? { relativeDays: labels.relativeDays } : {}),
    ...(labels.relativeMonths ? { relativeMonths: labels.relativeMonths } : {}),
    ...(labels.relativeYears ? { relativeYears: labels.relativeYears } : {}),
  };
}

export function GitDiffViewSlot({ labels, ...rest }: GitDiffViewProps): ReactNode {
  return <GitDiffView {...rest} labels={mapDiffLabels(labels)} />;
}

export function GitCommitGraphSlot({ labels, ...rest }: GitCommitGraphProps): ReactNode {
  return <GitCommitGraph {...rest} labels={mapGraphLabels(labels)} />;
}
