import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import type { ManagedWorktreeEntry } from "@codexhost/shared-contracts";

import { normalizePathKey } from "./delegation-worktree-paths.js";

export const SIZE_CALCULATION_CONCURRENCY = 8;
export const HEAVY_IGNORED_DIR_NAMES = new Set(["node_modules", "target"]);
export const WORKTREE_SIZE_CACHE_FILE = "worktree-size-cache-v1.json";

const MEMORY_SIZE_CACHE_TTL_MS = 5 * 60 * 1000;
const DISK_SIZE_CACHE_TTL_MS = MEMORY_SIZE_CACHE_TTL_MS;
const DISK_SIZE_CACHE_MAX_ENTRIES = 500;
const DU_SINGLE_TIMEOUT_MS = 20_000;
const DU_LIGHTWEIGHT_TIMEOUT_MS = 15_000;
const DU_HEAVY_SAMPLE_TIMEOUT_MS = 15_000;
const DU_MAX_TARGETS_PER_BATCH = 512;
const DU_MAX_ARGS_BYTES = 64 * 1024;
const DU_MAX_ARGS_BYTES_WIN32 = 16 * 1024;
const DU_ARG_OVERHEAD_BYTES = 16;
const HEAVY_DIR_SCAN_MAX_DEPTH = 2;
const WORKTREE_FINGERPRINT_CHILDREN = ["node_modules", "target", ".git"] as const;

export type DuOutcome =
  | { readonly status: "ok"; readonly bytes: number }
  | { readonly status: "unavailable" }
  | { readonly status: "timeout" }
  | { readonly status: "aborted" }
  | { readonly status: "error" };

export type DuRunner = (
  targets: readonly string[],
  options?: {
    readonly excludeNames?: readonly string[];
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
    readonly platform?: NodeJS.Platform;
  },
) => Promise<DuOutcome>;

interface CachedSizeEntry {
  readonly bytes: number;
  readonly fingerprint: string | null;
  readonly estimated: boolean;
  readonly expiresAt: number;
}

interface DiskSizeCacheEntry {
  readonly bytes: number;
  readonly fingerprint: string;
  readonly estimated?: boolean;
  readonly updatedAt: number;
}

interface DiskSizeCacheFile {
  readonly version: 1;
  readonly entries: Record<string, DiskSizeCacheEntry>;
}

const directorySizeCache = new Map<string, CachedSizeEntry>();
const directorySizeInFlight = new Map<
  string,
  { readonly promise: Promise<number | null>; readonly generation: number }
>();
let directorySizeGeneration = 0;

export async function mapWithConcurrency<T, R>(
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

export function sizeCacheKey(targetPath: string, skipTopLevelNames?: ReadonlySet<string>): string {
  const base = normalizePathKey(path.resolve(targetPath));
  if (!skipTopLevelNames || skipTopLevelNames.size === 0) return base;
  return `${base}\0skip:${[...skipTopLevelNames].sort().join(",")}`;
}

/** Clear in-memory directory size cache (and optionally remove the persisted disk cache file). */
export function clearWorktreeStorageSizeCache(): void {
  directorySizeGeneration += 1;
  directorySizeCache.clear();
}

export function invalidateDirectorySizeCache(targetPath: string): void {
  directorySizeGeneration += 1;
  const prefix = sizeCacheKey(targetPath);
  for (const key of directorySizeCache.keys()) {
    if (key === prefix || key.startsWith(`${prefix}\0`)) {
      directorySizeCache.delete(key);
    }
  }
}

export async function clearDiskSizeCache(dataDir: string): Promise<void> {
  await rm(path.join(dataDir, WORKTREE_SIZE_CACHE_FILE), { force: true }).catch(() => undefined);
}

export async function invalidateDiskSizeCachePaths(
  dataDir: string,
  paths: readonly string[],
): Promise<void> {
  if (paths.length === 0) return;
  const filePath = path.join(dataDir, WORKTREE_SIZE_CACHE_FILE);
  const existing = await readDiskSizeCache(filePath);
  if (!existing) return;
  const prefixes = paths.map((p) => normalizePathKey(path.resolve(p)));
  let changed = false;
  for (const key of Object.keys(existing.entries)) {
    if (prefixes.some((prefix) => key === prefix || key.startsWith(`${prefix}\0`))) {
      delete existing.entries[key];
      changed = true;
    }
  }
  if (changed) {
    await writeDiskSizeCache(filePath, existing.entries);
  }
}

async function readDiskSizeCache(filePath: string): Promise<DiskSizeCacheFile | null> {
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (record.version !== 1 || !record.entries || typeof record.entries !== "object") return null;
    const entries: Record<string, DiskSizeCacheEntry> = {};
    for (const [key, value] of Object.entries(record.entries as Record<string, unknown>)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const item = value as Record<string, unknown>;
      if (
        typeof item.bytes === "number" &&
        Number.isFinite(item.bytes) &&
        item.bytes >= 0 &&
        typeof item.fingerprint === "string" &&
        typeof item.updatedAt === "number" &&
        Number.isFinite(item.updatedAt)
      ) {
        entries[key] = {
          bytes: Math.trunc(item.bytes),
          fingerprint: item.fingerprint,
          ...(item.estimated === true ? { estimated: true } : {}),
          updatedAt: item.updatedAt,
        };
      }
    }
    return { version: 1, entries };
  } catch {
    return null;
  }
}

