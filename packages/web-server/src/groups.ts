import {
  GROUPS_ADD_MEMBER_METHOD,
  GROUPS_CANCEL_WAKE_METHOD,
  GROUPS_STEER_WAKE_METHOD,
  GROUPS_CHANGED_EVENT,
  GROUPS_CREATE_METHOD,
  GROUPS_DELETE_METHOD,
  GROUPS_GET_METHOD,
  GROUPS_INSPECT_CWD_METHOD,
  GROUPS_INSPECT_MEMBER_CONFIG_METHOD,
  GROUPS_INSPECT_USAGE_METHOD,
  GROUPS_COMPACT_MEMBER_METHOD,
  GROUPS_LIST_INTERACTIONS_METHOD,
  GROUPS_LIST_METHOD,
  GROUPS_POST_MESSAGE_METHOD,
  GROUPS_READ_MEMORY_METHOD,
  GROUPS_READ_MESSAGES_METHOD,
  GROUPS_REBIND_MEMBER_METHOD,
  GROUPS_REMOVE_MEMBER_METHOD,
  GROUPS_RESET_MEMBER_METHOD,
  GROUPS_RESET_MEMBERS_METHOD,
  GROUPS_RESPOND_INTERACTION_METHOD,
  GROUPS_SCHEDULES_CREATE_METHOD,
  GROUPS_SCHEDULES_DELETE_METHOD,
  GROUPS_SCHEDULES_LIST_METHOD,
  GROUPS_SCHEDULES_LOGS_METHOD,
  GROUPS_SCHEDULES_RUN_METHOD,
  GROUPS_SCHEDULES_UPDATE_METHOD,
  GROUPS_STOP_METHOD,
  GROUPS_UPDATE_MEMBER_CONFIG_METHOD,
  GROUPS_UPDATE_MEMBER_METHOD,
  GROUPS_UPDATE_MEMORY_METHOD,
  GROUPS_UPDATE_METHOD,
  groupsAddMemberParamsSchema,
  groupsAddMemberResultSchema,
  groupsCancelWakeParamsSchema,
  groupsCancelWakeResultSchema,
  groupsSteerWakeParamsSchema,
  groupsSteerWakeResultSchema,
  groupsCreateParamsSchema,
  groupsCreateResultSchema,
  groupsDeleteParamsSchema,
  groupsDeleteResultSchema,
  groupsGetParamsSchema,
  groupsGetResultSchema,
  groupsInspectCwdParamsSchema,
  groupsInspectCwdResultSchema,
  groupsInspectMemberConfigParamsSchema,
  groupsInspectMemberConfigResultSchema,
  groupsInspectUsageParamsSchema,
  groupsInspectUsageResultSchema,
  groupsCompactMemberParamsSchema,
  groupsCompactMemberResultSchema,
  groupsListInteractionsParamsSchema,
  groupsListInteractionsResultSchema,
  groupsListParamsSchema,
  groupsListResultSchema,
  groupsPostMessageParamsSchema,
  groupsPostMessageResultSchema,
  groupsReadMemoryParamsSchema,
  groupsReadMemoryResultSchema,
  groupsReadMessagesParamsSchema,
  groupsReadMessagesResultSchema,
  groupsRebindMemberParamsSchema,
  groupsRebindMemberResultSchema,
  groupsRemoveMemberParamsSchema,
  groupsRemoveMemberResultSchema,
  groupsResetMemberParamsSchema,
  groupsResetMemberResultSchema,
  groupsResetMembersParamsSchema,
  groupsResetMembersResultSchema,
  groupsRespondInteractionParamsSchema,
  groupsRespondInteractionResultSchema,
  groupsSchedulesCreateParamsSchema,
  groupsSchedulesCreateResultSchema,
  groupsSchedulesDeleteParamsSchema,
  groupsSchedulesDeleteResultSchema,
  groupsSchedulesListParamsSchema,
  groupsSchedulesListResultSchema,
  groupsSchedulesLogsParamsSchema,
  groupsSchedulesLogsResultSchema,
  groupsSchedulesRunParamsSchema,
  groupsSchedulesRunResultSchema,
  groupsSchedulesUpdateParamsSchema,
  groupsSchedulesUpdateResultSchema,
  groupsStopParamsSchema,
  groupsStopResultSchema,
  groupsUpdateMemberConfigParamsSchema,
  groupsUpdateMemberConfigResultSchema,
  groupsUpdateMemberParamsSchema,
  groupsUpdateMemberResultSchema,
  groupsUpdateMemoryParamsSchema,
  groupsUpdateMemoryResultSchema,
  groupsUpdateParamsSchema,
  groupsUpdateResultSchema,
  harnessCommandCatalogSchema,
  harnessConfigurationStateSchema,
  harnessInspectionSchema,
  hostThreadIdSchema,
  remotePeerHostIdSchema,
  sameHarnessModelRef,
  threadCommandExecuteResultSchema,
  threadInspectionSchema,
  threadUsageInspectionSchema,
  type GroupCreateMemberInput,
  type GroupMember,
  type GroupMemberConfigSnapshot,
  type GroupMemberUsageSnapshot,
  type GroupMemberRemoteHost,
  type GroupMessage,
  type GroupRoom,
  type GroupsResetMemberResult,
  type GroupsResetMembersResult,
  type HarnessConfigurationState,
  type HarnessInspection,
  type HarnessModelRef,
  type RemotePeerHostId,
} from "@codexhost/shared-contracts";
import type { z } from "zod";
import type { ChHostClient } from "./ch-host-client.ts";
import { REMOTE_GROUPS_LIST_TIMEOUT_MS } from "./peer-host-client.ts";
import { remoteSessionId, remoteSessionIdentity } from "./remote-sessions.ts";
import { RpcError, type EventHub, type RpcRegistry } from "./transport.ts";

export { REMOTE_GROUPS_LIST_TIMEOUT_MS };

const REMOTE_GROUP_PREFIX = "remote:";

export type GroupHostClient = Pick<ChHostClient, "request"> & {
  readonly realtime?: Pick<NonNullable<ChHostClient["realtime"]>, "subscribe"> | undefined;
};

export interface RemoteGroupPeer {
  readonly hostId: string;
  readonly displayName: string;
  readonly state: string;
  readonly color?: string | undefined;
  readonly online: boolean;
  readonly attachments?: boolean | undefined;
  readonly filePreview?: boolean | undefined;
  readonly memberSidebarVisibility?: boolean | undefined;
  readonly sharedMemory?: boolean | undefined;
  readonly leaderMode?: boolean | undefined;
  readonly sharedMemoryMaxBytes?: boolean | undefined;
  readonly roomAvatar?: boolean | undefined;
  readonly host: GroupHostClient;
}

export interface RemoteGroupPeerSource {
  peers(): readonly RemoteGroupPeer[];
  peer(hostId: string): RemoteGroupPeer | undefined;
  memberHost?(hostId: string): GroupMemberRemoteHost | undefined;
  subscribe?(listener: (event: { hostId: string; roomId?: string }) => void): () => void;
}

export function remoteGroupRoomId(hostId: string, roomId: string): string {
  return REMOTE_GROUP_PREFIX + Buffer.from(JSON.stringify([hostId, roomId])).toString("base64url");
}

export function remoteGroupRoomIdentity(
  id: string,
): { readonly hostId: string; readonly roomId: string } | undefined {
  if (!id.startsWith(REMOTE_GROUP_PREFIX)) return undefined;
  try {
    const value: unknown = JSON.parse(
      Buffer.from(id.slice(REMOTE_GROUP_PREFIX.length), "base64url").toString("utf8"),
    );
    if (
      Array.isArray(value) &&
      value.length === 2 &&
      value.every((item) => typeof item === "string" && item.length > 0) &&
      value[0] !== "local" &&
      value[0] !== "durable" &&
      remoteGroupRoomId(value[0], value[1]) === id
    ) {
      return { hostId: value[0], roomId: value[1] };
    }
  } catch {
    /* Reserved malformed identities never fall through to the local owner. */
  }
  throw new RpcError("remote/identity-invalid", "Invalid remote Group Chat identity");
}

function projectRemoteOwnedThreadId(
  roomHostId: string,
  memberHostId: string | undefined,
  rawThreadId: string,
) {
  // When remote Host B hosts a mixed room with a member on B's peer C, namespace
  // `(memberHostId, rawThreadId)` inside B's projection so B's local thread `t`
  // and C's thread `t` never collide on Viewer A, without treating B's peer ID as A's.
  const scopedRaw =
    memberHostId !== undefined && memberHostId !== roomHostId
      ? `${memberHostId}\0${rawThreadId}`
      : rawThreadId;
  return hostThreadIdSchema.parse(remoteSessionId(roomHostId, scopedRaw));
}

function projectRemoteMember(hostId: string, member: GroupMember): GroupMember {
  return {
    ...member,
    threadId: projectRemoteOwnedThreadId(hostId, member.hostId, member.threadId),
    formerThreadIds: (member.formerThreadIds ?? []).map((id) =>
      projectRemoteOwnedThreadId(hostId, member.hostId, id),
    ),
  };
}

function projectRemoteRoom(peer: RemoteGroupPeer, room: GroupRoom): GroupRoom {
  return {
    ...room,
    roomId: remoteGroupRoomId(peer.hostId, room.roomId),
    members: room.members.map((member) => projectRemoteMember(peer.hostId, member)),
    remote: {
      hostId: peer.hostId,
      displayName: peer.displayName,
      state: peer.state,
      ...(peer.color !== undefined ? { color: peer.color } : {}),
      ...(peer.attachments === true ? { attachments: true } : {}),
      ...(peer.filePreview === true ? { filePreview: true } : {}),
      ...(peer.memberSidebarVisibility === true ? { memberSidebarVisibility: true } : {}),
      ...(peer.sharedMemory === true ? { sharedMemory: true } : {}),
      ...(peer.leaderMode === true ? { leaderMode: true } : {}),
      ...(peer.sharedMemoryMaxBytes === true ? { sharedMemoryMaxBytes: true } : {}),
      ...(peer.roomAvatar === true ? { roomAvatar: true } : {}),
    },
  };
}

