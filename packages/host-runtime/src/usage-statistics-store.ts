import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { mkdir, open, readdir, rename, rm, stat } from "node:fs/promises";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { createRequire } from "node:module";
import path from "node:path";
import type * as NodeSqlite from "node:sqlite";
import type { DatabaseSync } from "node:sqlite";

import type { HarnessUsageEntry } from "@codexhost/harness-adapter";
import { usageSessionTitle } from "@codexhost/harness-adapter/usage-statistics";

/** Bump when a reader's output or on-disk cache schema changes meaning. */
export const USAGE_CACHE_VERSION = 9;
const USAGE_CACHE_SCHEMA_REVISION = "2";

const SQLITE_HEADER = "SQLite format 3\0";
const SQLITE_BUSY_TIMEOUT_MS = 5_000;
const MAX_DATE_MS = 8_640_000_000_000_000;
const requireNodeBuiltin = createRequire(import.meta.url);
let databaseSyncConstructor: typeof DatabaseSync | undefined;

function loadDatabaseSync(): typeof DatabaseSync {
  if (databaseSyncConstructor) return databaseSyncConstructor;
  const sqlite = requireNodeBuiltin("node:sqlite") as typeof NodeSqlite;
  databaseSyncConstructor = sqlite.DatabaseSync;
  return databaseSyncConstructor;
}

