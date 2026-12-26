import { createReadStream } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";

import type { HostUsageRequest } from "./usage.js";

export interface HarnessUsageSubagentEdge {
  /** Confirmed native parent session/thread ID (never an ordinary fork or Side Chat). */
  parentSessionId: string;
  /** Confirmed native child subagent session/thread ID. */
  childSessionId: string;
  /** Optional native display title for the child subagent. */
  childTitle?: string;
  /** Optional native display title for the parent session. */
  parentTitle?: string;
  /** Optional working directory of the parent session. */
  parentCwd?: string;
  /** Optional child activity timestamp (epoch ms) from native metadata. */
  childUpdatedAtMs?: number;
}

/**
 * Optional Adapter capability for the machine-wide usage statistics: read-only access to the
 * Harness's own local session storage. It never starts a native process, opens a Session, or
 * writes native storage; the Host only aggregates what it returns.
 */
export interface HarnessUsageStatisticsCapability {
  /** Current native ID → display label metadata, read locally without starting a process.
   * Labels are not historical model identity or pricing aliases. Failure must not lose usage.
   */
  readModelLabels?(signal: AbortSignal): Promise<Readonly<Record<string, string>>>;
  /** Optional confirmed native subagent parent-child edges (excluding ordinary forks and Side Chats). */
  readSubagentEdges?(signal: AbortSignal): Promise<readonly HarnessUsageSubagentEdge[]>;
  /** Every unit of native storage that may hold usage, with a fingerprint read without content. */
  listSources(signal: AbortSignal): Promise<readonly HarnessUsageSource[]>;
  /** The usage entries in one unit. A copied history (a fork) may repeat entry IDs.
   * Throw HarnessUsageSourceChangedError if the listed fingerprint no longer describes the read.
   */
  readSource(id: string, signal: AbortSignal): Promise<readonly HarnessUsageEntry[]>;
}

/** A read whose source changed; callers must list sources again before retrying it. */
export class HarnessUsageSourceChangedError extends Error {
  readonly code = "HARNESS_USAGE_SOURCE_CHANGED";

  /** Plugins may bundle their own copy of this contract, so instanceof is insufficient. */
  static is(error: unknown): error is HarnessUsageSourceChangedError {
    return (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "HARNESS_USAGE_SOURCE_CHANGED"
    );
  }
}

export interface HarnessUsageSource {
  /** Stable for the unit, such as its absolute file path. */
  id: string;
  /** Changes whenever the unit's content may have changed. */
  fingerprint: string;
}

/**
 * One native model request in the unified convention of {@link HostUsageRequest}: input includes
 * cache reads and writes, output includes reasoning, and an absent cache field is unknown.
 */
export interface HarnessUsageEntry {
  /** Unique within the Harness; a copy of the same request in a fork keeps the same ID. */
  id: string;
  /** When the native record says the request happened, epoch milliseconds. */
  occurredAtMs: number;
  /** Native model ID actually used. */
  model?: string;
  inputTokens: number;
  cachedInputTokens?: number;
  cacheWriteInputTokens?: number;
  cacheWrite1hInputTokens?: number;
  outputTokens: number;
  reasoningOutputTokens?: number;
  /** Native session (thread) the request belongs to, when the storage names it. */
  sessionId?: string;
  /** Display name of that session, when the storage names it. */
  sessionTitle?: string;
  /** Absolute working directory of that session, when the storage names it. */
  cwd?: string;
  /**
   * What the Harness itself recorded the request cost, in USD, when its storage has it. The Host
   * uses it instead of a list price, unless the user set a price for the model.
   */
  costUsd?: number;
  /**
   * The storage records the request but no token counts for it (every bucket zero). It counts as
   * a request; its tokens and cost are unknown rather than zero.
   */
  tokensUnknown?: true;
  /** Native credits consumed by this request; zero is known, absent is unknown.
   * Harness-specific units, never converted to USD or summed across Harnesses.
   */
  credits?: number;
}