function projectRemoteMessage(hostId: string, message: GroupMessage): GroupMessage {
  return {
    ...message,
    roomId: remoteGroupRoomId(hostId, message.roomId),
    ...(message.senderThreadId !== undefined
      ? {
          senderThreadId: projectRemoteOwnedThreadId(
            hostId,
            message.senderHostId,
            message.senderThreadId,
          ),
        }
      : {}),
  };
}

function projectRemoteMemberConfigSnapshot(
  hostId: string,
  snapshot: GroupMemberConfigSnapshot,
  remote?: GroupMemberRemoteHost,
): GroupMemberConfigSnapshot {
  return {
    ...snapshot,
    threadId: projectRemoteOwnedThreadId(hostId, snapshot.hostId, snapshot.threadId),
    ...(remote !== undefined ? { remote } : {}),
  };
}

function projectRemoteMemberUsageSnapshot(
  hostId: string,
  snapshot: GroupMemberUsageSnapshot,
  remote?: GroupMemberRemoteHost,
): GroupMemberUsageSnapshot {
  return {
    ...snapshot,
    threadId: projectRemoteOwnedThreadId(hostId, snapshot.hostId, snapshot.threadId),
    ...(remote !== undefined ? { remote } : {}),
  };
}

function parseRemoteThreadLink(
  raw: string,
): { readonly hostId: string; readonly threadId: string } | undefined {
  if (!raw.startsWith("thread://")) return undefined;
  try {
    const parsed = new URL(raw);
    const threadId = decodeURIComponent(
      `${parsed.hostname}${parsed.pathname}`.replace(/^\/+/u, ""),
    ).trim();
    const hostId = parsed.searchParams.get("hostId")?.trim() ?? "";
    if (!threadId || !hostId || hostId === "local") return undefined;
    return { hostId, threadId };
  } catch {
    return undefined;
  }
}

function mergeMemberConfigurationState(
  base: HarnessConfigurationState,
  next: HarnessConfigurationState,
): HarnessConfigurationState {
  const availableThinkingOptions =
    next.availableThinkingOptions ??
    (next.effectiveModel !== undefined && base.effectiveModel !== undefined
      ? undefined
      : base.availableThinkingOptions);
  const effectiveThinkingOptionId =
    next.effectiveThinkingOptionId ??
    (availableThinkingOptions === undefined ||
    (base.effectiveThinkingOptionId !== undefined &&
      availableThinkingOptions.some(({ id }) => id === base.effectiveThinkingOptionId))
      ? base.effectiveThinkingOptionId
      : undefined);
  return harnessConfigurationStateSchema.parse({
    ...((next.effectiveModel ?? base.effectiveModel)
      ? { effectiveModel: next.effectiveModel ?? base.effectiveModel }
      : {}),
    ...((next.resolvedModelLabel ?? base.resolvedModelLabel)
      ? { resolvedModelLabel: next.resolvedModelLabel ?? base.resolvedModelLabel }
      : {}),
    ...(effectiveThinkingOptionId ? { effectiveThinkingOptionId } : {}),
    ...(availableThinkingOptions ? { availableThinkingOptions } : {}),
    ...((next.effectivePermissionModeId ?? base.effectivePermissionModeId)
      ? {
          effectivePermissionModeId:
            next.effectivePermissionModeId ?? base.effectivePermissionModeId,
        }
      : {}),
  });
}

function roomUpdatedAtMs(room: GroupRoom): number {
  const parsed = Date.parse(room.updatedAt);
  return Number.isFinite(parsed) ? parsed : 0;
}

function isUnsupportedGroupMethodError(error: unknown): boolean {
  if (typeof error === "object" && error !== null) {
    const record = error as { code?: unknown; details?: unknown };
    const code = record.code;
    if (
      code === -32601 ||
      code === "rpc/method-not-found" ||
      code === "gateway/not-found" ||
      code === "host/method-unavailable"
    ) {
      return true;
    }
    if (typeof record.details === "object" && record.details !== null) {
      const details = record.details as { hostCode?: unknown; code?: unknown };
      if (
        details.hostCode === -32601 ||
        details.hostCode === "gateway/not-found" ||
        details.code === "gateway/not-found" ||
        details.code === "rpc/method-not-found"
      ) {
        return true;
      }
    }
  }
  const message = error instanceof Error ? error.message : String(error);
  return /unknown group room method|method is not available|method not found|no handler for/iu.test(
    message,
  );
}

function isLegacyReplyWakeRejectedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  let isInvalidParams = false;
  if (typeof error === "object" && error !== null) {
    const record = error as { code?: unknown; details?: unknown };
    if (record.code === -32602 || record.code === "-32602") {
      isInvalidParams = true;
    } else if (typeof record.details === "object" && record.details !== null) {
      const details = record.details as { hostCode?: unknown };
      if (details.hostCode === -32602 || details.hostCode === "-32602") {
        isInvalidParams = true;
      }
    }
  }
  return isInvalidParams && /replyWake|unrecognized key|invalid group/iu.test(message);
}

/**
 * Session reset is a newer group method: an outdated Peer or local Host answers with a raw
 * method-not-found. Replace that with the same actionable upgrade hint the other new group
 * capabilities use, and pass every other failure through untouched.
 */
function unsupportedResetError(error: unknown, peer: RemoteGroupPeer | undefined): unknown {
  if (!isUnsupportedGroupMethodError(error)) return error;
  return new RpcError(
    "groups/unsupported",
    peer === undefined
      ? "This Host version does not support resetting group member sessions; update codexhost and try again."
      : `Remote peer “${peer.displayName}” does not support resetting group member sessions; update the remote host.`,
  );
}

export interface WebGroupsOptions {
  readonly remoteListTimeoutMs?: number;
  readonly reconcileMemberInteractions?:
    | ((target: { readonly hostId?: string | undefined; readonly threadId: string }) => void)
    | undefined;
}

export interface WebGroupsSidebarVisibility {
  readonly hiddenIds: ReadonlySet<string>;
  readonly visibleIds: ReadonlySet<string>;
}

/** Multi-Harness Group Chat aggregator across the local shared Host and connected remote Peers. */
export class WebGroups {
  private readonly unsubscribe: (() => void) | undefined;
  private readonly unsubscribeRemote: (() => void) | undefined;
  private readonly remoteListTimeoutMs: number;
  private readonly reconcileMemberInteractions:
    | ((target: { readonly hostId?: string | undefined; readonly threadId: string }) => void)
    | undefined;
  private readonly realtimeSeqByRoom = new Map<string, number>();
  private readonly remoteRoomsCache = new Map<string, readonly GroupRoom[]>();
  private readonly roomVisibilityCache = new Map<
    string,
    { readonly hidden: ReadonlySet<string>; readonly visible: ReadonlySet<string> }
  >();
  private realtimeGlobalSeq = 0;
  private localVisibilityHydrated = false;
  private hydratingLocalVisibility: Promise<void> | undefined;
  private closed = false;

  constructor(
    private readonly host: GroupHostClient,
    private readonly events: Pick<EventHub, "emit">,
    private readonly remotePeers?: RemoteGroupPeerSource,
    options?: WebGroupsOptions,
  ) {
    this.remoteListTimeoutMs = options?.remoteListTimeoutMs ?? REMOTE_GROUPS_LIST_TIMEOUT_MS;
    this.reconcileMemberInteractions = options?.reconcileMemberInteractions;
    this.unsubscribe = host.realtime?.subscribe((event) => {
      if (this.closed) return;
      if (event.type === "groups-changed") {
        this.localVisibilityHydrated = false;
        this.recordRealtimeChange(event.roomId);
        this.emitChanged(event.roomId);
      } else if (event.type === "hello") {
        this.localVisibilityHydrated = false;
        this.recordRealtimeChange();
        this.emitChanged();
      }
    });
    this.unsubscribeRemote = remotePeers?.subscribe?.((event) => {
      if (this.closed) return;
      const projectedRoomId =
        event.roomId !== undefined ? remoteGroupRoomId(event.hostId, event.roomId) : undefined;
      this.recordRealtimeChange(projectedRoomId);
      this.emitChanged(projectedRoomId);
    });
  }

  private recordRealtimeChange(roomId?: string): void {
    const seq = ++this.realtimeGlobalSeq;
    if (roomId === undefined) return;
    this.realtimeSeqByRoom.delete(roomId);
    this.realtimeSeqByRoom.set(roomId, seq);
    while (this.realtimeSeqByRoom.size > 256) {
      const oldest = this.realtimeSeqByRoom.keys().next().value;
      if (oldest === undefined) break;
      this.realtimeSeqByRoom.delete(oldest);
    }
  }

  private captureRealtimeWatermark(roomId?: string): number {
    if (roomId === undefined) return this.realtimeGlobalSeq;
    return this.realtimeSeqByRoom.get(roomId) ?? 0;
  }

  private emitChangedAfterWrite(
    roomId: string,
    watermark: number,
    hasRealtimeChannel: boolean,
  ): void {
    if (hasRealtimeChannel && (this.realtimeSeqByRoom.get(roomId) ?? 0) > watermark) {
      return;
    }
    this.emitChanged(roomId);
  }

  private emitChanged(roomId?: string): void {
    if (roomId) this.events.emit(GROUPS_CHANGED_EVENT, { roomId });
    else this.events.emit(GROUPS_CHANGED_EVENT);
  }

  private recordRoomVisibility(room: GroupRoom): void {
    const hidden = new Set<string>();
    const visible = new Set<string>();
    for (const member of room.members) {
      if (member.status === "removed") continue;
      if (member.showInSidebar === false) hidden.add(member.threadId);
      else visible.add(member.threadId);
    }
    this.roomVisibilityCache.set(room.roomId, { hidden, visible });
  }

