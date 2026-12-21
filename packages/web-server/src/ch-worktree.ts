/** Fast, spawn-free linked Git worktree metadata reader for local session summaries. */
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import type { SessionWorktreeInfo } from "@codexhost/shared-contracts";

const MAX_GITFILE_BYTES = 4_096;
const MAX_HEAD_BYTES = 1_024;
const MAX_ANCESTOR_DEPTH = 16;
const CACHE_TTL_MS = 3_000;
const MAX_CACHE_ENTRIES = 256;

const CODEXHOST_WORKTREES_DIR_ENV = "CODEXHOST_WORKTREES_DIR";
const CODEXHOST_DATA_DIR_ENV = "CODEXHOST_DATA_DIR";
const FALLBACK_MANAGED_WORKTREES_DIR = ".codexhost-worktrees";

interface CacheEntry {
  readonly expiresAt: number;
  readonly value: SessionWorktreeInfo | null;
}

const cache = new Map<string, CacheEntry>();

function normalizeKey(p: string): string {
  const resolved = resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isWithinDirectory(candidateKey: string, rootKey: string): boolean {
  const rel = relative(rootKey, candidateKey);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
  return rel.split(sep).filter(Boolean).length >= 2;
}

function isManagedWorktreePath(
  worktreeRoot: string,
  environment: NodeJS.ProcessEnv = process.env,
): boolean {
  const key = normalizeKey(worktreeRoot);
  const explicit = environment[CODEXHOST_WORKTREES_DIR_ENV];
  if (explicit && isWithinDirectory(key, normalizeKey(explicit))) return true;
  const dataDir = environment[CODEXHOST_DATA_DIR_ENV] || join(homedir(), ".codexhost");
  if (isWithinDirectory(key, normalizeKey(join(dataDir, "worktrees")))) return true;
  const parsed = parse(worktreeRoot);
  const remainder = worktreeRoot.slice(parsed.root.length);
  const segments = remainder
    .split(process.platform === "win32" ? /[\\/]+/u : /\/+/u)
    .filter(Boolean)
    .map((segment) => segment.toLowerCase());
  for (let i = 0; i < segments.length; i += 1) {
    if (segments[i] === FALLBACK_MANAGED_WORKTREES_DIR && segments.length - i >= 3) return true;
    if (segments[i] === ".codexhost" && segments[i + 1] === "worktrees" && segments.length - i >= 4)
      return true;
  }
  return false;
}

function readSmallFileSync(filePath: string, maxBytes: number): string | undefined {
  try {
    const info = lstatSync(filePath);
    if (!info.isFile() || info.size === 0 || info.size > maxBytes) return undefined;
    return readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

function safeRealpathSync(filePath: string, fallback: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    return fallback;
  }
}

function inspectLinkedWorktreeFsSync(
  cwd: string,
  environment: NodeJS.ProcessEnv = process.env,
): SessionWorktreeInfo | null {
  if (!cwd || !isAbsolute(cwd)) return null;
  let current = safeRealpathSync(cwd, resolve(cwd));
  let dotGitFile: string | undefined;
  let worktreeRoot: string | undefined;

  for (let depth = 0; depth <= MAX_ANCESTOR_DEPTH; depth += 1) {
    const candidate = join(current, ".git");
    let info;
    try {
      info = lstatSync(candidate);
    } catch {
      info = undefined;
    }
    if (info) {
      if (info.isDirectory()) return null;
      if (info.isFile()) {
        dotGitFile = candidate;
        worktreeRoot = current;
      }
      break;
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }

  if (!dotGitFile || !worktreeRoot) return null;
  const gitfileRaw = readSmallFileSync(dotGitFile, MAX_GITFILE_BYTES);
  if (!gitfileRaw) return null;
  const gitdirMatch = gitfileRaw.match(/^gitdir:[ \t]*([^\r\n]+)/u);
  const rawGitDir = gitdirMatch?.[1]?.trim();
  if (!rawGitDir) return null;
  const resolvedGitDir = resolve(worktreeRoot, rawGitDir);

  const modulesPattern =
    process.platform === "win32" ? /[\\/]\.git[\\/]modules[\\/]/iu : /\/\.git\/modules\//iu;
  if (modulesPattern.test(resolvedGitDir)) return null;

  const commondirRaw = readSmallFileSync(join(resolvedGitDir, "commondir"), MAX_GITFILE_BYTES);
  const commondirLine = commondirRaw?.split(/\r?\n/u, 1)[0]?.trim();
  if (!commondirLine) return null;
  const commonGitDir = resolve(resolvedGitDir, commondirLine);
  try {
    if (!statSync(commonGitDir).isDirectory()) return null;
  } catch {
    return null;
  }

  const canonicalCommon = safeRealpathSync(commonGitDir, commonGitDir);
  const mainRepoRoot =
    basename(canonicalCommon).toLowerCase() === ".git" ? dirname(canonicalCommon) : undefined;

  const headRaw = readSmallFileSync(join(resolvedGitDir, "HEAD"), MAX_HEAD_BYTES);
  const headLine = headRaw?.split(/\r?\n/u, 1)[0]?.trim() ?? "";
  let branch: string | undefined;
  let detached: boolean | undefined;
  let headSha: string | undefined;
  if (headLine.startsWith("ref:")) {
    const ref = headLine.slice(4).trim();
    if (ref.startsWith("refs/heads/")) {
      branch = ref.slice("refs/heads/".length);
      detached = false;
    }
  } else if (/^[0-9a-f]{7,64}$/iu.test(headLine)) {
    detached = true;
    headSha = headLine.slice(0, 7);
  }

  return {
    path: worktreeRoot,
    ...(branch ? { branch } : {}),
    ...(detached === undefined ? {} : { detached }),
    ...(headSha ? { headSha } : {}),
    ...(mainRepoRoot ? { mainRepoRoot } : {}),
    managed: isManagedWorktreePath(worktreeRoot, environment),
  };
}

/**
 * Synchronously inspect whether `cwd` resides inside a linked Git worktree using cached
 * filesystem reads without spawning `git` or yielding to the event loop.
 */
export function readSessionWorktreeInfoSync(
  cwd: string | undefined,
  environment: NodeJS.ProcessEnv = process.env,
): SessionWorktreeInfo | null {
  if (!cwd || !isAbsolute(cwd)) return null;
  const key = normalizeKey(cwd);
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && hit.expiresAt > now) {
    return hit.value;
  }
  const value = inspectLinkedWorktreeFsSync(cwd, environment);
  cache.delete(key);
  if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, value });
  return value;
}

/**
 * Inspect whether `cwd` resides inside a linked Git worktree using fast cached filesystem reads.
 * Returns `null` for ordinary repositories and non-Git directories without spawning `git`.
 */
export async function readSessionWorktreeInfo(
  cwd: string | undefined,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<SessionWorktreeInfo | null> {
  return readSessionWorktreeInfoSync(cwd, environment);
}

export function invalidateSessionWorktreeCache(cwd?: string): void {
  if (!cwd) {
    cache.clear();
    return;
  }
  cache.delete(normalizeKey(cwd));
}
