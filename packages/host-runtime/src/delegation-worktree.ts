import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access, lstat, mkdir, realpath, rm, rmdir, stat } from "node:fs/promises";
import path from "node:path";

import type { WorktreeCreateResult, WorktreeInspectResult } from "@codexhost/shared-contracts";
import { DelegationControlError } from "./delegation-types.js";
import {
  CODEXHOST_WORKTREES_DIR_ENV,
  delegationWorktreeTarget,
  isManagedWorktreeCheckout,
  isProtectedAutoInitDirectory,
  isWorktreeContainerDirectory,
  managedWorktreesRoot,
  normalizePathKey,
  probeDirectoryWrite,
  resolveRealPathBestEffort,
  type DelegationWorktreeTarget,
  type VolumeStatInfo,
  type WorktreeGuardOptions,
  type WorktreeTargetResolutionOptions,
} from "./delegation-worktree-paths.js";

export {
  CODEXHOST_WORKTREES_DIR_ENV,
  delegationWorktreeTarget,
  isManagedWorktreeCheckout,
  isProtectedAutoInitDirectory,
  isWorktreeContainerDirectory,
  managedWorktreesRoot,
  type DelegationWorktreeTarget,
  type VolumeStatInfo,
  type WorktreeGuardOptions,
  type WorktreeTargetResolutionOptions,
};

const INITIAL_WORKTREE_COMMIT_MESSAGE = "chore: initial empty commit for worktree";
const autoInitLocks = new Map<string, Promise<unknown>>();
/** Repository-targeting and template/quarantine Git variables that must not leak from the host env. */
const GIT_REPO_ENV_VARS = new Set([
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
/** Identity env vars whose blank values break `git commit-tree` with "empty ident name/email". */
const GIT_IDENTITY_ENV_VARS = new Set([
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
]);

export interface DelegationWorktree {
  path: string;
  branch: string;
  /** Resolved commit, including when the caller omitted --base (HEAD). */
  base: string;
}

export interface GitWorkingTreeInspection {
  isGitRepo: boolean;
  /** True when the repository has at least one commit on any ref (including HEAD). */
  hasCommits: boolean;
  /** True when HEAD resolves to an existing commit. */
  hasHeadCommit: boolean;
}

interface RunGitOptions {
  stdin?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  timeoutMs?: number | undefined;
  maxBuffer?: number | undefined;
}

function buildSanitizedGitEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (GIT_REPO_ENV_VARS.has(upper)) continue;
    if (GIT_IDENTITY_ENV_VARS.has(upper) && value.trim() === "") continue;
    sanitized[key] = value;
  }
  return sanitized;
}

function runGit(cwd: string, args: string[], options: RunGitOptions = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "git",
      ["--no-optional-locks", "-c", "core.fsmonitor=false", "-C", cwd, ...args],
      {
        timeout: options.timeoutMs ?? 30_000,
        maxBuffer: options.maxBuffer ?? 1_048_576,
        windowsHide: true,
        env: buildSanitizedGitEnv(options.env ?? process.env),
      },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(stdout.trim());
      },
    );
    if (options.stdin !== undefined) {
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(options.stdin);
    }
  });
}

async function git(cwd: string, args: string[], options?: RunGitOptions): Promise<string> {
  return runGit(cwd, args, options);
}

/** Fast read-only inspection distinguishing non-Git dirs, empty repos, resolvable HEAD, and unresolvable HEAD. */
export async function inspectGitWorkingTree(
  cwd: string,
  options?: { ceilingDirectory?: string | undefined },
): Promise<GitWorkingTreeInspection> {
  if (!path.isAbsolute(cwd)) return { isGitRepo: false, hasCommits: false, hasHeadCommit: false };
  const env = await buildGitEnv(options?.ceilingDirectory);
  try {
    const inside = await runGit(cwd, ["rev-parse", "--is-inside-work-tree"], {
      timeoutMs: 3_000,
      maxBuffer: 65_536,
      env,
    });
    if (inside !== "true") return { isGitRepo: false, hasCommits: false, hasHeadCommit: false };
  } catch {
    return { isGitRepo: false, hasCommits: false, hasHeadCommit: false };
  }
  try {
    await runGit(cwd, ["rev-parse", "--verify", "--end-of-options", "HEAD^{commit}"], {
      timeoutMs: 3_000,
      maxBuffer: 65_536,
      env,
    });
    return { isGitRepo: true, hasCommits: true, hasHeadCommit: true };
  } catch {
    // Distinguish a completely empty unborn repository from an existing-history repo on an orphan/unresolvable HEAD.
    const headRef = await runGit(cwd, ["symbolic-ref", "-q", "HEAD"], {
      timeoutMs: 3_000,
      maxBuffer: 65_536,
      env,
    }).catch(() => "");
    const existingCommit = await runGit(cwd, ["rev-list", "--all", "--max-count=1"], {
      timeoutMs: 3_000,
      maxBuffer: 65_536,
      env,
    }).catch(() => "unavailable");
    const isEmptyUnbornRepo = headRef.startsWith("refs/heads/") && existingCommit === "";
    return {
      isGitRepo: true,
      hasCommits: !isEmptyUnbornRepo,
      hasHeadCommit: false,
    };
  }
}

/**
 * Fast read-only check whether a directory is eligible for Git auto-init (rejecting protected
 * roots, worktree containers, `.git` internal dirs, and bare repositories).
 */