  private replaceScopeRoomVisibility(
    rooms: readonly GroupRoom[],
    predicate: (roomId: string) => boolean,
  ): void {
    for (const roomId of [...this.roomVisibilityCache.keys()]) {
      if (predicate(roomId)) this.roomVisibilityCache.delete(roomId);
    }
    for (const room of rooms) this.recordRoomVisibility(room);
  }

  /** Cached sidebar member visibility across local and remote group rooms. */
  sidebarVisibility(): WebGroupsSidebarVisibility {
    const hiddenIds = new Set<string>();
    const visibleIds = new Set<string>();
    for (const entry of this.roomVisibilityCache.values()) {
      for (const id of entry.visible) visibleIds.add(id);
      for (const id of entry.hidden) hiddenIds.add(id);
    }
    for (const id of visibleIds) hiddenIds.delete(id);
    return { hiddenIds, visibleIds };
  }

  /**
   * Ensure local group member visibility has been populated from the shared Host at least
   * once after startup (or after a `groups-changed` / `hello` invalidation) so cold searches
   * cannot leak hidden group member conversations before `groups/list` is called by a client.
   */
  async ensureSidebarVisibility(): Promise<WebGroupsSidebarVisibility> {
    if (!this.localVisibilityHydrated && !this.closed) {
      if (this.hydratingLocalVisibility === undefined) {
        this.hydratingLocalVisibility = (async () => {
          try {
            const localResult = groupsListResultSchema.parse(
              await this.host.request(GROUPS_LIST_METHOD, {}),
            );
            if (this.closed) return;
            const projectedLocalRooms = localResult.rooms.map((room) =>
              this.projectLocalMixedRoom(room),
            );
            this.replaceScopeRoomVisibility(
              projectedLocalRooms,
              (roomId) => !roomId.startsWith(REMOTE_GROUP_PREFIX),
            );
            this.localVisibilityHydrated = true;
          } catch (error) {
            if (isUnsupportedGroupMethodError(error)) {
              this.localVisibilityHydrated = true;
            }
          } finally {
            this.hydratingLocalVisibility = undefined;
          }
        })();
      }
      await this.hydratingLocalVisibility;
    }
    return this.sidebarVisibility();
  }

  private resolveMemberHostMeta(hostId: RemotePeerHostId): GroupMemberRemoteHost {
    const direct = this.remotePeers?.memberHost?.(hostId);
    if (direct !== undefined) return direct;
    const peer = this.remotePeers?.peer(hostId);
    if (peer !== undefined) {
      return {
        hostId,
        displayName: peer.displayName,
        state: peer.state,
        ...(peer.color !== undefined ? { color: peer.color } : {}),
        online: peer.online,
        ...(peer.attachments === true ? { attachments: true } : {}),
        ...(peer.filePreview === true ? { filePreview: true } : {}),
      };
    }
    return {
      hostId,
      displayName: hostId,
      state: "offline",
      online: false,
    };
  }

  private projectLocalMixedMember(member: GroupMember): GroupMember {
    if (member.hostId === undefined) return member;
    return {
      ...member,
      threadId: hostThreadIdSchema.parse(remoteSessionId(member.hostId, member.threadId)),
      ...(member.formerThreadIds !== undefined
        ? {
            formerThreadIds: member.formerThreadIds.map((id) =>
              hostThreadIdSchema.parse(remoteSessionId(member.hostId!, id)),
            ),
          }
        : {}),
      remote: this.resolveMemberHostMeta(member.hostId),
    };
  }

  private projectLocalMixedRoom(room: GroupRoom): GroupRoom {
    if (!room.members.some((member) => member.hostId !== undefined)) return room;
    return {
      ...room,
      members: room.members.map((member) => this.projectLocalMixedMember(member)),
    };
  }

  private projectLocalMixedMessage(message: GroupMessage): GroupMessage {
    if (message.senderHostId === undefined || message.senderThreadId === undefined) return message;
    return {
      ...message,
      senderThreadId: hostThreadIdSchema.parse(
        remoteSessionId(message.senderHostId, message.senderThreadId),
      ),
    };
  }

  private requireOnlineRemoteMemberPeer(hostId: string): RemotePeerHostId {
    const parsed = remotePeerHostIdSchema.safeParse(hostId);
    if (!parsed.success) {
      throw new RpcError(
        "groups/invalid",
        "Cross-host group chat only supports paired remote peers.",
      );
    }
    const peer = this.remotePeers?.peer(parsed.data);
    if (!peer || !peer.online) {
      throw new RpcError("remote/offline", "Remote peer is offline.");
    }
    return parsed.data;
  }

  private unwrapLocalMemberInput(input: GroupCreateMemberInput): GroupCreateMemberInput {
    if (input.kind === "existing") {
      const link = parseRemoteThreadLink(input.threadId);
      const identity = link ?? remoteSessionIdentity(input.threadId);
      if (identity !== undefined) {
        if (input.hostId !== undefined && input.hostId !== identity.hostId) {
          throw new RpcError(
            "groups/invalid",
            "Existing member hostId does not match the remote thread.",
          );
        }
        const hostId = this.requireOnlineRemoteMemberPeer(identity.hostId);
        return {
          ...input,
          hostId,
          threadId: hostThreadIdSchema.parse(identity.threadId),
        };
      }
      if (input.hostId !== undefined) {
        this.requireOnlineRemoteMemberPeer(input.hostId);
      }
      return input;
    }
    if (input.hostId !== undefined) {
      this.requireOnlineRemoteMemberPeer(input.hostId);
    }
    return input;
  }

  private unwrapLocalRebindTarget(
    threadId: z.infer<typeof hostThreadIdSchema>,
    hostId: RemotePeerHostId | undefined,
  ): {
    readonly threadId: z.infer<typeof hostThreadIdSchema>;
    readonly hostId?: RemotePeerHostId | undefined;
  } {
    const link = parseRemoteThreadLink(threadId);
    const identity = link ?? remoteSessionIdentity(threadId);
    if (identity !== undefined) {
      if (hostId !== undefined && hostId !== identity.hostId) {
        throw new RpcError(
          "groups/invalid",
          "Replacement member hostId does not match the remote thread.",
        );
      }
      const verifiedHostId = this.requireOnlineRemoteMemberPeer(identity.hostId);
      return {
        threadId: hostThreadIdSchema.parse(identity.threadId),
        hostId: verifiedHostId,
      };
    }
    if (hostId !== undefined) {
      this.requireOnlineRemoteMemberPeer(hostId);
      return { threadId, hostId };
    }
    return { threadId };
  }

  private resolveTarget(roomId: string): {
    readonly peer: RemoteGroupPeer | undefined;
    readonly nativeRoomId: string;
  } {
    const remote = remoteGroupRoomIdentity(roomId);
    if (remote === undefined) {
      return { peer: undefined, nativeRoomId: roomId };
    }
    const peer = this.remotePeers?.peer(remote.hostId);
    if (!peer || !peer.online) {
      throw new RpcError("remote/offline", "Remote peer is offline.");
    }
    return { peer, nativeRoomId: remote.roomId };
  }