/** Where a session's requests ran, as an Adapter read it from native storage. */
export interface HarnessUsageSession {
  sessionId?: string | null | undefined;
  cwd?: string | null | undefined;
  /** Native display name: user-given, agent-generated, or first typed prompt. */
  title?: string | null | undefined;
}

const MAX_SESSION_ID_LENGTH = 512;
const MAX_CWD_LENGTH = 4096;
/** Match the statistics schema's UTF-16 limit without splitting a code point. */
const MAX_SESSION_TITLE_LENGTH = 200;

/** Single-line session name, or undefined when the storage has none the Host can show. */
export function usageSessionTitle(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.replaceAll("\0", "").replaceAll(/\s+/gu, " ").trim();
  if (!normalized) return undefined;
  if (normalized.length <= MAX_SESSION_TITLE_LENGTH) return normalized;
  let title = "";
  for (const character of normalized) {
    if (title.length + character.length >= MAX_SESSION_TITLE_LENGTH) break;
    title += character;
  }
  return `${title.trimEnd()}…`;
}

function sessionIdOk(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_SESSION_ID_LENGTH;
}

function cwdOk(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_CWD_LENGTH &&
    !value.includes("\u0000") &&
    (value.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(value) || value.startsWith("\\\\"))
  );
}

/**
 * The entry attributed to its session. Values the Host would reject (empty, oversized, or a
 * relative directory) are left out rather than failing the entry: usage counts without them.
 */
export function withUsageSession(
  entry: HarnessUsageEntry,
  session: HarnessUsageSession,
): HarnessUsageEntry {
  const sessionId = sessionIdOk(session.sessionId) ? session.sessionId : undefined;
  const cwd = cwdOk(session.cwd) ? session.cwd : undefined;
  const sessionTitle = sessionId !== undefined ? usageSessionTitle(session.title) : undefined;
  if (sessionId === undefined && cwd === undefined) return entry;
  return {
    ...entry,
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(sessionTitle !== undefined ? { sessionTitle } : {}),
  };
}

/** An entry from a request the Adapter already parsed, or null without a native time. */
export function usageEntryFromRequest(
  request: HostUsageRequest,
  occurredAtMs: number,
): HarnessUsageEntry | null {
  if (!Number.isSafeInteger(occurredAtMs) || occurredAtMs <= 0) return null;
  return {
    id: request.requestId,
    occurredAtMs,
    ...(request.model !== undefined ? { model: request.model } : {}),
    inputTokens: request.inputTokens,
    ...(request.cachedInputTokens !== undefined
      ? { cachedInputTokens: request.cachedInputTokens }
      : {}),
    ...(request.cacheWriteInputTokens !== undefined
      ? { cacheWriteInputTokens: request.cacheWriteInputTokens }
      : {}),
    ...(request.cacheWrite1hInputTokens !== undefined
      ? { cacheWrite1hInputTokens: request.cacheWrite1hInputTokens }
      : {}),
    outputTokens: request.outputTokens,
    ...(request.reasoningOutputTokens !== undefined
      ? { reasoningOutputTokens: request.reasoningOutputTokens }
      : {}),
  };
}

function tokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Validates an entry from an Adapter; returns null for anything the Host must not count. */
export function parseHarnessUsageEntry(value: unknown): HarnessUsageEntry | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const entry = value as Record<string, unknown>;
  if (typeof entry.id !== "string" || entry.id.length === 0 || entry.id.length > 512) return null;
  if (!tokenCount(entry.occurredAtMs) || entry.occurredAtMs === 0) return null;
  if (entry.model !== undefined && (typeof entry.model !== "string" || entry.model.length === 0)) {
    return null;
  }
  if (!tokenCount(entry.inputTokens) || !tokenCount(entry.outputTokens)) return null;
  for (const field of [
    "cachedInputTokens",
    "cacheWriteInputTokens",
    "cacheWrite1hInputTokens",
    "reasoningOutputTokens",
  ] as const) {
    if (entry[field] !== undefined && !tokenCount(entry[field])) return null;
  }
  const cached = (entry.cachedInputTokens as number | undefined) ?? 0;
  const written = (entry.cacheWriteInputTokens as number | undefined) ?? 0;
  if (cached + written > entry.inputTokens) return null;
  if (((entry.cacheWrite1hInputTokens as number | undefined) ?? 0) > written) return null;
  if (((entry.reasoningOutputTokens as number | undefined) ?? 0) > entry.outputTokens) return null;
  if (entry.sessionId !== undefined && !sessionIdOk(entry.sessionId)) return null;
  if (entry.cwd !== undefined && !cwdOk(entry.cwd)) return null;
  if (entry.sessionTitle !== undefined) {
    const sessionTitle = usageSessionTitle(entry.sessionTitle);
    if (sessionTitle === undefined) return null;
    entry.sessionTitle = sessionTitle;
  }
  if (entry.tokensUnknown !== undefined && entry.tokensUnknown !== true) return null;
  if (
    entry.costUsd !== undefined &&
    (typeof entry.costUsd !== "number" || !Number.isFinite(entry.costUsd) || entry.costUsd < 0)
  ) {
    return null;
  }
  if (
    entry.credits !== undefined &&
    (typeof entry.credits !== "number" || !Number.isFinite(entry.credits) || entry.credits < 0)
  ) {
    return null;
  }
  return entry as unknown as HarnessUsageEntry;
}

const JSONL_CHUNK_BYTES = 256 * 1024;
const JSONL_HEADER_CHUNK_BYTES = 16 * 1024;

/**
 * `.jsonl` files under `root`, at most `maxDepth` directories down. Links are never followed and
 * a missing root is empty. The fingerprint is identity, size and modification time.
 */
export async function jsonlUsageSources(
  root: string,
  maxDepth: number,
  signal: AbortSignal,
): Promise<HarnessUsageSource[]> {
  const sources: HarnessUsageSource[] = [];
  const visit = async (directory: string, depth: number): Promise<void> => {
    signal.throwIfAborted();
    const entries = await readdir(directory, { withFileTypes: true }).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    });
    if (!entries) return;
    const subdirectories: string[] = [];
    const files: string[] = [];
    for (const entry of entries) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (depth < maxDepth) subdirectories.push(file);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        files.push(file);
      }
    }
    if (files.length > 0) {
      const stats = await Promise.all(files.map((file) => lstat(file).catch(() => null)));
      signal.throwIfAborted();
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        const info = stats[i];
        if (file && info?.isFile() && info.size > 0) {
          sources.push({
            id: file,
            fingerprint: `${info.ino}:${info.size}:${info.mtimeMs}`,
          });
        }
      }
    }
    for (const subdirectory of subdirectories) await visit(subdirectory, depth + 1);
  };
  await visit(root, 0);
  return sources;
}

function concatParts(parts: readonly Buffer[], total: number): Buffer {
  const [single] = parts;
  return single && parts.length === 1 ? single : Buffer.concat(parts, total);
}

async function* jsonlLineSlices(
  file: string,
  signal: AbortSignal,
  highWaterMark: number,
): AsyncGenerator<Buffer> {
  const stream = createReadStream(file, { highWaterMark, signal });
  let parts: Buffer[] = [];
  let buffered = 0;
  try {
    for await (const raw of stream) {
      signal.throwIfAborted();
      const chunk = raw as Buffer;
      let start = 0;
      let end: number;
      while ((end = chunk.indexOf(0x0a, start)) >= 0) {
        const lineEnd = end > start && chunk[end - 1] === 0x0d ? end - 1 : end;
        const slice = chunk.subarray(start, lineEnd);
        if (buffered === 0) {
          yield slice;
        } else {
          if (slice.length > 0) {
            parts.push(slice);
            buffered += slice.length;
          }
          const combined = concatParts(parts, buffered);
          parts = [];
          buffered = 0;
          yield combined.length > 0 && combined[combined.length - 1] === 0x0d
            ? combined.subarray(0, combined.length - 1)
            : combined;
        }
        start = end + 1;
      }
      if (start < chunk.length) {
        const rest = chunk.subarray(start);
        parts.push(rest);
        buffered += rest.length;
      }
    }
    if (buffered > 0) {
      const combined = concatParts(parts, buffered);
      yield combined.length > 0 && combined[combined.length - 1] === 0x0d
        ? combined.subarray(0, combined.length - 1)
        : combined;
    }
  } finally {
    stream.destroy();
  }
}