async function writeDiskSizeCache(
  filePath: string,
  entries: Record<string, DiskSizeCacheEntry>,
): Promise<void> {
  const keys = Object.keys(entries);
  if (keys.length > DISK_SIZE_CACHE_MAX_ENTRIES) {
    keys.sort((a, b) => (entries[b]?.updatedAt ?? 0) - (entries[a]?.updatedAt ?? 0));
    const pruned: Record<string, DiskSizeCacheEntry> = {};
    for (const key of keys.slice(0, DISK_SIZE_CACHE_MAX_ENTRIES)) {
      pruned[key] = entries[key]!;
    }
    entries = pruned;
  }
  const dir = path.dirname(filePath);
  const tempFile = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const payload = JSON.stringify({ version: 1, entries });
    await writeFile(tempFile, payload, { encoding: "utf8", mode: 0o600 });
    await rename(tempFile, filePath);
  } catch {
    await rm(tempFile, { force: true }).catch(() => undefined);
  }
}

export async function computeDirectoryFingerprint(
  dir: string,
  childNames: readonly string[] = [],
): Promise<string | null> {
  const rootInfo = await lstat(dir).catch(() => undefined);
  if (!rootInfo) return null;
  const parts = [`r:${Math.trunc(rootInfo.mtimeMs)}`];
  if (childNames.length > 0) {
    const childInfos = await Promise.all(
      childNames.map(async (name) => {
        const info = await lstat(path.join(dir, name)).catch(() => undefined);
        return `${name}:${info ? Math.trunc(info.mtimeMs) : "-"}`;
      }),
    );
    parts.push(...childInfos);
  }
  return parts.join("|");
}

