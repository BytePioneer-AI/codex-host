/**
 * Shared Git workbench types mirrored from `@codexhost/shared-contracts` (`web-git.ts`)
 * and component prop contracts for `GitDiffView` and `GitCommitGraph`.
 */

export type GitFileStatus =
  "added" | "modified" | "deleted" | "renamed" | "copied" | "untracked" | "conflicted";

export interface GitFileEntry {
  readonly path: string; // repo-relative POSIX path
  readonly originalPath?: string; // for renamed/copied
  readonly status: GitFileStatus;
  readonly additions?: number;
  readonly deletions?: number;
  readonly binary?: boolean;
}

export type GitDiffScope = "staged" | "unstaged" | "commit";

export interface WebGitDiffResult {
  readonly path: string;
  readonly originalPath?: string;
  readonly status: GitFileStatus;
  readonly scope: GitDiffScope;
  readonly commitSha?: string;
  readonly binary: boolean;
  readonly tooLarge: boolean;
  readonly totalLines: number;
  readonly additions: number;
  readonly deletions: number;
  readonly patch: string;
  /** Optional bounded full contents (<= 256 KiB / 3000 lines) for expanding collapsed context. */
  readonly oldContent?: string;
  readonly newContent?: string;
  readonly truncatedReason?: string;
}

export interface GitCommitRef {
  readonly kind: "head" | "branch" | "remote" | "tag";
  readonly name: string;
}

export interface GitCommitNode {
  readonly sha: string;
  readonly shortSha: string;
  readonly parents: readonly string[];
  readonly subject: string;
  readonly body?: string;
  readonly authorName: string;
  readonly authorEmail?: string;
  readonly authoredAt: string; // ISO 8601
  readonly refs: readonly GitCommitRef[];
}

export interface WebGitCommitFilesResult {
  readonly sha: string;
  readonly shortSha: string;
  readonly subject: string;
  readonly body?: string;
  readonly authorName: string;
  readonly authoredAt: string;
  readonly files: readonly GitFileEntry[];
}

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
  readonly scopeStaged: string;
  readonly scopeUnstaged: string;
  readonly scopeCommit: string;
  readonly statusLabels: Readonly<Record<GitFileStatus, string>>;
  readonly oldSideLabel: string;
  readonly newSideLabel: string;
}

export interface GitDiffViewProps {
  readonly diff: WebGitDiffResult | undefined;
  readonly loading: boolean;
  readonly error?: string;
  readonly mode: "unified" | "split";
  readonly onModeChange: (mode: "unified" | "split") => void;
  readonly onForceLoad?: () => void;
  readonly onSendCommentToChat?: (comment: GitDiffCommentPayload) => void;
  readonly onBack?: () => void; // shown in narrow/mobile layout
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