function skipJsonWhitespace(buf: Buffer, pos: number, limit: number): number {
  while (pos < limit) {
    const byte = buf[pos]!;
    if (byte !== 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d) break;
    pos += 1;
  }
  return pos;
}

function skipJsonString(buf: Buffer, quotePos: number, limit: number): number {
  let i = quotePos + 1;
  while (i < limit) {
    const nextQuote = buf.indexOf(0x22, i);
    if (nextQuote < 0 || nextQuote >= limit) return -1;
    let backslashes = 0;
    for (let j = nextQuote - 1; j >= i && buf[j] === 0x5c; j -= 1) {
      backslashes += 1;
    }
    if ((backslashes & 1) === 0) return nextQuote + 1;
    i = nextQuote + 1;
  }
  return -1;
}

const PREFIX_KEY_CACHE = new Map<string, Buffer>();

function keyBytes(key: string): Buffer {
  let bytes = PREFIX_KEY_CACHE.get(key);
  if (bytes === undefined) {
    bytes = Buffer.from(key, "utf8");
    PREFIX_KEY_CACHE.set(key, bytes);
  }
  return bytes;
}

function matchUnescapedJsonKey(
  buf: Buffer,
  quotePos: number,
  target: Buffer,
  limit: number,
): { matched: boolean; nextPos: number } | null {
  const endQuote = buf.indexOf(0x22, quotePos + 1);
  if (endQuote < 0 || endQuote >= limit) return null;
  const backslash = buf.indexOf(0x5c, quotePos + 1);
  if (backslash >= 0 && backslash < endQuote) return null;
  const start = quotePos + 1;
  const len = endQuote - start;
  let matched = len === target.length;
  if (matched) {
    for (let i = 0; i < len; i += 1) {
      if (buf[start + i] !== target[i]) {
        matched = false;
        break;
      }
    }
  }
  return { matched, nextPos: endQuote + 1 };
}

function readUnescapedJsonString(
  buf: Buffer,
  quotePos: number,
  limit: number,
): { value: string; nextPos: number } | null {
  const endQuote = buf.indexOf(0x22, quotePos + 1);
  if (endQuote < 0 || endQuote >= limit) return null;
  const backslash = buf.indexOf(0x5c, quotePos + 1);
  if (backslash >= 0 && backslash < endQuote) return null;
  return {
    value: buf.toString("utf8", quotePos + 1, endQuote),
    nextPos: endQuote + 1,
  };
}

function skipJsonValue(buf: Buffer, startPos: number, limit: number): number {
  let pos = skipJsonWhitespace(buf, startPos, limit);
  if (pos >= limit) return -1;
  const first = buf[pos]!;
  if (first === 0x22) return skipJsonString(buf, pos, limit);
  if (first === 0x7b || first === 0x5b) {
    let depth = 1;
    pos += 1;
    while (pos < limit) {
      const byte = buf[pos]!;
      if (byte === 0x22) {
        pos = skipJsonString(buf, pos, limit);
        if (pos < 0) return -1;
        continue;
      }
      if (byte === 0x7b || byte === 0x5b) {
        depth += 1;
      } else if (byte === 0x7d || byte === 0x5d) {
        depth -= 1;
        if (depth === 0) return pos + 1;
      }
      pos += 1;
    }
    return -1;
  }
  while (pos < limit) {
    const byte = buf[pos]!;
    if (
      byte === 0x20 ||
      byte === 0x09 ||
      byte === 0x0a ||
      byte === 0x0d ||
      byte === 0x2c ||
      byte === 0x7d ||
      byte === 0x5d
    ) {
      return pos;
    }
    pos += 1;
  }
  return -1;
}

