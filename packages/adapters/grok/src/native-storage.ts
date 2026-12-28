import { existsSync, realpathSync } from "node:fs";
import { opendir, readdir, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { GrokNativeSessionLocation, GrokTransportEvent } from "./acp-transport.js";

const MAX_PROTOBUF_BYTES = 32 * 1024 * 1024;
const SHA256_HEX = /^[0-9a-f]{64}$/u;
const EMPTY_BLOB_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const SUBAGENT_TASK_PREFIX = "subagent-task-";
const SUBAGENT_SYSTEM_MARKER = "You are running as a subagent under a parent agent.";

export interface GrokStorageOptions {
  environment?: NodeJS.ProcessEnv;
}

export interface GrokSessionStorageOptions extends GrokStorageOptions {
  cwd: string;
}

export interface GrokUnifiedSessionMeta {
  sessionId: string;
  cwd: string;
  workspacePaths: string[];
  title?: string;
  createdAtMs?: number;
  updatedAtMs?: number;
  latestRootBlobIdHex?: string;
  origin?: string;
  isArchived?: boolean;
}

export interface GrokUnifiedUsageTurn {
  turnNumber?: number;
  endedAt?: string;
  turnId?: string;
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cacheCreationTokens?: number;
  reasoningTokens?: number;
  totalTokens?: number;
  costUsdTicks?: number;
  modelCalls?: number;
  turnCount?: number;
  primaryModelId?: string;
  modelUsage?: Record<string, unknown>;
  usageIsIncomplete?: boolean;
  [key: string]: unknown;
}

export interface GrokUnifiedUsageFile {
  sessionId?: string;
  updatedAt?: string;
  session?: Record<string, unknown>;
  turns?: GrokUnifiedUsageTurn[];
}

export interface GrokUnifiedTurnSummary {
  promptId: string;
  userText: string;
  requestId?: string;
  stopReason: string;
  isNotification: boolean;
}

export interface GrokUnifiedHistoryResult {
  events: GrokTransportEvent[];
  turns: GrokUnifiedTurnSummary[];
  isSubagent: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissingFile(error: unknown): boolean {
  return isRecord(error) && (error.code === "ENOENT" || error.code === "ENOTDIR");
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function processAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isRecord(error) && error.code === "EPERM";
  }
}

export function grokHomeDir(options: GrokStorageOptions): string {
  const environment = { ...process.env, ...options.environment };
  const explicit = environment.GROK_HOME?.trim();
  if (explicit) return explicit;
  const home = environment.HOME?.trim() || environment.USERPROFILE?.trim() || os.homedir();
  return path.join(home, ".grok");
}

export function grokLegacySessionsRoot(grokHome: string): string {
  return path.join(grokHome, "sessions");
}

export function grokUnifiedSessionsRoot(grokHome: string): string {
  return path.join(grokHome, "agent-host", "sessions");
}

export function grokUnifiedProjectsRoot(grokHome: string): string {
  return path.join(grokHome, "agent-host", "projects");
}

export function grokUnifiedSessionLeasesRoot(grokHome: string): string {
  return path.join(grokHome, "agent-host", "session-leases");
}

export function grokLegacySessionDirectory(
  grokHome: string,
  cwd: string,
  sessionId: string,
): string {
  return path.join(
    grokLegacySessionsRoot(grokHome),
    encodeURIComponent(path.resolve(cwd)),
    sessionId,
  );
}

export function grokUnifiedSessionDirectory(grokHome: string, sessionId: string): string {
  return path.join(grokUnifiedSessionsRoot(grokHome), sessionId);
}

/** Grok unified `agent-host/projects/<slug>` workspace slug. */
export function grokUnifiedProjectSlug(cwd: string): string {
  return path
    .resolve(cwd)
    .replace(/[^A-Za-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
}

/**
 * Matches workspaces across symlinked paths (e.g. `/var` vs `/private/var` on macOS)
 * and case-insensitive file systems without requiring both paths to exist.
 */
export function grokSameWorkspace(left: string, right: string): boolean {
  const resolvedLeft = path.resolve(left);
  const resolvedRight = path.resolve(right);
  if (resolvedLeft === resolvedRight) return true;
  if (!existsSync(resolvedLeft) || !existsSync(resolvedRight)) return false;
  try {
    return realpathSync.native(resolvedLeft) === realpathSync.native(resolvedRight);
  } catch {
    return false;
  }
}

function hasUnifiedSessionArtifactsSync(directory: string, legacyUpdatesPath: string): boolean {
  if (existsSync(path.join(directory, "session.sqlite"))) return true;
  return existsSync(path.join(directory, "meta.json")) && !existsSync(legacyUpdatesPath);
}

export function grokNativeSessionDirectory(
  options: GrokSessionStorageOptions,
  sessionId: string,
): string {
  const home = grokHomeDir(options);
  const legacy = grokLegacySessionDirectory(home, options.cwd, sessionId);
  if (sessionId.length > 0 && !sessionId.includes("/") && !sessionId.includes("\\")) {
    const unified = grokUnifiedSessionDirectory(home, sessionId);
    if (hasUnifiedSessionArtifactsSync(unified, path.join(legacy, "updates.jsonl"))) {
      return unified;
    }
  }
  return legacy;
}

/** Bounded protobuf wire decoder for Grok unified `session.sqlite` blobs. */
interface ProtobufFields {
  bytes: Map<number, Buffer[]>;
  varints: Map<number, number[]>;
}

function decodeProtobuf(data: Uint8Array): ProtobufFields {
  if (data.length > MAX_PROTOBUF_BYTES) {
    throw new Error("Grok unified native record is too large");
  }
  let offset = 0;
  const readVarint = (): number => {
    let result = 0;
    for (let shift = 0; shift < 70; shift += 7) {
      const value = data[offset++];
      if (value === undefined) throw new Error("Truncated Grok unified native record");
      result += (value & 127) * 2 ** shift;
      if (!(value & 128)) return result;
    }
    throw new Error("Invalid Grok unified native varint");
  };
  const bytes = new Map<number, Buffer[]>();
  const varints = new Map<number, number[]>();
  while (offset < data.length) {
    const tag = readVarint();
    const field = Math.floor(tag / 8);
    const wire = tag % 8;
    if (!Number.isSafeInteger(tag) || field === 0) {
      throw new Error("Invalid Grok unified native field");
    }
    if (wire === 0) {
      const value = readVarint();
      const list = varints.get(field) ?? [];
      list.push(value);
      varints.set(field, list);
      continue;
    }
    const length = wire === 2 ? readVarint() : wire === 1 ? 8 : wire === 5 ? 4 : -1;
    if (!Number.isSafeInteger(length) || length < 0 || offset + length > data.length) {
      throw new Error("Unsupported Grok unified native record");
    }
    if (wire === 2) {
      const list = bytes.get(field) ?? [];
      list.push(Buffer.from(data.subarray(offset, offset + length)));
      bytes.set(field, list);
    }
    offset += length;
  }
  return { bytes, varints };
}

function firstUtf8(fields: ProtobufFields, field: number): string | undefined {
  const buf = fields.bytes.get(field)?.[0];
  return buf ? buf.toString("utf8") : undefined;
}

export async function readUnifiedSessionMeta(
  sessionDirectory: string,
  expectedSessionId?: string,
  signal?: AbortSignal,
): Promise<GrokUnifiedSessionMeta | null> {
  let raw: string;
  try {
    raw = await readFile(path.join(sessionDirectory, "meta.json"), { encoding: "utf8", signal });
  } catch (error) {
    if (isMissingFile(error)) return null;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const sessionId = stringValue(parsed.sessionId) ?? expectedSessionId;
  if (!sessionId || (expectedSessionId && sessionId !== expectedSessionId)) return null;
  const workspacePaths = Array.isArray(parsed.workspacePaths)
    ? parsed.workspacePaths.filter(
        (entry): entry is string =>
          typeof entry === "string" &&
          entry.length > 0 &&
          path.isAbsolute(entry) &&
          !entry.includes("\0"),
      )
    : [];
  const primaryWorkspace = workspacePaths[0];
  if (!primaryWorkspace) return null;
  const title = stringValue(parsed.title);
  const createdAtMs = numberValue(parsed.createdAtMs);
  const updatedAtMs = numberValue(parsed.updatedAtMs);
  const latestRootBlobIdHex = stringValue(parsed.latestRootBlobIdHex);
  const origin = stringValue(parsed.origin);
  return {
    sessionId,
    cwd: path.resolve(primaryWorkspace),
    workspacePaths: workspacePaths.map((entry) => path.resolve(entry)),
    ...(title !== undefined ? { title } : {}),
    ...(createdAtMs !== undefined ? { createdAtMs } : {}),
    ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
    ...(latestRootBlobIdHex !== undefined ? { latestRootBlobIdHex } : {}),
    ...(origin !== undefined ? { origin } : {}),
    ...(typeof parsed.isArchived === "boolean" ? { isArchived: parsed.isArchived } : {}),
  };
}

export async function readUnifiedSessionUsage(
  sessionDirectory: string,
  signal?: AbortSignal,
): Promise<GrokUnifiedUsageFile | null> {
  let raw: string;
  try {
    raw = await readFile(path.join(sessionDirectory, "usage.json"), { encoding: "utf8", signal });
  } catch (error) {
    if (isMissingFile(error)) return null;
    throw error;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? (parsed as GrokUnifiedUsageFile) : null;
  } catch {
    return null;
  }
}

async function readPendingRewindLimit(
  sessionDirectory: string,
  signal?: AbortSignal,
): Promise<number | null> {
  let raw: string;
  try {
    raw = await readFile(path.join(sessionDirectory, "pending_rewind.json"), {
      encoding: "utf8",
      signal,
    });
  } catch {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.reset_failed === true) return null;
    const promptsBefore = parsed.prompts_before;
    return typeof promptsBefore === "number" &&
      Number.isInteger(promptsBefore) &&
      promptsBefore >= 0
      ? promptsBefore
      : null;
  } catch {
    return null;
  }
}

function decodeTurnStopReason(turn: ProtobufFields): string {
  const metaBuf = turn.bytes.get(1000)?.[0];
  if (!metaBuf) return "end_turn";
  try {
    const meta = decodeProtobuf(metaBuf);
    const outcomeBuf = meta.bytes.get(5)?.[0];
    if (!outcomeBuf) return "end_turn";
    const outcome = decodeProtobuf(outcomeBuf);
    const code = outcome.varints.get(2)?.[0];
    if (code === 1) return "end_turn";
    if (code === 2) return "cancelled";
    if (code === 3) return "error";
    return "end_turn";
  } catch {
    return "end_turn";
  }
}

function extractUserQueryText(message: Record<string, unknown>): string | null {
  if (typeof message.content === "string") {
    const match = message.content.match(/<user_query>\n?([\s\S]*?)\n?<\/user_query>/u);
    return match?.[1] ?? null;
  }
  if (!Array.isArray(message.content)) return null;
  for (const part of message.content) {
    if (!isRecord(part) || part.type !== "text" || typeof part.text !== "string") continue;
    const match = part.text.match(/<user_query>\n?([\s\S]*?)\n?<\/user_query>/u);
    if (match) return match[1] ?? "";
  }
  return null;
}

function textHasSubagentMarker(text: string): boolean {
  const withoutUserQuery = text.replace(/<user_query>[\s\S]*?<\/user_query>/gu, "");
  return (
    withoutUserQuery.includes("<system_reminder>") &&
    withoutUserQuery.includes(SUBAGENT_SYSTEM_MARKER)
  );
}

function messageHasSubagentMarker(message: Record<string, unknown>): boolean {
  if (typeof message.content === "string") {
    return textHasSubagentMarker(message.content);
  }
  if (!Array.isArray(message.content)) return false;
  return message.content.some(
    (part) => isRecord(part) && typeof part.text === "string" && textHasSubagentMarker(part.text),
  );
}

function userMessageRequestId(message: Record<string, unknown>): string | undefined {
  const providerOptions = isRecord(message.providerOptions) ? message.providerOptions : null;
  const cursor =
    providerOptions && isRecord(providerOptions.cursor) ? providerOptions.cursor : null;
  return cursor ? stringValue(cursor.requestId) : undefined;
}

function toolResultContent(part: Record<string, unknown>): unknown[] | undefined {
  if (Array.isArray(part.experimental_content) && part.experimental_content.length > 0) {
    return part.experimental_content;
  }
  if (typeof part.result === "string" && part.result.length > 0) {
    return [{ type: "text", text: part.result }];
  }
  if (part.result !== undefined && part.result !== null) {
    try {
      return [{ type: "text", text: JSON.stringify(part.result) }];
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function projectConversationMessages(
  messages: readonly Record<string, unknown>[],
  events: GrokTransportEvent[],
): void {
  for (const message of messages) {
    const role = message.role;
    const messageId = stringValue(message.id);
    if (role === "assistant") {
      if (typeof message.content === "string" && message.content.length > 0) {
        events.push({
          type: "agent.text",
          text: message.content,
          ...(messageId ? { messageId } : {}),
        });
        continue;
      }
      if (!Array.isArray(message.content)) continue;
      for (const part of message.content) {
        if (!isRecord(part)) continue;
        if (part.type === "reasoning" && typeof part.text === "string" && part.text.length > 0) {
          events.push({
            type: "agent.thought",
            text: part.text,
            ...(messageId ? { messageId } : {}),
          });
        } else if (part.type === "text" && typeof part.text === "string" && part.text.length > 0) {
          events.push({
            type: "agent.text",
            text: part.text,
            ...(messageId ? { messageId } : {}),
          });
        } else if (part.type === "tool-call") {
          const callId = stringValue(part.toolCallId);
          const toolName = stringValue(part.toolName);
          if (!callId || !toolName) continue;
          events.push({
            type: "tool.call",
            callId,
            name: toolName,
            title: toolName,
            ...(part.args !== undefined ? { rawInput: part.args } : {}),
          });
        }
      }
    } else if (role === "tool" && Array.isArray(message.content)) {
      const providerOptions = isRecord(message.providerOptions) ? message.providerOptions : null;
      const cursor =
        providerOptions && isRecord(providerOptions.cursor) ? providerOptions.cursor : null;
      const highLevel =
        cursor && isRecord(cursor.highLevelToolCallResult) ? cursor.highLevelToolCallResult : null;
      for (const part of message.content) {
        if (!isRecord(part) || part.type !== "tool-result") continue;
        const callId = stringValue(part.toolCallId) ?? messageId;
        const toolName = stringValue(part.toolName);
        if (!callId) continue;
        const isError = part.isError === true || highLevel?.isError === true;
        const content = toolResultContent(part);
        const rawOutput = highLevel?.output ?? part.result;
        events.push({
          type: "tool.update",
          callId,
          ...(toolName ? { name: toolName } : {}),
          status: isError ? "failed" : "completed",
          ...(content ? { content } : {}),
          ...(rawOutput !== undefined ? { rawOutput } : {}),
        });
      }
    }
  }
}

function matchTurnUsage(
  usageFile: GrokUnifiedUsageFile | null,
  turn: GrokUnifiedTurnSummary,
  index: number,
  totalTurns: number,
): GrokUnifiedUsageTurn | undefined {
  const turns = usageFile?.turns;
  if (!Array.isArray(turns) || turns.length === 0) return undefined;
  if (turn.requestId) {
    const byRequest = turns.find((entry) => isRecord(entry) && entry.turnId === turn.requestId);
    if (byRequest) return byRequest;
  }
  const byPrompt = turns.find((entry) => isRecord(entry) && entry.turnId === turn.promptId);
  if (byPrompt) return byPrompt;
  const byNumber = turns.find((entry) => isRecord(entry) && entry.turnNumber === index + 1);
  if (byNumber && turns.length === totalTurns) return byNumber;
  return undefined;
}

/**
 * Reads a Grok 2.0.x unified session from `agent-host/sessions/<sessionId>/session.sqlite`,
 * applying `pending_rewind.json` and enriching `turn.completed` with `usage.json` when present.
 */
export async function readUnifiedSessionHistory(
  sessionDirectory: string,
  sessionId: string,
  signal?: AbortSignal,
): Promise<GrokUnifiedHistoryResult> {
  const sqlitePath = path.join(sessionDirectory, "session.sqlite");
  if (!existsSync(sqlitePath)) {
    return { events: [], turns: [], isSubagent: false };
  }
  const [rewindLimit, usageFile] = await Promise.all([
    readPendingRewindLimit(sessionDirectory, signal),
    readUnifiedSessionUsage(sessionDirectory, signal).catch(() => null),
  ]);
  signal?.throwIfAborted();

  const db = new DatabaseSync(sqlitePath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 1000;");
    db.exec("BEGIN");
    const manifestRow = db
      .prepare("SELECT value FROM ItemTable WHERE key = ?")
      .get("agentHost:sessionManifest") as { value?: unknown } | undefined;
    if (!manifestRow) return { events: [], turns: [], isSubagent: false };
    const manifestText =
      typeof manifestRow.value === "string"
        ? manifestRow.value
        : manifestRow.value instanceof Uint8Array
          ? Buffer.from(manifestRow.value).toString("utf8")
          : null;
    if (!manifestText) {
      throw new Error("Grok unified session manifest is unreadable");
    }
    const manifest: unknown = JSON.parse(manifestText);
    if (!isRecord(manifest)) throw new Error("Grok unified session manifest is invalid");
    const manifestSessionId = stringValue(manifest.sessionId);
    if (manifestSessionId && manifestSessionId !== sessionId) {
      throw new Error("Grok unified session identity mismatch");
    }
    const rootHex = stringValue(manifest.latestRootBlobIdHex);
    if (!rootHex || !SHA256_HEX.test(rootHex)) {
      throw new Error("Grok unified session root blob reference is invalid");
    }
    if (rootHex === EMPTY_BLOB_SHA256) {
      return { events: [], turns: [], isSubagent: false };
    }

    const blobStmt = db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?");
    const readBlob = (hex: string): Uint8Array | null => {
      if (!SHA256_HEX.test(hex)) return null;
      const row = blobStmt.get(`agentKv:blob:${hex}`) as { value?: unknown } | undefined;
      if (row?.value instanceof Uint8Array) return row.value;
      if (typeof row?.value === "string") return Buffer.from(row.value, "utf8");
      return null;
    };

    const rootBlob = readBlob(rootHex);
    if (!rootBlob || rootBlob.length === 0) {
      return { events: [], turns: [], isSubagent: false };
    }
    const root = decodeProtobuf(rootBlob);

    // 1. Parse structured turn containers from root field 8.
    const rawTurns: GrokUnifiedTurnSummary[] = [];
    for (const containerRef of root.bytes.get(8) ?? []) {
      if (containerRef.length !== 32) continue;
      const containerBlob = readBlob(containerRef.toString("hex"));
      if (!containerBlob || containerBlob.length === 0) continue;
      const container = decodeProtobuf(containerBlob);
      for (const turnBytes of container.bytes.get(1) ?? []) {
        const turn = decodeProtobuf(turnBytes);
        const userRef = turn.bytes.get(1)?.[0];
        if (!userRef || userRef.length !== 32) continue;
        const userBlob = readBlob(userRef.toString("hex"));
        if (!userBlob || userBlob.length === 0) continue;
        const user = decodeProtobuf(userBlob);
        const userText = firstUtf8(user, 1);
        const promptId = firstUtf8(user, 2) ?? firstUtf8(turn, 10);
        if (userText === undefined || !promptId) continue;
        const requestId = firstUtf8(turn, 3);
        const isNotification = (user.bytes.get(15)?.length ?? 0) > 0;
        rawTurns.push({
          promptId,
          userText,
          ...(requestId ? { requestId } : {}),
          stopReason: decodeTurnStopReason(turn),
          isNotification,
        });
      }
    }

    // 2. Parse JSON conversation messages from root field 1.
    const jsonMessages: Record<string, unknown>[] = [];
    let isSubagent = rawTurns.some((turn) => turn.promptId.startsWith(SUBAGENT_TASK_PREFIX));
    for (const messageRef of root.bytes.get(1) ?? []) {
      if (messageRef.length !== 32) continue;
      const messageBlob = readBlob(messageRef.toString("hex"));
      if (!messageBlob || messageBlob.length === 0 || messageBlob[0] !== 0x7b) continue;
      try {
        const parsed: unknown = JSON.parse(Buffer.from(messageBlob).toString("utf8"));
        if (!isRecord(parsed)) continue;
        if (parsed.role === "user" && messageHasSubagentMarker(parsed)) {
          isSubagent = true;
        }
        jsonMessages.push(parsed);
      } catch {
        continue;
      }
    }

    // 3. Apply pending rewind boundary, if any.
    const realTurns = rawTurns.filter((turn) => !turn.isNotification);
    const activeTurns = rewindLimit !== null ? realTurns.slice(0, rewindLimit) : realTurns;

    // 4. Group JSON assistant/tool messages by user turn (requestId first, positional fallback).
    const groupedByRequest = new Map<string, Record<string, unknown>[]>();
    const groupedPositional: Record<string, unknown>[][] = [];
    let currentRequestGroup: Record<string, unknown>[] | null = null;
    let currentPositionalGroup: Record<string, unknown>[] | null = null;
    for (const message of jsonMessages) {
      if (message.role === "system") continue;
      if (message.role === "user") {
        const requestId = userMessageRequestId(message);
        const queryText = extractUserQueryText(message);
        if (requestId) {
          currentRequestGroup = [];
          groupedByRequest.set(requestId, currentRequestGroup);
          currentPositionalGroup = [];
          groupedPositional.push(currentPositionalGroup);
        } else if (queryText !== null) {
          currentRequestGroup = null;
          currentPositionalGroup = [];
          groupedPositional.push(currentPositionalGroup);
        }
        continue;
      }
      if (message.role === "assistant" || message.role === "tool") {
        currentRequestGroup?.push(message);
        currentPositionalGroup?.push(message);
      }
    }

    // 5. Emit canonical GrokTransportEvent[] matching mapGrokReplay and sessionUsageFromHistory.
    const events: GrokTransportEvent[] = [];
    for (let index = 0; index < activeTurns.length; index += 1) {
      const turn = activeTurns[index];
      if (!turn) continue;
      events.push({
        type: "user.text",
        text: turn.userText,
        messageId: turn.promptId,
        metadata: { eventId: turn.promptId, promptIndex: index },
      });
      const turnMessages =
        (turn.requestId ? groupedByRequest.get(turn.requestId) : undefined) ??
        groupedPositional[index] ??
        [];
      projectConversationMessages(turnMessages, events);
      const usage = matchTurnUsage(usageFile, turn, index, activeTurns.length);
      events.push({
        type: "turn.completed",
        nativeTurnKey: turn.promptId,
        stopReason: turn.stopReason,
        ...(usage ? { usage } : {}),
      });
    }

    return { events, turns: activeTurns, isSubagent };
  } finally {
    db.close();
  }
}

async function optionalMtimeMs(filePath: string): Promise<number | null> {
  try {
    const info = await stat(filePath);
    return info.isFile() ? info.mtimeMs : null;
  } catch {
    return null;
  }
}

async function unifiedSessionFreshnessMs(sessionDirectory: string): Promise<number | null> {
  const [sqliteMtime, walMtime] = await Promise.all([
    optionalMtimeMs(path.join(sessionDirectory, "session.sqlite")),
    optionalMtimeMs(path.join(sessionDirectory, "session.sqlite-wal")),
  ]);
  if (sqliteMtime === null) return null;
  return walMtime !== null ? Math.max(sqliteMtime, walMtime) : sqliteMtime;
}

export type ResolvedGrokHistorySource =
  { kind: "unified"; sessionDirectory: string } | { kind: "legacy"; updatesPath: string } | null;

/**
 * Resolves whether a `(cwd, sessionId)` history should be read from 2.0.x unified
 * (`agent-host/sessions/<id>/session.sqlite`) or 1.0.x legacy (`sessions/<encoded>/<id>/updates.jsonl`).
 * Empty directories are ignored; when both exist, the more recently written store wins
 * (preferring unified on tie).
 */
export async function resolveGrokHistorySource(
  options: GrokSessionStorageOptions,
  sessionId: string,
): Promise<ResolvedGrokHistorySource> {
  if (sessionId.length === 0) return null;
  const home = grokHomeDir(options);
  const resolvedCwd = path.resolve(options.cwd);
  const legacyUpdatesPath = path.join(
    grokLegacySessionDirectory(home, resolvedCwd, sessionId),
    "updates.jsonl",
  );
  const legacyMtime = await optionalMtimeMs(legacyUpdatesPath);

  let unifiedDir: string | null = null;
  let unifiedMtime: number | null = null;
  if (!sessionId.includes("/") && !sessionId.includes("\\")) {
    const candidateDir = grokUnifiedSessionDirectory(home, sessionId);
    const freshness = await unifiedSessionFreshnessMs(candidateDir);
    if (freshness !== null) {
      const meta = await readUnifiedSessionMeta(candidateDir, sessionId).catch(() => null);
      const workspaceMatches =
        !meta ||
        meta.workspacePaths.length === 0 ||
        meta.workspacePaths.some((workspace) => grokSameWorkspace(workspace, resolvedCwd));
      if (workspaceMatches) {
        unifiedDir = candidateDir;
        unifiedMtime = freshness;
      }
    }
  }

  if (unifiedDir !== null && unifiedMtime !== null) {
    if (legacyMtime === null || unifiedMtime >= legacyMtime) {
      return { kind: "unified", sessionDirectory: unifiedDir };
    }
  }
  if (legacyMtime !== null) {
    return { kind: "legacy", updatesPath: legacyUpdatesPath };
  }
  return null;
}

export async function readGrokNativeSignals(
  options: GrokSessionStorageOptions,
  sessionId: string,
): Promise<unknown | undefined> {
  const home = grokHomeDir(options);
  const candidates = [
    path.join(grokLegacySessionDirectory(home, options.cwd, sessionId), "signals.json"),
    ...(!sessionId.includes("/") && !sessionId.includes("\\")
      ? [path.join(grokUnifiedSessionDirectory(home, sessionId), "signals.json")]
      : []),
  ];
  for (const candidate of candidates) {
    try {
      return JSON.parse(await readFile(candidate, "utf8"));
    } catch {
      continue;
    }
  }
  return undefined;
}

/**
 * Locates a Native Session's workspace across both 2.0.x unified (`agent-host/sessions/<id>/meta.json`)
 * and 1.0.x legacy (`sessions/<encoded>/<id>/summary.json`).
 */
export async function locateGrokNativeSessionInStores(
  options: GrokStorageOptions,
  sessionId: string,
): Promise<GrokNativeSessionLocation | null> {
  if (sessionId.length === 0) return null;
  const home = grokHomeDir(options);

  let unifiedMatch: GrokNativeSessionLocation | null = null;
  let unifiedError: unknown = null;
  if (!sessionId.includes("/") && !sessionId.includes("\\")) {
    const unifiedDir = grokUnifiedSessionDirectory(home, sessionId);
    try {
      const meta = await readUnifiedSessionMeta(unifiedDir, sessionId);
      if (meta) {
        unifiedMatch = { cwd: meta.cwd };
      }
    } catch (error) {
      unifiedError = error;
    }
  }

  const legacyMatches: GrokNativeSessionLocation[] = [];
  let legacyError: unknown = null;
  let entries: Array<{ name: string; isDirectory(): boolean }> = [];
  try {
    entries = await readdir(grokLegacySessionsRoot(home), { withFileTypes: true });
  } catch (error) {
    if (!isMissingFile(error)) {
      if (unifiedMatch) return unifiedMatch;
      throw error;
    }
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    let summaryRaw: string;
    try {
      summaryRaw = await readFile(
        path.join(grokLegacySessionsRoot(home), entry.name, sessionId, "summary.json"),
        "utf8",
      );
    } catch (error) {
      if (isMissingFile(error)) continue;
      legacyError ??= error;
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(summaryRaw);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;
    const info = parsed.info;
    let cwd: string | undefined;
    if (isRecord(info) && typeof info.cwd === "string" && info.cwd.length > 0) {
      cwd = path.resolve(info.cwd);
    } else {
      try {
        const decoded = decodeURIComponent(entry.name);
        if (decoded.length > 0) cwd = path.resolve(decoded);
      } catch {
        continue;
      }
    }
    if (!cwd) continue;
    const sourceWorkspaceDir =
      typeof parsed.source_workspace_dir === "string" && parsed.source_workspace_dir.length > 0
        ? path.resolve(parsed.source_workspace_dir)
        : undefined;
    legacyMatches.push({
      cwd,
      ...(sourceWorkspaceDir ? { sourceWorkspaceDir } : {}),
    });
  }

  if (unifiedMatch) {
    const sameLegacy = legacyMatches.find((entry) =>
      grokSameWorkspace(entry.cwd, unifiedMatch.cwd),
    );
    const conflictingLegacy = legacyMatches.some(
      (entry) => !grokSameWorkspace(entry.cwd, unifiedMatch.cwd),
    );
    if (conflictingLegacy) return null;
    return sameLegacy?.sourceWorkspaceDir
      ? { cwd: unifiedMatch.cwd, sourceWorkspaceDir: sameLegacy.sourceWorkspaceDir }
      : unifiedMatch;
  }
  if (legacyMatches.length === 1) return legacyMatches[0] ?? null;
  if (legacyMatches.length === 0) {
    const firstError = unifiedError ?? legacyError;
    if (firstError) throw firstError;
  }
  return null;
}

/**
 * Reads active unified session IDs from `$GROK_HOME/agent-host/session-leases/<sessionId>.lock`.
 * Format: line 1 = daemon PID, line 2 = socket path, line 3 = client PID, line 4 = timestamp.
 */
export async function readUnifiedActiveSessionIds(
  grokHome: string,
  signal?: AbortSignal,
): Promise<ReadonlySet<string>> {
  const active = new Set<string>();
  const leasesRoot = grokUnifiedSessionLeasesRoot(grokHome);
  let dir;
  try {
    dir = await opendir(leasesRoot);
  } catch (error) {
    if (isMissingFile(error)) return active;
    throw error;
  }
  for await (const entry of dir) {
    signal?.throwIfAborted();
    if (!entry.isFile() || !entry.name.endsWith(".lock")) continue;
    const sessionId = entry.name.slice(0, -".lock".length);
    if (!sessionId) continue;
    let raw: string;
    try {
      raw = await readFile(path.join(leasesRoot, entry.name), { encoding: "utf8", signal });
    } catch {
      continue;
    }
    const lines = raw
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const clientPid = lines.length >= 3 ? Number(lines[2]) : Number.NaN;
    const daemonPid = lines.length >= 1 ? Number(lines[0]) : Number.NaN;
    const pid = Number.isSafeInteger(clientPid) && clientPid > 0 ? clientPid : daemonPid;
    if (processAlive(pid)) active.add(sessionId);
  }
  return active;
}

/**
 * Collects unified subagent session IDs recorded under
 * `$GROK_HOME/agent-host/projects/<slug>/agent-transcripts/<parentId>/subagents/`.
 */
export async function listUnifiedSubagentSessionIds(
  grokHome: string,
  signal?: AbortSignal,
): Promise<ReadonlySet<string>> {
  const subagents = new Set<string>();
  const projectsRoot = grokUnifiedProjectsRoot(grokHome);
  let projects;
  try {
    projects = await opendir(projectsRoot);
  } catch (error) {
    if (isMissingFile(error)) return subagents;
    throw error;
  }
  for await (const project of projects) {
    signal?.throwIfAborted();
    if (!project.isDirectory()) continue;
    const transcriptsDir = path.join(projectsRoot, project.name, "agent-transcripts");
    let parents;
    try {
      parents = await opendir(transcriptsDir);
    } catch (error) {
      if (isMissingFile(error)) continue;
      throw error;
    }
    for await (const parent of parents) {
      signal?.throwIfAborted();
      if (!parent.isDirectory()) continue;
      const subagentsDir = path.join(transcriptsDir, parent.name, "subagents");
      let children;
      try {
        children = await opendir(subagentsDir);
      } catch (error) {
        if (isMissingFile(error)) continue;
        throw error;
      }
      for await (const child of children) {
        signal?.throwIfAborted();
        if (child.isDirectory()) {
          subagents.add(child.name);
        } else if (child.isFile() && child.name.endsWith(".jsonl")) {
          const id = child.name.slice(0, -".jsonl".length);
          if (id) subagents.add(id);
        }
      }
    }
  }
  return subagents;
}
