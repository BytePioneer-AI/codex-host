import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  access,
  lstat,
  mkdir,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  isAbsoluteStoragePath,
  type ManagedWorktreeEntry,
  type ManagedWorktreeStatus,
  type StorageCacheCategory,
  type StorageCacheCategoryId,
  type StorageCacheCleanParams,
  type StorageCacheCleanResult,
  type StorageOpenFolderParams,
  type StorageOpenFolderResult,
  type StorageSummaryParams,
  type StorageSummaryResult,
  type WorktreeStorageCleanItemResult,
  type WorktreeStorageCleanParams,
  type WorktreeStorageCleanResult,
  type WorktreeStorageListParams,
  type WorktreeStorageListResult,
  type WorktreeStorageSettings,
  type WorktreeStorageSettingsSetParams,
} from "@codexhost/shared-contracts";

import { DelegationControlError } from "./delegation-types.js";
import { inspectGitWorkingTree } from "./delegation-worktree.js";
import {
  defaultManagedWorktreesRoot,
  explicitWorktreesRoot,
  findVolumeMountRoot,
  legacyManagedWorktreesRoot,
  normalizePathKey,
  probeDirectoryWrite,
  readConfiguredWorktreesRoot,
  readLinkedWorktreeInfo,
  resolvePathComparisonKey,
  resolveRealPathBestEffort,
  worktreeStorageSettingsPath,
  type VolumeStatInfo,
} from "./delegation-worktree-paths.js";
import { codexhostDataDirectory } from "./external-clients.js";
import {
  buildGroupLocalFileOpenCommand,
  defaultGroupLocalFileOpener,
  type GroupLocalFileOpener,
} from "./group-local-files.js";
import { USAGE_CACHE_VERSION } from "./usage-statistics-store.js";

const RECENT_WORKTREE_WINDOW_MS = 24 * 60 * 60 * 1000;
const SIZE_CALCULATION_CONCURRENCY = 4;
const SIZE_CACHE_TTL_MS = 5 * 60 * 1000;
const DU_TIMEOUT_MS = 60_000;
const GIT_TIMEOUT_MS = 10_000;
const GIT_REMOVE_TIMEOUT_MS = 60_000;
const ENOTEMPTY_RETRY_DELAY_MS = 120;
const PROCESS_CWD_TIMEOUT_MS = 2_500;
const HEAVY_IGNORED_DIR_NAMES = new Set(["node_modules", "target"]);
const SAFE_CACHE_TOP_DIRS: readonly StorageCacheCategoryId[] = [
  "recovery",
  "backups",
  "legacy-web",
  "migration-backups",
];
const REPO_BUCKET_PATTERN = /^(.+)-[a-f0-9]{12}$/u;
const MANAGED_VOLUME_DIR_NAME = ".codexhost-worktrees";
const LEGACY_VOLUME_DIR_NAME = ".codexhost";
const LEGACY_WORKTREES_SUBDIR = "worktrees";

export interface WorktreeStorageOptions {
  readonly environment?: NodeJS.ProcessEnv | undefined;
  readonly now?: (() => number) | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly signal?: AbortSignal | undefined;
  /** Paths of known projects, threads, and group rooms used to discover cross-volume pools. */
  readonly knownRepoPaths?:
    (() => Promise<readonly string[]> | readonly string[]) | readonly string[] | undefined;
  /** Additional pool roots to scan (primarily for deterministic cross-volume tests). */
  readonly extraPoolRoots?:
    readonly { readonly path: string; readonly isLegacy?: boolean }[] | undefined;
  /** Active session / turn working directories from Host memory. */
  readonly activeWorktreePaths?:
    (() => Promise<readonly string[]> | readonly string[]) | readonly string[] | undefined;
  /** Optional override for local OS process working directory discovery. */
  readonly findProcessCwds?: (() => Promise<readonly string[]>) | undefined;
  /** Active host-builds directories currently referenced by running processes. */
  readonly activeHostBuildDirs?: readonly string[] | undefined;
  readonly extraAllowedOpenDirs?: readonly string[] | undefined;
  /** Optional custom `statDir` for deterministic volume mount tests. */
  readonly statDir?: ((dir: string) => Promise<VolumeStatInfo | undefined>) | undefined;
  /** Optional custom OS folder opener for tests. */
  readonly opener?: GroupLocalFileOpener | undefined;
}

interface ScannedPoolRoot {
  readonly path: string;
  readonly realPath: string;
  readonly key: string;
  readonly isLegacy: boolean;
}

interface CleanableCacheTarget {
  readonly category: StorageCacheCategoryId;
  readonly path: string;
  readonly sizeBytes: number | null;
}

interface CachedSizeEntry {
  readonly bytes: number;
  readonly expiresAt: number;
}

const directorySizeCache = new Map<string, CachedSizeEntry>();
const directorySizeInFlight = new Map<
  string,
  { readonly promise: Promise<number>; readonly generation: number }
>();
let directorySizeGeneration = 0;
const repoGitLocks = new Map<string, Promise<unknown>>();

/** Serialize git worktree metadata mutations per repository while keeping filesystem prep parallel. */
async function withRepoGitLock<T>(repoRoot: string, fn: () => Promise<T>): Promise<T> {
  const key = normalizePathKey(repoRoot);
  const previous = repoGitLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => next);
  repoGitLocks.set(key, tail);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (repoGitLocks.get(key) === tail) {
      repoGitLocks.delete(key);
    }
  }
}

/** Clear in-memory directory size cache (used after mutations and in tests). */
export function clearWorktreeStorageSizeCache(): void {
  directorySizeGeneration += 1;
  directorySizeCache.clear();
}

function invalidateDirectorySizeCache(targetPath: string): void {
  directorySizeGeneration += 1;
  const prefix = sizeCacheKey(targetPath);
  for (const key of directorySizeCache.keys()) {
    if (key === prefix || key.startsWith(`${prefix}\0`)) {
      directorySizeCache.delete(key);
    }
  }
}

function sizeCacheKey(targetPath: string, skipTopLevelNames?: ReadonlySet<string>): string {
  const base = normalizePathKey(path.resolve(targetPath));
  if (!skipTopLevelNames || skipTopLevelNames.size === 0) return base;
  return `${base}\0skip:${[...skipTopLevelNames].sort().join(",")}`;
}

function readCachedDirectoryBytes(
  targetPath: string,
  now: number,
  skipTopLevelNames?: ReadonlySet<string>,
): number | null {
  const key = sizeCacheKey(targetPath, skipTopLevelNames);
  const cached = directorySizeCache.get(key);
  if (!cached) return null;
  if (cached.expiresAt <= now) {
    directorySizeCache.delete(key);
    return null;
  }
  return cached.bytes;
}

function runDuSkBytes(targets: readonly string[], signal?: AbortSignal): Promise<number | null> {
  if (targets.length === 0) return Promise.resolve(0);
  if (signal?.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(
      "du",
      ["-sk", "--", ...targets],
      {
        timeout: DU_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        ...(signal ? { signal } : {}),
      },
      (error, stdout) => {
        if (error && !stdout) {
          resolve(null);
          return;
        }
        let totalKib = 0;
        let parsedAny = false;
        for (const line of stdout.split(/\r?\n/u)) {
          const match = /^\s*(\d+)\s+/u.exec(line);
          if (match?.[1]) {
            totalKib += Number(match[1]);
            parsedAny = true;
          }
        }
        resolve(parsedAny ? totalKib * 1024 : null);
      },
    );
  });
}

