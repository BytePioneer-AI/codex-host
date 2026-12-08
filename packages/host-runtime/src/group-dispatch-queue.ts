import type {
  GroupDispatchRecord,
  GroupDispatchStatus,
  GroupMessage,
} from "@codexhost/shared-contracts";

export interface DispatchWakeDirective {
  readonly dispatchId: string;
  readonly dispatchSeq: number;
  readonly requesterMemberId?: string | undefined;
  readonly freshContext: boolean;
  readonly taskSummary?: string | undefined;
  readonly internal: boolean;
}

export interface QueuedMemberDispatch {
  readonly dispatch: DispatchWakeDirective;
  readonly senderMemberId?: string | undefined;
  readonly epoch: number;
  readonly hop: number;
  readonly relayGeneration: number;
}

const MAX_TERMINAL_RECORDS_PER_ROOM = 100;
const TERMINAL_DISPATCH_STATUSES = new Set<GroupDispatchStatus>([
  "completed",
  "failed",
  "stopped",
  "removed",
  "rebound",
]);

export function isTerminalDispatchStatus(status: GroupDispatchStatus): boolean {
  return TERMINAL_DISPATCH_STATUSES.has(status);
}

const memberQueueKey = (roomId: string, memberId: string) => `${roomId}:${memberId}`;
const dispatchWaiterKey = (roomId: string, dispatchId: string) => `${roomId}:d:${dispatchId}`;
const roomAllWaiterKey = (roomId: string) => `${roomId}:all`;
const requesterDispatchWaiterKey = (
  roomId: string,
  requesterMemberId: string,
  dispatchId: string,
) => `${roomId}:r:${requesterMemberId}:d:${dispatchId}`;
const requesterRoomAllWaiterKey = (roomId: string, requesterMemberId: string) =>
  `${roomId}:r:${requesterMemberId}:all`;

/**
 * In-memory coordinator for per-member FIFO background dispatch queues, dispatch lifecycle
 * records, and synchronous waiter tracking within GroupRoomHost.
 */
export class GroupDispatchTracker {
  readonly #records = new Map<string, Map<string, GroupDispatchRecord>>();
  readonly #settledOrder = new Map<string, Set<string>>();
  readonly #queues = new Map<string, QueuedMemberDispatch[]>();
  readonly #activeWaiters = new Map<string, number>();
  readonly #requesterWaiters = new Map<string, number>();

  clear(): void {
    this.#records.clear();
    this.#settledOrder.clear();
    this.#queues.clear();
    this.#activeWaiters.clear();
    this.#requesterWaiters.clear();
  }

  record(roomId: string, entry: GroupDispatchRecord): GroupDispatchRecord {
    let map = this.#records.get(roomId);
    if (!map) {
      map = new Map();
      this.#records.set(roomId, map);
    }
    map.set(entry.dispatchId, entry);
    if (isTerminalDispatchStatus(entry.status)) {
      this.#recordSettled(roomId, entry.dispatchId);
    }
    this.#prune(roomId, map);
    return entry;
  }

  get(roomId: string, dispatchId: string): GroupDispatchRecord | undefined {
    return this.#records.get(roomId)?.get(dispatchId);
  }

  list(roomId: string): GroupDispatchRecord[] {
    const map = this.#records.get(roomId);
    if (!map || map.size === 0) return [];
    return [...map.values()];
  }

  activeCount(roomId: string): number {
    const map = this.#records.get(roomId);
    if (!map || map.size === 0) return 0;
    let count = 0;
    for (const record of map.values()) {
      if (!isTerminalDispatchStatus(record.status)) count += 1;
    }
    return count;
  }