function openUsageDatabase(filePath: string, readOnly: boolean): DatabaseSync {
  const DatabaseSyncCtor = loadDatabaseSync();
  const db = readOnly
    ? new DatabaseSyncCtor(filePath, { readOnly: true })
    : new DatabaseSyncCtor(filePath);
  try {
    db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS};`);
    return db;
  } catch (error) {
    try {
      db.close();
    } catch {
      // Ignore close failures.
    }
    throw error;
  }
}

function isSqliteBusyError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { errcode?: unknown; errstr?: unknown; message?: unknown };
  if (candidate.errcode === 5 || candidate.errcode === 6) return true;
  const text =
    `${typeof candidate.errstr === "string" ? candidate.errstr : ""} ${typeof candidate.message === "string" ? candidate.message : ""}`.toLowerCase();
  return (
    text.includes("database is locked") ||
    text.includes("database is busy") ||
    text.includes("sqlite_busy") ||
    text.includes("sqlite_locked")
  );
}

const SCHEMA_SQL = `
  PRAGMA journal_mode = DELETE;
  PRAGMA synchronous = NORMAL;
  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sources (
    source_id TEXT PRIMARY KEY,
    source_ord INTEGER NOT NULL UNIQUE,
    fingerprint TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS entries (
    source_ord INTEGER NOT NULL,
    entry_ord INTEGER NOT NULL,
    source_id TEXT NOT NULL,
    id TEXT NOT NULL,
    occurred_at_ms INTEGER NOT NULL,
    model TEXT,
    input_tokens INTEGER NOT NULL,
    cached_input_tokens INTEGER,
    cache_write_input_tokens INTEGER,
    cache_write_1h_input_tokens INTEGER,
    output_tokens INTEGER NOT NULL,
    reasoning_output_tokens INTEGER,
    session_id TEXT,
    cwd TEXT,
    cost_usd REAL,
    credits REAL,
    tokens_unknown INTEGER NOT NULL,
    session_title TEXT,
    PRIMARY KEY (source_ord, entry_ord)
  );
  CREATE INDEX IF NOT EXISTS idx_entries_source_id ON entries(source_id);
  CREATE INDEX IF NOT EXISTS idx_entries_id_ord ON entries(id, source_ord ASC, entry_ord ASC);
  CREATE TABLE IF NOT EXISTS canonical_entries (
    source_ord INTEGER NOT NULL,
    entry_ord INTEGER NOT NULL,
    id TEXT NOT NULL UNIQUE,
    occurred_at_ms INTEGER NOT NULL,
    model TEXT,
    input_tokens INTEGER NOT NULL,
    cached_input_tokens INTEGER,
    cache_write_input_tokens INTEGER,
    cache_write_1h_input_tokens INTEGER,
    output_tokens INTEGER NOT NULL,
    reasoning_output_tokens INTEGER,
    session_id TEXT,
    cwd TEXT,
    cost_usd REAL,
    credits REAL,
    tokens_unknown INTEGER NOT NULL,
    session_title TEXT,
    PRIMARY KEY (source_ord, entry_ord)
  );
  CREATE INDEX IF NOT EXISTS idx_canonical_occurred ON canonical_entries(occurred_at_ms);
`;

const INSERT_SOURCE_SQL = `
  INSERT OR REPLACE INTO sources (source_id, source_ord, fingerprint)
  VALUES (?, ?, ?)
`;

const DELETE_SOURCE_SQL = `DELETE FROM sources WHERE source_id = ?`;
const DELETE_SOURCE_ENTRIES_SQL = `DELETE FROM entries WHERE source_id = ?`;
const SELECT_SOURCE_ENTRY_IDS_SQL = `SELECT DISTINCT id FROM entries WHERE source_id = ?`;
const DELETE_CANONICAL_ID_SQL = `DELETE FROM canonical_entries WHERE id = ?`;
const DELETE_CANONICAL_SOURCE_ORD_SQL = `DELETE FROM canonical_entries WHERE source_ord = ?`;

// One column order for inserts, prefix comparisons and streaming reads (readPersistedRowInto).
const ENTRY_FIELDS = [
  "id",
  "occurred_at_ms",
  "model",
  "input_tokens",
  "cached_input_tokens",
  "cache_write_input_tokens",
  "cache_write_1h_input_tokens",
  "output_tokens",
  "reasoning_output_tokens",
  "session_id",
  "cwd",
  "cost_usd",
  "credits",
  "tokens_unknown",
  "session_title",
] as const;

function entryValues(entry: HarnessUsageEntry) {
  return [
    entry.id,
    entry.occurredAtMs,
    entry.model ?? null,
    entry.inputTokens,
    entry.cachedInputTokens ?? null,
    entry.cacheWriteInputTokens ?? null,
    entry.cacheWrite1hInputTokens ?? null,
    entry.outputTokens,
    entry.reasoningOutputTokens ?? null,
    entry.sessionId ?? null,
    entry.cwd ?? null,
    entry.costUsd ?? null,
    entry.credits ?? null,
    entry.tokensUnknown === true ? 1 : 0,
    entry.sessionTitle ?? null,
  ] as const;
}

const ENTRY_COLUMNS = ENTRY_FIELDS.join(", ");
const ENTRY_PARAMS = ENTRY_FIELDS.map(() => "?").join(", ");
const CANONICAL_COLUMNS = `source_ord, entry_ord, ${ENTRY_COLUMNS}`;
const ENTRY_ORDER = "ORDER BY source_ord ASC, entry_ord ASC";
const REELECT_CANONICAL_ID_SQL = `
  INSERT INTO canonical_entries (${CANONICAL_COLUMNS})
  SELECT ${CANONICAL_COLUMNS} FROM entries WHERE id = ? ${ENTRY_ORDER} LIMIT 1
`;
const INSERT_ENTRY_SQL = `
  INSERT INTO entries (source_ord, entry_ord, source_id, ${ENTRY_COLUMNS})
  VALUES (?, ?, ?, ${ENTRY_PARAMS})
`;
const INSERT_CANONICAL_OR_IGNORE_SQL = `
  INSERT OR IGNORE INTO canonical_entries (${CANONICAL_COLUMNS}) VALUES (?, ?, ${ENTRY_PARAMS})
`;
const SELECT_ALL_ENTRIES_SQL = `
  SELECT ${ENTRY_COLUMNS}, source_ord, source_id FROM entries ${ENTRY_ORDER}
`;

export interface StagedSource {
  readonly fingerprint: string;
  readonly entries: readonly HarnessUsageEntry[];
}

let nextHarnessCacheId = 0;

export interface HarnessUsageCache {
  readonly cacheId: number;
  dataRevision: number;
  readonly fingerprints: Map<string, string>;
  readonly sourceOrds: Map<string, number>;
  nextSourceOrd: number;
  mutationSeq: number;
  readonly stagedUpserts: Map<string, StagedSource>;
  readonly stagedDeletes: Map<string, number>;
  persistQueue: Promise<void>;
  persistInFlight: boolean;
  persistedOnDisk: boolean;
  diskFileIno: number | null;
  diskFileSignature: string;
  persistedAtMs: number;
  persistAttemptedAtMs: number;
  lastPersistFailed: boolean;
  dirty: boolean;
}

export interface UtcRangeBounds {
  readonly minMs: number;
  readonly maxMs: number;
}

// Raw source scans also need the source ID and the ordinal used by their ORDER BY.
type PersistedEntryRow = readonly [
  ...ReturnType<typeof entryValues>,
  ordinal?: number,
  sourceId?: string,
];
const ROW_ORDINAL = ENTRY_FIELDS.length;
const ROW_SOURCE_ID = ROW_ORDINAL + 1;

function entryRows(
  statement: NodeSqlite.StatementSync,
  ...args: NodeSqlite.SQLInputValue[]
): IterableIterator<PersistedEntryRow> {
  if (typeof statement.setReturnArrays !== "function") {
    // Older SQLite bindings expose these unique, non-numeric columns in SELECT order.
    return (function* () {
      for (const row of statement.iterate(...args)) {
        yield Object.values(row) as unknown as PersistedEntryRow;
      }
    })();
  }
  // Avoid creating a dictionary of named properties per request. The type declarations
  // for node:sqlite still describe named rows even when array mode is enabled.
  statement.setReturnArrays(true);
  return statement.iterate(...args) as unknown as IterableIterator<PersistedEntryRow>;
}

export function createHarnessUsageCache(): HarnessUsageCache {
  nextHarnessCacheId += 1;
  return {
    cacheId: nextHarnessCacheId,
    dataRevision: 0,
    fingerprints: new Map(),
    sourceOrds: new Map(),
    nextSourceOrd: 0,
    mutationSeq: 0,
    stagedUpserts: new Map(),
    stagedDeletes: new Map(),
    persistQueue: Promise.resolve(),
    persistInFlight: false,
    persistedOnDisk: false,
    diskFileIno: null,
    diskFileSignature: "",
    persistedAtMs: 0,
    persistAttemptedAtMs: 0,
    lastPersistFailed: false,
    dirty: false,
  };
}

export function usageCacheFilePath(
  versionDirectory: string,
  harness: string,
  scopeKey?: string,
): string {
  const fileName = `${encodeURIComponent(harness)}.sqlite`;
  if (!scopeKey || scopeKey === "shared") {
    return path.join(versionDirectory, fileName);
  }
  return path.join(versionDirectory, "codex-profiles", scopeKey, fileName);
}

export interface UsageCacheScopeExpectation {
  readonly scopeKey: string;
  /** Optional directory prefix used to validate legacy un-scoped `"shared"` caches. */
  readonly expectedSourcePrefix?: string;
}

function sourceBelongsToPrefix(sourceId: string, prefix: string): boolean {
  const normalizedPrefix =
    process.platform === "win32" ? path.win32.resolve(prefix).toLowerCase() : path.resolve(prefix);
  const normalizedSource =
    process.platform === "win32"
      ? path.win32.resolve(sourceId).toLowerCase()
      : path.resolve(sourceId);
  if (normalizedSource === normalizedPrefix) return true;
  const separator = normalizedPrefix.endsWith(path.sep) ? "" : path.sep;
  return normalizedSource.startsWith(`${normalizedPrefix}${separator}`);
}

interface RowReader {
  readonly models: Map<string, string>;
  readonly sessionIds: Map<string, string>;
  readonly cwds: Map<string, string | null>;
  readonly titles: Map<string, string | null>;
}

function createRowReader(): RowReader {
  return {
    models: new Map(),
    sessionIds: new Map(),
    cwds: new Map(),
    titles: new Map(),
  };
}

function internString(map: Map<string, string>, value: string): string {
  const known = map.get(value);
  if (known !== undefined) return known;
  map.set(value, value);
  return value;
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isCwdValid(value: string): boolean {
  if (value.length === 0 || value.length > 4096 || value.includes("\u0000")) return false;
  const c0 = value.charCodeAt(0);
  if (c0 === 0x2f) return true;
  if (c0 === 0x5c && value.charCodeAt(1) === 0x5c) return true;
  return (
    value.length >= 3 &&
    ((c0 >= 0x41 && c0 <= 0x5a) || (c0 >= 0x61 && c0 <= 0x7a)) &&
    value.charCodeAt(1) === 0x3a &&
    (value.charCodeAt(2) === 0x5c || value.charCodeAt(2) === 0x2f)
  );
}

function validateAndInternCwd(reader: RowReader, value: string): string | null {
  const known = reader.cwds.get(value);
  if (known !== undefined) return known;
  const validated = isCwdValid(value) ? value : null;
  reader.cwds.set(value, validated);
  return validated;
}

function normalizeAndInternTitle(reader: RowReader, value: string): string | null {
  const known = reader.titles.get(value);
  if (known !== undefined) return known;
  const normalized = usageSessionTitle(value) ?? null;
  reader.titles.set(value, normalized);
  return normalized;
}

export interface UsageEntryView {
  readonly id: string;
  readonly occurredAtMs: number;
  readonly model?: string | undefined;
  readonly inputTokens: number;
  readonly cachedInputTokens?: number | undefined;
  readonly cacheWriteInputTokens?: number | undefined;
  readonly cacheWrite1hInputTokens?: number | undefined;
  readonly outputTokens: number;
  readonly reasoningOutputTokens?: number | undefined;
  readonly sessionId?: string | undefined;
  readonly sessionTitle?: string | undefined;
  readonly cwd?: string | undefined;
  readonly costUsd?: number | undefined;
  readonly tokensUnknown?: true | undefined;
  readonly credits?: number | undefined;
}

interface MutableUsageEntryView {
  id: string;
  occurredAtMs: number;
  model: string | undefined;
  inputTokens: number;
  cachedInputTokens: number | undefined;
  cacheWriteInputTokens: number | undefined;
  cacheWrite1hInputTokens: number | undefined;
  outputTokens: number;
  reasoningOutputTokens: number | undefined;
  sessionId: string | undefined;
  sessionTitle: string | undefined;
  cwd: string | undefined;
  costUsd: number | undefined;
  tokensUnknown: true | undefined;
  credits: number | undefined;
}

function createScratchEntry(): MutableUsageEntryView {
  return {
    id: "",
    occurredAtMs: 0,
    model: undefined,
    inputTokens: 0,
    cachedInputTokens: undefined,
    cacheWriteInputTokens: undefined,
    cacheWrite1hInputTokens: undefined,
    outputTokens: 0,
    reasoningOutputTokens: undefined,
    sessionId: undefined,
    sessionTitle: undefined,
    cwd: undefined,
    costUsd: undefined,
    tokensUnknown: undefined,
    credits: undefined,
  };
}

/**
 * Validates a persisted SQLite row directly into `target` with zero intermediate object spreads
 * and memoized string validation/normalization, preserving all numeric, type, and invariant checks.
 */
function readPersistedRowInto(
  row: PersistedEntryRow,
  reader: RowReader,
  target: MutableUsageEntryView,
): boolean {
  const [
    id,
    occurredAtMs,
    rawModel,
    inputTokens,
    rawCached,
    rawWritten,
    rawWritten1h,
    outputTokens,
    rawReasoning,
    rawSessionId,
    rawCwd,
    rawCost,
    rawCredits,
    rawTokensUnknown,
    rawTitle,
  ] = row;
  if (typeof id !== "string" || id.length === 0 || id.length > 512) return false;
  if (!isNonNegativeSafeInt(occurredAtMs) || occurredAtMs === 0 || occurredAtMs > MAX_DATE_MS) {
    return false;
  }

  let model: string | undefined;
  if (rawModel !== null) {
    if (typeof rawModel !== "string" || rawModel.length === 0 || rawModel.length > 512) {
      return false;
    }
    model = internString(reader.models, rawModel);
  }

  if (!isNonNegativeSafeInt(inputTokens) || !isNonNegativeSafeInt(outputTokens)) return false;

  let cachedInputTokens: number | undefined;
  let cached = 0;
  if (rawCached !== null) {
    if (!isNonNegativeSafeInt(rawCached)) return false;
    cachedInputTokens = rawCached;
    cached = rawCached;
  }

  let cacheWriteInputTokens: number | undefined;
  let written = 0;
  if (rawWritten !== null) {
    if (!isNonNegativeSafeInt(rawWritten)) return false;
    cacheWriteInputTokens = rawWritten;
    written = rawWritten;
  }
  if (cached + written > inputTokens) return false;

  let cacheWrite1hInputTokens: number | undefined;
  if (rawWritten1h !== null) {
    if (!isNonNegativeSafeInt(rawWritten1h) || rawWritten1h > written) return false;
    cacheWrite1hInputTokens = rawWritten1h;
  }

  let reasoningOutputTokens: number | undefined;
  if (rawReasoning !== null) {
    if (!isNonNegativeSafeInt(rawReasoning) || rawReasoning > outputTokens) return false;
    reasoningOutputTokens = rawReasoning;
  }

  let sessionId: string | undefined;
  if (rawSessionId !== null) {
    if (
      typeof rawSessionId !== "string" ||
      rawSessionId.length === 0 ||
      rawSessionId.length > 512
    ) {
      return false;
    }
    sessionId = internString(reader.sessionIds, rawSessionId);
  }

  let cwd: string | undefined;
  if (rawCwd !== null) {
    if (typeof rawCwd !== "string") return false;
    const validCwd = validateAndInternCwd(reader, rawCwd);
    if (validCwd === null) return false;
    cwd = validCwd;
  }

  let sessionTitle: string | undefined;
  if (rawTitle !== null) {
    if (typeof rawTitle !== "string") return false;
    const validTitle = normalizeAndInternTitle(reader, rawTitle);
    if (validTitle === null) return false;
    sessionTitle = validTitle;
  }

  let costUsd: number | undefined;
  if (rawCost !== null) {
    if (typeof rawCost !== "number" || !Number.isFinite(rawCost) || rawCost < 0) return false;
    costUsd = rawCost;
  }

  let credits: number | undefined;
  if (rawCredits !== null) {
    if (typeof rawCredits !== "number" || !Number.isFinite(rawCredits) || rawCredits < 0) {
      return false;
    }
    credits = rawCredits;
  }

  if (rawTokensUnknown !== 0 && rawTokensUnknown !== 1) return false;

  target.id = id;
  target.occurredAtMs = occurredAtMs;
  target.model = model;
  target.inputTokens = inputTokens;
  target.cachedInputTokens = cachedInputTokens;
  target.cacheWriteInputTokens = cacheWriteInputTokens;
  target.cacheWrite1hInputTokens = cacheWrite1hInputTokens;
  target.outputTokens = outputTokens;
  target.reasoningOutputTokens = reasoningOutputTokens;
  target.sessionId = sessionId;
  target.sessionTitle = sessionTitle;
  target.cwd = cwd;
  target.costUsd = costUsd;
  target.tokensUnknown = rawTokensUnknown === 1 ? true : undefined;
  target.credits = credits;
  return true;
}

export function stageHarnessSource(
  cache: HarnessUsageCache,
  id: string,
  fingerprint: string,
  entries: readonly HarnessUsageEntry[],
): void {
  if (!cache.sourceOrds.has(id)) {
    cache.nextSourceOrd += 1;
    cache.sourceOrds.set(id, cache.nextSourceOrd);
  }
  cache.fingerprints.set(id, fingerprint);
  cache.stagedUpserts.set(id, { fingerprint, entries });
  cache.stagedDeletes.delete(id);
  cache.dataRevision += 1;
  cache.dirty = true;
}

export function removeHarnessSource(cache: HarnessUsageCache, id: string): boolean {
  const hadFingerprint = cache.fingerprints.delete(id);
  const hadOrd = cache.sourceOrds.delete(id);
  const hadStaged = cache.stagedUpserts.delete(id);
  if (!hadFingerprint && !hadOrd && !hadStaged) return false;
  cache.dataRevision += 1;
  if (cache.persistedOnDisk || cache.persistInFlight) {
    cache.mutationSeq += 1;
    cache.stagedDeletes.set(id, cache.mutationSeq);
    cache.dirty = true;
  } else if (hadFingerprint || hadStaged) {
    cache.dirty = true;
  }
  return true;
}

interface PersistedSourceRow {
  readonly id: string;
  readonly ord: number;
  readonly fingerprint: string;
}

function readPersistedSourceRows(
  filePath: string,
  expectedScope?: UsageCacheScopeExpectation,
): PersistedSourceRow[] | null {
  let db: DatabaseSync | null = null;
  try {
    db = openUsageDatabase(filePath, true);
    const versionRow = db.prepare("SELECT value FROM meta WHERE key = 'version'").get() as
      { value?: unknown } | undefined;
    const schemaRow = db.prepare("SELECT value FROM meta WHERE key = 'schema'").get() as
      { value?: unknown } | undefined;
    if (
      !versionRow ||
      versionRow.value !== String(USAGE_CACHE_VERSION) ||
      !schemaRow ||
      schemaRow.value !== USAGE_CACHE_SCHEMA_REVISION
    ) {
      return null;
    }
    if (expectedScope) {
      const scopeRow = db.prepare("SELECT value FROM meta WHERE key = 'scope'").get() as
        { value?: unknown } | undefined;
      if (scopeRow !== undefined) {
        if (scopeRow.value !== expectedScope.scopeKey) return null;
      } else if (expectedScope.scopeKey !== "shared") {
        // Non-shared profile caches must carry an explicit matching scope marker.
        return null;
      }
    }
    // Probe required tables so broken/truncated files fail immediately on load.
    db.prepare("SELECT 1 FROM entries LIMIT 1").get();
    db.prepare("SELECT 1 FROM canonical_entries LIMIT 1").get();

    const rows = db
      .prepare("SELECT source_id, source_ord, fingerprint FROM sources ORDER BY source_ord ASC")
      .all() as Array<{ source_id?: unknown; source_ord?: unknown; fingerprint?: unknown }>;

    const result: PersistedSourceRow[] = [];
    for (const row of rows) {
      if (
        typeof row.source_id !== "string" ||
        typeof row.fingerprint !== "string" ||
        typeof row.source_ord !== "number" ||
        !Number.isSafeInteger(row.source_ord) ||
        row.source_ord <= 0
      ) {
        continue;
      }
      if (
        expectedScope?.expectedSourcePrefix &&
        !sourceBelongsToPrefix(row.source_id, expectedScope.expectedSourcePrefix)
      ) {
        return null;
      }
      result.push({ id: row.source_id, ord: row.source_ord, fingerprint: row.fingerprint });
    }
    return result;
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close failures on corrupt handles.
    }
  }
}

function formatDiskFileSignature(info: {
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}): string {
  return `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
}

/**
 * Load only source fingerprints and ordering from a persisted SQLite cache file.
 * Historical entries stay on disk until queried via streaming cursors.
 */
export function readPersistedHarnessCache(
  filePath: string,
  nowMs: number,
  expectedScope?: UsageCacheScopeExpectation,
): HarnessUsageCache | null {
  const rows = readPersistedSourceRows(filePath, expectedScope);
  if (rows === null) return null;
  const cache = createHarnessUsageCache();
  let maxOrd = 0;
  for (const row of rows) {
    cache.fingerprints.set(row.id, row.fingerprint);
    cache.sourceOrds.set(row.id, row.ord);
    if (row.ord > maxOrd) maxOrd = row.ord;
  }
  cache.nextSourceOrd = maxOrd;
  cache.persistedOnDisk = true;
  cache.persistedAtMs = nowMs;
  try {
    const info = statSync(filePath);
    if (info.isFile()) {
      cache.diskFileIno = info.ino;
      cache.diskFileSignature = formatDiskFileSignature(info);
    }
  } catch {
    // Signature will be populated on the first verification pass.
  }
  return cache;
}

interface SqliteFileIdentity {
  readonly ino: number;
  readonly signature: string;
}

async function readSqliteFileIdentity(filePath: string): Promise<SqliteFileIdentity | null> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(filePath, "r");
    const info = await handle.stat();
    if (!info.isFile() || info.size < SQLITE_HEADER.length) return null;
    const buffer = Buffer.alloc(SQLITE_HEADER.length);
    const { bytesRead } = await handle.read(buffer, 0, SQLITE_HEADER.length, 0);
    if (bytesRead !== SQLITE_HEADER.length || buffer.toString("latin1") !== SQLITE_HEADER) {
      return null;
    }
    return {
      ino: info.ino,
      signature: formatDiskFileSignature(info),
    };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Drop unstaged fingerprints when the backing SQLite file is missing or corrupt while
 * retaining `sourceOrds` so reparsed surviving sources keep their relative deduplication order.
 */
function dropUnstagedFingerprints(cache: HarnessUsageCache): void {
  for (const id of [...cache.fingerprints.keys()]) {
    if (!cache.stagedUpserts.has(id)) {
      cache.fingerprints.delete(id);
    }
  }
  cache.persistedOnDisk = false;
  cache.diskFileIno = null;
  cache.diskFileSignature = "";
  cache.stagedDeletes.clear();
  cache.dataRevision += 1;
  cache.dirty = cache.stagedUpserts.size > 0;
}

/**
 * Ensure the persisted SQLite file still exists before skipping unchanged sources.
 * If the file was removed or corrupted, drop non-staged fingerprints so native storage is
 * reparsed and rewritten cleanly. External replacements and in-place edits must pass the
 * same scope and source checks as a cold load before their rows can be used.
 */
export async function verifyPersistedHarnessCache(
  filePath: string,
  cache: HarnessUsageCache,
  expectedScope?: UsageCacheScopeExpectation,
): Promise<boolean> {
  if (!cache.persistedOnDisk) return true;
  // Fast path: a single stat() detects deletions, truncation, in-place edits, and inode
  // replacements without opening and reading the 16-byte SQLite header on every warm read.
  if (cache.diskFileIno !== null && cache.diskFileSignature !== "") {
    try {
      const info = await stat(filePath);
      if (
        info.isFile() &&
        info.size >= SQLITE_HEADER.length &&
        info.ino === cache.diskFileIno &&
        formatDiskFileSignature(info) === cache.diskFileSignature
      ) {
        return true;
      }
    } catch {
      dropUnstagedFingerprints(cache);
      return false;
    }
  }
  const identity = await readSqliteFileIdentity(filePath);
  if (identity === null) {
    dropUnstagedFingerprints(cache);
    return false;
  }
  if (identity.signature !== cache.diskFileSignature) {
    const rows = readPersistedSourceRows(filePath, expectedScope);
    if (rows === null) {
      dropUnstagedFingerprints(cache);
      return false;
    }
    cache.fingerprints.clear();
    cache.sourceOrds.clear();
    let maxOrd = 0;
    for (const row of rows) {
      if (cache.stagedDeletes.has(row.id)) continue;
      cache.fingerprints.set(row.id, row.fingerprint);
      cache.sourceOrds.set(row.id, row.ord);
      if (row.ord > maxOrd) maxOrd = row.ord;
    }
    for (const [id, staged] of cache.stagedUpserts) {
      cache.fingerprints.set(id, staged.fingerprint);
      if (!cache.sourceOrds.has(id)) {
        maxOrd += 1;
        cache.sourceOrds.set(id, maxOrd);
      }
    }
    cache.nextSourceOrd = maxOrd;
    cache.dataRevision += 1;
  }
  cache.diskFileIno = identity.ino;
  cache.diskFileSignature = identity.signature;
  return true;
}

/** Only an exact, contiguous prefix can keep its original rows and canonical winners. */
function persistedPrefixLength(
  statement: NodeSqlite.StatementSync,
  source: { id: string; ord: number; entries: readonly HarnessUsageEntry[] },
): number {
  let index = 0;
  for (const row of entryRows(statement, source.ord)) {
    const entry = source.entries[index];
    if (!entry || row[ROW_SOURCE_ID] !== source.id || row[ROW_ORDINAL] !== index) return 0;
    const values = entryValues(entry);
    for (let i = 0; i < ENTRY_FIELDS.length; i++) {
      if (row[i] !== values[i]) return 0;
    }
    index++;
  }
  return index;
}

function writeBatchToDatabase(
  db: DatabaseSync,
  upserts: ReadonlyArray<{
    id: string;
    ord: number;
    fingerprint: string;
    entries: readonly HarnessUsageEntry[];
  }>,
  deletes: ReadonlySet<string>,
  initializeSchema: boolean,
  cacheScopeKey?: string,
): void {
  if (initializeSchema) {
    db.exec(SCHEMA_SQL);
  } else {
    db.exec("PRAGMA journal_mode = DELETE; PRAGMA synchronous = NORMAL;");
  }

  const deleteEntriesStmt = db.prepare(DELETE_SOURCE_ENTRIES_SQL);
  const deleteSourceStmt = db.prepare(DELETE_SOURCE_SQL);
  const insertSourceStmt = db.prepare(INSERT_SOURCE_SQL);
  const insertEntryStmt = db.prepare(INSERT_ENTRY_SQL);
  const insertCanonicalInitialStmt = initializeSchema
    ? db.prepare(INSERT_CANONICAL_OR_IGNORE_SQL)
    : null;
  const selectSourceEntryIdsStmt = initializeSchema
    ? null
    : db.prepare(SELECT_SOURCE_ENTRY_IDS_SQL);
  const persistedEntries = initializeSchema
    ? null
    : db.prepare(
        `SELECT ${ENTRY_COLUMNS}, entry_ord, source_id FROM entries WHERE source_ord = ? ORDER BY entry_ord`,
      );
  const deleteCanonicalStmt = initializeSchema ? null : db.prepare(DELETE_CANONICAL_ID_SQL);
  const deleteCanonicalSourceOrdStmt = initializeSchema
    ? null
    : db.prepare(DELETE_CANONICAL_SOURCE_ORD_SQL);
  const reelectCanonicalStmt = initializeSchema ? null : db.prepare(REELECT_CANONICAL_ID_SQL);

  db.exec("BEGIN IMMEDIATE");
  try {
    if (initializeSchema || cacheScopeKey !== undefined) {
      const insertMeta = db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)");
      if (initializeSchema) {
        insertMeta.run("version", String(USAGE_CACHE_VERSION));
        insertMeta.run("schema", USAGE_CACHE_SCHEMA_REVISION);
      }
      if (cacheScopeKey !== undefined) {
        insertMeta.run("scope", cacheScopeKey);
      }
    }

    const affectedEntryIds = initializeSchema ? null : new Set<string>();
    const removeEntries = (sourceId: string): void => {
      if (selectSourceEntryIdsStmt && affectedEntryIds) {
        for (const row of selectSourceEntryIdsStmt.iterate(sourceId)) {
          if (typeof row.id === "string") affectedEntryIds.add(row.id);
        }
      }
      deleteEntriesStmt.run(sourceId);
    };
    for (const id of deletes) {
      removeEntries(id);
      deleteSourceStmt.run(id);
    }
    for (const item of upserts) {
      const prefix = persistedEntries ? persistedPrefixLength(persistedEntries, item) : 0;
      if (!initializeSchema && !prefix) {
        removeEntries(item.id);
        deleteCanonicalSourceOrdStmt?.run(item.ord);
      }
      insertSourceStmt.run(item.id, item.ord, item.fingerprint);
      for (let i = prefix; i < item.entries.length; i += 1) {
        const entry = item.entries[i]!;
        const values = entryValues(entry);
        insertEntryStmt.run(item.ord, i, item.id, ...values);
        if (insertCanonicalInitialStmt) {
          insertCanonicalInitialStmt.run(item.ord, i, ...values);
        } else {
          affectedEntryIds?.add(entry.id);
        }
      }
    }

    if (affectedEntryIds && deleteCanonicalStmt && reelectCanonicalStmt) {
      // Clear all affected slots before re-election so reorderings never collide on the primary key.
      for (const entryId of affectedEntryIds) deleteCanonicalStmt.run(entryId);
      for (const entryId of affectedEntryIds) reelectCanonicalStmt.run(entryId);
    }

    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Ignore rollback errors after failed statement.
    }
    throw error;
  }
}