async function measureDirectoryBytesUncached(
  dir: string,
  options?: {
    readonly skipTopLevelNames?: ReadonlySet<string>;
    readonly signal?: AbortSignal;
    readonly platform?: NodeJS.Platform;
  },
): Promise<number> {
  const platform = options?.platform ?? process.platform;
  if (platform !== "win32") {
    if (!options?.skipTopLevelNames || options.skipTopLevelNames.size === 0) {
      const duBytes = await runDuSkBytes([dir], options?.signal);
      if (duBytes !== null) return duBytes;
    } else {
      const topEntries = await readdir(dir, { withFileTypes: true }).catch(() => null);
      if (topEntries) {
        const targets: string[] = [];
        for (const entry of topEntries) {
          if (options.skipTopLevelNames.has(entry.name)) continue;
          if (entry.isSymbolicLink()) continue;
          targets.push(path.join(dir, entry.name));
        }
        if (targets.length === 0) return 0;
        const duBytes = await runDuSkBytes(targets, options?.signal);
        if (duBytes !== null) return duBytes;
      }
    }
  }
  return calculateDirectoryBytes(dir, {
    ...(options?.skipTopLevelNames ? { skipTopLevelNames: options.skipTopLevelNames } : {}),
    ...(options?.signal ? { signal: options.signal } : {}),
  });
}

async function measureDirectoryBytes(
  dir: string,
  options?: {
    readonly skipTopLevelNames?: ReadonlySet<string>;
    readonly signal?: AbortSignal;
    readonly platform?: NodeJS.Platform;
    readonly now?: number;
    readonly forceRefresh?: boolean;
  },
): Promise<number> {
  const now = options?.now ?? Date.now();
  const key = sizeCacheKey(dir, options?.skipTopLevelNames);
  const startGeneration = directorySizeGeneration;
  if (!options?.forceRefresh) {
    const cached = directorySizeCache.get(key);
    if (cached && cached.expiresAt > now) {
      return cached.bytes;
    }
    const pending = directorySizeInFlight.get(key);
    if (pending && pending.generation === startGeneration) return pending.promise;
  }

  const promise = measureDirectoryBytesUncached(dir, options)
    .then((bytes) => {
      if (!options?.signal?.aborted && startGeneration === directorySizeGeneration) {
        directorySizeCache.set(key, { bytes, expiresAt: now + SIZE_CACHE_TTL_MS });
      }
      return bytes;
    })
    .finally(() => {
      if (directorySizeInFlight.get(key)?.promise === promise) {
        directorySizeInFlight.delete(key);
      }
    });

  directorySizeInFlight.set(key, { promise, generation: startGeneration });
  return promise;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isSameOrWithinKey(candidateKey: string, baseKey: string): boolean {
  if (candidateKey === baseKey) return true;
  const prefix = baseKey.endsWith(path.sep) ? baseKey : `${baseKey}${path.sep}`;
  return candidateKey.startsWith(prefix);
}

async function resolveValueOrThunk<T>(
  input: (() => Promise<T> | T) | T | undefined,
  fallback: T,
): Promise<T> {
  if (input === undefined) return fallback;
  if (typeof input === "function") {
    return await (input as () => Promise<T> | T)();
  }
  return input;
}

async function pathKeyVariants(target: string): Promise<Set<string>> {
  const keys = new Set<string>([normalizePathKey(target)]);
  const real = await resolveRealPathBestEffort(target);
  keys.add(normalizePathKey(real));
  return keys;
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

function execGit(
  cwd: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs = GIT_TIMEOUT_MS,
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

async function defaultFindProcessCwds(platform: NodeJS.Platform): Promise<readonly string[]> {
  if (platform === "win32") return [];
  return new Promise((resolve) => {
    execFile(
      "lsof",
      ["-l", "-n", "-P", "-a", "-d", "cwd", "-Fn"],
      {
        timeout: PROCESS_CWD_TIMEOUT_MS,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout) => {
        if (error || !stdout) {
          resolve([]);
          return;
        }
        const cwds: string[] = [];
        for (const line of stdout.split(/\r?\n/u)) {
          if (line.startsWith("n/")) {
            cwds.push(line.slice(1));
          }
        }
        resolve(cwds);
      },
    );
  });
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, Math.max(items.length, 1)) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index]!, index);
    }
  });
  await Promise.all(workers);
  return results;
}

async function calculateDirectoryBytes(
  dir: string,
  options?: { readonly skipTopLevelNames?: ReadonlySet<string>; readonly signal?: AbortSignal },
): Promise<number> {
  if (options?.signal?.aborted) return 0;
  let total = 0;
  const walk = async (current: string, depth: number): Promise<void> => {
    if (options?.signal?.aborted) return;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (options?.signal?.aborted) return;
      if (depth === 0 && options?.skipTopLevelNames?.has(entry.name)) continue;
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        const info = await lstat(fullPath).catch(() => undefined);
        if (info?.isFile()) total += info.size;
      }
    }
  };
  await walk(dir, 0);
  return total;
}

function inferRepoNameFromBucket(bucketName: string): string {
  const match = REPO_BUCKET_PATTERN.exec(bucketName);
  return match?.[1] ?? bucketName;
}

function resolveMainRepoRootFromCommonGitDir(commonGitDir: string): string {
  return path.basename(commonGitDir).toLowerCase() === ".git"
    ? path.dirname(commonGitDir)
    : commonGitDir;
}

function isLegacyPoolPath(poolPath: string, dataDir: string): boolean {
  const legacySameVol = path.join(dataDir, LEGACY_WORKTREES_SUBDIR);
  if (normalizePathKey(poolPath) === normalizePathKey(legacySameVol)) return true;
  const parentName = path.basename(path.dirname(poolPath)).toLowerCase();
  const baseName = path.basename(poolPath).toLowerCase();
  return parentName === LEGACY_VOLUME_DIR_NAME && baseName === LEGACY_WORKTREES_SUBDIR;
}

/** Read current Worktree storage settings and effective root paths. */
export async function getWorktreeStorageSettings(
  environment: NodeJS.ProcessEnv = process.env,
): Promise<WorktreeStorageSettings> {
  const dataDir = codexhostDataDirectory(environment);
  const defaultDir = defaultManagedWorktreesRoot(environment);
  const legacyDir = legacyManagedWorktreesRoot(environment);
  const envOverrideDir = explicitWorktreesRoot(environment) ?? null;
  const configuredDir = (await readConfiguredWorktreesRoot(environment)) ?? null;
  const effectiveDir = envOverrideDir ?? configuredDir ?? defaultDir;
  return {
    configuredDir,
    effectiveDir,
    defaultDir,
    envOverrideDir,
    dataDir,
    legacyDir,
  };
}

