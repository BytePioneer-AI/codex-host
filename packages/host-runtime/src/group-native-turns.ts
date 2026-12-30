import { isDeepStrictEqual } from "node:util";
import type { JsonObject } from "@codexhost/protocol-core";
import {
  groupGeneratedImageReply,
  hasGroupNoReplyDirective,
  hasPrivateGroupInput,
  isGroupNoReply,
  hostThreadIdSchema,
  parseRoleModelRef,
  type ThreadRoleSnapshot,
} from "@codexhost/shared-contracts";
import {
  canUseCodexApprovalPolicy,
  CODEX_DANGER_FULL_ACCESS_PROFILE,
  isApprovalPolicyRejectionError,
  nativePermissionSettingsForMode,
  nativePermissionSettingsMatch,
} from "./codex-runtime/native-permission-presets.js";
import { DelegationControlError } from "./delegation-types.js";
import { errorMessage } from "./desktop-rpc.js";
import type { NewGroupThread } from "./group-room-members.js";
import { validateGeneratedGroupImage } from "./group-attachments.js";
import { groupTurnFinal, type GroupTurnFinalResult } from "./group-turn-text.js";
import { officialCodexModelSelection } from "./official-codex-model-ref.js";
import { isOfficialThreadMissing } from "./official-thread-read.js";
import { roleInstructions, roleSnapshot } from "./role-threads.js";

export class GroupWakeSuperseded extends Error {}

const OFFICIAL_FINAL_READ_RETRY_DELAYS_MS = [50, 150] as const;

function waitMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

type Request = (method: string, params: JsonObject, beforeSend?: () => void) => Promise<JsonObject>;
const object = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const busy = () => new DelegationControlError("THREAD_BUSY", "Thread already has an active Turn");

function result(reply: JsonObject, options?: { readonly notStarted?: boolean }): JsonObject {
  if (object(reply.result)) return reply.result;
  const message =
    object(reply.error) && typeof reply.error.message === "string"
      ? reply.error.message
      : undefined;
  if (isOfficialThreadMissing(message)) {
    throw new DelegationControlError(
      "THREAD_NOT_FOUND",
      message ?? "Native Codex Thread was not found",
      options?.notStarted ? { notStarted: true } : undefined,
    );
  }
  throw new DelegationControlError(
    "DELEGATION_FAILED",
    message ?? "Native Codex request failed",
    options?.notStarted ? { notStarted: true } : undefined,
  );
}

export async function createOfficialGroupThread(
  request: Request,
  input: NewGroupThread,
  saveRole: (threadId: string, snapshot: ThreadRoleSnapshot, instructions: string) => Promise<void>,
) {
  let allowNeverApproval = true;
  if (input.permissionModeId === CODEX_DANGER_FULL_ACCESS_PROFILE) {
    const requirements = await request("configRequirements/read", {}).catch(() => undefined);
    allowNeverApproval = canUseCodexApprovalPolicy(requirements?.result, "never");
  }
  const permissionSettings = input.permissionModeId
    ? nativePermissionSettingsForMode(input.permissionModeId, { allowNeverApproval })
    : {};
  const instructions = input.role && roleInstructions(input.role);
  const startBaseParams: JsonObject = {
    cwd: input.cwd,
    ...(input.model ? officialCodexModelSelection(parseRoleModelRef(input.model)) : {}),
    ...(input.thinkingOptionId
      ? { config: { model_reasoning_effort: input.thinkingOptionId } }
      : {}),
    ...(instructions ? { developerInstructions: instructions } : {}),
    ephemeral: false,
    historyMode: "paginated",
  };
  let startReply = await request("thread/start", {
    ...startBaseParams,
    ...permissionSettings,
  });
  if (
    input.permissionModeId === CODEX_DANGER_FULL_ACCESS_PROFILE &&
    permissionSettings.approvalPolicy === "never" &&
    object(startReply.error) &&
    isApprovalPolicyRejectionError(startReply.error)
  ) {
    startReply = await request("thread/start", {
      ...startBaseParams,
      permissions: CODEX_DANGER_FULL_ACCESS_PROFILE,
    });
  }
  const created = result(startReply);
  const { thread } = created;
  const threadId = hostThreadIdSchema.parse(object(thread) ? thread.id : undefined);
  const expectedPermissionSettings =
    input.permissionModeId === CODEX_DANGER_FULL_ACCESS_PROFILE
      ? { permissions: CODEX_DANGER_FULL_ACCESS_PROFILE }
      : permissionSettings;
  try {
    if (
      input.permissionModeId &&
      !nativePermissionSettingsMatch(expectedPermissionSettings, created)
    )
      throw new Error("Codex did not confirm the selected Permission Mode on the new Thread");
    result(await request("thread/name/set", { threadId, name: input.title }));
    if (input.role || input.model || input.thinkingOptionId || input.permissionModeId) {
      // Naming materializes the rollout. An explicit setting then records the entire native
      // configuration, so subsequent user changes (including downgrades) always win.
      if (typeof created.model !== "string") throw new Error("Missing native group member Model");
      result(
        await request("thread/settings/update", {
          threadId,
          model: created.model,
          ...(input.thinkingOptionId ? { effort: input.thinkingOptionId } : {}),
        }),
      );
      // The empty update reply only acknowledges submission. A serialized resume reads it back.
      const confirmed = result(await request("thread/resume", { threadId, excludeTurns: true }));
      if (
        !object(confirmed.thread) ||
        confirmed.thread.id !== threadId ||
        (input.thinkingOptionId && confirmed.reasoningEffort !== input.thinkingOptionId) ||
        ![
          "model",
          "modelProvider",
          "serviceTier",
          "reasoningEffort",
          "cwd",
          "runtimeWorkspaceRoots",
          "activePermissionProfile",
          "sandbox",
          "approvalPolicy",
          "approvalsReviewer",
        ].every((key) =>
          isDeepStrictEqual(
            key === "reasoningEffort" && input.thinkingOptionId
              ? input.thinkingOptionId
              : (created[key] ?? null),
            confirmed[key] ?? null,
          ),
        )
      )
        throw new Error("Codex did not confirm the new group member Thread settings");
    }
    if (input.role && instructions)
      await saveRole(threadId, roleSnapshot(input.role), instructions);
    return threadId;
  } catch (failure) {
    const message = errorMessage(failure);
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
    { notStarted: true },
  );
  if (!object(turn) || typeof turn.id !== "string")
    throw new Error("Native Codex returned no Turn identity");
  return turn.id;
}

