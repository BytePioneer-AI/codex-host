import type { GroupRoom } from "@codexhost/shared-contracts";

export interface WebGroupsSidebarVisibility {
  readonly hiddenIds: ReadonlySet<string>;
  readonly visibleIds: ReadonlySet<string>;
  /** Member thread IDs whose routine standalone completion notifications should be muted when enabled. */
  readonly mutedMemberIds?: ReadonlySet<string>;
  /** Subset of `mutedMemberIds` representing a remote leader/unled member in a local room that is the sole active steerTarget and may replay once the room settles. */
  readonly deferrableMutedMemberIds?: ReadonlySet<string>;
  /** Cached memberships are still useful for display, but cannot authorize search or cleanup. */
  readonly stale?: true;
}

/**
 * Classifies a standalone notification for `sessionId` against the latest sidebar visibility.
 * Stale muted decisions (including formerly hard-muted remote leaders when `groups/list`
 * transiently fails at room settlement) are deferred for reconfirmation rather than dropped.
 */
export function resolveGroupMemberSidebarMuteDecision(
  visibility: WebGroupsSidebarVisibility,
  sessionId: string,
): boolean | "defer" | "defer-stale" {
  if (visibility.deferrableMutedMemberIds?.has(sessionId) === true) {
    return visibility.stale ? "defer-stale" : "defer";
  }
  if (visibility.mutedMemberIds?.has(sessionId) === true) {
    return visibility.stale ? "defer-stale" : true;
  }
  return false;
}

/**
 * Sidebar visibility of group members, cached per room. Local rooms are read by overlapping
 * requests, so each read takes a sequence number and an older response never replaces a newer one.
 */
export class GroupSidebarVisibility {
  private readonly rooms = new Map<
    string,
    {
      readonly hidden: ReadonlySet<string>;
      readonly visible: ReadonlySet<string>;
      readonly mutedStandalone: ReadonlySet<string>;
      readonly deferrableStandalone: ReadonlySet<string>;
    }
  >();
  private seq = 0;
  private watermark = 0;
  private readonly roomWatermarks = new Map<string, number>();
  private hydrated = false;
  private hydrating: Promise<void> | undefined;
  private closed = false;

  constructor(
    private readonly isLocalRoom: (roomId: string) => boolean,
    /** Resolves to undefined when the Host does not support groups. */
    private readonly readLocalRooms: () => Promise<readonly GroupRoom[] | undefined>,
    private readonly onLocalHydrated?: () => void,
  ) {}

  /** Call before starting a local read, and pass the result to `applyLocal` or `acceptLocal`. */
  beginRead(): number {
    return ++this.seq;
  }

  invalidateLocal(): void {
    this.watermark = ++this.seq;
    this.roomWatermarks.clear();
    this.hydrated = false;
    this.hydrating = undefined;
  }

  /** A write to a local room supersedes the reads of it already in flight. */
  supersedeReads(roomId: string): void {
    if (this.isLocalRoom(roomId)) this.roomWatermarks.set(roomId, ++this.seq);
  }

  // A room read (including a missing room) supersedes only its own part of a slower list.
  acceptLocal(seq: number, roomId?: string): boolean {
    if (this.closed || seq < this.watermark) return false;
    if (roomId !== undefined) {
      if (seq < (this.roomWatermarks.get(roomId) ?? 0)) return false;
      this.roomWatermarks.set(roomId, seq);
    } else {
      this.watermark = seq;
      for (const [id, roomSeq] of this.roomWatermarks) {
        if (roomSeq <= seq) this.roomWatermarks.delete(id);
      }
    }
    return true;
  }

  applyLocal(seq: number, rooms: readonly GroupRoom[]): void {
    if (!this.acceptLocal(seq)) return;
    this.replace(rooms, this.isLocalRoom, this.roomWatermarks);
    this.hydrated = true;
    this.onLocalHydrated?.();
  }