async function assertValidCustomWorktreesDir(
  rawTarget: string,
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Promise<string> {
  if (!isAbsoluteStoragePath(rawTarget) || !path.isAbsolute(rawTarget)) {
    throw new DelegationControlError(
      "INVALID_ARGUMENT",
      "Worktree directory must be an absolute path.",
    );
  }
  const resolved = path.resolve(rawTarget);
  const targetVariants = await pathKeyVariants(resolved);
  const dataDir = codexhostDataDirectory(environment);
  const dataDirVariants = await pathKeyVariants(dataDir);

  for (const candidate of targetVariants) {
    if (path.parse(candidate).root === candidate) {
      throw new DelegationControlError(
        "INVALID_ARGUMENT",
        "Worktree directory cannot be a filesystem root.",
      );
    }
    for (const dataKey of dataDirVariants) {
      if (isSameOrWithinKey(candidate, dataKey)) {
        throw new DelegationControlError(
          "INVALID_ARGUMENT",
          "Worktree directory cannot be inside the CodexHost data directory.",
        );
      }
    }
  }

  const forbiddenExactRaw = [
    os.homedir(),
    os.tmpdir(),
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
    ...(platform === "win32" ? [] : ["/tmp", "/var/tmp"]),
  ];
  const forbiddenExact = new Set<string>();
  for (const raw of forbiddenExactRaw) {
    if (!raw || !path.isAbsolute(raw)) continue;
    for (const key of await pathKeyVariants(raw)) forbiddenExact.add(key);
  }
  for (const candidate of targetVariants) {
    if (forbiddenExact.has(candidate)) {
      throw new DelegationControlError(
        "INVALID_ARGUMENT",
        "Worktree directory cannot be the home or system temporary root directory.",
      );
    }
  }

  // Find nearest existing ancestor and verify it is a writable directory and not inside a Git repo.
  let current = resolved;
  let nearestExisting: string | undefined;
  for (;;) {
    const lstatInfo = await lstat(current).catch(() => undefined);
    if (lstatInfo) {
      const statInfo = await stat(current).catch(() => undefined);
      if (!statInfo?.isDirectory()) {
        throw new DelegationControlError(
          "INVALID_ARGUMENT",
          "Worktree directory path conflicts with an existing non-directory file.",
        );
      }
      nearestExisting = current;
      break;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  if (!nearestExisting) {
    throw new DelegationControlError(
      "INVALID_ARGUMENT",
      "Worktree directory parent path does not exist.",
    );
  }

  try {
    await access(nearestExisting, fsConstants.W_OK | fsConstants.X_OK);
  } catch {
    throw new DelegationControlError("INVALID_ARGUMENT", "Worktree directory is not writable.");
  }
  if (platform === "win32" && !(await probeDirectoryWrite(nearestExisting))) {
    throw new DelegationControlError("INVALID_ARGUMENT", "Worktree directory is not writable.");
  }

  const gitCheck = await inspectGitWorkingTree(nearestExisting);
  if (gitCheck.isGitRepo) {
    throw new DelegationControlError(
      "INVALID_ARGUMENT",
      "Worktree directory cannot be inside an existing Git repository.",
    );
  }

  return resolved;
}

/** Validate and atomically persist custom worktree root (`null` restores defaults). */
export async function setWorktreeStorageSettings(
  params: WorktreeStorageSettingsSetParams,
  options?: Pick<WorktreeStorageOptions, "environment" | "platform">,
): Promise<WorktreeStorageSettings> {
  const environment = options?.environment ?? process.env;
  const platform = options?.platform ?? process.platform;
  const nextDir =
    params.worktreesDir === null
      ? null
      : await assertValidCustomWorktreesDir(params.worktreesDir, environment, platform);

  const settingsFile = worktreeStorageSettingsPath(environment);
  const dataDir = path.dirname(settingsFile);
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const tempFile = `${settingsFile}.${randomBytes(6).toString("hex")}.tmp`;
  const payload = JSON.stringify({ version: 1, worktreesDir: nextDir }, null, 2) + "\n";
  await writeFile(tempFile, payload, { encoding: "utf8", mode: 0o600 });
  try {
    await rename(tempFile, settingsFile);
  } catch (error) {
    await rm(tempFile, { force: true }).catch(() => undefined);
    throw error;
  }
  clearWorktreeStorageSizeCache();
  return getWorktreeStorageSettings(environment);
}

async function discoverCandidatePoolRoots(
  options: WorktreeStorageOptions,
): Promise<ScannedPoolRoot[]> {
  const environment = options.environment ?? process.env;
  const dataDir = codexhostDataDirectory(environment);
  const settings = await getWorktreeStorageSettings(environment);

  const candidates: Array<{ path: string; isLegacy: boolean }> = [
    { path: settings.effectiveDir, isLegacy: isLegacyPoolPath(settings.effectiveDir, dataDir) },
    { path: settings.defaultDir, isLegacy: false },
    { path: settings.legacyDir, isLegacy: true },
  ];
  if (settings.configuredDir) {
    candidates.push({
      path: settings.configuredDir,
      isLegacy: isLegacyPoolPath(settings.configuredDir, dataDir),
    });
  }
  if (options.extraPoolRoots) {
    for (const extra of options.extraPoolRoots) {
      candidates.push({
        path: path.resolve(extra.path),
        isLegacy: extra.isLegacy ?? isLegacyPoolPath(extra.path, dataDir),
      });
    }
  }

  const knownPaths = await resolveValueOrThunk(options.knownRepoPaths, []);
  const seenVolumes = new Set<string>();
  const seenParents = new Set<string>();

  for (const knownPath of knownPaths) {
    if (!knownPath || !path.isAbsolute(knownPath)) continue;
    const realKnown = await realpath(knownPath).catch(() => undefined);
    if (!realKnown) continue;
    const volumeRoot = await findVolumeMountRoot(realKnown, options.statDir);
    const volKey = normalizePathKey(volumeRoot);
    if (!seenVolumes.has(volKey)) {
      seenVolumes.add(volKey);
      candidates.push({
        path: path.join(volumeRoot, MANAGED_VOLUME_DIR_NAME),
        isLegacy: false,
      });
      candidates.push({
        path: path.join(volumeRoot, LEGACY_VOLUME_DIR_NAME, LEGACY_WORKTREES_SUBDIR),
        isLegacy: true,
      });
    }
    const parent = path.dirname(realKnown);
    if (parent !== realKnown) {
      const parentKey = normalizePathKey(parent);
      if (!seenParents.has(parentKey)) {
        seenParents.add(parentKey);
        candidates.push({
          path: path.join(parent, MANAGED_VOLUME_DIR_NAME),
          isLegacy: false,
        });
      }
    }
  }

  const resolvedRoots: ScannedPoolRoot[] = [];
  const seenKeys = new Set<string>();
  for (const candidate of candidates) {
    const info = await stat(candidate.path).catch(() => undefined);
    if (!info?.isDirectory()) continue;
    const real = await realpath(candidate.path).catch(() => path.resolve(candidate.path));
    const key = normalizePathKey(real);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    resolvedRoots.push({
      path: path.resolve(candidate.path),
      realPath: real,
      key,
      isLegacy: candidate.isLegacy || isLegacyPoolPath(real, dataDir),
    });
  }
  return resolvedRoots;
}

async function resolveActivePathKeys(
  options: WorktreeStorageOptions,
): Promise<Array<{ readonly key: string; readonly reason: string }>> {
  const platform = options.platform ?? process.platform;
  const hostPaths = await resolveValueOrThunk(options.activeWorktreePaths, []);
  const processCwds = options.findProcessCwds
    ? await options.findProcessCwds()
    : await defaultFindProcessCwds(platform);

  const items: Array<{ readonly key: string; readonly reason: string }> = [];
  const seen = new Set<string>();
  const addPath = async (raw: string, reason: string): Promise<void> => {
    if (!raw || !path.isAbsolute(raw)) return;
    const key = await resolvePathComparisonKey(raw);
    if (seen.has(key)) return;
    seen.add(key);
    items.push({ key, reason });
  };

  for (const p of hostPaths) {
    await addPath(p, "Active session");
  }
  await addPath(process.cwd(), "Current Host process");
  for (const p of processCwds) {
    await addPath(p, "Running process");
  }
  return items;
}

async function isDirectoryEmptyExceptDsStore(dir: string): Promise<boolean> {
  const entries = await readdir(dir).catch(() => undefined);
  if (!entries) return false;
  return entries.every((name) => name === ".DS_Store");
}

async function inspectManagedWorktreeEntry(input: {
  readonly entryPath: string;
  readonly repoBucket: string;
  readonly poolRoot: ScannedPoolRoot;
  readonly activePaths: readonly { readonly key: string; readonly reason: string }[];
  readonly now: number;
  readonly environment: NodeJS.ProcessEnv;
}): Promise<ManagedWorktreeEntry | undefined> {
  const { entryPath, repoBucket, poolRoot, activePaths, now, environment } = input;
  const lstatInfo = await lstat(entryPath).catch(() => undefined);
  if (!lstatInfo?.isDirectory() || lstatInfo.isSymbolicLink()) return undefined;

  const realEntry = await realpath(entryPath).catch(() => entryPath);
  const entryKey = normalizePathKey(realEntry);
  const linked = await readLinkedWorktreeInfo(realEntry);
  const bucketLooksManaged = REPO_BUCKET_PATTERN.test(repoBucket);

  if (!linked && !bucketLooksManaged) {
    // Skip unrelated directories if a user pointed custom worktrees dir to a shared folder.
    return undefined;
  }

  const isDangling = !linked || !linked.verified;
  const repoRoot = linked ? resolveMainRepoRootFromCommonGitDir(linked.commonGitDir) : null;
  const repoName = repoRoot ? path.basename(repoRoot) : inferRepoNameFromBucket(repoBucket);
  const mtimeMs = lstatInfo.mtimeMs;
  const isRecent = now - mtimeMs < RECENT_WORKTREE_WINDOW_MS;

  let activeReason: string | null = null;
  for (const active of activePaths) {
    if (isSameOrWithinKey(active.key, entryKey)) {
      activeReason = active.reason;
      break;
    }
  }

  let branch: string | null = null;
  let status: ManagedWorktreeStatus;

  if (activeReason) {
    status = "active";
    if (!isDangling) {
      branch = await readWorktreeBranch(realEntry, environment);
    }
  } else if (isDangling) {
    const empty = await isDirectoryEmptyExceptDsStore(realEntry);
    status = empty ? "clean" : "dirty";
  } else {
    branch = await readWorktreeBranch(realEntry, environment);
    status = await classifyCleanOrDirty(realEntry, repoRoot, environment);
  }

  return {
    path: realEntry,
    repoName,
    repoBucket,
    repoRoot,
    branch,
    poolRoot: poolRoot.realPath,
    status,
    isLegacyLocation: poolRoot.isLegacy,
    isRecent,
    isDangling,
    mtimeMs,
    sizeBytes: null,
    activeReason,
  };
}

async function readWorktreeBranch(
  worktreePath: string,
  environment: NodeJS.ProcessEnv,
): Promise<string | null> {
  try {
    const { stdout } = await execGit(
      worktreePath,
      ["symbolic-ref", "--short", "HEAD"],
      environment,
    );
    const trimmed = stdout.trim();
    if (trimmed) return trimmed;
  } catch {
    // Detached HEAD or unreadable; fall back to short rev.
  }
  try {
    const { stdout } = await execGit(worktreePath, ["rev-parse", "--short", "HEAD"], environment);
    const rev = stdout.trim();
    return rev ? `HEAD@${rev}` : null;
  } catch {
    return null;
  }
}

const MERGE_TARGET_REFS = ["HEAD", "main", "master", "origin/main", "origin/master"] as const;
const ARCHIVED_WORKTREE_REF_PREFIX = "refs/codexhost/archived-worktrees";

async function findUnreachableDetachedHeadCommit(
  worktreePath: string,
  repoRoot: string,
  environment: NodeJS.ProcessEnv,
): Promise<string | null> {
  // If HEAD is attached to a branch ref, commits remain reachable from that branch.
  const isAttached = await execGit(worktreePath, ["symbolic-ref", "--quiet", "HEAD"], environment)
    .then(() => true)
    .catch(() => false);
  if (isAttached) return null;

  const headCommit = await execGit(worktreePath, ["rev-parse", "HEAD"], environment)
    .then(({ stdout }) => stdout.trim())
    .catch(() => "");
  if (!headCommit) return null;

  try {
    const { stdout } = await execGit(
      repoRoot,
      ["for-each-ref", `--contains=${headCommit}`, "--format=%(refname)"],
      environment,
    );
    return stdout.trim().length === 0 ? headCommit : null;
  } catch {
    // Conservative: if reachability cannot be verified, treat HEAD commit as unreachable.
    return headCommit;
  }
}

function archivedWorktreeRefName(worktreePath: string, commitSha: string): string {
  const safeSlug =
    path
      .basename(worktreePath)
      .toLowerCase()
      .replace(/[^a-z0-9-]+/gu, "-")
      .replace(/^-+|-+$/gu, "")
      .slice(0, 48) || "worktree";
  return `${ARCHIVED_WORKTREE_REF_PREFIX}/${safeSlug}-${commitSha.slice(0, 12)}`;
}

async function classifyCleanOrDirty(
  worktreePath: string,
  repoRoot: string | null,
  environment: NodeJS.ProcessEnv,
): Promise<Exclude<ManagedWorktreeStatus, "active">> {
  let statusOutput: string;
  try {
    const result = await execGit(worktreePath, ["status", "--porcelain=v1"], environment);
    statusOutput = result.stdout.trim();
  } catch {
    // Conservative fallback when Git status cannot be determined.
    return "dirty";
  }
  if (statusOutput.length > 0) return "dirty";

  if (!repoRoot) return "clean";
  try {
    const { stdout: headRaw } = await execGit(worktreePath, ["rev-parse", "HEAD"], environment);
    const wtCommit = headRaw.trim();
    if (!wtCommit) return "clean";
    for (const ref of MERGE_TARGET_REFS) {
      const merged = await execGit(
        repoRoot,
        ["merge-base", "--is-ancestor", wtCommit, ref],
        environment,
      )
        .then(() => true)
        .catch(() => false);
      if (merged) return "clean-merged";
    }
    const unreachableCommit = await findUnreachableDetachedHeadCommit(
      worktreePath,
      repoRoot,
      environment,
    );
    if (unreachableCommit) return "dirty";
    return "clean";
  } catch {
    return "clean";
  }
}

/**
 * Scan current, cross-volume, and legacy managed worktree pools.
 * Supports two-phase loading: `includeSizes: false` returns status quickly without crawling
 * `node_modules`/`target`; `includeSizes: true` fills `sizeBytes` with bounded concurrency.
 */
export async function listManagedWorktrees(
  params: WorktreeStorageListParams = {},
  options: WorktreeStorageOptions = {},
): Promise<WorktreeStorageListResult> {
  const environment = options.environment ?? process.env;
  const platform = options.platform ?? process.platform;
  const now = (options.now ?? Date.now)();
  const includeSizes = params.includeSizes === true;
  const forceRefresh = params.forceRefresh === true;

  const poolRoots = await discoverCandidatePoolRoots(options);
  const rawTargets: Array<{
    readonly entryPath: string;
    readonly repoBucket: string;
    readonly poolRoot: ScannedPoolRoot;
  }> = [];
  const seenEntries = new Set<string>();

  for (const poolRoot of poolRoots) {
    const buckets = await readdir(poolRoot.realPath, { withFileTypes: true }).catch(() => []);
    for (const bucket of buckets) {
      if (!bucket.isDirectory() || bucket.isSymbolicLink() || bucket.name.startsWith(".")) continue;
      const bucketPath = path.join(poolRoot.realPath, bucket.name);
      const children = await readdir(bucketPath, { withFileTypes: true }).catch(() => []);
      for (const child of children) {
        if (!child.isDirectory() || child.isSymbolicLink() || child.name.startsWith(".")) continue;
        const entryPath = path.join(bucketPath, child.name);
        const key = await resolvePathComparisonKey(entryPath);
        if (seenEntries.has(key)) continue;
        seenEntries.add(key);
        rawTargets.push({ entryPath, repoBucket: bucket.name, poolRoot });
      }
    }
  }

  const activePaths = rawTargets.length > 0 ? await resolveActivePathKeys(options) : [];

  const inspected = await mapWithConcurrency(rawTargets, SIZE_CALCULATION_CONCURRENCY, (target) =>
    inspectManagedWorktreeEntry({
      entryPath: target.entryPath,
      repoBucket: target.repoBucket,
      poolRoot: target.poolRoot,
      activePaths,
      now,
      environment,
    }),
  );

  const entries = inspected.filter((item): item is ManagedWorktreeEntry => item !== undefined);

  let sizesIncluded = false;
  if (includeSizes) {
    sizesIncluded = true;
    if (entries.length > 0) {
      await mapWithConcurrency(entries, SIZE_CALCULATION_CONCURRENCY, async (entry) => {
        if (options.signal?.aborted) return;
        entry.sizeBytes = await measureDirectoryBytes(entry.path, {
          platform,
          now,
          forceRefresh,
          ...(options.signal ? { signal: options.signal } : {}),
        });
      });
    }
  } else if (entries.length > 0 && !forceRefresh) {
    let allCached = true;
    for (const entry of entries) {
      const cached = readCachedDirectoryBytes(entry.path, now);
      if (cached === null) {
        allCached = false;
        break;
      }
      entry.sizeBytes = cached;
    }
    if (allCached) {
      sizesIncluded = true;
    } else {
      for (const entry of entries) entry.sizeBytes = null;
    }
  }

  entries.sort(
    (a, b) =>
      a.repoName.localeCompare(b.repoName) || b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path),
  );

  let cleanableCount = 0;
  let recentCleanCount = 0;
  let dirtyCount = 0;
  let activeCount = 0;
  let legacyCount = 0;
  let totalBytes = 0;
  let cleanableBytes = 0;

  for (const entry of entries) {
    if (entry.isLegacyLocation) legacyCount += 1;
    if (entry.status === "active") {
      activeCount += 1;
    } else if (entry.status === "dirty") {
      dirtyCount += 1;
    } else if (entry.isRecent) {
      recentCleanCount += 1;
    } else {
      cleanableCount += 1;
      if (entry.sizeBytes !== null) cleanableBytes += entry.sizeBytes;
    }
    if (entry.sizeBytes !== null) totalBytes += entry.sizeBytes;
  }

  return {
    entries,
    scannedRoots: poolRoots.map((root) => root.realPath),
    totalCount: entries.length,
    cleanableCount,
    recentCleanCount,
    dirtyCount,
    activeCount,
    legacyCount,
    sizesIncluded,
    totalBytes: sizesIncluded ? totalBytes : null,
    cleanableBytes: sizesIncluded ? cleanableBytes : null,
  };
}

function isEnotemptyError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: unknown; message?: unknown; stderr?: unknown };
  if (candidate.code === "ENOTEMPTY") return true;
  const text = `${String(candidate.message ?? "")} ${String(candidate.stderr ?? "")}`;
  return /ENOTEMPTY|Directory not empty/iu.test(text);
}