  private async requestRemoteGroupsList(peer: RemoteGroupPeer): Promise<unknown> {
    const timeoutMs = this.remoteListTimeoutMs;
    const requestPromise = peer.host.request(GROUPS_LIST_METHOD, {}, timeoutMs);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new RpcError("remote/timeout", "Remote peer groups list timed out."));
      }, timeoutMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([requestPromise, timeoutPromise]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      // Suppress late rejections if the underlying transport rejects after our race timed out.
      void requestPromise.catch(() => undefined);
    }
  }

  register(rpc: RpcRegistry): void {
    const parseOrThrow = <P extends z.ZodType>(schema: P, args: unknown): z.infer<P> => {
      const parsed = schema.safeParse(args);
      if (!parsed.success) throw new RpcError("groups/invalid", "Invalid Group Chat request.");
      return parsed.data;
    };

    rpc.register(GROUPS_LIST_METHOD, async (args) => {
      parseOrThrow(groupsListParamsSchema, args);
      const localResult = groupsListResultSchema.parse(
        await this.host.request(GROUPS_LIST_METHOD, {}),
      );
      const projectedLocalRooms = localResult.rooms.map((room) => this.projectLocalMixedRoom(room));
      this.replaceScopeRoomVisibility(
        projectedLocalRooms,
        (roomId) => !roomId.startsWith(REMOTE_GROUP_PREFIX),
      );
      this.localVisibilityHydrated = true;
      const onlinePeers = (this.remotePeers?.peers() ?? []).filter((peer) => peer.online);
      const onlineHostIds = new Set(onlinePeers.map((peer) => peer.hostId));
      for (const hostId of [...this.remoteRoomsCache.keys()]) {
        if (!onlineHostIds.has(hostId)) {
          this.remoteRoomsCache.delete(hostId);
        }
      }
      for (const roomId of [...this.roomVisibilityCache.keys()]) {
        if (!roomId.startsWith(REMOTE_GROUP_PREFIX)) continue;
        const hostId = remoteGroupRoomIdentity(roomId)?.hostId;
        if (hostId === undefined || !onlineHostIds.has(hostId)) {
          this.roomVisibilityCache.delete(roomId);
        }
      }
      if (onlinePeers.length === 0) return { ...localResult, rooms: projectedLocalRooms };
      const failedHostIds: string[] = [];
      const remoteBatches = await Promise.all(
        onlinePeers.map(async (peer) => {
          try {
            const parsed = groupsListResultSchema.parse(await this.requestRemoteGroupsList(peer));
            const projected = parsed.rooms.map((room) => projectRemoteRoom(peer, room));
            this.remoteRoomsCache.set(peer.hostId, projected);
            this.replaceScopeRoomVisibility(
              projected,
              (roomId) =>
                roomId.startsWith(REMOTE_GROUP_PREFIX) &&
                remoteGroupRoomIdentity(roomId)?.hostId === peer.hostId,
            );
            return projected;
          } catch (error) {
            if (isUnsupportedGroupMethodError(error)) {
              this.remoteRoomsCache.delete(peer.hostId);
              this.replaceScopeRoomVisibility(
                [],
                (roomId) =>
                  roomId.startsWith(REMOTE_GROUP_PREFIX) &&
                  remoteGroupRoomIdentity(roomId)?.hostId === peer.hostId,
              );
              return [] as GroupRoom[];
            }
            failedHostIds.push(peer.hostId);
            return [...(this.remoteRoomsCache.get(peer.hostId) ?? [])];
          }
        }),
      );
      const rooms = [...projectedLocalRooms, ...remoteBatches.flat()].sort(
        (a, b) => roomUpdatedAtMs(b) - roomUpdatedAtMs(a),
      );
      return failedHostIds.length > 0 ? { rooms, failedHostIds } : { rooms };
    });

    rpc.register(GROUPS_GET_METHOD, async (args) => {
      const parsed = parseOrThrow(groupsGetParamsSchema, args);
      const { peer, nativeRoomId } = this.resolveTarget(parsed.roomId);
      const raw = await (peer?.host ?? this.host).request(GROUPS_GET_METHOD, {
        ...parsed,
        roomId: nativeRoomId,
      });
      const result = groupsGetResultSchema.parse(raw);
      if (peer === undefined) {
        const projectedRoom = result.room === null ? null : this.projectLocalMixedRoom(result.room);
        if (projectedRoom !== null) this.recordRoomVisibility(projectedRoom);
        else this.roomVisibilityCache.delete(parsed.roomId);
        if (result.room !== null && this.reconcileMemberInteractions) {
          for (const member of result.room.members) {
            if (member.status === "removed") continue;
            this.reconcileMemberInteractions({
              ...(member.hostId !== undefined ? { hostId: member.hostId } : {}),
              threadId: member.threadId,
            });
          }
        }
        return {
          room: projectedRoom,
          messages: result.messages.map((message) => this.projectLocalMixedMessage(message)),
          hasMore: result.hasMore,
        };
      }
      const projectedRoom = result.room === null ? null : projectRemoteRoom(peer, result.room);
      if (projectedRoom !== null) this.recordRoomVisibility(projectedRoom);
      else this.roomVisibilityCache.delete(parsed.roomId);
      if (result.room !== null && this.reconcileMemberInteractions) {
        for (const member of result.room.members) {
          if (member.status === "removed") continue;
          if (member.hostId === undefined || member.hostId === peer.hostId) {
            this.reconcileMemberInteractions({
              hostId: peer.hostId,
              threadId: member.threadId,
            });
          }
        }
      }
      return {
        room: projectedRoom,
        messages: result.messages.map((message) => projectRemoteMessage(peer.hostId, message)),
        hasMore: result.hasMore,
      };
    });

    rpc.register(GROUPS_CREATE_METHOD, async (args) => {
      const parsed = parseOrThrow(groupsCreateParamsSchema, args);
      const unwrapped = {
        ...parsed,
        members: parsed.members.map((member) => this.unwrapLocalMemberInput(member)),
      };
      const watermark = this.captureRealtimeWatermark();
      const value = groupsCreateResultSchema.parse(
        await this.host.request(GROUPS_CREATE_METHOD, unwrapped as Record<string, unknown>),
      );
      const projected = { room: this.projectLocalMixedRoom(value.room) };
      this.recordRoomVisibility(projected.room);
      this.emitChangedAfterWrite(projected.room.roomId, watermark, this.unsubscribe !== undefined);
      return projected;
    });

    rpc.register(GROUPS_UPDATE_METHOD, async (args) => {
      const parsed = parseOrThrow(groupsUpdateParamsSchema, args);
      const { peer, nativeRoomId } = this.resolveTarget(parsed.roomId);
      if (parsed.leaderMemberId !== undefined && peer !== undefined && peer.leaderMode !== true) {
        throw new RpcError(
          "groups/unsupported",
          "Remote peer does not support leader mode; update the remote host.",
        );
      }
      if (
        peer !== undefined &&
        parsed.memoryMaxBytes !== undefined &&
        peer.sharedMemoryMaxBytes !== true
      ) {
        throw new RpcError(
          "groups/unsupported",
          "Remote peer does not support configurable shared room memory limits; update the remote host.",
        );
      }
      if (peer !== undefined && parsed.avatar !== undefined && peer.roomAvatar !== true) {
        throw new RpcError(
          "groups/unsupported",
          "Remote peer does not support custom group avatars; update the remote host.",
        );
      }
      const watermark = this.captureRealtimeWatermark(parsed.roomId);
      const raw = await (peer?.host ?? this.host).request(GROUPS_UPDATE_METHOD, {
        ...parsed,
        roomId: nativeRoomId,
      });
      const result = groupsUpdateResultSchema.parse(raw);
      const projected =
        peer === undefined
          ? { room: this.projectLocalMixedRoom(result.room) }
          : { room: projectRemoteRoom(peer, result.room) };
      this.emitChangedAfterWrite(
        projected.room.roomId,
        watermark,
        peer === undefined ? this.unsubscribe !== undefined : this.unsubscribeRemote !== undefined,
      );
      return projected;
    });

    rpc.register(GROUPS_STOP_METHOD, async (args) => {
      const parsed = parseOrThrow(groupsStopParamsSchema, args);
      const { peer, nativeRoomId } = this.resolveTarget(parsed.roomId);
      const targetHost = peer?.host ?? this.host;
      const watermark = this.captureRealtimeWatermark(parsed.roomId);
      let result: z.infer<typeof groupsStopResultSchema>;
      try {
        const raw = await targetHost.request(GROUPS_STOP_METHOD, { roomId: nativeRoomId });
        result = groupsStopResultSchema.parse(raw);
      } catch (error) {
        if (!isUnsupportedGroupMethodError(error)) throw error;
        // Legacy hosts without `codexhost/groups/stop` fall back to pausing automatic relays.
        const fallback = groupsUpdateResultSchema.parse(
          await targetHost.request(GROUPS_UPDATE_METHOD, {
            roomId: nativeRoomId,
            relayPaused: true,
          }),
        );
        result = { room: fallback.room, clearedPendingMemberIds: [] };
      }
      const projected =
        peer === undefined
          ? {
              room: this.projectLocalMixedRoom(result.room),
              clearedPendingMemberIds: result.clearedPendingMemberIds,
            }
          : {
              room: projectRemoteRoom(peer, result.room),
              clearedPendingMemberIds: result.clearedPendingMemberIds,
            };
      this.emitChangedAfterWrite(
        projected.room.roomId,
        watermark,
        peer === undefined ? this.unsubscribe !== undefined : this.unsubscribeRemote !== undefined,
      );
      return projected;
    });

    rpc.register(GROUPS_STEER_WAKE_METHOD, async (args) => {
      const parsed = parseOrThrow(groupsSteerWakeParamsSchema, args);
      const { peer, nativeRoomId } = this.resolveTarget(parsed.roomId);
      const watermark = this.captureRealtimeWatermark(parsed.roomId);
      const raw = await (peer?.host ?? this.host).request(GROUPS_STEER_WAKE_METHOD, {
        ...parsed,
        roomId: nativeRoomId,
      });
      const { room, steered, status } = groupsSteerWakeResultSchema.parse(raw);
      this.emitChangedAfterWrite(
        parsed.roomId,
        watermark,
        peer === undefined ? this.unsubscribe !== undefined : this.unsubscribeRemote !== undefined,
      );
      return {
        room: peer ? projectRemoteRoom(peer, room) : this.projectLocalMixedRoom(room),
        steered,
        ...(status ? { status } : {}),
      };
    });

    rpc.register(GROUPS_CANCEL_WAKE_METHOD, async (args) => {
      const parsed = parseOrThrow(groupsCancelWakeParamsSchema, args);
      const { peer, nativeRoomId } = this.resolveTarget(parsed.roomId);
      const targetHost = peer?.host ?? this.host;
      const watermark = this.captureRealtimeWatermark(parsed.roomId);
      let result: z.infer<typeof groupsCancelWakeResultSchema>;
      try {
        const raw = await targetHost.request(GROUPS_CANCEL_WAKE_METHOD, {
          roomId: nativeRoomId,
          ...(parsed.memberId !== undefined ? { memberId: parsed.memberId } : {}),
          ...(parsed.memberIds !== undefined ? { memberIds: parsed.memberIds } : {}),
        });
        result = groupsCancelWakeResultSchema.parse(raw);
      } catch (error) {
        if (!isUnsupportedGroupMethodError(error)) throw error;
        throw new RpcError(
          "groups/unsupported",
          peer !== undefined
            ? "Remote peer does not support cancelling queued wakes; update the remote host."
            : "Local host does not support cancelling queued wakes; update codexhost.",
        );
      }
      const projected =
        peer === undefined
          ? {
              room: this.projectLocalMixedRoom(result.room),
              clearedPendingMemberIds: result.clearedPendingMemberIds,
            }
          : {
              room: projectRemoteRoom(peer, result.room),
              clearedPendingMemberIds: result.clearedPendingMemberIds,
            };
      this.emitChangedAfterWrite(
        projected.room.roomId,
        watermark,
        peer === undefined ? this.unsubscribe !== undefined : this.unsubscribeRemote !== undefined,
      );
      return projected;
    });

    rpc.register(GROUPS_DELETE_METHOD, async (args) => {
      const parsed = parseOrThrow(groupsDeleteParamsSchema, args);
      const { peer, nativeRoomId } = this.resolveTarget(parsed.roomId);
      const watermark = this.captureRealtimeWatermark(parsed.roomId);
      const raw = await (peer?.host ?? this.host).request(GROUPS_DELETE_METHOD, {
        roomId: nativeRoomId,
      });
      const result = groupsDeleteResultSchema.parse(raw);
      this.roomVisibilityCache.delete(parsed.roomId);
      if (peer !== undefined) {
        const cached = this.remoteRoomsCache.get(peer.hostId);
        if (cached !== undefined) {
          this.remoteRoomsCache.set(
            peer.hostId,
            cached.filter((room) => room.roomId !== parsed.roomId),
          );
        }
      }
      this.emitChangedAfterWrite(
        parsed.roomId,
        watermark,
        peer === undefined ? this.unsubscribe !== undefined : this.unsubscribeRemote !== undefined,
      );
      return result;
    });

    rpc.register(GROUPS_ADD_MEMBER_METHOD, async (args) => {
      const parsed = parseOrThrow(groupsAddMemberParamsSchema, args);
      const { peer, nativeRoomId } = this.resolveTarget(parsed.roomId);
      let memberInput = parsed.member;
      if (peer !== undefined) {
        if (memberInput.hostId !== undefined && memberInput.hostId !== peer.hostId) {
          throw new RpcError(
            "groups/invalid",
            "Member in a remote group room must belong to the same remote peer.",
          );
        }
        if (memberInput.kind === "existing") {
          const identity = remoteSessionIdentity(memberInput.threadId);
          if (identity !== undefined) {
            if (identity.hostId !== peer.hostId) {
              throw new RpcError(
                "groups/invalid",
                "Existing member thread must belong to the same remote peer.",
              );
            }
            memberInput = { ...memberInput, threadId: hostThreadIdSchema.parse(identity.threadId) };
          }
        }
        // Strip hostId before forwarding to remote room owner for older peer compatibility.
        if (memberInput.hostId !== undefined) {
          const { hostId: _stripped, ...rest } = memberInput;
          memberInput = rest;
        }
      } else {
        memberInput = this.unwrapLocalMemberInput(memberInput);
      }
      const watermark = this.captureRealtimeWatermark(parsed.roomId);
      const raw = await (peer?.host ?? this.host).request(GROUPS_ADD_MEMBER_METHOD, {
        roomId: nativeRoomId,
        member: memberInput,
      });
      const result = groupsAddMemberResultSchema.parse(raw);
      const projected =
        peer === undefined
          ? {
              room: this.projectLocalMixedRoom(result.room),
              member: this.projectLocalMixedMember(result.member),
            }
          : {
              room: projectRemoteRoom(peer, result.room),
              member: projectRemoteMember(peer.hostId, result.member),
            };
      this.recordRoomVisibility(projected.room);
      this.emitChangedAfterWrite(
        projected.room.roomId,
        watermark,
        peer === undefined ? this.unsubscribe !== undefined : this.unsubscribeRemote !== undefined,
      );
      return projected;
    });

    rpc.register(GROUPS_UPDATE_MEMBER_METHOD, async (args) => {
      const parsed = parseOrThrow(groupsUpdateMemberParamsSchema, args);
      const { peer, nativeRoomId } = this.resolveTarget(parsed.roomId);
      if (
        peer !== undefined &&
        parsed.showInSidebar !== undefined &&
        peer.memberSidebarVisibility !== true
      ) {
        throw new RpcError(
          "groups/unsupported",
          "Remote peer does not support member sidebar visibility; update the remote host.",
        );
      }
      const watermark = this.captureRealtimeWatermark(parsed.roomId);
      const raw = await (peer?.host ?? this.host).request(GROUPS_UPDATE_MEMBER_METHOD, {
        ...parsed,
        roomId: nativeRoomId,
      });
      const result = groupsUpdateMemberResultSchema.parse(raw);
      const projected =
        peer === undefined
          ? {
              room: this.projectLocalMixedRoom(result.room),
              member: this.projectLocalMixedMember(result.member),
            }
          : {
              room: projectRemoteRoom(peer, result.room),
              member: projectRemoteMember(peer.hostId, result.member),
            };
      this.recordRoomVisibility(projected.room);
      this.emitChangedAfterWrite(
        projected.room.roomId,
        watermark,
        peer === undefined ? this.unsubscribe !== undefined : this.unsubscribeRemote !== undefined,
      );
      return projected;
    });

    rpc.register(GROUPS_REMOVE_MEMBER_METHOD, async (args) => {
      const parsed = parseOrThrow(groupsRemoveMemberParamsSchema, args);
      const { peer, nativeRoomId } = this.resolveTarget(parsed.roomId);
      const watermark = this.captureRealtimeWatermark(parsed.roomId);
      const raw = await (peer?.host ?? this.host).request(GROUPS_REMOVE_MEMBER_METHOD, {
        ...parsed,
        roomId: nativeRoomId,
      });
      const result = groupsRemoveMemberResultSchema.parse(raw);
      const projected =
        peer === undefined
          ? { room: this.projectLocalMixedRoom(result.room) }
          : { room: projectRemoteRoom(peer, result.room) };
      this.recordRoomVisibility(projected.room);
      this.emitChangedAfterWrite(
        projected.room.roomId,
        watermark,
        peer === undefined ? this.unsubscribe !== undefined : this.unsubscribeRemote !== undefined,
      );
      return projected;
    });

    rpc.register(GROUPS_REBIND_MEMBER_METHOD, async (args) => {
      const parsed = parseOrThrow(groupsRebindMemberParamsSchema, args);
      const { peer, nativeRoomId } = this.resolveTarget(parsed.roomId);
      let nativeThreadId = parsed.threadId;
      let targetHostId = parsed.hostId;
      if (peer !== undefined) {
        if (targetHostId !== undefined && targetHostId !== peer.hostId) {
          throw new RpcError(
            "groups/invalid",
            "Replacement member thread must belong to the same remote peer.",
          );
        }
        const identity = remoteSessionIdentity(parsed.threadId);
        if (identity !== undefined) {
          if (identity.hostId !== peer.hostId) {
            throw new RpcError(
              "groups/invalid",
              "Replacement member thread must belong to the same remote peer.",
            );
          }
          nativeThreadId = hostThreadIdSchema.parse(identity.threadId);
        }
        targetHostId = undefined;
      } else {
        const unwrapped = this.unwrapLocalRebindTarget(parsed.threadId, parsed.hostId);
        nativeThreadId = unwrapped.threadId;
        targetHostId = unwrapped.hostId;
      }
      const watermark = this.captureRealtimeWatermark(parsed.roomId);
      const { hostId: _ignoredHost, ...baseParams } = parsed;
      const raw = await (peer?.host ?? this.host).request(GROUPS_REBIND_MEMBER_METHOD, {
        ...baseParams,
        roomId: nativeRoomId,
        threadId: nativeThreadId,
        ...(targetHostId !== undefined ? { hostId: targetHostId } : {}),
      });
      const result = groupsRebindMemberResultSchema.parse(raw);
      const projected =
        peer === undefined
          ? {
              ...result,
              room: this.projectLocalMixedRoom(result.room),
              member: this.projectLocalMixedMember(result.member),
              previousThreadId:
                result.previousHostId !== undefined
                  ? hostThreadIdSchema.parse(
                      remoteSessionId(result.previousHostId, result.previousThreadId),
                    )
                  : result.previousThreadId,
            }
          : {
              ...result,
              room: projectRemoteRoom(peer, result.room),
              member: projectRemoteMember(peer.hostId, result.member),
              previousThreadId: projectRemoteOwnedThreadId(
                peer.hostId,
                result.previousHostId,
                result.previousThreadId,
              ),
            };
      this.recordRoomVisibility(projected.room);
      this.emitChangedAfterWrite(
        projected.room.roomId,
        watermark,
        peer === undefined ? this.unsubscribe !== undefined : this.unsubscribeRemote !== undefined,
      );
      return projected;
    });

    rpc.register(GROUPS_RESET_MEMBER_METHOD, async (args) => {
      const parsed = parseOrThrow(groupsResetMemberParamsSchema, args);
      const { peer, nativeRoomId } = this.resolveTarget(parsed.roomId);
      const watermark = this.captureRealtimeWatermark(parsed.roomId);
      let result: GroupsResetMemberResult;
      try {
        const raw = await (peer?.host ?? this.host).request(GROUPS_RESET_MEMBER_METHOD, {
          ...parsed,
          roomId: nativeRoomId,
        });
        result = groupsResetMemberResultSchema.parse(raw);
      } catch (error) {
        throw unsupportedResetError(error, peer);
      }
      const projected =
        peer === undefined
          ? {
              ...result,
              room: this.projectLocalMixedRoom(result.room),
              member: this.projectLocalMixedMember(result.member),
              previousThreadId:
                result.member.hostId !== undefined
                  ? hostThreadIdSchema.parse(
                      remoteSessionId(result.member.hostId, result.previousThreadId),
                    )
                  : result.previousThreadId,
            }
          : {
              ...result,
              room: projectRemoteRoom(peer, result.room),
              member: projectRemoteMember(peer.hostId, result.member),
              previousThreadId: projectRemoteOwnedThreadId(
                peer.hostId,
                result.member.hostId,
                result.previousThreadId,
              ),
            };
      this.recordRoomVisibility(projected.room);
      this.emitChangedAfterWrite(
        projected.room.roomId,
        watermark,
        peer === undefined ? this.unsubscribe !== undefined : this.unsubscribeRemote !== undefined,
      );
      return projected;
    });

    rpc.register(GROUPS_RESET_MEMBERS_METHOD, async (args) => {
      const parsed = parseOrThrow(groupsResetMembersParamsSchema, args);
      const { peer, nativeRoomId } = this.resolveTarget(parsed.roomId);
      const watermark = this.captureRealtimeWatermark(parsed.roomId);
      let result: GroupsResetMembersResult;
      try {
        const raw = await (peer?.host ?? this.host).request(GROUPS_RESET_MEMBERS_METHOD, {
          roomId: nativeRoomId,
        });
        result = groupsResetMembersResultSchema.parse(raw);
      } catch (error) {
        throw unsupportedResetError(error, peer);
      }
      const projected =
        peer === undefined
          ? { ...result, room: this.projectLocalMixedRoom(result.room) }
          : { ...result, room: projectRemoteRoom(peer, result.room) };
      this.recordRoomVisibility(projected.room);
      this.emitChangedAfterWrite(
        projected.room.roomId,
        watermark,
        peer === undefined ? this.unsubscribe !== undefined : this.unsubscribeRemote !== undefined,
      );
      return projected;
    });

    rpc.register(GROUPS_POST_MESSAGE_METHOD, async (args) => {
      const parsed = parseOrThrow(groupsPostMessageParamsSchema, args);
      const { peer, nativeRoomId } = this.resolveTarget(parsed.roomId);
      if (peer !== undefined && parsed.private === true) {
        throw new RpcError(
          "groups/unsupported",
          "Private messages are not supported in remote peer group rooms.",
        );
      }
      const watermark = this.captureRealtimeWatermark(parsed.roomId);
      const { replyWake, ...rest } = parsed;
      const forwardParams =
        peer !== undefined && replyWake === true
          ? { ...rest, roomId: nativeRoomId }
          : { ...parsed, roomId: nativeRoomId };
      let raw: unknown;
      try {
        raw = await (peer?.host ?? this.host).request(GROUPS_POST_MESSAGE_METHOD, forwardParams);
      } catch (error) {
        if (peer !== undefined && replyWake === false && isLegacyReplyWakeRejectedError(error)) {
          throw new RpcError(
            "groups/unsupported",
            `Remote peer “${peer.displayName}” does not support quote-only reply (replyWake: false); update the remote host.`,
          );
        }
        throw error;
      }
      const result = groupsPostMessageResultSchema.parse(raw);
      const projected =
        peer === undefined
          ? {
              room: this.projectLocalMixedRoom(result.room),
              message: this.projectLocalMixedMessage(result.message),
              awakenedMemberIds: result.awakenedMemberIds,
              ...(result.steerResults ? { steerResults: result.steerResults } : {}),
            }
          : {
              room: projectRemoteRoom(peer, result.room),
              message: projectRemoteMessage(peer.hostId, result.message),
              awakenedMemberIds: result.awakenedMemberIds,
              ...(result.steerResults ? { steerResults: result.steerResults } : {}),
            };
      this.emitChangedAfterWrite(
        projected.room.roomId,
        watermark,
        peer === undefined ? this.unsubscribe !== undefined : this.unsubscribeRemote !== undefined,
      );
      return projected;
    });

    rpc.register(GROUPS_READ_MESSAGES_METHOD, async (args) => {
      const parsed = parseOrThrow(groupsReadMessagesParamsSchema, args);
      const { peer, nativeRoomId } = this.resolveTarget(parsed.roomId);
      const raw = await (peer?.host ?? this.host).request(GROUPS_READ_MESSAGES_METHOD, {
        ...parsed,
        roomId: nativeRoomId,
      });
      const result = groupsReadMessagesResultSchema.parse(raw);
      if (peer === undefined) {
        return {
          ...result,
          messages: result.messages.map((message) => this.projectLocalMixedMessage(message)),
        };
      }
      return {
        roomId: parsed.roomId,
        messages: result.messages.map((message) => projectRemoteMessage(peer.hostId, message)),
        totalSeq: result.totalSeq,
      };
    });

    rpc.register(GROUPS_READ_MEMORY_METHOD, async (args) => {
      const parsed = parseOrThrow(groupsReadMemoryParamsSchema, args);
      const { peer, nativeRoomId } = this.resolveTarget(parsed.roomId);
      if (peer !== undefined && peer.sharedMemory !== true) {
        throw new RpcError(
          "groups/unsupported",
          "Remote peer does not support shared room memory; update the remote host.",
        );
      }
      const raw = await (peer?.host ?? this.host).request(GROUPS_READ_MEMORY_METHOD, {
        roomId: nativeRoomId,
      });
      const result = groupsReadMemoryResultSchema.parse(raw);
      if (peer === undefined) return result;
      return {
        ...result,
        roomId: parsed.roomId,
      };
    });

    rpc.register(GROUPS_UPDATE_MEMORY_METHOD, async (args) => {
      const parsed = parseOrThrow(groupsUpdateMemoryParamsSchema, args);
      const { peer, nativeRoomId } = this.resolveTarget(parsed.roomId);
      if (peer !== undefined && peer.sharedMemory !== true) {
        throw new RpcError(
          "groups/unsupported",
          "Remote peer does not support shared room memory; update the remote host.",
        );
      }
      const watermark = this.captureRealtimeWatermark(parsed.roomId);
      const raw = await (peer?.host ?? this.host).request(GROUPS_UPDATE_MEMORY_METHOD, {
        ...parsed,
        roomId: nativeRoomId,
      });
      const result = groupsUpdateMemoryResultSchema.parse(raw);
      const projected =
        peer === undefined
          ? {
              ...result,
              room: this.projectLocalMixedRoom(result.room),
            }
          : {
              ...result,
              room: projectRemoteRoom(peer, result.room),
            };
      this.emitChangedAfterWrite(
        projected.room.roomId,
        watermark,
        peer === undefined ? this.unsubscribe !== undefined : this.unsubscribeRemote !== undefined,
      );
      return projected;
    });

    rpc.register(GROUPS_INSPECT_CWD_METHOD, async (args) => {
      const parsed = parseOrThrow(groupsInspectCwdParamsSchema, args);
      if (parsed.hostId !== undefined && parsed.hostId !== "local") {
        const peer = this.remotePeers?.peer(parsed.hostId);
        if (!peer || !peer.online) {
          throw new RpcError("remote/offline", "Remote peer is offline.");
        }
        const parsedRoom =
          parsed.roomId !== undefined && parsed.roomId.startsWith(REMOTE_GROUP_PREFIX)
            ? remoteGroupRoomIdentity(parsed.roomId)
            : undefined;
        const matchingNativeRoomId =
          parsedRoom !== undefined && parsedRoom.hostId === parsed.hostId
            ? parsedRoom.roomId
            : undefined;
        try {
          const raw = await peer.host.request(GROUPS_INSPECT_CWD_METHOD, {
            cwd: parsed.cwd,
            ...(matchingNativeRoomId !== undefined ? { roomId: matchingNativeRoomId } : {}),
          });
          return groupsInspectCwdResultSchema.parse(raw);
        } catch (error) {
          if (isUnsupportedGroupMethodError(error)) {
            return {
              cwd: parsed.cwd,
              isGitRepo: false,
              hasCommits: false,
              hasHeadCommit: false,
              autoInitGitSupported: false,
            };
          }
          throw error;
        }
      }
      if (parsed.hostId === "local") {
        const localRoomId =
          parsed.roomId !== undefined && !parsed.roomId.startsWith(REMOTE_GROUP_PREFIX)
            ? parsed.roomId
            : undefined;
        return groupsInspectCwdResultSchema.parse(
          await this.host.request(GROUPS_INSPECT_CWD_METHOD, {
            cwd: parsed.cwd,
            ...(localRoomId !== undefined ? { roomId: localRoomId } : {}),
          }),
        );
      }
      const target = parsed.roomId !== undefined ? this.resolveTarget(parsed.roomId) : undefined;
      const raw = await (target?.peer?.host ?? this.host).request(GROUPS_INSPECT_CWD_METHOD, {
        cwd: parsed.cwd,
        ...(target !== undefined ? { roomId: target.nativeRoomId } : {}),
      });
      return groupsInspectCwdResultSchema.parse(raw);
    });

    rpc.register(GROUPS_INSPECT_MEMBER_CONFIG_METHOD, async (args) => {
      const parsed = parseOrThrow(groupsInspectMemberConfigParamsSchema, args);
      const { peer, nativeRoomId } = this.resolveTarget(parsed.roomId);
      const targetHost = peer?.host ?? this.host;
      let result: z.infer<typeof groupsInspectMemberConfigResultSchema>;
      try {
        const raw = await targetHost.request(GROUPS_INSPECT_MEMBER_CONFIG_METHOD, {
          roomId: nativeRoomId,
          ...(parsed.memberId !== undefined ? { memberId: parsed.memberId } : {}),
        });
        result = groupsInspectMemberConfigResultSchema.parse(raw);
      } catch (error) {
        if (!isUnsupportedGroupMethodError(error)) throw error;
        // Older local Hosts and remote Peers lack the group member config RPC; fall back
        // to the standard thread + harness inspection RPCs they already support.
        const loaded = groupsGetResultSchema.parse(
          await targetHost.request(GROUPS_GET_METHOD, { roomId: nativeRoomId, limit: 1 }),
        );
        if (loaded.room === null) {
          throw new RpcError("groups/not-found", "Group room not found.");
        }
        const activeMembers = loaded.room.members.filter((member) => member.status !== "removed");
        const targets =
          parsed.memberId !== undefined
            ? activeMembers.filter((member) => member.memberId === parsed.memberId)
            : activeMembers;
        if (parsed.memberId !== undefined && targets.length === 0) {
          throw new RpcError("groups/not-found", "Group member not found.");
        }
        const harnessCache = new Map<string, Promise<HarnessInspection>>();
        const readHarness = (harnessId: string, cwd?: string): Promise<HarnessInspection> => {
          const key = `${harnessId}\0${cwd ?? ""}`;
          let pending = harnessCache.get(key);
          if (!pending) {
            pending = targetHost
              .request("codexhost/harness/inspect", { harnessId, ...(cwd ? { cwd } : {}) })
              .then((raw) => harnessInspectionSchema.parse(raw))
              .catch((err): HarnessInspection => ({
                status: "error",
                error: {
                  code: "unavailable",
                  message: err instanceof Error ? err.message : String(err),
                  retryable: true,
                },
              }));
            harnessCache.set(key, pending);
          }
          return pending;
        };
        const members = await Promise.all(
          targets.map(async (member): Promise<GroupMemberConfigSnapshot> => {
            const [threadResult, harness] = await Promise.all([
              targetHost
                .request("codexhost/thread/inspect", { threadId: member.threadId })
                .then((raw) => ({ ok: true as const, value: threadInspectionSchema.parse(raw) }))
                .catch((err) => ({
                  ok: false as const,
                  message: err instanceof Error ? err.message : String(err),
                })),
              readHarness(member.harnessId, loaded.room?.defaultCwd),
            ]);
            const ready = harness.status === "ready" ? harness : undefined;
            const thread = threadResult.ok ? threadResult.value : undefined;
            const catalog =
              (thread?.owner === "external" ? thread.catalog : undefined) ?? ready?.catalog;
            const errorMsg =
              (!threadResult.ok ? threadResult.message : undefined) ??
              (harness.status !== "ready" ? harness.error.message : undefined);
            return {
              memberId: member.memberId,
              threadId: member.threadId,
              harnessId: member.harnessId,
              ...(loaded.room?.defaultCwd ? { cwd: loaded.room.defaultCwd } : {}),
              ...(thread?.effectiveModel ? { effectiveModel: thread.effectiveModel } : {}),
              ...(thread?.resolvedModelLabel
                ? { resolvedModelLabel: thread.resolvedModelLabel }
                : {}),
              ...(thread?.effectiveThinkingOptionId
                ? { effectiveThinkingOptionId: thread.effectiveThinkingOptionId }
                : {}),
              ...(thread?.owner === "external" && thread.availableThinkingOptions
                ? { availableThinkingOptions: thread.availableThinkingOptions }
                : {}),
              ...(thread?.effectivePermissionModeId
                ? { effectivePermissionModeId: thread.effectivePermissionModeId }
                : {}),
              ...(catalog ? { catalog } : {}),
              ...(ready?.permissionModes ? { permissionModes: ready.permissionModes } : {}),
              ...(ready?.capabilities.configuration
                ? { capabilities: ready.capabilities.configuration }
                : {}),
              ...(errorMsg ? { error: errorMsg } : {}),
            };
          }),
        );
        result = groupsInspectMemberConfigResultSchema.parse({
          roomId: loaded.room.roomId,
          members,
        });
      }
      if (peer === undefined) {
        return {
          ...result,
          members: result.members.map((snapshot) =>
            snapshot.hostId !== undefined
              ? projectRemoteMemberConfigSnapshot(
                  snapshot.hostId,
                  snapshot,
                  this.resolveMemberHostMeta(snapshot.hostId),
                )
              : snapshot,
          ),
        };
      }
      return {
        roomId: parsed.roomId,
        members: result.members.map((snapshot) =>
          projectRemoteMemberConfigSnapshot(peer.hostId, snapshot),
        ),
      };
    });

    rpc.register(GROUPS_UPDATE_MEMBER_CONFIG_METHOD, async (args) => {
      const parsed = parseOrThrow(groupsUpdateMemberConfigParamsSchema, args);
      const { peer, nativeRoomId } = this.resolveTarget(parsed.roomId);
      const targetHost = peer?.host ?? this.host;
      let result: z.infer<typeof groupsUpdateMemberConfigResultSchema>;
      try {
        const raw = await targetHost.request(GROUPS_UPDATE_MEMBER_CONFIG_METHOD, {
          roomId: nativeRoomId,
          memberId: parsed.memberId,
          ...(parsed.model !== undefined ? { model: parsed.model } : {}),
          ...(parsed.thinkingOptionId !== undefined
            ? { thinkingOptionId: parsed.thinkingOptionId }
            : {}),
          ...(parsed.permissionModeId !== undefined
            ? { permissionModeId: parsed.permissionModeId }
            : {}),
        });
        result = groupsUpdateMemberConfigResultSchema.parse(raw);
      } catch (error) {
        if (!isUnsupportedGroupMethodError(error)) throw error;
        // Legacy Hosts/Peers: resolve the native member Thread and drive the standard
        // thread selection RPCs directly.
        const loaded = groupsGetResultSchema.parse(
          await targetHost.request(GROUPS_GET_METHOD, { roomId: nativeRoomId, limit: 1 }),
        );
        const member = loaded.room?.members.find(
          (candidate) => candidate.memberId === parsed.memberId && candidate.status !== "removed",
        );
        if (!member) {
          throw new RpcError("groups/not-found", "Group member not found.");
        }
        let previousModel: HarnessModelRef | undefined;
        if (parsed.model !== undefined && parsed.thinkingOptionId !== undefined) {
          try {
            const inspected = threadInspectionSchema.parse(
              await targetHost.request("codexhost/thread/inspect", { threadId: member.threadId }),
            );
            previousModel = inspected.effectiveModel;
          } catch {
            previousModel = undefined;
          }
        }
        let configuration: HarnessConfigurationState = {};
        if (parsed.model !== undefined) {
          configuration = mergeMemberConfigurationState(
            configuration,
            harnessConfigurationStateSchema.parse(
              await targetHost.request("codexhost/thread/model/select", {
                threadId: member.threadId,
                model: parsed.model,
              }),
            ),
          );
        }
        const switchedModel =
          parsed.model !== undefined &&
          previousModel !== undefined &&
          !sameHarnessModelRef(previousModel, parsed.model);
        const modelRejectsThinking =
          switchedModel &&
          configuration.availableThinkingOptions !== undefined &&
          !configuration.availableThinkingOptions.some(
            (option) => option.id === parsed.thinkingOptionId,
          );
        if (
          parsed.thinkingOptionId !== undefined &&
          !modelRejectsThinking &&
          (parsed.model === undefined ||
            parsed.thinkingOptionId !== configuration.effectiveThinkingOptionId)
        ) {
          configuration = mergeMemberConfigurationState(
            configuration,
            harnessConfigurationStateSchema.parse(
              await targetHost.request("codexhost/thread/thinking/select", {
                threadId: member.threadId,
                thinkingOptionId: parsed.thinkingOptionId,
              }),
            ),
          );
        }
        if (parsed.permissionModeId !== undefined) {
          configuration = mergeMemberConfigurationState(
            configuration,
            harnessConfigurationStateSchema.parse(
              await targetHost.request("codexhost/thread/permission-mode/select", {
                threadId: member.threadId,
                permissionModeId: parsed.permissionModeId,
              }),
            ),
          );
        }
        result = groupsUpdateMemberConfigResultSchema.parse({
          roomId: nativeRoomId,
          memberId: member.memberId,
          threadId: member.threadId,
          configuration,
        });
      }
      if (peer === undefined) {
        if (result.hostId === undefined) return result;
        return {
          ...result,
          threadId: hostThreadIdSchema.parse(remoteSessionId(result.hostId, result.threadId)),
        };
      }
      return {
        ...result,
        roomId: parsed.roomId,
        threadId: projectRemoteOwnedThreadId(peer.hostId, result.hostId, result.threadId),
      };
    });

    rpc.register(GROUPS_INSPECT_USAGE_METHOD, async (args) => {
      const parsed = parseOrThrow(groupsInspectUsageParamsSchema, args);
      const { peer, nativeRoomId } = this.resolveTarget(parsed.roomId);
      const targetHost = peer?.host ?? this.host;
      let result: z.infer<typeof groupsInspectUsageResultSchema>;
      try {
        const raw = await targetHost.request(GROUPS_INSPECT_USAGE_METHOD, {
          roomId: nativeRoomId,
          ...(parsed.memberId !== undefined ? { memberId: parsed.memberId } : {}),
        });
        result = groupsInspectUsageResultSchema.parse(raw);
      } catch (error) {
        if (!isUnsupportedGroupMethodError(error)) throw error;
        const loaded = groupsGetResultSchema.parse(
          await targetHost.request(GROUPS_GET_METHOD, { roomId: nativeRoomId, limit: 1 }),
        );
        if (loaded.room === null) {
          throw new RpcError("groups/not-found", "Group room not found.");
        }
        const activeMembers = loaded.room.members.filter((member) => member.status !== "removed");
        const targets =
          parsed.memberId !== undefined
            ? activeMembers.filter((member) => member.memberId === parsed.memberId)
            : activeMembers;
        if (parsed.memberId !== undefined && targets.length === 0) {
          throw new RpcError("groups/not-found", "Group member not found.");
        }
        const members = await Promise.all(
          targets.map(async (member): Promise<GroupMemberUsageSnapshot> => {
            const [usageResult, commandsResult] = await Promise.allSettled([
              targetHost.request("codexhost/thread/usage/inspect", { threadId: member.threadId }),
              member.harnessId === "codex"
                ? Promise.resolve(null)
                : targetHost.request("codexhost/thread/commands/inspect", {
                    threadId: member.threadId,
                  }),
            ]);
            if (usageResult.status === "rejected") {
              return {
                memberId: member.memberId,
                threadId: member.threadId,
                ...(member.hostId !== undefined ? { hostId: member.hostId } : {}),
                harnessId: member.harnessId,
                usage: null,
                error:
                  usageResult.reason instanceof Error
                    ? usageResult.reason.message
                    : String(usageResult.reason),
              };
            }
            const inspectedUsage = threadUsageInspectionSchema.parse(usageResult.value);
            let compactSupported: boolean | undefined;
            if (member.harnessId === "codex") {
              compactSupported = true;
            } else if (commandsResult.status === "fulfilled" && commandsResult.value !== null) {
              const catalog = harnessCommandCatalogSchema.safeParse(commandsResult.value);
              if (catalog.success) {
                const hasCompact = catalog.data.commands.some(
                  (command) =>
                    command.invocation === "/compact" || command.invocation === "/compress",
                );
                if (hasCompact) {
                  compactSupported = true;
                } else if (catalog.data.source !== "static") {
                  compactSupported = false;
                }
              }
            }
            return {
              memberId: member.memberId,
              threadId: member.threadId,
              ...(member.hostId !== undefined ? { hostId: member.hostId } : {}),
              harnessId: member.harnessId,
              usage: inspectedUsage.usage,
              ...(compactSupported !== undefined ? { compactSupported } : {}),
            };
          }),
        );
        result = groupsInspectUsageResultSchema.parse({ roomId: nativeRoomId, members });
      }
      if (peer === undefined) {
        return {
          ...result,
          members: result.members.map((snapshot) =>
            snapshot.hostId === undefined
              ? snapshot
              : {
                  ...snapshot,
                  threadId: hostThreadIdSchema.parse(
                    remoteSessionId(snapshot.hostId, snapshot.threadId),
                  ),
                  remote: this.resolveMemberHostMeta(snapshot.hostId),
                },
          ),
        };
      }
      return {
        roomId: parsed.roomId,
        members: result.members.map((snapshot) =>
          projectRemoteMemberUsageSnapshot(peer.hostId, snapshot),
        ),
      };
    });

    rpc.register(GROUPS_COMPACT_MEMBER_METHOD, async (args) => {
      const parsed = parseOrThrow(groupsCompactMemberParamsSchema, args);
      const { peer, nativeRoomId } = this.resolveTarget(parsed.roomId);
      const targetHost = peer?.host ?? this.host;
      let result: z.infer<typeof groupsCompactMemberResultSchema>;
      try {
        const raw = await targetHost.request(GROUPS_COMPACT_MEMBER_METHOD, {
          roomId: nativeRoomId,
          memberId: parsed.memberId,
        });
        result = groupsCompactMemberResultSchema.parse(raw);
      } catch (error) {
        if (!isUnsupportedGroupMethodError(error)) throw error;
        const loaded = groupsGetResultSchema.parse(
          await targetHost.request(GROUPS_GET_METHOD, { roomId: nativeRoomId, limit: 1 }),
        );
        if (loaded.room === null) {
          throw new RpcError("groups/not-found", "Group room not found.");
        }
        const member = loaded.room.members.find(
          (entry) => entry.memberId === parsed.memberId && entry.status !== "removed",
        );
        if (!member) {
          throw new RpcError("groups/not-found", "Group member not found.");
        }
        let commandId: string | undefined = member.harnessId === "codex" ? "compact" : undefined;
        if (commandId === undefined) {
          const catalog = harnessCommandCatalogSchema.safeParse(
            await targetHost.request("codexhost/thread/commands/inspect", {
              threadId: member.threadId,
            }),
          );
          commandId = catalog.success
            ? catalog.data.commands.find(
                (command) =>
                  command.invocation === "/compact" || command.invocation === "/compress",
              )?.id
            : undefined;
          if (!commandId) {
            throw new RpcError(
              "groups/unsupported",
              "This Harness does not support context compaction.",
            );
          }
        }
        const execResult = threadCommandExecuteResultSchema.parse(
          await targetHost.request("codexhost/thread/command/execute", {
            threadId: member.threadId,
            commandId,
          }),
        );
        result = groupsCompactMemberResultSchema.parse({
          roomId: nativeRoomId,
          memberId: member.memberId,
          threadId: member.threadId,
          ...(member.hostId !== undefined ? { hostId: member.hostId } : {}),
          accepted: execResult.accepted,
          ...(execResult.turnId !== undefined ? { turnId: execResult.turnId } : {}),
        });
      }
      if (peer === undefined) {
        if (result.hostId === undefined) return result;
        return {
          ...result,
          threadId: hostThreadIdSchema.parse(remoteSessionId(result.hostId, result.threadId)),
        };
      }
      return {
        ...result,
        roomId: parsed.roomId,
        threadId: projectRemoteOwnedThreadId(peer.hostId, result.hostId, result.threadId),
      };
    });

    rpc.register(GROUPS_LIST_INTERACTIONS_METHOD, async (args) => {
      const parsed = parseOrThrow(groupsListInteractionsParamsSchema, args);
      const { peer, nativeRoomId } = this.resolveTarget(parsed.roomId);
      let raw: unknown;
      try {
        raw = await (peer?.host ?? this.host).request(GROUPS_LIST_INTERACTIONS_METHOD, {
          roomId: nativeRoomId,
        });
      } catch (error) {
        if (isUnsupportedGroupMethodError(error)) {
          return { roomId: parsed.roomId, interactions: [] };
        }
        throw error;
      }
      const result = groupsListInteractionsResultSchema.parse(raw);
      if (peer === undefined) return result;
      return {
        roomId: parsed.roomId,
        interactions: result.interactions.map((entry) => {
          const threadId = projectRemoteOwnedThreadId(peer.hostId, undefined, entry.threadId);
          return {
            ...entry,
            threadId,
            interaction: {
              ...entry.interaction,
              threadId,
            },
          };
        }),
      };
    });

    rpc.register(GROUPS_RESPOND_INTERACTION_METHOD, async (args) => {
      const parsed = parseOrThrow(groupsRespondInteractionParamsSchema, args);
      const { peer, nativeRoomId } = this.resolveTarget(parsed.roomId);
      let raw: unknown;
      try {
        raw = await (peer?.host ?? this.host).request(GROUPS_RESPOND_INTERACTION_METHOD, {
          ...parsed,
          roomId: nativeRoomId,
        });
      } catch (error) {
        if (isUnsupportedGroupMethodError(error)) {
          throw new RpcError(
            "groups/unsupported",
            peer === undefined
              ? "This Host version does not support group room interaction responses; update codexhost and try again."
              : `Remote peer “${peer.displayName}” does not support group room interaction responses; update the remote host.`,
          );
        }
        throw error;
      }
      return groupsRespondInteractionResultSchema.parse(raw);
    });

    const requestSchedule = async (
      peer: RemoteGroupPeer | undefined,
      method: string,
      params: Record<string, unknown>,
    ): Promise<unknown> => {
      try {
        return await (peer?.host ?? this.host).request(method, params);
      } catch (error) {
        if (isUnsupportedGroupMethodError(error)) {
          throw new RpcError(
            "groups/unsupported",
            peer === undefined
              ? "This Host version does not support group member scheduled tasks; update codexhost and try again."
              : `Remote peer “${peer.displayName}” does not support group member scheduled tasks; update the remote host.`,
          );
        }
        throw error;
      }
    };

    rpc.register(GROUPS_SCHEDULES_LIST_METHOD, async (args) => {
      const parsed = parseOrThrow(groupsSchedulesListParamsSchema, args);
      const { peer, nativeRoomId } = this.resolveTarget(parsed.roomId);
      const raw = await requestSchedule(peer, GROUPS_SCHEDULES_LIST_METHOD, {
        ...parsed,
        roomId: nativeRoomId,
      });
      const result = groupsSchedulesListResultSchema.parse(raw);
      return {
        schedules: result.schedules.map((item) => ({ ...item, roomId: parsed.roomId })),
      };
    });

    rpc.register(GROUPS_SCHEDULES_CREATE_METHOD, async (args) => {
      const parsed = parseOrThrow(groupsSchedulesCreateParamsSchema, args);
      const { peer, nativeRoomId } = this.resolveTarget(parsed.roomId);
      const raw = await requestSchedule(peer, GROUPS_SCHEDULES_CREATE_METHOD, {
        ...parsed,
        roomId: nativeRoomId,
      });
      const result = groupsSchedulesCreateResultSchema.parse(raw);
      return { schedule: { ...result.schedule, roomId: parsed.roomId } };
    });

    rpc.register(GROUPS_SCHEDULES_UPDATE_METHOD, async (args) => {
      const parsed = parseOrThrow(groupsSchedulesUpdateParamsSchema, args);
      const { peer, nativeRoomId } = this.resolveTarget(parsed.roomId);
      const raw = await requestSchedule(peer, GROUPS_SCHEDULES_UPDATE_METHOD, {
        ...parsed,
        roomId: nativeRoomId,
      });
      const result = groupsSchedulesUpdateResultSchema.parse(raw);
      return { schedule: { ...result.schedule, roomId: parsed.roomId } };
    });

    rpc.register(GROUPS_SCHEDULES_DELETE_METHOD, async (args) => {
      const parsed = parseOrThrow(groupsSchedulesDeleteParamsSchema, args);
      const { peer, nativeRoomId } = this.resolveTarget(parsed.roomId);
      const raw = await requestSchedule(peer, GROUPS_SCHEDULES_DELETE_METHOD, {
        ...parsed,
        roomId: nativeRoomId,
      });
      return groupsSchedulesDeleteResultSchema.parse(raw);
    });

    rpc.register(GROUPS_SCHEDULES_RUN_METHOD, async (args) => {
      const parsed = parseOrThrow(groupsSchedulesRunParamsSchema, args);
      const { peer, nativeRoomId } = this.resolveTarget(parsed.roomId);
      const raw = await requestSchedule(peer, GROUPS_SCHEDULES_RUN_METHOD, {
        ...parsed,
        roomId: nativeRoomId,
      });
      const result = groupsSchedulesRunResultSchema.parse(raw);
      return {
        schedule: { ...result.schedule, roomId: parsed.roomId },
        log: { ...result.log, roomId: parsed.roomId },
      };
    });

    rpc.register(GROUPS_SCHEDULES_LOGS_METHOD, async (args) => {
      const parsed = parseOrThrow(groupsSchedulesLogsParamsSchema, args);
      const { peer, nativeRoomId } = this.resolveTarget(parsed.roomId);
      const raw = await requestSchedule(peer, GROUPS_SCHEDULES_LOGS_METHOD, {
        ...parsed,
        roomId: nativeRoomId,
      });
      const result = groupsSchedulesLogsResultSchema.parse(raw);
      return {
        logs: result.logs.map((entry) => ({ ...entry, roomId: parsed.roomId })),
      };
    });
  }

  close(): void {
    this.closed = true;
    this.remoteRoomsCache.clear();
    this.unsubscribe?.();
    this.unsubscribeRemote?.();
  }
}
