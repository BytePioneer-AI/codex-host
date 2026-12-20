/**
 * Workbench types re-exported from `@codexhost/shared-contracts` plus local UI state enums.
 */
import type {
  GitCommitNode,
  GitFileEntry,
  WebGitCommitFilesResult,
  WebGitDiffResult,
} from "@codexhost/shared-contracts";
import type { RoomFeedbackReceipt } from "./room-feedback-model.ts";

export {
  WEB_GIT_ERROR_CODES,
  WEB_GIT_METHODS,
  type GitApplyPatchMode,
  type GitBranchInfo,
  type GitCommitNode,
  type GitCommitRef,
  type GitDiffScope,
  type GitDiffTotals,
  type GitFileEntry,
  type GitFileStatus,
  type GitInProgressOperation,
  type GitRepoDescriptor,
  type GitRepoKind,
  type GitStashEntry,
  type WebGitAbortOperationParams,
  type WebGitAddRepoParams,
  type WebGitApplyPatchParams,
  type WebGitBranchesParams,
  type WebGitBranchesResult,
  type WebGitCheckoutParams,
  type WebGitCheckoutResult,
  type WebGitCommitFilesParams,
  type WebGitCommitFilesResult,
  type WebGitCommitParams,
  type WebGitCommitResult,
  type WebGitDiffParams,
  type WebGitDiffResult,
  type WebGitDiscardParams,
  type WebGitErrorCode as GitErrorCode,
  type WebGitLogParams,
  type WebGitLogResult,
  type WebGitMethod as WebGitMethodName,
  type WebGitOkResult,
  type WebGitPullParams,
  type WebGitPushParams,
  type WebGitRemoveRepoParams,
  type WebGitReposParams,
  type WebGitReposResult,
  type WebGitStageParams,
  type WebGitStashListParams,
  type WebGitStashListResult,
  type WebGitStashPushParams,
  type WebGitStashRefParams,
  type WebGitStatusParams,
  type WebGitStatusResult,
  type WebGitSyncResult,
  type WebGitUnstageParams,
} from "@codexhost/shared-contracts";

export type GitDiffMode = "unified" | "split";

export type GitFileViewMode = "tree" | "flat";

export type GitWorkbenchSection = "changes" | "commits";

export type GitDiffTarget =
  | {
      readonly scope: "head" | "staged" | "unstaged";
      readonly path: string;
      readonly repoRoot?: string;
    }
  | {
      readonly scope: "commit";
      readonly sha: string;
      readonly path: string;
      readonly repoRoot?: string;
      readonly stashRef?: string;
    };

export interface GitDirectoryEntry {
  readonly name: string;
  readonly path: string;
  readonly hidden?: boolean;
}

export interface GitDirectoryListing {
  readonly path: string;
  readonly home?: string;
  readonly crumbs: readonly GitDirectoryEntry[];
  readonly entries: readonly GitDirectoryEntry[];
}

export interface GitDiffLineComment {
  readonly path: string;
  readonly lineStart: number;
  readonly lineEnd: number;
  readonly side: "old" | "new";
  readonly codeSnippet: string;
  readonly note: string;
}