async function stripDsStoreFiles(root: string, maxDepth = 3): Promise<void> {
  const walk = async (dir: string, depth: number): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isFile() && entry.name === ".DS_Store") {
        await rm(fullPath, { force: true }).catch(() => undefined);
      } else if (entry.isDirectory() && depth < maxDepth) {
        await walk(fullPath, depth + 1);
      }
    }
  };
  await walk(root, 0);
}

async function precleanIgnoredHeavyDirs(
  worktreePath: string,
  isDangling: boolean,
  environment: NodeJS.ProcessEnv,
): Promise<void> {
  const targets: string[] = [];
  const collect = async (dir: string, depth: number): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      if (entry.name === ".git") continue;
      const fullPath = path.join(dir, entry.name);
      if (HEAVY_IGNORED_DIR_NAMES.has(entry.name)) {
        if (isDangling) {
          targets.push(fullPath);
        } else {
          const rel = path.relative(worktreePath, fullPath);
          const ignored = await execGit(worktreePath, ["check-ignore", "-q", rel], environment)
            .then(() => true)
            .catch(() => false);
          if (ignored) targets.push(fullPath);
        }
      } else if (depth < 2) {
        await collect(fullPath, depth + 1);
      }
    }
  };
  await collect(worktreePath, 0);
  await Promise.all(
    targets.map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)),
  );
  await stripDsStoreFiles(worktreePath, 2);
}

