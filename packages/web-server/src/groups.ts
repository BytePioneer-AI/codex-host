import {
  GROUPS_ADD_MEMBER_METHOD,
  GROUPS_CHANGED_EVENT,
  GROUPS_CREATE_METHOD,
  GROUPS_DELETE_METHOD,
  GROUPS_GET_METHOD,
  GROUPS_INSPECT_CWD_METHOD,
  GROUPS_LIST_METHOD,
  GROUPS_POST_MESSAGE_METHOD,
  GROUPS_READ_MEMORY_METHOD,
  GROUPS_READ_MESSAGES_METHOD,
  GROUPS_REBIND_MEMBER_METHOD,
  GROUPS_REMOVE_MEMBER_METHOD,
  GROUPS_STOP_METHOD,
  GROUPS_UPDATE_MEMBER_METHOD,
  GROUPS_UPDATE_MEMORY_METHOD,
  GROUPS_UPDATE_METHOD,
  groupsAddMemberParamsSchema,
  groupsAddMemberResultSchema,
  groupsCreateParamsSchema,
  groupsCreateResultSchema,
  groupsDeleteParamsSchema,
  groupsDeleteResultSchema,
  groupsGetParamsSchema,
  groupsGetResultSchema,
  groupsInspectCwdParamsSchema,
  groupsInspectCwdResultSchema,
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
  groupsStopParamsSchema,
  groupsStopResultSchema,
  groupsUpdateMemberParamsSchema,
  groupsUpdateMemberResultSchema,
  groupsUpdateMemoryParamsSchema,
  groupsUpdateMemoryResultSchema,
  groupsUpdateParamsSchema,
  groupsUpdateResultSchema,
  hostThreadIdSchema,
  type GroupMember,
  type GroupMessage,
  type GroupRoom,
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
  readonly filePreview?: boolean | undefined;
  readonly memberSidebarVisibility?: boolean | undefined;
  readonly sharedMemory?: boolean | undefined;
  readonly leaderMode?: boolean | undefined;
  readonly sharedMemoryMaxBytes?: boolean | undefined;
  readonly host: GroupHostClient;
}

export interface RemoteGroupPeerSource {
  peers(): readonly RemoteGroupPeer[];
  peer(hostId: string): RemoteGroupPeer | undefined;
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

function projectRemoteMember(hostId: string, member: GroupMember): GroupMember {
  return {
    ...member,
    threadId: hostThreadIdSchema.parse(remoteSessionId(hostId, member.threadId)),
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
      ...(peer.filePreview === true ? { filePreview: true } : {}),
      ...(peer.memberSidebarVisibility === true ? { memberSidebarVisibility: true } : {}),
      ...(peer.sharedMemory === true ? { sharedMemory: true } : {}),
      ...(peer.leaderMode === true ? { leaderMode: true } : {}),
      ...(peer.sharedMemoryMaxBytes === true ? { sharedMemoryMaxBytes: true } : {}),
    },
  };
}

