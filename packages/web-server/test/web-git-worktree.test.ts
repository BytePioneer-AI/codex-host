import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WEB_GIT_ERROR_CODES } from "@codexhost/shared-contracts";
import { RpcError } from "../src/transport.ts";
import { isManagedWorktreeRepoRoot, WebGit } from "../src/web-git.ts";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

test("isManagedWorktreeRepoRoot matches only managed worktree checkout directories (depth >= 2)", () => {
  const root = mkdtempSync(join(tmpdir(), "web-git-managed-"));
  try {
    const pool = join(root, "pool");
    const env = { ...process.env, CODEXHOST_WORKTREES_DIR: pool };
    assert.equal(isManagedWorktreeRepoRoot(pool, env), false);
    assert.equal(isManagedWorktreeRepoRoot(join(pool, "repo-123"), env), false);
    assert.equal(isManagedWorktreeRepoRoot(join(pool, "repo-123", "feat-a"), env), true);
    assert.equal(isManagedWorktreeRepoRoot(join(root, "other", "wt"), env), false);
    assert.equal(
      isManagedWorktreeRepoRoot(join(root, ".codexhost-worktrees", "repo-123", "feat-b"), {}),
      true,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("WebGit discovers managed worktrees, enforces safety guards, and supports dirty-checked removal", async (t) => {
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
  const unmanagedWt = join(root, "external-wt");
  mkdirSync(join(managedPool, "repo-aaa"), { recursive: true });

  git(repoDir, "worktree", "add", "-b", "feat/clean", cleanManagedWt, "HEAD");
  git(repoDir, "worktree", "add", "-b", "feat/dirty", dirtyManagedWt, "HEAD");
  git(repoDir, "worktree", "add", "-b", "feat/external", unmanagedWt, "HEAD");

  writeFileSync(join(dirtyManagedWt, "untracked.txt"), "dirty\n", "utf8");

  const canonicalRepo = realpathSync(repoDir);
  const canonicalClean = realpathSync(cleanManagedWt);
  const canonicalDirty = realpathSync(dirtyManagedWt);
  const canonicalUnmanaged = realpathSync(unmanagedWt);

  const webGit = new WebGit(
    {
      fileWorkspaceRoot: (id) => (id === "s-main" ? canonicalRepo : canonicalClean),
      ensureLocalWorkspaceRoot: async () => undefined,
    },
    { environment: { ...process.env, CODEXHOST_WORKTREES_DIR: managedPool } },
  );

  const discovered = await webGit.discoverRepos("s-main");
  const byRoot = new Map(discovered.repos.map((r) => [r.repoRoot, r]));
  assert.equal(byRoot.get(canonicalRepo)?.managedWorktree, undefined);
  assert.equal(byRoot.get(canonicalClean)?.managedWorktree, true);
  assert.equal(byRoot.get(canonicalDirty)?.managedWorktree, true);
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

  // Clean managed worktree removes smoothly
  const afterClean = await webGit.removeWorktree({
    sessionId: "s-main",
    repoPath: canonicalClean,
  });
  assert.equal(existsSync(canonicalClean), false);
  assert.equal(
    afterClean.repos.some((r) => r.repoRoot === canonicalClean),
    false,
  );

  // Dirty managed worktree rejects with worktreeDirty when force is false
  await assert.rejects(
    webGit.removeWorktree({ sessionId: "s-main", repoPath: canonicalDirty, force: false }),
    (err: unknown) => err instanceof RpcError && err.code === WEB_GIT_ERROR_CODES.worktreeDirty,
  );
  assert.equal(existsSync(canonicalDirty), true);

  // Dirty managed worktree removes cleanly with force: true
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
});
