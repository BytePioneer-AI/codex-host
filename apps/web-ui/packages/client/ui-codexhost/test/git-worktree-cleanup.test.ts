import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ApiError, type GitApi } from "../src/client/git/git-api.ts";
import { GitSourceControl, selectWorktreeRepos } from "../src/client/git/GitSourceControl.tsx";
import { GitWorkbenchStore } from "../src/client/git/git-store.ts";
import en from "../src/client/git/locales/en.json";
import zh from "../src/client/git/locales/zh.json";
import {
  WEB_GIT_ERROR_CODES,
  type GitRepoDescriptor,
  type WebGitReposResult,
  type WebGitStatusResult,
} from "../src/client/git/git-workbench-types.ts";

function makeRepo(overrides: Partial<GitRepoDescriptor> = {}): GitRepoDescriptor {
  return {
    repoRoot: "/repo",
    name: "repo",
    displayPath: "/repo",
    kind: "current",
    branch: "main",
    detached: false,
    headSha: "1234567890abcdef",
    isMainWorktree: true,
    canWrite: true,
    removable: false,
    ...overrides,
  };
}

function makeStatus(repoRoot = "/repo"): WebGitStatusResult {
  return {
    isGitRepo: true,
    repoRoot,
    branch: "main",
    detached: false,
    headSha: "1234567890abcdef",
    staged: [],
    unstaged: [],
    conflicted: [],
    stagedTotals: { additions: 0, deletions: 0 },
    unstagedTotals: { additions: 0, deletions: 0 },
    canWrite: true,
  };
}

function createStoreApi(overrides: Partial<GitApi> = {}): GitApi {
  const mainRepo = makeRepo();
  const managedWt = makeRepo({
    repoRoot: "/home/user/.codexhost/worktrees/repo-abc/feat-demo",
    name: "feat-demo",
    displayPath: "~/.codexhost/worktrees/repo-abc/feat-demo",
    kind: "worktree",
    branch: "feat/demo",
    isMainWorktree: false,
    managedWorktree: true,
  });
  return {
    repos: vi.fn(async (): Promise<WebGitReposResult> => ({
      workspaceRoot: "/repo",
      repos: [mainRepo, managedWt],
      defaultRepoRoot: "/repo",
    })),
    addRepo: vi.fn(async () => ({ workspaceRoot: "/repo", repos: [mainRepo] })),
    removeRepo: vi.fn(async () => ({ workspaceRoot: "/repo", repos: [mainRepo] })),
    removeWorktree: vi.fn(async () => ({
      workspaceRoot: "/repo",
      repos: [mainRepo],
      defaultRepoRoot: "/repo",
    })),
    status: vi.fn(async (params) => makeStatus(params.repoPath ?? "/repo")),
    diff: vi.fn(async () => ({
      path: "a.ts",
      status: "modified",
      scope: "unstaged",
      binary: false,
      tooLarge: false,
      totalLines: 1,
      additions: 1,
      deletions: 0,
      patch: "",
    })),
    log: vi.fn(async () => ({ commits: [], hasMore: false })),
    commitFiles: vi.fn(async () => ({
      sha: "1234567",
      shortSha: "1234567",
      subject: "init",
      authorName: "Test",
      authoredAt: "2026-01-01T00:00:00Z",
      files: [],
    })),
    branches: vi.fn(async () => ({
      current: "main",
      detached: false,
      local: [{ name: "main", current: true }],
      remote: [],
    })),
    stage: vi.fn(async () => ({ ok: true as const })),
    unstage: vi.fn(async () => ({ ok: true as const })),
    discard: vi.fn(async () => ({ ok: true as const })),
    applyPatch: vi.fn(async () => ({ ok: true as const })),
    commit: vi.fn(async () => ({ sha: "1234567", summary: "init" })),
    push: vi.fn(async () => ({ output: "" })),
    pull: vi.fn(async () => ({ output: "" })),
    checkout: vi.fn(async () => ({ branch: "main" })),
    stashList: vi.fn(async () => ({ entries: [] })),
    stashPush: vi.fn(async () => ({ ok: true as const })),
    stashApply: vi.fn(async () => ({ ok: true as const })),
    stashPop: vi.fn(async () => ({ ok: true as const })),
    stashDrop: vi.fn(async () => ({ ok: true as const })),
    abortOperation: vi.fn(async () => ({ ok: true as const })),
    ...overrides,
  };
}

