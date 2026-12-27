import { describe, expect, it, vi } from "vitest";
import { ApiError, type GitApi } from "../src/client/git/git-api.ts";
import {
  DEFAULT_MAX_CACHED_GIT_DIFF_BYTES,
  DEFAULT_MAX_CACHED_GIT_SESSIONS,
  GitWorkbenchStore,
} from "../src/client/git/git-store.ts";
import {
  WEB_GIT_ERROR_CODES,
  type GitRepoDescriptor,
  type WebGitDiffResult,
  type WebGitLogResult,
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

function makeStatus(overrides: Partial<WebGitStatusResult> = {}): WebGitStatusResult {
  return {
    isGitRepo: true,
    repoRoot: "/repo",
    branch: "main",
    detached: false,
    headSha: "1234567890abcdef",
    upstream: "origin/main",
    ahead: 0,
    behind: 0,
    staged: [],
    unstaged: [{ path: "src/app.ts", status: "modified", additions: 4, deletions: 1 }],
    conflicted: [],
    stagedTotals: { additions: 0, deletions: 0 },
    unstagedTotals: { additions: 4, deletions: 1 },
    canWrite: true,
    ...overrides,
  };
}

function makeDiff(
  path: string,
  scope: "head" | "staged" | "unstaged" | "commit",
): WebGitDiffResult {
  return {
    path,
    status: "modified",
    scope,
    binary: false,
    tooLarge: false,
    totalLines: 10,
    additions: 4,
    deletions: 1,
    patch: `@@ -1,2 +1,5 @@\n+line for ${path}`,
  };
}

function createFakeApi(overrides: Partial<GitApi> = {}): GitApi {
  return {
    repos: vi.fn(async (): Promise<WebGitReposResult> => ({
      workspaceRoot: "/repo",
      repos: [makeRepo()],
      defaultRepoRoot: "/repo",
    })),
    addRepo: vi.fn(async (params): Promise<WebGitReposResult> => ({
      workspaceRoot: "/repo",
      repos: [
        makeRepo(),
        makeRepo({
          repoRoot: params.path,
          name: params.path.split("/").pop() || params.path,
          displayPath: params.path,
          kind: "manual",
          removable: true,
        }),
      ],
      defaultRepoRoot: "/repo",
    })),
    removeRepo: vi.fn(async (): Promise<WebGitReposResult> => ({
      workspaceRoot: "/repo",
      repos: [makeRepo()],
      defaultRepoRoot: "/repo",
    })),
    removeWorktree: vi.fn(async (): Promise<WebGitReposResult> => ({
      workspaceRoot: "/repo",
      repos: [makeRepo()],
      defaultRepoRoot: "/repo",
    })),
    status: vi.fn(async (params) =>
      makeStatus(params.repoPath ? { repoRoot: params.repoPath } : {}),
    ),
    diff: vi.fn(async (params) => makeDiff(params.path, params.scope)),
    log: vi.fn(async (): Promise<WebGitLogResult> => ({ commits: [], hasMore: false })),
    commitFiles: vi.fn(async (params) => ({
      sha: params.sha,
      shortSha: params.sha.slice(0, 7),
      subject: "test",
      authorName: "Alice",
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
    commit: vi.fn(async () => ({
      sha: "abcdef1234567890",
      shortSha: "abcdef1",
      subject: "feat: test",
    })),
    push: vi.fn(async () => ({ output: "ok" })),
    pull: vi.fn(async () => ({ output: "ok" })),
    checkout: vi.fn(async (params) => ({ branch: params.branch })),
    stashList: vi.fn(async () => ({ entries: [] })),
    stashPush: vi.fn(async () => ({ ok: true as const })),
    stashApply: vi.fn(async () => ({ ok: true as const })),
    stashPop: vi.fn(async () => ({ ok: true as const })),
    stashDrop: vi.fn(async () => ({ ok: true as const })),
    abortOperation: vi.fn(async () => ({ ok: true as const })),
    ...overrides,
  };
}

describe("GitWorkbenchStore", () => {
  it("deduplicates concurrent status calls and enforces throttle window on focus recovery", async () => {
    let clock = 10_000;
    let resolveStatus!: (value: WebGitStatusResult) => void;
    const statusSpy = vi.fn(
      () =>
        new Promise<WebGitStatusResult>((resolve) => {
          resolveStatus = resolve;
        }),
    );
    const store = new GitWorkbenchStore({
      api: createFakeApi({ status: statusSpy }),
      now: () => clock,
      throttleMs: 1500,
      storage: null,
    });

    const first = store.refreshStatus("s1");
    const second = store.refreshStatus("s1");
    await Promise.resolve();
    expect(statusSpy).toHaveBeenCalledTimes(1);

    resolveStatus(makeStatus());
    await Promise.all([first, second]);
    expect(store.getChangeCount("s1")).toBe(1);

    clock += 800;
    await store.refreshStatusThrottled("s1");
    expect(statusSpy).toHaveBeenCalledTimes(1);

    clock += 800;
    const third = store.refreshStatusThrottled("s1");
    await Promise.resolve();
    expect(statusSpy).toHaveBeenCalledTimes(2);
    resolveStatus(makeStatus({ unstaged: [] }));
    await third;
    expect(store.getChangeCount("s1")).toBe(0);
  });

  it("aborts superseded diff requests so stale responses never overwrite newer selection", async () => {
    const signals: AbortSignal[] = [];
    const resolvers = new Map<string, (diff: WebGitDiffResult) => void>();
    const diffSpy = vi.fn(
      (params, options) =>
        new Promise<WebGitDiffResult>((resolve, reject) => {
          if (options?.signal) {
            signals.push(options.signal);
            options.signal.addEventListener("abort", () => {
              const err = new Error("Aborted");
              err.name = "AbortError";
              reject(err);
            });
          }
          resolvers.set(params.path, resolve);
        }),
    );
    const store = new GitWorkbenchStore({
      api: createFakeApi({ diff: diffSpy }),
      storage: null,
    });

    const slow = store.selectTarget("s1", { scope: "unstaged", path: "a.ts" });
    const fast = store.selectTarget("s1", { scope: "unstaged", path: "b.ts" });

    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);

    resolvers.get("b.ts")?.(makeDiff("b.ts", "unstaged"));
    await Promise.all([slow, fast]);

    expect(store.getSnapshot("s1").selectedTarget).toEqual({ scope: "unstaged", path: "b.ts" });
    expect(store.getSnapshot("s1").diff?.path).toBe("b.ts");
  });

  it("moves selected working-tree diff scope from unstaged to staged after staging", async () => {
    let staged = false;
    const api = createFakeApi({
      status: vi.fn(async () =>
        staged
          ? makeStatus({
              staged: [{ path: "src/app.ts", status: "modified", additions: 4, deletions: 1 }],
              unstaged: [],
            })
          : makeStatus(),
      ),
      stage: vi.fn(async () => {
        staged = true;
        return { ok: true as const };
      }),
    });
    const store = new GitWorkbenchStore({ api, storage: null });

    await store.refreshStatus("s1");
    await store.selectTarget("s1", { scope: "unstaged", path: "src/app.ts", repoRoot: "/repo" });
    expect(store.getSnapshot("s1").selectedTarget?.scope).toBe("unstaged");

    const ok = await store.stage("s1", ["src/app.ts"], "/repo");
    expect(ok).toBe(true);
    expect(store.getSnapshot("s1").selectedTarget).toEqual({
      scope: "staged",
      path: "src/app.ts",
      repoRoot: "/repo",
    });
  });

  it("defaults diffMode to split and persists unified selection to storage", () => {
    const map = new Map<string, string>();
    const storage = {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => {
        map.set(key, value);
      },
    };
    const store1 = new GitWorkbenchStore({ api: createFakeApi(), storage });
    expect(store1.getPreferences().diffMode).toBe("split");
    store1.setDiffMode("unified");

    const store2 = new GitWorkbenchStore({ api: createFakeApi(), storage });
    expect(store2.getPreferences().diffMode).toBe("unified");
  });

  it("defaults fileViewMode to tree and persists flat mode selection", () => {
    const map = new Map<string, string>();
    const storage = {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => {
        map.set(key, value);
      },
    };
    const store1 = new GitWorkbenchStore({ api: createFakeApi(), storage });
    expect(store1.getPreferences().fileViewMode).toBe("tree");
    store1.setFileViewMode("flat");

    const store2 = new GitWorkbenchStore({ api: createFakeApi(), storage });
    expect(store2.getPreferences().fileViewMode).toBe("flat");
  });

  it("applies hunk patches and manages stash list/push/apply/pop/drop lifecycle", async () => {
    const stashes = [
      {
        ref: "stash@{0}",
        index: 0,
        sha: "aaaa1111bbbb2222",
        shortSha: "aaaa111",
        message: "WIP: experiment",
        branch: "main",
        authoredAt: "2026-12-14T10:00:00Z",
      },
    ];
    const applyPatchSpy = vi.fn(async () => ({ ok: true as const }));
    const stashPushSpy = vi.fn(async () => ({ ok: true as const }));
    const stashApplySpy = vi.fn(async () => ({ ok: true as const }));
    const stashPopSpy = vi.fn(async () => ({ ok: true as const }));
    const stashDropSpy = vi.fn(async () => ({ ok: true as const }));
    const api = createFakeApi({
      applyPatch: applyPatchSpy,
      stashList: vi.fn(async () => ({ entries: [...stashes] })),
      stashPush: stashPushSpy,
      stashApply: stashApplySpy,
      stashPop: stashPopSpy,
      stashDrop: stashDropSpy,
    });
    const store = new GitWorkbenchStore({ api, storage: null });
    await store.refreshStatus("s1");
    await store.selectTarget("s1", { scope: "head", path: "src/app.ts", repoRoot: "/repo" });

    const patched = await store.applyPatch(
      "s1",
      "diff --git a/src/app.ts b/src/app.ts\n",
      "stage",
      "/repo",
    );
    expect(patched).toBe(true);
    expect(applyPatchSpy).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "s1", mode: "stage", repoPath: "/repo" }),
    );
    expect(store.getSnapshot("s1").selectedTarget?.scope).toBe("head");

    store.setActiveSection("s1", "stash");
    await store.loadStashes("s1");
    expect(store.getSnapshot("s1").stashes.length).toBe(1);

    await store.toggleStash("s1", "aaaa1111bbbb2222");
    expect(store.getSnapshot("s1").expandedStashSha).toBe("aaaa1111bbbb2222");

    expect(await store.stashPush("s1", { message: "save wip", includeUntracked: true })).toBe(true);
    expect(stashPushSpy).toHaveBeenCalledWith(
      expect.objectContaining({ message: "save wip", includeUntracked: true }),
    );
    expect(await store.stashApply("s1", "stash@{0}")).toBe(true);
    expect(await store.stashPop("s1", "stash@{0}")).toBe(true);
    expect(await store.stashDrop("s1", "stash@{0}")).toBe(true);
    expect(stashApplySpy).toHaveBeenCalledTimes(1);
    expect(stashPopSpy).toHaveBeenCalledTimes(1);
    expect(stashDropSpy).toHaveBeenCalledTimes(1);
  });

  it("limits concurrent status reads and keeps discovery order across a failed repository", async () => {
    const repos = ["a", "b", "c", "d"].map((name) => makeRepo({ name, repoRoot: `/ws/${name}` }));
    let active = 0;
    let peak = 0;
    const api = createFakeApi({
      repos: async () => ({ workspaceRoot: "/ws", repos, defaultRepoRoot: "/ws/a" }),
      status: async ({ repoPath }) => {
        peak = Math.max(peak, ++active);
        await Promise.resolve();
        active--;
        if (repoPath === "/ws/b") throw new Error("unavailable");
        return makeStatus({ repoRoot: repoPath });
      },
    });
    const store = new GitWorkbenchStore({ api, storage: null });
    await store.refreshStatus("s1");
    expect(peak).toBe(2);
    const snapshot = store.getSnapshot("s1");
    expect(snapshot.repos.map((repo) => repo.name)).toEqual(["a", "b", "c", "d"]);
    expect(Object.keys(snapshot.statusByRepo)).toEqual(["/ws/a", "/ws/c", "/ws/d"]);
  });

  it("discovers multiple repositories, aggregates change counts, and routes stage/commit by repoRoot", async () => {
    const repoA = makeRepo({ repoRoot: "/ws/a", name: "a", kind: "subrepo" });
    const repoB = makeRepo({ repoRoot: "/ws/b", name: "b", kind: "subrepo", branch: "feat/b" });
    const stageSpy = vi.fn(async () => ({ ok: true as const }));
    const commitSpy = vi.fn(async () => ({
      sha: "bbbb1111",
      shortSha: "bbbb111",
      subject: "feat: b",
    }));

    const api = createFakeApi({
      repos: vi.fn(async () => ({
        workspaceRoot: "/ws",
        repos: [repoA, repoB],
        defaultRepoRoot: "/ws/a",
      })),
      status: vi.fn(async (params) =>
        params.repoPath === "/ws/b"
          ? makeStatus({
              repoRoot: "/ws/b",
              branch: "feat/b",
              staged: [{ path: "b.ts", status: "added", additions: 2, deletions: 0 }],
              unstaged: [{ path: "b2.ts", status: "modified", additions: 1, deletions: 0 }],
            })
          : makeStatus({
              repoRoot: "/ws/a",
              unstaged: [{ path: "a.ts", status: "modified", additions: 3, deletions: 1 }],
            }),
      ),
      stage: stageSpy,
      commit: commitSpy,
    });

    const store = new GitWorkbenchStore({ api, storage: null });
    await store.refreshStatus("s1");

    const snap = store.getSnapshot("s1");
    expect(snap.repos.map((r) => r.repoRoot)).toEqual(["/ws/a", "/ws/b"]);
    expect(snap.expandedRepos).toEqual(["/ws/a", "/ws/b"]);
    // 1 change in repo A + 2 changes in repo B = 3 total changes across session
    expect(store.getChangeCount("s1")).toBe(3);

    await store.stage("s1", ["b2.ts"], "/ws/b");
    expect(stageSpy).toHaveBeenCalledWith({
      sessionId: "s1",
      repoPath: "/ws/b",
      paths: ["b2.ts"],
    });

    await store.commit("s1", "feat: b", { repoRoot: "/ws/b" });
    expect(commitSpy).toHaveBeenCalledWith({
      sessionId: "s1",
      repoPath: "/ws/b",
      message: "feat: b",
    });
  });

  it("isolates commit graph caches per repository when switching activeRepoRoot", async () => {
    const repoA = makeRepo({ repoRoot: "/ws/a", name: "a", kind: "current" });
    const repoB = makeRepo({ repoRoot: "/ws/b", name: "b", kind: "worktree", branch: "feat/b" });
    const logSpy = vi.fn(async (params) => ({
      commits: [
        {
          sha: params.repoPath === "/ws/b" ? "bbbb2222" : "aaaa1111",
          shortSha: params.repoPath === "/ws/b" ? "bbbb222" : "aaaa111",
          parents: [],
          subject: params.repoPath === "/ws/b" ? "commit in B" : "commit in A",
          authorName: "Dev",
          authoredAt: "2026-01-01T00:00:00Z",
          refs: [],
        },
      ],
      hasMore: false,
    }));

    const api = createFakeApi({
      repos: vi.fn(async () => ({
        workspaceRoot: "/ws/a",
        repos: [repoA, repoB],
        defaultRepoRoot: "/ws/a",
      })),
      log: logSpy,
    });

    const store = new GitWorkbenchStore({ api, storage: null });
    await store.refreshStatus("s1");
    store.setActiveSection("s1", "commits");
    await vi.waitFor(() => {
      expect(store.getSnapshot("s1").commits[0]?.subject).toBe("commit in A");
    });

    store.setActiveRepo("s1", "/ws/b");
    await vi.waitFor(() => {
      expect(store.getSnapshot("s1").commits[0]?.subject).toBe("commit in B");
    });

    // Switching back restores repo A's cached commits immediately without losing isolation
    store.setActiveRepo("s1", "/ws/a");
    expect(store.getSnapshot("s1").commits[0]?.subject).toBe("commit in A");
  });

  it("adds and removes manual repositories cleanly while keeping state consistent", async () => {
    const manualRepo = makeRepo({
      repoRoot: "/external/tool",
      name: "tool",
      displayPath: "/external/tool",
      kind: "manual",
      removable: true,
    });
    const api = createFakeApi({
      addRepo: vi.fn(async () => ({
        workspaceRoot: "/repo",
        repos: [makeRepo(), manualRepo],
        defaultRepoRoot: "/repo",
      })),
      removeRepo: vi.fn(async () => ({
        workspaceRoot: "/repo",
        repos: [makeRepo()],
        defaultRepoRoot: "/repo",
      })),
    });

    const store = new GitWorkbenchStore({ api, storage: null });
    await store.refreshStatus("s1");
    expect(store.getSnapshot("s1").repos.length).toBe(1);

    const added = await store.addRepo("s1", "/external/tool");
    expect(added.ok).toBe(true);
    expect(store.getSnapshot("s1").repos.length).toBe(2);
    expect(store.getSnapshot("s1").activeRepoRoot).toBe("/external/tool");
    expect(store.getSnapshot("s1").expandedRepos).toContain("/external/tool");

    await store.selectTarget("s1", {
      scope: "unstaged",
      path: "src/app.ts",
      repoRoot: "/external/tool",
    });

    const removed = await store.removeRepo("s1", "/external/tool");
    expect(removed).toBe(true);
    expect(store.getSnapshot("s1").repos.length).toBe(1);
    expect(store.getSnapshot("s1").activeRepoRoot).toBe("/repo");
    expect(store.getSnapshot("s1").selectedTarget).toBeUndefined();
  });

  it("evicts idle session caches beyond maxCachedSessions while protecting subscribed sessions", async () => {
    const api = createFakeApi();
    const store = new GitWorkbenchStore({ api, storage: null, maxCachedSessions: 3 });

    const unsubscribeS1 = store.subscribe("s1", () => {});
    await store.refreshStatus("s1");
    await store.refreshStatus("s2");
    await store.refreshStatus("s3");
    expect(store.cachedSessionCount).toBe(3);

    // Adding s4 evicts oldest unsubscribed session (s2), keeping actively subscribed s1.
    await store.refreshStatus("s4");
    expect(store.cachedSessionCount).toBe(3);
    expect(store.getSnapshot("s1").reposLoaded).toBe(true);
    expect(store.getSnapshot("s2").reposLoaded).toBe(false);
    expect(store.getSnapshot("s3").reposLoaded).toBe(true);
    expect(store.getSnapshot("s4").reposLoaded).toBe(true);

    // Adding s5 evicts s3; unsubscribing s1 and adding s6 then evicts s1.
    await store.refreshStatus("s5");
    expect(store.getSnapshot("s3").reposLoaded).toBe(false);
    expect(store.getSnapshot("s1").reposLoaded).toBe(true);

    unsubscribeS1();
    await store.refreshStatus("s6");
    expect(store.cachedSessionCount).toBe(3);
    expect(store.getSnapshot("s1").reposLoaded).toBe(false);
    expect(store.getSnapshot("s6").reposLoaded).toBe(true);
  });

  it("drops stale in-flight loadCommits responses after a session record is evicted", async () => {
    let resolvePage2!: (value: WebGitLogResult) => void;
    let logCalls = 0;
    const api = createFakeApi({
      log: vi.fn(async () => {
        logCalls += 1;
        if (logCalls === 1) {
          return {
            commits: [
              {
                sha: "1111111111111111111111111111111111111111",
                shortSha: "1111111",
                parents: [],
                subject: "first commit",
                author: "Dev",
                committedAt: 1,
                refs: [],
              },
            ],
            hasMore: true,
          };
        }
        if (logCalls === 2) {
          return await new Promise<WebGitLogResult>((resolve) => {
            resolvePage2 = resolve;
          });
        }
        return {
          commits: [
            {
              sha: "1111111111111111111111111111111111111111",
              shortSha: "1111111",
              parents: [],
              subject: "first commit",
              author: "Dev",
              committedAt: 1,
              refs: [],
            },
          ],
          hasMore: true,
        };
      }),
    });
    const store = new GitWorkbenchStore({ api, storage: null, maxCachedSessions: 2 });

    await store.refreshStatus("s1");
    await store.loadCommits("s1", { reset: true });
    expect(store.getSnapshot("s1").commits.map((c) => c.shortSha)).toEqual(["1111111"]);

    // Kick off page 2, then evict s1 before page 2 resolves.
    const page2Promise = store.loadCommits("s1");
    await store.refreshStatus("s2");
    await store.refreshStatus("s3");
    expect(store.cachedSessionCount).toBe(2);

    resolvePage2({
      commits: [
        {
          sha: "2222222222222222222222222222222222222222",
          shortSha: "2222222",
          parents: [],
          subject: "second commit",
          author: "Dev",
          committedAt: 0,
          refs: [],
        },
      ],
      hasMore: false,
    });
    await page2Promise;

    // Stale page-2 response must not recreate a partial record for s1.
    expect(store.cachedSessionCount).toBe(2);
    expect(store.getSnapshot("s1").commitsLoaded).toBe(false);
    expect(store.getSnapshot("s1").commits).toEqual([]);

    // Revisiting s1 loads cleanly from page 1.
    await store.loadCommits("s1");
    expect(store.getSnapshot("s1").commits.map((c) => c.shortSha)).toEqual(["1111111"]);
  });

  it("converges cachedSessionCount back to <= 8 after 10 concurrent refreshStatus calls settle", async () => {
    const resolvers: Array<() => void> = [];
    const api = createFakeApi({
      status: vi.fn(async (_sessionId: string) => {
        await new Promise<void>((resolve) => {
          resolvers.push(resolve);
        });
        return createStatus();
      }),
    });
    const store = new GitWorkbenchStore({ api, storage: null });

    const pending = Array.from({ length: 10 }, (_, idx) =>
      store.refreshStatus(`concurrent-${idx + 1}`),
    );
    // Allow listRepos microtasks to complete so all 10 status requests are concurrently in-flight.
    await Promise.resolve();
    await Promise.resolve();
    expect(resolvers).toHaveLength(10);
    expect(store.cachedSessionCount).toBe(10);

    for (const resolve of resolvers) resolve();
    await Promise.all(pending);

    expect(store.cachedSessionCount).toBe(8);
  });

  it("evicts overflow sessions after a busyAction finishes and releases protection", async () => {
    let resolveStage!: () => void;
    const api = createFakeApi({
      stage: vi.fn(async () => {
        await new Promise<void>((resolve) => {
          resolveStage = resolve;
        });
        return { ok: true as const };
      }),
    });
    const store = new GitWorkbenchStore({ api, storage: null, maxCachedSessions: 2 });

    await store.refreshStatus("b1");
    const busyPromise = store.stage("b1", ["README.md"]);
    await Promise.resolve();
    expect(store.getSnapshot("b1").busyAction).toBe("stage");

    // Subscribe to b2 and b3 so all 3 sessions are protected while b1's busyAction is in-flight.
    const unsubB2 = store.subscribe("b2", () => {});
    const unsubB3 = store.subscribe("b3", () => {});
    await store.refreshStatus("b2");
    await store.refreshStatus("b3");
    expect(store.cachedSessionCount).toBe(3);

    resolveStage();
    await busyPromise;

    expect(store.cachedSessionCount).toBe(2);
    expect(store.getSnapshot("b1").reposLoaded).toBe(false);
    unsubB2();
    unsubB3();
  });

  it("silently fetches and resolves the HEAD commit via ensureLatestCommit for Amend", async () => {
    const api = createFakeApi({
      status: vi.fn(async () =>
        makeStatus({
          headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        }),
      ),
      log: vi.fn(async () => ({
        commits: [
          {
            sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            shortSha: "aaaaaaa",
            parents: [],
            subject: "other branch newer commit",
            authorName: "Dev",
            authoredAt: "2026-01-02T00:00:00Z",
            refs: [{ kind: "branch" as const, name: "other" }],
          },
          {
            sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            shortSha: "bbbbbbb",
            parents: [],
            subject: "current head subject",
            body: "detailed body",
            authorName: "Dev",
            authoredAt: "2026-01-01T00:00:00Z",
            refs: [{ kind: "head" as const, name: "main" }],
          },
        ],
        hasMore: false,
      })),
    });

    const store = new GitWorkbenchStore({ api, storage: null });
    await store.refreshStatus("amend-s1");
    expect(store.getSnapshot("amend-s1").commitsLoaded).toBe(false);

    const latest = await store.ensureLatestCommit("amend-s1");
    expect(latest?.sha).toBe("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    expect(latest?.subject).toBe("current head subject");
    expect(latest?.body).toBe("detailed body");
    expect(api.log).toHaveBeenCalledTimes(1);

    // Second call uses the cached commit without refetching.
    const cached = await store.ensureLatestCommit("amend-s1");
    expect(cached?.sha).toBe("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    expect(api.log).toHaveBeenCalledTimes(1);
  });

  it("refreshes status when pull/stashApply/checkout fail and supports abortOperation", async () => {
    let conflictActive = false;
    const api = createFakeApi({
      status: vi.fn(async () =>
        makeStatus(
          conflictActive
            ? {
                conflicted: [{ path: "src/app.ts", status: "conflicted" }],
                inProgressOperation: "merge",
              }
            : {},
        ),
      ),
      pull: vi.fn(async () => {
        conflictActive = true;
        throw new Error("CONFLICT (content): Merge conflict in src/app.ts");
      }),
      abortOperation: vi.fn(async () => {
        conflictActive = false;
        return { ok: true as const };
      }),
      log: vi.fn(async () => ({ commits: [], hasMore: false })),
    });

    const store = new GitWorkbenchStore({ api, storage: null });
    await store.refreshStatus("conflict-s1");
    await store.loadCommits("conflict-s1", { reset: true });
    expect(store.getSnapshot("conflict-s1").status?.conflicted).toHaveLength(0);

    // Pull fails with merge conflict -> status must be refreshed immediately.
    const pullOk = await store.pull("conflict-s1");
    expect(pullOk).toBe(false);
    expect(store.getSnapshot("conflict-s1").notice?.tone).toBe("error");
    expect(store.getSnapshot("conflict-s1").status?.inProgressOperation).toBe("merge");
    expect(store.getSnapshot("conflict-s1").status?.conflicted.map((f) => f.path)).toEqual([
      "src/app.ts",
    ]);

    // Abort clears conflict + inProgressOperation and reloads loaded commits.
    const logCallsBeforeAbort = (api.log as ReturnType<typeof vi.fn>).mock.calls.length;
    const abortOk = await store.abortOperation("conflict-s1");
    expect(abortOk).toBe(true);
    expect(api.abortOperation).toHaveBeenCalledWith({
      sessionId: "conflict-s1",
      repoPath: "/repo",
    });
    expect(store.getSnapshot("conflict-s1").status?.inProgressOperation).toBeUndefined();
    expect(store.getSnapshot("conflict-s1").status?.conflicted).toHaveLength(0);
    expect((api.log as ReturnType<typeof vi.fn>).mock.calls.length).toBe(logCallsBeforeAbort + 1);

    // Legacy stash section falls back cleanly to changes.
    store.setActiveSection("conflict-s1", "commits");
    expect(store.getSnapshot("conflict-s1").activeSection).toBe("commits");
    store.setActiveSection("conflict-s1", "stashes");
    expect(store.getSnapshot("conflict-s1").activeSection).toBe("changes");
  });

  it("isolates stashesSeq and stashFilesSeq per repoKey across active repo switches", async () => {
    let resolveStashListA!: (val: { entries: [] }) => void;
    let resolveStashListB!: (val: { entries: [] }) => void;
    let resolveStashFilesA!: (val: {
      sha: string;
      shortSha: string;
      subject: string;
      authorName: string;
      authoredAt: string;
      files: [];
    }) => void;
    let resolveStashFilesB!: (val: {
      sha: string;
      shortSha: string;
      subject: string;
      authorName: string;
      authoredAt: string;
      files: [];
    }) => void;

    const stashEntryA = {
      ref: "stash@{0}",
      index: 0,
      sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      shortSha: "aaaaaaa",
      branch: "main",
      message: "WIP on repoA",
      createdAt: "2026-01-01T00:00:00Z",
    };
    const stashEntryB = {
      ref: "stash@{0}",
      index: 0,
      sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      shortSha: "bbbbbbb",
      branch: "main",
      message: "WIP on repoB",
      createdAt: "2026-01-01T00:00:00Z",
    };

    const api = createFakeApi({
      repos: vi.fn(async () => ({
        workspaceRoot: "/repoA",
        repos: [
          makeRepo({ repoRoot: "/repoA", name: "repoA" }),
          makeRepo({ repoRoot: "/repoB", name: "repoB", kind: "manual", removable: true }),
        ],
        defaultRepoRoot: "/repoA",
      })),
      stashList: vi.fn((params) => {
        if (params.repoPath === "/repoA") {
          return new Promise<{ entries: (typeof stashEntryA)[] }>((resolve) => {
            resolveStashListA = resolve as unknown as (val: { entries: [] }) => void;
          });
        }
        return new Promise<{ entries: (typeof stashEntryB)[] }>((resolve) => {
          resolveStashListB = resolve as unknown as (val: { entries: [] }) => void;
        });
      }),
      commitFiles: vi.fn((params) => {
        if (params.repoPath === "/repoA") {
          return new Promise((resolve) => {
            resolveStashFilesA = resolve as unknown as typeof resolveStashFilesA;
          });
        }
        return new Promise((resolve) => {
          resolveStashFilesB = resolve as unknown as typeof resolveStashFilesB;
        });
      }),
    });

    const store = new GitWorkbenchStore({ api, storage: null });
    await store.refreshStatus("seq-s1");

    // Start loading stashes on repoA, then immediately switch to repoB (triggers repoB loadStashes).
    const loadA = store.loadStashes("seq-s1", { repoRoot: "/repoA" });
    expect(store.getSnapshot("seq-s1").stashesByRepo["/repoA"]?.loading).toBe(true);

    store.setActiveRepo("seq-s1", "/repoB");
    await Promise.resolve();
    expect(store.getSnapshot("seq-s1").stashesByRepo["/repoB"]).toBeUndefined(); // silent: true

    // Resolve repoB first, then repoA: repoA must NOT be dropped as stale!
    (resolveStashListB as unknown as (v: { entries: (typeof stashEntryB)[] }) => void)({
      entries: [stashEntryB],
    });
    (resolveStashListA as unknown as (v: { entries: (typeof stashEntryA)[] }) => void)({
      entries: [stashEntryA],
    });
    await loadA;
    await Promise.resolve();

    expect(store.getSnapshot("seq-s1").stashesByRepo["/repoA"]?.loading).toBe(false);
    expect(store.getSnapshot("seq-s1").stashesByRepo["/repoA"]?.loaded).toBe(true);
    expect(store.getSnapshot("seq-s1").stashesByRepo["/repoA"]?.entries).toHaveLength(1);
    expect(store.getSnapshot("seq-s1").stashesByRepo["/repoB"]?.loaded).toBe(true);

    // Now test stashFilesSeq isolation across concurrent toggleStash on repoA & repoB.
    const toggleA = store.toggleStash("seq-s1", stashEntryA.sha, "/repoA");
    const toggleB = store.toggleStash("seq-s1", stashEntryB.sha, "/repoB");
    expect(store.getSnapshot("seq-s1").stashesByRepo["/repoA"]?.loadingStashSha).toBe(
      stashEntryA.sha,
    );
    expect(store.getSnapshot("seq-s1").stashesByRepo["/repoB"]?.loadingStashSha).toBe(
      stashEntryB.sha,
    );

    resolveStashFilesB({
      sha: stashEntryB.sha,
      shortSha: "bbbbbbb",
      subject: "WIP on repoB",
      authorName: "Alice",
      authoredAt: "2026-01-01T00:00:00Z",
      files: [],
    });
    resolveStashFilesA({
      sha: stashEntryA.sha,
      shortSha: "aaaaaaa",
      subject: "WIP on repoA",
      authorName: "Alice",
      authoredAt: "2026-01-01T00:00:00Z",
      files: [],
    });
    await Promise.all([toggleA, toggleB]);

    expect(store.getSnapshot("seq-s1").stashesByRepo["/repoA"]?.loadingStashSha).toBeUndefined();
    expect(
      store.getSnapshot("seq-s1").stashesByRepo["/repoA"]?.stashFilesBySha[stashEntryA.sha],
    ).toBeDefined();
    expect(store.getSnapshot("seq-s1").stashesByRepo["/repoB"]?.loadingStashSha).toBeUndefined();
    expect(
      store.getSnapshot("seq-s1").stashesByRepo["/repoB"]?.stashFilesBySha[stashEntryB.sha],
    ).toBeDefined();
  });

  it("bounds cross-session diff bytes by evicting inactive sessions first while keeping repo status and active diffs", async () => {
    expect(DEFAULT_MAX_CACHED_GIT_SESSIONS).toBe(8);
    expect(DEFAULT_MAX_CACHED_GIT_DIFF_BYTES).toBe(8 * 1024 * 1024);

    const makeLargeDiff = (path: string, chars: number): WebGitDiffResult => ({
      ...makeDiff(path, "head"),
      patch: "p".repeat(chars),
      oldContent: "o".repeat(chars),
      newContent: "n".repeat(chars),
    });

    const api = createFakeApi({
      diff: vi.fn(async (params) => makeLargeDiff(params.path, 200)), // 600 chars * 2 = 1200 bytes each
    });
    const store = new GitWorkbenchStore({
      api,
      storage: null,
      maxCachedDiffBytes: 2500, // fits 2 diffs (2400B), 3rd diff (3600B) forces eviction
    });

    // s1 is actively subscribed; s2 is inactive; s3 becomes current.
    const unsubS1 = store.subscribe("s1", () => {});
    await store.refreshStatus("s1");
    await store.selectTarget("s1", { scope: "head", path: "src/app.ts", repoRoot: "/repo" });

    await store.refreshStatus("s2");
    await store.selectTarget("s2", { scope: "head", path: "src/app.ts", repoRoot: "/repo" });
    expect(store.cachedDiffBytes).toBe(2400);

    await store.refreshStatus("s3");
    await store.selectTarget("s3", { scope: "head", path: "src/app.ts", repoRoot: "/repo" });

    // Inactive s2 diff must be evicted first; active s1 and just-loaded s3 keep their diffs.
    expect(store.getSnapshot("s1").diff).toBeDefined();
    expect(store.getSnapshot("s2").diff).toBeUndefined();
    expect(store.getSnapshot("s2").status?.isGitRepo).toBe(true);
    expect(store.getSnapshot("s3").diff).toBeDefined();
    expect(store.cachedDiffBytes).toBe(2400);

    // Cold cleanup clears inactive s3 diff while preserving subscribed s1 diff and s3 status summary.
    expect(store.evictInactiveDiffs()).toBe(1);
    expect(store.getSnapshot("s1").diff).toBeDefined();
    expect(store.getSnapshot("s3").diff).toBeUndefined();
    expect(store.getSnapshot("s3").status?.isGitRepo).toBe(true);
    expect(store.cachedDiffBytes).toBe(1200);

    // Once s1 unsubscribes, cold cleanup clears s1 diff too.
    unsubS1();
    expect(store.evictInactiveDiffs()).toBe(1);
    expect(store.getSnapshot("s1").diff).toBeUndefined();
    expect(store.getSnapshot("s1").status?.isGitRepo).toBe(true);
    expect(store.cachedDiffBytes).toBe(0);
    store.dispose();
  });

  it("re-checks inactive diff byte budget after an in-flight diff completes or a busy action finishes", async () => {
    let resolveDiffA!: (value: WebGitDiffResult) => void;
    let resolveStageA!: (value: WebGitStatusResult) => void;
    const makeLargeDiff = (path: string, chars: number): WebGitDiffResult => ({
      ...makeDiff(path, "head"),
      patch: "p".repeat(chars),
      oldContent: "o".repeat(chars),
      newContent: "n".repeat(chars),
    });

    const api = createFakeApi({
      diff: vi.fn((params) => {
        if (params.sessionId === "async-a") {
          return new Promise<WebGitDiffResult>((resolve) => {
            resolveDiffA = resolve;
          });
        }
        return Promise.resolve(makeLargeDiff(params.path, 200)); // 1200B
      }),
      stage: vi.fn(
        () =>
          new Promise<WebGitStatusResult>((resolve) => {
            resolveStageA = resolve;
          }),
      ),
    });

    const store = new GitWorkbenchStore({
      api,
      storage: null,
      maxCachedDiffBytes: 1500, // fits 1 diff (1200B), not 2 (2400B)
    });

    // Session A starts loading an oversized diff, then user switches away (unsubscribes A).
    const unsubA = store.subscribe("async-a", () => {});
    await store.refreshStatus("async-a");
    const pendingDiffA = store.selectTarget("async-a", {
      scope: "head",
      path: "src/app.ts",
      repoRoot: "/repo",
    });
    unsubA();

    // Active session B loads a 1200B diff and stays subscribed.
    const unsubB = store.subscribe("async-b", () => {});
    await store.refreshStatus("async-b");
    await store.selectTarget("async-b", {
      scope: "head",
      path: "src/app.ts",
      repoRoot: "/repo",
    });
    expect(store.cachedDiffBytes).toBe(1200);

    // Session A's in-flight oversized diff finishes (2400B > 1500B).
    // Once diffAbort clears in finally, inactive session A must be evicted back within budget.
    resolveDiffA(makeLargeDiff("src/app.ts", 400));
    await pendingDiffA;
    expect(store.getSnapshot("async-a").diff).toBeUndefined();
    expect(store.getSnapshot("async-b").diff).toBeDefined();
    expect(store.cachedDiffBytes).toBe(1200);

    // Busy action case: session C has a cached diff and a busy action while unsubscribed;
    // once busyAction clears in finally, inactive session C's diff is evicted back within budget.
    const unsubC = store.subscribe("busy-c", () => {});
    await store.refreshStatus("busy-c");
    await store.selectTarget("busy-c", {
      scope: "head",
      path: "src/app.ts",
      repoRoot: "/repo",
    });
    expect(store.cachedDiffBytes).toBe(2400);
    const pendingStage = store.stage("busy-c", ["src/app.ts"]);
    unsubC();
    // Still protected while busyAction is active.
    expect(store.getSnapshot("busy-c").diff).toBeDefined();
    resolveStageA(makeStatus());
    await pendingStage;
    // Once busyAction finishes, inactive session C's diff is evicted back within budget.
    expect(store.getSnapshot("busy-c").diff).toBeUndefined();
    expect(store.getSnapshot("async-b").diff).toBeDefined();
    expect(store.cachedDiffBytes).toBe(1200);

    unsubB();
    store.dispose();
  });

  it("coalesces refreshDiff: true onto an in-flight silent refreshStatus so returning to a cold-evicted session reloads diff", async () => {
    let resolveStatus!: (value: WebGitStatusResult) => void;
    let notifyStatusStarted!: () => void;
    const statusStarted = new Promise<void>((resolve) => {
      notifyStatusStarted = resolve;
    });
    let statusCalls = 0;
    const diffFn = vi.fn(async (params: { path: string }) => makeDiff(params.path, "head"));

    const api = createFakeApi({
      status: vi.fn(() => {
        statusCalls += 1;
        if (statusCalls === 1) {
          return Promise.resolve(makeStatus());
        }
        return new Promise<WebGitStatusResult>((resolve) => {
          resolveStatus = resolve;
          notifyStatusStarted();
        });
      }),
      diff: diffFn,
    });

    const store = new GitWorkbenchStore({ api, storage: null });
    await store.refreshStatus("coalesce-s1");
    await store.selectTarget("coalesce-s1", {
      scope: "head",
      path: "src/app.ts",
      repoRoot: "/repo",
    });
    expect(store.getSnapshot("coalesce-s1").diff).toBeDefined();
    expect(diffFn).toHaveBeenCalledTimes(1);

    // Cold-evict inactive diff while preserving selectedTarget.
    expect(store.evictInactiveDiffs()).toBe(1);
    expect(store.getSnapshot("coalesce-s1").diff).toBeUndefined();
    expect(store.getSnapshot("coalesce-s1").selectedTarget?.path).toBe("src/app.ts");

    // Start background refreshStatus without refreshDiff.
    const bgRefresh = store.refreshStatus("coalesce-s1", { silent: true });
    // User switches back and triggers refreshStatus with refreshDiff: true while bgRefresh is still in flight.
    const fgRefresh = store.refreshStatus("coalesce-s1", { silent: true, refreshDiff: true });

    await statusStarted;
    resolveStatus(makeStatus());
    await Promise.all([bgRefresh, fgRefresh]);

    // Status request was coalesced (no duplicate api.status call) and diff reloaded after settling.
    expect(statusCalls).toBe(2);
    expect(diffFn).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot("coalesce-s1").diff).toBeDefined();
    store.dispose();
  });

  it("sets diffLoading when silently reloading an evicted diff for the same working or commit target", async () => {
    let resolveDiff!: (value: WebGitDiffResult) => void;
    let callCount = 0;
    const api = createFakeApi({
      diff: vi.fn((params) => {
        callCount += 1;
        if (callCount === 1 || callCount === 3) {
          return Promise.resolve(makeDiff(params.path, params.scope));
        }
        return new Promise<WebGitDiffResult>((resolve) => {
          resolveDiff = resolve;
        });
      }),
    });

    const store = new GitWorkbenchStore({ api, storage: null });
    await store.refreshStatus("reload-loading");

    // Working-tree target evicted -> silent selectTarget enters diffLoading.
    await store.selectTarget("reload-loading", {
      scope: "head",
      path: "src/app.ts",
      repoRoot: "/repo",
    });
    expect(store.evictInactiveDiffs()).toBe(1);
    expect(store.getSnapshot("reload-loading").diff).toBeUndefined();

    const reloadWorking = store.selectTarget(
      "reload-loading",
      { scope: "head", path: "src/app.ts", repoRoot: "/repo" },
      { silent: true },
    );
    expect(store.getSnapshot("reload-loading").diffLoading).toBe(true);
    resolveDiff(makeDiff("src/app.ts", "head"));
    await reloadWorking;
    expect(store.getSnapshot("reload-loading").diffLoading).toBe(false);
    expect(store.getSnapshot("reload-loading").diff).toBeDefined();

    // Commit target evicted -> refreshStatus with refreshDiff enters diffLoading.
    const commitTarget = {
      scope: "commit" as const,
      path: "src/app.ts",
      sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      repoRoot: "/repo",
    };
    await store.selectTarget("reload-loading", commitTarget);
    expect(store.evictInactiveDiffs()).toBe(1);
    const reloadCommit = store.refreshStatus("reload-loading", { silent: true, refreshDiff: true });
    await vi.waitFor(() => {
      expect(store.getSnapshot("reload-loading").diffLoading).toBe(true);
    });
    resolveDiff(makeDiff("src/app.ts", "commit"));
    await reloadCommit;
    expect(store.getSnapshot("reload-loading").diffLoading).toBe(false);
    expect(store.getSnapshot("reload-loading").diff).toBeDefined();
    store.dispose();
  });

  it("aborts in-flight git/repos and git/status when caller signals abort while keeping shared flights alive for remaining callers", async () => {
    const repoSignals: AbortSignal[] = [];
    const statusSignals: AbortSignal[] = [];
    let releaseRepos!: (value: WebGitReposResult) => void;
    let releaseStatus!: (value: WebGitStatusResult) => void;
    const api = createFakeApi({
      repos: vi.fn((_params, options) => {
        if (options?.signal) repoSignals.push(options.signal);
        return new Promise<WebGitReposResult>((resolve, reject) => {
          releaseRepos = resolve;
          options?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }),
      status: vi.fn((_params, options) => {
        if (options?.signal) statusSignals.push(options.signal);
        return new Promise<WebGitStatusResult>((resolve, reject) => {
          releaseStatus = resolve;
          options?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }),
    });

    const store = new GitWorkbenchStore({ api, storage: null });

    // Sole caller aborts on session switch -> underlying repos fetch aborts and loading resets cleanly.
    const soleController = new AbortController();
    const solePromise = store.refreshStatus("session-a", { signal: soleController.signal });
    expect(repoSignals).toHaveLength(1);
    expect(repoSignals[0]?.aborted).toBe(false);
    soleController.abort();
    await expect(solePromise).resolves.toBeUndefined();
    expect(repoSignals[0]?.aborted).toBe(true);
    await vi.waitFor(() => {
      expect(store.getSnapshot("session-a").statusLoading).toBe(false);
      expect(store.getSnapshot("session-a").statusError).toBeUndefined();
    });

    // Shared flight with 2 callers: aborting caller A keeps underlying status alive for caller B.
    const callerA = new AbortController();
    const callerB = new AbortController();
    const sharedA = store.refreshStatus("session-b", { signal: callerA.signal });
    const sharedB = store.refreshStatus("session-b", { signal: callerB.signal });
    expect(repoSignals).toHaveLength(2);
    releaseRepos({
      workspaceRoot: "/repo",
      repos: [makeRepo()],
      defaultRepoRoot: "/repo",
    });
    await vi.waitFor(() => expect(statusSignals).toHaveLength(1));

    callerA.abort();
    await expect(sharedA).resolves.toBeUndefined();
    expect(statusSignals[0]?.aborted).toBe(false);

    releaseStatus(makeStatus());
    const resultB = await sharedB;
    expect(resultB?.isGitRepo).toBe(true);
    expect(store.getChangeCount("session-b")).toBe(1);
    store.dispose();
  });
});
