/**
 * Workbench types re-exported from `@codexhost/shared-contracts` plus local UI state enums.
 */
import type {
  GitCommitNode,
  GitFileEntry,
  WebGitCommitFilesResult,
  WebGitDiffResult,
} from "@codexhost/shared-contracts";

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
  type GitRepoDescriptor,
  type GitRepoKind,
  type GitStashEntry,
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
  | { readonly scope: "staged" | "unstaged"; readonly path: string; readonly repoRoot?: string }
  | {
      readonly scope: "commit";
      readonly sha: string;
      readonly path: string;
      readonly repoRoot?: string;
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
  readonly loading?: string;
  readonly empty?: string;
  readonly binaryFile?: string;
  readonly tooLargeTitle?: string;
  readonly tooLargeDescription?: string;
  readonly forceLoad?: string;
  readonly expandContext?: string;
  readonly addComment?: string;
  readonly commentRangeHint?: string;
  readonly commentPlaceholder?: string;
  readonly sendToChat?: string;
  readonly cancel?: string;
  readonly stagedBadge?: string;
  readonly unstagedBadge?: string;
  readonly commitBadge?: string;
  readonly prevChange?: string;
  readonly nextChange?: string;
}

export interface GitDiffViewProps {
  readonly diff: WebGitDiffResult | undefined;
  readonly loading: boolean;
  readonly error?: string;
  readonly mode: GitDiffMode;
  readonly onModeChange: (mode: GitDiffMode) => void;
  readonly onForceLoad?: () => void;
  readonly onSendCommentToChat?: (comment: GitDiffLineComment) => void;
  readonly onBack?: () => void;
  readonly compactHeader?: boolean;
  readonly labels?: Partial<GitDiffViewLabels>;
}

export interface GitCommitGraphLabels {
  readonly loading?: string;
  readonly empty?: string;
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