async function requestFinalWithRetry(
  request: Request,
  method: string,
  params: JsonObject,
  retryDelaysMs: readonly number[],
): Promise<JsonObject> {
  for (let attempt = 0; ; attempt++) {
    const delayMs = retryDelaysMs[attempt];
    try {
      const reply = await request(method, params);
      if (
        object(reply.error) &&
        reply.error.code !== -32601 &&
        !isOfficialThreadMissing(reply.error.message) &&
        delayMs !== undefined
      ) {
        await waitMs(delayMs);
        continue;
      }
      return reply;
    } catch (error) {
      if (delayMs === undefined) throw error;
      await waitMs(delayMs);
    }
  }
}

function officialGroupFinal(
  items: readonly unknown[],
  groupSteers?: readonly string[],
): GroupTurnFinalResult | undefined {
  if (hasPrivateGroupInput(items, groupSteers)) return undefined;
  const { generatedImages, replyItems } = groupGeneratedImageReply(
    items,
    validateGeneratedGroupImage,
  );
  const final = groupTurnFinal(replyItems, groupSteers);
  if (final.trailingNoReply || (final.text && isGroupNoReply(final.text))) return final;
  if (final.commentaryFallback && hasGroupNoReplyDirective(final.commentaryFallback)) return final;
  return generatedImages.length ? { ...final, generatedImages } : final;
}

export async function readOfficialGroupFinalResult(
  request: Request,
  threadId: string,
  turn: JsonObject,
  retryDelaysMs: readonly number[] = OFFICIAL_FINAL_READ_RETRY_DELAYS_MS,
  groupSteers?: readonly string[],
): Promise<GroupTurnFinalResult> {
  if (turn.status !== "completed" || typeof turn.id !== "string") return {};
  let inlineFallback: string | undefined;
  if (
    (turn.itemsView === undefined || turn.itemsView === "full") &&
    Array.isArray(turn.items) &&
    turn.items.length
  ) {
    const inline = officialGroupFinal(turn.items, groupSteers);
    if (!inline) return {};
    // A legacy inline image may precede a final answer, silence marker or private follow-up.
    if (turn.itemsView === "full" || (inline.text !== undefined && !inline.generatedImages?.length))
      return inline;
    inlineFallback = inline.commentaryFallback;
  }
  const items: unknown[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const reply = await requestFinalWithRetry(
      request,
      "thread/items/list",
      {
        threadId,
        turnId: turn.id,
        limit: 100,
        ...(cursor ? { cursor } : {}),
      },
      retryDelaysMs,
    );
    if (object(reply.error) && reply.error.code === -32601) {
      const { thread } = result(
        await requestFinalWithRetry(
          request,
          "thread/read",
          { threadId, includeTurns: true },
          retryDelaysMs,
        ),
      );
      const exact =
        object(thread) && Array.isArray(thread.turns)
          ? thread.turns.find((item) => object(item) && item.id === turn.id)
          : undefined;
      if (object(exact) && (exact.itemsView === "summary" || exact.itemsView === "notLoaded"))
        return {};
      if (!object(exact) || !Array.isArray(exact.items)) {
        return inlineFallback !== undefined ? { commentaryFallback: inlineFallback } : {};
      }
      const readResult = officialGroupFinal(exact.items, groupSteers);
      if (!readResult) return {};
      if (readResult.text !== undefined || readResult.generatedImages?.length) return readResult;
      const commentaryFallback = readResult.commentaryFallback ?? inlineFallback;
      return commentaryFallback !== undefined ? { commentaryFallback } : {};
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
  const listed = officialGroupFinal(items, groupSteers);
  if (!listed) return {};
  if (listed.text !== undefined || listed.generatedImages?.length) return listed;
  const commentaryFallback = listed.commentaryFallback ?? inlineFallback;
  return commentaryFallback !== undefined ? { commentaryFallback } : {};
}

export async function readOfficialGroupFinal(
  request: Request,
  threadId: string,
  turn: JsonObject,
  retryDelaysMs: readonly number[] = OFFICIAL_FINAL_READ_RETRY_DELAYS_MS,
) {
  return (await readOfficialGroupFinalResult(request, threadId, turn, retryDelaysMs)).text;
}

export async function steerOfficialGroupTurn(
  request: Request,
  threadId: string,
  turnId: string,
  context: string,
  imagePaths: readonly string[],
  beforeSend: () => void,
  diagnose: (error: unknown) => void,
): Promise<boolean | "unconfirmed"> {
  let sent = false;
  try {
    const input = [
      { type: "text", text: context },
      ...imagePaths.map((path) => ({ type: "localImage", path })),
    ];
    const { error, result } = await request(
      "turn/steer",
      { threadId, expectedTurnId: turnId, input },
      () => {
        beforeSend();
        sent = true;
      },
    );
    if (error) return false;
    return object(result) && result.turnId === turnId ? true : "unconfirmed";
  } catch (error) {
    if (!sent) throw error;
    diagnose(error);
    return "unconfirmed";
  }
}