export interface GitDiffViewLabels {
  readonly back?: string;
  readonly unified?: string;
  readonly split?: string;
  readonly viewModeAria?: string;
  readonly loading?: string;
  readonly empty?: string;
  readonly emptyDescription?: string;
  readonly errorTitle?: string;
  readonly binaryTitle?: string;
  readonly binaryFile?: string;
  readonly tooLargeTitle?: string;
  readonly tooLargeDescription?: string;
  readonly forceLoad?: string;
  readonly noChanges?: string;
  readonly expandContext?: string;
  readonly addComment?: string;
  readonly commentRangeHint?: string;
  readonly commentPlaceholder?: string;
  readonly sendToChat?: string;
  readonly cancel?: string;
  readonly draftForOwner?: string;
  readonly feedbackPreviewing?: string;
  readonly feedbackSend?: string;
  readonly feedbackOwner?: string;
  readonly feedbackThread?: string;
  readonly feedbackTask?: string;
  readonly feedbackMessage?: string;
  readonly feedbackRange?: string;
  readonly feedbackRoom?: string;
  readonly feedbackStale?: string;
  readonly feedbackAmbiguous?: string;
  readonly feedbackUnavailable?: string;
  readonly feedbackUnknown?: string;
  readonly feedbackFailed?: string;
  readonly feedbackRangeTooLong?: string;
  readonly feedbackReselect?: string;
  readonly stagedBadge?: string;
  readonly unstagedBadge?: string;
  readonly headBadge?: string;
  readonly commitBadge?: string;
  readonly prevChange?: string;
  readonly nextChange?: string;
  readonly prevFile?: string;
  readonly nextFile?: string;
  readonly fileProgress?: (current: number, total: number) => string;
  readonly whitespaceNone?: string;
  readonly whitespaceTrim?: string;
  readonly whitespaceChanges?: string;
  readonly whitespaceAll?: string;
  readonly highlightWords?: string;
  readonly highlightLines?: string;
  readonly highlightNone?: string;
  readonly syncScroll?: string;
  readonly refresh?: string;
  readonly diffSummary?: (count: number) => string;
  readonly movedSummary?: (count: number) => string;
  readonly unchangedLines?: (count: number) => string;
  readonly expandAllUnchanged?: string;
  readonly collapseAllUnchanged?: string;
  readonly expandUp?: (count: number) => string;
  readonly expandDown?: (count: number) => string;
  readonly revertHunk?: string;
  readonly confirmRevertHunk?: string;
  readonly revertHunkConfirm?: string;
  readonly stageHunk?: string;
  readonly unstageHunk?: string;
  readonly stageFile?: string;
  readonly unstageFile?: string;
  readonly yourVersion?: string;
  readonly movedFrom?: (line: number) => string;
  readonly movedTo?: (line: number) => string;
}

export interface GitDiffViewProps {
  readonly diff: WebGitDiffResult | undefined;
  readonly loading: boolean;
  readonly error?: string;
  readonly mode: GitDiffMode;
  readonly onModeChange: (mode: GitDiffMode) => void;
  readonly onForceLoad?: () => void;
  readonly onSendCommentToChat?: (comment: GitDiffLineComment) => void;
  readonly onFeedbackReceipt: (receipt: RoomFeedbackReceipt) => void;
  readonly onBack?: () => void;
  readonly compactHeader?: boolean;
  readonly headSha?: string;
  readonly repoRoot?: string;
  readonly branch?: string;
  readonly detached?: boolean;
  readonly canWrite?: boolean;
  readonly busy?: boolean;
  readonly fileStagedState?: "checked" | "unchecked" | "partial";
  readonly fileIndex?: number;
  readonly fileCount?: number;
  readonly onPrevFile?: () => void;
  readonly onNextFile?: () => void;
  readonly onToggleFileStage?: (stage: boolean) => void;
  readonly onApplyPatch?: (patch: string, mode: "stage" | "unstage" | "revert") => void;
  readonly onRefresh?: () => void;
  readonly labels?: Partial<GitDiffViewLabels>;
}

export interface GitCommitGraphLabels {
  readonly loading?: string;
  readonly empty?: string;
  readonly emptyDescription?: string;
  readonly errorTitle?: string;
  readonly loadMore?: string;
  readonly loadingMore?: string;
  readonly loadingFiles?: string;
  readonly noFiles?: string;
  readonly filesChanged?: (count: number) => string;
  readonly mergeCommit?: string;
  readonly copySha?: string;
  readonly copiedSha?: string;
  readonly relativeNow?: string;
  readonly relativeMinutes?: (n: number) => string;
  readonly relativeHours?: (n: number) => string;
  readonly relativeDays?: (n: number) => string;
  readonly relativeMonths?: (n: number) => string;
  readonly relativeYears?: (n: number) => string;
}

export interface GitCommitGraphProps {
  readonly commits: readonly GitCommitNode[];
  readonly loading: boolean;
  readonly hasMore: boolean;
  readonly loadingMore: boolean;
  readonly error?: string;
  readonly expandedCommitSha?: string;
  readonly commitFilesBySha: Readonly<Record<string, WebGitCommitFilesResult | undefined>>;
  readonly loadingCommitSha?: string;
  readonly selectedCommitFile?: { readonly sha: string; readonly path: string };
  readonly onToggleCommit: (sha: string) => void;
  readonly onSelectCommitFile: (sha: string, file: GitFileEntry) => void;
  readonly onLoadMore: () => void;
  readonly labels?: Partial<GitCommitGraphLabels>;
}
