import type {
  AgentCapabilities,
  ClientSideConnection,
  SessionInfo,
  SessionNotification,
} from "@agentclientprotocol/sdk";
import type {
  HarnessResult,
  HarnessSessionImportCapability,
  HarnessSessionImportSource,
  HostItemSnapshot,
  HostTurnSnapshot,
} from "@codexhost/harness-adapter";
import {
  HARNESS_SESSION_IMPORT_UPDATED_AT_MAX,
  harnessIdSchema,
  harnessSessionImportCandidateSchema,
  hostTurnIdSchema,
  nativeSessionRefSchema,
  nativeTurnRefSchema,
  type HarnessId,
  type HarnessSessionImportCandidate,
} from "@codexhost/shared-contracts";
import type { AcpProcess } from "./acp-process.js";
import type { GenericAcpConnection } from "./generic-acp-connection.js";
import { GenericAcpError, genericAcpError, rejected } from "./generic-acp-errors.js";
import { groupReplayTurns } from "./replay.js";
import {
  AcpTurnOutput,
  defaultClassifyAcpTool,
  type AcpToolProjection,
  type AcpToolState,
} from "./turn-output.js";

export const DEFAULT_MAX_ACP_SESSION_LIST_PAGES = 100;
const DEFAULT_LIST_TIMEOUT_MS = 15_000;
const STABLE_ID_MAX_LENGTH = 256;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;

export interface AcpSessionListConnection {
  readonly acp: Pick<AcpProcess, "bounded"> & {
    readonly connection: Pick<ClientSideConnection, "listSessions">;
  };
  readonly agentCapabilities?: AgentCapabilities | undefined;
}

export interface ListAllAcpSessionsOptions {
  readonly cwd?: string;
  readonly maxPages?: number;
  readonly timeoutMs?: number;
}

export interface ReplayAcpSessionSnapshotOptions {
  readonly classifyTool?: (state: AcpToolState) => AcpToolProjection;
  readonly replayOverflow?: boolean;
}

export interface AcpReplayedSessionSnapshot {
  readonly turns: HostTurnSnapshot[];
  /**
   * True only when at least one Turn was replayed without overflow and every Turn
   * produced a unique native ID (`messageId`, `toolCallId`, or `_meta.turnId`).
   */
  readonly hasStableTurnIds: boolean;
  readonly replayOverflow: boolean;
}

