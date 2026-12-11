/**
 * Lightweight per-session multi-repository Git workbench store.
 *
 * Strictly event-driven (zero `setInterval` polling): refreshes happen only on
 * mount/activation, throttled visibility/focus recovery, session turn completion,
 * and after explicit Git write actions.
 */
import { ApiError, gitApi, isAbortError, type GitApi } from "./git-api.ts";
import type {
  GitCommitNode,
  GitDiffMode,
  GitDiffTarget,
  GitFileEntry,
  GitFileViewMode,
  GitRepoDescriptor,
  GitWorkbenchSection,
  WebGitBranchesResult,
  WebGitCommitFilesResult,
  WebGitCommitResult,
  WebGitDiffResult,
  WebGitReposResult,
  WebGitStatusResult,
} from "./git-workbench-types.ts";

export type GitBusyAction =
  "stage" | "unstage" | "discard" | "commit" | "commitAndPush" | "push" | "pull" | "checkout";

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
  readonly activeSection: GitWorkbenchSection;
  readonly busyAction: GitBusyAction | undefined;
  readonly busyRepoRoot: string | undefined;
  readonly notice: GitNotice | undefined;
}

export interface GitWorkbenchPreferences {
  readonly diffMode: GitDiffMode;
  readonly fileViewMode: GitFileViewMode;
}

export interface GitStoreOptions {
  readonly api?: GitApi;
  readonly now?: () => number;
  readonly throttleMs?: number;
  readonly commitPageSize?: number;
  readonly storage?: Pick<Storage, "getItem" | "setItem"> | null;
  readonly maxCachedSessions?: number;
}

export type AddRepoOutcome =
  | { readonly ok: true; readonly repo: GitRepoDescriptor }
  | { readonly ok: false; readonly message: string; readonly code?: string };

const DIFF_MODE_STORAGE_KEY = "codexhost.git.diffMode";
const FILE_VIEW_MODE_STORAGE_KEY = "codexhost.git.fileViewMode";
const DEFAULT_THROTTLE_MS = 1500;
const DEFAULT_COMMIT_PAGE_SIZE = 60;
const AUTO_EXPAND_ALL_LIMIT = 4;
const AUTO_EXPAND_CHANGED_LIMIT = 3;
export const DEFAULT_MAX_CACHED_GIT_SESSIONS = 8;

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
  activeSection: "changes",
  busyAction: undefined,
  busyRepoRoot: undefined,
  notice: undefined,
});

interface SessionInternalRecord {
  state: GitSessionState;
  lastStatusFetchAt: number;
  inFlightStatus: Promise<WebGitStatusResult | undefined> | undefined;
  diffAbort: AbortController | undefined;
  diffSeq: number;
  branchesSeq: number;
  commitsSeq: number;
  commitFilesSeq: number;
  userTouchedExpanded: boolean;
}

function defaultStorage(): Pick<Storage, "getItem" | "setItem"> | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

function readStoredDiffMode(storage: Pick<Storage, "getItem" | "setItem"> | null): GitDiffMode {
  try {
    const raw = storage?.getItem(DIFF_MODE_STORAGE_KEY);
    return raw === "split" ? "split" : "unified";
  } catch {
    return "unified";
  }
}

function readStoredFileViewMode(
  storage: Pick<Storage, "getItem" | "setItem"> | null,
): GitFileViewMode {
  try {
    const raw = storage?.getItem(FILE_VIEW_MODE_STORAGE_KEY);
    return raw === "tree" ? "tree" : "flat";
  } catch {
    return "flat";
  }
}

function formatErrorMessage(error: unknown): { message: string; code?: string } {
  if (error instanceof ApiError) {
    return { message: error.message || error.code, code: error.code };
  }
  if (error instanceof Error) {
    return { message: error.message || "Request failed" };
  }
  return { message: String(error || "Request failed") };
}

function emptyNonRepoStatus(reason?: string): WebGitStatusResult {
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

export function isSameDiffTarget(
  a: GitDiffTarget | undefined,
  b: GitDiffTarget | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.scope !== b.scope || a.path !== b.path) return false;
  if ((a.repoRoot ?? "") !== (b.repoRoot ?? "")) return false;
  if (a.scope === "commit" && b.scope === "commit") {
    return a.sha === b.sha;
  }
  return true;
}

export function totalGitChangesCount(status: WebGitStatusResult | undefined): number {
  if (!status || !status.isGitRepo) return 0;
  return status.staged.length + status.unstaged.length + status.conflicted.length;
}

export function findFirstWorkingTarget(
  status: WebGitStatusResult | undefined,
  repoRoot?: string,
): GitDiffTarget | undefined {
  if (!status || !status.isGitRepo) return undefined;
  const resolvedRoot = repoRoot ?? status.repoRoot;
  if (status.staged.length > 0) {
    return {
      scope: "staged",
      path: status.staged[0].path,
      ...(resolvedRoot ? { repoRoot: resolvedRoot } : {}),
    };
  }
  if (status.unstaged.length > 0) {
    return {
      scope: "unstaged",
      path: status.unstaged[0].path,
      ...(resolvedRoot ? { repoRoot: resolvedRoot } : {}),
    };
  }
  if (status.conflicted.length > 0) {
    return {
      scope: "unstaged",
      path: status.conflicted[0].path,
      ...(resolvedRoot ? { repoRoot: resolvedRoot } : {}),
    };
  }
  return undefined;
}

function workingTargetExistsInStatus(target: GitDiffTarget, status: WebGitStatusResult): boolean {
  if (target.scope === "commit") return true;
  if (!status.isGitRepo) return false;
  if (target.scope === "staged") {
    return status.staged.some((entry) => entry.path === target.path);
  }
  return (
    status.unstaged.some((entry) => entry.path === target.path) ||
    status.conflicted.some((entry) => entry.path === target.path)
  );
}