export async function canAutoInitGitDirectory(
  cwd: string,
  options?: {
    ceilingDirectory?: string | undefined;
    environment?: NodeJS.ProcessEnv | undefined;
  },
): Promise<boolean> {
  if (await isProtectedAutoInitDirectory(cwd, options?.environment)) return false;
  const env = await buildGitEnv(options?.ceilingDirectory);
  const isBare = await runGit(cwd, ["rev-parse", "--is-bare-repository"], {
    timeoutMs: 3_000,
    maxBuffer: 65_536,
    env,
  }).catch(() => "");
  if (isBare === "true") return false;
  const insideGitDir = await runGit(cwd, ["rev-parse", "--is-inside-git-dir"], {
    timeoutMs: 3_000,
    maxBuffer: 65_536,
    env,
  }).catch(() => "");
  if (insideGitDir === "true") return false;
  return true;
}

/** Fast read-only check whether an absolute directory resides inside a Git working tree. */
export async function isGitWorkingTree(cwd: string): Promise<boolean> {
  return (await inspectGitWorkingTree(cwd)).isGitRepo;
}

/**
 * True when `cwd` is a linked Git worktree that shares a repository with `baseCwd`.
 * Group resets and handoffs use this to keep worktree seats on their own checkout even for
 * members persisted before the explicit workspace marker existed.
 */
