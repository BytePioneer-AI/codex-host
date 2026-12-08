import type { JsonObject } from "@codexhost/protocol-core";

const LIST_TURNS_UNSUPPORTED_ERROR = "list_turns is not supported yet";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isNoRolloutFoundError(
  threadId: string,
  error: { code: number; message: string },
): boolean {
  return error.code === -32600 && error.message === `no rollout found for thread id ${threadId}`;
}

function isNotMaterializedError(
  threadId: string,
  error: { code?: unknown; message?: unknown },
): boolean {
  return (
    error.code === -32600 &&
    typeof error.message === "string" &&
    error.message.startsWith(`thread ${threadId} is not materialized yet`)
  );
}

function isArchivedRolloutPath(pathValue: unknown): boolean {
  return (
    typeof pathValue === "string" && /(?:^|[\\/])archived_sessions(?:[\\/]|$)/u.test(pathValue)
  );
}

function isZeroTurnUnmaterializedThreadObject(threadId: string, thread: unknown): boolean {
  if (!isRecord(thread) || thread.id !== threadId) return false;
  if (isArchivedRolloutPath(thread.path)) return false;
  if (isRecord(thread.status) && thread.status.type === "active") return false;
  if (Array.isArray(thread.turns) && thread.turns.length > 0) return false;
  return true;
}

async function isConfirmedZeroTurnUnmaterializedThread(
  threadId: string,
  requestOfficial: (method: string, params: JsonObject) => Promise<JsonObject>,
): Promise<boolean> {
  let turnsReply: JsonObject;
  try {
    turnsReply = await requestOfficial("thread/turns/list", {
      threadId,
      limit: 1,
      sortDirection: "desc",
      itemsView: "notLoaded",
    });
  } catch {
    return false;
  }

  if (isRecord(turnsReply.error)) {
    if (isNotMaterializedError(threadId, turnsReply.error)) {
      return true;
    }
    if (turnsReply.error.code !== -32601) {
      return false;
    }
    let readWithTurns: JsonObject;
    try {
      readWithTurns = await requestOfficial("thread/read", { threadId, includeTurns: true });
    } catch {
      return false;
    }
    if (isRecord(readWithTurns.error)) {
      if (isNotMaterializedError(threadId, readWithTurns.error)) {
        return true;
      }
      if (
        readWithTurns.error.code === -32601 &&
        readWithTurns.error.message === LIST_TURNS_UNSUPPORTED_ERROR
      ) {
        let metadataRead: JsonObject;
        try {
          metadataRead = await requestOfficial("thread/read", { threadId, includeTurns: false });
        } catch {
          return false;
        }
        if (isRecord(metadataRead.error)) return false;
        const thread = isRecord(metadataRead.result) ? metadataRead.result.thread : undefined;
        return isZeroTurnUnmaterializedThreadObject(threadId, thread);
      }
      return false;
    }
    const thread = isRecord(readWithTurns.result) ? readWithTurns.result.thread : undefined;
    return (
      isRecord(thread) &&
      Array.isArray(thread.turns) &&
      isZeroTurnUnmaterializedThreadObject(threadId, thread)
    );
  }

  const result = isRecord(turnsReply.result) ? turnsReply.result : null;
  if (
    !result ||
    !Array.isArray(result.data) ||
    result.data.length > 0 ||
    (result.nextCursor !== null && result.nextCursor !== undefined)
  ) {
    return false;
  }

  let metadataRead: JsonObject;
  try {
    metadataRead = await requestOfficial("thread/read", { threadId, includeTurns: false });
  } catch {
    return false;
  }
  if (isRecord(metadataRead.error)) return false;
  const thread = isRecord(metadataRead.result) ? metadataRead.result.thread : undefined;
  return isZeroTurnUnmaterializedThreadObject(threadId, thread);
}

export interface RecoverZeroTurnOfficialHandoffArchiveInput {
  threadId: string;
  archiveError: { code: number; message: string };
  hasThreadHandoff(threadId: string): Promise<boolean>;
  confirmArchived(threadId: string): Promise<{ confirmed: boolean }>;
  requestOfficial(method: string, params: JsonObject): Promise<JsonObject>;
  forgetDeletedThread(threadId: string): Promise<void>;
  notifyDeleted(threadId: string): Promise<void> | void;
}

/**
 * Cleans up a 0-turn unmaterialized official Codex handoff Thread when `thread/archive`
 * rejects it with `no rollout found`. Fails closed unless all safety guards hold.
 */
export async function recoverZeroTurnOfficialHandoffArchive(
  input: RecoverZeroTurnOfficialHandoffArchiveInput,
): Promise<boolean> {
  const { threadId, archiveError } = input;
  if (!isNoRolloutFoundError(threadId, archiveError)) return false;

  let isHandoff = false;
  try {
    isHandoff = await input.hasThreadHandoff(threadId);
  } catch {
    return false;
  }
  if (!isHandoff) return false;

  const confirmed = await input.confirmArchived(threadId).catch(() => ({ confirmed: true }));
  if (confirmed.confirmed) return false;

  const isZeroTurn = await isConfirmedZeroTurnUnmaterializedThread(threadId, input.requestOfficial);
  if (!isZeroTurn) return false;

  let cleaned = false;
  try {
    const deleted = await input.requestOfficial("thread/delete", { threadId });
    cleaned = !isRecord(deleted.error);
  } catch {
    cleaned = false;
  }
  if (!cleaned) {
    try {
      const unsubscribed = await input.requestOfficial("thread/unsubscribe", { threadId });
      cleaned = !isRecord(unsubscribed.error);
    } catch {
      cleaned = false;
    }
  }
  if (!cleaned) return false;

  await input.forgetDeletedThread(threadId);
  await input.notifyDeleted(threadId);
  return true;
}
