import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants, readFileSync, type Dir } from "node:fs";
import { access, lstat, mkdir, opendir, readFile, realpath, rmdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { codexhostDataDirectory } from "./external-clients.js";

/** Explicit environment override for a unified worktree root across all repositories/volumes. */
export const CODEXHOST_WORKTREES_DIR_ENV = "CODEXHOST_WORKTREES_DIR";
export const WORKTREE_STORAGE_SETTINGS_FILE = "worktree-storage-v1.json";

const LEGACY_MANAGED_WORKTREES_DIR_NAME = "worktrees";
const LEGACY_VOLUME_MANAGED_DIR_NAME = ".codexhost";
const MANAGED_VOLUME_WORKTREES_DIR_NAME = ".codexhost-worktrees";
const REPO_BUCKET_HASH_LENGTH = 12;
const MAX_REPO_SLUG_LENGTH = 48;
const MAX_GITFILE_BYTES = 4096;
const POSIX_STICKY_BIT = 0o1000;

export interface DelegationWorktreeTarget {
  /** Managed root directory (e.g. `~/.codexhost-worktrees`, `D:\.codexhost-worktrees`, or `<parent>/.codexhost-worktrees`). */
  root: string;
  /** Per-repository bucket directory under `root` (e.g. `<root>/app-a1b2c3d4e5f6`). */
  parent: string;
  /** Final checkout directory for the new branch. */
  path: string;
  /** Ancestor directory that should be marked hidden on Windows when freshly created. */
  hiddenRoot?: string | undefined;
}

export interface VolumeStatInfo {
  dev: number | bigint;
  mode?: number | undefined;
}

export interface WorktreeTargetResolutionOptions {
  /** Probe real directory creation on Windows to detect NTFS ACL denial missed by `fs.access`. */
  verifyWrite?: boolean | undefined;
  /** Platform override for cross-platform unit tests. */
  platform?: NodeJS.Platform | undefined;
  /** Optional `stat` override for deterministic cross-volume tests. */
  statDir?: ((dir: string) => Promise<VolumeStatInfo | undefined>) | undefined;
  /** Optional writability probe override for deterministic fallback tests. */
  isWritable?: ((dir: string) => Promise<boolean>) | undefined;
}

export interface WorktreeGuardOptions {
  /** Optional `stat` override for deterministic cross-volume guard tests. */
  statDir?: ((dir: string) => Promise<VolumeStatInfo | undefined>) | undefined;
}

type StatDirFn = (dir: string) => Promise<VolumeStatInfo | undefined>;

async function defaultStatDir(dir: string): Promise<VolumeStatInfo | undefined> {
  return stat(dir).then(
    (info) => ({ dev: info.dev, mode: info.mode }),
    () => undefined,
  );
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

export async function resolvePathComparison(
  target: string,
): Promise<{ realPath: string | undefined; key: string }> {
  // Normalizing parent segments before following symlinks can change the physical directory.
  const realPath = await realpath(target).catch(() => undefined);
  return {
    realPath,
    key: normalizePathKey(realPath ?? (await resolveRealPathBestEffort(target))),
  };
}

/** Comparison key for workspace directories, resolving symlinks when the path exists. */
export async function resolvePathComparisonKey(target: string): Promise<string> {
  return (await resolvePathComparison(target)).key;
}

async function pathKeyVariants(target: string): Promise<Set<string>> {
  const keys = new Set<string>([normalizePathKey(target)]);
  const real = await resolveRealPathBestEffort(target);
  keys.add(normalizePathKey(real));
  return keys;
}

export function explicitWorktreesRoot(
  environment: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const override = environment[CODEXHOST_WORKTREES_DIR_ENV]?.trim();
  return override ? path.resolve(override) : undefined;
}

export function worktreeStorageSettingsPath(environment: NodeJS.ProcessEnv = process.env): string {
  return path.join(codexhostDataDirectory(environment), WORKTREE_STORAGE_SETTINGS_FILE);
}

function parseStoredWorktreesDir(raw: string): string | undefined {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const record = parsed as Record<string, unknown>;
    if (record.version !== 1) return undefined;
    if (typeof record.worktreesDir !== "string") return undefined;
    const trimmed = record.worktreesDir.trim();
    if (!trimmed || !path.isAbsolute(trimmed)) return undefined;
    return path.resolve(trimmed);
  } catch {
    return undefined;
  }
}

export function readConfiguredWorktreesRootSync(
  environment: NodeJS.ProcessEnv = process.env,
): string | undefined {
  try {
    const raw = readFileSync(worktreeStorageSettingsPath(environment), "utf8");
    return parseStoredWorktreesDir(raw);
  } catch {
    return undefined;
  }
}

export async function readConfiguredWorktreesRoot(
  environment: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  try {
    const raw = await readFile(worktreeStorageSettingsPath(environment), "utf8");
    return parseStoredWorktreesDir(raw);
  } catch {
    return undefined;
  }
}

/**
 * Default same-volume managed worktrees root:
 * `${codexhostDataDirectory}-worktrees`, which resolves to `~/.codexhost-worktrees` for the
 * default `~/.codexhost` data directory and stays isolated alongside custom `CODEXHOST_DATA_DIR`.
 */
export function defaultManagedWorktreesRoot(environment: NodeJS.ProcessEnv = process.env): string {
  return `${codexhostDataDirectory(environment)}-worktrees`;
}

/** Legacy same-volume managed worktrees root (`<codexhost-data-dir>/worktrees`). */
export function legacyManagedWorktreesRoot(environment: NodeJS.ProcessEnv = process.env): string {
  return path.join(codexhostDataDirectory(environment), LEGACY_MANAGED_WORKTREES_DIR_NAME);
}

function configuredManagedWorktreesRoots(environment: NodeJS.ProcessEnv = process.env): string[] {
  const candidates = [
    defaultManagedWorktreesRoot(environment),
    legacyManagedWorktreesRoot(environment),
    readConfiguredWorktreesRootSync(environment),
    explicitWorktreesRoot(environment),
  ];
  const roots: string[] = [];
  const seen = new Set<string>();
  for (const root of candidates) {
    if (!root) continue;
    const key = normalizePathKey(root);
    if (seen.has(key)) continue;
    seen.add(key);
    roots.push(root);
  }
  return roots;
}

/**
 * Primary managed root directory for CodexHost Git worktrees:
 * `CODEXHOST_WORKTREES_DIR` > persisted `worktree-storage-v1.json` > `${codexhost-data-dir}-worktrees`.
 */
export function managedWorktreesRoot(environment: NodeJS.ProcessEnv = process.env): string {
  return (
    explicitWorktreesRoot(environment) ??
    readConfiguredWorktreesRootSync(environment) ??
    defaultManagedWorktreesRoot(environment)
  );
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

function normalizeWindowsVolumeRoot(p: string): string {
  let normalized = p;
  if (normalized.startsWith("\\\\?\\UNC\\") || normalized.startsWith("\\\\?\\unc\\")) {
    normalized = `\\\\${normalized.slice(8)}`;
  } else if (normalized.startsWith("\\\\?\\")) {
    normalized = normalized.slice(4);
  }
  return path.win32.parse(normalized).root.toLowerCase();
}

function isSameVolume(
  left: { path: string; dev: number | bigint },
  right: { path: string; dev: number | bigint },
  platform: NodeJS.Platform,
): boolean {
  if (platform === "win32") {
    const leftRoot = normalizeWindowsVolumeRoot(left.path);
    const rightRoot = normalizeWindowsVolumeRoot(right.path);
    if (leftRoot && rightRoot && leftRoot !== rightRoot) return false;
  }
  return left.dev === right.dev;
}

async function statNearestExisting(
  target: string,
  statDir: StatDirFn,
): Promise<{ path: string; dev: number | bigint; mode?: number | undefined } | undefined> {
  let current = await resolveRealPathBestEffort(target);
  for (;;) {
    const info = await statDir(current);
    if (info) return { path: current, dev: info.dev, mode: info.mode };
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

export async function findVolumeMountRoot(
  existingCanonicalPath: string,
  statDir: StatDirFn = defaultStatDir,
): Promise<string> {
  const initial = await statDir(existingCanonicalPath);
  if (!initial) return path.parse(existingCanonicalPath).root;
  let current = existingCanonicalPath;
  for (;;) {
    const parent = path.dirname(current);
    if (parent === current) return current;
    const parentInfo = await statDir(parent);
    if (!parentInfo || parentInfo.dev !== initial.dev) {
      return current;
    }
    current = parent;
  }
}

async function isVolumeMountRoot(
  dir: string,
  statDir: StatDirFn = defaultStatDir,
): Promise<boolean> {
  const parent = path.dirname(dir);
  if (parent === dir) return true;
  const [dirInfo, parentInfo] = await Promise.all([statDir(dir), statDir(parent)]);
  if (!dirInfo || !parentInfo) return false;
  return dirInfo.dev !== parentInfo.dev;
}

async function isSharedTempDirectory(
  dir: string,
  info: VolumeStatInfo | undefined,
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Promise<boolean> {
  if (platform === "win32") return false;
  if (info?.mode !== undefined && (info.mode & POSIX_STICKY_BIT) !== 0) return true;
  const dirKeys = await pathKeyVariants(dir);
  const sharedTemps = [
    os.tmpdir(),
    "/tmp",
    "/var/tmp",
    environment.TMPDIR,
    environment.TEMP,
    environment.TMP,
    process.env.TMPDIR,
    process.env.TEMP,
    process.env.TMP,
  ];
  for (const entry of sharedTemps) {
    if (!entry || !path.isAbsolute(entry)) continue;
    for (const key of await pathKeyVariants(entry)) {
      if (dirKeys.has(key)) return true;
    }
  }
  return false;
}

export async function probeDirectoryWrite(dir: string): Promise<boolean> {
  const probe = path.join(dir, `.codexhost-probe-${randomBytes(6).toString("hex")}`);
  try {
    await mkdir(probe);
    await rmdir(probe).catch(() => undefined);
    return true;
  } catch {
    return false;
  }
}

async function isCandidatePathWritable(
  targetPath: string,
  options?: WorktreeTargetResolutionOptions,
): Promise<boolean> {
  if (options?.isWritable) {
    return options.isWritable(targetPath);
  }
  let current = path.resolve(targetPath);
  for (;;) {
    const lstatInfo = await lstat(current).catch(() => undefined);
    if (lstatInfo) {
      const statInfo = await stat(current).catch(() => undefined);
      if (!statInfo?.isDirectory()) return false;
      try {
        await access(current, fsConstants.W_OK | fsConstants.X_OK);
      } catch {
        return false;
      }
      if (options?.verifyWrite && (options.platform ?? process.platform) === "win32") {
        return probeDirectoryWrite(current);
      }
      return true;
    }
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/**
 * Compute the deterministic managed worktree path for `(main, branch)`:
 * 1. Explicit `CODEXHOST_WORKTREES_DIR` override (always wins, no fallback).
 * 2. Persisted custom directory in `<codexhost-data-dir>/worktree-storage-v1.json` (unified root).
 * 3. Same volume as `${codexhost-data-dir}-worktrees`: `${codexhost-data-dir}-worktrees/<repoSlug>-<hash>/<sanitized-branch>`.
 * 4. Different volume (e.g. Windows `D:\...`, macOS `/Volumes/...`, Linux mounted disks):
 *    - `<volumeRoot>/.codexhost-worktrees/<repoSlug>-<hash>/<sanitized-branch>`
 *    - fallback to `<dirname(main)>/.codexhost-worktrees/<repoSlug>-<hash>/<sanitized-branch>`
 *    - final fallback to `${codexhost-data-dir}-worktrees/<repoSlug>-<hash>/<sanitized-branch>`.
 */
export async function delegationWorktreeTarget(
  main: string,
  branch: string,
  environment: NodeJS.ProcessEnv = process.env,
  options?: WorktreeTargetResolutionOptions,
): Promise<DelegationWorktreeTarget> {
  const canonicalMain = await resolveRealPathBestEffort(main);
  const bucket = repoWorktreeBucketName(canonicalMain);
  const directory = branch.replace(/[^a-zA-Z0-9._-]/gu, "-");
  const makeTarget = (root: string, hiddenRoot?: string): DelegationWorktreeTarget => {
    const parent = path.join(root, bucket);
    return {
      root,
      parent,
      path: path.join(parent, directory),
      ...(hiddenRoot !== undefined ? { hiddenRoot } : {}),
    };
  };

  const explicitRoot = explicitWorktreesRoot(environment);
  if (explicitRoot) return makeTarget(explicitRoot);

  const configuredRoot = await readConfiguredWorktreesRoot(environment);
  if (configuredRoot) return makeTarget(configuredRoot);

  const defaultRoot = defaultManagedWorktreesRoot(environment);
  const platform = options?.platform ?? process.platform;
  const statDir = options?.statDir ?? defaultStatDir;

  const [mainStat, defaultStat] = await Promise.all([
    statNearestExisting(canonicalMain, statDir),
    statNearestExisting(defaultRoot, statDir),
  ]);
  if (!mainStat || !defaultStat || isSameVolume(mainStat, defaultStat, platform)) {
    return makeTarget(defaultRoot);
  }

  const mainKey = normalizePathKey(canonicalMain);
  const candidates: DelegationWorktreeTarget[] = [];
  const seenRoots = new Set<string>([normalizePathKey(defaultRoot)]);

  const pushCandidate = (root: string, hiddenRoot: string): void => {
    const rootKey = normalizePathKey(root);
    if (seenRoots.has(rootKey)) return;
    // Never place a managed worktree root inside the source repository itself.
    if (isSameOrWithin(rootKey, mainKey)) return;
    seenRoots.add(rootKey);
    candidates.push(makeTarget(root, hiddenRoot));
  };

  const volumeRoot = await findVolumeMountRoot(mainStat.path, statDir);
  const volumeRootStat = await statDir(volumeRoot);
  if (!(await isSharedTempDirectory(volumeRoot, volumeRootStat, environment, platform))) {
    const volumeWorktreesRoot = path.join(volumeRoot, MANAGED_VOLUME_WORKTREES_DIR_NAME);
    pushCandidate(volumeWorktreesRoot, volumeWorktreesRoot);
  }

  const projectParent = path.dirname(canonicalMain);
  if (projectParent !== canonicalMain) {
    const parentStat = await statDir(projectParent);
    if (
      parentStat &&
      isSameVolume({ path: projectParent, dev: parentStat.dev }, mainStat, platform) &&
      !(await isSharedTempDirectory(projectParent, parentStat, environment, platform))
    ) {
      const fallbackRoot = path.join(projectParent, MANAGED_VOLUME_WORKTREES_DIR_NAME);
      pushCandidate(fallbackRoot, fallbackRoot);
    }
  }

  for (const candidate of candidates) {
    const realParentKey = normalizePathKey(await resolveRealPathBestEffort(candidate.parent));
    if (isSameOrWithin(realParentKey, mainKey)) continue;
    if (await isCandidatePathWritable(candidate.parent, options)) {
      return candidate;
    }
  }
  return makeTarget(defaultRoot);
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

function pathSegments(resolvedPath: string): string[] {
  const root = path.parse(resolvedPath).root;
  const remainder = resolvedPath.slice(root.length);
  if (!remainder) return [];
  const separator = process.platform === "win32" ? /[\\/]+/u : /\/+/u;
  return remainder.split(separator).filter(Boolean);
}

function isWorktreesNamedSegment(segment: string): boolean {
  const lower = segment.toLowerCase();
  return (
    lower === ".worktrees" ||
    lower.endsWith(".worktrees") ||
    lower === MANAGED_VOLUME_WORKTREES_DIR_NAME
  );
}

function hasWorktreesNamedSegment(resolvedPath: string): boolean {
  for (const segment of pathSegments(resolvedPath)) {
    if (isWorktreesNamedSegment(segment)) return true;
  }
  return false;
}

/**
 * Detect depth 0 (root) or depth 1 (per-repo bucket) inside any CodexHost managed pool:
 * - `.../.codexhost/worktrees` and `.../.codexhost/worktrees/<bucket>` (legacy)
 * - `.../.codexhost-worktrees` and `.../.codexhost-worktrees/<bucket>`
 */
function isConventionalManagedPoolContainer(resolvedPath: string): boolean {
  const segments = pathSegments(resolvedPath).map((s) => s.toLowerCase());
  const len = segments.length;
  if (len === 0) return false;
  if (segments[len - 1] === MANAGED_VOLUME_WORKTREES_DIR_NAME) return true;
  if (len >= 2 && segments[len - 2] === MANAGED_VOLUME_WORKTREES_DIR_NAME) return true;
  if (
    len >= 2 &&
    segments[len - 2] === LEGACY_VOLUME_MANAGED_DIR_NAME &&
    segments[len - 1] === LEGACY_MANAGED_WORKTREES_DIR_NAME
  ) {
    return true;
  }
  if (
    len >= 3 &&
    segments[len - 3] === LEGACY_VOLUME_MANAGED_DIR_NAME &&
    segments[len - 2] === LEGACY_MANAGED_WORKTREES_DIR_NAME
  ) {
    return true;
  }
  return false;
}

function isWithinConventionalManagedPool(resolvedPath: string): boolean {
  const segments = pathSegments(resolvedPath).map((s) => s.toLowerCase());
  for (let index = 0; index < segments.length; index += 1) {
    if (segments[index] === MANAGED_VOLUME_WORKTREES_DIR_NAME) return true;
    if (
      segments[index] === LEGACY_VOLUME_MANAGED_DIR_NAME &&
      segments[index + 1] === LEGACY_MANAGED_WORKTREES_DIR_NAME
    ) {
      return true;
    }
  }
  return false;
}

async function isVolumeRootManagedParent(
  resolvedPath: string,
  statDir: StatDirFn = defaultStatDir,
): Promise<boolean> {
  if (path.basename(resolvedPath).toLowerCase() !== LEGACY_VOLUME_MANAGED_DIR_NAME) return false;
  const parent = path.dirname(resolvedPath);
  if (parent === resolvedPath) return false;
  return isVolumeMountRoot(parent, statDir);
}

/**
 * Collect configured managed roots plus auto per-volume / legacy / fallback pool roots reachable from `cwd`
 * so symlinked volume pools protect their realpath roots and buckets as well as their lexical spellings.
 */
async function collectManagedPoolsForPath(
  cwd: string,
  environment: NodeJS.ProcessEnv,
  statDir: StatDirFn,
): Promise<{ poolRoots: string[]; volumeManagedParents: string[] }> {
  const poolRoots = configuredManagedWorktreesRoots(environment);
  const volumeManagedParents: string[] = [];
  const seenPools = new Set(poolRoots.map((root) => normalizePathKey(root)));
  const seenParents = new Set<string>();

  const addPool = (root: string): void => {
    const key = normalizePathKey(root);
    if (seenPools.has(key)) return;
    seenPools.add(key);
    poolRoots.push(root);
  };
  const addVolumeParent = (dir: string): void => {
    const key = normalizePathKey(dir);
    if (seenParents.has(key)) return;
    seenParents.add(key);
    volumeManagedParents.push(dir);
  };

  const probePaths = new Set<string>([path.resolve(cwd), await resolveRealPathBestEffort(cwd)]);
  for (const probe of probePaths) {
    const nearest = await statNearestExisting(probe, statDir);
    if (!nearest) continue;
    const volumeRoot = await findVolumeMountRoot(nearest.path, statDir);
    addPool(path.join(volumeRoot, MANAGED_VOLUME_WORKTREES_DIR_NAME));
    const legacyVolumeParent = path.join(volumeRoot, LEGACY_VOLUME_MANAGED_DIR_NAME);
    addVolumeParent(legacyVolumeParent);
    addPool(path.join(legacyVolumeParent, LEGACY_MANAGED_WORKTREES_DIR_NAME));
  }

  for (const probe of probePaths) {
    let ancestor = path.dirname(probe);
    for (let depth = 0; depth < 3; depth += 1) {
      const fallbackPool = path.join(ancestor, MANAGED_VOLUME_WORKTREES_DIR_NAME);
      if (await lstat(fallbackPool).catch(() => undefined)) {
        addPool(fallbackPool);
      }
      const next = path.dirname(ancestor);
      if (next === ancestor) break;
      ancestor = next;
    }
  }

  return { poolRoots, volumeManagedParents };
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

export interface LinkedWorktreeInfo {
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
export async function readLinkedWorktreeInfo(dir: string): Promise<LinkedWorktreeInfo | undefined> {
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

  const modulesPattern =
    process.platform === "win32" ? /[\\/]\.git[\\/]modules[\\/]/iu : /\/\.git\/modules\//iu;
  if (modulesPattern.test(resolvedGitDir)) return undefined;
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
 * - configured managed roots (`CODEXHOST_WORKTREES_DIR`, `<codexhost-data-dir>/worktrees`) and their buckets (depth 0 or 1)
 * - per-volume hidden pools (`<volumeRoot>/.codexhost`, `<volumeRoot>/.codexhost/worktrees`, and their buckets)
 * - fallback parent pools (`<parent>/.codexhost-worktrees` and their buckets)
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
  options?: WorktreeGuardOptions,
): Promise<boolean> {
  if (!path.isAbsolute(cwd)) return false;
  const statDir = options?.statDir ?? defaultStatDir;
  const candidates = await pathKeyVariants(cwd);
  const { poolRoots, volumeManagedParents } = await collectManagedPoolsForPath(
    cwd,
    environment,
    statDir,
  );
  const [managedRootKeySets, volumeParentKeySets] = await Promise.all([
    Promise.all(poolRoots.map((root) => pathKeyVariants(root))),
    Promise.all(volumeManagedParents.map((dir) => pathKeyVariants(dir))),
  ]);

  for (const candidate of candidates) {
    if (isConventionalManagedPoolContainer(candidate)) return true;
    if (await isVolumeRootManagedParent(candidate, statDir)) return true;
    for (const parentKeys of volumeParentKeySets) {
      if (parentKeys.has(candidate)) return true;
    }
    for (const rootKeys of managedRootKeySets) {
      for (const rootKey of rootKeys) {
        const depth = relativeDepthWithin(candidate, rootKey);
        if (depth === 0 || depth === 1) return true;
      }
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
 * True when `cwd` is an actual linked Git worktree checkout located inside one of CodexHost's
 * managed worktree pools (`<pool>/<repoSlug>-<hash>/<checkout>`).
 */
export async function isManagedWorktreeCheckout(
  cwd: string,
  environment: NodeJS.ProcessEnv = process.env,
  options?: WorktreeGuardOptions,
): Promise<boolean> {
  if (!path.isAbsolute(cwd)) return false;
  const linked = await readLinkedWorktreeInfo(cwd);
  if (!linked) return false;
  const statDir = options?.statDir ?? defaultStatDir;
  const candidates = await pathKeyVariants(cwd);
  const { poolRoots } = await collectManagedPoolsForPath(cwd, environment, statDir);
  const managedRootKeySets = await Promise.all(poolRoots.map((root) => pathKeyVariants(root)));
  for (const candidate of candidates) {
    for (const rootKeys of managedRootKeySets) {
      for (const rootKey of rootKeys) {
        if (relativeDepthWithin(candidate, rootKey) >= 2) return true;
      }
    }
    if (
      isWithinConventionalManagedPool(candidate) &&
      !isConventionalManagedPoolContainer(candidate)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Guard against auto-initializing Git at filesystem roots, user home, OS temp roots,
 * CodexHost's data directory, anywhere inside managed worktree roots/pools, or worktree containers
 * (comparing both resolved and realpath forms to catch symlinks like macOS `/tmp -> /private/tmp`).
 */
export async function isProtectedAutoInitDirectory(
  cwd: string,
  environment: NodeJS.ProcessEnv = process.env,
  options?: WorktreeGuardOptions,
): Promise<boolean> {
  if (!path.isAbsolute(cwd)) return true;
  const statDir = options?.statDir ?? defaultStatDir;
  const candidates = await pathKeyVariants(cwd);

  for (const candidate of candidates) {
    if (path.parse(candidate).root === candidate) return true;
    if (hasWorktreesNamedSegment(candidate)) return true;
    if (isWithinConventionalManagedPool(candidate)) return true;
    if (await isVolumeRootManagedParent(candidate, statDir)) return true;
  }

  const dataDir = codexhostDataDirectory(environment);
  const explicitRoot = explicitWorktreesRoot(environment);
  const { poolRoots, volumeManagedParents } = await collectManagedPoolsForPath(
    cwd,
    environment,
    statDir,
  );
  const [managedRootKeySets, volumeParentKeySets] = await Promise.all([
    Promise.all(poolRoots.map((root) => pathKeyVariants(root))),
    Promise.all(volumeManagedParents.map((dir) => pathKeyVariants(dir))),
  ]);
  for (const candidate of candidates) {
    for (const parentKeys of volumeParentKeySets) {
      if (parentKeys.has(candidate)) return true;
    }
    for (const rootKeys of managedRootKeySets) {
      for (const rootKey of rootKeys) {
        if (isSameOrWithin(candidate, rootKey)) return true;
      }
    }
  }

  const protectedRaw = [
    os.homedir(),
    os.tmpdir(),
    dataDir,
    explicitRoot,
    readConfiguredWorktreesRootSync(environment),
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
  if (await isWorktreeContainerDirectory(cwd, environment, options)) return true;
  return false;
}