  listActiveAndRecent(roomId: string, limit = 30): GroupDispatchRecord[] {
    const map = this.#records.get(roomId);
    if (!map || map.size === 0) return [];
    const active: GroupDispatchRecord[] = [];
    for (const item of map.values()) {
      if (!isTerminalDispatchStatus(item.status)) active.push(item);
    }
    const settledIds = [...(this.#settledOrder.get(roomId) ?? [])];
    const recentTerminal: GroupDispatchRecord[] = [];
    for (const id of settledIds.slice(Math.max(0, settledIds.length - limit))) {
      const rec = map.get(id);
      if (rec && isTerminalDispatchStatus(rec.status)) recentTerminal.push(rec);
    }
    return [...active, ...recentTerminal].sort((a, b) => a.dispatchSeq - b.dispatchSeq);
  }

  isTerminal(roomId: string, dispatchId: string): boolean {
    const current = this.#records.get(roomId)?.get(dispatchId);
    return current === undefined || isTerminalDispatchStatus(current.status);
  }

  update(
    roomId: string,
    dispatchId: string,
    patch: Partial<
      Pick<
        GroupDispatchRecord,
        "status" | "startedAt" | "completedAt" | "durationMs" | "reply" | "error"
      >
    >,
  ): GroupDispatchRecord | undefined {
    const map = this.#records.get(roomId);
    const current = map?.get(dispatchId);
    if (!map || !current) return undefined;
    // Never overwrite a terminal dispatch status (e.g. stopped/removed/rebound) back to running/completed.
    if (isTerminalDispatchStatus(current.status)) return current;
    const next: GroupDispatchRecord = { ...current, ...patch };
    map.set(dispatchId, next);
    if (isTerminalDispatchStatus(next.status)) {
      this.#recordSettled(roomId, dispatchId);
    }
    this.#prune(roomId, map);
    return next;
  }

  complete(
    roomId: string,
    dispatchId: string,
    completedAt: string,
    durationMs: number,
    reply?: GroupMessage,
  ): GroupDispatchRecord | undefined {
    return this.update(roomId, dispatchId, {
      status: "completed",
      completedAt,
      durationMs,
      ...(reply !== undefined ? { reply } : {}),
    });
  }

  enqueue(roomId: string, memberId: string, item: QueuedMemberDispatch): number {
    const key = memberQueueKey(roomId, memberId);
    let queue = this.#queues.get(key);
    if (!queue) {
      queue = [];
      this.#queues.set(key, queue);
    }
    queue.push(item);
    return queue.length;
  }

  unshift(roomId: string, memberId: string, item: QueuedMemberDispatch): number {
    const key = memberQueueKey(roomId, memberId);
    let queue = this.#queues.get(key);
    if (!queue) {
      queue = [];
      this.#queues.set(key, queue);
    }
    queue.unshift(item);
    return queue.length;
  }

  peek(roomId: string, memberId: string): QueuedMemberDispatch | undefined {
    return this.#queues.get(memberQueueKey(roomId, memberId))?.[0];
  }

  dequeue(roomId: string, memberId: string): QueuedMemberDispatch | undefined {
    const key = memberQueueKey(roomId, memberId);
    const queue = this.#queues.get(key);
    if (!queue || queue.length === 0) return undefined;
    const next = queue.shift();
    if (queue.length === 0) this.#queues.delete(key);
    return next;
  }

  queuedCount(roomId: string, memberId: string): number {
    return this.#queues.get(memberQueueKey(roomId, memberId))?.length ?? 0;
  }

  markMemberTerminated(
    roomId: string,
    memberId: string,
    terminalStatus: "stopped" | "removed" | "rebound",
    completedAt: string,
  ): string[] {
    const clearedIds: string[] = [];
    const key = memberQueueKey(roomId, memberId);
    const queue = this.#queues.get(key);
    if (queue) {
      for (const item of queue) {
        clearedIds.push(item.dispatch.dispatchId);
        this.update(roomId, item.dispatch.dispatchId, {
          status: terminalStatus,
          completedAt,
        });
      }
      this.#queues.delete(key);
    }
    const map = this.#records.get(roomId);
    if (map) {
      let settledAny = false;
      for (const record of map.values()) {
        if (record.targetMemberId === memberId && !isTerminalDispatchStatus(record.status)) {
          clearedIds.push(record.dispatchId);
          map.set(record.dispatchId, {
            ...record,
            status: terminalStatus,
            completedAt,
          });
          this.#recordSettled(roomId, record.dispatchId);
          settledAny = true;
        }
      }
      if (settledAny) this.#prune(roomId, map);
    }
    return [...new Set(clearedIds)];
  }

  markRoomStopped(roomId: string, completedAt: string): string[] {
    const clearedMemberIds = new Set<string>();
    const prefix = `${roomId}:`;
    for (const [key, queue] of [...this.#queues.entries()]) {
      if (!key.startsWith(prefix)) continue;
      const memberId = key.slice(prefix.length);
      if (queue.length > 0) clearedMemberIds.add(memberId);
      for (const item of queue) {
        this.update(roomId, item.dispatch.dispatchId, {
          status: "stopped",
          completedAt,
        });
      }
      this.#queues.delete(key);
    }
    const map = this.#records.get(roomId);
    if (map) {
      let settledAny = false;
      for (const record of map.values()) {
        if (!isTerminalDispatchStatus(record.status)) {
          clearedMemberIds.add(record.targetMemberId);
          map.set(record.dispatchId, {
            ...record,
            status: "stopped",
            completedAt,
          });
          this.#recordSettled(roomId, record.dispatchId);
          settledAny = true;
        }
      }
      if (settledAny) this.#prune(roomId, map);
    }
    return [...clearedMemberIds];
  }

  deleteRoom(roomId: string): void {
    this.#records.delete(roomId);
    this.#settledOrder.delete(roomId);
    const prefix = `${roomId}:`;
    for (const key of [...this.#queues.keys()]) {
      if (key.startsWith(prefix)) this.#queues.delete(key);
    }
  }

  registerWaiter(roomId: string, dispatchId?: string, requesterMemberId?: string): () => void {
    const key =
      dispatchId !== undefined ? dispatchWaiterKey(roomId, dispatchId) : roomAllWaiterKey(roomId);
    this.#activeWaiters.set(key, (this.#activeWaiters.get(key) ?? 0) + 1);
    const requesterKey =
      requesterMemberId !== undefined
        ? dispatchId !== undefined
          ? requesterDispatchWaiterKey(roomId, requesterMemberId, dispatchId)
          : requesterRoomAllWaiterKey(roomId, requesterMemberId)
        : undefined;
    if (requesterKey !== undefined) {
      this.#requesterWaiters.set(requesterKey, (this.#requesterWaiters.get(requesterKey) ?? 0) + 1);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (requesterKey !== undefined) {
        const currentReq = this.#requesterWaiters.get(requesterKey) ?? 0;
        if (currentReq <= 1) this.#requesterWaiters.delete(requesterKey);
        else this.#requesterWaiters.set(requesterKey, currentReq - 1);
      }
      const current = this.#activeWaiters.get(key) ?? 0;
      if (current <= 1) {
        this.#activeWaiters.delete(key);
        const map = this.#records.get(roomId);
        if (map) this.#prune(roomId, map);
      } else {
        this.#activeWaiters.set(key, current - 1);
      }
    };
  }

  hasActiveWaiter(roomId: string, dispatchId: string): boolean {
    return (
      (this.#activeWaiters.get(dispatchWaiterKey(roomId, dispatchId)) ?? 0) > 0 ||
      (this.#activeWaiters.get(roomAllWaiterKey(roomId)) ?? 0) > 0
    );
  }

  hasActiveRequesterWaiter(roomId: string, dispatchId: string, requesterMemberId: string): boolean {
    return (
      (this.#requesterWaiters.get(
        requesterDispatchWaiterKey(roomId, requesterMemberId, dispatchId),
      ) ?? 0) > 0 ||
      (this.#requesterWaiters.get(requesterRoomAllWaiterKey(roomId, requesterMemberId)) ?? 0) > 0
    );
  }

  #recordSettled(roomId: string, dispatchId: string): void {
    let settled = this.#settledOrder.get(roomId);
    if (!settled) {
      settled = new Set();
      this.#settledOrder.set(roomId, settled);
    }
    settled.delete(dispatchId);
    settled.add(dispatchId);
  }

  #prune(roomId: string, map: Map<string, GroupDispatchRecord>): void {
    const settled = this.#settledOrder.get(roomId);
    if (!settled || settled.size <= MAX_TERMINAL_RECORDS_PER_ROOM) return;
    // Drop stale or non-terminal ids first so the retention window count is accurate.
    for (const id of settled) {
      const record = map.get(id);
      if (!record || !isTerminalDispatchStatus(record.status)) {
        settled.delete(id);
      }
    }
    if (settled.size <= MAX_TERMINAL_RECORDS_PER_ROOM) {
      if (settled.size === 0) this.#settledOrder.delete(roomId);
      return;
    }
    // Always protect the newest MAX_TERMINAL_RECORDS_PER_ROOM settled records.
    // Older records outside that window stay only while actively waited on.
    const cutoff = settled.size - MAX_TERMINAL_RECORDS_PER_ROOM;
    let index = 0;
    for (const id of settled) {
      if (index >= cutoff) break;
      index++;
      if (this.hasActiveWaiter(roomId, id)) continue;
      map.delete(id);
      settled.delete(id);
    }
    if (settled.size === 0) this.#settledOrder.delete(roomId);
  }
}
