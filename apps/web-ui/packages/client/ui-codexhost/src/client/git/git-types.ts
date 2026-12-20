/**
 * Shared Git workbench types re-exported from `@codexhost/shared-contracts`
 * plus UI component prop contracts for `GitDiffView` and `GitCommitGraph`.
 */
import type {
  GitCommitNode,
  GitFileEntry,
  GitFileStatus,
  WebGitCommitFilesResult,
  WebGitDiffResult,
} from "@codexhost/shared-contracts";
import type { RoomFeedbackReceipt } from "./room-feedback-model.ts";

export type {
  GitCommitNode,
  GitCommitRef,
  GitDiffScope,
  GitFileEntry,
  GitFileStatus,
  WebGitCommitFilesResult,
  WebGitDiffResult,
} from "@codexhost/shared-contracts";

export interface GitDiffCommentPayload {
  readonly path: string;
  readonly lineStart: number;
  readonly lineEnd: number;
  readonly side: "old" | "new";
  readonly codeSnippet: string;
  readonly note: string;
}

export interface GitDiffViewLabels {
  readonly back: string;
  readonly unified: string;
  readonly split: string;
  readonly viewModeAria: string;
  readonly emptyTitle: string;
  readonly emptyDescription: string;
  readonly loading: string;
  readonly errorTitle: string;
  readonly binaryTitle: string;
  readonly binaryDescription: string;
  readonly tooLargeTitle: string;
  readonly tooLargeDescription: (totalLines: number) => string;
  readonly forceLoad: string;
  readonly noChanges: string;
  readonly expandUp: (count: number) => string;
  readonly expandDown: (count: number) => string;
  readonly expandAll: (count: number) => string;
  readonly addCommentAria: string;
  readonly commentRangeHint: string;
  readonly commentPlaceholder: string;
  readonly sendToChat: string;
  readonly cancel: string;
  readonly draftForOwner: string;
  readonly feedbackPreviewing: string;
  readonly feedbackSend: string;
  readonly feedbackOwner: string;
  readonly feedbackThread: string;
  readonly feedbackTask: string;
  readonly feedbackMessage: string;
  readonly feedbackRange: string;
  readonly feedbackRoom: string;
  readonly feedbackStale: string;
  readonly feedbackAmbiguous: string;
  readonly feedbackUnavailable: string;
  readonly feedbackUnknown: string;
  readonly feedbackFailed: string;
  readonly feedbackRangeTooLong: string;
  readonly feedbackReselect: string;
  readonly scopeStaged: string;
  readonly scopeUnstaged: string;
  readonly scopeHead: string;
  readonly scopeCommit: string;
  readonly statusLabels: Readonly<Record<GitFileStatus, string>>;
  readonly oldSideLabel: string;
  readonly newSideLabel: string;
  readonly prevChange: string;
  readonly nextChange: string;
  readonly prevFile: string;
  readonly nextFile: string;
  readonly fileProgress: (current: number, total: number) => string;
  readonly whitespaceNone: string;
  readonly whitespaceTrim: string;
  readonly whitespaceChanges: string;
  readonly whitespaceAll: string;
  readonly highlightWords: string;
  readonly highlightLines: string;
  readonly highlightNone: string;
  readonly syncScroll: string;
  readonly refresh: string;
  readonly diffSummary: (count: number) => string;
  readonly movedSummary: (count: number) => string;
  readonly unchangedLines: (count: number) => string;
  readonly expandAllUnchanged: string;
  readonly collapseAllUnchanged: string;
  readonly revertHunk: string;
  readonly confirmRevertHunk: string;
  readonly revertHunkConfirm: string;
  readonly stageHunk: string;
  readonly unstageHunk: string;
  readonly stageFile: string;
  readonly unstageFile: string;
  readonly yourVersion: string;
  readonly movedFrom: (line: number) => string;
  readonly movedTo: (line: number) => string;
}

export interface GitDiffViewProps {
  readonly diff: WebGitDiffResult | undefined;
  readonly loading: boolean;
  readonly error?: string;
  readonly mode: "unified" | "split";
  readonly onModeChange: (mode: "unified" | "split") => void;
  readonly onForceLoad?: () => void;
  readonly onSendCommentToChat?: (comment: GitDiffCommentPayload) => void;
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
  readonly emptyTitle: string;
  readonly emptyDescription: string;
  readonly loading: string;
  readonly errorTitle: string;
  readonly loadMore: string;
  readonly loadingMore: string;
  readonly loadingFiles: string;
  readonly noChangedFiles: string;
  readonly filesChanged: (count: number) => string;
  readonly copySha: string;
  readonly copiedSha: string;
  readonly headRef: string;
  readonly mergeCommit: string;
  readonly relativeNow: string;
  readonly relativeMinutes: (n: number) => string;
  readonly relativeHours: (n: number) => string;
  readonly relativeDays: (n: number) => string;
  readonly relativeMonths: (n: number) => string;
  readonly relativeYears: (n: number) => string;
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
