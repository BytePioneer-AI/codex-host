import { randomUUID } from "node:crypto";
import { mkdir, open, rename, rm, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import type * as NodeSqlite from "node:sqlite";
import type { DatabaseSync } from "node:sqlite";

import type { HarnessUsageEntry } from "@codexhost/harness-adapter";
import { parseHarnessUsageEntry } from "@codexhost/harness-adapter/usage-statistics";

/** Bump when a reader's output or on-disk cache schema changes meaning. */
export const USAGE_CACHE_VERSION = 9;
const USAGE_CACHE_SCHEMA_REVISION = "2";

const SQLITE_HEADER = "SQLite format 3\0";
const SQLITE_BUSY_TIMEOUT_MS = 5_000;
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

const REELECT_CANONICAL_ID_SQL = `
  INSERT INTO canonical_entries (
    source_ord,
    entry_ord,
    id,
    occurred_at_ms,
    model,
    input_tokens,
    cached_input_tokens,
    cache_write_input_tokens,
    cache_write_1h_input_tokens,
    output_tokens,
    reasoning_output_tokens,
    session_id,
    cwd,
    cost_usd,
    credits,
    tokens_unknown,
    session_title
  )
  SELECT
    source_ord,
    entry_ord,
    id,
    occurred_at_ms,
    model,
    input_tokens,
    cached_input_tokens,
    cache_write_input_tokens,
    cache_write_1h_input_tokens,
    output_tokens,
    reasoning_output_tokens,
    session_id,
    cwd,
    cost_usd,
    credits,
    tokens_unknown,
    session_title
  FROM entries
  WHERE id = ?
  ORDER BY source_ord ASC, entry_ord ASC
  LIMIT 1
`;

const INSERT_ENTRY_SQL = `
  INSERT INTO entries (
    source_ord,
    entry_ord,
    source_id,
    id,
    occurred_at_ms,
    model,
    input_tokens,
    cached_input_tokens,
    cache_write_input_tokens,
    cache_write_1h_input_tokens,
    output_tokens,
    reasoning_output_tokens,
    session_id,
    cwd,
    cost_usd,
    credits,
    tokens_unknown,
    session_title
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`;

const INSERT_CANONICAL_OR_IGNORE_SQL = `
  INSERT OR IGNORE INTO canonical_entries (
    source_ord,
    entry_ord,
    id,
    occurred_at_ms,
    model,
    input_tokens,
    cached_input_tokens,
    cache_write_input_tokens,
    cache_write_1h_input_tokens,
    output_tokens,
    reasoning_output_tokens,
    session_id,
    cwd,
    cost_usd,
    credits,
    tokens_unknown,
    session_title
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`;

const SELECT_ALL_CANONICAL_SQL = `
  SELECT
    id,
    occurred_at_ms,
    model,
    input_tokens,
    cached_input_tokens,
    cache_write_input_tokens,
    cache_write_1h_input_tokens,
    output_tokens,
    reasoning_output_tokens,
    session_id,
    cwd,
    cost_usd,
    credits,
    tokens_unknown,
    session_title
  FROM canonical_entries
  ORDER BY source_ord ASC, entry_ord ASC
`;

const SELECT_RANGE_CANONICAL_SQL = `
  SELECT
    id,
    occurred_at_ms,
    model,
    input_tokens,
    cached_input_tokens,
    cache_write_input_tokens,
    cache_write_1h_input_tokens,
    output_tokens,
    reasoning_output_tokens,
    session_id,
    cwd,
    cost_usd,
    credits,
    tokens_unknown,
    session_title
  FROM canonical_entries
  WHERE occurred_at_ms >= ? AND occurred_at_ms <= ?
  ORDER BY source_ord ASC, entry_ord ASC
`;

const SELECT_ALL_ENTRIES_SQL = `
  SELECT
    source_ord,
    source_id,
    id,
    occurred_at_ms,
    model,
    input_tokens,
    cached_input_tokens,
    cache_write_input_tokens,
    cache_write_1h_input_tokens,
    output_tokens,
    reasoning_output_tokens,
    session_id,
    cwd,
    cost_usd,
    credits,
    tokens_unknown,
    session_title
  FROM entries
  ORDER BY source_ord ASC, entry_ord ASC
`;

export interface StagedSource {
  readonly fingerprint: string;
  readonly entries: readonly HarnessUsageEntry[];
}

export interface HarnessUsageCache {
  readonly fingerprints: Map<string, string>;
  readonly sourceOrds: Map<string, number>;
  nextSourceOrd: number;
  mutationSeq: number;
  readonly stagedUpserts: Map<string, StagedSource>;
  readonly stagedDeletes: Map<string, number>;
  persistQueue: Promise<void>;
  persistInFlight: boolean;
  persistedOnDisk: boolean;
  persistedAtMs: number;
  persistAttemptedAtMs: number;
  dirty: boolean;
}

export interface UtcRangeBounds {
  readonly minMs: number;
  readonly maxMs: number;
}

interface PersistedEntryRow {
  source_ord?: number;
  source_id?: string;
  id: string;
  occurred_at_ms: number;
  model: string | null;
  input_tokens: number;
  cached_input_tokens: number | null;
  cache_write_input_tokens: number | null;
  cache_write_1h_input_tokens: number | null;
  output_tokens: number;
  reasoning_output_tokens: number | null;
  session_id: string | null;
  cwd: string | null;
  cost_usd: number | null;
  credits: number | null;
  tokens_unknown: number;
  session_title: string | null;
}

export function createHarnessUsageCache(): HarnessUsageCache {
  return {
    fingerprints: new Map(),
    sourceOrds: new Map(),
    nextSourceOrd: 0,
    mutationSeq: 0,
    stagedUpserts: new Map(),
    stagedDeletes: new Map(),
    persistQueue: Promise.resolve(),
    persistInFlight: false,
    persistedOnDisk: false,
    persistedAtMs: 0,
    persistAttemptedAtMs: 0,
    dirty: false,
  };
}

export function usageCacheFilePath(versionDirectory: string, harness: string): string {
  return path.join(versionDirectory, `${encodeURIComponent(harness)}.sqlite`);
}

function createStringInterner(): (value: string) => string {
  const seen = new Map<string, string>();
  return (value) => {
    const known = seen.get(value);
    if (known !== undefined) return known;
    seen.set(value, value);
    return value;
  };
}

function rowToEntry(
  row: PersistedEntryRow,
  intern: (value: string) => string,
): HarnessUsageEntry | null {
  return parseHarnessUsageEntry({
    id: row.id,
    occurredAtMs: row.occurred_at_ms,
    ...(row.model !== null ? { model: intern(row.model) } : {}),
    inputTokens: row.input_tokens,
    ...(row.cached_input_tokens !== null ? { cachedInputTokens: row.cached_input_tokens } : {}),
    ...(row.cache_write_input_tokens !== null
      ? { cacheWriteInputTokens: row.cache_write_input_tokens }
      : {}),
    ...(row.cache_write_1h_input_tokens !== null
      ? { cacheWrite1hInputTokens: row.cache_write_1h_input_tokens }
      : {}),
    outputTokens: row.output_tokens,
    ...(row.reasoning_output_tokens !== null
      ? { reasoningOutputTokens: row.reasoning_output_tokens }
      : {}),
    ...(row.session_id !== null ? { sessionId: intern(row.session_id) } : {}),
    ...(row.cwd !== null ? { cwd: intern(row.cwd) } : {}),
    ...(row.cost_usd !== null ? { costUsd: row.cost_usd } : {}),
    ...(row.credits !== null ? { credits: row.credits } : {}),
    ...(row.tokens_unknown === 1 ? { tokensUnknown: true as const } : {}),
    ...(row.session_title !== null ? { sessionTitle: intern(row.session_title) } : {}),
  });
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
  cache.dirty = true;
}

export function removeHarnessSource(cache: HarnessUsageCache, id: string): boolean {
  const hadFingerprint = cache.fingerprints.delete(id);
  const hadOrd = cache.sourceOrds.delete(id);
  const hadStaged = cache.stagedUpserts.delete(id);
  if (!hadFingerprint && !hadOrd && !hadStaged) return false;
  if (cache.persistedOnDisk || cache.persistInFlight) {
    cache.mutationSeq += 1;
    cache.stagedDeletes.set(id, cache.mutationSeq);
    cache.dirty = true;
  } else if (hadFingerprint || hadStaged) {
    cache.dirty = true;
  }
  return true;
}

/**
 * Load only source fingerprints and ordering from a persisted SQLite cache file.
 * Historical entries stay on disk until queried via streaming cursors.
 */
export function readPersistedHarnessCache(
  filePath: string,
  nowMs: number,
): HarnessUsageCache | null {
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
    // Probe required tables so broken/truncated files fail immediately on load.
    db.prepare("SELECT 1 FROM entries LIMIT 1").get();
    db.prepare("SELECT 1 FROM canonical_entries LIMIT 1").get();

    const rows = db
      .prepare("SELECT source_id, source_ord, fingerprint FROM sources ORDER BY source_ord ASC")
      .all() as Array<{ source_id?: unknown; source_ord?: unknown; fingerprint?: unknown }>;

    const cache = createHarnessUsageCache();
    let maxOrd = 0;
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
      cache.fingerprints.set(row.source_id, row.fingerprint);
      cache.sourceOrds.set(row.source_id, row.source_ord);
      if (row.source_ord > maxOrd) maxOrd = row.source_ord;
    }
    cache.nextSourceOrd = maxOrd;
    cache.persistedOnDisk = true;
    cache.persistedAtMs = nowMs;
    return cache;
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

async function hasSqliteFileHeader(filePath: string): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(filePath, "r");
    const info = await handle.stat();
    if (!info.isFile() || info.size < SQLITE_HEADER.length) return false;
    const buffer = Buffer.alloc(SQLITE_HEADER.length);
    const { bytesRead } = await handle.read(buffer, 0, SQLITE_HEADER.length, 0);
    return bytesRead === SQLITE_HEADER.length && buffer.toString("latin1") === SQLITE_HEADER;
  } catch {
    return false;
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
  cache.stagedDeletes.clear();
  cache.dirty = cache.stagedUpserts.size > 0;
}

