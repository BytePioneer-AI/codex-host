/** Fast, spawn-free linked Git worktree metadata reader for local session summaries. */
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import type { SessionWorktreeInfo } from "@codexhost/shared-contracts";

const MAX_GITFILE_BYTES = 4_096;
const MAX_HEAD_BYTES = 1_024;
const MAX_ANCESTOR_DEPTH = 16;
const CACHE_TTL_MS = 30_000;
const MAX_CACHE_ENTRIES = 256;
const MAX_CONCURRENT_INSPECTIONS = 4;
const MAX_INVALIDATION_RETRIES = 2;
const MAX_RECENT_INVALIDATIONS = 256;

const CODEXHOST_WORKTREES_DIR_ENV = "CODEXHOST_WORKTREES_DIR";
const CODEXHOST_DATA_DIR_ENV = "CODEXHOST_DATA_DIR";
const WORKTREE_STORAGE_SETTINGS_FILE = "worktree-storage-v1.json";
const FALLBACK_MANAGED_WORKTREES_DIR = ".codexhost-worktrees";

interface CacheEntry {
  readonly expiresAt: number;
  readonly value: SessionWorktreeInfo | null;
}

interface ConfiguredRootCacheEntry {
  readonly expiresAt: number;
  readonly value: string | undefined;
}

interface InFlightEntry {
  readonly promise: Promise<SessionWorktreeInfo | null>;
  readonly entryKey: string;
  readonly startSeq: number;
}

interface InvalidationRecord {
  readonly seq: number;
  readonly targetKeys: readonly string[];
}

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, InFlightEntry>();
const configuredRootCache = new Map<string, ConfiguredRootCacheEntry>();
const recentInvalidations: InvalidationRecord[] = [];
let invalidationSeq = 0;
let activeInspections = 0;
const inspectionWaiters: Array<() => void> = [];

function clearRecentInvalidationsIfIdle(): void {
  if (inFlight.size === 0 && recentInvalidations.length > 0) {
    recentInvalidations.length = 0;
  }
}

function wasInvalidatedByCanonicalPath(
  startSeq: number,
  candidateKeys: readonly string[],
): boolean {
  for (let i = recentInvalidations.length - 1; i >= 0; i -= 1) {
    const record = recentInvalidations[i]!;
    if (record.seq <= startSeq) break;
    if (
      record.targetKeys.some((targetKey) =>
        candidateKeys.some((candidateKey) => isSameOrSubpathKey(candidateKey, targetKey)),
      )
    ) {
      return true;
    }
  }
  return false;
}

function normalizeKey(p: string): string {
  const resolved = resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function makeFlightKey(key: string, environment: NodeJS.ProcessEnv): string {
  const explicit = environment[CODEXHOST_WORKTREES_DIR_ENV]?.trim() ?? "";
  const dataDir = environment[CODEXHOST_DATA_DIR_ENV]?.trim() ?? "";
  return `${key}\0${explicit}\0${dataDir}`;
}

function isSameOrSubpathKey(candidateKey: string, targetKey: string): boolean {
  if (candidateKey === targetKey) return true;
  const prefix = targetKey.endsWith(sep) ? targetKey : `${targetKey}${sep}`;
  return candidateKey.startsWith(prefix);
}

function putCacheEntry(key: string, value: SessionWorktreeInfo | null): void {
  cache.delete(key);
  if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, value });
}

async function runWithInspectionLimit<T>(task: () => Promise<T>): Promise<T> {
  if (activeInspections >= MAX_CONCURRENT_INSPECTIONS) {
    await new Promise<void>((resolveWaiter) => {
      inspectionWaiters.push(resolveWaiter);
    });
  }
  activeInspections += 1;
  try {
    return await task();
  } finally {
    activeInspections -= 1;
    const next = inspectionWaiters.shift();
    if (next) next();
  }
}

function isWithinDirectory(candidateKey: string, rootKey: string): boolean {
  const rel = relative(rootKey, candidateKey);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
  return rel.split(sep).filter(Boolean).length >= 2;
}

function safeRealpathBestEffortSync(target: string): string {
  const resolved = resolve(target);
  try {
    return realpathSync(resolved);
  } catch {
    const tail: string[] = [];
    let current = resolved;
    for (;;) {
      const parent = dirname(current);
      if (parent === current) return resolved;
      tail.push(basename(current));
      current = parent;
      try {
        return join(realpathSync(current), ...tail.reverse());
      } catch {
        // Walk upward until an existing ancestor resolves.
      }
    }
  }
}

