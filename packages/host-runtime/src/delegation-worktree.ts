import { execFile } from "node:child_process";
import { lstat, mkdir, realpath, rmdir, stat } from "node:fs/promises";
import path from "node:path";

import { DelegationControlError } from "./delegation-types.js";

const INITIAL_WORKTREE_COMMIT_MESSAGE = "chore: initial empty commit for worktree";
const autoInitLocks = new Map<string, Promise<unknown>>();
/** Repository-targeting Git variables that would override `-C <cwd>` if inherited from the host env. */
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
    if (value !== undefined && !GIT_REPO_ENV_VARS.has(key.toUpperCase())) {
      sanitized[key] = value;
    }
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
export async function inspectGitWorkingTree(cwd: string): Promise<GitWorkingTreeInspection> {
  if (!path.isAbsolute(cwd)) return { isGitRepo: false, hasCommits: false, hasHeadCommit: false };
  try {
    const inside = await runGit(cwd, ["rev-parse", "--is-inside-work-tree"], {
      timeoutMs: 3_000,
      maxBuffer: 65_536,
    });
    if (inside !== "true") return { isGitRepo: false, hasCommits: false, hasHeadCommit: false };
  } catch {
    return { isGitRepo: false, hasCommits: false, hasHeadCommit: false };
  }
  try {
    await runGit(cwd, ["rev-parse", "--verify", "--end-of-options", "HEAD^{commit}"], {
      timeoutMs: 3_000,
      maxBuffer: 65_536,
    });
    return { isGitRepo: true, hasCommits: true, hasHeadCommit: true };
  } catch {
    // Distinguish a completely empty unborn repository from an existing-history repo on an orphan/unresolvable HEAD.
    const headRef = await runGit(cwd, ["symbolic-ref", "-q", "HEAD"], {
      timeoutMs: 3_000,
      maxBuffer: 65_536,
    }).catch(() => "");
    const existingCommit = await runGit(cwd, ["rev-list", "--all", "--max-count=1"], {
      timeoutMs: 3_000,
      maxBuffer: 65_536,
    }).catch(() => "unavailable");
    const isEmptyUnbornRepo = headRef.startsWith("refs/heads/") && existingCommit === "";
    return {
      isGitRepo: true,
      hasCommits: !isEmptyUnbornRepo,
      hasHeadCommit: false,
    };
  }
}