async function persistHarnessCacheSerial(
  filePath: string,
  cache: HarnessUsageCache,
  nowMs: number,
  cacheScopeKey?: string,
): Promise<void> {
  if (!cache.dirty) return;

  cache.persistInFlight = true;
  try {
    await mkdir(path.dirname(filePath), { recursive: true });
    // Drain any mutations that arrive while an initial rebuild is awaiting rename().
    for (let pass = 0; pass < 4 && cache.dirty; pass += 1) {
      const rebuilding = !cache.persistedOnDisk;
      if (!rebuilding) {
        const info = await stat(filePath);
        if (!info.isFile()) {
          throw new Error(`Cache path is not a regular file: ${filePath}`);
        }
      }

      const snapshotUpserts: Array<{
        id: string;
        ord: number;
        fingerprint: string;
        entries: readonly HarnessUsageEntry[];
        ref: StagedSource;
      }> = [];
      for (const [id, staged] of cache.stagedUpserts) {
        const ord = cache.sourceOrds.get(id);
        if (ord === undefined) continue;
        snapshotUpserts.push({
          id,
          ord,
          fingerprint: staged.fingerprint,
          entries: staged.entries,
          ref: staged,
        });
      }
      snapshotUpserts.sort((left, right) => left.ord - right.ord);
      const snapshotDeletes = new Map(cache.stagedDeletes);
      const deleteSet = new Set(snapshotDeletes.keys());

      if (rebuilding) {
        const temporary = `${filePath}.${randomUUID()}.tmp`;
        try {
          let db: DatabaseSync | null = null;
          try {
            db = openUsageDatabase(temporary, false);
            writeBatchToDatabase(db, snapshotUpserts, deleteSet, true, cacheScopeKey);
          } finally {
            db?.close();
          }
          await rename(temporary, filePath);
          cache.persistedOnDisk = true;
        } finally {
          await rm(temporary, { force: true }).catch(() => undefined);
        }
      } else {
        let db: DatabaseSync | null = null;
        try {
          db = openUsageDatabase(filePath, false);
          writeBatchToDatabase(db, snapshotUpserts, deleteSet, false, cacheScopeKey);
        } finally {
          db?.close();
        }
      }

      for (const item of snapshotUpserts) {
        if (cache.stagedUpserts.get(item.id) === item.ref) {
          cache.stagedUpserts.delete(item.id);
        }
      }
      for (const [id, seq] of snapshotDeletes) {
        if (cache.stagedDeletes.get(id) === seq) {
          cache.stagedDeletes.delete(id);
        }
      }
      cache.dirty = cache.stagedUpserts.size > 0 || cache.stagedDeletes.size > 0;
    }

    cache.persistedAtMs = nowMs;
    cache.persistAttemptedAtMs = nowMs;
    cache.lastPersistFailed = false;
    try {
      const info = await stat(filePath);
      if (info.isFile()) {
        cache.diskFileIno = info.ino;
        cache.diskFileSignature = formatDiskFileSignature(info);
      }
    } catch {
      // Ignore stat failure; the next verification pass will observe disk state.
    }
  } finally {
    cache.persistInFlight = false;
  }
}

