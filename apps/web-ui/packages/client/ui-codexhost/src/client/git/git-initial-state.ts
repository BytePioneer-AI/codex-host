/**
 * Zero-dependency initial state constants and types for the Git workbench store,
 * kept separate from `git-store.ts` so eager shells and summary hooks do not
 * pull the full Git workbench store or HTTP API client into the main bundle.
 */
import type {
  GitCommitNode,
  GitDiffMode,
  GitDiffTarget,
  GitFileViewMode,
  GitRepoDescriptor,
  GitStashEntry,
  GitWorkbenchSection,
  WebGitBranchesResult,
  WebGitCommitFilesResult,
  WebGitDiffResult,
  WebGitStatusResult,
} from "./git-workbench-types.ts";

export type GitBusyAction =
  | "stage"
  | "unstage"
  | "discard"
  | "applyPatch"
  | "commit"
  | "commitAndPush"
  | "push"
  | "pull"
  | "checkout"
  | "stashPush"
  | "stashApply"
  | "stashPop"
  | "stashDrop"
  | "removeWorktree"
  | "abort";

export type RemoveWorktreeOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly dirty?: boolean; readonly message: string };

export interface GitNotice {
  readonly id: number;
  readonly tone: "success" | "error" | "info";
  readonly text: string;
}

export interface GitRepoCommitsState {
  readonly commits: readonly GitCommitNode[];
  readonly hasMore: boolean;
  readonly loading: boolean;
  readonly loadingMore: boolean;
  readonly loaded: boolean;
  readonly error: string | undefined;
  readonly expandedCommitSha: string | undefined;
  readonly loadingCommitSha: string | undefined;
  readonly commitFilesBySha: Readonly<Record<string, WebGitCommitFilesResult | undefined>>;
}

export interface GitRepoStashesState {
  readonly entries: readonly GitStashEntry[];
  readonly loading: boolean;
  readonly loaded: boolean;
  readonly error: string | undefined;
  readonly expandedStashSha: string | undefined;
  readonly loadingStashSha: string | undefined;
  readonly stashFilesBySha: Readonly<Record<string, WebGitCommitFilesResult | undefined>>;
}

export const EMPTY_REPO_COMMITS_STATE: GitRepoCommitsState = Object.freeze({
  commits: [],
  hasMore: false,
  loading: false,
  loadingMore: false,
  loaded: false,
  error: undefined,
  expandedCommitSha: undefined,
  loadingCommitSha: undefined,
  commitFilesBySha: {},
});

export const EMPTY_REPO_STASHES_STATE: GitRepoStashesState = Object.freeze({
  entries: [],
  loading: false,
  loaded: false,
  error: undefined,
  expandedStashSha: undefined,
  loadingStashSha: undefined,
  stashFilesBySha: {},
});

export interface GitSessionState {
  readonly repos: readonly GitRepoDescriptor[];
  readonly reposLoading: boolean;
  readonly reposLoaded: boolean;
  readonly workspaceRoot: string | undefined;
  readonly activeRepoRoot: string | undefined;
  readonly statusByRepo: Readonly<Record<string, WebGitStatusResult | undefined>>;
  readonly statusLoadingByRepo: Readonly<Record<string, boolean>>;
  readonly expandedRepos: readonly string[];
  readonly branchesByRepo: Readonly<Record<string, WebGitBranchesResult | undefined>>;
  readonly commitsByRepo: Readonly<Record<string, GitRepoCommitsState | undefined>>;
  readonly stashesByRepo: Readonly<Record<string, GitRepoStashesState | undefined>>;
  readonly status: WebGitStatusResult | undefined;
  readonly statusLoading: boolean;
  readonly statusError: string | undefined;
  readonly statusErrorCode: string | undefined;
  readonly branches: WebGitBranchesResult | undefined;
  readonly branchesLoading: boolean;
  readonly branchesError: string | undefined;
  readonly selectedTarget: GitDiffTarget | undefined;
  readonly diff: WebGitDiffResult | undefined;
  readonly diffLoading: boolean;
  readonly diffError: string | undefined;
  readonly commits: readonly GitCommitNode[];
  readonly commitsHasMore: boolean;
  readonly commitsLoading: boolean;
  readonly commitsLoadingMore: boolean;
  readonly commitsLoaded: boolean;
  readonly commitsError: string | undefined;
  readonly expandedCommitSha: string | undefined;
  readonly loadingCommitSha: string | undefined;
  readonly commitFilesBySha: Readonly<Record<string, WebGitCommitFilesResult | undefined>>;
  readonly stashes: readonly GitStashEntry[];
  readonly stashesLoading: boolean;
  readonly stashesLoaded: boolean;
  readonly stashesError: string | undefined;
  readonly expandedStashSha: string | undefined;
  readonly loadingStashSha: string | undefined;
  readonly stashFilesBySha: Readonly<Record<string, WebGitCommitFilesResult | undefined>>;
  readonly activeSection: GitWorkbenchSection;
  readonly busyAction: GitBusyAction | undefined;
  readonly busyRepoRoot: string | undefined;
  readonly notice: GitNotice | undefined;
}

export interface GitWorkbenchPreferences {
  readonly diffMode: GitDiffMode;
  readonly fileViewMode: GitFileViewMode;
}

export type AddRepoOutcome =
  | { readonly ok: true; readonly repo: GitRepoDescriptor }
  | { readonly ok: false; readonly message: string; readonly code?: string };

export const INITIAL_GIT_SESSION_STATE: GitSessionState = Object.freeze({
  repos: [],
  reposLoading: false,
  reposLoaded: false,
  workspaceRoot: undefined,
  activeRepoRoot: undefined,
  statusByRepo: {},
  statusLoadingByRepo: {},
  expandedRepos: [],
  branchesByRepo: {},
  commitsByRepo: {},
  stashesByRepo: {},
  status: undefined,
  statusLoading: false,
  statusError: undefined,
  statusErrorCode: undefined,
  branches: undefined,
  branchesLoading: false,
  branchesError: undefined,
  selectedTarget: undefined,
  diff: undefined,
  diffLoading: false,
  diffError: undefined,
  commits: [],
  commitsHasMore: false,
  commitsLoading: false,
  commitsLoadingMore: false,
  commitsLoaded: false,
  commitsError: undefined,
  expandedCommitSha: undefined,
  loadingCommitSha: undefined,
  commitFilesBySha: {},
  stashes: [],
  stashesLoading: false,
  stashesLoaded: false,
  stashesError: undefined,
  expandedStashSha: undefined,
  loadingStashSha: undefined,
  stashFilesBySha: {},
  activeSection: "changes",
  busyAction: undefined,
  busyRepoRoot: undefined,
  notice: undefined,
});
