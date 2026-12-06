import { createHash } from "node:crypto";
import type { Dir } from "node:fs";
import { lstat, opendir, readFile, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { codexhostDataDirectory } from "./external-clients.js";

const MANAGED_WORKTREES_DIR_NAME = "worktrees";
const REPO_BUCKET_HASH_LENGTH = 12;
const MAX_REPO_SLUG_LENGTH = 48;
const MAX_GITFILE_BYTES = 4096;

export interface DelegationWorktreeTarget {
  /** Managed root directory (e.g. `~/.codexhost/worktrees`). */
  root: string;
  /** Per-repository bucket directory under `root` (e.g. `~/.codexhost/worktrees/app-a1b2c3d4e5f6`). */
  parent: string;
  /** Final checkout directory for the new branch. */
  path: string;
}

export function normalizePathKey(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Resolve symlinks on `target` even when one or more trailing path segments do not exist yet,
 * so macOS `/var -> /private/var` or `/tmp -> /private/tmp` aliases still compare identically.
 */
export async function resolveRealPathBestEffort(target: string): Promise<string> {
  const resolved = path.resolve(target);
  const direct = await realpath(resolved).catch(() => undefined);
  if (direct) return direct;
  const tail: string[] = [];
  let current = resolved;
  for (;;) {
    const parent = path.dirname(current);
    if (parent === current) return resolved;
    tail.push(path.basename(current));
    current = parent;
    const realAncestor = await realpath(current).catch(() => undefined);
    if (realAncestor) {
      return path.join(realAncestor, ...tail.reverse());
    }
  }
}

async function pathKeyVariants(target: string): Promise<Set<string>> {
  const keys = new Set<string>([normalizePathKey(target)]);
  const real = await resolveRealPathBestEffort(target);
  keys.add(normalizePathKey(real));
  return keys;
}

/** Root directory for CodexHost-managed Git worktrees (`<codexhost-data-dir>/worktrees`). */
export function managedWorktreesRoot(environment: NodeJS.ProcessEnv = process.env): string {
  return path.join(codexhostDataDirectory(environment), MANAGED_WORKTREES_DIR_NAME);
}

function sanitizeRepoSlug(rawName: string): string {
  const sanitized = rawName
    .replace(/[^a-zA-Z0-9._-]+/gu, "-")
    .replace(/^[.-]+|[.-]+$/gu, "")
    .slice(0, MAX_REPO_SLUG_LENGTH)
    .replace(/[.-]+$/gu, "");
  return sanitized.length > 0 ? sanitized : "repo";
}

function repoWorktreeBucketName(canonicalMain: string): string {
  const slug = sanitizeRepoSlug(path.basename(canonicalMain));
  const hash = createHash("sha256")
    .update(normalizePathKey(canonicalMain), "utf8")
    .digest("hex")
    .slice(0, REPO_BUCKET_HASH_LENGTH);
  return `${slug}-${hash}`;
}

/**
 * Compute the deterministic managed worktree path for `(main, branch)`:
 * `<codexhost-data-dir>/worktrees/<repoSlug>-<12-char-sha256>/<sanitized-branch>`.
 */
export async function delegationWorktreeTarget(
  main: string,
  branch: string,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<DelegationWorktreeTarget> {
  const canonicalMain = await resolveRealPathBestEffort(main);
  const root = managedWorktreesRoot(environment);
  const parent = path.join(root, repoWorktreeBucketName(canonicalMain));
  const directory = branch.replace(/[^a-zA-Z0-9._-]/gu, "-");
  return { root, parent, path: path.join(parent, directory) };
}

function isSameOrWithin(candidateKey: string, baseKey: string): boolean {
  if (candidateKey === baseKey) return true;
  const prefix = baseKey.endsWith(path.sep) ? baseKey : `${baseKey}${path.sep}`;
  return candidateKey.startsWith(prefix);
}

function relativeDepthWithin(candidateKey: string, baseKey: string): number {
  if (candidateKey === baseKey) return 0;
  const rel = path.relative(baseKey, candidateKey);
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return -1;
  }
  return rel.split(path.sep).filter(Boolean).length;
}

function isWorktreesNamedSegment(segment: string): boolean {
  const lower = segment.toLowerCase();
  return lower === ".worktrees" || lower.endsWith(".worktrees");
}

function hasWorktreesNamedSegment(resolvedPath: string): boolean {
  const root = path.parse(resolvedPath).root;
  const remainder = resolvedPath.slice(root.length);
  if (!remainder) return false;
  for (const segment of remainder.split(/[\\/]+/u)) {
    if (segment && isWorktreesNamedSegment(segment)) return true;
  }
  return false;
}

/** Read a `.git` gitfile (`gitdir: <target>`) and return its resolved target path. */
async function readGitFileTarget(dir: string): Promise<string | undefined> {
  const dotGitPath = path.join(dir, ".git");
  const info = await lstat(dotGitPath).catch(() => undefined);
  if (!info?.isFile() || info.size === 0 || info.size > MAX_GITFILE_BYTES) return undefined;
  const raw = await readFile(dotGitPath, "utf8").catch(() => undefined);
  if (!raw) return undefined;
  const match = raw.match(/^gitdir:[ \t]*([^\r\n]+)/u);
  const rawTarget = match?.[1];
  if (!rawTarget || rawTarget.trim().length === 0) return undefined;
  return path.resolve(dir, rawTarget);
}

interface LinkedWorktreeInfo {
  commonGitDir: string;
  /** True when the referenced per-worktree gitdir exists with a valid `commondir` file. */
  verified: boolean;
}

/**
 * If `dir/.git` is a Git linked-worktree gitfile, return its common Git directory.
 * Prefers reading the per-worktree `commondir` file so `--separate-git-dir` repos and submodules
 * are never misclassified even when their path contains `worktrees`; falls back to path structure
 * matching when the target gitdir no longer exists (dangling linked worktrees).
 */
async function readLinkedWorktreeInfo(dir: string): Promise<LinkedWorktreeInfo | undefined> {
  const resolvedGitDir = await readGitFileTarget(dir);
  if (!resolvedGitDir) return undefined;

  const gitDirInfo = await stat(resolvedGitDir).catch(() => undefined);
  if (gitDirInfo?.isDirectory()) {
    const commonDirFile = path.join(resolvedGitDir, "commondir");
    const commonFileInfo = await lstat(commonDirFile).catch(() => undefined);
    if (
      commonFileInfo?.isFile() &&
      commonFileInfo.size > 0 &&
      commonFileInfo.size <= MAX_GITFILE_BYTES
    ) {
      const commonRaw = await readFile(commonDirFile, "utf8").catch(() => undefined);
      const commonLine = commonRaw?.split(/\r?\n/u, 1)[0];
      if (commonLine && commonLine.trim().length > 0) {
        const commonGitDir = path.resolve(resolvedGitDir, commonLine);
        const verified = (await stat(commonGitDir).catch(() => undefined))?.isDirectory() === true;
        return { commonGitDir, verified };
      }
    }
    // An existing full Git dir (`--separate-git-dir` or submodule) has `objects/` or lacks the
    // per-worktree `gitdir` back-pointer, so it is not a linked worktree.
    const objectsInfo = await stat(path.join(resolvedGitDir, "objects")).catch(() => undefined);
    const backPointerInfo = await lstat(path.join(resolvedGitDir, "gitdir")).catch(() => undefined);
    if (objectsInfo?.isDirectory() || !backPointerInfo?.isFile()) {
      return undefined;
    }
  }

  if (/[\\/]\.git[\\/]modules[\\/]/iu.test(resolvedGitDir)) return undefined;
  const worktreesDir = path.dirname(resolvedGitDir);
  if (path.basename(worktreesDir).toLowerCase() !== "worktrees") return undefined;
  const commonGitDir = path.dirname(worktreesDir);
  if (path.basename(commonGitDir).toLowerCase() === "modules") return undefined;
  return { commonGitDir, verified: false };
}

/** Resolve the common Git directory owned by `dir` itself (standard `.git/`, linked worktree, or plain gitfile). */
async function readOwnCommonGitDir(dir: string): Promise<string | undefined> {
  const dotGitPath = path.join(dir, ".git");
  const info = await lstat(dotGitPath).catch(() => undefined);
  if (!info) return undefined;
  if (info.isDirectory()) return dotGitPath;
  if (!info.isFile()) return undefined;
  const linked = await readLinkedWorktreeInfo(dir);
  if (linked) return linked.commonGitDir;
  return readGitFileTarget(dir);
}

/**
 * Detect whether `dir` directly holds linked worktrees belonging to another repository
 * (or any linked worktree when `dir` is not a Git repository itself).
 * Streams all direct subdirectories so containers with many sibling folders are never missed.
 */
async function hasExternalChildLinkedWorktree(dir: string): Promise<boolean> {
  let handle: Dir | undefined;
  try {
    handle = await opendir(dir);
  } catch {
    return false;
  }
  try {
    let ownGitDirKeys: Set<string> | undefined;
    let ownGitDirLoaded = false;

    for (;;) {
      const entry = await handle.read();
      if (!entry) return false;
      if (!entry.isDirectory() || entry.name === ".git") continue;
      const childLinked = await readLinkedWorktreeInfo(path.join(dir, entry.name));
      if (!childLinked) continue;
      if (!ownGitDirLoaded) {
        ownGitDirLoaded = true;
        const ownCommon = await readOwnCommonGitDir(dir);
        if (ownCommon) ownGitDirKeys = await pathKeyVariants(ownCommon);
      }
      if (!ownGitDirKeys) return true;
      const childCommonKeys = await pathKeyVariants(childLinked.commonGitDir);
      let sameRepo = false;
      for (const key of childCommonKeys) {
        if (ownGitDirKeys.has(key)) {
          sameRepo = true;
          break;
        }
      }
      if (!sameRepo) return true;
    }
  } catch {
    return false;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Detect worktree container directories that must never be auto-initialized or used as the
 * main repository for nested worktrees:
 * - `<codexhost-data-dir>/worktrees` and its per-repo `<repo>-<hash>` buckets (depth 0 or 1)
 * - legacy/conventional `.worktrees` and `*.worktrees` directories (excluding valid linked checkouts)
 * - any directory directly holding linked worktrees of another repository
 *
 * Linked worktree checkouts themselves (e.g. `<root>/<repo>-<hash>/<branch>` or
 * `<repo>.worktrees/<branch>`, even if the branch ends with `.worktrees`) return `false` so
 * creating a sibling worktree from an active linked checkout continues to work cleanly.
 */
export async function isWorktreeContainerDirectory(
  cwd: string,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  if (!path.isAbsolute(cwd)) return false;
  const candidates = await pathKeyVariants(cwd);
  const managedRootKeys = await pathKeyVariants(managedWorktreesRoot(environment));

  for (const candidate of candidates) {
    for (const rootKey of managedRootKeys) {
      const depth = relativeDepthWithin(candidate, rootKey);
      if (depth === 0 || depth === 1) return true;
    }
  }

  const linked = await readLinkedWorktreeInfo(cwd);
  if (!linked?.verified) {
    for (const candidate of candidates) {
      if (isWorktreesNamedSegment(path.basename(candidate))) return true;
    }
  }
  return hasExternalChildLinkedWorktree(cwd);
}

/**
 * Guard against auto-initializing Git at filesystem roots, user home, OS temp roots,
 * CodexHost's data directory, anywhere inside the managed worktrees root, or worktree containers
 * (comparing both resolved and realpath forms to catch symlinks like macOS `/tmp -> /private/tmp`).
 */
export async function isProtectedAutoInitDirectory(
  cwd: string,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  if (!path.isAbsolute(cwd)) return true;
  const candidates = await pathKeyVariants(cwd);

  for (const candidate of candidates) {
    if (path.parse(candidate).root === candidate) return true;
    if (hasWorktreesNamedSegment(candidate)) return true;
  }

  const dataDir = codexhostDataDirectory(environment);
  const managedRoot = path.join(dataDir, MANAGED_WORKTREES_DIR_NAME);
  const managedRootKeys = await pathKeyVariants(managedRoot);
  for (const candidate of candidates) {
    for (const rootKey of managedRootKeys) {
      if (isSameOrWithin(candidate, rootKey)) return true;
    }
  }

  const protectedRaw = [
    os.homedir(),
    os.tmpdir(),
    dataDir,
    environment.HOME,
    environment.USERPROFILE,
    environment.TMPDIR,
    environment.TEMP,
    environment.TMP,
    process.env.HOME,
    process.env.USERPROFILE,
    process.env.TMPDIR,
    process.env.TEMP,
    process.env.TMP,
    ...(process.platform === "win32" ? [] : ["/tmp", "/var/tmp"]),
  ];
  const protectedKeys = new Set<string>();
  for (const entry of protectedRaw) {
    if (!entry || !path.isAbsolute(entry)) continue;
    for (const key of await pathKeyVariants(entry)) {
      protectedKeys.add(key);
    }
  }
  for (const candidate of candidates) {
    if (protectedKeys.has(candidate)) return true;
  }
  if (await isWorktreeContainerDirectory(cwd, environment)) return true;
  return false;
}
