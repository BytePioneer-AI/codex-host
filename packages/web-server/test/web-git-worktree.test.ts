import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  WEB_GIT_ERROR_CODES,
  WORKTREE_STORAGE_CLEAN_METHOD,
  WORKTREE_STORAGE_SETTINGS_GET_METHOD,
  type WorktreeStorageCleanResult,
} from "@codexhost/shared-contracts";
import { RpcError } from "../src/transport.ts";
import {
  isManagedWorktreeRepoRoot,
  WebGit,
  type WebGitWorktreeStorageClient,
} from "../src/web-git.ts";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

test("isManagedWorktreeRepoRoot matches #2735 default, persisted, env, and conventional pools (depth >= 2)", () => {
  const root = mkdtempSync(join(tmpdir(), "web-git-managed-"));
  try {
    const pool = join(root, "pool");
    const env = { ...process.env, CODEXHOST_WORKTREES_DIR: pool };
    assert.equal(isManagedWorktreeRepoRoot(pool, env), false);
    assert.equal(isManagedWorktreeRepoRoot(join(pool, "repo-123"), env), false);
    assert.equal(isManagedWorktreeRepoRoot(join(pool, "repo-123", "feat-a"), env), true);
    assert.equal(isManagedWorktreeRepoRoot(join(pool, "repo-123", "nested", "feat-a"), env), false);
    assert.equal(isManagedWorktreeRepoRoot(join(root, "other", "wt"), env), false);
    assert.equal(
      isManagedWorktreeRepoRoot(join(root, ".codexhost-worktrees", "repo-123", "feat-b"), {}),
      true,
    );

    // #2735 sibling default (`${CODEXHOST_DATA_DIR}-worktrees`) and persisted `worktree-storage-v1.json`
    const dataDir = join(root, "ch-data");
    const persistedPool = join(root, "custom-storage-pool");
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(
      join(dataDir, "worktree-storage-v1.json"),
      JSON.stringify({ version: 1, worktreesDir: persistedPool }),
      "utf8",
    );
    const dataEnv = { ...process.env, CODEXHOST_DATA_DIR: dataDir };
    delete dataEnv.CODEXHOST_WORKTREES_DIR;
    assert.equal(
      isManagedWorktreeRepoRoot(join(`${dataDir}-worktrees`, "repo-123", "feat-default"), dataEnv),
      true,
    );
    assert.equal(
      isManagedWorktreeRepoRoot(join(persistedPool, "repo-123", "feat-persisted"), dataEnv),
      true,
    );
    assert.equal(
      isManagedWorktreeRepoRoot(join(dataDir, "worktrees", "repo-123", "feat-legacy"), dataEnv),
      true,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("WebGit discovers managed worktrees and delegates cleanup through #2735 Host storage RPCs", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "web-git-wt-rm-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const repoDir = join(root, "repo");
  mkdirSync(repoDir, { recursive: true });
  git(repoDir, "init", "-b", "main");
  git(repoDir, "config", "user.name", "Test User");
  git(repoDir, "config", "user.email", "test@example.com");
  writeFileSync(join(repoDir, "README.md"), "hello\n", "utf8");
  git(repoDir, "add", "README.md");
  git(repoDir, "commit", "-m", "initial");

  const managedPool = join(root, "managed-worktrees");
  const cleanManagedWt = join(managedPool, "repo-aaa", "feat-clean");
  const dirtyManagedWt = join(managedPool, "repo-aaa", "feat-dirty");
  const otherTabActiveWt = join(managedPool, "repo-aaa", "feat-other-tab");
  const unmanagedWt = join(root, "external-wt");
  mkdirSync(join(managedPool, "repo-aaa"), { recursive: true });

  git(repoDir, "worktree", "add", "-b", "feat/clean", cleanManagedWt, "HEAD");
  git(repoDir, "worktree", "add", "-b", "feat/dirty", dirtyManagedWt, "HEAD");
  git(repoDir, "worktree", "add", "-b", "feat/other-tab", otherTabActiveWt, "HEAD");
  git(repoDir, "worktree", "add", "-b", "feat/external", unmanagedWt, "HEAD");

  writeFileSync(join(dirtyManagedWt, "untracked.txt"), "dirty\n", "utf8");

  const canonicalRepo = realpathSync(repoDir);
  const canonicalClean = realpathSync(cleanManagedWt);
  const canonicalDirty = realpathSync(dirtyManagedWt);
  const canonicalOtherTab = realpathSync(otherTabActiveWt);
  const canonicalUnmanaged = realpathSync(unmanagedWt);

  const cleanCalls: Array<Record<string, unknown>> = [];
  const activeWorktrees = new Set<string>([canonicalOtherTab]);
  const worktreeStorage: WebGitWorktreeStorageClient = {
    async request<T>(method: string, params: Record<string, unknown>): Promise<T> {
      if (method === WORKTREE_STORAGE_SETTINGS_GET_METHOD) {
        return {
          configuredDir: managedPool,
          effectiveDir: managedPool,
          defaultDir: join(root, "default-worktrees"),
          envOverrideDir: null,
          dataDir: join(root, "data"),
          legacyDir: join(root, "data", "worktrees"),
        } as T;
      }
      if (method === WORKTREE_STORAGE_CLEAN_METHOD) {
        cleanCalls.push(params);
        const paths = params.paths as string[];
        const target = paths[0]!;
        const forceDirty = params.forceDirty === true;
        if (activeWorktrees.has(target)) {
          throw new RpcError(
            "host/rejected",
            `Worktree is currently active and cannot be removed: ${target}`,
            { hostCode: -32009 },
          );
        }
        const status = git(target, "status", "--porcelain=v1");
        if (status.length > 0 && !forceDirty) {
          throw new RpcError(
            "host/rejected",
            `Worktree has uncommitted changes (pass forceDirty to remove): ${target}`,
            { hostCode: -32009 },
          );
        }
        git(canonicalRepo, "worktree", "remove", ...(forceDirty ? ["--force"] : []), "--", target);
        git(canonicalRepo, "worktree", "prune");
        const result: WorktreeStorageCleanResult = {
          removedCount: 1,
          skippedCount: 0,
          failedCount: 0,
          freedBytes: 0,
          prunedRepos: [canonicalRepo],
          items: [{ path: target, status: "removed", freedBytes: 0 }],
        };
        return result as T;
      }
      throw new RpcError("host/method-unavailable", `Unexpected method: ${method}`);
    },
  };

  // Note: intentionally omit CODEXHOST_WORKTREES_DIR here to prove Host settings RPC detection works too.
  const isolatedEnv = { ...process.env, CODEXHOST_DATA_DIR: join(root, "empty-data") };
  delete isolatedEnv.CODEXHOST_WORKTREES_DIR;

  const webGit = new WebGit(
    {
      fileWorkspaceRoot: (id) => (id === "s-main" ? canonicalRepo : canonicalClean),
      ensureLocalWorkspaceRoot: async () => undefined,
    },
    { environment: isolatedEnv, worktreeStorage },
  );

  const discovered = await webGit.discoverRepos("s-main");
  const byRoot = new Map(discovered.repos.map((r) => [r.repoRoot, r]));
  assert.equal(byRoot.get(canonicalRepo)?.managedWorktree, undefined);
  assert.equal(byRoot.get(canonicalClean)?.managedWorktree, true);
  assert.equal(byRoot.get(canonicalDirty)?.managedWorktree, true);
  assert.equal(byRoot.get(canonicalOtherTab)?.managedWorktree, true);
  assert.equal(byRoot.get(canonicalUnmanaged)?.managedWorktree, undefined);

  // Refuses removing main worktree
  await assert.rejects(
    webGit.removeWorktree({ sessionId: "s-main", repoPath: canonicalRepo }),
    (err: unknown) => err instanceof RpcError && err.code === WEB_GIT_ERROR_CODES.invalidRequest,
  );

  // Refuses removing unmanaged worktree
  await assert.rejects(
    webGit.removeWorktree({ sessionId: "s-main", repoPath: canonicalUnmanaged }),
    (err: unknown) => err instanceof RpcError && err.code === WEB_GIT_ERROR_CODES.invalidRequest,
  );

  // Refuses removing the active session's own worktree checkout
  await assert.rejects(
    webGit.removeWorktree({ sessionId: "s-clean", repoPath: canonicalClean }),
    (err: unknown) => err instanceof RpcError && err.code === WEB_GIT_ERROR_CODES.invalidRequest,
  );

  // Refuses removing a worktree that is active in another tab/session via #2735 Host guard
  await assert.rejects(
    webGit.removeWorktree({ sessionId: "s-main", repoPath: canonicalOtherTab }),
    (err: unknown) => err instanceof RpcError && err.code === WEB_GIT_ERROR_CODES.invalidRequest,
  );
  assert.equal(existsSync(canonicalOtherTab), true);

  // Clean managed worktree removes via #2735 clean RPC without forceDirty
  const afterClean = await webGit.removeWorktree({
    sessionId: "s-main",
    repoPath: canonicalClean,
  });
  assert.equal(existsSync(canonicalClean), false);
  assert.equal(
    afterClean.repos.some((r) => r.repoRoot === canonicalClean),
    false,
  );
  assert.deepEqual(cleanCalls.at(-1), {
    mode: "paths",
    paths: [canonicalClean],
  });

  // Dirty managed worktree rejects with worktreeDirty when force is false
  await assert.rejects(
    webGit.removeWorktree({ sessionId: "s-main", repoPath: canonicalDirty, force: false }),
    (err: unknown) => err instanceof RpcError && err.code === WEB_GIT_ERROR_CODES.worktreeDirty,
  );
  assert.equal(existsSync(canonicalDirty), true);

  // Dirty managed worktree removes cleanly with force: true -> forceDirty: true
  const afterForce = await webGit.removeWorktree({
    sessionId: "s-main",
    repoPath: canonicalDirty,
    force: true,
  });
  assert.equal(existsSync(canonicalDirty), false);
  assert.equal(
    afterForce.repos.some((r) => r.repoRoot === canonicalDirty),
    false,
  );
  assert.deepEqual(cleanCalls.at(-1), {
    mode: "paths",
    paths: [canonicalDirty],
    forceDirty: true,
  });

  // Never bypasses #2735 when Host storage client is unavailable
  const noHostGit = new WebGit(
    {
      fileWorkspaceRoot: () => canonicalRepo,
      ensureLocalWorkspaceRoot: async () => undefined,
    },
    { environment: { ...process.env, CODEXHOST_WORKTREES_DIR: managedPool } },
  );
  await assert.rejects(
    noHostGit.removeWorktree({ sessionId: "s-main", repoPath: canonicalOtherTab }),
    (err: unknown) => err instanceof RpcError && err.code === WEB_GIT_ERROR_CODES.commandFailed,
  );
  assert.equal(existsSync(canonicalOtherTab), true);
});

test("WebGit reports initialized submodule failures distinctly while keeping worktreeDirty code", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "web-git-wt-submod-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const repoDir = join(root, "repo");
  mkdirSync(repoDir, { recursive: true });
  git(repoDir, "init", "-b", "main");
  git(repoDir, "config", "user.name", "Test User");
  git(repoDir, "config", "user.email", "test@example.com");
  writeFileSync(join(repoDir, "README.md"), "hello\n", "utf8");
  git(repoDir, "add", "README.md");
  git(repoDir, "commit", "-m", "initial");

  const managedPool = join(root, "managed-worktrees");
  const submodWt = join(managedPool, "repo-aaa", "feat-submod");
  mkdirSync(join(managedPool, "repo-aaa"), { recursive: true });
  git(repoDir, "worktree", "add", "-b", "feat/submod", submodWt, "HEAD");

  const canonicalRepo = realpathSync(repoDir);
  const canonicalSubmodWt = realpathSync(submodWt);

  const worktreeStorage: WebGitWorktreeStorageClient = {
    async request<T>(method: string): Promise<T> {
      if (method === WORKTREE_STORAGE_SETTINGS_GET_METHOD) {
        return {
          configuredDir: managedPool,
          effectiveDir: managedPool,
          defaultDir: join(root, "default-worktrees"),
          envOverrideDir: null,
          dataDir: join(root, "data"),
          legacyDir: join(root, "data", "worktrees"),
        } as T;
      }
      if (method === WORKTREE_STORAGE_CLEAN_METHOD) {
        const result: WorktreeStorageCleanResult = {
          removedCount: 0,
          skippedCount: 0,
          failedCount: 1,
          freedBytes: 0,
          prunedRepos: [],
          items: [
            {
              path: canonicalSubmodWt,
              status: "failed",
              freedBytes: 0,
              reason: "fatal: working trees containing submodules cannot be moved or removed",
            },
          ],
        };
        return result as T;
      }
      throw new RpcError("host/method-unavailable", `Unexpected method: ${method}`);
    },
  };

  const webGit = new WebGit(
    {
      fileWorkspaceRoot: () => canonicalRepo,
      ensureLocalWorkspaceRoot: async () => undefined,
    },
    { environment: { ...process.env, CODEXHOST_WORKTREES_DIR: managedPool }, worktreeStorage },
  );

  await assert.rejects(
    webGit.removeWorktree({ sessionId: "s-main", repoPath: canonicalSubmodWt, force: false }),
    (err: unknown) => {
      assert.ok(err instanceof RpcError);
      assert.equal(err.code, WEB_GIT_ERROR_CODES.worktreeDirty);
      assert.match(err.message, /submodules/iu);
      assert.doesNotMatch(err.message, /detached-HEAD/iu);
      return true;
    },
  );
});

test("WebGit rejects with commandFailed when cleanup response omits the target worktree", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "web-git-wt-mismatch-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const repoDir = join(root, "repo");
  mkdirSync(repoDir, { recursive: true });
  git(repoDir, "init", "-b", "main");
  git(repoDir, "config", "user.name", "Test User");
  git(repoDir, "config", "user.email", "test@example.com");
  writeFileSync(join(repoDir, "README.md"), "hello\n", "utf8");
  git(repoDir, "add", "README.md");
  git(repoDir, "commit", "-m", "initial");

  const managedPool = join(root, "managed-worktrees");
  const targetWt = join(managedPool, "repo-aaa", "feat-target");
  const otherWt = join(managedPool, "repo-aaa", "feat-other");
  mkdirSync(join(managedPool, "repo-aaa"), { recursive: true });
  git(repoDir, "worktree", "add", "-b", "feat/target", targetWt, "HEAD");
  git(repoDir, "worktree", "add", "-b", "feat/other", otherWt, "HEAD");

  const canonicalRepo = realpathSync(repoDir);
  const canonicalTargetWt = realpathSync(targetWt);
  const canonicalOtherWt = realpathSync(otherWt);

  let nextResult: WorktreeStorageCleanResult = {
    removedCount: 0,
    skippedCount: 1,
    failedCount: 0,
    freedBytes: 0,
    prunedRepos: [],
    items: [{ path: canonicalOtherWt, status: "skipped", freedBytes: 0, reason: "active" }],
  };

  const worktreeStorage: WebGitWorktreeStorageClient = {
    async request<T>(method: string): Promise<T> {
      if (method === WORKTREE_STORAGE_SETTINGS_GET_METHOD) {
        return {
          configuredDir: managedPool,
          effectiveDir: managedPool,
          defaultDir: join(root, "default-worktrees"),
          envOverrideDir: null,
          dataDir: join(root, "data"),
          legacyDir: join(root, "data", "worktrees"),
        } as T;
      }
      if (method === WORKTREE_STORAGE_CLEAN_METHOD) {
        return nextResult as T;
      }
      throw new RpcError("host/method-unavailable", `Unexpected method: ${method}`);
    },
  };

  let ensureRootCalls = 0;
  const webGit = new WebGit(
    {
      fileWorkspaceRoot: () => canonicalRepo,
      ensureLocalWorkspaceRoot: async () => {
        ensureRootCalls += 1;
        return undefined;
      },
    },
    { environment: { ...process.env, CODEXHOST_WORKTREES_DIR: managedPool }, worktreeStorage },
  );

  // (a) Other worktree skipped(active) must not be misattributed as target active (invalidRequest)
  await assert.rejects(
    webGit.removeWorktree({ sessionId: "s-main", repoPath: canonicalTargetWt, force: false }),
    (err: unknown) => {
      assert.ok(err instanceof RpcError);
      assert.equal(err.code, WEB_GIT_ERROR_CODES.commandFailed);
      assert.match(err.message, /did not report a cleanup result/iu);
      return true;
    },
  );
  assert.equal(ensureRootCalls, 0);

  // (b) Other worktree removed(removedCount: 1) must reject and never report target removed
  nextResult = {
    removedCount: 1,
    skippedCount: 0,
    failedCount: 0,
    freedBytes: 0,
    prunedRepos: [],
    items: [{ path: canonicalOtherWt, status: "removed", freedBytes: 0 }],
  };
  await assert.rejects(
    webGit.removeWorktree({ sessionId: "s-main", repoPath: canonicalTargetWt, force: false }),
    (err: unknown) => {
      assert.ok(err instanceof RpcError);
      assert.equal(err.code, WEB_GIT_ERROR_CODES.commandFailed);
      assert.match(err.message, /did not report a cleanup result/iu);
      return true;
    },
  );
  assert.equal(ensureRootCalls, 0);
  assert.equal(existsSync(canonicalTargetWt), true);
});