/**
 * Serialized per-Harness flush of staged source changes to SQLite. Releases staged entry
 * arrays from V8 memory once committed.
 */
export function persistHarnessCache(
  filePath: string,
  cache: HarnessUsageCache,
  nowMs: number,
  cacheScopeKey?: string,
): Promise<void> {
  const next = cache.persistQueue.then(() =>
    persistHarnessCacheSerial(filePath, cache, nowMs, cacheScopeKey),
  );
  cache.persistQueue = next.catch(() => undefined);
  return next;
}

export type HarnessScanStatus = "complete" | "busy" | "corrupt";

interface UsageRowFilters {
  model: string | null | undefined;
  project: string | null | undefined;
}

function canonicalRows(
  db: DatabaseSync,
  bounds: UtcRangeBounds | null,
  filters?: UsageRowFilters,
): IterableIterator<PersistedEntryRow> {
  const conditions: string[] = [];
  const args: NodeSqlite.SQLInputValue[] = [];
  if (bounds) {
    // Keep both index probes and the cursor on one read snapshot. A range covering all
    // history can stream in primary-key order without a temporary sort by source.
    db.exec("BEGIN");
    const outside = db
      .prepare(
        `
      SELECT EXISTS(SELECT 1 FROM canonical_entries WHERE occurred_at_ms < ?)
          OR EXISTS(SELECT 1 FROM canonical_entries WHERE occurred_at_ms > ?) AS found
    `,
      )
      .get(bounds.minMs, bounds.maxMs);
    if (outside?.found) {
      conditions.push("occurred_at_ms BETWEEN ? AND ?");
      args.push(bounds.minMs, bounds.maxMs);
    }
  }
  if (filters?.model !== undefined) {
    conditions.push("model IS ?");
    args.push(filters.model);
  }
  if (filters?.project !== undefined) {
    conditions.push("cwd IS ?");
    args.push(filters.project);
  }
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  return entryRows(
    db.prepare(`SELECT ${ENTRY_COLUMNS} FROM canonical_entries ${where} ${ENTRY_ORDER}`),
    ...args,
  );
}

