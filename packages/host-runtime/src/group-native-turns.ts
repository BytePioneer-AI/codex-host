import type { JsonObject } from "@codexhost/protocol-core";
import { hostThreadIdSchema, parseRoleModelRef } from "@codexhost/shared-contracts";
import {
  CODEX_APPROVE_FOR_ME_MODE,
  codexApproveForMeSettings,
  nativePermissionSettingsMatch,
} from "./codex-runtime/native-permission-presets.js";
import { DelegationControlError } from "./delegation-types.js";
import { errorMessage } from "./desktop-rpc.js";
import type { NewGroupThread } from "./group-room-members.js";
import { groupFinalText } from "./group-turn-text.js";
import { officialCodexModelSelection } from "./official-codex-model-ref.js";
import { roleInstructions } from "./role-threads.js";

export class GroupWakeSuperseded extends Error {}

type Request = (method: string, params: JsonObject, beforeSend?: () => void) => Promise<JsonObject>;
const object = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const busy = () => new DelegationControlError("THREAD_BUSY", "Thread already has an active Turn");

function result(reply: JsonObject): JsonObject {
  if (object(reply.result)) return reply.result;
  const message =
    object(reply.error) && typeof reply.error.message === "string"
      ? reply.error.message
      : undefined;
  throw new DelegationControlError("DELEGATION_FAILED", message ?? "Native Codex request failed");
}

export async function createOfficialGroupThread(request: Request, input: NewGroupThread) {
  const permissionSettings =
    input.permissionModeId === CODEX_APPROVE_FOR_ME_MODE
      ? codexApproveForMeSettings
      : input.permissionModeId
        ? { permissions: input.permissionModeId }
        : {};
  const created = result(
    await request("thread/start", {
      cwd: input.cwd,
      ...permissionSettings,
      ...(input.model ? officialCodexModelSelection(parseRoleModelRef(input.model)) : {}),
      ...(input.thinkingOptionId
        ? { config: { model_reasoning_effort: input.thinkingOptionId } }
        : {}),
      ...(input.role ? { developerInstructions: roleInstructions(input.role) } : {}),
      ephemeral: false,
      historyMode: "paginated",
    }),
  );
  const { thread } = created;
  const threadId = hostThreadIdSchema.parse(object(thread) ? thread.id : undefined);
  if (input.permissionModeId && !nativePermissionSettingsMatch(permissionSettings, created)) {
    const message = "Codex did not confirm the selected Permission Mode on the new Thread";
    try {
      result(await request("thread/delete", { threadId }));
    } catch (error) {
      const cleanupError = errorMessage(error);
      throw new DelegationControlError(
        "DELEGATION_FAILED",
        `${message}. Could not discard unused Thread ${threadId}: ${cleanupError}`,
        { retainedThreadId: threadId, cleanupError },
      );
    }
    throw new DelegationControlError("DELEGATION_FAILED", message);
  }
  return threadId;
}

export async function startOfficialGroupTurn(input: {
  request: Request;
  threadId: string;
  context: string;
  imagePaths?: readonly string[] | undefined;
  knowsThread: boolean;
  isBusy: () => boolean;
  beforeSend: () => void;
}): Promise<string> {
  const { request, threadId, context, imagePaths, isBusy, beforeSend } = input;
  if (isBusy()) throw busy();
  if (!input.knowsThread) {
    const { thread } = result(await request("thread/resume", { threadId, excludeTurns: true }));
    if (!object(thread) || thread.id !== threadId)
      throw new Error("Native Codex did not resume the member Thread");
    if (object(thread.status) && thread.status.type === "active") throw busy();
  }
  const { turn } = result(
    await request(
      "turn/start",
      {
        threadId,
        input: [
          { type: "text", text: context },
          ...(imagePaths ?? []).map((path) => ({ type: "localImage", path })),
        ],
      },
      () => {
        // Native turn/start can steer an active Turn. Check all Host connections immediately before send.
        if (isBusy()) throw busy();
        beforeSend();
      },
    ),
  );
  if (!object(turn) || typeof turn.id !== "string")
    throw new Error("Native Codex returned no Turn identity");
  return turn.id;
}

export async function readOfficialGroupFinal(request: Request, threadId: string, turn: JsonObject) {
  if (turn.status !== "completed" || typeof turn.id !== "string") return undefined;
  if (
    (turn.itemsView === undefined || turn.itemsView === "full") &&
    Array.isArray(turn.items) &&
    turn.items.length
  )
    return groupFinalText(turn.items);
  const items: unknown[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const reply = await request("thread/items/list", {
      threadId,
      turnId: turn.id,
      limit: 100,
      ...(cursor ? { cursor } : {}),
    });
    if (object(reply.error) && reply.error.code === -32601) {
      const { thread } = result(await request("thread/read", { threadId, includeTurns: true }));
      const exact =
        object(thread) && Array.isArray(thread.turns)
          ? thread.turns.find((item) => object(item) && item.id === turn.id)
          : undefined;
      return object(exact) && Array.isArray(exact.items) ? groupFinalText(exact.items) : undefined;
    }
    const page = result(reply);
    if (Array.isArray(page.data)) {
      for (const entry of page.data) {
        items.push(object(entry) && object(entry.item) ? entry.item : entry);
      }
    }
    cursor = typeof page.nextCursor === "string" ? page.nextCursor : undefined;
    if (cursor && cursors.has(cursor)) throw new Error("Native Codex repeated a Turn Item cursor");
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return groupFinalText(items);
}
