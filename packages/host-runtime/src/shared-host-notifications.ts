import {
  GROUPS_CHANGED_EVENT,
  HARNESS_ACCOUNTS_CHANGED_METHOD,
  HARNESS_INSPECTION_CHANGED_METHOD,
  ROLES_CHANGED_EVENT,
  SCHEDULES_CHANGED_EVENT,
  harnessInspectionChangedParamsSchema,
  type HarnessId,
} from "@codexhost/shared-contracts";
import type { JsonObject, JsonRpcRequest } from "@codexhost/protocol-core";
import type { ClientChannelEvents } from "./client-channel-events.js";
import { errorMessage, rpcEnvelope, rpcError } from "./desktop-rpc.js";
import type { CachedMemberHarnessInspector } from "./group-member-config.js";
import type { SharedThreadBridge } from "./shared-thread-bridge.js";
import {
  SHARED_GROUP_DIRECT_INPUT_METHOD,
  SHARED_GROUP_TURN_INTERRUPTED_METHOD,
} from "./shared-thread-peer.js";

export function isSharedGroupNotificationMethod(method: string): boolean {
  return (
    method === SHARED_GROUP_DIRECT_INPUT_METHOD || method === SHARED_GROUP_TURN_INTERRUPTED_METHOD
  );
}

export interface SharedGroupNotificationRequestDeps {
  readonly externalOnly: boolean;
  readonly sharedThreads?: SharedThreadBridge | undefined;
  readonly clearStickyReply: (
    threadId: string,
    options: { issuedAtMs?: number; steerActiveTurn?: boolean; turnId?: string },
  ) => void;
  readonly markTurnInterrupted: (
    threadId: string,
    turnId: string | undefined,
    options?: { issuedAtMs?: number },
  ) => void;
  readonly writeJson: (message: JsonObject) => Promise<void>;
}

/** Handles forwarded group direct-input and turn-interrupted notifications on the shared Host. */
export async function handleSharedGroupNotificationRequest(
  request: JsonRpcRequest,
  params: JsonObject,
  deps: SharedGroupNotificationRequestDeps,
): Promise<void> {
  if (!deps.externalOnly) {
    await deps.writeJson(rpcError(request, -32601, "Not a shared Thread Host"));
    return;
  }
  if (typeof params.threadId !== "string" || params.threadId.length === 0) {
    await deps.writeJson(rpcError(request, -32602, "Invalid shared group notification"));
    return;
  }
  if (
    params.issuedAtMs !== undefined &&
    (typeof params.issuedAtMs !== "number" || !Number.isFinite(params.issuedAtMs))
  ) {
    await deps.writeJson(rpcError(request, -32602, "Invalid shared group notification"));
    return;
  }
  if (params.turnId !== undefined && typeof params.turnId !== "string") {
    await deps.writeJson(rpcError(request, -32602, "Invalid shared group notification"));
    return;
  }
  const issuedAtMs = typeof params.issuedAtMs === "number" ? params.issuedAtMs : undefined;
  const turnId = typeof params.turnId === "string" ? params.turnId : undefined;
  if (
    request.method === SHARED_GROUP_DIRECT_INPUT_METHOD &&
    params.steerActiveTurn !== undefined &&
    typeof params.steerActiveTurn !== "boolean"
  ) {
    await deps.writeJson(rpcError(request, -32602, "Invalid shared group notification"));
    return;
  }
  const shared = deps.sharedThreads;
  if (shared?.options.delegateCreates) {
    const outcome =
      request.method === SHARED_GROUP_DIRECT_INPUT_METHOD
        ? await shared.notifyGroupDirectInput(params.threadId, {
            ...(issuedAtMs !== undefined ? { issuedAtMs } : {}),
            ...(params.steerActiveTurn === true ? { steerActiveTurn: true } : {}),
            ...(turnId !== undefined ? { turnId } : {}),
          })
        : await shared.notifyGroupTurnInterrupted(
            params.threadId,
            turnId,
            issuedAtMs !== undefined ? { issuedAtMs } : undefined,
          );
    if (outcome.status === "unsupported") {
      await deps.writeJson(
        rpcError(request, -32601, "Method is unavailable on the shared Thread service"),
      );
      return;
    }
    if (outcome.status === "disconnected") {
      await deps.writeJson(rpcError(request, -32090, "Shared Thread Host is disconnected"));
      return;
    }
    if (outcome.status === "failed") {
      await deps.writeJson(rpcError(request, -32090, errorMessage(outcome.error)));
      return;
    }
    await deps.writeJson(rpcEnvelope(request, { result: {} }));
    return;
  }
  if (request.method === SHARED_GROUP_DIRECT_INPUT_METHOD) {
    deps.clearStickyReply(params.threadId, {
      ...(issuedAtMs !== undefined ? { issuedAtMs } : {}),
      ...(params.steerActiveTurn === true ? { steerActiveTurn: true } : {}),
      ...(turnId !== undefined ? { turnId } : {}),
    });
  } else {
    deps.markTurnInterrupted(
      params.threadId,
      turnId,
      issuedAtMs !== undefined ? { issuedAtMs } : undefined,
    );
  }
  await deps.writeJson(rpcEnvelope(request, { result: {} }));
}