/**
 * Visit globally deduplicated entries in deterministic `(source_ord, entry_ord)` order with
 * minimal allocations. Callers must consume `entry` synchronously and never retain a reference to
 * it across callback invocations because persisted rows reuse a scratch object.
 * The optional SQL hints only prune canonical rows. The visitor still checks all filters because
 * the staged path must choose the first copy of each request before filtering.
 *
 * Returns `"complete"` when all entries were scanned, `"busy"` when SQLite returned a transient
 * lock error (leaving disk fingerprints intact), or `"corrupt"` when SQLite failed otherwise
 * (dropping unstaged fingerprints for rebuild). Exceptions thrown by `visit` propagate directly.
 */
export function forEachDeduplicatedHarnessEntry(
  filePath: string,
  cache: HarnessUsageCache,
  utcBounds: UtcRangeBounds | null,
  visit: (entry: UsageEntryView) => void,
  filterHints?: UsageRowFilters,
): HarnessScanStatus {
  const minMs = utcBounds?.minMs ?? -Infinity;
  const maxMs = utcBounds?.maxMs ?? Infinity;

  if (cache.persistedOnDisk && cache.stagedUpserts.size === 0 && cache.stagedDeletes.size === 0) {
    let db: DatabaseSync | null = null;
    try {
      let iterator: IterableIterator<PersistedEntryRow>;
      try {
        db = openUsageDatabase(filePath, true);
        iterator = canonicalRows(db, utcBounds, filterHints);
      } catch (error) {
        if (isSqliteBusyError(error)) return "busy";
        dropUnstagedFingerprints(cache);
        return "corrupt";
      }
      const reader = createRowReader();
      const scratch = createScratchEntry();
      while (true) {
        let step: IteratorResult<PersistedEntryRow>;
        try {
          step = iterator.next();
        } catch (error) {
          if (isSqliteBusyError(error)) return "busy";
          dropUnstagedFingerprints(cache);
          return "corrupt";
        }
        if (step.done) return "complete";
        if (readPersistedRowInto(step.value, reader, scratch)) {
          visit(scratch);
        }
      }
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close failures.
      }
    }
  }

  const seen = new Set<string>();
  const stagedItems: Array<{ ord: number; entries: readonly HarnessUsageEntry[] }> = [];
  const overriddenIds = new Set<string>(cache.stagedDeletes.keys());
  for (const [id, staged] of cache.stagedUpserts) {
    overriddenIds.add(id);
    const ord = cache.sourceOrds.get(id);
    if (ord !== undefined) {
      stagedItems.push({ ord, entries: staged.entries });
    }
  }
  stagedItems.sort((left, right) => left.ord - right.ord);

  const emitSourceEntries = (entries: readonly HarnessUsageEntry[]): void => {
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i]!;
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      if (entry.occurredAtMs >= minMs && entry.occurredAtMs <= maxMs) {
        visit(entry);
      }
    }
  };

  let stagedIdx = 0;
  let status: HarnessScanStatus = "complete";
  if (cache.persistedOnDisk) {
    let db: DatabaseSync | null = null;
    try {
      let iterator: IterableIterator<PersistedEntryRow> | null = null;
      try {
        db = openUsageDatabase(filePath, true);
        const stmt = db.prepare(SELECT_ALL_ENTRIES_SQL);
        iterator = entryRows(stmt);
      } catch (error) {
        if (isSqliteBusyError(error)) {
          status = "busy";
        } else {
          dropUnstagedFingerprints(cache);
          status = "corrupt";
        }
      }
      if (iterator !== null) {
        const reader = createRowReader();
        const scratch = createScratchEntry();
        while (true) {
          let step: IteratorResult<PersistedEntryRow>;
          try {
            step = iterator.next();
          } catch (error) {
            if (isSqliteBusyError(error)) {
              status = "busy";
            } else {
              dropUnstagedFingerprints(cache);
              status = "corrupt";
            }
            break;
          }
          if (step.done) break;
          const row = step.value;
          const rowOrd = row[ROW_ORDINAL] ?? 0;
          while (stagedIdx < stagedItems.length && stagedItems[stagedIdx]!.ord < rowOrd) {
            emitSourceEntries(stagedItems[stagedIdx]!.entries);
            stagedIdx += 1;
          }
          const sourceId = row[ROW_SOURCE_ID];
          if (typeof sourceId === "string" && overriddenIds.has(sourceId)) continue;
          const [id] = row;
          if (seen.has(id)) continue;
          seen.add(id);
          if (
            readPersistedRowInto(row, reader, scratch) &&
            scratch.occurredAtMs >= minMs &&
            scratch.occurredAtMs <= maxMs
          ) {
            visit(scratch);
          }
        }
      }
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close failures.
      }
    }
  }

  while (stagedIdx < stagedItems.length) {
    emitSourceEntries(stagedItems[stagedIdx]!.entries);
    stagedIdx += 1;
  }
  return status;
}

