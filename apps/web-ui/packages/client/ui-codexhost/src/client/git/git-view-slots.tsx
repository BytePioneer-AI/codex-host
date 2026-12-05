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
    ...(labels.loading ? { loading: labels.loading } : {}),
    ...(labels.empty ? { emptyTitle: labels.empty } : {}),
    ...(labels.binaryFile ? { binaryDescription: labels.binaryFile } : {}),
    ...(labels.tooLargeTitle
      ? { tooLargeTitle: labels.tooLargeTitle.replace(/\s*\(\{lines\}[^)]*\)/u, "") }
      : {}),
    ...(labels.tooLargeDescription
      ? { tooLargeDescription: () => labels.tooLargeDescription! }
      : {}),
    ...(labels.forceLoad ? { forceLoad: labels.forceLoad } : {}),
    ...(labels.addComment ? { addCommentAria: labels.addComment } : {}),
    ...(labels.commentRangeHint ? { commentRangeHint: labels.commentRangeHint } : {}),
    ...(labels.commentPlaceholder ? { commentPlaceholder: labels.commentPlaceholder } : {}),
    ...(labels.sendToChat ? { sendToChat: labels.sendToChat } : {}),
    ...(labels.cancel ? { cancel: labels.cancel } : {}),
    ...(labels.stagedBadge ? { scopeStaged: labels.stagedBadge } : {}),
    ...(labels.unstagedBadge ? { scopeUnstaged: labels.unstagedBadge } : {}),
    ...(labels.commitBadge ? { scopeCommit: labels.commitBadge } : {}),
    ...(labels.prevChange ? { prevChange: labels.prevChange } : {}),
    ...(labels.nextChange ? { nextChange: labels.nextChange } : {}),
  };
}

function mapGraphLabels(
  labels?: Partial<GitCommitGraphLabels>,
): Partial<RichGraphLabels> | undefined {
  if (!labels) return undefined;
  return {
    ...(labels.loading ? { loading: labels.loading } : {}),
    ...(labels.empty ? { emptyTitle: labels.empty } : {}),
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