/**
 * Ensure the persisted SQLite file still exists before skipping unchanged sources.
 * If the file was removed or replaced externally, drop non-staged fingerprints so
 * native storage is reparsed and rewritten cleanly.
 */
export async function verifyPersistedHarnessCache(
  filePath: string,
  cache: HarnessUsageCache,
): Promise<boolean> {
  if (!cache.persistedOnDisk) return true;
  if (await hasSqliteFileHeader(filePath)) return true;

  dropUnstagedFingerprints(cache);
  return false;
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
  const deleteCanonicalStmt = initializeSchema ? null : db.prepare(DELETE_CANONICAL_ID_SQL);
  const deleteCanonicalSourceOrdStmt = initializeSchema
    ? null
    : db.prepare(DELETE_CANONICAL_SOURCE_ORD_SQL);
  const reelectCanonicalStmt = initializeSchema ? null : db.prepare(REELECT_CANONICAL_ID_SQL);

  db.exec("BEGIN IMMEDIATE");
  try {
    if (initializeSchema) {
      const insertMeta = db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)");
      insertMeta.run("version", String(USAGE_CACHE_VERSION));
      insertMeta.run("schema", USAGE_CACHE_SCHEMA_REVISION);
    }

    const affectedEntryIds = initializeSchema ? null : new Set<string>();
    if (!initializeSchema && selectSourceEntryIdsStmt && affectedEntryIds) {
      const collectExistingIds = (sourceId: string): void => {
        const rows = selectSourceEntryIdsStmt.all(sourceId) as Array<{ id?: unknown }>;
        for (const row of rows) {
          if (typeof row.id === "string") affectedEntryIds.add(row.id);
        }
      };
      for (const id of deletes) collectExistingIds(id);
      for (const item of upserts) collectExistingIds(item.id);
    }

    for (const id of deletes) {
      deleteEntriesStmt.run(id);
      deleteSourceStmt.run(id);
    }
    for (const item of upserts) {
      if (!initializeSchema) {
        deleteEntriesStmt.run(item.id);
      }
      insertSourceStmt.run(item.id, item.ord, item.fingerprint);
      for (let i = 0; i < item.entries.length; i += 1) {
        const entry = item.entries[i]!;
        const model = entry.model ?? null;
        const cached = entry.cachedInputTokens ?? null;
        const written = entry.cacheWriteInputTokens ?? null;
        const written1h = entry.cacheWrite1hInputTokens ?? null;
        const reasoning = entry.reasoningOutputTokens ?? null;
        const sessionId = entry.sessionId ?? null;
        const cwd = entry.cwd ?? null;
        const costUsd = entry.costUsd ?? null;
        const credits = entry.credits ?? null;
        const tokensUnknown = entry.tokensUnknown === true ? 1 : 0;
        const sessionTitle = entry.sessionTitle ?? null;

        insertEntryStmt.run(
          item.ord,
          i,
          item.id,
          entry.id,
          entry.occurredAtMs,
          model,
          entry.inputTokens,
          cached,
          written,
          written1h,
          entry.outputTokens,
          reasoning,
          sessionId,
          cwd,
          costUsd,
          credits,
          tokensUnknown,
          sessionTitle,
        );
        if (insertCanonicalInitialStmt) {
          insertCanonicalInitialStmt.run(
            item.ord,
            i,
            entry.id,
            entry.occurredAtMs,
            model,
            entry.inputTokens,
            cached,
            written,
            written1h,
            entry.outputTokens,
            reasoning,
            sessionId,
            cwd,
            costUsd,
            credits,
            tokensUnknown,
            sessionTitle,
          );
        } else {
          affectedEntryIds?.add(entry.id);
        }
      }
    }

    if (
      affectedEntryIds &&
      deleteCanonicalStmt &&
      deleteCanonicalSourceOrdStmt &&
      reelectCanonicalStmt
    ) {
      // Clear all affected canonical slots before re-electing so intra-source reordering
      // (e.g. [a, b] -> [b, a]) never collides on PRIMARY KEY (source_ord, entry_ord).
      for (const item of upserts) {
        deleteCanonicalSourceOrdStmt.run(item.ord);
      }
      for (const entryId of affectedEntryIds) {
        deleteCanonicalStmt.run(entryId);
      }
      for (const entryId of affectedEntryIds) {
        reelectCanonicalStmt.run(entryId);
      }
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
            writeBatchToDatabase(db, snapshotUpserts, deleteSet, true);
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
          writeBatchToDatabase(db, snapshotUpserts, deleteSet, false);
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
): Promise<void> {
  const next = cache.persistQueue.then(() => persistHarnessCacheSerial(filePath, cache, nowMs));
  cache.persistQueue = next.catch(() => undefined);
  return next;
}

/**
 * Stream globally deduplicated entries in deterministic `(source_ord, entry_ord)` order.
 *
 * - When all known sources are persisted on disk (`stagedUpserts` and `stagedDeletes` empty),
 *   reads pre-deduplicated `canonical_entries` directly via its `(source_ord, entry_ord)` primary
 *   key (or `idx_canonical_occurred` for bounded ranges), requiring no temp B-tree sort on `all`
 *   and no in-memory `Set<string>`, while preserving global cross-source deduplication even when
 *   forked copies rewrite timestamps.
 * - When unpersisted staged changes exist in memory, merges `entries` and `stagedUpserts` in
 *   full `(source_ord, entry_ord)` order, deduplicating by `entry.id` before applying `utcBounds`.
 */
export function* iterateDeduplicatedHarnessEntries(
  filePath: string,
  cache: HarnessUsageCache,
  utcBounds: UtcRangeBounds | null,
  onCorrupt?: () => void,
): Generator<HarnessUsageEntry> {
  const withinUtcBounds = (entry: HarnessUsageEntry): boolean =>
    utcBounds === null ||
    (entry.occurredAtMs >= utcBounds.minMs && entry.occurredAtMs <= utcBounds.maxMs);

  if (cache.persistedOnDisk && cache.stagedUpserts.size === 0 && cache.stagedDeletes.size === 0) {
    let db: DatabaseSync | null = null;
    try {
      db = openUsageDatabase(filePath, true);
      const intern = createStringInterner();
      const stmt =
        utcBounds === null
          ? db.prepare(SELECT_ALL_CANONICAL_SQL)
          : db.prepare(SELECT_RANGE_CANONICAL_SQL);
      const iterator = (
        utcBounds === null ? stmt.iterate() : stmt.iterate(utcBounds.minMs, utcBounds.maxMs)
      ) as IterableIterator<PersistedEntryRow>;
      for (const row of iterator) {
        const parsed = rowToEntry(row, intern);
        if (parsed !== null) yield parsed;
      }
      return;
    } catch (error) {
      if (!isSqliteBusyError(error)) {
        dropUnstagedFingerprints(cache);
        onCorrupt?.();
      }
      return;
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

  const emitSourceEntries = function* (
    entries: readonly HarnessUsageEntry[],
  ): Generator<HarnessUsageEntry> {
    for (const entry of entries) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      if (withinUtcBounds(entry)) yield entry;
    }
  };

  let stagedIdx = 0;
  if (cache.persistedOnDisk) {
    let db: DatabaseSync | null = null;
    try {
      db = openUsageDatabase(filePath, true);
      const intern = createStringInterner();
      const stmt = db.prepare(SELECT_ALL_ENTRIES_SQL);
      const iterator = stmt.iterate() as IterableIterator<PersistedEntryRow>;

      for (const row of iterator) {
        const rowOrd = row.source_ord ?? 0;
        while (stagedIdx < stagedItems.length && stagedItems[stagedIdx]!.ord < rowOrd) {
          yield* emitSourceEntries(stagedItems[stagedIdx]!.entries);
          stagedIdx += 1;
        }
        if (row.source_id !== undefined && overriddenIds.has(row.source_id)) continue;
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        const parsed = rowToEntry(row, intern);
        if (parsed !== null && withinUtcBounds(parsed)) yield parsed;
      }
    } catch (error) {
      if (!isSqliteBusyError(error)) {
        dropUnstagedFingerprints(cache);
        onCorrupt?.();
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
    yield* emitSourceEntries(stagedItems[stagedIdx]!.entries);
    stagedIdx += 1;
  }
}