const MIN_OCCURRED_YEAR = 2020;
const MAX_OCCURRED_YEAR = 2100;

/**
 * Collect distinct calendar years present in a Harness cache without loading full rows when the
 * persisted SQLite `idx_canonical_occurred` index can be probed directly.
 */
export function collectHarnessOccurredYears(
  filePath: string,
  cache: HarnessUsageCache,
  yearOfMs: (ms: number) => number,
  startOfLocalYearMs: (year: number) => number,
): { readonly years: Set<number>; readonly status: HarnessScanStatus } {
  const years = new Set<number>();
  if (cache.persistedOnDisk && cache.stagedUpserts.size === 0 && cache.stagedDeletes.size === 0) {
    let db: DatabaseSync | null = null;
    try {
      db = openUsageDatabase(filePath, true);
      const minStmt = db.prepare("SELECT MIN(occurred_at_ms) AS ms FROM canonical_entries");
      const nextStmt = db.prepare(
        "SELECT MIN(occurred_at_ms) AS ms FROM canonical_entries WHERE occurred_at_ms >= ?",
      );
      let row = minStmt.get() as { ms?: unknown } | undefined;
      while (typeof row?.ms === "number" && Number.isSafeInteger(row.ms) && row.ms > 0) {
        const year = yearOfMs(row.ms);
        if (year > MAX_OCCURRED_YEAR) break;
        if (year >= MIN_OCCURRED_YEAR) years.add(year);
        const nextBoundary = startOfLocalYearMs(Math.max(year + 1, MIN_OCCURRED_YEAR));
        const threshold = nextBoundary > row.ms ? nextBoundary : row.ms + 1;
        row = nextStmt.get(threshold) as { ms?: unknown } | undefined;
      }
      return { years, status: "complete" };
    } catch (error) {
      if (isSqliteBusyError(error)) return { years, status: "busy" };
      dropUnstagedFingerprints(cache);
      return { years, status: "corrupt" };
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close failures.
      }
    }
  }

  const status = forEachDeduplicatedHarnessEntry(filePath, cache, null, (entry) => {
    const year = yearOfMs(entry.occurredAtMs);
    if (year >= MIN_OCCURRED_YEAR && year <= MAX_OCCURRED_YEAR) {
      years.add(year);
    }
  });
  return { years, status };
}