export async function isLinkedGitWorktreeOf(
  cwd: string,
  baseCwd: string,
  environment?: NodeJS.ProcessEnv | undefined,
): Promise<boolean> {
  if (!path.isAbsolute(cwd) || !path.isAbsolute(baseCwd)) return false;
  const [cwdReal, baseReal] = await Promise.all([
    resolveRealPathBestEffort(cwd),
    resolveRealPathBestEffort(baseCwd),
  ]);
  if (normalizePathKey(cwdReal) === normalizePathKey(baseReal)) return false;
  try {
    const [gitDirRaw, commonDirRaw] = (
      await runGit(cwdReal, ["rev-parse", "--git-dir", "--git-common-dir"], {
        timeoutMs: 3_000,
        maxBuffer: 65_536,
        env: environment,
      })
    ).split(/\r?\n/u);
    if (!gitDirRaw || !commonDirRaw) return false;
    const [baseCommonDirRaw] = (
      await runGit(baseReal, ["rev-parse", "--git-common-dir"], {
        timeoutMs: 3_000,
        maxBuffer: 65_536,
        env: environment,
      })
    ).split(/\r?\n/u);
    if (!baseCommonDirRaw) return false;
    const cwdGitDir = path.resolve(cwdReal, gitDirRaw);
    const cwdCommonDir = path.resolve(cwdReal, commonDirRaw);
    if (normalizePathKey(cwdGitDir) === normalizePathKey(cwdCommonDir)) return false;
    const baseCommonDir = path.resolve(baseReal, baseCommonDirRaw);
    const [resolvedCwdCommon, resolvedBaseCommon] = await Promise.all([
      resolveRealPathBestEffort(cwdCommonDir),
      resolveRealPathBestEffort(baseCommonDir),
    ]);
    return normalizePathKey(resolvedCwdCommon) === normalizePathKey(resolvedBaseCommon);
  } catch {
    return false;
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function resolveCeilingSet(env?: NodeJS.ProcessEnv): Promise<Set<string>> {
  const raw = env !== undefined ? env.GIT_CEILING_DIRECTORIES : process.env.GIT_CEILING_DIRECTORIES;
  const ceilings = new Set<string>();
  if (!raw) return ceilings;
  for (const entry of raw.split(path.delimiter)) {
    if (!entry || !path.isAbsolute(entry)) continue;
    ceilings.add(normalizePathKey(entry));
    const real = await realpath(entry).catch(() => undefined);
    if (real) ceilings.add(normalizePathKey(real));
  }
  return ceilings;
}

const INT32_MIN = -2_147_483_648n;
const INT32_MAX = 2_147_483_647n;
const GIT_INT_UNITS: Record<string, bigint> = {
  k: 1024n,
  m: 1024n * 1024n,
  g: 1024n * 1024n * 1024n,
};

/**
 * Match Git's `git_parse_maybe_bool()` / `git_parse_int()` rules: keywords (`true`/`yes`/`on`,
 * `false`/`no`/`off`, empty string) plus signed decimal/octal/hex 32-bit integers with optional
 * `k`/`m`/`g` binary unit suffixes. Returns `undefined` on values Git rejects as bad booleans.
 */
function parseGitMaybeBool(raw: string | undefined): boolean | undefined {
  if (raw === undefined || raw === "") return false;
  const lower = raw.toLowerCase();
  if (lower === "true" || lower === "yes" || lower === "on") return true;
  if (lower === "false" || lower === "no" || lower === "off") return false;
  const match = raw.match(
    /^[ \t\n\v\f\r]*([+-]?)(0[xX][0-9a-fA-F]+|0[0-7]*|[1-9][0-9]*)([kmgKMG])?$/u,
  );
  if (!match) return undefined;
  const [, sign, digits, unit] = match;
  let value: bigint;
  if (digits!.startsWith("0x") || digits!.startsWith("0X")) {
    value = BigInt(digits!);
  } else if (digits!.startsWith("0") && digits!.length > 1) {
    value = BigInt(`0o${digits!.slice(1)}`);
  } else {
    value = BigInt(digits!);
  }
  if (sign === "-") value = -value;
  if (unit) value *= GIT_INT_UNITS[unit.toLowerCase()]!;
  if (value < INT32_MIN || value > INT32_MAX) return undefined;
  return value !== 0n;
}

/**
 * Walk `cwd` and its ancestors up to (but excluding) any Git ceiling directory or filesystem
 * mount boundary (unless `GIT_DISCOVERY_ACROSS_FILESYSTEM` is enabled) to detect an existing
 * `.git` entry whose discovery failed (e.g., corrupted gitfile, unreadable `.git`, or dubious
 * ownership), so auto-init never creates a nested repository inside a broken parent.
 */
export async function findEnclosingDotGit(
  cwd: string,
  env?: NodeJS.ProcessEnv,
  statDir: (dir: string) => Promise<{ dev: number | bigint }> = stat,
): Promise<string | undefined> {
  const ceilings = await resolveCeilingSet(env);
  const acrossRaw =
    env !== undefined
      ? env.GIT_DISCOVERY_ACROSS_FILESYSTEM
      : process.env.GIT_DISCOVERY_ACROSS_FILESYSTEM;
  const acrossFilesystem = parseGitMaybeBool(acrossRaw) === true;
  let current = await realpath(cwd).catch(() => path.resolve(cwd));
  const initialDev = acrossFilesystem
    ? undefined
    : await statDir(current).then(
        (info) => info.dev,
        () => undefined,
      );
  for (;;) {
    if (await exists(path.join(current, ".git"))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    if (ceilings.has(normalizePathKey(parent))) return undefined;
    if (!acrossFilesystem) {
      if (initialDev === undefined) return undefined;
      const parentDev = await statDir(parent).then(
        (info) => info.dev,
        () => undefined,
      );
      if (parentDev === undefined || parentDev !== initialDev) return undefined;
    }
    current = parent;
  }
}

function invalid(message: string): DelegationControlError {
  return new DelegationControlError("INVALID_ARGUMENT", message);
}

async function withAutoInitLock<T>(directory: string, work: () => Promise<T>): Promise<T> {
  const key = await realpath(directory).catch(() => path.resolve(directory));
  const result = (autoInitLocks.get(key) ?? Promise.resolve()).catch(() => undefined).then(work);
  autoInitLocks.set(key, result);
  const clean = () => {
    if (autoInitLocks.get(key) === result) autoInitLocks.delete(key);
  };
  void result.then(clean, clean);
  return result;
}

async function buildGitEnv(
  ceilingDirectory?: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Promise<NodeJS.ProcessEnv> {
  const sanitized = buildSanitizedGitEnv(baseEnv);
  if (!ceilingDirectory) return sanitized;
  const resolved = await realpath(ceilingDirectory).catch(() => path.resolve(ceilingDirectory));
  const existing = sanitized.GIT_CEILING_DIRECTORIES;
  return {
    ...sanitized,
    GIT_CEILING_DIRECTORIES: existing ? `${resolved}${path.delimiter}${existing}` : resolved,
  };
}

async function readGitConfig(cwd: string, key: string): Promise<string | undefined> {
  try {
    const value = await git(cwd, ["config", "--get", key]);
    return value.length > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

async function assertCleanGitState(root: string): Promise<void> {
  for (const name of ["MERGE_HEAD", "rebase-merge", "rebase-apply"]) {
    const state = await git(root, ["rev-parse", "--path-format=absolute", "--git-path", name]);
    if (await exists(state))
      throw invalid(`Git working tree has an in-progress merge or rebase (${name}): ${root}`);
  }
  if (await git(root, ["ls-files", "--unmerged"]))
    throw invalid(`Git working tree has an unmerged index: ${root}`);
}

/** Checks the source checkout's own Git state, not another worktree's index. */
async function checkRepository(cwd: string): Promise<string> {
  let root: string;
  try {
    root = await git(cwd, ["rev-parse", "--show-toplevel"]);
  } catch {
    throw invalid(`--worktree cwd is not a Git working tree: ${cwd}`);
  }
  await assertCleanGitState(root);
  return root;
}

/**
 * Cross-platform path that can never resolve to an executable hooks directory: in any Git working
 * tree either `.git` (linked worktree) or `.git/HEAD` (main repo) is a regular file.
 */
function disabledHooksPath(root: string): string {
  return path.join(root, ".git", "HEAD", "codexhost-no-hooks");
}

async function assertWritableDirectory(
  dir: string,
  label: string,
  options?: { verifyWrite?: boolean | undefined },
): Promise<void> {
  let info;
  try {
    info = await stat(dir);
  } catch {
    throw invalid(`${label} is not an existing directory: ${dir}`);
  }
  if (!info.isDirectory()) {
    throw invalid(`${label} is not a directory: ${dir}`);
  }
  try {
    await access(dir, fsConstants.W_OK | fsConstants.X_OK);
  } catch {
    throw invalid(`${label} is not writable: ${dir}`);
  }
  if (options?.verifyWrite && !(await probeDirectoryWrite(dir))) {
    throw invalid(`${label} is not writable: ${dir}`);
  }
}

async function markDirectoryHiddenOnWindows(dir: string): Promise<void> {
  if (process.platform !== "win32") return;
  await new Promise<void>((resolve) => {
    execFile("attrib", ["+h", dir], { timeout: 5_000, windowsHide: true }, () => {
      resolve();
    });
  });
}

async function preflightWorktreeTarget(parent: string, targetPath: string): Promise<void> {
  if (await exists(targetPath)) {
    throw invalid(`Worktree directory already exists: ${targetPath}`);
  }
  let current = parent;
  for (;;) {
    if (await exists(current)) {
      await assertWritableDirectory(
        current,
        current === parent ? "Worktrees parent directory" : "Parent directory for worktrees",
        { verifyWrite: true },
      );
      return;
    }
    const ancestor = path.dirname(current);
    if (ancestor === current) {
      await assertWritableDirectory(current, "Parent directory for worktrees", {
        verifyWrite: true,
      });
      return;
    }
    current = ancestor;
  }
}

async function tryResolveCommit(root: string, ref: string): Promise<string | undefined> {
  try {
    return await git(root, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]);
  } catch {
    return undefined;
  }
}

async function createEmptyRootCommit(root: string): Promise<string> {
  const headRef = await git(root, ["symbolic-ref", "-q", "HEAD"]).catch(() => "");
  if (!headRef.startsWith("refs/heads/")) {
    throw invalid("Cannot resolve worktree base to a commit: HEAD");
  }
  const existingCommit = await git(root, ["rev-list", "--all", "--max-count=1"]).catch(
    () => "unavailable",
  );
  if (existingCommit !== "") {
    throw invalid("Cannot resolve worktree base to a commit: HEAD");
  }

  const identityArgs: string[] = [];
  if (!(await readGitConfig(root, "user.name"))) {
    identityArgs.push("-c", "user.name=CodexHost");
  }
  if (!(await readGitConfig(root, "user.email"))) {
    identityArgs.push("-c", "user.email=codexhost@local");
  }

  try {
    // Create an empty root commit via plumbing commands so existing untracked/staged files are untouched.
    const emptyTree = await git(root, ["mktree"], { stdin: "" });
    const commit = await git(root, [
      ...identityArgs,
      "-c",
      "commit.gpgsign=false",
      "commit-tree",
      emptyTree,
      "-m",
      INITIAL_WORKTREE_COMMIT_MESSAGE,
    ]);
    try {
      await git(root, [
        "-c",
        `core.hooksPath=${disabledHooksPath(root)}`,
        "update-ref",
        "--create-reflog",
        "-m",
        INITIAL_WORKTREE_COMMIT_MESSAGE,
        headRef,
        commit,
        "",
      ]);
      return commit;
    } catch (updateError) {
      const concurrent = await tryResolveCommit(root, "HEAD");
      if (concurrent) return concurrent;
      throw updateError;
    }
  } catch (error) {
    if (error instanceof DelegationControlError) throw error;
    throw invalid(
      `Cannot create initial Git commit for worktree: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function resolveWorktreeBase(
  root: string,
  input: {
    base?: string | undefined;
    autoInitGit?: boolean | undefined;
    environment?: NodeJS.ProcessEnv | undefined;
  },
): Promise<string> {
  const ref = input.base ?? "HEAD";
  const resolved = await tryResolveCommit(root, ref);
  if (resolved) return resolved;
  if (!input.autoInitGit || input.base !== undefined) {
    throw invalid(`Cannot resolve worktree base to a commit: ${ref}`);
  }
  if (await isProtectedAutoInitDirectory(root, input.environment)) {
    throw invalid(`Refusing to auto-initialize Git in protected directory: ${root}`);
  }

  return withAutoInitLock(root, async () => {
    const rechecked = await tryResolveCommit(root, "HEAD");
    if (rechecked) return rechecked;
    return createEmptyRootCommit(root);
  });
}

function retainedError(error: unknown, worktree: DelegationWorktree): DelegationControlError {
  const original = error instanceof DelegationControlError ? error : undefined;
  const message = error instanceof Error ? error.message : String(error);
  return new DelegationControlError(
    original?.code ?? "INTERNAL_ERROR",
    `${message}; worktree/branch may remain at ${worktree.path} (${worktree.branch})`,
    { ...original?.details, worktree, worktreeRetained: true },
  );
}

async function checkoutWorktreeInExistingRepo(
  root: string,
  input: {
    branch: string;
    base?: string | undefined;
    autoInitGit?: boolean | undefined;
    environment?: NodeJS.ProcessEnv | undefined;
  },
  options: { onWorktreePlanned?: (worktree: DelegationWorktree) => Promise<void> | void },
): Promise<DelegationWorktree> {
  await assertCleanGitState(root);
  const branches = await git(root, ["for-each-ref", "--format=%(refname)", "refs/heads/"]);
  if (branches.split("\n").includes(`refs/heads/${input.branch}`))
    throw invalid(`Git branch already exists: ${input.branch}`);

  // The first entry is the main working tree, even when cwd is a linked worktree.
  const listed = await git(root, ["worktree", "list", "--porcelain", "-z"]);
  const main = listed.split("\0")[0]?.slice("worktree ".length);
  if (!main || !path.isAbsolute(main)) throw invalid("Cannot determine the main Git worktree");
  if (
    (await isWorktreeContainerDirectory(root, input.environment)) ||
    (await isWorktreeContainerDirectory(main, input.environment))
  ) {
    throw invalid(
      `Refusing to create a nested worktree from worktree container directory: ${root}`,
    );
  }
  const {
    parent,
    path: targetPath,
    hiddenRoot,
  } = await delegationWorktreeTarget(main, input.branch, input.environment, {
    verifyWrite: true,
  });
  if (await exists(targetPath)) throw invalid(`Worktree directory already exists: ${targetPath}`);
  if (input.autoInitGit && input.base === undefined && !(await tryResolveCommit(root, "HEAD"))) {
    // Preflight parent writability before writing an initial root commit into an unborn repository.
    await preflightWorktreeTarget(parent, targetPath);
  }

  const base = await resolveWorktreeBase(root, {
    base: input.base,
    autoInitGit: input.autoInitGit,
    environment: input.environment,
  });
  const worktree = { path: targetPath, branch: input.branch, base };
  // Persist/record the resolved plan BEFORE mutating the filesystem or Git refs.
  await options.onWorktreePlanned?.(worktree);
  const hiddenRootExisted = hiddenRoot ? await exists(hiddenRoot) : true;
  await mkdir(parent, { recursive: true });
  if (hiddenRoot && !hiddenRootExisted) {
    await markDirectoryHiddenOnWindows(hiddenRoot);
  }
  // Reserve the path exclusively before touching refs; never reuse an existing directory.
  try {
    await mkdir(worktree.path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw invalid(`Worktree directory already exists: ${worktree.path}`);
    throw error;
  }
  const hooksPath = disabledHooksPath(root);
  let branchCreated = false;
  try {
    await git(root, ["-c", `core.hooksPath=${hooksPath}`, "branch", "--", input.branch, base]);
    branchCreated = true;
    await git(root, [
      "-c",
      `core.hooksPath=${hooksPath}`,
      "worktree",
      "add",
      "--",
      worktree.path,
      input.branch,
    ]);
    return worktree;
  } catch (error) {
    if (branchCreated) {
      // A failed/timed-out checkout can leave files or registration; preserve and report them.
      throw retainedError(error, worktree);
    }
    const removed = await rmdir(worktree.path).then(
      () => true,
      () => false,
    );
    const refs = await git(root, ["for-each-ref", "--format=%(refname)", "refs/heads/"]).catch(
      () => undefined,
    );
    if (removed && refs !== undefined && !refs.split("\n").includes(`refs/heads/${input.branch}`)) {
      throw invalid(
        `Cannot create worktree branch '${input.branch}': ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    throw retainedError(error, worktree);
  }
}

async function createWorktreeWithAutoInit(
  input: {
    cwd: string;
    branch: string;
    ceilingDirectory?: string | undefined;
    environment?: NodeJS.ProcessEnv | undefined;
  },
  options: { onWorktreePlanned?: (worktree: DelegationWorktree) => Promise<void> | void },
): Promise<DelegationWorktree> {
  let directoryStat;
  try {
    directoryStat = await stat(input.cwd);
  } catch {
    throw invalid(`--worktree cwd is not an existing directory: ${input.cwd}`);
  }
  if (!directoryStat.isDirectory()) {
    throw invalid(`--worktree cwd is not an existing directory: ${input.cwd}`);
  }

  const resolvedCwd = path.resolve(input.cwd);
  const realCwd = await realpath(input.cwd).catch(() => resolvedCwd);
  if (await isWorktreeContainerDirectory(resolvedCwd, input.environment)) {
    throw invalid(
      `Refusing to auto-initialize Git or create a nested worktree in worktree container directory: ${input.cwd}`,
    );
  }
  const outcome = await withAutoInitLock(realCwd, async () => {
    const env = await buildGitEnv(input.ceilingDirectory);
    try {
      const existingRoot = await git(realCwd, ["rev-parse", "--show-toplevel"], { env });
      return { kind: "existing" as const, root: existingRoot };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw invalid(`Git is not available to initialize worktree repository: ${input.cwd}`);
      }
      const acrossRaw =
        env !== undefined
          ? env.GIT_DISCOVERY_ACROSS_FILESYSTEM
          : process.env.GIT_DISCOVERY_ACROSS_FILESYSTEM;
      if (parseGitMaybeBool(acrossRaw) === undefined) {
        throw invalid(`Invalid GIT_DISCOVERY_ACROSS_FILESYSTEM value: ${acrossRaw}`);
      }
      if (await isProtectedAutoInitDirectory(resolvedCwd, input.environment)) {
        throw invalid(`Refusing to auto-initialize Git in protected directory: ${input.cwd}`);
      }
      const isBare = await git(realCwd, ["rev-parse", "--is-bare-repository"], { env }).catch(
        () => "",
      );
      if (isBare === "true") {
        throw invalid(`--worktree cwd is not a Git working tree: ${input.cwd}`);
      }
      const insideGitDir = await git(realCwd, ["rev-parse", "--is-inside-git-dir"], { env }).catch(
        () => "",
      );
      if (insideGitDir === "true") {
        throw invalid(`--worktree cwd is not a Git working tree: ${input.cwd}`);
      }
      const brokenGitRoot = await findEnclosingDotGit(realCwd, env);
      if (brokenGitRoot) {
        throw invalid(`Existing .git in ${brokenGitRoot} is not a valid Git working tree`);
      }

      // Preflight cwd, worktrees parent writability, and target path BEFORE writing `.git`.
      await assertWritableDirectory(realCwd, "--worktree cwd");
      const {
        root: worktreesRoot,
        parent,
        path: targetPath,
        hiddenRoot,
      } = await delegationWorktreeTarget(realCwd, input.branch, input.environment, {
        verifyWrite: true,
      });
      await preflightWorktreeTarget(parent, targetPath);

      const dotGitPath = path.join(realCwd, ".git");
      const hiddenRootExisted = hiddenRoot ? await exists(hiddenRoot) : true;
      const rootExisted = await exists(worktreesRoot);
      const parentExisted = await exists(parent);
      let createdDotGit = false;
      let createdParent = false;
      let createdWorktreeDir = false;
      let plannedWorktree: DelegationWorktree | undefined;

      try {
        createdDotGit = true;
        await git(realCwd, ["-c", "init.templateDir=", "init", "--template="], { env });
        const root = await git(realCwd, ["rev-parse", "--show-toplevel"], { env });
        const base = await createEmptyRootCommit(root);
        const worktree: DelegationWorktree = { path: targetPath, branch: input.branch, base };
        plannedWorktree = worktree;
        await options.onWorktreePlanned?.(worktree);
        if (!parentExisted) {
          await mkdir(parent, { recursive: true });
          createdParent = true;
          if (hiddenRoot && !hiddenRootExisted) {
            await markDirectoryHiddenOnWindows(hiddenRoot);
          }
        }
        try {
          await mkdir(worktree.path);
          createdWorktreeDir = true;
        } catch (mkdirError) {
          if ((mkdirError as NodeJS.ErrnoException).code === "EEXIST") {
            throw invalid(`Worktree directory already exists: ${worktree.path}`);
          }
          throw mkdirError;
        }
        const hooksPath = disabledHooksPath(root);
        await git(root, ["-c", `core.hooksPath=${hooksPath}`, "branch", "--", input.branch, base]);
        await git(root, [
          "-c",
          `core.hooksPath=${hooksPath}`,
          "worktree",
          "add",
          "--",
          worktree.path,
          input.branch,
        ]);
        return { kind: "created" as const, worktree };
      } catch (initOrCheckoutError) {
        // Roll back the freshly created `.git` and partial worktree directory while holding the lock.
        const wtCleaned = createdWorktreeDir
          ? await rm(targetPath, { recursive: true, force: true }).then(
              () => true,
              () => false,
            )
          : true;
        if (createdParent) {
          await rmdir(parent).catch(() => undefined);
          if (!rootExisted) {
            await rmdir(worktreesRoot).catch(() => undefined);
          }
          if (hiddenRoot && hiddenRoot !== worktreesRoot && !hiddenRootExisted) {
            await rmdir(hiddenRoot).catch(() => undefined);
          }
        }
        const gitCleaned = createdDotGit
          ? await rm(dotGitPath, { recursive: true, force: true }).then(
              async () => !(await exists(dotGitPath).catch(() => true)),
              () => false,
            )
          : true;
        if (!wtCleaned || !gitCleaned) {
          if (plannedWorktree) throw retainedError(initOrCheckoutError, plannedWorktree);
        }
        if (initOrCheckoutError instanceof DelegationControlError) throw initOrCheckoutError;
        throw invalid(
          `Cannot prepare auto-initialized Git worktree at ${input.cwd}: ${initOrCheckoutError instanceof Error ? initOrCheckoutError.message : String(initOrCheckoutError)}`,
        );
      }
    }
  });

  if (outcome.kind === "created") return outcome.worktree;
  return checkoutWorktreeInExistingRepo(
    outcome.root,
    { branch: input.branch, autoInitGit: true, environment: input.environment },
    options,
  );
}

async function createWorktree(
  input: {
    cwd: string;
    branch: string;
    base?: string | undefined;
    autoInitGit?: boolean | undefined;
    ceilingDirectory?: string | undefined;
    environment?: NodeJS.ProcessEnv | undefined;
  },
  options: {
    onWorktreePlanned?: (worktree: DelegationWorktree) => Promise<void> | void;
  } = {},
): Promise<DelegationWorktree> {
  // Validate the literal ref before touching the repository: --branch would expand checkout shorthand such as @{-1}.
  if (input.branch.startsWith("-") || input.branch === "HEAD")
    throw invalid(`Invalid worktree branch: ${input.branch}`);
  try {
    await git(input.cwd, ["check-ref-format", `refs/heads/${input.branch}`]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw invalid(`Git is not available to prepare worktree: ${input.cwd}`);
    }
    // Re-check directory existence when cwd itself is missing so callers get a clear cwd error.
    const cwdIsDir = await stat(input.cwd).then(
      (info) => info.isDirectory(),
      () => false,
    );
    if (!cwdIsDir) {
      throw invalid(
        input.autoInitGit
          ? `--worktree cwd is not an existing directory: ${input.cwd}`
          : `--worktree cwd is not a Git working tree: ${input.cwd}`,
      );
    }
    throw invalid(`Invalid worktree branch: ${input.branch}`);
  }

  const autoInit = input.autoInitGit === true && input.base === undefined;
  if (autoInit) {
    return createWorktreeWithAutoInit(
      {
        cwd: input.cwd,
        branch: input.branch,
        ceilingDirectory: input.ceilingDirectory,
        environment: input.environment,
      },
      options,
    );
  }
  if (await isWorktreeContainerDirectory(input.cwd, input.environment)) {
    throw invalid(
      `Refusing to create a nested worktree from worktree container directory: ${input.cwd}`,
    );
  }
  const root = await checkRepository(input.cwd);
  return checkoutWorktreeInExistingRepo(
    root,
    {
      branch: input.branch,
      base: input.base,
      autoInitGit: false,
      environment: input.environment,
    },
    options,
  );
}

/** Generate a clean, valid Git branch name for an automatically named single-chat worktree. */
export function generateWorktreeBranchName(
  promptHint?: string,
  options?: { readonly flat?: boolean },
): string {
  const cleaned = (promptHint ?? "")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 28)
    .replace(/-+$/gu, "");
  const suffix = randomBytes(3).toString("hex");
  if (options?.flat) {
    return cleaned ? `codex-wt-${cleaned}-${suffix}` : `codex-wt-${suffix}`;
  }
  return cleaned ? `codex/${cleaned}-${suffix}` : `codex/wt-${suffix}`;
}

/**
 * Read-only inspection of a directory for single-chat Git worktree eligibility and current checkout metadata.
 */
export async function inspectWorktreeDirectory(
  cwd: string,
  options?: {
    ceilingDirectory?: string | undefined;
    environment?: NodeJS.ProcessEnv | undefined;
  },
): Promise<WorktreeInspectResult> {
  if (!path.isAbsolute(cwd)) {
    return {
      isGitRepo: false,
      hasCommits: false,
      hasHeadCommit: false,
      autoInitGitSupported: false,
      isLinkedWorktree: false,
      isManagedWorktree: false,
    };
  }
  const [inspection, autoInitGitSupported] = await Promise.all([
    inspectGitWorkingTree(cwd, { ceilingDirectory: options?.ceilingDirectory }),
    canAutoInitGitDirectory(cwd, {
      ceilingDirectory: options?.ceilingDirectory,
      environment: options?.environment,
    }),
  ]);
  if (!inspection.isGitRepo) {
    return {
      isGitRepo: false,
      hasCommits: false,
      hasHeadCommit: false,
      autoInitGitSupported,
      isLinkedWorktree: false,
      isManagedWorktree: false,
    };
  }
  const env = await buildGitEnv(options?.ceilingDirectory, options?.environment);
  const [topLevelRaw, gitDirsRaw, symrefRaw, headShaRaw, worktreeListRaw] = await Promise.all([
    runGit(cwd, ["rev-parse", "--show-toplevel"], {
      timeoutMs: 3_000,
      maxBuffer: 65_536,
      env,
    }).catch(() => ""),
    runGit(cwd, ["rev-parse", "--git-dir", "--git-common-dir"], {
      timeoutMs: 3_000,
      maxBuffer: 65_536,
      env,
    }).catch(() => ""),
    runGit(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"], {
      timeoutMs: 3_000,
      maxBuffer: 65_536,
      env,
    }).catch(() => ""),
    inspection.hasHeadCommit
      ? runGit(cwd, ["rev-parse", "--verify", "--quiet", "--short", "HEAD"], {
          timeoutMs: 3_000,
          maxBuffer: 65_536,
          env,
        }).catch(() => "")
      : Promise.resolve(""),
    runGit(cwd, ["worktree", "list", "--porcelain", "-z"], {
      timeoutMs: 3_000,
      maxBuffer: 262_144,
      env,
    }).catch(() => ""),
  ]);

  const worktreeRoot = topLevelRaw
    ? await resolveRealPathBestEffort(topLevelRaw)
    : await resolveRealPathBestEffort(cwd);
  const [gitDirRaw, commonDirRaw] = gitDirsRaw.split(/\r?\n/u);
  let isLinkedWorktree = false;
  if (gitDirRaw && commonDirRaw) {
    const resolvedGitDir = await resolveRealPathBestEffort(path.resolve(cwd, gitDirRaw));
    const resolvedCommonDir = await resolveRealPathBestEffort(path.resolve(cwd, commonDirRaw));
    isLinkedWorktree = normalizePathKey(resolvedGitDir) !== normalizePathKey(resolvedCommonDir);
  }
  const isManagedWorktree = isLinkedWorktree
    ? await isManagedWorktreeCheckout(worktreeRoot, options?.environment)
    : false;
  const firstWorktreeEntry = worktreeListRaw.split("\0")[0];
  const rawMain =
    firstWorktreeEntry && firstWorktreeEntry.startsWith("worktree ")
      ? firstWorktreeEntry.slice("worktree ".length)
      : undefined;
  const mainRepoRoot =
    rawMain && path.isAbsolute(rawMain) ? await resolveRealPathBestEffort(rawMain) : worktreeRoot;
  const branch = symrefRaw || undefined;
  const headSha = headShaRaw || undefined;
  const detached = inspection.hasHeadCommit && branch === undefined;

  return {
    isGitRepo: true,
    hasCommits: inspection.hasCommits,
    hasHeadCommit: inspection.hasHeadCommit,
    autoInitGitSupported,
    isLinkedWorktree,
    isManagedWorktree,
    ...(branch ? { branch } : {}),
    ...(inspection.hasHeadCommit ? { detached } : {}),
    ...(headSha ? { headSha } : {}),
    ...(mainRepoRoot ? { mainRepoRoot } : {}),
    ...(worktreeRoot ? { worktreeRoot } : {}),
  };
}

/**
 * Create a managed Git worktree using CodexHost's shared worktree directory and auto-init rules.
 * When `branch` is omitted, generates a collision-resistant branch name from `promptHint`.
 */
export async function createManagedWorktree(input: {
  cwd: string;
  branch?: string | undefined;
  base?: string | undefined;
  autoInitGit?: boolean | undefined;
  promptHint?: string | undefined;
  ceilingDirectory?: string | undefined;
  environment?: NodeJS.ProcessEnv | undefined;
}): Promise<WorktreeCreateResult> {
  if (typeof input.cwd !== "string" || !path.isAbsolute(input.cwd)) {
    throw invalid("--worktree requires an absolute cwd");
  }
  const explicitBranch = input.branch?.trim() || undefined;
  const base = input.base?.trim() || undefined;
  if (input.base !== undefined && !base) {
    throw invalid("base must be a non-empty ref");
  }
  const autoInitGit = base === undefined ? (input.autoInitGit ?? true) : false;
  const maxAttempts = explicitBranch ? 1 : 4;
  let created: DelegationWorktree | undefined;
  let useFlatAutoBranch = false;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const branch =
      explicitBranch ?? generateWorktreeBranchName(input.promptHint, { flat: useFlatAutoBranch });
    try {
      created = await createWorktree({
        cwd: path.resolve(input.cwd),
        branch,
        ...(base ? { base } : {}),
        autoInitGit,
        ceilingDirectory: input.ceilingDirectory,
        environment: input.environment,
      });
      break;
    } catch (error) {
      if (
        !explicitBranch &&
        attempt + 1 < maxAttempts &&
        error instanceof DelegationControlError &&
        error.code === "INVALID_ARGUMENT"
      ) {
        if (
          !useFlatAutoBranch &&
          error.message.startsWith("Cannot create worktree branch 'codex/")
        ) {
          // Local `codex` branch occupies the `refs/heads/codex` namespace; fall back to a flat name.
          useFlatAutoBranch = true;
          continue;
        }
        if (
          error.message.startsWith("Git branch already exists:") ||
          error.message.startsWith("Worktree directory already exists:")
        ) {
          continue;
        }
      }
      throw error;
    }
  }
  if (!created) {
    throw invalid("Could not allocate a unique worktree branch");
  }
  const listedEnv = await buildGitEnv(input.ceilingDirectory, input.environment);
  const listed = await runGit(created.path, ["worktree", "list", "--porcelain", "-z"], {
    timeoutMs: 3_000,
    maxBuffer: 262_144,
    env: listedEnv,
  }).catch(() => "");
  const firstEntry = listed.split("\0")[0];
  const rawMain =
    firstEntry && firstEntry.startsWith("worktree ") ? firstEntry.slice("worktree ".length) : "";
  const mainRepoRoot =
    rawMain && path.isAbsolute(rawMain)
      ? await resolveRealPathBestEffort(rawMain)
      : await resolveRealPathBestEffort(path.resolve(input.cwd));
  return {
    path: created.path,
    branch: created.branch,
    base: created.base,
    mainRepoRoot,
  };
}

/** Shared CLI/Host filesystem preparation; callers must resolve their own source cwd. */
export async function startWithDelegationWorktree<T>(
  input: {
    cwd?: string | undefined;
    branch?: string | undefined;
    base?: string | undefined;
    autoInitGit?: boolean | undefined;
    ceilingDirectory?: string | undefined;
    environment?: NodeJS.ProcessEnv | undefined;
  },
  start: (cwd: string | undefined) => Promise<T>,
  options: {
    onWorktreePlanned?: (worktree: DelegationWorktree) => Promise<void> | void;
    onWorktreeCreated?: (worktree: DelegationWorktree) => Promise<void> | void;
  } = {},
): Promise<T | (T & { worktree: DelegationWorktree })> {
  if (input.branch === undefined) {
    if (input.base !== undefined) throw invalid("--base requires --worktree");
    return start(input.cwd);
  }
  if (typeof input.branch !== "string" || !input.branch.trim())
    throw invalid("worktree must be a non-empty branch name");
  if (input.base !== undefined && (typeof input.base !== "string" || !input.base.trim()))
    throw invalid("base must be a non-empty ref");
  if (typeof input.cwd !== "string" || !path.isAbsolute(input.cwd))
    throw invalid("--worktree requires an absolute cwd");
  const worktree = await createWorktree(
    {
      cwd: path.resolve(input.cwd),
      branch: input.branch,
      base: input.base,
      autoInitGit: input.autoInitGit,
      ceilingDirectory: input.ceilingDirectory,
      environment: input.environment,
    },
    options.onWorktreePlanned ? { onWorktreePlanned: options.onWorktreePlanned } : {},
  );
  try {
    await options.onWorktreeCreated?.(worktree);
    const result = await start(worktree.path);
    if (!result || typeof result !== "object" || Array.isArray(result))
      throw new DelegationControlError("INTERNAL_ERROR", "Invalid delegation start response");
    return { ...result, worktree };
  } catch (error) {
    // A failed response does not prove that the Thread never started.
    throw retainedError(error, worktree);
  }
}