export function readCachedDirectoryBytes(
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

function buildDuExcludeArgs(excludeNames: readonly string[], platform: NodeJS.Platform): string[] {
  if (excludeNames.length === 0) return [];
  if (platform === "darwin" || platform === "freebsd" || platform === "openbsd") {
    const args: string[] = [];
    for (const name of excludeNames) {
      args.push("-I", name);
    }
    return args;
  }
  return excludeNames.map((name) => `--exclude=${name}`);
}

function classifyDuError(error: unknown, aborted: boolean): DuOutcome {
  if (aborted) return { status: "aborted" };
  const err = (error && typeof error === "object" ? error : {}) as NodeJS.ErrnoException & {
    killed?: boolean;
    signal?: NodeJS.Signals | null;
  };
  if (err.name === "AbortError" || err.code === "ABORT_ERR") {
    return { status: "aborted" };
  }
  if (
    err.killed === true ||
    err.code === "ETIMEDOUT" ||
    err.signal === "SIGTERM" ||
    err.signal === "SIGKILL"
  ) {
    return { status: "timeout" };
  }
  if (err.code === "ENOENT") {
    return { status: "unavailable" };
  }
  return { status: "error" };
}

function chunkDuTargets(
  targets: readonly string[],
  options: {
    readonly baseBytes: number;
    readonly maxBytes: number;
    readonly maxTargets: number;
  },
): string[][] {
  const maxTargets = Math.max(1, options.maxTargets);
  const batches: string[][] = [];
  let current: string[] = [];
  let currentBytes = options.baseBytes;

  for (const target of targets) {
    const targetBytes = Buffer.byteLength(target, "utf8") + DU_ARG_OVERHEAD_BYTES;
    if (
      current.length > 0 &&
      (current.length >= maxTargets || currentBytes + targetBytes > options.maxBytes)
    ) {
      batches.push(current);
      current = [];
      currentBytes = options.baseBytes;
    }
    current.push(target);
    currentBytes += targetBytes;
  }

  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
}

function runDuSkBytesBatch(
  targets: readonly string[],
  options: {
    readonly excludeArgs: readonly string[];
    readonly timeoutMs: number;
    readonly signal?: AbortSignal;
  },
): Promise<DuOutcome> {
  if (targets.length === 0) return Promise.resolve({ status: "ok", bytes: 0 });
  if (options.signal?.aborted) return Promise.resolve({ status: "aborted" });
  const args = ["-sk", ...options.excludeArgs, "--", ...targets];

  return new Promise((resolve) => {
    let settled = false;
    const finish = (outcome: DuOutcome): void => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };

    try {
      const child = execFile(
        "du",
        args,
        {
          timeout: options.timeoutMs,
          maxBuffer: 4 * 1024 * 1024,
          windowsHide: true,
          ...(options.signal ? { signal: options.signal } : {}),
        },
        (error, stdout) => {
          if (options.signal?.aborted) {
            finish({ status: "aborted" });
            return;
          }
          if (error) {
            const classified = classifyDuError(error, false);
            if (classified.status !== "error" || !stdout) {
              finish(classified);
              return;
            }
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
          finish(parsedAny ? { status: "ok", bytes: totalKib * 1024 } : { status: "error" });
        },
      );
      child?.once?.("error", (error) => {
        finish(classifyDuError(error, Boolean(options.signal?.aborted)));
      });
    } catch (error) {
      finish(classifyDuError(error, Boolean(options.signal?.aborted)));
    }
  });
}

export async function runDuSkBytes(
  targets: readonly string[],
  options?: {
    readonly excludeNames?: readonly string[];
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
    readonly platform?: NodeJS.Platform;
  },
): Promise<DuOutcome> {
  if (targets.length === 0) return { status: "ok", bytes: 0 };
  if (options?.signal?.aborted) return { status: "aborted" };
  const platform = options?.platform ?? process.platform;
  const timeoutMs = options?.timeoutMs ?? DU_SINGLE_TIMEOUT_MS;
  const excludeArgs = options?.excludeNames
    ? buildDuExcludeArgs(options.excludeNames, platform)
    : [];
  const baseBytes =
    Buffer.byteLength("du", "utf8") +
    DU_ARG_OVERHEAD_BYTES +
    Buffer.byteLength("-sk", "utf8") +
    DU_ARG_OVERHEAD_BYTES +
    Buffer.byteLength("--", "utf8") +
    DU_ARG_OVERHEAD_BYTES +
    excludeArgs.reduce(
      (sum, arg) => sum + Buffer.byteLength(arg, "utf8") + DU_ARG_OVERHEAD_BYTES,
      0,
    );
  const maxBytes = platform === "win32" ? DU_MAX_ARGS_BYTES_WIN32 : DU_MAX_ARGS_BYTES;
  const batches = chunkDuTargets(targets, {
    baseBytes,
    maxBytes,
    maxTargets: DU_MAX_TARGETS_PER_BATCH,
  });

  const deadlineMs = Date.now() + timeoutMs;
  let totalBytes = 0;
  for (const batch of batches) {
    if (options?.signal?.aborted) return { status: "aborted" };
    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 0) return { status: "timeout" };
    const outcome = await runDuSkBytesBatch(batch, {
      excludeArgs,
      timeoutMs: remainingMs,
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    if (outcome.status !== "ok") return outcome;
    totalBytes += outcome.bytes;
  }
  return { status: "ok", bytes: totalBytes };
}

async function calculateDirectoryBytes(
  dir: string,
  options?: {
    readonly skipTopLevelNames?: ReadonlySet<string>;
    readonly skipRelativePaths?: ReadonlySet<string>;
    readonly signal?: AbortSignal;
    readonly deadlineMs?: number;
  },
): Promise<number | null> {
  if (options?.signal?.aborted) return null;
  let total = 0;
  let abortedOrTimedOut = false;
  let ops = 0;

  const isStopped = (): boolean => {
    if (options?.signal?.aborted) return true;
    if (options?.deadlineMs !== undefined && (ops & 63) === 0 && Date.now() >= options.deadlineMs) {
      return true;
    }
    return false;
  };

  const walk = async (current: string, depth: number): Promise<void> => {
    if (abortedOrTimedOut || isStopped()) {
      abortedOrTimedOut = true;
      return;
    }
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      ops += 1;
      if (abortedOrTimedOut || isStopped()) {
        abortedOrTimedOut = true;
        return;
      }
      if (depth === 0 && options?.skipTopLevelNames?.has(entry.name)) continue;
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory() && options?.skipRelativePaths?.has(path.relative(dir, fullPath))) {
        continue;
      }
      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        const info = await lstat(fullPath).catch(() => undefined);
        if (info?.isFile()) total += info.size;
      }
    }
  };
  await walk(dir, 0);
  return abortedOrTimedOut ? null : total;
}

