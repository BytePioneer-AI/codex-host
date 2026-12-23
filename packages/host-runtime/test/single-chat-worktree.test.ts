import { execFile } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  CODEXHOST_WORKTREES_DIR_ENV,
  createManagedWorktree,
  generateWorktreeBranchName,
  inspectWorktreeDirectory,
  isManagedWorktreeCheckout,
} from "../src/delegation-worktree.js";
import { DelegationControlError } from "../src/delegation-types.js";
import {
  isExternalOnlyDesktopMethod,
  isWorktreeDesktopMethod,
} from "../src/external-only-desktop-methods.js";
import { WORKTREE_CREATE_METHOD, WORKTREE_INSPECT_METHOD } from "@codexhost/shared-contracts";

const execFileAsync = promisify(execFile);

let temporary: string;
let repository: string;
let worktreesRoot: string;
let worktreeEnv: NodeJS.ProcessEnv;

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args]);
  return stdout.trim();
}

beforeEach(async () => {
  temporary = await mkdtemp(path.join(os.tmpdir(), "ch-single-chat-wt-"));
  repository = path.join(temporary, "repo");
  worktreesRoot = path.join(temporary, "managed-worktrees");
  worktreeEnv = {
    ...process.env,
    [CODEXHOST_WORKTREES_DIR_ENV]: worktreesRoot,
  };
  await mkdir(repository, { recursive: true });
  await git(repository, "init", "-b", "main");
  await git(repository, "config", "user.name", "Test User");
  await git(repository, "config", "user.email", "test@example.com");
  await writeFile(path.join(repository, "README.md"), "hello\n", "utf8");
  await git(repository, "add", "README.md");
  await git(repository, "commit", "-m", "initial");
});

afterEach(async () => {
  await rm(temporary, { recursive: true, force: true });
});

