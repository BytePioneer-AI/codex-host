import {
  SCHEDULES_CHANGED_EVENT,
  SCHEDULES_CREATE_METHOD,
  SCHEDULES_DELETE_METHOD,
  SCHEDULES_GET_METHOD,
  SCHEDULES_LIST_METHOD,
  SCHEDULES_PAUSE_METHOD,
  SCHEDULES_RESET_BINDING_METHOD,
  SCHEDULES_RESUME_METHOD,
  SCHEDULES_RUNS_LIST_METHOD,
  SCHEDULES_RUN_NOW_METHOD,
  SCHEDULES_UPDATE_METHOD,
  hostThreadIdSchema,
  remotePeerHostIdSchema,
  scheduleIdSchema,
  scheduleStatusSchema,
  schedulesCreateParamsSchema,
  schedulesCreateResultSchema,
  schedulesDeleteResultSchema,
  schedulesGetResultSchema,
  schedulesListParamsSchema,
  schedulesListResultSchema,
  schedulesPauseResultSchema,
  schedulesResetBindingResultSchema,
  schedulesResumeResultSchema,
  schedulesRunNowResultSchema,
  schedulesRunsListParamsSchema,
  schedulesRunsListResultSchema,
  schedulesUpdateParamsSchema,
  schedulesUpdateResultSchema,
  type ScheduleDeliveryRef,
  type ScheduleRecord,
  type ScheduleRunRecord,
  type ScheduleTarget,
} from "@codexhost/shared-contracts";
import { z } from "zod";
import type { ChHostClient } from "./ch-host-client.ts";
import { remoteScheduleId } from "./ch-thread-time.ts";
import { remoteGroupRoomId, remoteGroupRoomIdentity } from "./groups.ts";
import { REMOTE_GROUPS_LIST_TIMEOUT_MS } from "./peer-host-client.ts";
import { remoteSessionId, remoteSessionIdentity } from "./remote-sessions.ts";
import { RpcError, type EventHub, type RpcRegistry } from "./transport.ts";

export const REMOTE_SCHEDULES_LIST_TIMEOUT_MS = REMOTE_GROUPS_LIST_TIMEOUT_MS;

const REMOTE_SCHEDULE_PREFIX = "remote:";

export type ScheduleHostClient = Pick<ChHostClient, "request"> & {
  readonly realtime?: Pick<NonNullable<ChHostClient["realtime"]>, "subscribe"> | undefined;
};

export interface RemoteSchedulePeer {
  readonly hostId: string;
  readonly displayName: string;
  readonly state: string;
  readonly color?: string | undefined;
  readonly online: boolean;
  readonly schedules?: boolean | undefined;
  readonly host: ScheduleHostClient;
}

export interface RemoteSchedulePeerSource {
  peers(): readonly RemoteSchedulePeer[];
  peer(hostId: string): RemoteSchedulePeer | undefined;
  subscribe?(listener: (event: { hostId: string; scheduleId?: string }) => void): () => void;
}

export { remoteScheduleId };

