/**
 * Incremental derived SQLite FTS5 index for local session message bodies.
 *
 * Zero external dependencies: uses Node's built-in `node:sqlite` (`DatabaseSync`).
 * Populated lazily from in-memory loaded session views (`user/message` and
 * `assistant/message` plain text only) without cold-scanning historical files.
 * Any corruption or schema mismatch triggers an automatic delete-and-rebuild,
 * and I/O failures log a concise warning without disrupting chat workflows.
 */
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  openSync,
  unlinkSync,
} from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { codexHomeScopeSchema } from "@codexhost/shared-contracts";
import type { DataDir } from "./store.ts";
import type { WireEvent } from "./session-log.ts";
import { isArtifactEventWireEvent } from "./artifacts/ch-artifacts.ts";
import { isUiCardWireEvent } from "./ch-ui-cards.ts";

export const SEARCH_INDEX_FILENAME = "search-index-v1.sqlite";

// The legacy index can include custom homes. Even shared searches must not
// return those rows before the archive scan can establish their ownership.
export function sessionSearchIndexPath(data: DataDir, scope: string): string {
  if (!codexHomeScopeSchema.safeParse(scope).success) return ":memory:";
  return data.path("cache", "codex-profiles", scope, SEARCH_INDEX_FILENAME);
}

export const SEARCH_INDEX_SCHEMA_VERSION = "3";
export const MAX_INDEXED_MESSAGE_BYTES = 16 * 1024;
export const MAX_SEARCH_SNIPPET_CODE_POINTS = 240;

const MAX_QUERY_TOKENS = 8;
const DEFAULT_SEARCH_LIMIT = 20;
const SQLITE_CACHE_SIZE_KIB = -8192;

export type IndexedMessageRole = "user" | "assistant";

export interface IndexedSessionMetadata {
  readonly sessionTitle?: string;
  readonly archived?: boolean;
}

export interface IndexedSessionMessage {
  readonly seq: number;
  readonly role: IndexedMessageRole;
  readonly messageId?: string;
  readonly body: string;
  readonly createdAt: number;
  readonly truncated?: boolean;
}

export interface SyncSessionOptions {
  readonly recordEmptySource?: boolean;
}

export interface SessionMessageSearchHit {
  readonly sessionId: string;
  readonly snippet: string;
  readonly role: IndexedMessageRole;
  readonly messageId?: string;
  readonly seq?: number;
  readonly matchKind: "message";
  readonly sessionTitle?: string;
  readonly archived?: boolean;
  readonly updatedAt?: number;
}

export interface SessionFindInMessageHit {
  readonly seq: number;
  readonly messageId?: string;
  readonly role: IndexedMessageRole;
  readonly matchCount: number;
}

export interface SessionFindInResult {
  readonly items: readonly SessionFindInMessageHit[];
  readonly totalMatches: number;
}

export interface SessionMessageSearchResult {
  readonly items: readonly SessionMessageSearchHit[];
  readonly hasMore: boolean;
}

export interface SessionMessageSearchOptions {
  readonly limit?: number;
  readonly sessionIds?: ReadonlySet<string> | undefined;
  readonly allowSession?: (sessionId: string) => boolean;
  readonly onRejectedSession?: (sessionId: string) => void;
}