/**
 * Lists distinct native session IDs present anywhere in a Harness's local usage cache (persisted
 * SQLite + staged upserts, excluding staged deletes). Used when rolling up subagents so sessions
 * merely filtered out by date/model/project are never mistaken for missing local data.
 */
export function listCachedSessionIds(
  filePath: string,
  cache: HarnessUsageCache,
): { readonly sessionIds: Set<string>; readonly complete: boolean } {
  const sessionIds = new Set<string>();
  let complete = true;
  const overriddenIds = new Set<string>([
    ...cache.stagedDeletes.keys(),
    ...cache.stagedUpserts.keys(),
  ]);
  if (cache.persistedOnDisk) {
    let db: DatabaseSync | null = null;
    try {
      db = openUsageDatabase(filePath, true);
      if (overriddenIds.size === 0) {
        const rows = db
          .prepare("SELECT DISTINCT session_id FROM canonical_entries WHERE session_id IS NOT NULL")
          .all() as Array<{ session_id?: unknown }>;
        for (const row of rows) {
          if (typeof row.session_id === "string" && row.session_id.length > 0) {
            sessionIds.add(row.session_id);
          }
        }
      } else {
        const rows = db
          .prepare(
            "SELECT DISTINCT source_id, session_id FROM entries WHERE session_id IS NOT NULL",
          )
          .all() as Array<{ source_id?: unknown; session_id?: unknown }>;
        for (const row of rows) {
          if (typeof row.source_id === "string" && overriddenIds.has(row.source_id)) {
            continue;
          }
          if (typeof row.session_id === "string" && row.session_id.length > 0) {
            sessionIds.add(row.session_id);
          }
        }
      }
    } catch {
      complete = false;
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close failures.
      }
    }
  }
  for (const staged of cache.stagedUpserts.values()) {
    for (const entry of staged.entries) {
      if (entry.sessionId) sessionIds.add(entry.sessionId);
    }
  }
  return { sessionIds, complete };
}

