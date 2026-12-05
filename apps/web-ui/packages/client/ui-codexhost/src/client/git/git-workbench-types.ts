/**
 * Shared TypeScript contracts for the CodexHost Web Git workbench.
 *
 * Mirrors `packages/shared-contracts/src/web-git.ts` and the UI slot contracts in
 * `design-web-git-workbench.md` so parallel UI worktrees stay strictly aligned.
 */

export const WEB_GIT_METHODS = {
  status: "codexhost/git/status",
  diff: "codexhost/git/diff",
  log: "codexhost/git/log",
  commitFiles: "codexhost/git/commitFiles",
  branches: "codexhost/git/branches",
  stage: "codexhost/git/stage",
  unstage: "codexhost/git/unstage",
  discard: "codexhost/git/discard",
  commit: "codexhost/git/commit",
  push: "codexhost/git/push",
  pull: "codexhost/git/pull",
  checkout: "codexhost/git/checkout",
} as const;

export type WebGitMethodName = (typeof WEB_GIT_METHODS)[keyof typeof WEB_GIT_METHODS];

export type GitErrorCode =
  | "git/invalid-request"
  | "git/invalid-path"
  | "git/not-repo"
  | "git/remote-unsupported"
  | "git/command-failed"
  | "git/timeout";

export type GitFileStatus =
  "added" | "modified" | "deleted" | "renamed" | "copied" | "untracked" | "conflicted";

export interface GitFileEntry {
  readonly path: string;
  readonly originalPath?: string;
  readonly status: GitFileStatus;
  readonly additions?: number;
  readonly deletions?: number;
  readonly binary?: boolean;
}

export interface GitDiffTotals {
  readonly additions: number;
  readonly deletions: number;
}

export interface WebGitStatusParams {
  readonly sessionId: string;
}

export interface WebGitStatusResult {
  readonly isGitRepo: boolean;
  readonly repoRoot?: string;
  readonly branch?: string;
  readonly detached?: boolean;
  readonly headSha?: string;
  readonly upstream?: string;
  readonly ahead: number;
  readonly behind: number;
  readonly staged: readonly GitFileEntry[];
  readonly unstaged: readonly GitFileEntry[];
  readonly conflicted: readonly GitFileEntry[];
  readonly stagedTotals: GitDiffTotals;
  readonly unstagedTotals: GitDiffTotals;
  readonly canWrite: boolean;
  readonly reason?: string;
}

export type GitDiffScope = "staged" | "unstaged" | "commit";

export interface WebGitDiffParams {
  readonly sessionId: string;
  readonly path: string;
  readonly scope: GitDiffScope;
  readonly commitSha?: string;
  readonly force?: boolean;
}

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
  readonly authoredAt: string;
  readonly refs: readonly GitCommitRef[];
}

export interface WebGitLogParams {
  readonly sessionId: string;
  readonly limit?: number;
  readonly skip?: number;
  readonly all?: boolean;
}

export interface WebGitLogResult {
  readonly commits: readonly GitCommitNode[];
  readonly hasMore: boolean;
}

export interface WebGitCommitFilesParams {
  readonly sessionId: string;
  readonly sha: string;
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

export interface GitBranchInfo {
  readonly name: string;
  readonly current: boolean;
  readonly upstream?: string;
  readonly ahead?: number;
  readonly behind?: number;
  readonly lastCommitSha?: string;
}

export interface WebGitBranchesParams {
  readonly sessionId: string;
}

export interface WebGitBranchesResult {
  readonly current?: string;
  readonly detached: boolean;
  readonly local: readonly GitBranchInfo[];
  readonly remote: readonly GitBranchInfo[];
}

export interface WebGitStageParams {
  readonly sessionId: string;
  readonly paths?: readonly string[];
  readonly all?: boolean;
}

export interface WebGitUnstageParams {
  readonly sessionId: string;
  readonly paths?: readonly string[];
  readonly all?: boolean;
}

export interface WebGitDiscardParams {
  readonly sessionId: string;
  readonly paths: readonly string[];
  readonly includeUntracked?: boolean;
}

export interface WebGitCommitParams {
  readonly sessionId: string;
  readonly message: string;
  readonly amend?: boolean;
}

export interface WebGitCommitResult {
  readonly sha: string;
  readonly shortSha: string;
  readonly subject: string;
}

export interface WebGitPushParams {
  readonly sessionId: string;
  readonly setUpstream?: boolean;
}

export interface WebGitPullParams {
  readonly sessionId: string;
}

export interface WebGitSyncResult {
  readonly output: string;
}

export interface WebGitCheckoutParams {
  readonly sessionId: string;
  readonly branch: string;
  readonly create?: boolean;
}

export interface WebGitCheckoutResult {
  readonly branch: string;
}

export interface WebGitOkResult {
  readonly ok: true;
}

export type GitDiffMode = "unified" | "split";

export type GitFileViewMode = "tree" | "flat";

export type GitWorkbenchSection = "changes" | "commits";

export type GitDiffTarget =
  | { readonly scope: "staged" | "unstaged"; readonly path: string }
  | { readonly scope: "commit"; readonly sha: string; readonly path: string };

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
  readonly commentPlaceholder?: string;
  readonly sendToChat?: string;
  readonly cancel?: string;
  readonly stagedBadge?: string;
  readonly unstagedBadge?: string;
  readonly commitBadge?: string;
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
  readonly labels?: Partial<GitDiffViewLabels>;
}

export interface GitCommitGraphLabels {
  readonly loading?: string;
  readonly empty?: string;
  readonly loadMore?: string;
  readonly loadingMore?: string;
  readonly loadingFiles?: string;
  readonly noFiles?: string;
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