async function rmDirWithRetry(target: string): Promise<void> {
  try {
    await rm(target, { recursive: true, force: true });
  } catch (error) {
    if (!isEnotemptyError(error)) throw error;
    await stripDsStoreFiles(target, 3);
    await sleep(ENOTEMPTY_RETRY_DELAY_MS);
    await rm(target, { recursive: true, force: true });
  }
}

async function removeSingleWorktree(
  entry: ManagedWorktreeEntry,
  forceDirty: boolean,
  environment: NodeJS.ProcessEnv,
): Promise<void> {
  await precleanIgnoredHeavyDirs(entry.path, entry.isDangling, environment);

  if (!entry.isDangling && entry.repoRoot) {
    const repoRoot = entry.repoRoot;
    const args = ["worktree", "remove", ...(forceDirty ? ["--force"] : []), entry.path];
    await withRepoGitLock(repoRoot, async () => {
      // Never silently lose unique commits on a detached HEAD: archive them to a retention ref first.
      const unreachableCommit = await findUnreachableDetachedHeadCommit(
        entry.path,
        repoRoot,
        environment,
      );
      if (unreachableCommit) {
        const archiveRef = archivedWorktreeRefName(entry.path, unreachableCommit);
        await execGit(repoRoot, ["update-ref", archiveRef, unreachableCommit], environment);
      }
      try {
        await execGit(repoRoot, args, environment, GIT_REMOVE_TIMEOUT_MS);
      } catch (firstError) {
        if (isEnotemptyError(firstError)) {
          await stripDsStoreFiles(entry.path, 3);
          await sleep(ENOTEMPTY_RETRY_DELAY_MS);
          try {
            await execGit(repoRoot, args, environment, GIT_REMOVE_TIMEOUT_MS);
          } catch {
            await rmDirWithRetry(entry.path);
          }
        } else {
          const errText = `${String((firstError as Error).message ?? "")} ${String((firstError as { stderr?: string }).stderr ?? "")}`;
          if (/is not a working tree/iu.test(errText)) {
            await rmDirWithRetry(entry.path);
          } else {
            throw firstError;
          }
        }
      }
    });
  } else {
    await rmDirWithRetry(entry.path);
  }
}