describe("single-chat managed worktree helpers", () => {
  it("generates sanitized, valid Git branch names from prompt hints", async () => {
    const fromPrompt = generateWorktreeBranchName("Fix Login / OAuth bug!!");
    expect(fromPrompt).toMatch(/^codex\/fix-login-oauth-bug-[0-9a-f]{6}$/u);
    await expect(git(repository, "check-ref-format", `refs/heads/${fromPrompt}`)).resolves.toBe("");

    const fallback = generateWorktreeBranchName("   中文标题   ");
    expect(fallback).toMatch(/^codex\/wt-[0-9a-f]{6}$/u);
    await expect(git(repository, "check-ref-format", `refs/heads/${fallback}`)).resolves.toBe("");
  });

  it("inspects normal repo, empty repo, non-Git folder, and managed linked worktree", async () => {
    const repoInfo = await inspectWorktreeDirectory(repository, { environment: worktreeEnv });
    expect(repoInfo.isGitRepo).toBe(true);
    expect(repoInfo.hasCommits).toBe(true);
    expect(repoInfo.hasHeadCommit).toBe(true);
    expect(repoInfo.isLinkedWorktree).toBe(false);
    expect(repoInfo.isManagedWorktree).toBe(false);
    expect(repoInfo.branch).toBe("main");
    expect(repoInfo.detached).toBe(false);
    expect(repoInfo.headSha).toMatch(/^[0-9a-f]{7,}$/u);

    const nonGit = path.join(temporary, "plain-folder");
    await mkdir(nonGit, { recursive: true });
    const nonGitInfo = await inspectWorktreeDirectory(nonGit, {
      ceilingDirectory: temporary,
      environment: worktreeEnv,
    });
    expect(nonGitInfo).toEqual({
      isGitRepo: false,
      hasCommits: false,
      hasHeadCommit: false,
      autoInitGitSupported: true,
      isLinkedWorktree: false,
      isManagedWorktree: false,
    });

    const emptyRepo = path.join(temporary, "empty-repo");
    await mkdir(emptyRepo, { recursive: true });
    await git(emptyRepo, "init", "-b", "main");
    const emptyInfo = await inspectWorktreeDirectory(emptyRepo, {
      ceilingDirectory: temporary,
      environment: worktreeEnv,
    });
    expect(emptyInfo.isGitRepo).toBe(true);
    expect(emptyInfo.hasCommits).toBe(false);
    expect(emptyInfo.hasHeadCommit).toBe(false);
    expect(emptyInfo.autoInitGitSupported).toBe(true);
  });

  it("creates managed worktree with explicit base/branch or auto-generated branch", async () => {
    await git(repository, "branch", "release/v1");
    const created = await createManagedWorktree({
      cwd: repository,
      base: "release/v1",
      branch: "feat/single-chat",
      environment: worktreeEnv,
    });
    expect(created.branch).toBe("feat/single-chat");
    expect(await realpath(created.mainRepoRoot)).toBe(await realpath(repository));
    const canonicalCreatedPath = await realpath(created.path);
    const canonicalWorktreesRoot = await realpath(worktreesRoot);
    const createdRel = path.relative(canonicalWorktreesRoot, canonicalCreatedPath);
    expect(createdRel !== "" && !createdRel.startsWith("..") && !path.isAbsolute(createdRel)).toBe(
      true,
    );
    expect(await isManagedWorktreeCheckout(created.path, worktreeEnv)).toBe(true);

    const inspected = await inspectWorktreeDirectory(created.path, { environment: worktreeEnv });
    expect(inspected.isLinkedWorktree).toBe(true);
    expect(inspected.isManagedWorktree).toBe(true);
    expect(inspected.branch).toBe("feat/single-chat");
    expect(await realpath(inspected.mainRepoRoot!)).toBe(await realpath(repository));

    // Duplicate explicit branch rejects cleanly with INVALID_ARGUMENT
    await expect(
      createManagedWorktree({
        cwd: repository,
        branch: "feat/single-chat",
        environment: worktreeEnv,
      }),
    ).rejects.toThrow(DelegationControlError);

    // Omitting branch auto-generates a unique branch name
    const autoCreated = await createManagedWorktree({
      cwd: repository,
      promptHint: "Add dark mode polish",
      environment: worktreeEnv,
    });
    expect(autoCreated.branch).toMatch(/^codex\/add-dark-mode-polish-[0-9a-f]{6}$/u);
    expect(await isManagedWorktreeCheckout(autoCreated.path, worktreeEnv)).toBe(true);

    // When a local `codex` branch occupies the `codex/*` namespace, auto-naming falls back cleanly
    const occupiedRepo = path.join(temporary, "codex-branch-repo");
    await mkdir(occupiedRepo, { recursive: true });
    await git(occupiedRepo, "init", "-b", "codex");
    await git(occupiedRepo, "config", "user.name", "Test User");
    await git(occupiedRepo, "config", "user.email", "test@example.com");
    await writeFile(path.join(occupiedRepo, "README.md"), "hello\n", "utf8");
    await git(occupiedRepo, "add", "README.md");
    await git(occupiedRepo, "commit", "-m", "init");
    const flatAuto = await createManagedWorktree({
      cwd: occupiedRepo,
      promptHint: "Fix branch conflict",
      environment: worktreeEnv,
    });
    expect(flatAuto.branch).toMatch(/^codex-wt-fix-branch-conflict-[0-9a-f]{6}$/u);
    expect(await isManagedWorktreeCheckout(flatAuto.path, worktreeEnv)).toBe(true);
  });

  it("auto-initializes a non-Git folder when creating a worktree without an explicit base", async () => {
    const plain = path.join(temporary, "fresh-project");
    await mkdir(plain, { recursive: true });
    await writeFile(path.join(plain, "note.txt"), "draft\n", "utf8");

    const created = await createManagedWorktree({
      cwd: plain,
      branch: "feat/auto-init",
      ceilingDirectory: temporary,
      environment: worktreeEnv,
    });
    expect(created.branch).toBe("feat/auto-init");
    expect(await isManagedWorktreeCheckout(created.path, worktreeEnv)).toBe(true);
    expect(await git(plain, "rev-parse", "--is-inside-work-tree")).toBe("true");
  });

  it("allows single-chat worktree RPC methods in Desktop externalOnly routing", () => {
    expect(isWorktreeDesktopMethod(WORKTREE_INSPECT_METHOD)).toBe(true);
    expect(isWorktreeDesktopMethod(WORKTREE_CREATE_METHOD)).toBe(true);
    expect(isWorktreeDesktopMethod("codexhost/voice/config/get")).toBe(false);
    expect(isExternalOnlyDesktopMethod(WORKTREE_INSPECT_METHOD)).toBe(true);
    expect(isExternalOnlyDesktopMethod(WORKTREE_CREATE_METHOD)).toBe(true);
    expect(isExternalOnlyDesktopMethod("codexhost/voice/config/get")).toBe(false);
  });
});
