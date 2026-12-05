/**
 * Lightweight per-session Git workbench store.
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
  GitWorkbenchSection,
  WebGitBranchesResult,
  WebGitCommitFilesResult,
  WebGitCommitResult,
  WebGitDiffResult,
  WebGitStatusResult,
} from "./git-workbench-types.ts";

export type GitBusyAction =
  "stage" | "unstage" | "discard" | "commit" | "commitAndPush" | "push" | "pull" | "checkout";

export interface GitNotice {
  readonly id: number;
  readonly tone: "success" | "error" | "info";
  readonly text: string;
}

export interface GitSessionState {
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
}

const DIFF_MODE_STORAGE_KEY = "codexhost.git.diffMode";
const FILE_VIEW_MODE_STORAGE_KEY = "codexhost.git.fileViewMode";
const DEFAULT_THROTTLE_MS = 1500;
const DEFAULT_COMMIT_PAGE_SIZE = 60;

export const INITIAL_GIT_SESSION_STATE: GitSessionState = Object.freeze({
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

export function isSameDiffTarget(
  a: GitDiffTarget | undefined,
  b: GitDiffTarget | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.scope !== b.scope || a.path !== b.path) return false;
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
): GitDiffTarget | undefined {
  if (!status || !status.isGitRepo) return undefined;
  if (status.staged.length > 0) {
    return { scope: "staged", path: status.staged[0].path };
  }
  if (status.unstaged.length > 0) {
    return { scope: "unstaged", path: status.unstaged[0].path };
  }
  if (status.conflicted.length > 0) {
    return { scope: "unstaged", path: status.conflicted[0].path };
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

export class GitWorkbenchStore {
  private readonly api: GitApi;
  private readonly now: () => number;
  private readonly throttleMs: number;
  private readonly commitPageSize: number;
  private readonly storage: Pick<Storage, "getItem" | "setItem"> | null;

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
    return totalGitChangesCount(this.records.get(sessionId)?.state.status);
  }

  subscribe(sessionId: string, listener: () => void): () => void {
    let set = this.sessionListeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.sessionListeners.set(sessionId, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) {
        this.sessionListeners.delete(sessionId);
      }
    };
  }

  setActiveSection(sessionId: string, section: GitWorkbenchSection): void {
    const record = this.ensureRecord(sessionId);
    if (record.state.activeSection === section) return;
    this.patch(sessionId, { activeSection: section });
    if (section === "commits" && !record.state.commitsLoaded && !record.state.commitsLoading) {
      void this.loadCommits(sessionId);
    }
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

  async refreshStatus(
    sessionId: string,
    options: { readonly silent?: boolean; readonly refreshDiff?: boolean } = {},
  ): Promise<WebGitStatusResult | undefined> {
    const record = this.ensureRecord(sessionId);
    if (record.inFlightStatus) {
      return record.inFlightStatus;
    }
    const silent = options.silent === true && record.state.status !== undefined;
    if (!silent) {
      this.patch(sessionId, {
        statusLoading: true,
        statusError: undefined,
        statusErrorCode: undefined,
      });
    }
    const request = (async (): Promise<WebGitStatusResult | undefined> => {
      try {
        const status = await this.api.status({ sessionId });
        record.lastStatusFetchAt = this.now();
        this.patch(sessionId, {
          status,
          statusLoading: false,
          statusError: undefined,
          statusErrorCode: undefined,
        });
        await this.reconcileSelectedTargetWithStatus(
          sessionId,
          status,
          options.refreshDiff === true,
        );
        return status;
      } catch (error) {
        if (isAbortError(error)) return undefined;
        const { message, code } = formatErrorMessage(error);
        this.patch(sessionId, {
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

  async selectTarget(
    sessionId: string,
    target: GitDiffTarget,
    options: { readonly force?: boolean; readonly silent?: boolean } = {},
  ): Promise<void> {
    const record = this.ensureRecord(sessionId);
    record.diffAbort?.abort();
    const controller = new AbortController();
    record.diffAbort = controller;
    const seq = ++record.diffSeq;
    const sameTarget = isSameDiffTarget(record.state.selectedTarget, target);
    const keepDiff = options.silent === true && sameTarget;

    this.patch(sessionId, {
      selectedTarget: target,
      diff: keepDiff ? record.state.diff : undefined,
      diffLoading: !keepDiff,
      diffError: undefined,
    });

    try {
      const diff = await this.api.diff(
        {
          sessionId,
          path: target.path,
          scope: target.scope,
          ...(target.scope === "commit" ? { commitSha: target.sha } : {}),
          ...(options.force ? { force: true } : {}),
        },
        { signal: controller.signal },
      );
      if (record.diffSeq !== seq || controller.signal.aborted) return;
      this.patch(sessionId, {
        diff,
        diffLoading: false,
        diffError: undefined,
      });
    } catch (error) {
      if (record.diffSeq !== seq || isAbortError(error)) return;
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

  async loadBranches(sessionId: string): Promise<WebGitBranchesResult | undefined> {
    const record = this.ensureRecord(sessionId);
    const seq = ++record.branchesSeq;
    this.patch(sessionId, { branchesLoading: true, branchesError: undefined });
    try {
      const branches = await this.api.branches({ sessionId });
      if (record.branchesSeq !== seq) return undefined;
      this.patch(sessionId, {
        branches,
        branchesLoading: false,
        branchesError: undefined,
      });
      return branches;
    } catch (error) {
      if (record.branchesSeq !== seq || isAbortError(error)) return undefined;
      const { message } = formatErrorMessage(error);
      this.patch(sessionId, {
        branchesLoading: false,
        branchesError: message,
      });
      return undefined;
    }
  }

  async loadCommits(
    sessionId: string,
    options: { readonly reset?: boolean; readonly silent?: boolean } = {},
  ): Promise<void> {
    const record = this.ensureRecord(sessionId);
    const reset = options.reset === true || !record.state.commitsLoaded;
    if (!reset && (record.state.commitsLoadingMore || !record.state.commitsHasMore)) {
      return;
    }
    const seq = ++record.commitsSeq;
    const skip = reset ? 0 : record.state.commits.length;
    if (reset) {
      if (!options.silent) {
        this.patch(sessionId, { commitsLoading: true, commitsError: undefined });
      }
    } else {
      this.patch(sessionId, { commitsLoadingMore: true, commitsError: undefined });
    }
    try {
      const result = await this.api.log({
        sessionId,
        limit: this.commitPageSize,
        skip,
        all: true,
      });
      if (record.commitsSeq !== seq) return;
      const commits = reset
        ? result.commits
        : mergeCommitsBySha(record.state.commits, result.commits);
      this.patch(sessionId, {
        commits,
        commitsHasMore: result.hasMore,
        commitsLoading: false,
        commitsLoadingMore: false,
        commitsLoaded: true,
        commitsError: undefined,
      });
    } catch (error) {
      if (record.commitsSeq !== seq || isAbortError(error)) return;
      const { message } = formatErrorMessage(error);
      this.patch(sessionId, {
        commitsLoading: false,
        commitsLoadingMore: false,
        commitsError: message,
      });
    }
  }

  async toggleCommit(sessionId: string, sha: string): Promise<void> {
    const record = this.ensureRecord(sessionId);
    if (record.state.expandedCommitSha === sha) {
      this.patch(sessionId, { expandedCommitSha: undefined });
      return;
    }
    this.patch(sessionId, { expandedCommitSha: sha });
    if (record.state.commitFilesBySha[sha] !== undefined) {
      return;
    }
    const seq = ++record.commitFilesSeq;
    this.patch(sessionId, { loadingCommitSha: sha });
    try {
      const details = await this.api.commitFiles({ sessionId, sha });
      if (record.commitFilesSeq !== seq) return;
      this.patch(sessionId, {
        loadingCommitSha:
          record.state.loadingCommitSha === sha ? undefined : record.state.loadingCommitSha,
        commitFilesBySha: {
          ...record.state.commitFilesBySha,
          [sha]: details,
        },
      });
    } catch (error) {
      if (record.commitFilesSeq !== seq || isAbortError(error)) return;
      const { message } = formatErrorMessage(error);
      this.patch(sessionId, {
        loadingCommitSha:
          record.state.loadingCommitSha === sha ? undefined : record.state.loadingCommitSha,
      });
      this.showNotice(sessionId, "error", message);
    }
  }

  async selectCommitFile(sessionId: string, sha: string, file: GitFileEntry): Promise<void> {
    await this.selectTarget(sessionId, { scope: "commit", sha, path: file.path });
  }

  async stage(sessionId: string, paths?: readonly string[]): Promise<boolean> {
    return (
      (await this.runBusyAction(sessionId, "stage", async () => {
        await this.api.stage(
          paths && paths.length > 0 ? { sessionId, paths } : { sessionId, all: true },
        );
        const prev = this.getSnapshot(sessionId).selectedTarget;
        const status = await this.refreshStatus(sessionId, { silent: true });
        if (prev && prev.scope === "unstaged" && status?.isGitRepo) {
          if (!workingTargetExistsInStatus(prev, status)) {
            const moved = status.staged.some((entry) => entry.path === prev.path);
            if (moved) {
              await this.selectTarget(sessionId, { scope: "staged", path: prev.path });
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

  async unstage(sessionId: string, paths?: readonly string[]): Promise<boolean> {
    return (
      (await this.runBusyAction(sessionId, "unstage", async () => {
        await this.api.unstage(
          paths && paths.length > 0 ? { sessionId, paths } : { sessionId, all: true },
        );
        const prev = this.getSnapshot(sessionId).selectedTarget;
        const status = await this.refreshStatus(sessionId, { silent: true });
        if (prev && prev.scope === "staged" && status?.isGitRepo) {
          if (!workingTargetExistsInStatus(prev, status)) {
            const moved = status.unstaged.some((entry) => entry.path === prev.path);
            if (moved) {
              await this.selectTarget(sessionId, { scope: "unstaged", path: prev.path });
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
    options: { readonly includeUntracked?: boolean } = {},
  ): Promise<boolean> {
    if (paths.length === 0) return false;
    return (
      (await this.runBusyAction(sessionId, "discard", async () => {
        await this.api.discard({
          sessionId,
          paths,
          ...(options.includeUntracked ? { includeUntracked: true } : {}),
        });
        await this.refreshStatus(sessionId, { silent: true, refreshDiff: true });
        return true;
      })) === true
    );
  }

  async commit(
    sessionId: string,
    message: string,
    options: { readonly amend?: boolean; readonly push?: boolean } = {},
  ): Promise<WebGitCommitResult | undefined> {
    const action: GitBusyAction = options.push ? "commitAndPush" : "commit";
    return this.runBusyAction(sessionId, action, async () => {
      const result = await this.api.commit({
        sessionId,
        message,
        ...(options.amend ? { amend: true } : {}),
      });
      if (options.push) {
        const currentStatus = this.getSnapshot(sessionId).status;
        await this.api.push({
          sessionId,
          ...(currentStatus && !currentStatus.upstream ? { setUpstream: true } : {}),
        });
      }
      const record = this.ensureRecord(sessionId);
      await this.refreshStatus(sessionId, { silent: true, refreshDiff: true });
      if (record.state.commitsLoaded) {
        await this.loadCommits(sessionId, { reset: true, silent: true });
      }
      return result;
    });
  }

  async push(sessionId: string): Promise<boolean> {
    return (
      (await this.runBusyAction(sessionId, "push", async () => {
        const currentStatus = this.getSnapshot(sessionId).status;
        await this.api.push({
          sessionId,
          ...(currentStatus && !currentStatus.upstream ? { setUpstream: true } : {}),
        });
        await this.refreshStatus(sessionId, { silent: true });
        return true;
      })) === true
    );
  }

  async pull(sessionId: string): Promise<boolean> {
    return (
      (await this.runBusyAction(sessionId, "pull", async () => {
        await this.api.pull({ sessionId });
        const record = this.ensureRecord(sessionId);
        await this.refreshStatus(sessionId, { silent: true, refreshDiff: true });
        if (record.state.commitsLoaded) {
          await this.loadCommits(sessionId, { reset: true, silent: true });
        }
        return true;
      })) === true
    );
  }

  async checkout(
    sessionId: string,
    branch: string,
    options: { readonly create?: boolean } = {},
  ): Promise<string | undefined> {
    return this.runBusyAction(sessionId, "checkout", async () => {
      const result = await this.api.checkout({
        sessionId,
        branch,
        ...(options.create ? { create: true } : {}),
      });
      const record = this.ensureRecord(sessionId);
      this.patch(sessionId, { branches: undefined });
      await this.refreshStatus(sessionId, { silent: true, refreshDiff: true });
      if (record.state.commitsLoaded) {
        await this.loadCommits(sessionId, { reset: true, silent: true });
      }
      return result.branch;
    });
  }

  pruneSession(sessionId: string): void {
    const record = this.records.get(sessionId);
    if (!record) return;
    record.diffAbort?.abort();
    record.diffAbort = undefined;
    this.records.delete(sessionId);
  }

  dispose(): void {
    for (const record of this.records.values()) {
      record.diffAbort?.abort();
      record.diffAbort = undefined;
    }
    this.records.clear();
    this.sessionListeners.clear();
    this.preferenceListeners.clear();
  }

  private async reconcileSelectedTargetWithStatus(
    sessionId: string,
    status: WebGitStatusResult,
    refreshDiff: boolean,
  ): Promise<void> {
    const target = this.getSnapshot(sessionId).selectedTarget;
    if (!target || target.scope === "commit") return;
    if (!workingTargetExistsInStatus(target, status)) {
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
    fn: () => Promise<T>,
  ): Promise<T | undefined> {
    const record = this.ensureRecord(sessionId);
    if (record.state.busyAction !== undefined) {
      return undefined;
    }
    this.patch(sessionId, { busyAction: action });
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
        this.patch(sessionId, { busyAction: undefined });
      }
    }
  }

  private ensureRecord(sessionId: string): SessionInternalRecord {
    let record = this.records.get(sessionId);
    if (!record) {
      record = {
        state: INITIAL_GIT_SESSION_STATE,
        lastStatusFetchAt: 0,
        inFlightStatus: undefined,
        diffAbort: undefined,
        diffSeq: 0,
        branchesSeq: 0,
        commitsSeq: 0,
        commitFilesSeq: 0,
      };
      this.records.set(sessionId, record);
    }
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
  const seen = new Set(existing.map((node) => node.sha));
  const merged = [...existing];
  for (const node of incoming) {
    if (!seen.has(node.sha)) {
      seen.add(node.sha);
      merged.push(node);
    }
  }
  return merged;
}