function pathKeyVariantsSync(target: string): string[] {
  const resolvedKey = normalizeKey(target);
  const realKey = normalizeKey(safeRealpathBestEffortSync(target));
  return realKey === resolvedKey ? [resolvedKey] : [resolvedKey, realKey];
}

function resolveCodexhostDataDir(environment: NodeJS.ProcessEnv): string {
  const raw = environment[CODEXHOST_DATA_DIR_ENV]?.trim();
  return raw ? resolve(raw) : join(homedir(), ".codexhost");
}

function parseConfiguredWorktreesRoot(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const record = parsed as Record<string, unknown>;
    if (record.version !== 1 || typeof record.worktreesDir !== "string") return undefined;
    const trimmed = record.worktreesDir.trim();
    if (!trimmed || !isAbsolute(trimmed)) return undefined;
    return resolve(trimmed);
  } catch {
    return undefined;
  }
}

function readConfiguredWorktreesRootSync(environment: NodeJS.ProcessEnv): string | undefined {
  const dataDir = resolveCodexhostDataDir(environment);
  const now = Date.now();
  const hit = configuredRootCache.get(dataDir);
  if (hit && hit.expiresAt > now) return hit.value;
  const settingsPath = join(dataDir, WORKTREE_STORAGE_SETTINGS_FILE);
  const value = parseConfiguredWorktreesRoot(readSmallFileSync(settingsPath, MAX_GITFILE_BYTES));
  configuredRootCache.set(dataDir, { expiresAt: Date.now() + CACHE_TTL_MS, value });
  return value;
}

async function readConfiguredWorktreesRoot(
  environment: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  const dataDir = resolveCodexhostDataDir(environment);
  const now = Date.now();
  const hit = configuredRootCache.get(dataDir);
  if (hit && hit.expiresAt > now) return hit.value;
  const settingsPath = join(dataDir, WORKTREE_STORAGE_SETTINGS_FILE);
  const value = parseConfiguredWorktreesRoot(await readSmallFile(settingsPath, MAX_GITFILE_BYTES));
  configuredRootCache.set(dataDir, { expiresAt: Date.now() + CACHE_TTL_MS, value });
  return value;
}

async function safeRealpathBestEffort(target: string): Promise<string> {
  const resolved = resolve(target);
  try {
    return await realpath(resolved);
  } catch {
    const tail: string[] = [];
    let current = resolved;
    for (;;) {
      const parent = dirname(current);
      if (parent === current) return resolved;
      tail.push(basename(current));
      current = parent;
      try {
        return join(await realpath(current), ...tail.reverse());
      } catch {
        // Walk upward until an existing ancestor resolves.
      }
    }
  }
}

async function pathKeyVariants(target: string): Promise<string[]> {
  const resolvedKey = normalizeKey(target);
  const realKey = normalizeKey(await safeRealpathBestEffort(target));
  return realKey === resolvedKey ? [resolvedKey] : [resolvedKey, realKey];
}