function projectRemoteMessage(hostId: string, message: GroupMessage): GroupMessage {
  return {
    ...message,
    roomId: remoteGroupRoomId(hostId, message.roomId),
    ...(message.senderThreadId !== undefined
      ? {
          senderThreadId: hostThreadIdSchema.parse(remoteSessionId(hostId, message.senderThreadId)),
        }
      : {}),
  };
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

export interface WebGroupsOptions {
  readonly remoteListTimeoutMs?: number;
}

/** Multi-Harness Group Chat aggregator across the local shared Host and connected remote Peers. */
export class WebGroups {
  private readonly unsubscribe: (() => void) | undefined;
  private readonly unsubscribeRemote: (() => void) | undefined;
  private readonly remoteListTimeoutMs: number;
  private readonly realtimeSeqByRoom = new Map<string, number>();
  private realtimeGlobalSeq = 0;
  private closed = false;

  constructor(
    private readonly host: GroupHostClient,
    private readonly events: Pick<EventHub, "emit">,
    private readonly remotePeers?: RemoteGroupPeerSource,
    options?: WebGroupsOptions,
  ) {
    this.remoteListTimeoutMs = options?.remoteListTimeoutMs ?? REMOTE_GROUPS_LIST_TIMEOUT_MS;
    this.unsubscribe = host.realtime?.subscribe((event) => {
      if (this.closed) return;
      if (event.type === "groups-changed") {
        this.recordRealtimeChange(event.roomId);
        this.emitChanged(event.roomId);
      } else if (event.type === "hello") {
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
      const onlinePeers = (this.remotePeers?.peers() ?? []).filter((peer) => peer.online);
      if (onlinePeers.length === 0) return localResult;
      const failedHostIds: string[] = [];
      const remoteBatches = await Promise.all(
        onlinePeers.map(async (peer) => {
          try {
            const parsed = groupsListResultSchema.parse(await this.requestRemoteGroupsList(peer));
            return parsed.rooms.map((room) => projectRemoteRoom(peer, room));
          } catch {
            failedHostIds.push(peer.hostId);
            return [] as GroupRoom[];
          }
        }),
      );
      const rooms = [...localResult.rooms, ...remoteBatches.flat()].sort(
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
      if (peer === undefined) return result;
      return {
        room: result.room === null ? null : projectRemoteRoom(peer, result.room),
        messages: result.messages.map((message) => projectRemoteMessage(peer.hostId, message)),
        hasMore: result.hasMore,
      };
    });

    rpc.register(GROUPS_CREATE_METHOD, async (args) => {
      const parsed = parseOrThrow(groupsCreateParamsSchema, args);
      const watermark = this.captureRealtimeWatermark();
      const value = groupsCreateResultSchema.parse(
        await this.host.request(GROUPS_CREATE_METHOD, parsed as Record<string, unknown>),
      );
      this.emitChangedAfterWrite(value.room.roomId, watermark, this.unsubscribe !== undefined);
      return value;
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
      const watermark = this.captureRealtimeWatermark(parsed.roomId);
      const raw = await (peer?.host ?? this.host).request(GROUPS_UPDATE_METHOD, {
        ...parsed,
        roomId: nativeRoomId,
      });
      const result = groupsUpdateResultSchema.parse(raw);
      const projected =
        peer === undefined ? result : { room: projectRemoteRoom(peer, result.room) };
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
          ? result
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
      if (peer !== undefined && memberInput.kind === "existing") {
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
      const watermark = this.captureRealtimeWatermark(parsed.roomId);
      const raw = await (peer?.host ?? this.host).request(GROUPS_ADD_MEMBER_METHOD, {
        roomId: nativeRoomId,
        member: memberInput,
      });
      const result = groupsAddMemberResultSchema.parse(raw);
      const projected =
        peer === undefined
          ? result
          : {
              room: projectRemoteRoom(peer, result.room),
              member: projectRemoteMember(peer.hostId, result.member),
            };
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
          ? result
          : {
              room: projectRemoteRoom(peer, result.room),
              member: projectRemoteMember(peer.hostId, result.member),
            };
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
        peer === undefined ? result : { room: projectRemoteRoom(peer, result.room) };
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
      if (peer !== undefined) {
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
      }
      const watermark = this.captureRealtimeWatermark(parsed.roomId);
      const raw = await (peer?.host ?? this.host).request(GROUPS_REBIND_MEMBER_METHOD, {
        ...parsed,
        roomId: nativeRoomId,
        threadId: nativeThreadId,
      });
      const result = groupsRebindMemberResultSchema.parse(raw);
      const projected =
        peer === undefined
          ? result
          : {
              ...result,
              room: projectRemoteRoom(peer, result.room),
              member: projectRemoteMember(peer.hostId, result.member),
              previousThreadId: hostThreadIdSchema.parse(
                remoteSessionId(peer.hostId, result.previousThreadId),
              ),
            };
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
      const watermark = this.captureRealtimeWatermark(parsed.roomId);
      const raw = await (peer?.host ?? this.host).request(GROUPS_POST_MESSAGE_METHOD, {
        ...parsed,
        roomId: nativeRoomId,
      });
      const result = groupsPostMessageResultSchema.parse(raw);
      const projected =
        peer === undefined
          ? result
          : {
              room: projectRemoteRoom(peer, result.room),
              message: projectRemoteMessage(peer.hostId, result.message),
              awakenedMemberIds: result.awakenedMemberIds,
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
      if (peer === undefined) return result;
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
          ? result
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
      const target = parsed.roomId !== undefined ? this.resolveTarget(parsed.roomId) : undefined;
      const raw = await (target?.peer?.host ?? this.host).request(GROUPS_INSPECT_CWD_METHOD, {
        cwd: parsed.cwd,
        ...(target !== undefined ? { roomId: target.nativeRoomId } : {}),
      });
      return groupsInspectCwdResultSchema.parse(raw);
    });
  }

  close(): void {
    this.closed = true;
    this.unsubscribe?.();
    this.unsubscribeRemote?.();
  }
}