export interface SharedHostNotificationDeps {
  readonly sharedSectionsChangedMethod: string;
  readonly hasSharedAccountInspections: boolean;
  readonly accountInspections: { invalidate(harnessId?: HarnessId): void };
  readonly memberHarnessInspector?: CachedMemberHarnessInspector | undefined;
  readonly clientEvents: ClientChannelEvents;
  readonly shouldForwardOfficial: (message: JsonObject) => boolean;
  readonly writeJson: (message: JsonObject) => Promise<void>;
  readonly diagnose: (error: unknown) => void;
}

/** Dispatch notifications broadcast from the shared Thread Host to a connected Desktop Host. */
export function handleSharedHostNotification(
  message: JsonObject,
  deps: SharedHostNotificationDeps,
): void {
  if (message.method === HARNESS_ACCOUNTS_CHANGED_METHOD) {
    if (deps.hasSharedAccountInspections) return;
    const params = message.params;
    const harnessId =
      params &&
      typeof params === "object" &&
      "harnessId" in params &&
      typeof (params as { harnessId?: unknown }).harnessId === "string"
        ? (params as { harnessId: HarnessId }).harnessId
        : undefined;
    deps.accountInspections.invalidate(harnessId);
    deps.clientEvents.harnessAccountsChanged(harnessId);
    void deps.writeJson(message).catch(deps.diagnose);
    return;
  }
  if (message.method === HARNESS_INSPECTION_CHANGED_METHOD) {
    const parsed = harnessInspectionChangedParamsSchema.safeParse(message.params);
    if (parsed.success && parsed.data.directoryChanged) {
      deps.memberHarnessInspector?.invalidate(parsed.data.harnessId);
      deps.clientEvents.harnessInspectionChanged(parsed.data.harnessId, true);
    }
  }
  if (message.method === deps.sharedSectionsChangedMethod) {
    deps.clientEvents.sectionsChanged();
    return;
  }
  if (message.method === GROUPS_CHANGED_EVENT) {
    const roomId =
      message.params &&
      typeof message.params === "object" &&
      "roomId" in message.params &&
      typeof (message.params as { roomId?: unknown }).roomId === "string"
        ? (message.params as { roomId: string }).roomId
        : undefined;
    deps.clientEvents.groupsChanged(roomId);
    void deps.writeJson(message).catch(deps.diagnose);
    return;
  }
  if (message.method === SCHEDULES_CHANGED_EVENT) {
    const scheduleId =
      message.params &&
      typeof message.params === "object" &&
      "scheduleId" in message.params &&
      typeof (message.params as { scheduleId?: unknown }).scheduleId === "string"
        ? (message.params as { scheduleId: string }).scheduleId
        : undefined;
    deps.clientEvents.schedulesChanged(scheduleId);
    void deps.writeJson(message).catch(deps.diagnose);
    return;
  }
  if (message.method === ROLES_CHANGED_EVENT) {
    deps.clientEvents.rolesChanged();
    void deps.writeJson(message).catch(deps.diagnose);
    return;
  }
  if (!deps.shouldForwardOfficial(message)) return;
  void deps.writeJson(message).catch(deps.diagnose);
}