export interface GenericAcpSessionImportOptions {
  readonly harnessId: HarnessId | string;
  /** Creates a fresh short-lived connection for one import request; closed in `finally`. */
  readonly createConnection: () => Promise<GenericAcpConnection> | GenericAcpConnection;
  /** Optional explicit auth method ID when the agent requires authentication before listing. */
  readonly authMethodId?: string;
  /** Optional cwd filter forwarded to `session/list`. */
  readonly cwd?: string;
  /** Upper bound on paginated `session/list` calls (defaults to 100). */
  readonly maxPages?: number;
  /** Per-page timeout in milliseconds (defaults to 15000). */
  readonly timeoutMs?: number;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function validNativeId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > STABLE_ID_MAX_LENGTH ||
    CONTROL_CHAR_PATTERN.test(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

function extractMetaTurnId(meta: unknown): string | undefined {
  const record = asRecord(meta);
  if (!record) return undefined;
  const direct = validNativeId(record.turnId);
  if (direct) return direct;
  for (const namespace of ["codexhost"] as const) {
    const namespaced = asRecord(record[namespace]);
    const id = validNativeId(namespaced?.turnId);
    if (id) return id;
  }
  return undefined;
}

function extractNotificationMetaTurnId(notification: SessionNotification): string | undefined {
  const update = asRecord(notification.update);
  return extractMetaTurnId(update?._meta) ?? extractMetaTurnId(notification._meta);
}

/**
 * Lists all sessions advertised by an ACP agent across paginated `session/list` responses.
 * Guards against missing capability declarations, repeated cursors, duplicate session IDs,
 * and unbounded pagination loops.
 */
export async function listAllAcpSessions(
  connection: AcpSessionListConnection,
  options: ListAllAcpSessionsOptions = {},
): Promise<SessionInfo[]> {
  if (connection.agentCapabilities?.sessionCapabilities?.list == null) {
    throw new GenericAcpError(
      "unsupported",
      "ACP agent does not advertise session/list capability",
    );
  }
  const maxPages = options.maxPages ?? DEFAULT_MAX_ACP_SESSION_LIST_PAGES;
  if (!Number.isSafeInteger(maxPages) || maxPages < 1) {
    throw new GenericAcpError("invalidRequest", "maxPages must be a positive integer");
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_LIST_TIMEOUT_MS;
  const sessions: SessionInfo[] = [];
  const seenCursors = new Set<string>();
  const seenIds = new Set<string>();
  let cursor: string | undefined;
  let pages = 0;

  while (true) {
    if (pages >= maxPages) {
      throw new GenericAcpError(
        "protocolError",
        `ACP session/list exceeded maximum page limit (${maxPages})`,
      );
    }
    pages += 1;
    const response = await connection.acp.bounded(
      connection.acp.connection.listSessions({
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
        ...(cursor !== undefined ? { cursor } : {}),
      }),
      timeoutMs,
    );
    if (!Array.isArray(response.sessions)) {
      throw new GenericAcpError("protocolError", "ACP session/list returned no sessions array");
    }
    for (const session of response.sessions) {
      if (typeof session.sessionId !== "string" || session.sessionId.trim().length === 0) {
        throw new GenericAcpError("protocolError", "ACP session/list returned an empty sessionId");
      }
      if (seenIds.has(session.sessionId)) {
        throw new GenericAcpError(
          "protocolError",
          `ACP session/list returned duplicate sessionId "${session.sessionId}"`,
        );
      }
      seenIds.add(session.sessionId);
      sessions.push(session);
    }
    const next = response.nextCursor;
    if (next == null) break;
    if (typeof next !== "string" || next.trim().length === 0 || seenCursors.has(next)) {
      throw new GenericAcpError(
        "protocolError",
        "ACP session/list returned an invalid or repeated cursor",
      );
    }
    seenCursors.add(next);
    cursor = next;
  }

  return sessions;
}

/**
 * Projects `session/load` replay notifications into read-only `HostTurnSnapshot`s.
 * Sets `hasStableTurnIds: true` only when every replayed Turn carries a unique native
 * `messageId`, `toolCallId`, or `_meta.turnId` and the replay buffer did not overflow.
 */
export function replayAcpSessionSnapshot(
  harnessId: HarnessId | string,
  sessionId: string,
  notifications: readonly SessionNotification[],
  options: ReplayAcpSessionSnapshotOptions = {},
): AcpReplayedSessionSnapshot {
  const parsedHarnessId = harnessIdSchema.parse(harnessId);
  const trimmedSessionId = sessionId.trim();
  if (!trimmedSessionId) {
    throw new GenericAcpError("invalidRequest", "ACP sessionId must not be empty");
  }
  const replayOverflow = options.replayOverflow === true;
  const classifyTool = options.classifyTool ?? defaultClassifyAcpTool;

  const groups = groupReplayTurns(notifications, (chunk, previous) => {
    const currentMsgId = validNativeId(chunk.update.messageId);
    const previousMsgId = validNativeId(previous.userChunks.at(-1)?.update.messageId);
    if (previous.updates.length > 0) return true;
    if (currentMsgId && previousMsgId && currentMsgId !== previousMsgId) return true;
    const currentMetaTurnId = extractNotificationMetaTurnId(chunk);
    const previousMetaTurnId = previous.userChunks
      .map((entry) => extractNotificationMetaTurnId(entry))
      .find((value): value is string => value !== undefined);
    return Boolean(
      currentMetaTurnId && previousMetaTurnId && currentMetaTurnId !== previousMetaTurnId,
    );
  });

  const usedKeys = new Set<string>();
  let allNativeKeys = groups.length > 0;
  let hasDuplicateKeys = false;

  const turns: HostTurnSnapshot[] = groups.map((group, index) => {
    let assistantMessageId: string | undefined;
    let toolCallId: string | undefined;
    let metaTurnId: string | undefined;

    for (const notification of group.updates) {
      const { update } = notification;
      if (
        !assistantMessageId &&
        (update.sessionUpdate === "agent_message_chunk" ||
          update.sessionUpdate === "agent_thought_chunk")
      ) {
        assistantMessageId = validNativeId(update.messageId);
      }
      if (
        !toolCallId &&
        (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")
      ) {
        toolCallId = validNativeId(update.toolCallId);
      }
      if (!metaTurnId) {
        metaTurnId = extractNotificationMetaTurnId(notification);
      }
    }

    let userMessageId: string | undefined;
    for (const chunk of group.userChunks) {
      if (!userMessageId) userMessageId = validNativeId(chunk.update.messageId);
      if (!metaTurnId) metaTurnId = extractNotificationMetaTurnId(chunk);
    }

    const rawNativeKey = assistantMessageId
      ? `m:${assistantMessageId}`
      : toolCallId
        ? `t:${toolCallId}`
        : metaTurnId
          ? `meta:${metaTurnId}`
          : userMessageId
            ? `u:${userMessageId}`
            : undefined;

    let nativeTurnKey: string;
    if (!rawNativeKey) {
      allNativeKeys = false;
      nativeTurnKey = `p:${index}`;
    } else if (usedKeys.has(rawNativeKey)) {
      hasDuplicateKeys = true;
      nativeTurnKey = `${rawNativeKey}#${index}`;
    } else {
      nativeTurnKey = rawNativeKey;
    }
    usedKeys.add(nativeTurnKey);

    const items: HostItemSnapshot[] = [];
    const turnId = hostTurnIdSchema.parse(`history:${nativeTurnKey}`);
    const projection = new AcpTurnOutput({
      turnId,
      classifyTool,
      emit: (event) => {
        if (event.type === "item.completed") items.push(event.snapshot);
      },
    });
    for (const notification of group.updates) {
      projection.update(notification);
    }
    projection.finish({ status: "succeeded" });

    return {
      nativeTurnRef: nativeTurnRefSchema.parse({
        harnessId: parsedHarnessId,
        nativeSessionId: trimmedSessionId,
        nativeTurnKey,
        formatVersion: 1,
      }),
      input: [
        {
          type: "text" as const,
          text: group.userChunks
            .map(({ update }) => (update.content.type === "text" ? update.content.text : ""))
            .join(""),
        },
      ],
      items,
      outcome: {
        status: "unknown" as const,
        reason: "ACP session/load replay does not record each Turn's stop reason",
      },
    };
  });

  return {
    turns,
    hasStableTurnIds: !replayOverflow && allNativeKeys && !hasDuplicateKeys,
    replayOverflow,
  };
}

function parseUpdatedAtMs(raw: unknown): number | null {
  if (raw === undefined || raw === null) return 0;
  const ms = typeof raw === "number" ? raw : typeof raw === "string" ? Date.parse(raw) : Number.NaN;
  if (!Number.isFinite(ms) || ms < 0) return null;
  const truncated = Math.trunc(ms);
  return truncated <= HARNESS_SESSION_IMPORT_UPDATED_AT_MAX ? truncated : null;
}

function projectSessionCandidate(row: SessionInfo): HarnessSessionImportCandidate | null {
  const updatedAt = parseUpdatedAtMs(row.updatedAt);
  if (updatedAt === null) return null;
  const title =
    typeof row.title === "string" && row.title.trim().length > 0 ? row.title.trim() : null;
  const parsed = harnessSessionImportCandidateSchema.safeParse({
    nativeSessionId: row.sessionId,
    title,
    updatedAt,
    cwd: row.cwd,
    running: null,
  });
  return parsed.success ? parsed.data : null;
}

async function listSessionsWithOptionalAuth(
  connection: GenericAcpConnection,
  options: GenericAcpSessionImportOptions,
): Promise<SessionInfo[]> {
  const listOptions: ListAllAcpSessionsOptions = {
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.maxPages !== undefined ? { maxPages: options.maxPages } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  };

  await connection.initialize();
  if (options.authMethodId) {
    await connection.authenticate(options.authMethodId);
    return listAllAcpSessions(connection, listOptions);
  }
  try {
    return await listAllAcpSessions(connection, listOptions);
  } catch (error) {
    const mapped = genericAcpError(error);
    if (mapped.code !== "authenticationRequired" || connection.authMethods.length === 0) {
      throw error;
    }
    await connection.authenticate();
    return listAllAcpSessions(connection, listOptions);
  }
}

/**
 * Creates a standard `HarnessSessionImportCapability` backed by ACP `session/list`.
 * Opens a short-lived connection per request and always closes it in `finally`.
 */
export function createGenericAcpSessionImport(
  options: GenericAcpSessionImportOptions,
): HarnessSessionImportCapability {
  const harnessId = harnessIdSchema.parse(options.harnessId);

  const runWithTempConnection = async <T>(
    operation: (rows: SessionInfo[]) => HarnessResult<T>,
  ): Promise<HarnessResult<T>> => {
    let connection: GenericAcpConnection | undefined;
    try {
      connection = await options.createConnection();
      const rows = await listSessionsWithOptionalAuth(connection, options);
      return operation(rows);
    } catch (error) {
      const failure = genericAcpError(error);
      const stderrTail = connection?.acp.stderrTail;
      if (!failure.stderrTail && stderrTail) failure.stderrTail = stderrTail;
      return { ok: false, error: failure };
    } finally {
      await connection?.close().catch(() => undefined);
    }
  };

  return {
    listCandidates(): Promise<HarnessResult<readonly HarnessSessionImportCandidate[]>> {
      return runWithTempConnection((rows) => {
        const candidates: HarnessSessionImportCandidate[] = [];
        for (const row of rows) {
          const candidate = projectSessionCandidate(row);
          if (candidate) candidates.push(candidate);
        }
        return { ok: true, value: candidates };
      });
    },

    resolveCandidate(nativeSessionId: string): Promise<HarnessResult<HarnessSessionImportSource>> {
      const trimmed = nativeSessionId.trim();
      if (!trimmed) {
        return Promise.resolve(rejected("invalidRequest", "ACP nativeSessionId must not be empty"));
      }
      return runWithTempConnection((rows) => {
        const row = rows.find((entry) => entry.sessionId === trimmed);
        if (!row) {
          return rejected("sessionNotFound", `ACP session "${trimmed}" was not found`);
        }
        const candidate = projectSessionCandidate(row);
        if (!candidate) {
          return rejected(
            "protocolError",
            `ACP session "${trimmed}" has invalid import metadata (cwd or updatedAt)`,
          );
        }
        return {
          ok: true,
          value: {
            candidate,
            nativeRef: nativeSessionRefSchema.parse({
              harnessId,
              nativeSessionId: row.sessionId,
              formatVersion: 1,
            }),
          },
        };
      });
    },
  };
}