function scanJsonPrefixStringField(
  buf: Buffer,
  startPos: number,
  fieldPath: readonly string[],
  depth: number,
  limit: number,
): string | undefined | null {
  let pos = skipJsonWhitespace(buf, startPos, limit);
  if (pos >= limit || buf[pos] !== 0x7b) return null;
  pos = skipJsonWhitespace(buf, pos + 1, limit);
  if (pos >= limit) return null;
  if (buf[pos] === 0x7d) return undefined;

  const targetKey = keyBytes(fieldPath[depth]!);
  while (pos < limit) {
    if (buf[pos] !== 0x22) return null;
    const key = matchUnescapedJsonKey(buf, pos, targetKey, limit);
    if (key === null) return null;
    pos = skipJsonWhitespace(buf, key.nextPos, limit);
    if (pos >= limit || buf[pos] !== 0x3a) return null;
    pos = skipJsonWhitespace(buf, pos + 1, limit);
    if (pos >= limit) return null;

    if (key.matched) {
      if (depth + 1 === fieldPath.length) {
        if (buf[pos] !== 0x22) return undefined;
        const value = readUnescapedJsonString(buf, pos, limit);
        return value === null ? null : value.value;
      }
      if (buf[pos] !== 0x7b) return undefined;
      return scanJsonPrefixStringField(buf, pos, fieldPath, depth + 1, limit);
    }

    pos = skipJsonValue(buf, pos, limit);
    if (pos < 0) return null;
    pos = skipJsonWhitespace(buf, pos, limit);
    if (pos >= limit) return null;
    const sep = buf[pos]!;
    if (sep === 0x2c) {
      pos = skipJsonWhitespace(buf, pos + 1, limit);
      continue;
    }
    if (sep === 0x7d) return undefined;
    return null;
  }
  return null;
}

/**
 * Reads an unescaped string property along `fieldPath` from the opening prefix of a JSON object
 * line without full UTF-8 decoding or JSON parsing.
 *
 * Returns:
 * - `string`: exact unescaped string value at `fieldPath`
 * - `undefined`: object scanned cleanly and the field is absent or not a string
 * - `null`: uncertain (exceeded `maxScanBytes`, backslash escape in key/value, or non-object/invalid
 *   prefix), so callers must fall back conservatively to `JSON.parse`.
 */
export function jsonlPrefixStringField(
  rawLine: Buffer,
  fieldPath: readonly string[],
  maxScanBytes = 4096,
): string | undefined | null {
  if (fieldPath.length === 0) return null;
  const limit = Math.min(rawLine.length, maxScanBytes);
  return scanJsonPrefixStringField(rawLine, 0, fieldPath, 0, limit);
}

export interface JsonlRecordFilter {
  /**
   * Optional early decision on a multi-chunk line's opening prefix before buffering the rest of
   * the line. Return `false` to discard the entire line immediately without concatenating further
   * chunks, `true` to parse once complete, or `null` to decide via `match` on the complete line.
   */
  readonly matchPrefix?: (prefix: Buffer) => boolean | null;
  readonly match: (rawLine: Buffer) => boolean;
}

/**
 * The JSON objects of the lines of a `.jsonl` file that match `marker` (a substring, a raw-Buffer
 * predicate, or a `{ matchPrefix, match }` filter). Non-matching lines (tool output, conversation
 * text) are skipped in Buffer form before UTF-8 decoding; malformed lines are skipped.
 */