/** Load persisted per-harness SQLite caches respecting per-harness scope subdirectories. */
export async function loadPersistedHarnessCaches(
  directory: string,
  now: () => number,
  cacheScopes?: Readonly<Record<string, UsageCacheScopeExpectation>>,
): Promise<Map<string, HarnessUsageCache>> {
  const caches = new Map<string, HarnessUsageCache>();
  let names: string[] = [];
  try {
    names = await readdir(directory);
  } catch {
    names = [];
  }
  for (const name of names) {
    if (!name.endsWith(".sqlite")) continue;
    let harness: string;
    try {
      harness = decodeURIComponent(name.slice(0, -".sqlite".length));
    } catch {
      continue;
    }
    const scope = cacheScopes?.[harness];
    if (scope && scope.scopeKey !== "shared") continue;
    const loaded = readPersistedHarnessCache(path.join(directory, name), now(), scope);
    if (loaded) caches.set(harness, loaded);
    await yieldToEventLoop();
  }
  if (cacheScopes) {
    for (const [harness, scope] of Object.entries(cacheScopes)) {
      if (scope.scopeKey === "shared") continue;
      const loaded = readPersistedHarnessCache(
        usageCacheFilePath(directory, harness, scope.scopeKey),
        now(),
        scope,
      );
      if (loaded) caches.set(harness, loaded);
      await yieldToEventLoop();
    }
  }
  return caches;
}