export function remoteScheduleIdentity(
  id: string,
): { readonly hostId: string; readonly scheduleId: string } | undefined {
  if (!id.startsWith(REMOTE_SCHEDULE_PREFIX)) return undefined;
  try {
    const value: unknown = JSON.parse(
      Buffer.from(id.slice(REMOTE_SCHEDULE_PREFIX.length), "base64url").toString("utf8"),
    );
    if (
      Array.isArray(value) &&
      value.length === 2 &&
      value.every((item) => typeof item === "string" && item.length > 0) &&
      value[0] !== "local" &&
      value[0] !== "durable" &&
      remotePeerHostIdSchema.safeParse(value[0]).success &&
      scheduleIdSchema.safeParse(value[1]).success &&
      remoteScheduleId(value[0], value[1]) === id
    ) {
      return { hostId: value[0], scheduleId: value[1] };
    }
  } catch {
    /* Reserved malformed identities never fall through to the local owner. */
  }
  throw new RpcError("remote/identity-invalid", "Invalid remote Schedule identity");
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

function projectRemoteTarget(hostId: string, target: ScheduleTarget): ScheduleTarget {
  if (target.kind === "thread") {
    return {
      ...target,
      threadId: hostThreadIdSchema.parse(remoteSessionId(hostId, target.threadId)),
    };
  }
  if (target.kind === "new_thread") {
    return {
      ...target,
      ...(target.boundThreadId !== undefined
        ? { boundThreadId: hostThreadIdSchema.parse(remoteSessionId(hostId, target.boundThreadId)) }
        : {}),
    };
  }
  return {
    ...target,
    roomId: remoteGroupRoomId(hostId, target.roomId),
  };
}

function projectRemoteSchedule(hostId: string, record: ScheduleRecord): ScheduleRecord {
  return {
    ...record,
    id: remoteScheduleId(hostId, record.id),
    target: projectRemoteTarget(hostId, record.target),
    hostId,
  };
}

function projectRemoteDeliveryRef(
  hostId: string,
  ref: ScheduleDeliveryRef | undefined,
): ScheduleDeliveryRef | undefined {
  if (!ref) return undefined;
  return {
    ...ref,
    ...(ref.threadId !== undefined
      ? { threadId: hostThreadIdSchema.parse(remoteSessionId(hostId, ref.threadId)) }
      : {}),
    ...(ref.roomId !== undefined ? { roomId: remoteGroupRoomId(hostId, ref.roomId) } : {}),
  };
}

function projectRemoteRun(hostId: string, run: ScheduleRunRecord): ScheduleRunRecord {
  return {
    ...run,
    scheduleId: remoteScheduleId(hostId, run.scheduleId),
    ...(run.deliveryRef !== undefined
      ? { deliveryRef: projectRemoteDeliveryRef(hostId, run.deliveryRef) }
      : {}),
  };
}

function isUnsupportedScheduleMethodError(error: unknown): boolean {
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
  return /unknown schedule method|method is not available|method not found|no handler for/iu.test(
    message,
  );
}

const webListParamsSchema = z.strictObject({
  targetThreadId: z.string().min(1).optional(),
  roomId: z.string().min(1).optional(),
  status: scheduleStatusSchema.optional(),
});

const webIdParamsSchema = z.strictObject({
  id: z.string().min(1),
});

const webRunsListParamsSchema = z.strictObject({
  scheduleId: z.string().min(1),
  limit: z.number().int().positive().max(500).optional(),
});

export interface WebSchedulesOptions {
  readonly remoteListTimeoutMs?: number;
}

/** Multi-host Schedule aggregator across the local shared Host and connected remote Peers. */
export class WebSchedules {
  private readonly unsubscribe: (() => void) | undefined;
  private readonly unsubscribeRemote: (() => void) | undefined;
  private readonly remoteListTimeoutMs: number;
  private readonly remoteSchedulesCache = new Map<string, readonly ScheduleRecord[]>();
  private readonly realtimeSeqById = new Map<string, number>();
  private realtimeGlobalSeq = 0;
  private closed = false;

  constructor(
    private readonly host: ScheduleHostClient,
    private readonly events: Pick<EventHub, "emit">,
    private readonly remotePeers?: RemoteSchedulePeerSource,
    options?: WebSchedulesOptions,
  ) {
    this.remoteListTimeoutMs = options?.remoteListTimeoutMs ?? REMOTE_SCHEDULES_LIST_TIMEOUT_MS;
    this.unsubscribe = host.realtime?.subscribe((event) => {
      if (this.closed) return;
      if (event.type === "schedules-changed") {
        this.recordRealtimeChange(event.scheduleId);
        this.emitChanged(event.scheduleId);
      } else if (event.type === "hello") {
        this.recordRealtimeChange();
        this.emitChanged();
      }
    });
    this.unsubscribeRemote = remotePeers?.subscribe?.((event) => {
      if (this.closed) return;
      const projectedId =
        event.scheduleId !== undefined
          ? remoteScheduleId(event.hostId, event.scheduleId)
          : undefined;
      this.recordRealtimeChange(projectedId);
      this.emitChanged(projectedId);
    });
  }

  private recordRealtimeChange(scheduleId?: string): void {
    const seq = ++this.realtimeGlobalSeq;
    if (scheduleId === undefined) return;
    this.realtimeSeqById.delete(scheduleId);
    this.realtimeSeqById.set(scheduleId, seq);
    while (this.realtimeSeqById.size > 256) {
      const oldest = this.realtimeSeqById.keys().next().value;
      if (oldest === undefined) break;
      this.realtimeSeqById.delete(oldest);
    }
  }

  private captureRealtimeWatermark(scheduleId?: string): number {
    if (scheduleId === undefined) return this.realtimeGlobalSeq;
    return this.realtimeSeqById.get(scheduleId) ?? 0;
  }

  private emitChangedAfterWrite(
    scheduleId: string,
    watermark: number,
    hasRealtimeChannel: boolean,
  ): void {
    if (hasRealtimeChannel && (this.realtimeSeqById.get(scheduleId) ?? 0) > watermark) {
      return;
    }
    this.emitChanged(scheduleId);
  }

  private emitChanged(scheduleId?: string): void {
    if (scheduleId) this.events.emit(SCHEDULES_CHANGED_EVENT, { scheduleId });
    else this.events.emit(SCHEDULES_CHANGED_EVENT);
  }

  private requireOnlineSchedulePeer(hostId: string): RemoteSchedulePeer {
    const parsed = remotePeerHostIdSchema.safeParse(hostId);
    if (!parsed.success) {
      throw new RpcError("schedules/invalid", "Invalid remote Peer Host ID.");
    }
    const peer = this.remotePeers?.peer(parsed.data);
    if (!peer || !peer.online) {
      throw new RpcError("remote/offline", "Remote peer is offline.");
    }
    if (peer.schedules === false) {
      throw new RpcError(
        "schedules/unsupported",
        `Remote peer “${peer.displayName}” does not support Schedules; update the remote host.`,
      );
    }
    return peer;
  }

  private resolveTarget(id: string): {
    readonly peer: RemoteSchedulePeer | undefined;
    readonly nativeId: string;
  } {
    const remote = remoteScheduleIdentity(id);
    if (remote === undefined) {
      const localId = scheduleIdSchema.safeParse(id);
      if (!localId.success) {
        throw new RpcError("schedules/invalid", "Invalid Schedule ID.");
      }
      return { peer: undefined, nativeId: localId.data };
    }
    const peer = this.requireOnlineSchedulePeer(remote.hostId);
    return { peer, nativeId: remote.scheduleId };
  }

  private unwrapTargetForHost(
    rawTarget: unknown,
    expectedHostId: string | undefined,
  ): { readonly target: unknown; readonly resolvedHostId: string | undefined } {
    if (!rawTarget || typeof rawTarget !== "object" || Array.isArray(rawTarget)) {
      throw new RpcError("schedules/invalid", "Invalid Schedule target.");
    }
    const target = rawTarget as Record<string, unknown>;
    if (target.kind === "thread" && typeof target.threadId === "string") {
      const identity =
        parseRemoteThreadLink(target.threadId) ?? remoteSessionIdentity(target.threadId);
      if (identity !== undefined) {
        if (expectedHostId !== undefined && expectedHostId !== identity.hostId) {
          throw new RpcError(
            "schedules/invalid",
            "Target Thread host does not match Schedule host.",
          );
        }
        return {
          target: { ...target, threadId: identity.threadId },
          resolvedHostId: identity.hostId,
        };
      }
      if (expectedHostId !== undefined) {
        throw new RpcError("schedules/invalid", "Target Thread host does not match Schedule host.");
      }
      return { target, resolvedHostId: undefined };
    }
    if (target.kind === "group" && typeof target.roomId === "string") {
      const identity = remoteGroupRoomIdentity(target.roomId);
      if (identity !== undefined) {
        if (expectedHostId !== undefined && expectedHostId !== identity.hostId) {
          throw new RpcError(
            "schedules/invalid",
            "Target Group Room host does not match Schedule host.",
          );
        }
        return {
          target: { ...target, roomId: identity.roomId },
          resolvedHostId: identity.hostId,
        };
      }
      if (expectedHostId !== undefined) {
        throw new RpcError(
          "schedules/invalid",
          "Target Group Room host does not match Schedule host.",
        );
      }
      return { target, resolvedHostId: undefined };
    }
    if (target.kind === "new_thread" && typeof target.boundThreadId === "string") {
      const identity =
        parseRemoteThreadLink(target.boundThreadId) ?? remoteSessionIdentity(target.boundThreadId);
      if (identity !== undefined) {
        if (expectedHostId !== undefined && expectedHostId !== identity.hostId) {
          throw new RpcError(
            "schedules/invalid",
            "Bound Thread host does not match Schedule host.",
          );
        }
        return {
          target: { ...target, boundThreadId: identity.threadId },
          resolvedHostId: identity.hostId,
        };
      }
      if (expectedHostId !== undefined) {
        throw new RpcError("schedules/invalid", "Bound Thread host does not match Schedule host.");
      }
      return { target, resolvedHostId: undefined };
    }
    return { target, resolvedHostId: expectedHostId };
  }

  private async requestRemoteList(
    peer: RemoteSchedulePeer,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    const timeoutMs = this.remoteListTimeoutMs;
    const requestPromise = peer.host.request(SCHEDULES_LIST_METHOD, params, timeoutMs);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new RpcError("remote/timeout", "Remote peer schedules list timed out."));
      }, timeoutMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([requestPromise, timeoutPromise]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      void requestPromise.catch(() => undefined);
    }
  }

  register(rpc: RpcRegistry): void {
    const parseOrThrow = <P extends z.ZodType>(schema: P, args: unknown): z.infer<P> => {
      const parsed = schema.safeParse(args);
      if (!parsed.success) throw new RpcError("schedules/invalid", "Invalid Schedule request.");
      return parsed.data;
    };

    rpc.register(SCHEDULES_LIST_METHOD, async (args) => {
      const parsed = parseOrThrow(webListParamsSchema, args ?? {});
      const remoteThread =
        parsed.targetThreadId !== undefined
          ? (parseRemoteThreadLink(parsed.targetThreadId) ??
            remoteSessionIdentity(parsed.targetThreadId))
          : undefined;
      const remoteRoom =
        parsed.roomId !== undefined ? remoteGroupRoomIdentity(parsed.roomId) : undefined;

      // Cross-host filter mismatch (e.g. local thread + remote room or two different peers).
      const hasLocalThreadFilter =
        parsed.targetThreadId !== undefined && remoteThread === undefined;
      const hasLocalRoomFilter = parsed.roomId !== undefined && remoteRoom === undefined;
      if (
        (remoteThread && remoteRoom && remoteThread.hostId !== remoteRoom.hostId) ||
        (remoteThread && hasLocalRoomFilter) ||
        (remoteRoom && hasLocalThreadFilter)
      ) {
        return { schedules: [] };
      }

      const targetedRemoteHostId = remoteThread?.hostId ?? remoteRoom?.hostId;
      if (targetedRemoteHostId !== undefined) {
        const peer = this.remotePeers?.peer(targetedRemoteHostId);
        if (!peer || !peer.online || peer.schedules === false) {
          return { schedules: [] };
        }
        const nativeParams = parseOrThrow(schedulesListParamsSchema, {
          ...(remoteThread ? { targetThreadId: remoteThread.threadId } : {}),
          ...(remoteRoom ? { roomId: remoteRoom.roomId } : {}),
          ...(parsed.status !== undefined ? { status: parsed.status } : {}),
        });
        try {
          const remoteResult = schedulesListResultSchema.parse(
            await this.requestRemoteList(peer, nativeParams),
          );
          return {
            schedules: remoteResult.schedules.map((record) =>
              projectRemoteSchedule(peer.hostId, record),
            ),
          };
        } catch (error) {
          if (isUnsupportedScheduleMethodError(error)) return { schedules: [] };
          throw error;
        }
      }

      const localParams = parseOrThrow(schedulesListParamsSchema, {
        ...(parsed.targetThreadId !== undefined ? { targetThreadId: parsed.targetThreadId } : {}),
        ...(parsed.roomId !== undefined ? { roomId: parsed.roomId } : {}),
        ...(parsed.status !== undefined ? { status: parsed.status } : {}),
      });

      const localPromise = (async (): Promise<ScheduleRecord[]> => {
        try {
          const localResult = schedulesListResultSchema.parse(
            await this.host.request(SCHEDULES_LIST_METHOD, localParams),
          );
          return localResult.schedules;
        } catch (error) {
          if (isUnsupportedScheduleMethodError(error)) return [];
          throw error;
        }
      })();

      if (hasLocalThreadFilter || hasLocalRoomFilter) {
        return { schedules: await localPromise };
      }

      const onlinePeers = (this.remotePeers?.peers() ?? []).filter(
        (peer) => peer.online && peer.schedules !== false,
      );
      const onlineHostIds = new Set(onlinePeers.map((peer) => peer.hostId));
      for (const hostId of [...this.remoteSchedulesCache.keys()]) {
        if (!onlineHostIds.has(hostId)) {
          this.remoteSchedulesCache.delete(hostId);
        }
      }

      const remoteParams = parsed.status !== undefined ? { status: parsed.status } : {};
      const failedHostIds: string[] = [];
      const [localSchedules, remoteBatches] = await Promise.all([
        localPromise,
        Promise.all(
          onlinePeers.map(async (peer) => {
            try {
              const result = schedulesListResultSchema.parse(
                await this.requestRemoteList(peer, remoteParams),
              );
              const projected = result.schedules.map((record) =>
                projectRemoteSchedule(peer.hostId, record),
              );
              if (parsed.status === undefined) {
                this.remoteSchedulesCache.set(peer.hostId, projected);
              }
              return projected;
            } catch (error) {
              if (isUnsupportedScheduleMethodError(error)) {
                this.remoteSchedulesCache.delete(peer.hostId);
                return [] as ScheduleRecord[];
              }
              failedHostIds.push(peer.hostId);
              const cached = this.remoteSchedulesCache.get(peer.hostId) ?? [];
              return parsed.status === undefined
                ? [...cached]
                : cached.filter((record) => record.status === parsed.status);
            }
          }),
        ),
      ]);

      const schedules = [...localSchedules, ...remoteBatches.flat()].sort(
        (a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id),
      );
      return failedHostIds.length > 0 ? { schedules, failedHostIds } : { schedules };
    });

    rpc.register(SCHEDULES_GET_METHOD, async (args) => {
      const parsed = parseOrThrow(webIdParamsSchema, args);
      const { peer, nativeId } = this.resolveTarget(parsed.id);
      const result = schedulesGetResultSchema.parse(
        await (peer?.host ?? this.host).request(SCHEDULES_GET_METHOD, { id: nativeId }),
      );
      return {
        schedule:
          peer !== undefined && result.schedule !== null
            ? projectRemoteSchedule(peer.hostId, result.schedule)
            : result.schedule,
      };
    });

    rpc.register(SCHEDULES_CREATE_METHOD, async (args) => {
      if (!args || typeof args !== "object" || Array.isArray(args)) {
        throw new RpcError("schedules/invalid", "Invalid Schedule create request.");
      }
      const { hostId: rawHostId, ...rest } = args as Record<string, unknown>;
      let explicitHostId: string | undefined;
      if (rawHostId !== undefined && rawHostId !== "local") {
        if (typeof rawHostId !== "string") {
          throw new RpcError("schedules/invalid", "Invalid hostId.");
        }
        explicitHostId = rawHostId;
      }
      const { target, resolvedHostId } = this.unwrapTargetForHost(rest.target, explicitHostId);
      const peer =
        resolvedHostId !== undefined ? this.requireOnlineSchedulePeer(resolvedHostId) : undefined;
      const nativeParams = parseOrThrow(schedulesCreateParamsSchema, { ...rest, target });
      const watermark = this.captureRealtimeWatermark();
      const result = schedulesCreateResultSchema.parse(
        await (peer?.host ?? this.host).request(SCHEDULES_CREATE_METHOD, nativeParams),
      );
      const schedule =
        peer !== undefined ? projectRemoteSchedule(peer.hostId, result.schedule) : result.schedule;
      this.emitChangedAfterWrite(
        schedule.id,
        watermark,
        Boolean((peer?.host ?? this.host).realtime),
      );
      return { schedule };
    });

    rpc.register(SCHEDULES_UPDATE_METHOD, async (args) => {
      if (!args || typeof args !== "object" || Array.isArray(args)) {
        throw new RpcError("schedules/invalid", "Invalid Schedule update request.");
      }
      const raw = args as Record<string, unknown>;
      if (typeof raw.id !== "string" || !raw.id) {
        throw new RpcError("schedules/invalid", "Schedule id is required.");
      }
      const { peer, nativeId } = this.resolveTarget(raw.id);
      let unwrappedTarget: unknown = raw.target;
      if (raw.target !== undefined) {
        const unwrapped = this.unwrapTargetForHost(raw.target, peer?.hostId);
        if (unwrapped.resolvedHostId !== peer?.hostId) {
          throw new RpcError(
            "schedules/invalid",
            "Updated Schedule target must stay on the same Host.",
          );
        }
        unwrappedTarget = unwrapped.target;
      }
      const nativeParams = parseOrThrow(schedulesUpdateParamsSchema, {
        ...raw,
        id: nativeId,
        ...(raw.target !== undefined ? { target: unwrappedTarget } : {}),
      });
      const watermark = this.captureRealtimeWatermark(raw.id);
      const result = schedulesUpdateResultSchema.parse(
        await (peer?.host ?? this.host).request(SCHEDULES_UPDATE_METHOD, nativeParams),
      );
      const schedule =
        peer !== undefined ? projectRemoteSchedule(peer.hostId, result.schedule) : result.schedule;
      this.emitChangedAfterWrite(
        schedule.id,
        watermark,
        Boolean((peer?.host ?? this.host).realtime),
      );
      return { schedule };
    });

    rpc.register(SCHEDULES_DELETE_METHOD, async (args) => {
      const parsed = parseOrThrow(webIdParamsSchema, args);
      const { peer, nativeId } = this.resolveTarget(parsed.id);
      const watermark = this.captureRealtimeWatermark(parsed.id);
      const result = schedulesDeleteResultSchema.parse(
        await (peer?.host ?? this.host).request(SCHEDULES_DELETE_METHOD, { id: nativeId }),
      );
      if (result.deleted) {
        this.emitChangedAfterWrite(
          parsed.id,
          watermark,
          Boolean((peer?.host ?? this.host).realtime),
        );
      }
      return result;
    });

    rpc.register(SCHEDULES_PAUSE_METHOD, async (args) => {
      const parsed = parseOrThrow(webIdParamsSchema, args);
      const { peer, nativeId } = this.resolveTarget(parsed.id);
      const watermark = this.captureRealtimeWatermark(parsed.id);
      const result = schedulesPauseResultSchema.parse(
        await (peer?.host ?? this.host).request(SCHEDULES_PAUSE_METHOD, { id: nativeId }),
      );
      const schedule =
        peer !== undefined ? projectRemoteSchedule(peer.hostId, result.schedule) : result.schedule;
      this.emitChangedAfterWrite(
        schedule.id,
        watermark,
        Boolean((peer?.host ?? this.host).realtime),
      );
      return { schedule };
    });

    rpc.register(SCHEDULES_RESUME_METHOD, async (args) => {
      const parsed = parseOrThrow(webIdParamsSchema, args);
      const { peer, nativeId } = this.resolveTarget(parsed.id);
      const watermark = this.captureRealtimeWatermark(parsed.id);
      const result = schedulesResumeResultSchema.parse(
        await (peer?.host ?? this.host).request(SCHEDULES_RESUME_METHOD, { id: nativeId }),
      );
      const schedule =
        peer !== undefined ? projectRemoteSchedule(peer.hostId, result.schedule) : result.schedule;
      this.emitChangedAfterWrite(
        schedule.id,
        watermark,
        Boolean((peer?.host ?? this.host).realtime),
      );
      return { schedule };
    });

    rpc.register(SCHEDULES_RUN_NOW_METHOD, async (args) => {
      const parsed = parseOrThrow(webIdParamsSchema, args);
      const { peer, nativeId } = this.resolveTarget(parsed.id);
      const watermark = this.captureRealtimeWatermark(parsed.id);
      const result = schedulesRunNowResultSchema.parse(
        await (peer?.host ?? this.host).request(SCHEDULES_RUN_NOW_METHOD, { id: nativeId }),
      );
      this.emitChangedAfterWrite(parsed.id, watermark, Boolean((peer?.host ?? this.host).realtime));
      return result;
    });

    rpc.register(SCHEDULES_RUNS_LIST_METHOD, async (args) => {
      const parsed = parseOrThrow(webRunsListParamsSchema, args);
      const { peer, nativeId } = this.resolveTarget(parsed.scheduleId);
      const nativeParams = parseOrThrow(schedulesRunsListParamsSchema, {
        scheduleId: nativeId,
        ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
      });
      const result = schedulesRunsListResultSchema.parse(
        await (peer?.host ?? this.host).request(SCHEDULES_RUNS_LIST_METHOD, nativeParams),
      );
      return {
        runs:
          peer !== undefined
            ? result.runs.map((run) => projectRemoteRun(peer.hostId, run))
            : result.runs,
      };
    });

    rpc.register(SCHEDULES_RESET_BINDING_METHOD, async (args) => {
      const parsed = parseOrThrow(webIdParamsSchema, args);
      const { peer, nativeId } = this.resolveTarget(parsed.id);
      const watermark = this.captureRealtimeWatermark(parsed.id);
      const result = schedulesResetBindingResultSchema.parse(
        await (peer?.host ?? this.host).request(SCHEDULES_RESET_BINDING_METHOD, { id: nativeId }),
      );
      const schedule =
        peer !== undefined ? projectRemoteSchedule(peer.hostId, result.schedule) : result.schedule;
      this.emitChangedAfterWrite(
        schedule.id,
        watermark,
        Boolean((peer?.host ?? this.host).realtime),
      );
      return { schedule };
    });
  }

  close(): void {
    this.closed = true;
    this.remoteSchedulesCache.clear();
    this.unsubscribe?.();
    this.unsubscribeRemote?.();
  }
}

export function createWebSchedules(
  host: ScheduleHostClient,
  events: Pick<EventHub, "emit">,
  peerManager: {
    schedulePeers(): readonly RemoteSchedulePeer[];
    schedulePeer(hostId: string): RemoteSchedulePeer | undefined;
    onScheduleChange(
      listener: (event: { hostId: string; scheduleId?: string }) => void,
    ): () => void;
  },
): WebSchedules {
  return new WebSchedules(host, events, {
    peers: () => peerManager.schedulePeers(),
    peer: (hostId) => peerManager.schedulePeer(hostId),
    subscribe: (listener) => peerManager.onScheduleChange(listener),
  });
}
