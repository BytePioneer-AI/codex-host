import type { BigIntStats, Stats } from "node:fs";
import { lstat, open, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const MAX_STATE_BYTES = 32 * 1024 * 1024;
const MAX_STATE_BYTES_BIGINT = BigInt(MAX_STATE_BYTES);
const SQLITE_BUSY_TIMEOUT_MS = 50;
const SQLITE_BUSY_RETRY_DELAYS_MS = [25, 50, 100] as const;
const MAX_CACHED_STATE_FILES = 32;

interface SqliteStateCacheEntry {
  readonly mainMtimeNs: bigint;
  readonly mainSize: bigint;
  readonly walMtimeNs: bigint;
  readonly walSize: bigint;
  readonly state: unknown;
  readonly versionZero: boolean;
}

interface LegacyStateCacheEntry {
  readonly mtimeNs: bigint;
  readonly size: bigint;
  readonly state: unknown;
}

const sqliteStateCache = new Map<string, SqliteStateCacheEntry>();
const legacyStateCache = new Map<string, LegacyStateCacheEntry>();

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      deepFreeze(value[index]);
    }
  } else {
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

function setBoundedCache<K, V>(cache: Map<K, V>, key: K, value: V): void {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > MAX_CACHED_STATE_FILES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function checkStateFile(info: Stats | BigIntStats, maxBytes: number | bigint = MAX_STATE_BYTES) {
  const oversized =
    typeof info.size === "bigint"
      ? typeof maxBytes === "bigint"
        ? info.size > maxBytes
        : Number.isFinite(maxBytes) && info.size > BigInt(maxBytes)
      : info.size > Number(maxBytes);
  if (!info.isFile() || oversized) {
    throw new Error("Invalid or oversized Desktop global state file");
  }
}

function ignoreMissingFile(error: NodeJS.ErrnoException): undefined {
  if (error.code === "ENOENT") return undefined;
  throw error;
}

function isSqliteBusyError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { errcode?: unknown; errstr?: unknown; message?: unknown };
  if (candidate.errcode === 5 || candidate.errcode === 6) return true;
  const text = `${String(candidate.errstr ?? "")} ${String(candidate.message ?? "")}`;
  return /database is locked|database table is locked|SQLITE_BUSY|SQLITE_LOCKED/iu.test(text);
}

/** After Desktop's migration the legacy JSON may still exist, but only SQLite is current. */
export async function readDesktopGlobalState(
  codexHome: string,
  legacyFile = join(codexHome, ".codex-global-state.json"),
): Promise<unknown> {
  const file = resolve(codexHome, ".codex-global-state.sqlite");
  const [info, walInfo] = await Promise.all([
    lstat(file, { bigint: true }).catch(ignoreMissingFile),
    stat(`${file}-wal`, { bigint: true }).catch(ignoreMissingFile),
  ]);
  if (info) {
    const mainInfo = info.isSymbolicLink() ? await stat(file, { bigint: true }) : info;
    checkStateFile(mainInfo, Infinity);
    const walMtimeNs = walInfo ? walInfo.mtimeNs : -1n;
    const walSize = walInfo ? walInfo.size : -1n;
    const cached = sqliteStateCache.get(file);
    if (
      cached &&
      cached.mainMtimeNs === mainInfo.mtimeNs &&
      cached.mainSize === mainInfo.size &&
      cached.walMtimeNs === walMtimeNs &&
      cached.walSize === walSize
    ) {
      if (!cached.versionZero) return cached.state;
    } else {
      const state = await readSqliteStateWithRetry(file, cached);
      // Opening a WAL-mode database can touch `-wal` or checkpoint headers on close;
      // capture the post-close fingerprint so the very next read hits the cache.
      const [postInfo, postWalInfo] = await Promise.all([
        stat(file, { bigint: true }).catch(ignoreMissingFile),
        stat(`${file}-wal`, { bigint: true }).catch(ignoreMissingFile),
      ]);
      const cacheMainMtimeNs = postInfo ? postInfo.mtimeNs : mainInfo.mtimeNs;
      const cacheMainSize = postInfo ? postInfo.size : mainInfo.size;
      const cacheWalMtimeNs = postWalInfo ? postWalInfo.mtimeNs : -1n;
      const cacheWalSize = postWalInfo ? postWalInfo.size : -1n;
      if (state === undefined) {
        setBoundedCache(sqliteStateCache, file, {
          mainMtimeNs: cacheMainMtimeNs,
          mainSize: cacheMainSize,
          walMtimeNs: cacheWalMtimeNs,
          walSize: cacheWalSize,
          state: undefined,
          versionZero: true,
        });
      } else {
        // Re-check file metadata when falling back to stale cache so we do not pin stale data
        // under the new fingerprint.
        if (cached && !cached.versionZero && state === cached.state) {
          return cached.state;
        }
        const frozen = deepFreeze(state);
        setBoundedCache(sqliteStateCache, file, {
          mainMtimeNs: cacheMainMtimeNs,
          mainSize: cacheMainSize,
          walMtimeNs: cacheWalMtimeNs,
          walSize: cacheWalSize,
          state: frozen,
          versionZero: false,
        });
        return frozen;
      }
    }
  } else {
    sqliteStateCache.delete(file);
  }

  const resolvedLegacy = resolve(legacyFile);
  const legacyCached = legacyStateCache.get(resolvedLegacy);
  if (legacyCached) {
    const legacyStat = await stat(resolvedLegacy, { bigint: true }).catch(
      (error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? null : undefined),
    );
    if (legacyStat === null) {
      legacyStateCache.delete(resolvedLegacy);
      return {};
    }
    if (
      legacyStat &&
      legacyStat.isFile() &&
      legacyStat.mtimeNs === legacyCached.mtimeNs &&
      legacyStat.size === legacyCached.size
    ) {
      return legacyCached.state;
    }
  }

  const handle = await open(legacyFile, "r").catch(ignoreMissingFile);
  if (!handle) {
    legacyStateCache.delete(resolvedLegacy);
    return {};
  }
  try {
    const handleStat = await handle.stat({ bigint: true });
    checkStateFile(handleStat, MAX_STATE_BYTES_BIGINT);
    const text = await handle.readFile("utf8");
    if (Buffer.byteLength(text) > MAX_STATE_BYTES)
      throw new Error("Desktop global state exceeds its read limit");
    const parsed = deepFreeze(JSON.parse(text) as unknown);
    setBoundedCache(legacyStateCache, resolvedLegacy, {
      mtimeNs: handleStat.mtimeNs,
      size: handleStat.size,
      state: parsed,
    });
    return parsed;
  } finally {
    await handle.close();
  }
}

async function readSqliteStateWithRetry(
  file: string,
  cached: SqliteStateCacheEntry | undefined,
): Promise<unknown> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await readSqliteState(file);
    } catch (error) {
      if (!isSqliteBusyError(error)) throw error;
      const retryDelayMs = SQLITE_BUSY_RETRY_DELAYS_MS[attempt];
      if (retryDelayMs !== undefined) {
        await delay(retryDelayMs);
        continue;
      }
      if (cached && !cached.versionZero) {
        return cached.state;
      }
      throw error;
    }
  }
}

