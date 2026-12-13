/**
 * Helpers for starting a new conversation bound to a Group Chat and
 * idempotently attaching/retrying the bound Thread on `codexhost/session-bound`.
 */
import { hostThreadIdSchema, type GroupRoom } from "@codexhost/shared-contracts";
import type {
  WorkspaceId,
  WorkspaceSnapshot,
} from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { normalizeWorkspacePathKey } from "@deepseek-ai/dsh-util-workspace-path";
import { GroupRequestError, groupsApi } from "./api.ts";
import { isRemoteGroupPeerOffline } from "./derive.ts";
import type { GroupStoreCore } from "./store-core.ts";

export type StartGroupConversationTarget =
  | { readonly kind: "remote-offline"; readonly hostName: string }
  | { readonly kind: "workspace"; readonly workspaceId: WorkspaceId }
  | { readonly kind: "projectless" }
  | { readonly kind: "choose-workspace" };

/**
 * Resolve how starting a new conversation inside `room` should pick its Workspace.
 * Never silently falls back to an unrelated active or recent Workspace when a project
 * room's `defaultCwd` is not registered on its owning host.
 */
export function resolveStartGroupConversationTarget(
  room: GroupRoom,
  workspaces: Pick<WorkspaceSnapshot, "items" | "canStartProjectless">,
): StartGroupConversationTarget {
  if (room.remote !== undefined) {
    if (isRemoteGroupPeerOffline(room, workspaces)) {
      return { kind: "remote-offline", hostName: room.remote.displayName };
    }
    const targetCwd =
      room.projectlessWorkspace === undefined ? normalizeWorkspacePathKey(room.defaultCwd) : null;
    if (targetCwd !== null) {
      const matched = workspaces.items.find(
        (item) =>
          item.remote?.hostId === room.remote!.hostId &&
          item.remote.fallback !== true &&
          normalizeWorkspacePathKey(item.path) === targetCwd,
      );
      if (matched !== undefined) {
        return { kind: "workspace", workspaceId: matched.workspaceId };
      }
    }
    return { kind: "choose-workspace" };
  }

  if (room.projectlessWorkspace !== undefined) {
    return workspaces.canStartProjectless === true
      ? { kind: "projectless" }
      : { kind: "choose-workspace" };
  }

  const targetCwd = normalizeWorkspacePathKey(room.defaultCwd);
  if (targetCwd !== null) {
    const matched = workspaces.items.find(
      (item) =>
        !item.remote &&
        !String(item.workspaceId).startsWith("web-remote:") &&
        normalizeWorkspacePathKey(item.path) === targetCwd,
    );
    if (matched !== undefined) {
      return { kind: "workspace", workspaceId: matched.workspaceId };
    }
  }
  return { kind: "choose-workspace" };
}

export type JoinBoundThreadOutcome =
  | { readonly status: "joined"; readonly room: GroupRoom }
  | { readonly status: "already-member"; readonly room: GroupRoom }
  | { readonly status: "not-found" }
  | { readonly status: "failed"; readonly errorMessage: string }
  | { readonly status: "in-flight" };

export interface JoinBoundThreadOptions {
  readonly isRetry?: boolean | undefined;
  readonly silentToast?: boolean | undefined;
  readonly t: TranslateNS<"codexhostGroups">;
  readonly onJoined?: ((roomId: string, threadId: string) => void) | undefined;
  readonly fetchRoom?: ((roomId: string) => Promise<GroupRoom | null>) | undefined;
}

const inFlightAutoJoins = new Set<string>();

function isActiveRoomMember(room: GroupRoom, threadId: string): boolean {
  return room.members.some((member) => member.status !== "removed" && member.threadId === threadId);
}

function isNotFoundError(err: unknown): boolean {
  return err instanceof GroupRequestError && err.code === "groups/not-found";
}

function isAlreadyMemberError(err: unknown): boolean {
  return err instanceof Error && /already a member/i.test(err.message);
}

function shouldVerifyAfterError(err: unknown): boolean {
  if (isAlreadyMemberError(err)) return true;
  if (err instanceof GroupRequestError) {
    return err.code === "timeout" || err.code === "http" || err.code === "groups/invalid";
  }
  return true;
}

function errorMessageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Idempotently attach a freshly bound Thread (`codexhost/session-bound`) to its originating
 * Group Chat. Preserves failure state in `store.failedDraftJoins` for inline retry and
 * reconnect recovery, and checks authoritative server membership before retrying.
 */