describe("GitWorkbenchStore managed worktree cleanup", () => {
  it("removes a managed worktree, prunes stale repo state, and falls back activeRepoRoot", async () => {
    const wtRoot = "/home/user/.codexhost/worktrees/repo-abc/feat-demo";
    const api = createStoreApi();
    const store = new GitWorkbenchStore({ api, storage: null });

    await store.refreshStatus("s1");
    store.setActiveRepo("s1", wtRoot);
    expect(store.getSnapshot("s1").activeRepoRoot).toBe(wtRoot);

    const outcome = await store.removeWorktree("s1", wtRoot);
    expect(outcome).toEqual({ ok: true });
    expect(api.removeWorktree).toHaveBeenCalledWith({ sessionId: "s1", repoPath: wtRoot });
    expect(store.getSnapshot("s1").repos).toHaveLength(1);
    expect(store.getSnapshot("s1").activeRepoRoot).toBe("/repo");
  });

  it("returns dirty outcome without error banner on git/worktree-dirty, then succeeds with force", async () => {
    const wtRoot = "/home/user/.codexhost/worktrees/repo-abc/feat-demo";
    const removeWorktree = vi
      .fn<GitApi["removeWorktree"]>()
      .mockRejectedValueOnce(
        new ApiError("Worktree has changes", WEB_GIT_ERROR_CODES.worktreeDirty),
      )
      .mockResolvedValueOnce({
        workspaceRoot: "/repo",
        repos: [makeRepo()],
        defaultRepoRoot: "/repo",
      });
    const api = createStoreApi({ removeWorktree });
    const store = new GitWorkbenchStore({ api, storage: null });

    await store.refreshStatus("s1");
    const first = await store.removeWorktree("s1", wtRoot, false);
    expect(first).toEqual({ ok: false, dirty: true, message: "Worktree has changes" });
    expect(store.getSnapshot("s1").notice).toBeUndefined();

    const second = await store.removeWorktree("s1", wtRoot, true);
    expect(second).toEqual({ ok: true });
    expect(removeWorktree).toHaveBeenNthCalledWith(2, {
      sessionId: "s1",
      repoPath: wtRoot,
      force: true,
    });
  });

  it("shows worktree section for 1 main + 1 linked worktree even when opened from the linked worktree", () => {
    const mainAsWorktree = makeRepo({
      repoRoot: "/repo",
      kind: "worktree",
      isMainWorktree: true,
    });
    const currentLinked = makeRepo({
      repoRoot: "/home/user/.codexhost-worktrees/repo-abc/feat-demo",
      name: "feat-demo",
      kind: "current",
      branch: "feat/demo",
      isMainWorktree: false,
      managedWorktree: true,
    });
    expect(selectWorktreeRepos([currentLinked, mainAsWorktree])).toEqual([
      currentLinked,
      mainAsWorktree,
    ]);

    const mainAsCurrent = makeRepo({ repoRoot: "/repo", kind: "current", isMainWorktree: true });
    const siblingLinked = makeRepo({
      repoRoot: "/home/user/.codexhost-worktrees/repo-abc/feat-demo",
      kind: "worktree",
      isMainWorktree: false,
      managedWorktree: true,
    });
    expect(selectWorktreeRepos([mainAsCurrent, siblingLinked])).toEqual([
      mainAsCurrent,
      siblingLinked,
    ]);

    // Single repo or multiple unrelated subrepos with no linked worktrees stay hidden
    expect(selectWorktreeRepos([mainAsCurrent])).toEqual([]);
    expect(
      selectWorktreeRepos([
        makeRepo({ repoRoot: "/a", kind: "subrepo", isMainWorktree: true }),
        makeRepo({ repoRoot: "/b", kind: "subrepo", isMainWorktree: true }),
      ]),
    ).toEqual([]);
  });

  it("prevents an in-flight refreshStatus from resurrecting a worktree removed concurrently", async () => {
    const wtRoot = "/home/user/.codexhost/worktrees/repo-abc/feat-demo";
    let releaseStatus!: (value: WebGitStatusResult) => void;
    const pendingStatus = new Promise<WebGitStatusResult>((resolve) => {
      releaseStatus = resolve;
    });
    const status = vi
      .fn<GitApi["status"]>()
      .mockImplementationOnce(async () => makeStatus("/repo"))
      .mockImplementationOnce(async () => pendingStatus);
    const api = createStoreApi({ status });
    const store = new GitWorkbenchStore({ api, storage: null });

    const refreshPromise = store.refreshStatus("s1", { force: true });
    await Promise.resolve();
    const outcome = await store.removeWorktree("s1", wtRoot);
    expect(outcome).toEqual({ ok: true });
    expect(store.getSnapshot("s1").repos.map((r) => r.repoRoot)).toEqual(["/repo"]);

    releaseStatus(makeStatus(wtRoot));
    await refreshPromise;
    expect(store.getSnapshot("s1").repos.map((r) => r.repoRoot)).toEqual(["/repo"]);
  });

  it("keeps zh and en worktrees locale keys synchronized", () => {
    const zhKeys = Object.keys(zh)
      .filter((k) => k.startsWith("worktrees."))
      .sort();
    const enKeys = Object.keys(en)
      .filter((k) => k.startsWith("worktrees."))
      .sort();
    expect(zhKeys.length).toBeGreaterThanOrEqual(10);
    expect(enKeys).toEqual(zhKeys);
  });

  it("renders GitSourceControl without missing React hook imports", () => {
    vi.stubGlobal("document", { body: {} });
    const repo = makeRepo();
    const status = makeStatus(repo.repoRoot);
    const noop = () => {};
    try {
      const html = renderToStaticMarkup(
        createElement(GitSourceControl, {
          repos: [repo],
          activeRepoRoot: repo.repoRoot,
          expandedRepos: new Set([repo.repoRoot]),
          statusByRepo: new Map([[repo.repoRoot, status]]),
          status,
          statusLoading: false,
          statusError: undefined,
          statusErrorCode: undefined,
          selectedTarget: undefined,
          fileViewMode: "tree",
          busyAction: undefined,
          canAddRepo: false,
          latestCommit: undefined,
          stashes: [],
          stashesLoading: false,
          stashesError: undefined,
          expandedStashSha: undefined,
          loadingStashSha: undefined,
          stashFilesBySha: new Map(),
          selectedStashFile: undefined,
          t: ((key: string) => key) as never,
          onFileViewModeChange: noop,
          onToggleRepoExpanded: noop,
          onActivateRepo: noop,
          onOpenAddRepo: noop,
          onRemoveWorktree: async () => ({ ok: true }),
          onRefresh: noop,
          onSelectFile: noop,
          onStageFiles: noop,
          onUnstageFiles: noop,
          onDiscardFiles: noop,
          onStashFiles: noop,
          onRefreshStashes: noop,
          onToggleStash: noop,
          onSelectStashFile: noop,
          onCreateStash: async () => true,
          onApplyStash: noop,
          onPopStash: noop,
          onDropStash: noop,
          onCommit: async () => true,
          onRequestLatestCommit: noop,
          onDraftCommitMessageWithAi: async () => ({ ok: false, message: "noop" }),
          onCopyNotice: noop,
          onRetry: noop,
        }),
      );
      expect(html.length).toBeGreaterThan(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