async function readSqliteState(file: string) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: true });
  let rows;
  try {
    // Keep the version and rows in one snapshot with a short busy_timeout so the
    // main event loop never stalls for seconds under SQLite write contention.
    db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}; BEGIN`);
    const version = db.prepare("PRAGMA user_version").get()?.user_version;
    if (version === 0) return undefined;
    if (version !== 1) throw new Error(`Unsupported global state database version: ${version}`);
    const bytes = db
      .prepare(
        `SELECT COALESCE(SUM(
          length(CAST(scope AS BLOB)) + length(CAST(key AS BLOB)) + length(CAST(value AS BLOB))
        ), 0) AS bytes FROM settings`,
      )
      .get()?.bytes;
    if (typeof bytes !== "number" || bytes > MAX_STATE_BYTES)
      throw new Error("Desktop global state exceeds its read limit");
    rows = db.prepare("SELECT scope, key, value FROM settings").all();
  } finally {
    db.close();
  }

  const state = new Map<string, unknown>();
  const scopes = new Map<string, Map<string, unknown>>();
  for (const { scope, key, value } of rows) {
    if (typeof scope !== "string" || typeof key !== "string" || typeof value !== "string")
      throw new Error("Invalid Desktop global state row");
    const parsed: unknown = JSON.parse(value);
    if (scope === "global") {
      state.set(key, parsed);
    } else {
      const name = scope === "atom" ? "electron-persisted-atom-state" : scope;
      const entries = scopes.get(name) ?? new Map<string, unknown>();
      entries.set(key, parsed);
      scopes.set(name, entries);
    }
  }
  for (const [name, entries] of scopes) state.set(name, Object.fromEntries(entries));
  return Object.fromEntries(state);
}
