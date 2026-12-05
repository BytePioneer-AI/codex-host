import { describe, expect, it, vi } from "vitest";
import type { GitApi } from "../src/client/git/git-api.ts";
import { GitWorkbenchStore } from "../src/client/git/git-store.ts";
import type {
  WebGitDiffResult,
  WebGitLogResult,
  WebGitStatusResult,
} from "../src/client/git/git-workbench-types.ts";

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

function makeDiff(path: string, scope: "staged" | "unstaged" | "commit"): WebGitDiffResult {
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
    status: vi.fn(async () => makeStatus()),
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
    commit: vi.fn(async () => ({
      sha: "abcdef1234567890",
      shortSha: "abcdef1",
      subject: "feat: test",
    })),
    push: vi.fn(async () => ({ output: "ok" })),
    pull: vi.fn(async () => ({ output: "ok" })),
    checkout: vi.fn(async (params) => ({ branch: params.branch })),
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
    expect(statusSpy).toHaveBeenCalledTimes(1);

    resolveStatus(makeStatus());
    await Promise.all([first, second]);
    expect(store.getChangeCount("s1")).toBe(1);

    clock += 800;
    await store.refreshStatusThrottled("s1");
    expect(statusSpy).toHaveBeenCalledTimes(1);

    clock += 800;
    const third = store.refreshStatusThrottled("s1");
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
    await store.selectTarget("s1", { scope: "unstaged", path: "src/app.ts" });
    expect(store.getSnapshot("s1").selectedTarget?.scope).toBe("unstaged");

    const ok = await store.stage("s1", ["src/app.ts"]);
    expect(ok).toBe(true);
    expect(store.getSnapshot("s1").selectedTarget).toEqual({
      scope: "staged",
      path: "src/app.ts",
    });
  });

  it("persists diffMode preference to storage", () => {
    const map = new Map<string, string>();
    const storage = {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => {
        map.set(key, value);
      },
    };
    const store1 = new GitWorkbenchStore({ api: createFakeApi(), storage });
    expect(store1.getPreferences().diffMode).toBe("unified");
    store1.setDiffMode("split");

    const store2 = new GitWorkbenchStore({ api: createFakeApi(), storage });
    expect(store2.getPreferences().diffMode).toBe("split");
  });

  it("defaults fileViewMode to flat and persists tree mode selection", () => {
    const map = new Map<string, string>();
    const storage = {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => {
        map.set(key, value);
      },
    };
    const store1 = new GitWorkbenchStore({ api: createFakeApi(), storage });
    expect(store1.getPreferences().fileViewMode).toBe("flat");
    store1.setFileViewMode("tree");

    const store2 = new GitWorkbenchStore({ api: createFakeApi(), storage });
    expect(store2.getPreferences().fileViewMode).toBe("tree");
  });
});
