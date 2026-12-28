import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";

import type { ManagedWorktreeStatus } from "@codexhost/shared-contracts";

export const GIT_TIMEOUT_MS = 10_000;
export const GIT_REMOVE_TIMEOUT_MS = 60_000;

const MERGE_TARGET_REFS = ["HEAD", "main", "master", "origin/main", "origin/master"] as const;
const ARCHIVED_WORKTREE_REF_PREFIX = "refs/codexhost/archived-worktrees";

export interface FastGitHead {
  readonly branch: string | null;
  readonly refName: string | null;
  readonly isAttached: boolean;
  readonly commitSha: string | null;
}

export interface RepoRefSnapshot {
  readonly refToSha: ReadonlyMap<string, string>;
  readonly mergeTargetShas: readonly string[];
}

function buildSanitizedGitEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};
  const blocked = new Set([
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_SUPER_PREFIX",
    "GIT_NAMESPACE",
    "GIT_SHALLOW_FILE",
    "GIT_GRAFT_FILE",
    "GIT_PREFIX",
    "GIT_TEMPLATE_DIR",
    "GIT_QUARANTINE_PATH",
  ]);
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (blocked.has(key.toUpperCase())) continue;
    sanitized[key] = value;
  }
  return sanitized;
}

export function execGit(
  cwd: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs = GIT_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["--no-optional-locks", "-c", "core.fsmonitor=false", "-C", cwd, ...args],
      {
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
        env: buildSanitizedGitEnv(env),
        ...(signal ? { signal } : {}),
      },
      (error, stdout, stderr) => {
        if (error) {
          const wrapped = error as Error & { stderr?: string };
          wrapped.stderr = stderr;
          reject(wrapped);
          return;
        }
        resolve({ stdout, stderr });
      },
    );
  });
}

export async function readGitHeadFast(worktreePath: string): Promise<FastGitHead | null> {
  const rawGitFile = await readFile(path.join(worktreePath, ".git"), "utf8").catch(() => undefined);
  if (!rawGitFile) return null;
  const match = /^gitdir:[ \t]*([^\r\n]+)/u.exec(rawGitFile);
  const target = match?.[1]?.trim();
  if (!target) return null;
  const gitDir = path.resolve(worktreePath, target);
  const headRaw = await readFile(path.join(gitDir, "HEAD"), "utf8").catch(() => undefined);
  if (!headRaw) return null;
  const line = headRaw.trim();
  if (line.startsWith("ref: ")) {
    const refName = line.slice(5).trim();
    if (refName.startsWith("refs/heads/") && refName !== "refs/heads/.invalid") {
      return {
        branch: refName.slice("refs/heads/".length),
        refName,
        isAttached: true,
        commitSha: null,
      };
    }
    return null;
  }
  if (/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/iu.test(line)) {
    return {
      branch: `HEAD@${line.slice(0, 7)}`,
      refName: null,
      isAttached: false,
      commitSha: line,
    };
  }
  return null;
}

export async function loadRepoRefSnapshot(
  repoRoot: string,
  environment: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<RepoRefSnapshot | null> {
  const [headRes, refsRes] = await Promise.all([
    execGit(repoRoot, ["rev-parse", "--verify", "HEAD"], environment, GIT_TIMEOUT_MS, signal)
      .then(({ stdout }) => stdout.trim())
      .catch(() => ""),
    execGit(
      repoRoot,
      [
        "for-each-ref",
        "--format=%(refname) %(objectname)",
        "refs/heads",
        "refs/remotes/origin/main",
        "refs/remotes/origin/master",
      ],
      environment,
      GIT_TIMEOUT_MS,
      signal,
    )
      .then(({ stdout }) => stdout)
      .catch(() => null),
  ]);
  if (refsRes === null && !headRes) return null;

  const refToSha = new Map<string, string>();
  if (refsRes) {
    for (const line of refsRes.split(/\r?\n/u)) {
      const space = line.indexOf(" ");
      if (space <= 0) continue;
      const refName = line.slice(0, space);
      const sha = line.slice(space + 1).trim();
      if (refName && sha) refToSha.set(refName, sha);
    }
  }

  const targetSet = new Set<string>();
  if (headRes) targetSet.add(headRes);
  for (const refName of [
    "refs/heads/main",
    "refs/heads/master",
    "refs/remotes/origin/main",
    "refs/remotes/origin/master",
  ]) {
    const sha = refToSha.get(refName);
    if (sha) targetSet.add(sha);
  }
  return { refToSha, mergeTargetShas: [...targetSet] };
}

export async function readWorktreeBranch(
  worktreePath: string,
  environment: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const { stdout } = await execGit(
      worktreePath,
      ["symbolic-ref", "--short", "HEAD"],
      environment,
      GIT_TIMEOUT_MS,
      signal,
    );
    const trimmed = stdout.trim();
    if (trimmed) return trimmed;
  } catch {
    // Detached HEAD or unreadable; fall back to short rev.
  }
  try {
    const { stdout } = await execGit(
      worktreePath,
      ["rev-parse", "--short", "HEAD"],
      environment,
      GIT_TIMEOUT_MS,
      signal,
    );
    const rev = stdout.trim();
    return rev ? `HEAD@${rev}` : null;
  } catch {
    return null;
  }
}