function computeDefaultExpandedRepos(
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

function commitsProjectionFields(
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

export class GitWorkbenchStore {
  private readonly api: GitApi;
  private readonly now: () => number;
  private readonly throttleMs: number;
  private readonly commitPageSize: number;
  private readonly storage: Pick<Storage, "getItem" | "setItem"> | null;
  private readonly maxCachedSessions: number;

  private readonly records = new Map<string, SessionInternalRecord>();
  private readonly sessionListeners = new Map<string, Set<() => void>>();
  private readonly preferenceListeners = new Set<() => void>();
  private preferences: GitWorkbenchPreferences;
  private noticeCounter = 0;

  constructor(options: GitStoreOptions = {}) {
    this.api = options.api ?? gitApi;
    this.now = options.now ?? (() => Date.now());
    this.throttleMs = options.throttleMs ?? DEFAULT_THROTTLE_MS;
    this.commitPageSize = options.commitPageSize ?? DEFAULT_COMMIT_PAGE_SIZE;
    this.storage = options.storage === undefined ? defaultStorage() : options.storage;
    this.maxCachedSessions = Math.max(
      1,
      options.maxCachedSessions ?? DEFAULT_MAX_CACHED_GIT_SESSIONS,
    );
    this.preferences = Object.freeze({
      diffMode: readStoredDiffMode(this.storage),
      fileViewMode: readStoredFileViewMode(this.storage),
    });
  }

  getPreferences = (): GitWorkbenchPreferences => this.preferences;

  subscribePreferences = (listener: () => void): (() => void) => {
    this.preferenceListeners.add(listener);
    return () => {
      this.preferenceListeners.delete(listener);
    };
  };

  setDiffMode(mode: GitDiffMode): void {
    if (this.preferences.diffMode === mode) return;
    this.preferences = Object.freeze({ ...this.preferences, diffMode: mode });
    try {
      this.storage?.setItem(DIFF_MODE_STORAGE_KEY, mode);
    } catch {
      // Ignore storage quota / privacy mode restrictions.
    }
    this.emitPreferences();
  }

  setFileViewMode(mode: GitFileViewMode): void {
    if (this.preferences.fileViewMode === mode) return;
    this.preferences = Object.freeze({ ...this.preferences, fileViewMode: mode });
    try {
      this.storage?.setItem(FILE_VIEW_MODE_STORAGE_KEY, mode);
    } catch {
      // Ignore storage quota / privacy mode restrictions.
    }
    this.emitPreferences();
  }

  getSnapshot(sessionId: string): GitSessionState {
    return this.records.get(sessionId)?.state ?? INITIAL_GIT_SESSION_STATE;
  }

  getChangeCount(sessionId: string): number {
    const state = this.records.get(sessionId)?.state;
    if (!state) return 0;
    const entries = Object.values(state.statusByRepo);
    if (entries.length > 0) {
      let total = 0;
      for (const item of entries) {
        total += totalGitChangesCount(item);
      }
      return total;
    }
    return totalGitChangesCount(state.status);
  }

  subscribe(sessionId: string, listener: () => void): () => void {
    let set = this.sessionListeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.sessionListeners.set(sessionId, set);
    }
    set.add(listener);
    this.touchRecord(sessionId);
    return () => {
      set.delete(listener);
      if (set.size === 0) {
        this.sessionListeners.delete(sessionId);
        this.evictOverflowSessions();
      }
    };
  }

  /** Number of cached per-session Git records currently retained in memory. */
  get cachedSessionCount(): number {
    return this.records.size;
  }

  setActiveSection(sessionId: string, section: GitWorkbenchSection): void {
    const record = this.ensureRecord(sessionId);
    if (record.state.activeSection === section) return;
    this.patch(sessionId, { activeSection: section });
    if (section === "commits" && !record.state.commitsLoaded && !record.state.commitsLoading) {
      void this.loadCommits(sessionId);
    }
  }

  setActiveRepo(sessionId: string, repoRoot: string): void {
    const record = this.ensureRecord(sessionId);
    if (record.state.activeRepoRoot === repoRoot) return;
    const nextStatus = record.state.statusByRepo[repoRoot];
    const nextBranches = record.state.branchesByRepo[repoRoot];
    const nextCommits = record.state.commitsByRepo[repoRoot];
    this.patch(sessionId, {
      activeRepoRoot: repoRoot,
      ...(nextStatus !== undefined ? { status: nextStatus } : {}),
      branches: nextBranches,
      branchesError: undefined,
      ...commitsProjectionFields(nextCommits),
    });
    if (record.state.activeSection === "commits" && !nextCommits?.loaded && !nextCommits?.loading) {
      void this.loadCommits(sessionId, { repoRoot });
    }
  }

  toggleRepoExpanded(sessionId: string, repoRoot: string): void {
    const record = this.ensureRecord(sessionId);
    record.userTouchedExpanded = true;
    const current = record.state.expandedRepos;
    const exists = current.includes(repoRoot);
    const next = exists ? current.filter((item) => item !== repoRoot) : [...current, repoRoot];
    this.patch(sessionId, { expandedRepos: next });
  }

  showNotice(sessionId: string, tone: GitNotice["tone"], text: string): void {
    this.noticeCounter += 1;
    this.patch(sessionId, { notice: { id: this.noticeCounter, tone, text } });
  }

  clearNotice(sessionId: string): void {
    const record = this.records.get(sessionId);
    if (!record?.state.notice) return;
    this.patch(sessionId, { notice: undefined });
  }

  clearSelectedTarget(sessionId: string): void {
    const record = this.records.get(sessionId);
    if (!record) return;
    record.diffAbort?.abort();
    record.diffAbort = undefined;
    record.diffSeq += 1;
    if (
      record.state.selectedTarget === undefined &&
      record.state.diff === undefined &&
      !record.state.diffLoading &&
      record.state.diffError === undefined
    ) {
      return;
    }
    this.patch(sessionId, {
      selectedTarget: undefined,
      diff: undefined,
      diffLoading: false,
      diffError: undefined,
    });
  }

  private resolveRepoRootForAction(
    sessionId: string,
    explicitRepoRoot?: string,
  ): string | undefined {
    if (explicitRepoRoot) return explicitRepoRoot;
    const state = this.getSnapshot(sessionId);
    return state.activeRepoRoot ?? state.status?.repoRoot;
  }

  async refreshRepoStatus(
    sessionId: string,
    repoRoot: string,
    options: { readonly silent?: boolean; readonly refreshDiff?: boolean } = {},
  ): Promise<WebGitStatusResult | undefined> {
    const record = this.ensureRecord(sessionId);
    if (!options.silent) {
      this.patch(sessionId, {
        statusLoadingByRepo: { ...record.state.statusLoadingByRepo, [repoRoot]: true },
      });
    }
    try {
      const status = await this.api.status({ sessionId, repoPath: repoRoot });
      if (this.records.get(sessionId) !== record) return undefined;
      const latest = record.state;
      const nextStatusByRepo: Record<string, WebGitStatusResult | undefined> = {
        ...latest.statusByRepo,
        [repoRoot]: status,
      };
      const nextLoadingByRepo: Record<string, boolean> = {
        ...latest.statusLoadingByRepo,
        [repoRoot]: false,
      };
      const nextRepos = latest.repos.map((repo) =>
        repo.repoRoot === repoRoot
          ? {
              ...repo,
              ...(status.branch !== undefined ? { branch: status.branch } : {}),
              ...(status.detached !== undefined ? { detached: status.detached } : {}),
              ...(status.headSha !== undefined ? { headSha: status.headSha } : {}),
            }
          : repo,
      );
      this.patch(sessionId, {
        repos: nextRepos,
        statusByRepo: nextStatusByRepo,
        statusLoadingByRepo: nextLoadingByRepo,
        ...(latest.activeRepoRoot === repoRoot ? { status } : {}),
      });
      await this.reconcileSelectedTargetWithStatuses(
        sessionId,
        nextStatusByRepo,
        status,
        options.refreshDiff === true,
      );
      return status;
    } catch (error) {
      if (isAbortError(error) || this.records.get(sessionId) !== record) return undefined;
      const latest = record.state;
      this.patch(sessionId, {
        statusLoadingByRepo: { ...latest.statusLoadingByRepo, [repoRoot]: false },
      });
      return undefined;
    }
  }

  async refreshStatus(
    sessionId: string,
    options: {
      readonly silent?: boolean;
      readonly refreshDiff?: boolean;
      readonly repoRoot?: string;
    } = {},
  ): Promise<WebGitStatusResult | undefined> {
    if (options.repoRoot) {
      return this.refreshRepoStatus(sessionId, options.repoRoot, options);
    }
    const record = this.ensureRecord(sessionId);
    if (record.inFlightStatus) {
      return record.inFlightStatus;
    }
    const silent = options.silent === true && record.state.status !== undefined;
    if (!silent) {
      this.patch(sessionId, {
        reposLoading: true,
        statusLoading: true,
        statusError: undefined,
        statusErrorCode: undefined,
      });
    }

    const request = (async (): Promise<WebGitStatusResult | undefined> => {
      try {
        // Discover local repositories (current, worktrees, shallow subrepos, manual repos).
        let discovered: WebGitReposResult | undefined;
        if (typeof this.api.repos === "function") {
          discovered = await this.api.repos({ sessionId });
        }

        if (discovered === undefined) {
          // Legacy single-repo fallback when api.repos is unavailable.
          const status = await this.api.status({ sessionId });
          record.lastStatusFetchAt = this.now();
          const rootKey = status.repoRoot;
          const statusByRepo = rootKey ? { [rootKey]: status } : {};
          this.patch(sessionId, {
            reposLoading: false,
            reposLoaded: true,
            activeRepoRoot: rootKey,
            statusByRepo,
            status,
            statusLoading: false,
            statusError: undefined,
            statusErrorCode: undefined,
          });
          await this.reconcileSelectedTargetWithStatuses(
            sessionId,
            statusByRepo,
            status,
            options.refreshDiff === true,
          );
          return status;
        }

        if (discovered.repos.length === 0) {
          record.lastStatusFetchAt = this.now();
          const nonRepo = emptyNonRepoStatus(discovered.reason);
          this.patch(sessionId, {
            repos: [],
            reposLoading: false,
            reposLoaded: true,
            workspaceRoot: discovered.workspaceRoot,
            activeRepoRoot: undefined,
            statusByRepo: {},
            statusLoadingByRepo: {},
            expandedRepos: [],
            status: nonRepo,
            statusLoading: false,
            statusError: undefined,
            statusErrorCode: undefined,
          });
          this.clearSelectedTarget(sessionId);
          return nonRepo;
        }

        const repos = discovered.repos;
        const statusResults = await Promise.all(
          repos.map(async (repo) => {
            try {
              const st = await this.api.status({ sessionId, repoPath: repo.repoRoot });
              return { repoRoot: repo.repoRoot, status: st };
            } catch {
              return { repoRoot: repo.repoRoot, status: undefined };
            }
          }),
        );

        record.lastStatusFetchAt = this.now();
        const nextStatusByRepo: Record<string, WebGitStatusResult | undefined> = {};
        const nextLoadingByRepo: Record<string, boolean> = {};
        for (const item of statusResults) {
          if (item.status) nextStatusByRepo[item.repoRoot] = item.status;
          nextLoadingByRepo[item.repoRoot] = false;
        }

        const latest = this.ensureRecord(sessionId);
        const repoRoots = new Set(repos.map((r) => r.repoRoot));
        const prevActive = latest.state.activeRepoRoot;
        const activeRepoRoot =
          prevActive && repoRoots.has(prevActive)
            ? prevActive
            : (discovered.defaultRepoRoot ?? repos[0]?.repoRoot);

        const nextExpanded = latest.userTouchedExpanded
          ? latest.state.expandedRepos.filter((root) => repoRoots.has(root))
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
        for (const repo of repos) {
          if (latest.state.branchesByRepo[repo.repoRoot]) {
            nextBranchesByRepo[repo.repoRoot] = latest.state.branchesByRepo[repo.repoRoot];
          }
          if (latest.state.commitsByRepo[repo.repoRoot]) {
            nextCommitsByRepo[repo.repoRoot] = latest.state.commitsByRepo[repo.repoRoot];
          }
        }

        const activeCommits = activeRepoRoot ? nextCommitsByRepo[activeRepoRoot] : undefined;
        this.patch(sessionId, {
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
          status: activeStatus,
          statusLoading: false,
          statusError: undefined,
          statusErrorCode: undefined,
          branches: activeRepoRoot ? nextBranchesByRepo[activeRepoRoot] : undefined,
          ...commitsProjectionFields(activeCommits),
        });

        await this.reconcileSelectedTargetWithStatuses(
          sessionId,
          nextStatusByRepo,
          activeStatus,
          options.refreshDiff === true,
        );
        return activeStatus;
      } catch (error) {
        if (isAbortError(error)) return undefined;
        const { message, code } = formatErrorMessage(error);
        this.patch(sessionId, {
          reposLoading: false,
          statusLoading: false,
          statusError: message,
          statusErrorCode: code,
        });
        return undefined;
      } finally {
        if (record.inFlightStatus === request) {
          record.inFlightStatus = undefined;
        }
      }
    })();
    record.inFlightStatus = request;
    return request;
  }

  async refreshStatusThrottled(sessionId: string): Promise<WebGitStatusResult | undefined> {
    const record = this.ensureRecord(sessionId);
    if (record.inFlightStatus) return record.inFlightStatus;
    if (record.lastStatusFetchAt > 0 && this.now() - record.lastStatusFetchAt < this.throttleMs) {
      return record.state.status;
    }
    return this.refreshStatus(sessionId, { silent: true, refreshDiff: true });
  }

  async refreshAfterSessionTurn(sessionId: string): Promise<void> {
    const record = this.ensureRecord(sessionId);
    const status = await this.refreshStatus(sessionId, { silent: true, refreshDiff: true });
    if (
      status?.isGitRepo &&
      record.state.activeSection === "commits" &&
      record.state.commitsLoaded
    ) {
      await this.loadCommits(sessionId, { reset: true, silent: true });
    }
  }

  async refreshAll(sessionId: string): Promise<void> {
    const record = this.ensureRecord(sessionId);
    const status = await this.refreshStatus(sessionId, { refreshDiff: true });
    if (status?.isGitRepo && record.state.commitsLoaded) {
      await this.loadCommits(sessionId, { reset: true, silent: true });
    }
  }

  async addRepo(sessionId: string, rawPath: string): Promise<AddRepoOutcome> {
    try {
      const prevRoots = new Set(this.getSnapshot(sessionId).repos.map((r) => r.repoRoot));
      const result = await this.api.addRepo({ sessionId, path: rawPath });
      const added =
        result.repos.find((r) => !prevRoots.has(r.repoRoot)) ??
        result.repos.find((r) => r.repoRoot === rawPath.trim()) ??
        result.repos[result.repos.length - 1];
      if (!added) {
        return { ok: false, message: "Repository could not be registered." };
      }

      const record = this.ensureRecord(sessionId);
      const nextExpanded = record.state.expandedRepos.includes(added.repoRoot)
        ? record.state.expandedRepos
        : [...record.state.expandedRepos, added.repoRoot];

      this.patch(sessionId, {
        repos: result.repos,
        reposLoaded: true,
        workspaceRoot: result.workspaceRoot,
        activeRepoRoot: added.repoRoot,
        expandedRepos: nextExpanded,
      });

      await this.refreshRepoStatus(sessionId, added.repoRoot, { silent: false });
      return { ok: true, repo: added };
    } catch (error) {
      const { message, code } = formatErrorMessage(error);
      return { ok: false, message, ...(code ? { code } : {}) };
    }
  }

  async removeRepo(sessionId: string, repoPath: string): Promise<boolean> {
    try {
      const result = await this.api.removeRepo({ sessionId, repoPath });
      const latest = this.ensureRecord(sessionId).state;
      const validRoots = new Set(result.repos.map((r) => r.repoRoot));

      const nextStatusByRepo: Record<string, WebGitStatusResult | undefined> = {};
      const nextBranchesByRepo: Record<string, WebGitBranchesResult | undefined> = {};
      const nextCommitsByRepo: Record<string, GitRepoCommitsState | undefined> = {};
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
      }

      const nextExpanded = latest.expandedRepos.filter((root) => validRoots.has(root));
      const nextActive =
        latest.activeRepoRoot && validRoots.has(latest.activeRepoRoot)
          ? latest.activeRepoRoot
          : (result.defaultRepoRoot ?? result.repos[0]?.repoRoot);
      const nextStatus =
        nextActive !== undefined ? nextStatusByRepo[nextActive] : emptyNonRepoStatus(result.reason);
      const nextCommits = nextActive ? nextCommitsByRepo[nextActive] : undefined;

      if (latest.selectedTarget?.repoRoot === repoPath) {
        this.clearSelectedTarget(sessionId);
      }

      this.patch(sessionId, {
        repos: result.repos,
        workspaceRoot: result.workspaceRoot,
        activeRepoRoot: nextActive,
        statusByRepo: nextStatusByRepo,
        branchesByRepo: nextBranchesByRepo,
        commitsByRepo: nextCommitsByRepo,
        expandedRepos: nextExpanded,
        status: nextStatus,
        branches: nextActive ? nextBranchesByRepo[nextActive] : undefined,
        ...commitsProjectionFields(nextCommits),
      });
      return true;
    } catch (error) {
      if (!isAbortError(error)) {
        const { message } = formatErrorMessage(error);
        this.showNotice(sessionId, "error", message);
      }
      return false;
    }
  }

  async selectTarget(
    sessionId: string,
    target: GitDiffTarget,
    options: { readonly force?: boolean; readonly silent?: boolean } = {},
  ): Promise<void> {
    const record = this.ensureRecord(sessionId);
    const resolvedRepoRoot = target.repoRoot ?? record.state.activeRepoRoot;
    const normalizedTarget: GitDiffTarget =
      resolvedRepoRoot !== undefined ? { ...target, repoRoot: resolvedRepoRoot } : target;

    record.diffAbort?.abort();
    const controller = new AbortController();
    record.diffAbort = controller;
    const seq = ++record.diffSeq;
    const sameTarget = isSameDiffTarget(record.state.selectedTarget, normalizedTarget);
    const keepDiff = options.silent === true && sameTarget;

    this.patch(sessionId, {
      selectedTarget: normalizedTarget,
      diff: keepDiff ? record.state.diff : undefined,
      diffLoading: !keepDiff,
      diffError: undefined,
    });

    try {
      const diff = await this.api.diff(
        {
          sessionId,
          ...(resolvedRepoRoot ? { repoPath: resolvedRepoRoot } : {}),
          path: normalizedTarget.path,
          scope: normalizedTarget.scope,
          ...(normalizedTarget.scope === "commit" ? { commitSha: normalizedTarget.sha } : {}),
          ...(options.force ? { force: true } : {}),
        },
        { signal: controller.signal },
      );
      if (
        this.records.get(sessionId) !== record ||
        record.diffSeq !== seq ||
        controller.signal.aborted
      )
        return;
      this.patch(sessionId, {
        diff,
        diffLoading: false,
        diffError: undefined,
      });
    } catch (error) {
      if (this.records.get(sessionId) !== record || record.diffSeq !== seq || isAbortError(error))
        return;
      const { message } = formatErrorMessage(error);
      this.patch(sessionId, {
        diffLoading: false,
        diffError: message,
      });
    } finally {
      if (record.diffAbort === controller) {
        record.diffAbort = undefined;
      }
    }
  }

  async forceLoadCurrentDiff(sessionId: string): Promise<void> {
    const target = this.getSnapshot(sessionId).selectedTarget;
    if (!target) return;
    await this.selectTarget(sessionId, target, { force: true });
  }

  async loadBranches(
    sessionId: string,
    repoRoot?: string,
  ): Promise<WebGitBranchesResult | undefined> {
    const record = this.ensureRecord(sessionId);
    const targetRepo = this.resolveRepoRootForAction(sessionId, repoRoot);
    const seq = ++record.branchesSeq;
    this.patch(sessionId, { branchesLoading: true, branchesError: undefined });
    try {
      const branches = await this.api.branches({
        sessionId,
        ...(targetRepo ? { repoPath: targetRepo } : {}),
      });
      if (this.records.get(sessionId) !== record || record.branchesSeq !== seq) return undefined;
      const latest = record.state;
      const nextByRepo = targetRepo
        ? { ...latest.branchesByRepo, [targetRepo]: branches }
        : latest.branchesByRepo;
      this.patch(sessionId, {
        branchesByRepo: nextByRepo,
        ...(targetRepo === undefined || latest.activeRepoRoot === targetRepo ? { branches } : {}),
        branchesLoading: false,
        branchesError: undefined,
      });
      return branches;
    } catch (error) {
      if (
        this.records.get(sessionId) !== record ||
        record.branchesSeq !== seq ||
        isAbortError(error)
      )
        return undefined;
      const { message } = formatErrorMessage(error);
      this.patch(sessionId, {
        branchesLoading: false,
        branchesError: message,
      });
      return undefined;
    }
  }

  private patchRepoCommits(
    sessionId: string,
    repoKey: string,
    updater: (prev: GitRepoCommitsState) => GitRepoCommitsState,
  ): void {
    const latest = this.ensureRecord(sessionId).state;
    const prev = latest.commitsByRepo[repoKey] ?? EMPTY_REPO_COMMITS_STATE;
    const nextCache = Object.freeze(updater(prev));
    const nextCommitsByRepo = {
      ...latest.commitsByRepo,
      [repoKey]: nextCache,
    };
    const isActive =
      (latest.activeRepoRoot ?? "") === repoKey || latest.activeRepoRoot === undefined;
    this.patch(sessionId, {
      commitsByRepo: nextCommitsByRepo,
      ...(isActive ? commitsProjectionFields(nextCache) : {}),
    });
  }

  async loadCommits(
    sessionId: string,
    options: {
      readonly reset?: boolean;
      readonly silent?: boolean;
      readonly repoRoot?: string;
    } = {},
  ): Promise<void> {
    const record = this.ensureRecord(sessionId);
    const targetRepo = this.resolveRepoRootForAction(sessionId, options.repoRoot);
    const repoKey = targetRepo ?? "";
    const currentCache = record.state.commitsByRepo[repoKey] ?? EMPTY_REPO_COMMITS_STATE;
    const reset = options.reset === true || !currentCache.loaded;
    if (!reset && (currentCache.loadingMore || !currentCache.hasMore)) {
      return;
    }
    const seq = ++record.commitsSeq;
    const skip = reset ? 0 : currentCache.commits.length;
    if (reset) {
      if (!options.silent) {
        this.patchRepoCommits(sessionId, repoKey, (prev) => ({
          ...prev,
          loading: true,
          error: undefined,
        }));
      }
    } else {
      this.patchRepoCommits(sessionId, repoKey, (prev) => ({
        ...prev,
        loadingMore: true,
        error: undefined,
      }));
    }
    try {
      const result = await this.api.log({
        sessionId,
        ...(targetRepo ? { repoPath: targetRepo } : {}),
        limit: this.commitPageSize,
        skip,
        all: true,
      });
      if (this.records.get(sessionId) !== record || record.commitsSeq !== seq) return;
      this.patchRepoCommits(sessionId, repoKey, (prev) => ({
        ...prev,
        commits: reset ? result.commits : mergeCommitsBySha(prev.commits, result.commits),
        hasMore: result.hasMore,
        loading: false,
        loadingMore: false,
        loaded: true,
        error: undefined,
      }));
    } catch (error) {
      if (
        this.records.get(sessionId) !== record ||
        record.commitsSeq !== seq ||
        isAbortError(error)
      )
        return;
      const { message } = formatErrorMessage(error);
      this.patchRepoCommits(sessionId, repoKey, (prev) => ({
        ...prev,
        loading: false,
        loadingMore: false,
        error: message,
      }));
    }
  }

  async toggleCommit(sessionId: string, sha: string, repoRoot?: string): Promise<void> {
    const record = this.ensureRecord(sessionId);
    const targetRepo = this.resolveRepoRootForAction(sessionId, repoRoot);
    const repoKey = targetRepo ?? "";
    const currentCache = record.state.commitsByRepo[repoKey] ?? EMPTY_REPO_COMMITS_STATE;

    if (currentCache.expandedCommitSha === sha) {
      this.patchRepoCommits(sessionId, repoKey, (prev) => ({
        ...prev,
        expandedCommitSha: undefined,
      }));
      return;
    }

    this.patchRepoCommits(sessionId, repoKey, (prev) => ({
      ...prev,
      expandedCommitSha: sha,
    }));
    if (currentCache.commitFilesBySha[sha] !== undefined) {
      return;
    }
    const seq = ++record.commitFilesSeq;
    this.patchRepoCommits(sessionId, repoKey, (prev) => ({
      ...prev,
      loadingCommitSha: sha,
    }));
    try {
      const details = await this.api.commitFiles({
        sessionId,
        ...(targetRepo ? { repoPath: targetRepo } : {}),
        sha,
      });
      if (this.records.get(sessionId) !== record || record.commitFilesSeq !== seq) return;
      this.patchRepoCommits(sessionId, repoKey, (prev) => ({
        ...prev,
        loadingCommitSha: prev.loadingCommitSha === sha ? undefined : prev.loadingCommitSha,
        commitFilesBySha: {
          ...prev.commitFilesBySha,
          [sha]: details,
        },
      }));
    } catch (error) {
      if (
        this.records.get(sessionId) !== record ||
        record.commitFilesSeq !== seq ||
        isAbortError(error)
      )
        return;
      const { message } = formatErrorMessage(error);
      this.patchRepoCommits(sessionId, repoKey, (prev) => ({
        ...prev,
        loadingCommitSha: prev.loadingCommitSha === sha ? undefined : prev.loadingCommitSha,
      }));
      this.showNotice(sessionId, "error", message);
    }
  }

  async selectCommitFile(
    sessionId: string,
    sha: string,
    file: GitFileEntry,
    repoRoot?: string,
  ): Promise<void> {
    const resolvedRepo = this.resolveRepoRootForAction(sessionId, repoRoot);
    await this.selectTarget(sessionId, {
      scope: "commit",
      sha,
      path: file.path,
      ...(resolvedRepo ? { repoRoot: resolvedRepo } : {}),
    });
  }

  async stage(sessionId: string, paths?: readonly string[], repoRoot?: string): Promise<boolean> {
    const targetRepo = this.resolveRepoRootForAction(sessionId, repoRoot);
    return (
      (await this.runBusyAction(sessionId, "stage", targetRepo, async () => {
        await this.api.stage({
          sessionId,
          ...(targetRepo ? { repoPath: targetRepo } : {}),
          ...(paths && paths.length > 0 ? { paths } : { all: true }),
        });
        const prev = this.getSnapshot(sessionId).selectedTarget;
        const status = targetRepo
          ? await this.refreshRepoStatus(sessionId, targetRepo, { silent: true })
          : await this.refreshStatus(sessionId, { silent: true });
        if (
          prev &&
          prev.scope === "unstaged" &&
          (prev.repoRoot ?? targetRepo) === targetRepo &&
          status?.isGitRepo
        ) {
          if (!workingTargetExistsInStatus(prev, status)) {
            const moved = status.staged.some((entry) => entry.path === prev.path);
            if (moved) {
              await this.selectTarget(sessionId, {
                scope: "staged",
                path: prev.path,
                ...(targetRepo ? { repoRoot: targetRepo } : {}),
              });
            } else {
              this.clearSelectedTarget(sessionId);
            }
          } else {
            await this.selectTarget(sessionId, prev, { silent: true });
          }
        }
        return true;
      })) === true
    );
  }

  async unstage(sessionId: string, paths?: readonly string[], repoRoot?: string): Promise<boolean> {
    const targetRepo = this.resolveRepoRootForAction(sessionId, repoRoot);
    return (
      (await this.runBusyAction(sessionId, "unstage", targetRepo, async () => {
        await this.api.unstage({
          sessionId,
          ...(targetRepo ? { repoPath: targetRepo } : {}),
          ...(paths && paths.length > 0 ? { paths } : { all: true }),
        });
        const prev = this.getSnapshot(sessionId).selectedTarget;
        const status = targetRepo
          ? await this.refreshRepoStatus(sessionId, targetRepo, { silent: true })
          : await this.refreshStatus(sessionId, { silent: true });
        if (
          prev &&
          prev.scope === "staged" &&
          (prev.repoRoot ?? targetRepo) === targetRepo &&
          status?.isGitRepo
        ) {
          if (!workingTargetExistsInStatus(prev, status)) {
            const moved = status.unstaged.some((entry) => entry.path === prev.path);
            if (moved) {
              await this.selectTarget(sessionId, {
                scope: "unstaged",
                path: prev.path,
                ...(targetRepo ? { repoRoot: targetRepo } : {}),
              });
            } else {
              this.clearSelectedTarget(sessionId);
            }
          } else {
            await this.selectTarget(sessionId, prev, { silent: true });
          }
        }
        return true;
      })) === true
    );
  }

  async discard(
    sessionId: string,
    paths: readonly string[],
    options: { readonly includeUntracked?: boolean; readonly repoRoot?: string } = {},
  ): Promise<boolean> {
    if (paths.length === 0) return false;
    const targetRepo = this.resolveRepoRootForAction(sessionId, options.repoRoot);
    return (
      (await this.runBusyAction(sessionId, "discard", targetRepo, async () => {
        await this.api.discard({
          sessionId,
          ...(targetRepo ? { repoPath: targetRepo } : {}),
          paths,
          ...(options.includeUntracked ? { includeUntracked: true } : {}),
        });
        if (targetRepo) {
          await this.refreshRepoStatus(sessionId, targetRepo, { silent: true, refreshDiff: true });
        } else {
          await this.refreshStatus(sessionId, { silent: true, refreshDiff: true });
        }
        return true;
      })) === true
    );
  }

  private async refreshSiblingWorktreesQuietly(
    sessionId: string,
    originRepoRoot: string | undefined,
  ): Promise<void> {
    const repos = this.getSnapshot(sessionId).repos;
    if (repos.length <= 1) return;
    const hasWorktree = repos.some((r) => r.kind === "worktree");
    if (!hasWorktree) return;
    await Promise.all(
      repos
        .filter(
          (r) => r.repoRoot !== originRepoRoot && (r.kind === "worktree" || r.kind === "current"),
        )
        .map((r) => this.refreshRepoStatus(sessionId, r.repoRoot, { silent: true })),
    );
  }

  async commit(
    sessionId: string,
    message: string,
    options: {
      readonly amend?: boolean;
      readonly push?: boolean;
      readonly repoRoot?: string;
    } = {},
  ): Promise<WebGitCommitResult | undefined> {
    const targetRepo = this.resolveRepoRootForAction(sessionId, options.repoRoot);
    const action: GitBusyAction = options.push ? "commitAndPush" : "commit";
    return this.runBusyAction(sessionId, action, targetRepo, async () => {
      const result = await this.api.commit({
        sessionId,
        ...(targetRepo ? { repoPath: targetRepo } : {}),
        message,
        ...(options.amend ? { amend: true } : {}),
      });
      if (options.push) {
        const snapshot = this.getSnapshot(sessionId);
        const repoStatus = targetRepo ? snapshot.statusByRepo[targetRepo] : snapshot.status;
        await this.api.push({
          sessionId,
          ...(targetRepo ? { repoPath: targetRepo } : {}),
          ...(repoStatus && !repoStatus.upstream ? { setUpstream: true } : {}),
        });
      }
      if (targetRepo) {
        await this.refreshRepoStatus(sessionId, targetRepo, { silent: true, refreshDiff: true });
        void this.refreshSiblingWorktreesQuietly(sessionId, targetRepo);
      } else {
        await this.refreshStatus(sessionId, { silent: true, refreshDiff: true });
      }
      const repoKey = targetRepo ?? "";
      if (this.getSnapshot(sessionId).commitsByRepo[repoKey]?.loaded) {
        await this.loadCommits(sessionId, {
          reset: true,
          silent: true,
          ...(targetRepo ? { repoRoot: targetRepo } : {}),
        });
      }
      return result;
    });
  }

  async push(sessionId: string, repoRoot?: string): Promise<boolean> {
    const targetRepo = this.resolveRepoRootForAction(sessionId, repoRoot);
    return (
      (await this.runBusyAction(sessionId, "push", targetRepo, async () => {
        const snapshot = this.getSnapshot(sessionId);
        const repoStatus = targetRepo ? snapshot.statusByRepo[targetRepo] : snapshot.status;
        await this.api.push({
          sessionId,
          ...(targetRepo ? { repoPath: targetRepo } : {}),
          ...(repoStatus && !repoStatus.upstream ? { setUpstream: true } : {}),
        });
        if (targetRepo) {
          await this.refreshRepoStatus(sessionId, targetRepo, { silent: true });
        } else {
          await this.refreshStatus(sessionId, { silent: true });
        }
        return true;
      })) === true
    );
  }

  async pull(sessionId: string, repoRoot?: string): Promise<boolean> {
    const targetRepo = this.resolveRepoRootForAction(sessionId, repoRoot);
    return (
      (await this.runBusyAction(sessionId, "pull", targetRepo, async () => {
        await this.api.pull({
          sessionId,
          ...(targetRepo ? { repoPath: targetRepo } : {}),
        });
        if (targetRepo) {
          await this.refreshRepoStatus(sessionId, targetRepo, { silent: true, refreshDiff: true });
          void this.refreshSiblingWorktreesQuietly(sessionId, targetRepo);
        } else {
          await this.refreshStatus(sessionId, { silent: true, refreshDiff: true });
        }
        const repoKey = targetRepo ?? "";
        if (this.getSnapshot(sessionId).commitsByRepo[repoKey]?.loaded) {
          await this.loadCommits(sessionId, {
            reset: true,
            silent: true,
            ...(targetRepo ? { repoRoot: targetRepo } : {}),
          });
        }
        return true;
      })) === true
    );
  }

  async checkout(
    sessionId: string,
    branch: string,
    options: { readonly create?: boolean; readonly repoRoot?: string } = {},
  ): Promise<string | undefined> {
    const targetRepo = this.resolveRepoRootForAction(sessionId, options.repoRoot);
    return this.runBusyAction(sessionId, "checkout", targetRepo, async () => {
      const result = await this.api.checkout({
        sessionId,
        ...(targetRepo ? { repoPath: targetRepo } : {}),
        branch,
        ...(options.create ? { create: true } : {}),
      });
      const latest = this.ensureRecord(sessionId).state;
      const nextBranchesByRepo = { ...latest.branchesByRepo };
      if (targetRepo) delete nextBranchesByRepo[targetRepo];
      this.patch(sessionId, {
        branchesByRepo: nextBranchesByRepo,
        ...(targetRepo === undefined || latest.activeRepoRoot === targetRepo
          ? { branches: undefined }
          : {}),
      });
      if (targetRepo) {
        await this.refreshRepoStatus(sessionId, targetRepo, { silent: true, refreshDiff: true });
        void this.refreshSiblingWorktreesQuietly(sessionId, targetRepo);
      } else {
        await this.refreshStatus(sessionId, { silent: true, refreshDiff: true });
      }
      const repoKey = targetRepo ?? "";
      if (this.getSnapshot(sessionId).commitsByRepo[repoKey]?.loaded) {
        await this.loadCommits(sessionId, {
          reset: true,
          silent: true,
          ...(targetRepo ? { repoRoot: targetRepo } : {}),
        });
      }
      return result.branch;
    });
  }

  pruneSession(sessionId: string): void {
    const record = this.records.get(sessionId);
    if (!record) return;
    record.diffAbort?.abort();
    record.diffAbort = undefined;
    record.diffSeq += 1;
    record.branchesSeq += 1;
    record.commitsSeq += 1;
    record.commitFilesSeq += 1;
    this.records.delete(sessionId);
  }

  dispose(): void {
    for (const record of this.records.values()) {
      record.diffAbort?.abort();
      record.diffAbort = undefined;
      record.diffSeq += 1;
      record.branchesSeq += 1;
      record.commitsSeq += 1;
      record.commitFilesSeq += 1;
    }
    this.records.clear();
    this.sessionListeners.clear();
    this.preferenceListeners.clear();
  }

  private async reconcileSelectedTargetWithStatuses(
    sessionId: string,
    statusByRepo: Readonly<Record<string, WebGitStatusResult | undefined>>,
    fallbackStatus: WebGitStatusResult,
    refreshDiff: boolean,
  ): Promise<void> {
    const target = this.getSnapshot(sessionId).selectedTarget;
    if (!target || target.scope === "commit") return;
    const ownerStatus = target.repoRoot ? statusByRepo[target.repoRoot] : fallbackStatus;
    if (!ownerStatus || !workingTargetExistsInStatus(target, ownerStatus)) {
      this.clearSelectedTarget(sessionId);
      return;
    }
    if (refreshDiff) {
      await this.selectTarget(sessionId, target, { silent: true });
    }
  }

  private async runBusyAction<T>(
    sessionId: string,
    action: GitBusyAction,
    repoRoot: string | undefined,
    fn: () => Promise<T>,
  ): Promise<T | undefined> {
    const record = this.ensureRecord(sessionId);
    if (record.state.busyAction !== undefined) {
      return undefined;
    }
    this.patch(sessionId, { busyAction: action, busyRepoRoot: repoRoot });
    try {
      return await fn();
    } catch (error) {
      if (!isAbortError(error)) {
        const { message } = formatErrorMessage(error);
        this.showNotice(sessionId, "error", message);
      }
      return undefined;
    } finally {
      if (this.records.get(sessionId) === record) {
        this.patch(sessionId, { busyAction: undefined, busyRepoRoot: undefined });
      }
    }
  }

  private touchRecord(sessionId: string): void {
    const existing = this.records.get(sessionId);
    if (!existing) return;
    this.records.delete(sessionId);
    this.records.set(sessionId, existing);
  }

  private evictOverflowSessions(protectedSessionId?: string): void {
    if (this.records.size <= this.maxCachedSessions) return;
    for (const [candidateId, candidate] of [...this.records.entries()]) {
      if (this.records.size <= this.maxCachedSessions) break;
      if (candidateId === protectedSessionId) continue;
      if ((this.sessionListeners.get(candidateId)?.size ?? 0) > 0) continue;
      if (candidate.state.busyAction !== undefined || candidate.inFlightStatus !== undefined) {
        continue;
      }
      this.pruneSession(candidateId);
    }
  }

  private ensureRecord(sessionId: string): SessionInternalRecord {
    let record = this.records.get(sessionId);
    if (record) {
      this.records.delete(sessionId);
      this.records.set(sessionId, record);
      return record;
    }
    record = {
      state: INITIAL_GIT_SESSION_STATE,
      lastStatusFetchAt: 0,
      inFlightStatus: undefined,
      diffAbort: undefined,
      diffSeq: 0,
      branchesSeq: 0,
      commitsSeq: 0,
      commitFilesSeq: 0,
      userTouchedExpanded: false,
    };
    this.records.set(sessionId, record);
    this.evictOverflowSessions(sessionId);
    return record;
  }

  private patch(sessionId: string, partial: Partial<GitSessionState>): void {
    const record = this.ensureRecord(sessionId);
    record.state = Object.freeze({ ...record.state, ...partial });
    this.emitSession(sessionId);
  }

  private emitSession(sessionId: string): void {
    const set = this.sessionListeners.get(sessionId);
    if (!set) return;
    for (const listener of [...set]) {
      listener();
    }
  }

  private emitPreferences(): void {
    for (const listener of [...this.preferenceListeners]) {
      listener();
    }
  }
}

function mergeCommitsBySha(
  existing: readonly GitCommitNode[],
  incoming: readonly GitCommitNode[],
): readonly GitCommitNode[] {
  const seen = new Set(existing.map((item) => item.sha));
  const merged = [...existing];
  for (const item of incoming) {
    if (!seen.has(item.sha)) {
      seen.add(item.sha);
      merged.push(item);
    }
  }
  return merged;
}