async function collectTargetsExcludingRelativePaths(
  dir: string,
  excludeRelativePaths: ReadonlySet<string>,
): Promise<string[] | null> {
  const ancestorRels = new Set<string>([""]);
  for (const rel of excludeRelativePaths) {
    let parent = path.dirname(rel);
    while (parent && parent !== ".") {
      ancestorRels.add(parent);
      const next = path.dirname(parent);
      if (next === parent) break;
      parent = next;
    }
  }
  const targets: string[] = [];
  const walk = async (current: string, currentRel: string): Promise<boolean> => {
    const entries = await readdir(current, { withFileTypes: true }).catch(() => null);
    if (!entries) return false;
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const rel = currentRel ? path.join(currentRel, entry.name) : entry.name;
      if (excludeRelativePaths.has(rel)) continue;
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory() && ancestorRels.has(rel)) {
        const ok = await walk(fullPath, rel);
        if (!ok) return false;
      } else {
        targets.push(fullPath);
      }
    }
    return true;
  };
  return (await walk(dir, "")) ? targets : null;
}

export async function measureDirectoryBytesUncached(
  dir: string,
  options?: {
    readonly skipTopLevelNames?: ReadonlySet<string>;
    readonly excludeRelativePaths?: readonly string[];
    readonly signal?: AbortSignal;
    readonly platform?: NodeJS.Platform;
    readonly timeoutMs?: number;
    readonly runDu?: DuRunner;
  },
): Promise<number | null> {
  if (options?.signal?.aborted) return null;
  const platform = options?.platform ?? process.platform;
  const timeoutMs = options?.timeoutMs ?? DU_SINGLE_TIMEOUT_MS;
  const duRunner = options?.runDu ?? runDuSkBytes;
  const skipRelSet =
    options?.excludeRelativePaths && options.excludeRelativePaths.length > 0
      ? new Set(options.excludeRelativePaths.map((rel) => path.normalize(rel)))
      : undefined;

  if (platform !== "win32") {
    let outcome: DuOutcome;
    if (skipRelSet) {
      const targets = await collectTargetsExcludingRelativePaths(dir, skipRelSet);
      if (!targets) return null;
      if (targets.length === 0) return 0;
      outcome = await duRunner(targets, {
        timeoutMs,
        platform,
        ...(options?.signal ? { signal: options.signal } : {}),
      });
    } else if (!options?.skipTopLevelNames || options.skipTopLevelNames.size === 0) {
      outcome = await duRunner([dir], {
        timeoutMs,
        platform,
        ...(options?.signal ? { signal: options.signal } : {}),
      });
    } else {
      const topEntries = await readdir(dir, { withFileTypes: true }).catch(() => null);
      if (!topEntries) return null;
      const targets: string[] = [];
      for (const entry of topEntries) {
        if (options.skipTopLevelNames.has(entry.name)) continue;
        if (entry.isSymbolicLink()) continue;
        targets.push(path.join(dir, entry.name));
      }
      if (targets.length === 0) return 0;
      outcome = await duRunner(targets, {
        timeoutMs,
        platform,
        ...(options?.signal ? { signal: options.signal } : {}),
      });
    }
    if (outcome.status === "ok") return outcome.bytes;
    // Never fall back to recursive JS traversal on timeout, abort, or general errors.
    if (outcome.status !== "unavailable") return null;
  }

  return calculateDirectoryBytes(dir, {
    ...(options?.skipTopLevelNames ? { skipTopLevelNames: options.skipTopLevelNames } : {}),
    ...(skipRelSet ? { skipRelativePaths: skipRelSet } : {}),
    ...(options?.signal ? { signal: options.signal } : {}),
    deadlineMs: Date.now() + timeoutMs,
  });
}