async function tryRemoveEmptyDir(dir: string): Promise<boolean> {
  const entries = await readdir(dir).catch(() => undefined);
  if (!entries) return false;
  if (entries.length === 1 && entries[0] === ".DS_Store") {
    await rm(path.join(dir, ".DS_Store"), { force: true }).catch(() => undefined);
  } else if (entries.length > 0) {
    return false;
  }
  return rmdir(dir).then(
    () => true,
    () => false,
  );
}

/**
 * Safely remove managed worktrees while preserving all local Git branches and commits.
 * - `mode: "safe"` skips `active`, `dirty`, and recent (< 24h unless `includeRecent: true`) entries.
 * - `paths` mode rejects unknown/external paths, always rejects `active`, and requires `forceDirty: true` for `dirty`.
 */
export async function cleanManagedWorktrees(
  params: WorktreeStorageCleanParams,
  options: WorktreeStorageOptions = {},
): Promise<WorktreeStorageCleanResult> {
  const environment = options.environment ?? process.env;
  const scan = await listManagedWorktrees({ includeSizes: false }, options);
  const byKey = new Map<string, ManagedWorktreeEntry>();
  for (const entry of scan.entries) {
    byKey.set(normalizePathKey(entry.path), entry);
  }

  const items: WorktreeStorageCleanItemResult[] = [];
  const targetsToRemove: Array<{
    readonly entry: ManagedWorktreeEntry;
    readonly forceDirty: boolean;
  }> = [];

  if ("mode" in params && params.mode === "safe") {
    const includeRecent = params.includeRecent === true;
    for (const entry of scan.entries) {
      if (entry.status === "active") {
        items.push({ path: entry.path, status: "skipped", reason: "active" });
        continue;
      }
      if (entry.status === "dirty") {
        items.push({ path: entry.path, status: "skipped", reason: "dirty" });
        continue;
      }
      if (entry.isRecent && !includeRecent) {
        items.push({ path: entry.path, status: "skipped", reason: "recent" });
        continue;
      }
      targetsToRemove.push({ entry, forceDirty: false });
    }
  } else {
    const forceDirty = params.forceDirty === true;
    const seen = new Set<string>();
    for (const requestedPath of params.paths) {
      const key = await resolvePathComparisonKey(requestedPath);
      if (seen.has(key)) continue;
      seen.add(key);
      const entry = byKey.get(key);
      if (!entry) {
        throw new DelegationControlError(
          "FORBIDDEN",
          `Path is not a recognized managed worktree: ${requestedPath}`,
        );
      }
      if (entry.status === "active") {
        throw new DelegationControlError(
          "CONFLICT",
          `Worktree is currently active and cannot be removed: ${entry.path}`,
        );
      }
      if (entry.status === "dirty" && !forceDirty) {
        throw new DelegationControlError(
          "CONFLICT",
          `Worktree has uncommitted changes (pass forceDirty to remove): ${entry.path}`,
        );
      }
      targetsToRemove.push({ entry, forceDirty: entry.status === "dirty" && forceDirty });
    }
  }

  let removedCount = 0;
  let failedCount = 0;
  let freedBytes = 0;
  const reposToPrune = new Set<string>();
  const touchedBuckets = new Set<string>();
  const touchedLegacyRoots = new Set<string>();

  const platform = options.platform ?? process.platform;
  const now = (options.now ?? Date.now)();
  const bytesBeforeList = await mapWithConcurrency(
    targetsToRemove,
    SIZE_CALCULATION_CONCURRENCY,
    ({ entry }) => measureDirectoryBytes(entry.path, { platform, now }).catch(() => 0),
  );

  for (let i = 0; i < targetsToRemove.length; i += 1) {
    const { entry, forceDirty } = targetsToRemove[i]!;
    const bytesBefore = bytesBeforeList[i] ?? 0;
    const entryKey = await resolvePathComparisonKey(entry.path);
    const liveActivePaths = await resolveActivePathKeys(options);
    if (liveActivePaths.some((active) => isSameOrWithinKey(active.key, entryKey))) {
      items.push({ path: entry.path, status: "skipped", reason: "active" });
      continue;
    }
    try {
      await removeSingleWorktree(entry, forceDirty, environment);
      removedCount += 1;
      freedBytes += bytesBefore;
      items.push({ path: entry.path, status: "removed", freedBytes: bytesBefore });
      if (entry.repoRoot) reposToPrune.add(entry.repoRoot);
      touchedBuckets.add(path.dirname(entry.path));
      if (entry.isLegacyLocation) touchedLegacyRoots.add(entry.poolRoot);
    } catch (error) {
      failedCount += 1;
      items.push({
        path: entry.path,
        status: "failed",
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const prunedRepos: string[] = [];
  for (const repoRoot of reposToPrune) {
    const info = await stat(repoRoot).catch(() => undefined);
    if (!info?.isDirectory()) continue;
    try {
      await withRepoGitLock(repoRoot, () =>
        execGit(repoRoot, ["worktree", "prune"], environment, GIT_TIMEOUT_MS),
      );
      prunedRepos.push(repoRoot);
    } catch {
      // Best-effort prune.
    }
  }

  for (const bucketDir of touchedBuckets) {
    await tryRemoveEmptyDir(bucketDir);
  }
  for (const legacyRoot of touchedLegacyRoots) {
    await tryRemoveEmptyDir(legacyRoot);
  }
  for (const item of items) {
    if (item.status === "removed") {
      invalidateDirectorySizeCache(item.path);
    }
  }

  const skippedCount = items.filter((item) => item.status === "skipped").length;
  return {
    removedCount,
    skippedCount,
    failedCount,
    freedBytes,
    prunedRepos,
    items,
  };
}

async function resolveActiveHostBuildKeys(
  buildsDir: string,
  extraActiveDirs?: readonly string[],
): Promise<Set<string>> {
  const keys = new Set<string>();
  const buildsReal = await realpath(buildsDir).catch(() => path.resolve(buildsDir));
  const buildsKey = normalizePathKey(buildsReal);

  const registerIfInsideBuilds = async (candidate: string | undefined): Promise<void> => {
    if (!candidate || !path.isAbsolute(candidate)) return;
    const resolved = await resolveRealPathBestEffort(candidate);
    const resolvedKey = normalizePathKey(resolved);
    if (!isSameOrWithinKey(resolvedKey, buildsKey) || resolvedKey === buildsKey) return;
    const rel = path.relative(buildsReal, resolved);
    const firstSegment = rel.split(path.sep)[0];
    if (firstSegment) {
      keys.add(normalizePathKey(path.join(buildsReal, firstSegment)));
    }
  };

  await registerIfInsideBuilds(process.argv[1]);
  try {
    await registerIfInsideBuilds(fileURLToPath(import.meta.url));
  } catch {
    // Ignore non-file URLs.
  }
  for (const dir of extraActiveDirs ?? []) {
    await registerIfInsideBuilds(dir);
  }
  return keys;
}

async function discoverCleanableCacheTargets(
  dataDir: string,
  options: WorktreeStorageOptions,
  sizing: { readonly includeSizes: boolean; readonly forceRefresh: boolean; readonly now: number },
): Promise<CleanableCacheTarget[]> {
  const platform = options.platform ?? process.platform;
  const targets: Array<{ readonly category: StorageCacheCategoryId; readonly path: string }> = [];

  // 1. Stale host-builds snapshots (keep running build + newest 1 snapshot + `.preparing-*`).
  const buildsDir = path.join(dataDir, "host-builds");
  const buildsEntries = await readdir(buildsDir, { withFileTypes: true }).catch(() => []);
  if (buildsEntries.length > 0) {
    const activeKeys = await resolveActiveHostBuildKeys(buildsDir, options.activeHostBuildDirs);
    const snapshots: Array<{ path: string; key: string; mtimeMs: number }> = [];
    for (const entry of buildsEntries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith(".preparing-")) {
        continue;
      }
      const fullPath = path.join(buildsDir, entry.name);
      const info = await stat(fullPath).catch(() => undefined);
      if (!info?.isDirectory()) continue;
      const real = await realpath(fullPath).catch(() => fullPath);
      snapshots.push({ path: real, key: normalizePathKey(real), mtimeMs: info.mtimeMs });
    }
    snapshots.sort((a, b) => b.mtimeMs - a.mtimeMs || b.path.localeCompare(a.path));
    const newestKey = snapshots[0]?.key;
    for (const snap of snapshots) {
      if (snap.key === newestKey || activeKeys.has(snap.key)) continue;
      targets.push({ category: "host-builds", path: snap.path });
    }
  }

  // 2. Outdated usage-statistics/v<N> directories (< USAGE_CACHE_VERSION).
  const usageDir = path.join(dataDir, "usage-statistics");
  const usageEntries = await readdir(usageDir, { withFileTypes: true }).catch(() => []);
  for (const entry of usageEntries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const match = /^v(\d+)$/u.exec(entry.name);
    if (!match?.[1] || Number(match[1]) >= USAGE_CACHE_VERSION) continue;
    targets.push({ category: "usage-statistics-old", path: path.join(usageDir, entry.name) });
  }

  // 3. Safe top-level recovery/backup/legacy-web directories.
  for (const category of SAFE_CACHE_TOP_DIRS) {
    const fullPath = path.join(dataDir, category);
    const info = await lstat(fullPath).catch(() => undefined);
    if (!info?.isDirectory() || info.isSymbolicLink()) continue;
    targets.push({ category, path: fullPath });
  }

  if (!sizing.includeSizes) {
    return targets.map((target) => ({
      ...target,
      sizeBytes: sizing.forceRefresh ? null : readCachedDirectoryBytes(target.path, sizing.now),
    }));
  }

  return mapWithConcurrency(targets, SIZE_CALCULATION_CONCURRENCY, async (target) => ({
    ...target,
    sizeBytes: await measureDirectoryBytes(target.path, {
      platform,
      now: sizing.now,
      forceRefresh: sizing.forceRefresh,
      ...(options.signal ? { signal: options.signal } : {}),
    }),
  }));
}

/**
 * Compute CodexHost data directory summary (excluding legacy `worktrees/`) and safe cache list.
 * Supports fast mode (`includeSizes: false`) that skips recursive directory crawling unless
 * fresh cached sizes are already available in memory.
 */
export async function getStorageSummary(
  params: StorageSummaryParams = {},
  options: WorktreeStorageOptions = {},
): Promise<StorageSummaryResult> {
  const environment = options.environment ?? process.env;
  const platform = options.platform ?? process.platform;
  const now = (options.now ?? Date.now)();
  const dataDir = codexhostDataDirectory(environment);
  const legacyWorktreesDir = legacyManagedWorktreesRoot(environment);
  const skipWorktrees = new Set([LEGACY_WORKTREES_SUBDIR]);
  const wantSizes = params.includeSizes !== false;
  const forceRefresh = params.forceRefresh === true;

  const [legacyInfo, cacheTargets] = await Promise.all([
    lstat(legacyWorktreesDir).catch(() => undefined),
    discoverCleanableCacheTargets(dataDir, options, {
      includeSizes: wantSizes,
      forceRefresh,
      now,
    }),
  ]);

  let dataDirBytes: number | null;
  if (wantSizes) {
    dataDirBytes = await measureDirectoryBytes(dataDir, {
      skipTopLevelNames: skipWorktrees,
      platform,
      now,
      forceRefresh,
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } else {
    dataDirBytes = forceRefresh ? null : readCachedDirectoryBytes(dataDir, now, skipWorktrees);
  }

  const allTargetsSized = cacheTargets.every((target) => target.sizeBytes !== null);
  const sizesIncluded = dataDirBytes !== null && allTargetsSized;

  const byCategory = new Map<
    StorageCacheCategoryId,
    { itemCount: number; sizeBytes: number | null }
  >();
  let cleanableCacheBytes = 0;
  let cleanableCacheCount = 0;
  for (const target of cacheTargets) {
    cleanableCacheCount += 1;
    if (sizesIncluded && target.sizeBytes !== null) {
      cleanableCacheBytes += target.sizeBytes;
    }
    const current = byCategory.get(target.category) ?? {
      itemCount: 0,
      sizeBytes: sizesIncluded ? 0 : null,
    };
    current.itemCount += 1;
    if (sizesIncluded && current.sizeBytes !== null && target.sizeBytes !== null) {
      current.sizeBytes += target.sizeBytes;
    } else {
      current.sizeBytes = null;
    }
    byCategory.set(target.category, current);
  }

  const cacheCategories: StorageCacheCategory[] = [...byCategory.entries()].map(([id, stats]) => ({
    id,
    itemCount: stats.itemCount,
    sizeBytes: sizesIncluded ? stats.sizeBytes : null,
  }));

  return {
    dataDir,
    sizesIncluded,
    dataDirBytes: sizesIncluded ? dataDirBytes : null,
    hasLegacyWorktrees: legacyInfo?.isDirectory() === true,
    cleanableCacheBytes: sizesIncluded ? cleanableCacheBytes : null,
    cleanableCacheCount,
    cacheCategories,
  };
}

/** Clean safe cache directories under CodexHost data dir without touching core user data. */
export async function cleanStorageCache(
  params: StorageCacheCleanParams = {},
  options: WorktreeStorageOptions = {},
): Promise<StorageCacheCleanResult> {
  const environment = options.environment ?? process.env;
  const now = (options.now ?? Date.now)();
  const dataDir = codexhostDataDirectory(environment);
  const dataReal = await realpath(dataDir).catch(() => path.resolve(dataDir));
  const dataKey = normalizePathKey(dataReal);

  const allowedCategories = params.categories ? new Set(params.categories) : null;
  const targets = await discoverCleanableCacheTargets(dataDir, options, {
    includeSizes: true,
    forceRefresh: false,
    now,
  });

  let removedCount = 0;
  let skippedCount = 0;
  let failedCount = 0;
  let freedBytes = 0;
  const removedPaths: string[] = [];

  for (const target of targets) {
    if (allowedCategories && !allowedCategories.has(target.category)) {
      skippedCount += 1;
      continue;
    }
    const realTarget = await realpath(target.path).catch(() => undefined);
    if (!realTarget) {
      skippedCount += 1;
      continue;
    }
    const targetKey = normalizePathKey(realTarget);
    if (!isSameOrWithinKey(targetKey, dataKey) || targetKey === dataKey) {
      skippedCount += 1;
      continue;
    }
    try {
      await rmDirWithRetry(realTarget);
      removedCount += 1;
      freedBytes += target.sizeBytes ?? 0;
      removedPaths.push(realTarget);
    } catch {
      failedCount += 1;
    }
  }

  if (removedCount > 0) {
    clearWorktreeStorageSizeCache();
  }

  return {
    removedCount,
    skippedCount,
    failedCount,
    freedBytes,
    removedPaths,
  };
}

/**
 * Open a controlled storage directory in the OS file manager using non-shell spawning.
 * Strictly limited to `dataDir` (exact), configured/default/legacy worktree roots, and scanned
 * managed repo buckets or worktree directories, rejecting symlinks that escape the allowlist.
 */
export async function openStorageFolder(
  params: StorageOpenFolderParams,
  options: WorktreeStorageOptions = {},
): Promise<StorageOpenFolderResult> {
  const environment = options.environment ?? process.env;
  const platform = options.platform ?? process.platform;
  if (!isAbsoluteStoragePath(params.path) || !path.isAbsolute(params.path)) {
    throw new DelegationControlError(
      "INVALID_ARGUMENT",
      "A valid absolute directory path is required.",
    );
  }

  const settings = await getWorktreeStorageSettings(environment);
  const poolRoots = await discoverCandidatePoolRoots(options);

  // Build exact-match allowlist (dataDir + configured/default/legacy roots + pool roots)
  // plus prefix-match allowlist for managed buckets (depth 1) & worktrees (depth 2) inside pool roots.
  const exactAllowedKeys = new Set<string>();
  const addExact = async (dir: string | null): Promise<void> => {
    if (!dir) return;
    for (const key of await pathKeyVariants(dir)) exactAllowedKeys.add(key);
  };
  const baseDirs = [settings.dataDir, settings.effectiveDir, settings.defaultDir];
  const extraDirs = [settings.configuredDir, settings.legacyDir];
  for (const dir of [...baseDirs, ...extraDirs, ...(options.extraAllowedOpenDirs ?? [])])
    await addExact(dir);

  const poolRootKeys: string[] = [];
  for (const pool of poolRoots) {
    await addExact(pool.path);
    await addExact(pool.realPath);
    poolRootKeys.push(pool.key);
  }

  const isAllowedKey = (candidateKey: string): boolean => {
    if (exactAllowedKeys.has(candidateKey)) return true;
    for (const rootKey of poolRootKeys) {
      if (!isSameOrWithinKey(candidateKey, rootKey)) continue;
      const rel = path.relative(rootKey, candidateKey);
      const depth = rel ? rel.split(path.sep).filter(Boolean).length : 0;
      if (depth === 1 || depth === 2) return true;
    }
    return false;
  };

  const resolvedInput = path.resolve(params.path);
  const lexicalKey = normalizePathKey(resolvedInput);
  const bestEffortReal = await resolveRealPathBestEffort(resolvedInput);
  const bestEffortKey = normalizePathKey(bestEffortReal);

  if (!isAllowedKey(lexicalKey) && !isAllowedKey(bestEffortKey)) {
    throw new DelegationControlError(
      "FORBIDDEN",
      "Path is outside the allowed CodexHost storage directories.",
    );
  }

  // If the path exists, verify its realpath does NOT escape the allowlist via symlink.
  const targetLstat = await lstat(resolvedInput).catch(() => undefined);
  if (targetLstat) {
    const realTarget = await realpath(resolvedInput).catch(() => undefined);
    if (!realTarget) {
      throw new DelegationControlError(
        "FORBIDDEN",
        "Target directory symlink could not be resolved.",
      );
    }
    const realKey = normalizePathKey(realTarget);
    if (!isAllowedKey(realKey)) {
      throw new DelegationControlError(
        "FORBIDDEN",
        "Target path resolves outside the allowed CodexHost storage directories.",
      );
    }
    const targetStat = await stat(realTarget).catch(() => undefined);
    if (!targetStat?.isDirectory()) {
      throw new DelegationControlError("INVALID_ARGUMENT", "Target path is not a directory.");
    }
    const commandSpec = buildGroupLocalFileOpenCommand(realTarget, "open", {
      isDirectory: true,
      platform,
    });
    const opener = options.opener ?? defaultGroupLocalFileOpener;
    await opener({ ...commandSpec, platform });
    return { opened: true, resolvedPath: realTarget };
  }

  // Target does not exist yet: try its immediate parent ONLY if that parent is also allowlisted and exists.
  const parent = path.dirname(resolvedInput);
  if (parent !== resolvedInput) {
    const realParent = await realpath(parent).catch(() => undefined);
    if (realParent && isAllowedKey(normalizePathKey(realParent))) {
      const parentStat = await stat(realParent).catch(() => undefined);
      if (parentStat?.isDirectory()) {
        const commandSpec = buildGroupLocalFileOpenCommand(realParent, "open", {
          isDirectory: true,
          platform,
        });
        const opener = options.opener ?? defaultGroupLocalFileOpener;
        await opener({ ...commandSpec, platform });
        return { opened: true, resolvedPath: realParent, fallbackToAncestor: true };
      }
    }
  }

  return {
    opened: false,
    resolvedPath: resolvedInput,
    reason: "not-found",
  };
}