export async function* jsonlRecords(
  file: string,
  marker: string | ((rawLine: Buffer) => boolean) | JsonlRecordFilter,
  signal: AbortSignal,
): AsyncGenerator<Record<string, unknown>> {
  const predicate =
    typeof marker === "function"
      ? marker
      : typeof marker === "object" && marker !== null
        ? marker.match
        : null;
  const matchPrefix =
    typeof marker === "object" && marker !== null ? (marker.matchPrefix ?? null) : null;
  const markerBytes =
    typeof marker === "string" && marker.length > 0 ? Buffer.from(marker, "utf8") : null;

  const parseAndMatch = (rawLine: Buffer): Record<string, unknown> | null => {
    if (predicate) {
      if (!predicate(rawLine)) return null;
    } else if (markerBytes && !rawLine.includes(markerBytes)) {
      return null;
    }
    const line = rawLine.toString("utf8");
    if (typeof marker === "string" && marker.length > 0 && !line.includes(marker)) return null;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return null;
    }
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  };

  const stream = createReadStream(file, { highWaterMark: JSONL_CHUNK_BYTES, signal });
  let parts: Buffer[] = [];
  let buffered = 0;
  let skippingLine = false;
  let prefixChecked = false;
  try {
    for await (const raw of stream) {
      signal.throwIfAborted();
      const chunk = raw as Buffer;
      let start = 0;
      let end: number;
      while ((end = chunk.indexOf(0x0a, start)) >= 0) {
        if (skippingLine) {
          skippingLine = false;
          prefixChecked = false;
          start = end + 1;
          continue;
        }
        const lineEnd = end > start && chunk[end - 1] === 0x0d ? end - 1 : end;
        const slice = chunk.subarray(start, lineEnd);
        let rawLine: Buffer;
        if (buffered === 0) {
          rawLine = slice;
        } else {
          if (slice.length > 0) {
            parts.push(slice);
            buffered += slice.length;
          }
          const combined = concatParts(parts, buffered);
          parts = [];
          buffered = 0;
          prefixChecked = false;
          rawLine =
            combined.length > 0 && combined[combined.length - 1] === 0x0d
              ? combined.subarray(0, combined.length - 1)
              : combined;
        }
        const record = parseAndMatch(rawLine);
        if (record !== null) yield record;
        start = end + 1;
      }
      if (start < chunk.length && !skippingLine) {
        const rest = chunk.subarray(start);
        if (matchPrefix && !prefixChecked && buffered === 0 && rest.length >= 4096) {
          prefixChecked = true;
          if (matchPrefix(rest) === false) {
            skippingLine = true;
            continue;
          }
        }
        parts.push(rest);
        buffered += rest.length;
        if (matchPrefix && !prefixChecked && buffered >= 4096) {
          prefixChecked = true;
          const prefix = concatParts(parts, buffered);
          parts = [prefix];
          if (matchPrefix(prefix) === false) {
            parts = [];
            buffered = 0;
            skippingLine = true;
          }
        }
      }
    }
    if (!skippingLine && buffered > 0) {
      const combined = concatParts(parts, buffered);
      const rawLine =
        combined.length > 0 && combined[combined.length - 1] === 0x0d
          ? combined.subarray(0, combined.length - 1)
          : combined;
      const record = parseAndMatch(rawLine);
      if (record !== null) yield record;
    }
  } finally {
    stream.destroy();
  }
}

/**
 * The first record among the opening `maxLines` lines of a `.jsonl` file that `match` accepts,
 * such as a session header; reading stops there, so a large file is not read through.
 */
export async function jsonlHeader(
  file: string,
  match: (record: Record<string, unknown>) => boolean,
  signal: AbortSignal,
  maxLines = 4,
): Promise<Record<string, unknown> | null> {
  let seen = 0;
  for await (const rawLine of jsonlLineSlices(file, signal, JSONL_HEADER_CHUNK_BYTES)) {
    if (++seen > maxLines) break;
    let value: unknown;
    try {
      value = JSON.parse(rawLine.toString("utf8"));
    } catch {
      continue;
    }
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      if (match(record)) return record;
    }
  }
  return null;
}

/** Epoch milliseconds from a native number or date string, or null. */
export function nativeTimeMs(value: unknown): number | null {
  const time =
    typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(time) && time > 0 ? Math.floor(time) : null;
}