export async function measureDirectoryBytes(
  dir: string,
  options?: {
    readonly skipTopLevelNames?: ReadonlySet<string>;
    readonly signal?: AbortSignal;
    readonly platform?: NodeJS.Platform;
    readonly now?: number;
    readonly forceRefresh?: boolean;
    readonly allowEstimated?: boolean;
    readonly timeoutMs?: number;
    readonly runDu?: DuRunner;
  },
): Promise<number | null> {
  const now = options?.now ?? Date.now();
  const key = sizeCacheKey(dir, options?.skipTopLevelNames);
  const startGeneration = directorySizeGeneration;
  const allowEstimated = options?.allowEstimated !== false;
  const shareInFlight = !options?.signal;
  if (!options?.forceRefresh) {
    const cached = directorySizeCache.get(key);
    if (cached && cached.expiresAt > now && (allowEstimated || !cached.estimated)) {
      return cached.bytes;
    }
    if (shareInFlight) {
      const pending = directorySizeInFlight.get(key);
      if (pending && pending.generation === startGeneration) return pending.promise;
    }
  }

  const promise = measureDirectoryBytesUncached(dir, options)
    .then((bytes) => {
      if (
        bytes !== null &&
        !options?.signal?.aborted &&
        startGeneration === directorySizeGeneration
      ) {
        directorySizeCache.set(key, {
          bytes,
          fingerprint: null,
          estimated: false,
          expiresAt: now + MEMORY_SIZE_CACHE_TTL_MS,
        });
      }
      return bytes;
    })
    .finally(() => {
      if (shareInFlight && directorySizeInFlight.get(key)?.promise === promise) {
        directorySizeInFlight.delete(key);
      }
    });

  if (shareInFlight) {
    directorySizeInFlight.set(key, { promise, generation: startGeneration });
  }
  return promise;
}

async function discoverHeavyRelativeDirs(worktreePath: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (current: string, depth: number): Promise<void> => {
    const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      if (entry.name === ".git") continue;
      const fullPath = path.join(current, entry.name);
      if (HEAVY_IGNORED_DIR_NAMES.has(entry.name)) {
        found.push(path.relative(worktreePath, fullPath));
      } else if (depth < HEAVY_DIR_SCAN_MAX_DEPTH) {
        await walk(fullPath, depth + 1);
      }
    }
  };
  await walk(worktreePath, 0);
  return found;
}

/**
 * Populate `entry.sizeBytes` for managed worktrees using:
 * 1) In-memory + mtime-validated disk cache (instant hit when unchanged).
 * 2) Per-repo heavy-directory sampling (`node_modules` / `target` measured once per repo group and
 *    reused across sibling worktrees that also contain that directory) paired with concurrent
 *    lightweight `du` scans, setting `sizesEstimated: true` when any sample estimate or partial skip
 *    is used.
 */
