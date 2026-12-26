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
  GitRepoDescriptor,
  WebGitBranchesResult,
  WebGitReposResult,
  WebGitStatusResult,
} from "./git-workbench-types.ts";

const AUTO_EXPAND_ALL_LIMIT = 4;
const AUTO_EXPAND_CHANGED_LIMIT = 3;

export function totalGitChangesCount(status: WebGitStatusResult | undefined): number {
  if (!status || !status.isGitRepo) return 0;
  const uniquePaths = new Set<string>();
  for (const item of status.staged) uniquePaths.add(item.path);
  for (const item of status.unstaged) uniquePaths.add(item.path);
  for (const item of status.conflicted) uniquePaths.add(item.path);
  return uniquePaths.size;
}

export function computeDefaultExpandedRepos(
  repos: readonly GitRepoDescriptor[],
  statusByRepo: Readonly<Record<string, WebGitStatusResult | undefined>>,
): string[] {
  if (repos.length === 0) return [];
  if (repos.length <= AUTO_EXPAND_ALL_LIMIT) {
    return repos.map((repo) => repo.repoRoot);
  }
  const expanded: string[] = [];
  const add = (root: string): void => {
    if (!expanded.includes(root)) expanded.push(root);
  };
  for (const repo of repos) {
    if (repo.kind === "current") add(repo.repoRoot);
  }
  let changedAdded = 0;
  for (const repo of repos) {
    if (expanded.includes(repo.repoRoot)) continue;
    if (totalGitChangesCount(statusByRepo[repo.repoRoot]) > 0) {
      add(repo.repoRoot);
      changedAdded += 1;
      if (changedAdded >= AUTO_EXPAND_CHANGED_LIMIT) break;
    }
  }
  if (expanded.length === 0 && repos[0]) {
    expanded.push(repos[0].repoRoot);
  }
  return expanded;
}

export function projectMultiRepoStatusPatch(
  latest: GitSessionState,
  userTouchedExpanded: boolean,
  discovered: WebGitReposResult,
  nextStatusByRepo: Record<string, WebGitStatusResult | undefined>,
  nextLoadingByRepo: Record<string, boolean>,
): { readonly patch: Partial<GitSessionState>; readonly activeStatus: WebGitStatusResult } {
  const repos = discovered.repos;
  const repoRoots = new Set(repos.map((r) => r.repoRoot));
  const prevActive = latest.activeRepoRoot;
  const activeRepoRoot =
    prevActive && repoRoots.has(prevActive)
      ? prevActive
      : (discovered.defaultRepoRoot ?? repos[0]?.repoRoot);
  const nextExpanded = userTouchedExpanded
    ? latest.expandedRepos.filter((root) => repoRoots.has(root))
    : computeDefaultExpandedRepos(repos, nextStatusByRepo);
  const activeStatus =
    (activeRepoRoot ? nextStatusByRepo[activeRepoRoot] : undefined) ?? emptyNonRepoStatus();
  const enrichedRepos = repos.map((repo) => {
    const st = nextStatusByRepo[repo.repoRoot];
    if (!st || !st.isGitRepo) return repo;
    return {
      ...repo,
      ...(st.branch !== undefined ? { branch: st.branch } : {}),
      ...(st.detached !== undefined ? { detached: st.detached } : {}),
      ...(st.headSha !== undefined ? { headSha: st.headSha } : {}),
    };
  });
  const nextBranchesByRepo: Record<string, WebGitBranchesResult | undefined> = {};
  const nextCommitsByRepo: Record<string, GitRepoCommitsState | undefined> = {};
  const nextStashesByRepo: Record<string, GitRepoStashesState | undefined> = {};
  for (const repo of repos) {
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
  const activeCommits = activeRepoRoot ? nextCommitsByRepo[activeRepoRoot] : undefined;
  const activeStashes = activeRepoRoot ? nextStashesByRepo[activeRepoRoot] : undefined;
  return {
    activeStatus,
    patch: {
      repos: enrichedRepos,
      reposLoading: false,
      reposLoaded: true,
      workspaceRoot: discovered.workspaceRoot,
      activeRepoRoot,
      statusByRepo: nextStatusByRepo,
      statusLoadingByRepo: nextLoadingByRepo,
      expandedRepos: nextExpanded,
      branchesByRepo: nextBranchesByRepo,
      commitsByRepo: nextCommitsByRepo,
      stashesByRepo: nextStashesByRepo,
      status: activeStatus,
      statusLoading: false,
      statusError: undefined,
      statusErrorCode: undefined,
      branches: activeRepoRoot ? nextBranchesByRepo[activeRepoRoot] : undefined,
      ...commitsProjectionFields(activeCommits),
      ...stashesProjectionFields(activeStashes),
    },
  };
}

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