/** Fast read-only check whether an absolute directory resides inside a Git working tree. */
export async function isGitWorkingTree(cwd: string): Promise<boolean> {
  return (await inspectGitWorkingTree(cwd)).isGitRepo;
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

function normalizePathKey(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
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

async function buildGitEnv(ceilingDirectory?: string): Promise<NodeJS.ProcessEnv | undefined> {
  if (!ceilingDirectory) return undefined;
  const resolved = await realpath(ceilingDirectory).catch(() => path.resolve(ceilingDirectory));
  const sanitized = buildSanitizedGitEnv(process.env);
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

async function ensureWorktreeRepository(
  cwd: string,
  options: { autoInitGit?: boolean | undefined; ceilingDirectory?: string | undefined },
): Promise<string> {
  if (!options.autoInitGit) return checkRepository(cwd);

  let directoryStat;
  try {
    directoryStat = await stat(cwd);
  } catch {
    throw invalid(`--worktree cwd is not an existing directory: ${cwd}`);
  }
  if (!directoryStat.isDirectory()) {
    throw invalid(`--worktree cwd is not an existing directory: ${cwd}`);
  }

  const root = await withAutoInitLock(cwd, async () => {
    const env = await buildGitEnv(options.ceilingDirectory);
    try {
      return await git(cwd, ["rev-parse", "--show-toplevel"], { env });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw invalid(`Git is not available to initialize worktree repository: ${cwd}`);
      }
      const acrossRaw =
        env !== undefined
          ? env.GIT_DISCOVERY_ACROSS_FILESYSTEM
          : process.env.GIT_DISCOVERY_ACROSS_FILESYSTEM;
      if (parseGitMaybeBool(acrossRaw) === undefined) {
        throw invalid(`Invalid GIT_DISCOVERY_ACROSS_FILESYSTEM value: ${acrossRaw}`);
      }
      const isBare = await git(cwd, ["rev-parse", "--is-bare-repository"], { env }).catch(() => "");
      if (isBare === "true") {
        throw invalid(`--worktree cwd is not a Git working tree: ${cwd}`);
      }
      const brokenGitRoot = await findEnclosingDotGit(cwd, env);
      if (brokenGitRoot) {
        throw invalid(`Existing .git in ${brokenGitRoot} is not a valid Git working tree`);
      }
      try {
        await git(cwd, ["init"], { env });
        return await git(cwd, ["rev-parse", "--show-toplevel"], { env });
      } catch (initError) {
        throw invalid(
          `Cannot initialize Git repository at ${cwd}: ${initError instanceof Error ? initError.message : String(initError)}`,
        );
      }
    }
  });
  await assertCleanGitState(root);
  return root;
}

async function tryResolveCommit(root: string, ref: string): Promise<string | undefined> {
  try {
    return await git(root, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]);
  } catch {
    return undefined;
  }
}

async function resolveWorktreeBase(
  root: string,
  input: { base?: string | undefined; autoInitGit?: boolean | undefined },
): Promise<string> {
  const ref = input.base ?? "HEAD";
  const resolved = await tryResolveCommit(root, ref);
  if (resolved) return resolved;
  if (!input.autoInitGit || input.base !== undefined) {
    throw invalid(`Cannot resolve worktree base to a commit: ${ref}`);
  }

  return withAutoInitLock(root, async () => {
    const rechecked = await tryResolveCommit(root, "HEAD");
    if (rechecked) return rechecked;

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
      throw invalid(
        `Cannot create initial Git commit for worktree: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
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

async function createWorktree(
  input: {
    cwd: string;
    branch: string;
    base?: string | undefined;
    autoInitGit?: boolean | undefined;
    ceilingDirectory?: string | undefined;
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
  const root = await ensureWorktreeRepository(input.cwd, {
    autoInitGit: autoInit,
    ceilingDirectory: input.ceilingDirectory,
  });
  const branches = await git(root, ["for-each-ref", "--format=%(refname)", "refs/heads/"]);
  if (branches.split("\n").includes(`refs/heads/${input.branch}`))
    throw invalid(`Git branch already exists: ${input.branch}`);

  const base = await resolveWorktreeBase(root, {
    base: input.base,
    autoInitGit: autoInit,
  });
  // The first entry is the main working tree, even when cwd is a linked worktree.
  const listed = await git(root, ["worktree", "list", "--porcelain", "-z"]);
  const main = listed.split("\0")[0]?.slice("worktree ".length);
  if (!main || !path.isAbsolute(main)) throw invalid("Cannot determine the main Git worktree");
  const directory = input.branch.replace(/[^a-zA-Z0-9._-]/gu, "-");
  const parent = path.join(path.dirname(main), `${path.basename(main)}.worktrees`);
  const worktree = { path: path.join(parent, directory), branch: input.branch, base };
  if (await exists(worktree.path))
    throw invalid(`Worktree directory already exists: ${worktree.path}`);
  // Persist/record the resolved plan BEFORE mutating the filesystem or Git refs.
  await options.onWorktreePlanned?.(worktree);
  await mkdir(parent, { recursive: true });
  // Reserve the path exclusively before touching refs; never reuse an existing directory.
  try {
    await mkdir(worktree.path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw invalid(`Worktree directory already exists: ${worktree.path}`);
    throw error;
  }
  let branchCreated = false;
  try {
    await git(root, ["branch", "--", input.branch, base]);
    branchCreated = true;
    // A linked checkout's .git is a file, so this hooks directory cannot exist.
    await git(root, [
      "-c",
      `core.hooksPath=${path.join(worktree.path, ".git", "hooks")}`,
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

/** Shared CLI/Host filesystem preparation; callers must resolve their own source cwd. */
export async function startWithDelegationWorktree<T>(
  input: {
    cwd?: string | undefined;
    branch?: string | undefined;
    base?: string | undefined;
    autoInitGit?: boolean | undefined;
    ceilingDirectory?: string | undefined;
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