const PRIVATE_GROUP_MESSAGE_RE =
  /<msg\b(?:[^>"']|"[^"]*"|'[^']*')*\bprivate\s*=\s*(?:"true"|'true')(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/msg>/gu;

/** Strip private group whisper blocks (`<msg ... private="true">...</msg>`) before indexing. */
export function stripPrivateGroupMessages(raw: string): string {
  return raw.replace(PRIVATE_GROUP_MESSAGE_RE, " ");
}

/** Collapse whitespace runs and strip NUL bytes for displayable message storage. */
export function normalizeMessageBody(raw: string): string {
  return raw.replaceAll("\0", "").replace(/\s+/gu, " ").trim();
}

/** Lowercased, whitespace-folded search representation shared by indexing and querying. */
export function foldSearchText(raw: string): string {
  return normalizeMessageBody(raw).toLowerCase();
}

/** Count non-overlapping case-insensitive literal substring occurrences in folded text. */
export function countLiteralMatches(foldedBody: string, foldedNeedle: string): number {
  if (foldedNeedle.length === 0 || foldedBody.length < foldedNeedle.length) return 0;
  let count = 0;
  let pos = 0;
  while (pos <= foldedBody.length - foldedNeedle.length) {
    const idx = foldedBody.indexOf(foldedNeedle, pos);
    if (idx < 0) break;
    count += 1;
    pos = idx + foldedNeedle.length;
  }
  return count;
}

/**
 * Clamp a UTF-8 string to at most `maxBytes` bytes without splitting UTF-16 surrogate pairs
 * or multi-byte UTF-8 sequences.
 */
export function truncateUtf8Safe(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    let candidateEnd = mid;
    const prev = text.charCodeAt(candidateEnd - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) candidateEnd -= 1;
    if (Buffer.byteLength(text.slice(0, candidateEnd), "utf8") <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  let end = low;
  if (end > 0) {
    const last = text.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  }
  return text.slice(0, end).trimEnd();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractPlainTextBlocks(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!isRecord(block)) continue;
    // Strictly index plain text blocks; exclude images, tool calls/outputs, and reasoning drafts.
    if (block.type !== "text") continue;
    if (typeof block.text !== "string") continue;
    const trimmed = block.text.trim();
    if (trimmed.length > 0) parts.push(trimmed);
  }
  return parts.join("\n");
}

/**
 * Extract indexable plain-text `user/message` and `assistant/message` records from an
 * in-memory `SessionLog` event list. Images, tool calls/outputs, and reasoning drafts are excluded.
 */
export function extractIndexableMessages(
  events: readonly WireEvent[],
  options: { readonly maxBytes?: number; readonly preserveLineBreaks?: boolean } = {},
): IndexedSessionMessage[] {
  const maxBytes = options.maxBytes ?? MAX_INDEXED_MESSAGE_BYTES;
  const preserveLineBreaks = options.preserveLineBreaks === true;
  const result: IndexedSessionMessage[] = [];
  for (const event of events) {
    if (event.type === "user/message") {
      if (!isRecord(event.data) || isUiCardWireEvent(event) || isArtifactEventWireEvent(event))
        continue;
      const rawText = stripPrivateGroupMessages(extractPlainTextBlocks(event.data.content));
      const baseText = preserveLineBreaks
        ? rawText.replaceAll("\0", "").trim()
        : normalizeMessageBody(rawText);
      const truncated = Number.isFinite(maxBytes) && Buffer.byteLength(baseText, "utf8") > maxBytes;
      const normalized = Number.isFinite(maxBytes)
        ? truncateUtf8Safe(baseText, maxBytes)
        : baseText;
      if (normalized.length === 0) continue;
      const messageId =
        typeof event.data.id === "string" && event.data.id.length > 0 ? event.data.id : undefined;
      result.push({
        seq: event.seq,
        role: "user",
        ...(messageId !== undefined ? { messageId } : {}),
        body: normalized,
        createdAt: Number.isFinite(event.time) ? event.time : 0,
        ...(truncated ? { truncated: true } : {}),
      });
    } else if (event.type === "assistant/message") {
      if (!isRecord(event.data) || !isRecord(event.data.message)) continue;
      const rawText = stripPrivateGroupMessages(extractPlainTextBlocks(event.data.message.content));
      const baseText = preserveLineBreaks
        ? rawText.replaceAll("\0", "").trim()
        : normalizeMessageBody(rawText);
      const truncated = Number.isFinite(maxBytes) && Buffer.byteLength(baseText, "utf8") > maxBytes;
      const normalized = Number.isFinite(maxBytes)
        ? truncateUtf8Safe(baseText, maxBytes)
        : baseText;
      if (normalized.length === 0) continue;
      const messageId =
        typeof event.data.message.id === "string" && event.data.message.id.length > 0
          ? event.data.message.id
          : undefined;
      result.push({
        seq: event.seq,
        role: "assistant",
        ...(messageId !== undefined ? { messageId } : {}),
        body: normalized,
        createdAt: Number.isFinite(event.time) ? event.time : 0,
        ...(truncated ? { truncated: true } : {}),
      });
    }
  }
  return result;
}

/**
 * Find all case-insensitive literal substring matches directly in untruncated in-memory
 * `SessionLog` events, preserving full bodies past `MAX_INDEXED_MESSAGE_BYTES` and literal
 * Markdown punctuation inside code blocks/spans.
 */
export function findInSessionEvents(
  events: readonly WireEvent[],
  query: string,
): SessionFindInResult {
  const needle = foldSearchText(query);
  if (needle.length === 0) return { items: [], totalMatches: 0 };
  const messages = extractIndexableMessages(events, {
    maxBytes: Number.POSITIVE_INFINITY,
    preserveLineBreaks: true,
  });
  const items: SessionFindInMessageHit[] = [];
  let totalMatches = 0;
  for (const msg of messages) {
    const searchable = foldSearchText(stripMarkdownForSearch(msg.body));
    const matchCount = countLiteralMatches(searchable, needle);
    if (matchCount <= 0) continue;
    items.push({
      seq: msg.seq,
      ...(msg.messageId !== undefined ? { messageId: msg.messageId } : {}),
      role: msg.role,
      matchCount,
    });
    totalMatches += matchCount;
  }
  return { items, totalMatches };
}

/**
 * Extract a concise contextual snippet around the earliest query token match in `body`,
 * clamped to at most `maxCodePoints` Unicode code points.
 */
export function buildMatchSnippet(
  body: string,
  tokens: readonly string[],
  maxCodePoints = MAX_SEARCH_SNIPPET_CODE_POINTS,
): string {
  const clean = normalizeMessageBody(body);
  if (clean.length === 0) return "";
  const chars = Array.from(clean);
  if (chars.length <= maxCodePoints) return clean;

  const lower = clean.toLowerCase();
  let earliestUtf16 = -1;
  for (const token of tokens) {
    if (token.length === 0) continue;
    const idx = lower.indexOf(token);
    if (idx >= 0 && (earliestUtf16 < 0 || idx < earliestUtf16)) {
      earliestUtf16 = idx;
    }
  }

  let matchCpIndex = 0;
  if (earliestUtf16 > 0) {
    matchCpIndex = Array.from(clean.slice(0, earliestUtf16)).length;
  }

  const leadingContext = Math.min(48, Math.floor(maxCodePoints * 0.25));
  let start = Math.max(0, matchCpIndex - leadingContext);

  const prefix = start > 0 ? "…" : "";
  const tailBudget = Math.max(1, maxCodePoints - prefix.length);
  if (start + tailBudget >= chars.length) {
    start = Math.max(0, chars.length - tailBudget);
    const effectivePrefix = start > 0 ? "…" : "";
    const slice = chars.slice(start, chars.length).join("").trim();
    return `${effectivePrefix}${slice}`;
  }

  const suffix = "…";
  const available = Math.max(1, maxCodePoints - prefix.length - suffix.length);
  const windowEnd = Math.min(chars.length, start + available);
  const slice = chars.slice(start, windowEnd).join("").trim();
  return `${prefix}${slice}${suffix}`;
}

function tokenizeFoldedQuery(query: string): readonly string[] {
  const folded = foldSearchText(query);
  if (folded.length === 0) return [];
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const part of folded.split(" ")) {
    if (part.length === 0 || seen.has(part)) continue;
    seen.add(part);
    tokens.push(part);
    if (tokens.length >= MAX_QUERY_TOKENS) break;
  }
  return tokens;
}

function hashMessages(messages: readonly IndexedSessionMessage[]): string {
  const hash = createHash("sha256");
  for (const msg of messages) {
    hash.update(String(msg.seq));
    hash.update("\0");
    hash.update(msg.role);
    hash.update("\0");
    hash.update(msg.messageId ?? "");
    hash.update("\0");
    hash.update(msg.body);
    hash.update("\n");
  }
  return hash.digest("hex");
}

function isCorruptionError(error: unknown): boolean {
  const err = error as { errcode?: unknown; code?: unknown; message?: unknown } | null;
  if (err && typeof err === "object") {
    const code = err.errcode;
    // SQLITE_CORRUPT (11), SQLITE_CORRUPT_VTAB (267 -> 11), or SQLITE_NOTADB (26)
    if (typeof code === "number" && ((code & 0xff) === 11 || (code & 0xff) === 26)) return true;
    const msg = typeof err.message === "string" ? err.message.toLowerCase() : "";
    if (
      msg.includes("malformed") ||
      msg.includes("not a database") ||
      msg.includes("corrupt") ||
      msg.includes("file is encrypted")
    ) {
      return true;
    }
  }
  return false;
}

function tryClose(db: DatabaseSync): void {
  try {
    db.close();
  } catch {
    // Best effort during recovery or shutdown.
  }
}

function tryChmod0600(filePath: string): void {
  try {
    if (existsSync(filePath)) chmodSync(filePath, 0o600);
  } catch {
    // Best-effort on non-POSIX filesystems (e.g. Windows).
  }
}

function tryUnlinkSqliteFiles(dbPath: string): void {
  for (const target of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try {
      if (existsSync(target)) unlinkSync(target);
    } catch {
      // Ignore cleanup failures; caller handles any subsequent open failure.
    }
  }
}

function createSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS source (
      session_id TEXT PRIMARY KEY,
      content_hash TEXT NOT NULL,
      session_title TEXT NOT NULL DEFAULT '',
      archived INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      message_count INTEGER NOT NULL,
      has_truncated INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS message (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      message_id TEXT,
      seq INTEGER NOT NULL,
      role TEXT NOT NULL,
      body TEXT NOT NULL,
      folded TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (session_id) REFERENCES source(session_id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_message_session_seq ON message(session_id, seq);
    CREATE INDEX IF NOT EXISTS idx_message_created_at ON message(created_at DESC);

    CREATE VIRTUAL TABLE IF NOT EXISTS message_fts USING fts5(
      folded,
      content='message',
      content_rowid='id',
      tokenize='trigram'
    );

    CREATE TRIGGER IF NOT EXISTS message_ai AFTER INSERT ON message BEGIN
      INSERT INTO message_fts(rowid, folded) VALUES (new.id, new.folded);
    END;

    CREATE TRIGGER IF NOT EXISTS message_ad AFTER DELETE ON message BEGIN
      INSERT INTO message_fts(message_fts, rowid, folded) VALUES ('delete', old.id, old.folded);
    END;

    CREATE TRIGGER IF NOT EXISTS message_au AFTER UPDATE ON message BEGIN
      INSERT INTO message_fts(message_fts, rowid, folded) VALUES ('delete', old.id, old.folded);
      INSERT INTO message_fts(rowid, folded) VALUES (new.id, new.folded);
    END;
  `);
  db.prepare(
    `INSERT INTO meta(key, value) VALUES ('schema_version', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(SEARCH_INDEX_SCHEMA_VERSION);
}

function configurePragmas(db: DatabaseSync, enableAutoVacuum = false): void {
  if (enableAutoVacuum) {
    db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
  }
  db.exec(`
    PRAGMA busy_timeout = 3000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA cache_size = ${String(SQLITE_CACHE_SIZE_KIB)};
    PRAGMA temp_store = MEMORY;
    PRAGMA foreign_keys = ON;
  `);
}

function verifyExistingSchema(db: DatabaseSync): boolean {
  const integrity = db.prepare("PRAGMA quick_check(1)").get() as
    { quick_check?: unknown } | undefined;
  if (integrity?.quick_check !== "ok") return false;

  const tables = db
    .prepare(
      `SELECT name FROM sqlite_master WHERE type IN ('table', 'trigger') AND name IN (
        'meta', 'source', 'message', 'message_fts', 'message_ai', 'message_ad', 'message_au'
      )`,
    )
    .all() as Array<{ name: string }>;

  if (tables.length === 0) {
    // Brand-new empty file: set incremental auto_vacuum before creating any tables.
    db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
    createSchema(db);
    return true;
  }

  const names = new Set(tables.map((row) => row.name));
  if (
    !names.has("meta") ||
    !names.has("source") ||
    !names.has("message") ||
    !names.has("message_fts") ||
    !names.has("message_ai") ||
    !names.has("message_ad") ||
    !names.has("message_au")
  ) {
    return false;
  }

  const sourceColumns = db.prepare("PRAGMA table_info(source)").all() as Array<{ name?: string }>;
  const sourceColNames = new Set(sourceColumns.map((col) => col.name));
  if (
    !sourceColNames.has("session_title") ||
    !sourceColNames.has("archived") ||
    !sourceColNames.has("has_truncated")
  ) {
    return false;
  }

  const versionRow = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as
    { value?: unknown } | undefined;
  if (versionRow?.value !== SEARCH_INDEX_SCHEMA_VERSION) {
    return false;
  }

  // Probe FTS5 virtual table readability and external-content consistency so hidden corruption
  // or content-table desync is caught immediately.
  db.prepare("SELECT rowid FROM message_fts LIMIT 1").get();
  try {
    db.exec("INSERT INTO message_fts(message_fts, rank) VALUES('integrity-check', 1);");
  } catch (error) {
    const code = (error as { errcode?: unknown } | null)?.errcode;
    // Preserve transient permission/locking errors without deleting the DB.
    if (
      typeof code === "number" &&
      ((code & 0xff) === 3 || (code & 0xff) === 5 || (code & 0xff) === 6 || (code & 0xff) === 8)
    ) {
      throw error;
    }
    return false;
  }
  return true;
}

interface QueryCandidateRow {
  readonly session_id: string;
  readonly message_id: string | null;
  readonly seq: number;
  readonly role: string;
  readonly body: string;
  readonly created_at: number;
  readonly session_title: string;
  readonly archived: number;
  readonly updated_at: number;
}

function stripMarkdownProse(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
    .replace(/(\*\*|__|~~)(?=\S)(.+?)(?<=\S)\1/gu, "$2")
    .replace(/(^|[\s([{"'])(\*|_)(?=\S)([^*_]+?)(?<=\S)\2(?=[\s.,!?;:)\]}"']|$)/gu, "$1$3")
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gmu, "");
}

/**
 * Strip common Markdown formatting from prose while preserving literal punctuation inside
 * fenced code blocks and inline code spans (so `` `**literal**` `` matches rendered text).
 */
export function stripMarkdownForSearch(text: string): string {
  const out: string[] = [];
  let proseStart = 0;
  let i = 0;

  const flushProse = (end: number): void => {
    if (end > proseStart) {
      out.push(stripMarkdownProse(text.slice(proseStart, end)));
    }
  };

  while (i < text.length) {
    const ch = text[i];
    // Fenced code blocks: ```...``` or ~~~...~~~ (at start of string, line start, or space-folded).
    if (
      (ch === "`" || ch === "~") &&
      text[i + 1] === ch &&
      text[i + 2] === ch &&
      (i === 0 || text[i - 1] === "\n" || text[i - 1] === " " || text[i - 1] === "\t")
    ) {
      let fenceLen = 3;
      while (i + fenceLen < text.length && text[i + fenceLen] === ch) fenceLen += 1;
      const fence = ch.repeat(fenceLen);
      const bodyStart = i + fenceLen;
      const nlIdx = text.indexOf("\n", bodyStart);
      if (nlIdx >= 0) {
        // Multi-line fenced block: skip optional info string line up to '\n'.
        const closeSearchStart = nlIdx + 1;
        const closeIdx = text.indexOf(fence, closeSearchStart);
        if (closeIdx >= 0) {
          flushProse(i);
          out.push(text.slice(closeSearchStart, closeIdx));
          i = closeIdx + fenceLen;
          proseStart = i;
          continue;
        }
      } else {
        // Space-folded fenced block (e.g. from stored single-line SQLite body).
        const closeIdx = text.indexOf(fence, bodyStart);
        if (closeIdx > bodyStart) {
          flushProse(i);
          let inner = text.slice(bodyStart, closeIdx);
          const foldedLangMatch = inner.match(/^[a-zA-Z0-9_+-]+[ \t]+([\s\S]*)$/u);
          if (foldedLangMatch?.[1] !== undefined) {
            inner = foldedLangMatch[1];
          }
          out.push(inner);
          i = closeIdx + fenceLen;
          proseStart = i;
          continue;
        }
      }
    }

    // Inline code spans: one or more backticks matched by an equal-length closing backtick run.
    if (ch === "`") {
      let tickLen = 1;
      while (i + tickLen < text.length && text[i + tickLen] === "`") tickLen += 1;
      let searchPos = i + tickLen;
      let closeIdx = -1;
      while (searchPos < text.length) {
        const candidate = text.indexOf("`", searchPos);
        if (candidate < 0) break;
        let runLen = 1;
        while (candidate + runLen < text.length && text[candidate + runLen] === "`") runLen += 1;
        if (runLen === tickLen) {
          closeIdx = candidate;
          break;
        }
        searchPos = candidate + runLen;
      }
      if (closeIdx >= 0) {
        flushProse(i);
        let codeContent = text.slice(i + tickLen, closeIdx);
        // CommonMark strips one leading and one trailing space when both are present and content isn't all spaces.
        if (
          codeContent.length >= 2 &&
          codeContent.startsWith(" ") &&
          codeContent.endsWith(" ") &&
          codeContent.trim().length > 0
        ) {
          codeContent = codeContent.slice(1, -1);
        }
        out.push(codeContent);
        i = closeIdx + tickLen;
        proseStart = i;
        continue;
      }
      i += tickLen;
      continue;
    }

    i += 1;
  }

  flushProse(text.length);
  return out.join("");
}

interface SingleSessionMessageRow {
  readonly seq: number;
  readonly message_id: string | null;
  readonly role: string;
  readonly body: string;
  readonly folded: string;
}

export class SessionMessageSearchIndex {
  private db: DatabaseSync | undefined;
  private closed = false;
  private warnedCount = 0;

  constructor(private readonly dbPath: string) {}

  private get isMemory(): boolean {
    return this.dbPath === ":memory:";
  }

  private warn(context: string, error: unknown): void {
    this.warnedCount += 1;
    if (this.warnedCount > 10 && this.warnedCount % 25 !== 0) return;
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[session-message-search] ${context}: ${message}`);
  }

  private openFresh(): DatabaseSync {
    if (this.isMemory || !existsSync(this.dbPath)) {
      return this.recreateDatabase();
    }
    tryChmod0600(this.dbPath);

    const db = new DatabaseSync(this.dbPath);
    try {
      configurePragmas(db, false);
      if (!verifyExistingSchema(db)) {
        db.close();
        tryUnlinkSqliteFiles(this.dbPath);
        return this.recreateDatabase();
      }
      tryChmod0600(this.dbPath);
      tryChmod0600(`${this.dbPath}-wal`);
      tryChmod0600(`${this.dbPath}-shm`);
      return db;
    } catch (error) {
      tryClose(db);
      if (isCorruptionError(error)) {
        this.warn("rebuilding corrupted or incompatible search index", error);
        tryUnlinkSqliteFiles(this.dbPath);
        return this.recreateDatabase();
      }
      throw error;
    }
  }

  private recreateDatabase(): DatabaseSync {
    if (!this.isMemory) {
      mkdirSync(dirname(this.dbPath), { recursive: true });
      const fd = openSync(this.dbPath, fsConstants.O_CREAT | fsConstants.O_RDWR, 0o600);
      closeSync(fd);
      tryChmod0600(this.dbPath);
    }
    const db = new DatabaseSync(this.dbPath);
    try {
      configurePragmas(db, true);
      createSchema(db);
      if (!this.isMemory) {
        tryChmod0600(this.dbPath);
        tryChmod0600(`${this.dbPath}-wal`);
        tryChmod0600(`${this.dbPath}-shm`);
      }
      return db;
    } catch (error) {
      tryClose(db);
      throw error;
    }
  }

  private ensureDb(): DatabaseSync | undefined {
    if (this.closed) return undefined;
    if (this.db !== undefined) return this.db;
    try {
      this.db = this.openFresh();
      return this.db;
    } catch (error) {
      this.warn("open failed", error);
      return undefined;
    }
  }

  private resetForCorruption(): DatabaseSync | undefined {
    if (this.closed) return undefined;
    if (this.db !== undefined) {
      tryClose(this.db);
      this.db = undefined;
    }
    if (!this.isMemory) tryUnlinkSqliteFiles(this.dbPath);
    try {
      this.db = this.recreateDatabase();
      return this.db;
    } catch (error) {
      this.warn("rebuild failed", error);
      return undefined;
    }
  }

  /**
   * Atomically replace all indexed messages for one session in a single transaction.
   * Identical content hashes short-circuit message rewrites while keeping metadata fresh.
   * Empty message lists purge prior rows without eagerly creating an empty database file.
   */
  replaceSession(
    sessionId: string,
    messages: readonly IndexedSessionMessage[],
    updatedAt = Date.now(),
    metadata: IndexedSessionMetadata = {},
    options: SyncSessionOptions = {},
  ): boolean {
    return this.syncSession(sessionId, messages, updatedAt, metadata, "replace", options);
  }

  /**
   * Incrementally merge a partial tail page into the session's existing index without deleting
   * older paginated messages. Rows are matched by `message_id` (or `(seq, role)` when absent).
   */
  mergeSession(
    sessionId: string,
    messages: readonly IndexedSessionMessage[],
    updatedAt = Date.now(),
    metadata: IndexedSessionMetadata = {},
  ): boolean {
    return this.syncSession(sessionId, messages, updatedAt, metadata, "merge", {});
  }

  private syncSession(
    sessionId: string,
    messages: readonly IndexedSessionMessage[],
    updatedAt: number,
    metadata: IndexedSessionMetadata,
    mode: "replace" | "merge",
    options: SyncSessionOptions,
  ): boolean {
    if (this.closed || sessionId.length === 0) return false;

    const prepared = messages
      .map((msg) => {
        const cleaned = stripPrivateGroupMessages(msg.body);
        const normalized = normalizeMessageBody(cleaned);
        const truncated =
          msg.truncated === true ||
          Buffer.byteLength(normalized, "utf8") > MAX_INDEXED_MESSAGE_BYTES;
        const body = truncateUtf8Safe(normalized, MAX_INDEXED_MESSAGE_BYTES);
        return {
          seq: msg.seq,
          role: msg.role,
          ...(msg.messageId !== undefined && msg.messageId.length > 0
            ? { messageId: msg.messageId }
            : {}),
          body,
          folded: body.toLowerCase(),
          createdAt: Number.isFinite(msg.createdAt) ? msg.createdAt : updatedAt,
          truncated,
        };
      })
      .filter((msg) => msg.body.length > 0);
    const hasTruncatedFlag = prepared.some((msg) => msg.truncated) ? 1 : 0;

    // Avoid creating a fresh SQLite file when there is nothing to index yet, unless the caller
    // explicitly wants to record an empty-body session as fully indexed (e.g. tool-only/image-only).
    if (
      prepared.length === 0 &&
      options.recordEmptySource !== true &&
      this.db === undefined &&
      !this.isMemory &&
      !existsSync(this.dbPath)
    ) {
      return true;
    }

    const sessionTitle =
      typeof metadata.sessionTitle === "string" ? metadata.sessionTitle.trim() : "";
    const archivedFlag = metadata.archived === true ? 1 : 0;
    const normalizedUpdatedAt = Number.isFinite(updatedAt) ? Math.trunc(updatedAt) : Date.now();

    const updateSourceMetaIfChanged = (
      db: DatabaseSync,
      existing: {
        session_title?: string;
        archived?: number;
        updated_at?: number;
      },
    ): void => {
      if (
        existing.session_title !== sessionTitle ||
        existing.archived !== archivedFlag ||
        existing.updated_at !== normalizedUpdatedAt
      ) {
        db.prepare(
          `UPDATE source
           SET session_title = ?, archived = ?, updated_at = ?
           WHERE session_id = ?`,
        ).run(sessionTitle, archivedFlag, normalizedUpdatedAt, sessionId);
      }
    };

    const run = (db: DatabaseSync): void => {
      if (prepared.length === 0) {
        const existing = db
          .prepare(
            "SELECT content_hash, session_title, archived, updated_at, message_count, has_truncated FROM source WHERE session_id = ?",
          )
          .get(sessionId) as
          | {
              content_hash?: string;
              session_title?: string;
              archived?: number;
              updated_at?: number;
              message_count?: number;
              has_truncated?: number;
            }
          | undefined;
        if (mode === "merge") {
          if (existing !== undefined) updateSourceMetaIfChanged(db, existing);
          return;
        }
        if (existing === undefined && options.recordEmptySource !== true) {
          return;
        }
        const emptyHash = hashMessages([]);
        if (
          existing !== undefined &&
          existing.content_hash === emptyHash &&
          existing.message_count === 0 &&
          existing.has_truncated === 0
        ) {
          updateSourceMetaIfChanged(db, existing);
          return;
        }
        db.exec("BEGIN IMMEDIATE");
        try {
          db.prepare("DELETE FROM message WHERE session_id = ?").run(sessionId);
          db.prepare(
            `INSERT INTO source(session_id, content_hash, session_title, archived, updated_at, message_count, has_truncated)
             VALUES (?, ?, ?, ?, ?, 0, 0)
             ON CONFLICT(session_id) DO UPDATE SET
               content_hash = excluded.content_hash,
               session_title = excluded.session_title,
               archived = excluded.archived,
               updated_at = excluded.updated_at,
               message_count = 0,
               has_truncated = 0`,
          ).run(sessionId, emptyHash, sessionTitle, archivedFlag, normalizedUpdatedAt);
          db.exec("COMMIT");
        } catch (error) {
          try {
            db.exec("ROLLBACK");
          } catch {
            // Ignore rollback error.
          }
          throw error;
        }
        try {
          db.exec("PRAGMA incremental_vacuum(64);");
        } catch {
          // Best-effort page reclamation.
        }
        return;
      }

      const rawHash = hashMessages(prepared);
      const contentHash = mode === "merge" ? `merge:${rawHash}` : rawHash;
      const existing = db
        .prepare(
          "SELECT content_hash, session_title, archived, updated_at, has_truncated FROM source WHERE session_id = ?",
        )
        .get(sessionId) as
        | {
            content_hash?: string;
            session_title?: string;
            archived?: number;
            updated_at?: number;
            has_truncated?: number;
          }
        | undefined;
      if (
        existing?.content_hash === contentHash &&
        (mode === "merge"
          ? existing.has_truncated === 1 || hasTruncatedFlag === 0
          : existing.has_truncated === hasTruncatedFlag)
      ) {
        updateSourceMetaIfChanged(db, existing);
        return;
      }

      db.exec("BEGIN IMMEDIATE");
      try {
        if (mode === "replace") {
          db.prepare("DELETE FROM message WHERE session_id = ?").run(sessionId);
          db.prepare(
            `INSERT INTO source(session_id, content_hash, session_title, archived, updated_at, message_count, has_truncated)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(session_id) DO UPDATE SET
               content_hash = excluded.content_hash,
               session_title = excluded.session_title,
               archived = excluded.archived,
               updated_at = excluded.updated_at,
               message_count = excluded.message_count,
               has_truncated = excluded.has_truncated`,
          ).run(
            sessionId,
            contentHash,
            sessionTitle,
            archivedFlag,
            normalizedUpdatedAt,
            prepared.length,
            hasTruncatedFlag,
          );

          const insertMessage = db.prepare(
            `INSERT INTO message(session_id, message_id, seq, role, body, folded, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          );
          for (const msg of prepared) {
            insertMessage.run(
              sessionId,
              msg.messageId ?? null,
              msg.seq,
              msg.role,
              msg.body,
              msg.folded,
              Math.trunc(msg.createdAt),
            );
          }
        } else {
          db.prepare(
            `INSERT INTO source(session_id, content_hash, session_title, archived, updated_at, message_count, has_truncated)
             VALUES (?, ?, ?, ?, ?, 0, ?)
             ON CONFLICT(session_id) DO NOTHING`,
          ).run(
            sessionId,
            contentHash,
            sessionTitle,
            archivedFlag,
            normalizedUpdatedAt,
            hasTruncatedFlag,
          );

          interface ExistingMessageRow {
            readonly id: number;
            readonly message_id: string | null;
            readonly seq: number;
            readonly role: string;
            readonly body: string;
            readonly created_at: number;
          }
          const existingRows = db
            .prepare(
              "SELECT id, message_id, seq, role, body, created_at FROM message WHERE session_id = ?",
            )
            .all(sessionId) as unknown as ExistingMessageRow[];
          const byMessageId = new Map<string, ExistingMessageRow>();
          const bySeqRole = new Map<string, ExistingMessageRow>();
          for (const row of existingRows) {
            if (typeof row.message_id === "string" && row.message_id.length > 0) {
              byMessageId.set(row.message_id, row);
            } else {
              bySeqRole.set(`${row.seq}\0${row.role}`, row);
            }
          }

          const updateMessage = db.prepare(
            `UPDATE message
             SET seq = ?, role = ?, body = ?, folded = ?, created_at = ?
             WHERE id = ?`,
          );
          const insertMessage = db.prepare(
            `INSERT INTO message(session_id, message_id, seq, role, body, folded, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          );

          for (const msg of prepared) {
            const createdAt = Math.trunc(msg.createdAt);
            const matched =
              msg.messageId !== undefined
                ? byMessageId.get(msg.messageId)
                : bySeqRole.get(`${msg.seq}\0${msg.role}`);
            if (matched !== undefined) {
              if (
                matched.seq !== msg.seq ||
                matched.role !== msg.role ||
                matched.body !== msg.body ||
                matched.created_at !== createdAt
              ) {
                updateMessage.run(msg.seq, msg.role, msg.body, msg.folded, createdAt, matched.id);
              }
            } else {
              const info = insertMessage.run(
                sessionId,
                msg.messageId ?? null,
                msg.seq,
                msg.role,
                msg.body,
                msg.folded,
                createdAt,
              );
              const insertedRow: ExistingMessageRow = {
                id: Number(info.lastInsertRowid),
                message_id: msg.messageId ?? null,
                seq: msg.seq,
                role: msg.role,
                body: msg.body,
                created_at: createdAt,
              };
              if (msg.messageId !== undefined) {
                byMessageId.set(msg.messageId, insertedRow);
              } else {
                bySeqRole.set(`${msg.seq}\0${msg.role}`, insertedRow);
              }
            }
          }

          const countRow = db
            .prepare("SELECT COUNT(*) AS cnt FROM message WHERE session_id = ?")
            .get(sessionId) as { cnt: number };
          db.prepare(
            `UPDATE source
             SET content_hash = ?, session_title = ?, archived = ?, updated_at = ?, message_count = ?,
                 has_truncated = MAX(has_truncated, ?)
             WHERE session_id = ?`,
          ).run(
            contentHash,
            sessionTitle,
            archivedFlag,
            normalizedUpdatedAt,
            countRow.cnt,
            hasTruncatedFlag,
            sessionId,
          );
        }
        db.exec("COMMIT");
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // Ignore rollback error.
        }
        throw error;
      }
    };

    const db = this.ensureDb();
    if (db === undefined) return false;
    try {
      run(db);
      return true;
    } catch (error) {
      if (isCorruptionError(error)) {
        this.warn("rebuilding after write corruption", error);
        const rebuilt = this.resetForCorruption();
        if (rebuilt !== undefined) {
          try {
            run(rebuilt);
            return true;
          } catch (retryError) {
            this.warn("write retry after rebuild failed", retryError);
            return false;
          }
        }
      }
      this.warn(`upsert failed for ${sessionId}`, error);
      return false;
    }
  }

  /**
   * Update persisted display metadata (`sessionTitle`, `archived`, `updatedAt`) for an already
   * indexed session without re-reading or rewriting message bodies.
   */
  updateSessionMetadata(
    sessionId: string,
    metadata: IndexedSessionMetadata & { readonly updatedAt?: number },
  ): void {
    if (this.closed || sessionId.length === 0) return;
    if (this.db === undefined && !this.isMemory && !existsSync(this.dbPath)) return;

    const updates: string[] = [];
    const params: Array<string | number> = [];
    if (typeof metadata.sessionTitle === "string") {
      updates.push("session_title = ?");
      params.push(metadata.sessionTitle.trim());
    }
    if (typeof metadata.archived === "boolean") {
      updates.push("archived = ?");
      params.push(metadata.archived ? 1 : 0);
    }
    if (typeof metadata.updatedAt === "number" && Number.isFinite(metadata.updatedAt)) {
      updates.push("updated_at = ?");
      params.push(Math.trunc(metadata.updatedAt));
    }
    if (updates.length === 0) return;

    const db = this.ensureDb();
    if (db === undefined) return;
    try {
      db.prepare(`UPDATE source SET ${updates.join(", ")} WHERE session_id = ?`).run(
        ...params,
        sessionId,
      );
    } catch (error) {
      if (isCorruptionError(error)) {
        this.warn("rebuilding after metadata update corruption", error);
        this.resetForCorruption();
        return;
      }
      this.warn(`metadata update failed for ${sessionId}`, error);
    }
  }

  /** Hard-delete all indexed messages and metadata for a deleted or ineligible session. */
  deleteSession(sessionId: string): void {
    if (this.closed || sessionId.length === 0) return;
    if (this.db === undefined && !this.isMemory && !existsSync(this.dbPath)) return;

    const run = (db: DatabaseSync): void => {
      db.exec("BEGIN IMMEDIATE");
      try {
        db.prepare("DELETE FROM message WHERE session_id = ?").run(sessionId);
        db.prepare("DELETE FROM source WHERE session_id = ?").run(sessionId);
        db.exec("COMMIT");
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // Ignore rollback error.
        }
        throw error;
      }
      try {
        db.exec("PRAGMA incremental_vacuum(64);");
      } catch {
        // Best-effort page reclamation.
      }
    };

    const db = this.ensureDb();
    if (db === undefined) return;
    try {
      run(db);
    } catch (error) {
      if (isCorruptionError(error)) {
        this.warn("rebuilding after delete corruption", error);
        this.resetForCorruption();
        return;
      }
      this.warn(`delete failed for ${sessionId}`, error);
    }
  }

  /**
   * Search indexed message bodies, deduplicating in SQL to keep the strongest hit per session
   * and paginating in batches until `limit + 1` eligible sessions are gathered.
   * Tokens with >= 3 Unicode code points use FTS5 `trigram` (`AND` combined);
   * 1–2 code point tokens fall back to exact `instr(folded, ?)` matching.
   */
  search(query: string, options: SessionMessageSearchOptions = {}): SessionMessageSearchResult {
    if (this.closed || options.sessionIds?.size === 0) return { items: [], hasMore: false };
    if (this.db === undefined && !this.isMemory && !existsSync(this.dbPath)) {
      return { items: [], hasMore: false };
    }
    const tokens = tokenizeFoldedQuery(query);
    if (tokens.length === 0) return { items: [], hasMore: false };

    const limit = Math.max(1, Math.min(options.limit ?? DEFAULT_SEARCH_LIMIT, 100));
    const batchSize = Math.max(limit * 4, 64);
    // One bound value keeps large projects below SQLite's host parameter limit.
    const scope = options.sessionIds ? "AND m.session_id IN (SELECT value FROM json_each(?))" : "";
    const ids = options.sessionIds ? [JSON.stringify([...options.sessionIds])] : [];

    const ftsTokens = tokens.filter((token) => Array.from(token).length >= 3);
    const shortTokens = tokens.filter((token) => Array.from(token).length < 3);

    const runQueryBatch = (db: DatabaseSync, offset: number): QueryCandidateRow[] => {
      const run = (sql: string, ...params: string[]) =>
        db.prepare(sql).all(...params, ...ids, batchSize, offset) as unknown as QueryCandidateRow[];
      const runInstrFallback = (): QueryCandidateRow[] => {
        const clauses = tokens.map(() => "instr(m.folded, ?) > 0").join(" AND ");
        const sql = `
          WITH ranked AS (
            SELECT
              m.session_id,
              m.message_id,
              m.role,
              m.body,
              m.created_at,
              m.seq,
              s.session_title,
              s.archived,
              s.updated_at,
              ROW_NUMBER() OVER (
                PARTITION BY m.session_id
                ORDER BY m.created_at DESC, m.seq DESC
              ) AS rn
            FROM message m
            JOIN source s ON s.session_id = m.session_id
            WHERE ${clauses} ${scope}
          )
          SELECT session_id, message_id, seq, role, body, created_at, session_title, archived, updated_at
          FROM ranked
          WHERE rn = 1
          ORDER BY created_at DESC, seq DESC
          LIMIT ? OFFSET ?
        `;
        return run(sql, ...tokens);
      };

      if (ftsTokens.length === 0) {
        return runInstrFallback();
      }

      const ftsMatch = ftsTokens.map((token) => `"${token.replaceAll('"', '""')}"`).join(" AND ");
      const shortClauses = shortTokens.map(() => "AND instr(m.folded, ?) > 0").join(" ");
      const sql = `
        WITH ranked AS (
          SELECT
            m.session_id,
            m.message_id,
            m.role,
            m.body,
            m.created_at,
            m.seq,
            s.session_title,
            s.archived,
            s.updated_at,
            bm25(message_fts) AS rank,
            ROW_NUMBER() OVER (
              PARTITION BY m.session_id
              ORDER BY bm25(message_fts) ASC, m.created_at DESC, m.seq DESC
            ) AS rn
          FROM message_fts
          JOIN message m ON m.id = message_fts.rowid
          JOIN source s ON s.session_id = m.session_id
          WHERE message_fts MATCH ? ${shortClauses} ${scope}
        )
        SELECT session_id, message_id, seq, role, body, created_at, session_title, archived, updated_at
        FROM ranked
        WHERE rn = 1
        ORDER BY rank ASC, created_at DESC, seq DESC
        LIMIT ? OFFSET ?
      `;
      try {
        return run(sql, ftsMatch, ...shortTokens);
      } catch (error) {
        if (isCorruptionError(error)) throw error;
        // Defensive fallback if an unusual token sequence triggers an FTS syntax error.
        return runInstrFallback();
      }
    };

    const db = this.ensureDb();
    if (db === undefined) return { items: [], hasMore: false };

    const hits: SessionMessageSearchHit[] = [];
    const seenSessions = new Set<string>();
    const rejectedSessions = new Set<string>();
    let hasMore = false;
    let offset = 0;

    try {
      while (!hasMore) {
        const rows = runQueryBatch(db, offset);
        if (rows.length === 0) break;

        for (const row of rows) {
          if (seenSessions.has(row.session_id) || rejectedSessions.has(row.session_id)) continue;
          if (options.allowSession && !options.allowSession(row.session_id)) {
            rejectedSessions.add(row.session_id);
            options.onRejectedSession?.(row.session_id);
            continue;
          }
          seenSessions.add(row.session_id);
          if (hits.length >= limit) {
            hasMore = true;
            break;
          }
          const role: IndexedMessageRole = row.role === "user" ? "user" : "assistant";
          hits.push({
            sessionId: row.session_id,
            snippet: buildMatchSnippet(row.body, tokens),
            role,
            ...(typeof row.message_id === "string" && row.message_id.length > 0
              ? { messageId: row.message_id }
              : {}),
            ...(Number.isFinite(row.seq) ? { seq: row.seq } : {}),
            matchKind: "message",
            ...(typeof row.session_title === "string" && row.session_title.length > 0
              ? { sessionTitle: row.session_title }
              : {}),
            archived: row.archived === 1,
            ...(Number.isFinite(row.updated_at) && row.updated_at > 0
              ? { updatedAt: row.updated_at }
              : {}),
          });
        }

        if (rows.length < batchSize) break;
        offset += rows.length;
      }
    } catch (error) {
      if (isCorruptionError(error)) {
        this.warn("rebuilding after query corruption", error);
        this.resetForCorruption();
        return { items: [], hasMore: false };
      }
      this.warn("search query failed", error);
      return { items: [], hasMore: false };
    }

    return { items: hits, hasMore };
  }

  /**
   * Check whether a session has been completely indexed via `replaceSession` (not just a
   * partial tail `mergeSession`).
   */
  isSessionFullyIndexed(sessionId: string): boolean {
    if (this.closed || sessionId.length === 0) return false;
    if (this.db === undefined && !this.isMemory && !existsSync(this.dbPath)) {
      return false;
    }
    const db = this.ensureDb();
    if (db === undefined) return false;
    try {
      const row = db
        .prepare("SELECT content_hash FROM source WHERE session_id = ?")
        .get(sessionId) as { content_hash?: unknown } | undefined;
      return typeof row?.content_hash === "string" && !row.content_hash.startsWith("merge:");
    } catch (error) {
      if (isCorruptionError(error)) {
        this.warn("rebuilding after session index check corruption", error);
        this.resetForCorruption();
        return false;
      }
      this.warn(`session index check failed for ${sessionId}`, error);
      return false;
    }
  }

  /**
   * True when at least one indexed message in `sessionId` exceeded `MAX_INDEXED_MESSAGE_BYTES`
   * and was truncated in SQLite (so single-session find should scan untruncated events instead).
   */
  sessionHasTruncatedMessages(sessionId: string): boolean {
    if (this.closed || sessionId.length === 0) return false;
    if (this.db === undefined && !this.isMemory && !existsSync(this.dbPath)) {
      return false;
    }
    const db = this.ensureDb();
    if (db === undefined) return true;
    try {
      const row = db
        .prepare("SELECT has_truncated FROM source WHERE session_id = ?")
        .get(sessionId) as { has_truncated?: unknown } | undefined;
      return row?.has_truncated === 1;
    } catch (error) {
      if (isCorruptionError(error)) {
        this.warn("rebuilding after session truncation check corruption", error);
        this.resetForCorruption();
        return true;
      }
      this.warn(`session truncation check failed for ${sessionId}`, error);
      return true;
    }
  }

  /**
   * Find all case-insensitive literal substring matches within a single session in ascending
   * `seq` order, returning per-message occurrence counts and the session-wide total.
   */
  findInSession(sessionId: string, query: string): SessionFindInResult {
    if (this.closed || sessionId.length === 0) return { items: [], totalMatches: 0 };
    const needle = foldSearchText(query);
    if (needle.length === 0) return { items: [], totalMatches: 0 };
    if (this.db === undefined && !this.isMemory && !existsSync(this.dbPath)) {
      return { items: [], totalMatches: 0 };
    }

    const db = this.ensureDb();
    if (db === undefined) {
      throw new Error(`Session message search index is unavailable for ${sessionId}`);
    }

    try {
      const rows = db
        .prepare(
          `SELECT seq, message_id, role, body, folded
           FROM message
           WHERE session_id = ?
           ORDER BY seq ASC`,
        )
        .all(sessionId) as unknown as SingleSessionMessageRow[];

      const items: SessionFindInMessageHit[] = [];
      let totalMatches = 0;
      for (const row of rows) {
        const searchable = foldSearchText(stripMarkdownForSearch(row.body));
        const matchCount = countLiteralMatches(searchable, needle);
        if (matchCount <= 0) continue;
        const role: IndexedMessageRole = row.role === "user" ? "user" : "assistant";
        items.push({
          seq: row.seq,
          ...(typeof row.message_id === "string" && row.message_id.length > 0
            ? { messageId: row.message_id }
            : {}),
          role,
          matchCount,
        });
        totalMatches += matchCount;
      }
      return { items, totalMatches };
    } catch (error) {
      if (isCorruptionError(error)) {
        this.warn("rebuilding after single-session find corruption", error);
        this.resetForCorruption();
        throw new Error(`Session message search index corrupted for ${sessionId}`);
      }
      this.warn(`single-session find failed for ${sessionId}`, error);
      throw error;
    }
  }

  /** Close the underlying SQLite handle cleanly (required before deleting temp dirs on Windows). */
  close(): void {
    this.closed = true;
    if (this.db !== undefined) {
      tryClose(this.db);
      this.db = undefined;
    }
  }
}