export async function joinBoundThreadToGroup(
  store: GroupStoreCore,
  roomId: string,
  threadId: string,
  options: JoinBoundThreadOptions,
): Promise<JoinBoundThreadOutcome> {
  const flightKey = `${roomId}\0${threadId}`;
  if (inFlightAutoJoins.has(flightKey)) {
    return { status: "in-flight" };
  }
  const snap = store.store.getSnapshot();
  if (snap.failedDraftJoins[threadId]?.retrying === true) {
    return { status: "in-flight" };
  }

  const fallbackTitle =
    snap.rooms.find((room) => room.roomId === roomId)?.title ??
    snap.failedDraftJoins[threadId]?.roomTitle ??
    "";
  const fetchRoom =
    options.fetchRoom ??
    (async (id: string) => {
      const result = await groupsApi.get({ roomId: id, limit: 1 });
      return result.room;
    });

  const completeJoined = (room: GroupRoom, alreadyMember: boolean): JoinBoundThreadOutcome => {
    store.clearFailedDraftJoin(threadId);
    options.onJoined?.(roomId, threadId);
    store.showNotice(options.t("newConversation.joined", { title: room.title || fallbackTitle }));
    return { status: alreadyMember ? "already-member" : "joined", room };
  };

  const completeNotFound = (): JoinBoundThreadOutcome => {
    store.clearFailedDraftJoin(threadId);
    if (!options.silentToast) {
      store.showNotice(options.t("newConversation.roomNotFound"));
    }
    return { status: "not-found" };
  };

  const recordFailure = (errorMessage: string): JoinBoundThreadOutcome => {
    store.setFailedDraftJoin({
      threadId,
      roomId,
      roomTitle: fallbackTitle,
      errorMessage,
      retrying: false,
    });
    if (!options.silentToast) {
      store.showNotice(options.t("newConversation.failed", { message: errorMessage }));
    }
    return { status: "failed", errorMessage };
  };

  // Fast path: already recorded in local store as a non-removed member.
  const localRoom = snap.rooms.find((room) => room.roomId === roomId);
  if (localRoom !== undefined && isActiveRoomMember(localRoom, threadId)) {
    return completeJoined(localRoom, true);
  }

  inFlightAutoJoins.add(flightKey);
  if (options.isRetry) {
    store.setFailedDraftJoinRetrying(threadId, true);
  }
  try {
    // On retries, check authoritative room membership first so a timed-out first call never duplicates.
    if (options.isRetry) {
      try {
        const serverRoom = await fetchRoom(roomId);
        if (serverRoom === null) {
          return completeNotFound();
        }
        store.syncRoomSnapshot(serverRoom);
        if (isActiveRoomMember(serverRoom, threadId)) {
          return completeJoined(serverRoom, true);
        }
      } catch (err: unknown) {
        if (isNotFoundError(err)) {
          return completeNotFound();
        }
        return recordFailure(errorMessageOf(err));
      }
    }

    try {
      const updatedRoom = await store.addMember({
        roomId,
        member: {
          kind: "existing",
          threadId: hostThreadIdSchema.parse(threadId),
          includeRecentHistory: true,
        },
      });
      return completeJoined(updatedRoom, false);
    } catch (err: unknown) {
      if (isNotFoundError(err)) {
        return completeNotFound();
      }
      if (shouldVerifyAfterError(err)) {
        try {
          const verifiedRoom = await fetchRoom(roomId);
          if (verifiedRoom === null) {
            return completeNotFound();
          }
          store.syncRoomSnapshot(verifiedRoom);
          if (isActiveRoomMember(verifiedRoom, threadId)) {
            return completeJoined(verifiedRoom, true);
          }
        } catch (verifyErr: unknown) {
          if (isNotFoundError(verifyErr)) {
            return completeNotFound();
          }
        }
      }
      return recordFailure(errorMessageOf(err));
    }
  } finally {
    inFlightAutoJoins.delete(flightKey);
    if (store.store.getSnapshot().failedDraftJoins[threadId]?.retrying === true) {
      store.setFailedDraftJoinRetrying(threadId, false);
    }
  }
}

/** Re-attempt any pending failed auto-joins idempotently (e.g. after WebSocket reconnect). */
export async function retryFailedDraftJoins(
  store: GroupStoreCore,
  options: Omit<JoinBoundThreadOptions, "isRetry" | "silentToast">,
): Promise<void> {
  const entries = Object.values(store.store.getSnapshot().failedDraftJoins);
  for (const entry of entries) {
    if (entry.retrying) continue;
    await joinBoundThreadToGroup(store, entry.roomId, entry.threadId, {
      ...options,
      isRetry: true,
      silentToast: true,
    });
  }
}