export async function findUnreachableDetachedHeadCommit(
  worktreePath: string,
  repoRoot: string,
  environment: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  knownDetachedCommit?: string,
): Promise<string | null> {
  let headCommit = knownDetachedCommit ?? "";
  if (!headCommit) {
    const isAttached = await execGit(
      worktreePath,
      ["symbolic-ref", "--quiet", "HEAD"],
      environment,
      GIT_TIMEOUT_MS,
      signal,
    )
      .then(() => true)
      .catch(() => false);
    if (isAttached) return null;

    headCommit = await execGit(
      worktreePath,
      ["rev-parse", "HEAD"],
      environment,
      GIT_TIMEOUT_MS,
      signal,
    )
      .then(({ stdout }) => stdout.trim())
      .catch(() => "");
    if (!headCommit) return null;
  }

  try {
    const { stdout } = await execGit(
      repoRoot,
      ["for-each-ref", `--contains=${headCommit}`, "--format=%(refname)"],
      environment,
      GIT_TIMEOUT_MS,
      signal,
    );
    return stdout.trim().length === 0 ? headCommit : null;
  } catch {
    // Conservative: if reachability cannot be verified, treat HEAD commit as unreachable.
    return headCommit;
  }
}

export function archivedWorktreeRefName(worktreePath: string, commitSha: string): string {
  const safeSlug =
    path
      .basename(worktreePath)
      .toLowerCase()
      .replace(/[^a-z0-9-]+/gu, "-")
      .replace(/^-+|-+$/gu, "")
      .slice(0, 48) || "worktree";
  return `${ARCHIVED_WORKTREE_REF_PREFIX}/${safeSlug}-${commitSha.slice(0, 12)}`;
}

export async function classifyCleanOrDirty(
  worktreePath: string,
  repoRoot: string | null,
  environment: NodeJS.ProcessEnv,
  fastHead: FastGitHead | null,
  repoSnapshot: RepoRefSnapshot | null,
  signal?: AbortSignal,
): Promise<Exclude<ManagedWorktreeStatus, "active">> {
  let statusOutput: string;
  try {
    const result = await execGit(
      worktreePath,
      ["status", "--porcelain=v1", "--untracked-files=normal"],
      environment,
      GIT_TIMEOUT_MS,
      signal,
    );
    statusOutput = result.stdout.trim();
  } catch {
    // Conservative fallback when Git status cannot be determined.
    return "dirty";
  }
  if (statusOutput.length > 0) return "dirty";

  if (!repoRoot) return "clean";
  try {
    let wtCommit =
      fastHead?.commitSha ??
      (fastHead?.refName ? repoSnapshot?.refToSha.get(fastHead.refName) : undefined);
    if (!wtCommit) {
      const { stdout: headRaw } = await execGit(
        worktreePath,
        ["rev-parse", "HEAD"],
        environment,
        GIT_TIMEOUT_MS,
        signal,
      );
      wtCommit = headRaw.trim();
    }
    if (!wtCommit) return "clean";

    if (repoSnapshot && repoSnapshot.mergeTargetShas.length > 0) {
      if (repoSnapshot.mergeTargetShas.includes(wtCommit)) return "clean-merged";
      const unmerged = await execGit(
        repoRoot,
        ["rev-list", "--max-count=1", wtCommit, "--not", ...repoSnapshot.mergeTargetShas],
        environment,
        GIT_TIMEOUT_MS,
        signal,
      )
        .then(({ stdout }) => stdout.trim().length > 0)
        .catch(() => null);
      if (unmerged === false) return "clean-merged";
      if (unmerged === null) {
        for (const ref of MERGE_TARGET_REFS) {
          const merged = await execGit(
            repoRoot,
            ["merge-base", "--is-ancestor", wtCommit, ref],
            environment,
            GIT_TIMEOUT_MS,
            signal,
          )
            .then(() => true)
            .catch(() => false);
          if (merged) return "clean-merged";
        }
      }
    } else {
      for (const ref of MERGE_TARGET_REFS) {
        const merged = await execGit(
          repoRoot,
          ["merge-base", "--is-ancestor", wtCommit, ref],
          environment,
          GIT_TIMEOUT_MS,
          signal,
        )
          .then(() => true)
          .catch(() => false);
        if (merged) return "clean-merged";
      }
    }

    if (fastHead?.isAttached === true) return "clean";
    const unreachableCommit = await findUnreachableDetachedHeadCommit(
      worktreePath,
      repoRoot,
      environment,
      signal,
      fastHead?.isAttached === false ? (fastHead.commitSha ?? undefined) : undefined,
    );
    if (unreachableCommit) return "dirty";
    return "clean";
  } catch {
    return "clean";
  }
}
