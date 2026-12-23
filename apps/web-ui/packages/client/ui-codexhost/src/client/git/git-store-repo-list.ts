/**
 * Pure state-projection helpers for repository list updates in `GitWorkbenchStore`.
 */
import {
  EMPTY_REPO_COMMITS_STATE,
  EMPTY_REPO_STASHES_STATE,
  type GitRepoCommitsState,
  type GitRepoStashesState,
  type GitSessionState,
} from "./git-initial-state.ts";
import type {
  WebGitBranchesResult,
  WebGitReposResult,
  WebGitStatusResult,
} from "./git-workbench-types.ts";

export function emptyNonRepoStatus(reason?: string): WebGitStatusResult {
  return {
    isGitRepo: false,
    ahead: 0,
    behind: 0,
    staged: [],
    unstaged: [],
    conflicted: [],
    stagedTotals: { additions: 0, deletions: 0 },
    unstagedTotals: { additions: 0, deletions: 0 },
    canWrite: false,
    ...(reason === undefined ? {} : { reason }),
  };
}

export function commitsProjectionFields(
  cache: GitRepoCommitsState | undefined,
): Pick<
  GitSessionState,
  | "commits"
  | "commitsHasMore"
  | "commitsLoading"
  | "commitsLoadingMore"
  | "commitsLoaded"
  | "commitsError"
  | "expandedCommitSha"
  | "loadingCommitSha"
  | "commitFilesBySha"
> {
  const c = cache ?? EMPTY_REPO_COMMITS_STATE;
  return {
    commits: c.commits,
    commitsHasMore: c.hasMore,
    commitsLoading: c.loading,
    commitsLoadingMore: c.loadingMore,
    commitsLoaded: c.loaded,
    commitsError: c.error,
    expandedCommitSha: c.expandedCommitSha,
    loadingCommitSha: c.loadingCommitSha,
    commitFilesBySha: c.commitFilesBySha,
  };
}

export function stashesProjectionFields(
  cache: GitRepoStashesState | undefined,
): Pick<
  GitSessionState,
  | "stashes"
  | "stashesLoading"
  | "stashesLoaded"
  | "stashesError"
  | "expandedStashSha"
  | "loadingStashSha"
  | "stashFilesBySha"
> {
  const s = cache ?? EMPTY_REPO_STASHES_STATE;
  return {
    stashes: s.entries,
    stashesLoading: s.loading,
    stashesLoaded: s.loaded,
    stashesError: s.error,
    expandedStashSha: s.expandedStashSha,
    loadingStashSha: s.loadingStashSha,
    stashFilesBySha: s.stashFilesBySha,
  };
}

export function projectRepoListUpdate(
  latest: GitSessionState,
  result: WebGitReposResult,
  removedRepoPath: string,
): { readonly patch: Partial<GitSessionState>; readonly clearSelectedTarget: boolean } {
  const validRoots = new Set(result.repos.map((r) => r.repoRoot));

  const nextStatusByRepo: Record<string, WebGitStatusResult | undefined> = {};
  const nextBranchesByRepo: Record<string, WebGitBranchesResult | undefined> = {};
  const nextCommitsByRepo: Record<string, GitRepoCommitsState | undefined> = {};
  const nextStashesByRepo: Record<string, GitRepoStashesState | undefined> = {};
  for (const repo of result.repos) {
    if (latest.statusByRepo[repo.repoRoot]) {
      nextStatusByRepo[repo.repoRoot] = latest.statusByRepo[repo.repoRoot];
    }
    if (latest.branchesByRepo[repo.repoRoot]) {
      nextBranchesByRepo[repo.repoRoot] = latest.branchesByRepo[repo.repoRoot];
    }
    if (latest.commitsByRepo[repo.repoRoot]) {
      nextCommitsByRepo[repo.repoRoot] = latest.commitsByRepo[repo.repoRoot];
    }
    if (latest.stashesByRepo[repo.repoRoot]) {
      nextStashesByRepo[repo.repoRoot] = latest.stashesByRepo[repo.repoRoot];
    }
  }

  const nextExpanded = latest.expandedRepos.filter((root) => validRoots.has(root));
  const nextActive =
    latest.activeRepoRoot && validRoots.has(latest.activeRepoRoot)
      ? latest.activeRepoRoot
      : (result.defaultRepoRoot ?? result.repos[0]?.repoRoot);
  const nextStatus =
    nextActive !== undefined ? nextStatusByRepo[nextActive] : emptyNonRepoStatus(result.reason);
  const nextCommits = nextActive ? nextCommitsByRepo[nextActive] : undefined;
  const nextStashes = nextActive ? nextStashesByRepo[nextActive] : undefined;

  return {
    clearSelectedTarget: latest.selectedTarget?.repoRoot === removedRepoPath,
    patch: {
      repos: result.repos,
      workspaceRoot: result.workspaceRoot,
      activeRepoRoot: nextActive,
      statusByRepo: nextStatusByRepo,
      branchesByRepo: nextBranchesByRepo,
      commitsByRepo: nextCommitsByRepo,
      stashesByRepo: nextStashesByRepo,
      expandedRepos: nextExpanded,
      status: nextStatus,
      branches: nextActive ? nextBranchesByRepo[nextActive] : undefined,
      ...commitsProjectionFields(nextCommits),
      ...stashesProjectionFields(nextStashes),
    },
  };
}