export async function populateWorktreeListSizes(
  entries: readonly ManagedWorktreeEntry[],
  options: {
    readonly includeSizes: boolean;
    readonly forceRefresh: boolean;
    readonly dataDir: string;
    readonly platform: NodeJS.Platform;
    readonly now: number;
    readonly signal?: AbortSignal;
    readonly runDu?: DuRunner;
  },
): Promise<{ readonly sizesIncluded: boolean; readonly sizesEstimated: boolean }> {
  if (entries.length === 0) {
    return { sizesIncluded: options.includeSizes, sizesEstimated: false };
  }
  const cachePath = path.join(options.dataDir, WORKTREE_SIZE_CACHE_FILE);
  const diskCache = await readDiskSizeCache(cachePath);
  const diskEntries: Record<string, DiskSizeCacheEntry> = { ...(diskCache?.entries ?? {}) };

  const fingerprints = await mapWithConcurrency(entries, 12, (entry) =>
    computeDirectoryFingerprint(entry.path, WORKTREE_FINGERPRINT_CHILDREN),
  );

  // Check cache hits first (for both fast path and includeSizes path).
  const uncachedIndexes: number[] = [];
  let anyEstimated = false;
  if (!options.forceRefresh) {
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i]!;
      const key = sizeCacheKey(entry.path);
      const fp = fingerprints[i] ?? null;

      const mem = directorySizeCache.get(key);
      if (
        mem &&
        mem.expiresAt > options.now &&
        (mem.fingerprint === null || mem.fingerprint === fp)
      ) {
        entry.sizeBytes = mem.bytes;
        if (mem.estimated) anyEstimated = true;
        continue;
      }

      const disk = fp ? diskEntries[key] : undefined;
      if (
        disk &&
        disk.fingerprint === fp &&
        options.now - disk.updatedAt < DISK_SIZE_CACHE_TTL_MS
      ) {
        entry.sizeBytes = disk.bytes;
        if (disk.estimated) anyEstimated = true;
        directorySizeCache.set(key, {
          bytes: disk.bytes,
          fingerprint: fp,
          estimated: disk.estimated === true,
          expiresAt: options.now + MEMORY_SIZE_CACHE_TTL_MS,
        });
        continue;
      }

      uncachedIndexes.push(i);
    }
  } else {
    for (let i = 0; i < entries.length; i += 1) uncachedIndexes.push(i);
  }

  if (!options.includeSizes) {
    if (uncachedIndexes.length === 0) {
      return { sizesIncluded: true, sizesEstimated: anyEstimated };
    }
    for (const entry of entries) entry.sizeBytes = null;
    return { sizesIncluded: false, sizesEstimated: false };
  }

  if (uncachedIndexes.length === 0) {
    return { sizesIncluded: true, sizesEstimated: anyEstimated };
  }

  const startGeneration = directorySizeGeneration;
  let diskCacheDirty = false;
  const recordCached = (
    entry: ManagedWorktreeEntry,
    fp: string | null,
    bytes: number,
    estimated: boolean,
  ): void => {
    if (options.signal?.aborted || startGeneration !== directorySizeGeneration) return;
    const key = sizeCacheKey(entry.path);
    directorySizeCache.set(key, {
      bytes,
      fingerprint: fp,
      estimated,
      expiresAt: options.now + MEMORY_SIZE_CACHE_TTL_MS,
    });
    if (fp) {
      diskEntries[key] = {
        bytes,
        fingerprint: fp,
        ...(estimated ? { estimated: true } : {}),
        updatedAt: options.now,
      };
      diskCacheDirty = true;
    }
  };

  // Group uncached entries by repository so sibling worktrees can share heavy-dir samples.
  const repoGroups = new Map<string, number[]>();
  for (const idx of uncachedIndexes) {
    const entry = entries[idx]!;
    const groupKey = entry.repoRoot ? normalizePathKey(entry.repoRoot) : entry.repoBucket;
    const list = repoGroups.get(groupKey) ?? [];
    list.push(idx);
    repoGroups.set(groupKey, list);
  }

  // Single-entry repos measure directly; multi-entry repos sample shared heavy dirs once.
  const directMeasureIndexes: number[] = [];
  const multiRepoGroups: number[][] = [];
  for (const group of repoGroups.values()) {
    if (group.length === 1) directMeasureIndexes.push(group[0]!);
    else multiRepoGroups.push(group);
  }

  // Discover heavy dirs across multi-entry repo groups in parallel.
  const heavyDirsByIndex = new Map<number, string[]>();
  const allMultiIndexes = multiRepoGroups.flat();
  if (allMultiIndexes.length > 0 && !options.signal?.aborted) {
    const discovered = await mapWithConcurrency(allMultiIndexes, 12, (idx) =>
      discoverHeavyRelativeDirs(entries[idx]!.path),
    );
    for (let i = 0; i < allMultiIndexes.length; i += 1) {
      heavyDirsByIndex.set(allMultiIndexes[i]!, discovered[i] ?? []);
    }
  }

  // Build work tasks for a single shared concurrency pool so heavy samples overlap with light scans.
  const heavySamplesByGroup = new Map<
    number,
    Map<string, { readonly samplePath: string; bytes: number | null }>
  >();
  const lightBytesByIndex = new Map<number, number | null>();
  const tasks: Array<() => Promise<void>> = [];

  for (const idx of directMeasureIndexes) {
    tasks.push(async () => {
      if (options.signal?.aborted) return;
      const entry = entries[idx]!;
      const bytes = await measureDirectoryBytesUncached(entry.path, {
        platform: options.platform,
        timeoutMs: DU_SINGLE_TIMEOUT_MS,
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.runDu ? { runDu: options.runDu } : {}),
      });
      if (bytes !== null) {
        entry.sizeBytes = bytes;
        recordCached(entry, fingerprints[idx] ?? null, bytes, false);
      } else {
        entry.sizeBytes = null;
        anyEstimated = true;
      }
    });
  }

  for (let groupId = 0; groupId < multiRepoGroups.length; groupId += 1) {
    const group = multiRepoGroups[groupId]!;
    const relOwners = new Map<string, number[]>();
    for (const idx of group) {
      for (const rel of heavyDirsByIndex.get(idx) ?? []) {
        const list = relOwners.get(rel) ?? [];
        list.push(idx);
        relOwners.set(rel, list);
      }
    }

    if (relOwners.size === 0) {
      // No heavy directories in this repo group -> exact direct measurement.
      for (const idx of group) {
        tasks.push(async () => {
          if (options.signal?.aborted) return;
          const entry = entries[idx]!;
          const bytes = await measureDirectoryBytesUncached(entry.path, {
            platform: options.platform,
            timeoutMs: DU_SINGLE_TIMEOUT_MS,
            ...(options.signal ? { signal: options.signal } : {}),
            ...(options.runDu ? { runDu: options.runDu } : {}),
          });
          if (bytes !== null) {
            entry.sizeBytes = bytes;
            recordCached(entry, fingerprints[idx] ?? null, bytes, false);
          } else {
            entry.sizeBytes = null;
            anyEstimated = true;
          }
        });
      }
      continue;
    }

    const groupSamples = new Map<string, { readonly samplePath: string; bytes: number | null }>();
    heavySamplesByGroup.set(groupId, groupSamples);

    // Pick 1 representative (most recently modified) sample per distinct heavy relative path.
    for (const [rel, ownerIndexes] of relOwners.entries()) {
      let bestIdx = ownerIndexes[0]!;
      for (const candidate of ownerIndexes) {
        if (entries[candidate]!.mtimeMs > entries[bestIdx]!.mtimeMs) {
          bestIdx = candidate;
        }
      }
      const sampleEntry = entries[bestIdx]!;
      const sampleRecord = { samplePath: sampleEntry.path, bytes: null as number | null };
      groupSamples.set(rel, sampleRecord);
      tasks.push(async () => {
        if (options.signal?.aborted) return;
        sampleRecord.bytes = await measureDirectoryBytesUncached(path.join(sampleEntry.path, rel), {
          platform: options.platform,
          timeoutMs: DU_HEAVY_SAMPLE_TIMEOUT_MS,
          ...(options.signal ? { signal: options.signal } : {}),
          ...(options.runDu ? { runDu: options.runDu } : {}),
        });
      });
    }

    // Measure non-heavy remainder of every worktree in the group concurrently, excluding only the
    // discovered heavy paths that will be added back from `groupSamples`.
    for (const idx of group) {
      tasks.push(async () => {
        if (options.signal?.aborted) return;
        const entry = entries[idx]!;
        const discoveredHeavy = heavyDirsByIndex.get(idx) ?? [];
        const lightBytes = await measureDirectoryBytesUncached(entry.path, {
          ...(discoveredHeavy.length > 0 ? { excludeRelativePaths: discoveredHeavy } : {}),
          platform: options.platform,
          timeoutMs: DU_LIGHTWEIGHT_TIMEOUT_MS,
          ...(options.signal ? { signal: options.signal } : {}),
          ...(options.runDu ? { runDu: options.runDu } : {}),
        });
        lightBytesByIndex.set(idx, lightBytes);
      });
    }
  }

  await mapWithConcurrency(tasks, SIZE_CALCULATION_CONCURRENCY, (task) => task());

  // Combine lightweight scans + sampled heavy dirs for multi-entry repo groups.
  for (let groupId = 0; groupId < multiRepoGroups.length; groupId += 1) {
    const groupSamples = heavySamplesByGroup.get(groupId);
    if (!groupSamples) continue;
    const group = multiRepoGroups[groupId]!;
    for (const idx of group) {
      const entry = entries[idx]!;
      const lightBytes = lightBytesByIndex.get(idx) ?? null;
      if (lightBytes === null) {
        entry.sizeBytes = null;
        anyEstimated = true;
        continue;
      }
      let total = lightBytes;
      let entryEstimated = false;
      for (const rel of heavyDirsByIndex.get(idx) ?? []) {
        const sample = groupSamples.get(rel);
        if (sample && sample.bytes !== null) {
          total += sample.bytes;
          if (sample.samplePath !== entry.path) entryEstimated = true;
        } else {
          entryEstimated = true;
        }
      }
      entry.sizeBytes = total;
      if (entryEstimated) anyEstimated = true;
      recordCached(entry, fingerprints[idx] ?? null, total, entryEstimated);
    }
  }

  if (diskCacheDirty && !options.signal?.aborted) {
    await writeDiskSizeCache(cachePath, diskEntries);
  }

  return { sizesIncluded: true, sizesEstimated: anyEstimated };
}