  record(room: GroupRoom): void {
    const hidden = new Set<string>();
    const visible = new Set<string>();
    const mutedStandalone = new Set<string>();
    const deferrableStandalone = new Set<string>();
    const localRoom = this.isLocalRoom(room.roomId);
    const pendingWakesCount = room.pendingWakes?.length ?? 0;
    const steerTargets = room.steerTargets ?? [];
    const roomActive = pendingWakesCount > 0 || steerTargets.length > 0;
    for (const member of room.members) {
      if (member.status === "removed") continue;
      if (member.showInSidebar === false) hidden.add(member.threadId);
      else visible.add(member.threadId);
      const isRemoteStandaloneEligible =
        localRoom &&
        member.hostId !== undefined &&
        (room.leaderMemberId === undefined || room.leaderMemberId === member.memberId);
      if (!isRemoteStandaloneEligible || roomActive) {
        mutedStandalone.add(member.threadId);
        if (
          isRemoteStandaloneEligible &&
          pendingWakesCount === 0 &&
          steerTargets.length > 0 &&
          steerTargets.every((target) => target.memberId === member.memberId)
        ) {
          deferrableStandalone.add(member.threadId);
        }
      }
    }
    this.rooms.set(room.roomId, { hidden, visible, mutedStandalone, deferrableStandalone });
  }

  delete(roomId: string): void {
    this.rooms.delete(roomId);
  }

  replace(
    rooms: readonly GroupRoom[],
    predicate: (roomId: string) => boolean,
    newerRooms?: ReadonlyMap<string, number>,
  ): void {
    for (const roomId of this.rooms.keys()) {
      if (predicate(roomId) && !newerRooms?.has(roomId)) this.rooms.delete(roomId);
    }
    for (const room of rooms) {
      if (!newerRooms?.has(room.roomId)) this.record(room);
    }
  }

  snapshot(): WebGroupsSidebarVisibility {
    const hiddenIds = new Set<string>();
    const visibleIds = new Set<string>();
    const mutedMemberIds = new Set<string>();
    const deferrableMutedMemberIds = new Set<string>();
    const hardMutedIds = new Set<string>();
    for (const entry of this.rooms.values()) {
      for (const id of entry.visible) visibleIds.add(id);
      for (const id of entry.hidden) hiddenIds.add(id);
      for (const id of entry.mutedStandalone) {
        mutedMemberIds.add(id);
        if (!entry.deferrableStandalone.has(id)) hardMutedIds.add(id);
      }
      for (const id of entry.deferrableStandalone) deferrableMutedMemberIds.add(id);
    }
    for (const id of visibleIds) hiddenIds.delete(id);
    for (const id of hardMutedIds) deferrableMutedMemberIds.delete(id);
    const deferrable = deferrableMutedMemberIds.size > 0 ? { deferrableMutedMemberIds } : {};
    return this.hydrated
      ? { hiddenIds, visibleIds, mutedMemberIds, ...deferrable }
      : { hiddenIds, visibleIds, mutedMemberIds, ...deferrable, stale: true };
  }

  async ensure(): Promise<WebGroupsSidebarVisibility> {
    while (!this.hydrated && !this.closed) {
      const pending = (this.hydrating ??= this.hydrate());
      try {
        await pending;
      } finally {
        if (this.hydrating === pending) this.hydrating = undefined;
      }
    }
    return this.snapshot();
  }

  close(): void {
    this.closed = true;
  }

  private async hydrate(): Promise<void> {
    const seq = this.beginRead();
    let rooms: readonly GroupRoom[] | undefined;
    try {
      rooms = await this.readLocalRooms();
    } catch (error) {
      if (this.closed || seq < this.watermark) return;
      throw error;
    }
    if (rooms !== undefined) {
      this.applyLocal(seq, rooms);
    } else if (!this.closed && seq >= this.watermark) {
      this.watermark = seq;
      this.hydrated = true;
    }
  }
}