function isWithinConventionalManagedPool(candidatePath: string): boolean {
  const parsed = parse(candidatePath);
  const remainder = candidatePath.slice(parsed.root.length);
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

function isManagedWorktreePath(
  worktreeRoot: string,
  environment: NodeJS.ProcessEnv = process.env,
): boolean {
  const worktreeKeys = pathKeyVariantsSync(worktreeRoot);
  const dataDir = resolveCodexhostDataDir(environment);
  const explicit = environment[CODEXHOST_WORKTREES_DIR_ENV]?.trim();
  const configured = readConfiguredWorktreesRootSync(environment);
  const candidateRoots = [
    explicit ? resolve(explicit) : undefined,
    configured,
    `${dataDir}-worktrees`,
    join(dataDir, "worktrees"),
  ];
  for (const root of candidateRoots) {
    if (!root) continue;
    const rootKeys = pathKeyVariantsSync(root);
    for (const wtKey of worktreeKeys) {
      for (const rootKey of rootKeys) {
        if (isWithinDirectory(wtKey, rootKey)) return true;
      }
    }
  }
  return (
    isWithinConventionalManagedPool(worktreeRoot) ||
    isWithinConventionalManagedPool(safeRealpathBestEffortSync(worktreeRoot))
  );
}

async function isManagedWorktreePathAsync(
  worktreeRoot: string,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  const worktreeKeys = await pathKeyVariants(worktreeRoot);
  const dataDir = resolveCodexhostDataDir(environment);
  const explicit = environment[CODEXHOST_WORKTREES_DIR_ENV]?.trim();
  const configured = await readConfiguredWorktreesRoot(environment);
  const candidateRoots = [
    explicit ? resolve(explicit) : undefined,
    configured,
    `${dataDir}-worktrees`,
    join(dataDir, "worktrees"),
  ];
  for (const root of candidateRoots) {
    if (!root) continue;
    const rootKeys = await pathKeyVariants(root);
    for (const wtKey of worktreeKeys) {
      for (const rootKey of rootKeys) {
        if (isWithinDirectory(wtKey, rootKey)) return true;
      }
    }
  }
  return (
    isWithinConventionalManagedPool(worktreeRoot) ||
    isWithinConventionalManagedPool(await safeRealpathBestEffort(worktreeRoot))
  );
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

async function readSmallFile(filePath: string, maxBytes: number): Promise<string | undefined> {
  try {
    const info = await lstat(filePath);
    if (!info.isFile() || info.size === 0 || info.size > maxBytes) return undefined;
    return await readFile(filePath, "utf8");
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

async function safeRealpath(filePath: string, fallback: string): Promise<string> {
  try {
    return await realpath(filePath);
  } catch {
    return fallback;
  }
}

function parseHeadMetadata(headRaw: string | undefined): {
  readonly branch?: string;
  readonly detached?: boolean;
  readonly headSha?: string;
} {
  const headLine = headRaw?.split(/\r?\n/u, 1)[0]?.trim() ?? "";
  if (headLine.startsWith("ref:")) {
    const ref = headLine.slice(4).trim();
    if (ref.startsWith("refs/heads/")) {
      return {
        branch: ref.slice("refs/heads/".length),
        detached: false,
      };
    }
    return {};
  }
  if (/^[0-9a-f]{7,64}$/iu.test(headLine)) {
    return {
      detached: true,
      headSha: headLine.slice(0, 7),
    };
  }
  return {};
}

async function inspectLinkedWorktreeFs(
  cwd: string,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<SessionWorktreeInfo | null> {
  if (!cwd || !isAbsolute(cwd)) return null;
  let current = await safeRealpath(cwd, resolve(cwd));
  let dotGitFile: string | undefined;
  let worktreeRoot: string | undefined;

  for (let depth = 0; depth <= MAX_ANCESTOR_DEPTH; depth += 1) {
    const candidate = join(current, ".git");
    let info;
    try {
      info = await lstat(candidate);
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
  const gitfileRaw = await readSmallFile(dotGitFile, MAX_GITFILE_BYTES);
  if (!gitfileRaw) return null;
  const gitdirMatch = gitfileRaw.match(/^gitdir:[ \t]*([^\r\n]+)/u);
  const rawGitDir = gitdirMatch?.[1]?.trim();
  if (!rawGitDir) return null;
  const resolvedGitDir = resolve(worktreeRoot, rawGitDir);

  const commondirRaw = await readSmallFile(join(resolvedGitDir, "commondir"), MAX_GITFILE_BYTES);
  const commondirLine = commondirRaw?.split(/\r?\n/u, 1)[0]?.trim();
  if (!commondirLine) return null;
  const commonGitDir = resolve(resolvedGitDir, commondirLine);
  try {
    if (!(await stat(commonGitDir)).isDirectory()) return null;
  } catch {
    return null;
  }

  const [canonicalCommon, headRaw, managed] = await Promise.all([
    safeRealpath(commonGitDir, commonGitDir),
    readSmallFile(join(resolvedGitDir, "HEAD"), MAX_HEAD_BYTES),
    isManagedWorktreePathAsync(worktreeRoot, environment),
  ]);
  const mainRepoRoot =
    basename(canonicalCommon).toLowerCase() === ".git" ? dirname(canonicalCommon) : undefined;
  const head = parseHeadMetadata(headRaw);

  return {
    path: worktreeRoot,
    ...(head.branch ? { branch: head.branch } : {}),
    ...(head.detached === undefined ? {} : { detached: head.detached }),
    ...(head.headSha ? { headSha: head.headSha } : {}),
    ...(mainRepoRoot ? { mainRepoRoot } : {}),
    managed,
  };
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
  const head = parseHeadMetadata(headRaw);

  return {
    path: worktreeRoot,
    ...(head.branch ? { branch: head.branch } : {}),
    ...(head.detached === undefined ? {} : { detached: head.detached }),
    ...(head.headSha ? { headSha: head.headSha } : {}),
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
  putCacheEntry(key, value);
  return value;
}

/**
 * Inspect whether `cwd` resides inside a linked Git worktree using non-blocking cached filesystem
 * reads with in-flight deduplication and bounded concurrency. Returns `null` for ordinary
 * repositories and non-Git directories without spawning `git`.
 */
function readSessionWorktreeInfoWithRetry(
  cwd: string,
  environment: NodeJS.ProcessEnv,
  attempt: number,
): Promise<SessionWorktreeInfo | null> {
  const key = normalizeKey(cwd);
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && hit.expiresAt > now) {
    return Promise.resolve(hit.value);
  }
  const flightKey = makeFlightKey(key, environment);
  const pending = inFlight.get(flightKey);
  if (pending) {
    return pending.promise;
  }
  const startSeq = invalidationSeq;
  const entry: InFlightEntry = {
    promise: Promise.resolve(null),
    entryKey: key,
    startSeq,
  };
  const promise = runWithInspectionLimit(() => inspectLinkedWorktreeFs(cwd, environment)).then(
    async (value) => {
      const candidateKeys = await pathKeyVariants(cwd);
      if (value?.path) {
        const worktreeKey = normalizeKey(value.path);
        if (!candidateKeys.includes(worktreeKey)) candidateKeys.push(worktreeKey);
      }
      const isCurrent = inFlight.get(flightKey) === entry;
      const invalidated = !isCurrent || wasInvalidatedByCanonicalPath(startSeq, candidateKeys);
      if (isCurrent) {
        inFlight.delete(flightKey);
      }
      clearRecentInvalidationsIfIdle();
      if (invalidated) {
        if (attempt < MAX_INVALIDATION_RETRIES) {
          return readSessionWorktreeInfoWithRetry(cwd, environment, attempt + 1);
        }
        return value;
      }
      putCacheEntry(key, value);
      return value;
    },
    (error) => {
      if (inFlight.get(flightKey) === entry) {
        inFlight.delete(flightKey);
      }
      clearRecentInvalidationsIfIdle();
      throw error;
    },
  );
  (entry as { promise: Promise<SessionWorktreeInfo | null> }).promise = promise;
  inFlight.set(flightKey, entry);
  return promise;
}

export function readSessionWorktreeInfo(
  cwd: string | undefined,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<SessionWorktreeInfo | null> {
  if (!cwd || !isAbsolute(cwd)) return Promise.resolve(null);
  return readSessionWorktreeInfoWithRetry(cwd, environment, 0);
}

export function invalidateSessionWorktreeCache(cwd?: string): void {
  if (!cwd) {
    invalidationSeq += 1;
    cache.clear();
    inFlight.clear();
    configuredRootCache.clear();
    recentInvalidations.length = 0;
    return;
  }
  const targetKeys = pathKeyVariantsSync(cwd);
  for (const [entryKey, entry] of cache) {
    const worktreePathKey = entry.value?.path ? normalizeKey(entry.value.path) : undefined;
    if (
      targetKeys.some(
        (targetKey) =>
          isSameOrSubpathKey(entryKey, targetKey) ||
          (worktreePathKey !== undefined && isSameOrSubpathKey(worktreePathKey, targetKey)),
      )
    ) {
      cache.delete(entryKey);
    }
  }
  for (const [flightKey, entry] of inFlight) {
    if (targetKeys.some((targetKey) => isSameOrSubpathKey(entry.entryKey, targetKey))) {
      inFlight.delete(flightKey);
    }
  }
  if (inFlight.size > 0) {
    invalidationSeq += 1;
    if (recentInvalidations.length >= MAX_RECENT_INVALIDATIONS) {
      // Bound invalidation history by retiring all active lookups so they safely re-read.
      inFlight.clear();
      recentInvalidations.length = 0;
    } else {
      recentInvalidations.push({ seq: invalidationSeq, targetKeys });
    }
  } else {
    recentInvalidations.length = 0;
  }
}