function isCacheTempFile(name: string): boolean {
  return name === WORKTREE_SIZE_CACHE_FILE || name.startsWith(`${WORKTREE_SIZE_CACHE_FILE}.`);
}

/**
 * Measure `dataDir` by scanning top-level files and subdirectories concurrently with per-directory
 * timeout budgets and mtime-validated caching so a single huge subdir cannot stall the summary.
 */
export async function measureDataDirectorySummaryBytes(
  dataDir: string,
  options: {
    readonly skipTopLevelNames: ReadonlySet<string>;
    readonly includeSizes: boolean;
    readonly forceRefresh: boolean;
    readonly platform: NodeJS.Platform;
    readonly now: number;
    readonly signal?: AbortSignal;
    readonly runDu?: DuRunner;
  },
): Promise<{ readonly bytes: number | null; readonly estimated: boolean }> {
  const aggregateKey = sizeCacheKey(dataDir, options.skipTopLevelNames);
  if (!options.includeSizes) {
    if (options.forceRefresh) return { bytes: null, estimated: false };
    const cached = directorySizeCache.get(aggregateKey);
    if (cached && cached.expiresAt > options.now) {
      return { bytes: cached.bytes, estimated: cached.estimated };
    }
    return { bytes: null, estimated: false };
  }

  if (!options.forceRefresh) {
    const cached = directorySizeCache.get(aggregateKey);
    if (cached && cached.expiresAt > options.now) {
      return { bytes: cached.bytes, estimated: cached.estimated };
    }
  }

  const topEntries = await readdir(dataDir, { withFileTypes: true }).catch(() => null);
  if (!topEntries) return { bytes: null, estimated: false };

  const files: string[] = [];
  const subdirs: string[] = [];
  for (const entry of topEntries) {
    if (options.skipTopLevelNames.has(entry.name)) continue;
    if (isCacheTempFile(entry.name)) continue;
    if (entry.isSymbolicLink()) continue;
    const fullPath = path.join(dataDir, entry.name);
    if (entry.isDirectory()) subdirs.push(fullPath);
    else if (entry.isFile()) files.push(fullPath);
  }

  const cachePath = path.join(dataDir, WORKTREE_SIZE_CACHE_FILE);
  const diskCache = await readDiskSizeCache(cachePath);
  const diskEntries: Record<string, DiskSizeCacheEntry> = { ...(diskCache?.entries ?? {}) };
  let diskCacheDirty = false;
  let totalBytes = 0;
  let estimated = false;
  const startGeneration = directorySizeGeneration;

  // Sum top-level files quickly via lstat.
  const fileSizes = await mapWithConcurrency(files, 16, async (filePath) => {
    const info = await lstat(filePath).catch(() => undefined);
    return info?.isFile() ? info.size : 0;
  });
  for (const size of fileSizes) totalBytes += size;

  // Measure each top-level subdirectory concurrently with per-subdir cache & timeout budget.
  const subdirResults = await mapWithConcurrency(
    subdirs,
    SIZE_CALCULATION_CONCURRENCY,
    async (subdirPath) => {
      if (options.signal?.aborted) return { bytes: null as number | null, estimated: false };
      const key = sizeCacheKey(subdirPath);
      const fp = await computeDirectoryFingerprint(subdirPath);
      if (!options.forceRefresh && fp) {
        const mem = directorySizeCache.get(key);
        if (
          mem &&
          mem.expiresAt > options.now &&
          (mem.fingerprint === null || mem.fingerprint === fp)
        ) {
          return { bytes: mem.bytes, estimated: mem.estimated };
        }
        const disk = diskEntries[key];
        if (
          disk &&
          disk.fingerprint === fp &&
          options.now - disk.updatedAt < DISK_SIZE_CACHE_TTL_MS
        ) {
          directorySizeCache.set(key, {
            bytes: disk.bytes,
            fingerprint: fp,
            estimated: disk.estimated === true,
            expiresAt: options.now + MEMORY_SIZE_CACHE_TTL_MS,
          });
          return { bytes: disk.bytes, estimated: disk.estimated === true };
        }
      }
      const bytes = await measureDirectoryBytesUncached(subdirPath, {
        platform: options.platform,
        timeoutMs: DU_LIGHTWEIGHT_TIMEOUT_MS,
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.runDu ? { runDu: options.runDu } : {}),
      });
      if (bytes === null) {
        return { bytes: null as number | null, estimated: true };
      }
      if (!options.signal?.aborted && startGeneration === directorySizeGeneration) {
        directorySizeCache.set(key, {
          bytes,
          fingerprint: fp,
          estimated: false,
          expiresAt: options.now + MEMORY_SIZE_CACHE_TTL_MS,
        });
        if (fp) {
          diskEntries[key] = { bytes, fingerprint: fp, updatedAt: options.now };
          diskCacheDirty = true;
        }
      }
      return { bytes, estimated: false };
    },
  );

  if (options.signal?.aborted) return { bytes: null, estimated: false };

  for (const result of subdirResults) {
    if (result.bytes !== null) totalBytes += result.bytes;
    if (result.estimated) estimated = true;
  }

  if (startGeneration === directorySizeGeneration) {
    directorySizeCache.set(aggregateKey, {
      bytes: totalBytes,
      fingerprint: null,
      estimated,
      expiresAt: options.now + MEMORY_SIZE_CACHE_TTL_MS,
    });
  }
  if (diskCacheDirty) {
    await writeDiskSizeCache(cachePath, diskEntries);
  }

  return { bytes: totalBytes, estimated };
}
