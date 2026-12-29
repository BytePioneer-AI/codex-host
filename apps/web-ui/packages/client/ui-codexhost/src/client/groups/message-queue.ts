/**
 * Unified dynamic-decrement message queue for Group Chat:
 * - State 1 (unsent composer queue): holds a message only when its resolved target set is non-empty
 *   and every target member is busy (`running`, `needs-you`, backend `pendingWakes`, or short
 *   `awakenedBarrier`). As soon as any target member becomes idle (or the user clicks "Send now"),
 *   the head item is dispatched atomically under a per-room concurrency lock.
 * - State 2 (posted pending-delivery projection): derives already-posted messages that still have
 *   busy members waiting in `room.pendingWakes`, updating live as each member drains and leaves
 *   `pendingWakes` (e.g. 3 waiting -> 2 -> 1 -> auto-cleared), surviving page refreshes.
 */
import {
  composeAnnotatedMessage,
  type ResponseAnnotation,
} from "@codexhost/shared-contracts/annotations";
import type {
  GroupAttachment,
  GroupMember,
  GroupMessage,
  GroupPendingWake,
  GroupRoom,
} from "@codexhost/shared-contracts";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionStatusSnapshot } from "@deepseek-ai/dsh-client-ui-session/client";
import type { GroupDraftAnnotation } from "./composer-drafts.ts";
import { deriveMemberRuntimeStatus, type GroupPendingInteractionKind } from "./derive.ts";
import {
  deriveGroupComposerReplyTarget,
  hasGroupSteerMention,
  reconcileMentionSpans,
  serializeMentionDraft,
  type GroupReplyTargetResolution,
  type MentionDraft,
} from "./reply-target.ts";

export const GROUP_AWAKENED_BARRIER_MS = 1_500;

export type GroupMemberBusyReason = "running" | "needs-you" | "pending";

export interface GroupWaitingMember {
  readonly member: GroupMember;
  readonly reason: GroupMemberBusyReason;
  readonly pendingKind?: GroupPendingInteractionKind | undefined;
  readonly triggerSeq?: number | undefined;
}

export interface GroupMessageWaitEvaluation {
  readonly target: GroupReplyTargetResolution;
  readonly waitingMembers: readonly GroupWaitingMember[];
  readonly readyMembers: readonly GroupMember[];
  /**
   * True only when target members exist and ALL of them are currently busy.
   * When at least one target member is idle (or target set is empty), sends immediately.
   */
  readonly shouldQueue: boolean;
}

export interface GroupPendingDeliveryItem {
  readonly id: string;
  readonly triggerSeq?: number | undefined;
  readonly message: GroupMessage | null;
  readonly waitingMembers: readonly GroupWaitingMember[];
  readonly isRelay: boolean;
}

export interface GroupQueuedMessage {
  readonly id: string;
  readonly roomId: string;
  readonly draft: MentionDraft;
  readonly content: string;
  readonly bodyContent: string;
  readonly attachments: readonly GroupAttachment[];
  readonly annotations: readonly GroupDraftAnnotation[];
  readonly artifactAnnotationBlock?: string | undefined;
  readonly replyToSeq?: number | undefined;
  readonly replyToMemberId?: string | undefined;
  readonly replyWake?: boolean | undefined;
  readonly private?: boolean | undefined;
  readonly createdAt: number;
  readonly sending?: boolean | undefined;
  readonly error?: string | null | undefined;
}

export interface GroupQueuedMessageInput {
  readonly draft: MentionDraft;
  readonly content: string;
  readonly bodyContent: string;
  readonly attachments?: readonly GroupAttachment[] | undefined;
  readonly annotations?: readonly GroupDraftAnnotation[] | undefined;
  readonly artifactAnnotationBlock?: string | undefined;
  readonly replyToSeq?: number | undefined;
  readonly replyToMemberId?: string | undefined;
  readonly replyWake?: boolean | undefined;
  readonly private?: boolean | undefined;
}

export interface GroupRoomQueueSnapshot {
  readonly items: readonly GroupQueuedMessage[];
  readonly dispatching: boolean;
  readonly paused: boolean;
  readonly editingId: string | null;
  readonly awakenedVersion: number;
}

export const EMPTY_GROUP_ROOM_QUEUE: GroupRoomQueueSnapshot = Object.freeze({
  items: Object.freeze([]),
  dispatching: false,
  paused: false,
  editingId: null,
  awakenedVersion: 0,
});

type WaitRoom = Pick<
  GroupRoom,
  | "members"
  | "unmentionedPolicy"
  | "unmentionedMemberId"
  | "lastSpeakerMemberId"
  | "pendingWakes"
  | "steerTargets"
>;

/**
 * Evaluate whether an outgoing group message should enter State 1 (unsent composer queue) or post
 * immediately. Idle targets are never blocked: only all-busy non-empty target sets queue.
 */
export function evaluateGroupMessageWaitState(input: {
  readonly room: WaitRoom;
  readonly content: string;
  readonly replyToMemberId?: string | undefined;
  readonly replyWake?: boolean | undefined;
  readonly sessionList: SessionListState;
  readonly sessionStatuses: SessionStatusSnapshot;
  readonly recentlyAwakenedMemberIds?: ReadonlySet<string> | undefined;
}): GroupMessageWaitEvaluation {
  const {
    room,
    content,
    replyToMemberId,
    replyWake,
    sessionList,
    sessionStatuses,
    recentlyAwakenedMemberIds,
  } = input;
  const target = deriveGroupComposerReplyTarget({ room, content, replyToMemberId, replyWake });
  if (target.members.length === 0) {
    return { target, waitingMembers: [], readyMembers: [], shouldQueue: false };
  }
  const pendingByMemberId = new Map<string, GroupPendingWake>();
  for (const wake of room.pendingWakes ?? []) {
    pendingByMemberId.set(wake.memberId, wake);
  }

  const waitingMembers: GroupWaitingMember[] = [];
  const readyMembers: GroupMember[] = [];
  for (const member of target.members) {
    const runtime = deriveMemberRuntimeStatus(member, sessionList, sessionStatuses);
    if (runtime.status === "needs-you") {
      waitingMembers.push({
        member,
        reason: "needs-you",
        ...(runtime.pendingKind !== undefined ? { pendingKind: runtime.pendingKind } : {}),
      });
      continue;
    }
    if (
      runtime.status === "running" ||
      room.steerTargets?.some((t) => t.memberId === member.memberId)
    ) {
      waitingMembers.push({ member, reason: "running" });
      continue;
    }
    const pendingWake = pendingByMemberId.get(member.memberId);
    if (pendingWake !== undefined) {
      waitingMembers.push({
        member,
        reason: "pending",
        ...(pendingWake.triggerSeq !== undefined ? { triggerSeq: pendingWake.triggerSeq } : {}),
      });
      continue;
    }
    if (recentlyAwakenedMemberIds?.has(member.memberId)) {
      waitingMembers.push({ member, reason: "running" });
      continue;
    }
    readyMembers.push(member);
  }
  return {
    target,
    waitingMembers,
    readyMembers,
    shouldQueue:
      waitingMembers.length > 0 && readyMembers.length === 0 && !hasGroupSteerMention(content),
  };
}

/**
 * Derive State 2 queue entries (already-posted room messages still waiting for remaining busy
 * members to drain) directly from `room.pendingWakes`, `room.members`, and loaded `messages`.
 */
export function deriveGroupPendingDeliveries(input: {
  readonly room: Pick<GroupRoom, "members" | "pendingWakes">;
  readonly messages: readonly GroupMessage[];
  readonly sessionList: SessionListState;
  readonly sessionStatuses: SessionStatusSnapshot;
}): readonly GroupPendingDeliveryItem[] {
  const { room, messages, sessionList, sessionStatuses } = input;
  const pendingWakes = room.pendingWakes;
  if (pendingWakes === undefined || pendingWakes.length === 0) return [];

  const memberById = new Map<string, GroupMember>();
  const memberOrder = new Map<string, number>();
  room.members.forEach((member, index) => {
    if (member.status !== "active") return;
    memberById.set(member.memberId, member);
    memberOrder.set(member.memberId, index);
  });

  const messageBySeq = new Map<number, GroupMessage>();
  for (const message of messages) {
    messageBySeq.set(message.seq, message);
  }

  interface MutableGroup {
    readonly id: string;
    readonly triggerSeq?: number | undefined;
    readonly message: GroupMessage | null;
    readonly membersById: Map<string, GroupWaitingMember>;
    allHopsPositive: boolean;
  }

  const groups = new Map<string, MutableGroup>();
  for (const wake of pendingWakes) {
    const member = memberById.get(wake.memberId);
    if (member === undefined) continue;

    let resolvedSeq = wake.triggerSeq;
    let matchedMessage = resolvedSeq !== undefined ? (messageBySeq.get(resolvedSeq) ?? null) : null;
    if (resolvedSeq === undefined) {
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const candidate = messages[i]!;
        if (candidate.seq <= member.lastDeliveredSeq) break;
        if (candidate.senderType !== "user") continue;
        if (
          candidate.mentionAll === true ||
          candidate.mentionedMemberIds.includes(member.memberId)
        ) {
          resolvedSeq = candidate.seq;
          matchedMessage = candidate;
          break;
        }
      }
    }

    const runtime = deriveMemberRuntimeStatus(member, sessionList, sessionStatuses);
    const waitingEntry: GroupWaitingMember =
      runtime.status === "needs-you"
        ? {
            member,
            reason: "needs-you",
            ...(runtime.pendingKind !== undefined ? { pendingKind: runtime.pendingKind } : {}),
            ...(resolvedSeq !== undefined ? { triggerSeq: resolvedSeq } : {}),
          }
        : runtime.status === "running"
          ? {
              member,
              reason: "running",
              ...(resolvedSeq !== undefined ? { triggerSeq: resolvedSeq } : {}),
            }
          : {
              member,
              reason: "pending",
              ...(resolvedSeq !== undefined ? { triggerSeq: resolvedSeq } : {}),
            };

    const groupId =
      resolvedSeq !== undefined ? `pending-seq-${String(resolvedSeq)}` : "pending-unmatched";
    let group = groups.get(groupId);
    if (group === undefined) {
      group = {
        id: groupId,
        ...(resolvedSeq !== undefined ? { triggerSeq: resolvedSeq } : {}),
        message: matchedMessage,
        membersById: new Map(),
        allHopsPositive: wake.hop > 0,
      };
      groups.set(groupId, group);
    } else if (wake.hop === 0) {
      group.allHopsPositive = false;
    }
    group.membersById.set(member.memberId, waitingEntry);
  }

  const result: GroupPendingDeliveryItem[] = [...groups.values()]
    .map((group) => {
      const waitingMembers = [...group.membersById.values()].sort(
        (a, b) =>
          (memberOrder.get(a.member.memberId) ?? Number.MAX_SAFE_INTEGER) -
          (memberOrder.get(b.member.memberId) ?? Number.MAX_SAFE_INTEGER),
      );
      return {
        id: group.id,
        ...(group.triggerSeq !== undefined ? { triggerSeq: group.triggerSeq } : {}),
        message: group.message,
        waitingMembers,
        isRelay: group.message?.senderType === "agent" || group.allHopsPositive,
      };
    })
    .sort((a, b) => {
      if (a.triggerSeq !== undefined && b.triggerSeq !== undefined) {
        return a.triggerSeq - b.triggerSeq;
      }
      if (a.triggerSeq !== undefined) return -1;
      if (b.triggerSeq !== undefined) return 1;
      return a.id.localeCompare(b.id);
    });

  return result;
}

/** Rebuild serialized content after an inline text edit on a State 1 queued group message. */
export function buildEditedQueuedMessage(
  item: Pick<GroupQueuedMessage, "draft" | "annotations" | "artifactAnnotationBlock">,
  nextText: string,
  members: readonly GroupMember[],
): {
  readonly draft: MentionDraft;
  readonly bodyContent: string;
  readonly content: string;
} {
  const nextSpans = reconcileMentionSpans(item.draft.text, nextText, item.draft.spans);
  const nextDraft: MentionDraft = { text: nextText, spans: nextSpans };
  const bodyContent = serializeMentionDraft(nextDraft, members);
  const annotatedContent =
    item.annotations.length > 0
      ? composeAnnotatedMessage(
          item.annotations.map(({ text, annotation, from, seq }): ResponseAnnotation => ({
            text,
            ...(annotation === undefined ? {} : { annotation }),
            ...(from === undefined ? {} : { from }),
            ...(seq === undefined ? {} : { seq }),
          })),
          bodyContent,
        )
      : bodyContent;
  const artifactBlock = item.artifactAnnotationBlock?.trim();
  const content =
    artifactBlock && artifactBlock.length > 0
      ? annotatedContent.trim().length > 0
        ? `${annotatedContent}\n\n${artifactBlock}`
        : artifactBlock
      : annotatedContent;
  return { draft: nextDraft, bodyContent, content };
}

interface AwakenedBarrierEntry {
  readonly expiresAt: number;
  seenBusy: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
}

export class GroupMessageQueueStore {
  private readonly itemsByRoom = new Map<string, readonly GroupQueuedMessage[]>();
  private readonly dispatchingRooms = new Set<string>();
  private readonly pausedRooms = new Set<string>();
  private readonly editingByRoom = new Map<string, string | null>();
  private readonly awakenedByRoom = new Map<string, Map<string, AwakenedBarrierEntry>>();
  private readonly awakenedVersionByRoom = new Map<string, number>();
  private readonly snapshotsByRoom = new Map<string, GroupRoomQueueSnapshot>();
  private readonly listenersByRoom = new Map<string, Set<() => void>>();
  private itemSeq = 0;
  private disposed = false;

  subscribe(roomId: string, listener: () => void): () => void {
    let set = this.listenersByRoom.get(roomId);
    if (set === undefined) {
      set = new Set();
      this.listenersByRoom.set(roomId, set);
    }
    set.add(listener);
    return () => {
      const current = this.listenersByRoom.get(roomId);
      if (current === undefined) return;
      current.delete(listener);
      if (current.size === 0) this.listenersByRoom.delete(roomId);
    };
  }

  getSnapshot(roomId: string): GroupRoomQueueSnapshot {
    return this.snapshotsByRoom.get(roomId) ?? EMPTY_GROUP_ROOM_QUEUE;
  }

  isDispatching(roomId: string): boolean {
    return this.dispatchingRooms.has(roomId);
  }

  isPaused(roomId: string): boolean {
    return this.pausedRooms.has(roomId);
  }

  pauseRoom(roomId: string): void {
    if (this.disposed) return;
    const items = this.itemsByRoom.get(roomId);
    if (items === undefined || items.length === 0) return;
    if (this.pausedRooms.has(roomId)) return;
    this.pausedRooms.add(roomId);
    this.commitRoom(roomId);
  }

  resumeRoom(roomId: string): void {
    if (this.disposed) return;
    if (!this.pausedRooms.delete(roomId)) return;
    this.commitRoom(roomId);
  }

  enqueue(roomId: string, input: GroupQueuedMessageInput): GroupQueuedMessage {
    this.itemSeq += 1;
    const item: GroupQueuedMessage = {
      id: `gq-${String(this.itemSeq)}`,
      roomId,
      draft: input.draft,
      content: input.content,
      bodyContent: input.bodyContent,
      attachments: input.attachments ? [...input.attachments] : [],
      annotations: input.annotations ? [...input.annotations] : [],
      ...(input.artifactAnnotationBlock !== undefined
        ? { artifactAnnotationBlock: input.artifactAnnotationBlock }
        : {}),
      ...(input.replyToSeq === undefined ? {} : { replyToSeq: input.replyToSeq }),
      ...(input.replyToMemberId === undefined ? {} : { replyToMemberId: input.replyToMemberId }),
      ...(input.replyWake === false ? { replyWake: false } : {}),
      ...(input.private === true ? { private: true } : {}),
      createdAt: Date.now(),
      sending: false,
      error: null,
    };
    const prev = this.itemsByRoom.get(roomId) ?? [];
    this.itemsByRoom.set(roomId, [...prev, item]);
    this.commitRoom(roomId);
    return item;
  }

  updateItem(
    roomId: string,
    itemId: string,
    patch: {
      readonly draft: MentionDraft;
      readonly bodyContent: string;
      readonly content: string;
    },
  ): boolean {
    if (this.disposed) return false;
    const prev = this.itemsByRoom.get(roomId);
    if (prev === undefined) return false;
    let updated = false;
    const next = prev.map((item) => {
      if (item.id !== itemId || item.sending) return item;
      updated = true;
      return {
        ...item,
        draft: patch.draft,
        bodyContent: patch.bodyContent,
        content: patch.content,
        error: null,
      };
    });
    if (!updated) return false;
    this.itemsByRoom.set(roomId, next);
    if (this.editingByRoom.get(roomId) === itemId) {
      this.editingByRoom.delete(roomId);
    }
    this.commitRoom(roomId);
    return true;
  }

  removeItem(roomId: string, itemId: string): boolean {
    if (this.disposed) return false;
    const prev = this.itemsByRoom.get(roomId);
    if (prev === undefined) return false;
    const target = prev.find((item) => item.id === itemId);
    if (target === undefined || target.sending) return false;
    const next = prev.filter((item) => item.id !== itemId);
    if (next.length === 0) {
      this.itemsByRoom.delete(roomId);
      this.pausedRooms.delete(roomId);
    } else {
      this.itemsByRoom.set(roomId, next);
    }
    if (this.editingByRoom.get(roomId) === itemId) {
      this.editingByRoom.delete(roomId);
    }
    this.commitRoom(roomId);
    return true;
  }

  moveItem(roomId: string, itemId: string, direction: "up" | "down"): boolean {
    if (this.disposed || this.dispatchingRooms.has(roomId)) return false;
    const prev = this.itemsByRoom.get(roomId);
    if (prev === undefined || prev.length < 2) return false;
    const index = prev.findIndex((item) => item.id === itemId);
    if (index < 0) return false;
    const targetIndex = direction === "up" ? index - 1 : index + 1;
    if (targetIndex < 0 || targetIndex >= prev.length) return false;
    if (prev[index]?.sending || prev[targetIndex]?.sending) return false;
    const next = [...prev];
    const [moved] = next.splice(index, 1);
    next.splice(targetIndex, 0, moved!);
    this.itemsByRoom.set(roomId, next);
    this.commitRoom(roomId);
    return true;
  }

  reorder(roomId: string, orderedIds: readonly string[]): boolean {
    if (this.disposed || this.dispatchingRooms.has(roomId)) return false;
    const prev = this.itemsByRoom.get(roomId);
    if (prev === undefined || prev.length < 2 || orderedIds.length !== prev.length) return false;
    if (prev.some((item) => item.sending)) return false;
    const byId = new Map(prev.map((item) => [item.id, item] as const));
    const next: GroupQueuedMessage[] = [];
    let changed = false;
    for (let i = 0; i < orderedIds.length; i += 1) {
      const id = orderedIds[i]!;
      const item = byId.get(id);
      if (item === undefined) return false;
      byId.delete(id);
      if (prev[i]?.id !== id) changed = true;
      next.push(item);
    }
    if (!changed || byId.size > 0) return false;
    this.itemsByRoom.set(roomId, next);
    this.commitRoom(roomId);
    return true;
  }

  setEditingId(roomId: string, itemId: string | null): void {
    if (this.disposed) return;
    const current = this.editingByRoom.get(roomId) ?? null;
    const next =
      itemId !== null && (this.itemsByRoom.get(roomId) ?? []).some((item) => item.id === itemId)
        ? itemId
        : null;
    if (current === next) return;
    if (next === null) this.editingByRoom.delete(roomId);
    else this.editingByRoom.set(roomId, next);
    this.commitRoom(roomId);
  }

  markMembersAwakened(
    roomId: string,
    memberIds: readonly string[],
    ttlMs = GROUP_AWAKENED_BARRIER_MS,
  ): void {
    if (this.disposed || memberIds.length === 0) return;
    let map = this.awakenedByRoom.get(roomId);
    if (map === undefined) {
      map = new Map();
      this.awakenedByRoom.set(roomId, map);
    }
    const expiresAt = Date.now() + ttlMs;
    for (const memberId of memberIds) {
      const prev = map.get(memberId);
      if (prev?.timer !== undefined) clearTimeout(prev.timer);
      const timer = setTimeout(() => {
        const roomMap = this.awakenedByRoom.get(roomId);
        const current = roomMap?.get(memberId);
        if (current?.timer !== timer) return;
        roomMap!.delete(memberId);
        if (roomMap!.size === 0) this.awakenedByRoom.delete(roomId);
        this.bumpAwakenedVersion(roomId);
      }, ttlMs);
      map.set(memberId, { expiresAt, seenBusy: false, timer });
    }
    this.bumpAwakenedVersion(roomId);
  }

  reconcileAwakenedBarrier(
    roomId: string,
    room: WaitRoom,
    sessionList: SessionListState,
    sessionStatuses: SessionStatusSnapshot,
  ): void {
    const map = this.awakenedByRoom.get(roomId);
    if (map === undefined || map.size === 0) return;
    const memberById = new Map(room.members.map((member) => [member.memberId, member] as const));
    const now = Date.now();
    let changed = false;
    for (const [memberId, entry] of [...map]) {
      const member = memberById.get(memberId);
      const runtime =
        member !== undefined
          ? deriveMemberRuntimeStatus(member, sessionList, sessionStatuses)
          : undefined;
      const runtimeBusy = runtime?.status === "running" || runtime?.status === "needs-you";
      if (runtimeBusy) {
        entry.seenBusy = true;
      } else if (entry.seenBusy || now >= entry.expiresAt || member === undefined) {
        if (entry.timer !== undefined) clearTimeout(entry.timer);
        map.delete(memberId);
        changed = true;
      }
    }
    if (map.size === 0) this.awakenedByRoom.delete(roomId);
    if (changed) this.bumpAwakenedVersion(roomId);
  }

  getRecentlyAwakenedMemberIds(roomId: string): ReadonlySet<string> | undefined {
    const map = this.awakenedByRoom.get(roomId);
    if (map === undefined || map.size === 0) return undefined;
    const now = Date.now();
    const active = new Set<string>();
    for (const [memberId, entry] of map) {
      if (now < entry.expiresAt) active.add(memberId);
    }
    return active.size > 0 ? active : undefined;
  }

  /**
   * Atomically dispatch one queued message under a per-room concurrency lock so automatic drain
   * and manual "Send now" clicks can never duplicate a submission.
   */
  async dispatchItem(
    roomId: string,
    itemId: string,
    sendFn: (item: GroupQueuedMessage) => Promise<void>,
    formatError?: (error: unknown) => string,
  ): Promise<boolean> {
    if (this.disposed || this.dispatchingRooms.has(roomId)) return false;
    const prev = this.itemsByRoom.get(roomId);
    const target = prev?.find((item) => item.id === itemId);
    if (prev === undefined || target === undefined || target.sending) return false;

    this.dispatchingRooms.add(roomId);
    if (this.editingByRoom.get(roomId) === itemId) {
      this.editingByRoom.delete(roomId);
    }
    this.itemsByRoom.set(
      roomId,
      prev.map((item) => (item.id === itemId ? { ...item, sending: true, error: null } : item)),
    );
    this.commitRoom(roomId);

    try {
      await sendFn(target);
      if (this.disposed) return true;
      const latest = this.itemsByRoom.get(roomId);
      if (latest !== undefined) {
        const remaining = latest.filter((item) => item.id !== itemId);
        if (remaining.length === 0) {
          this.itemsByRoom.delete(roomId);
          this.pausedRooms.delete(roomId);
        } else {
          this.itemsByRoom.set(roomId, remaining);
        }
      }
      return true;
    } catch (error: unknown) {
      if (this.disposed) return false;
      const message = formatError
        ? formatError(error)
        : error instanceof Error
          ? error.message
          : String(error);
      const latest = this.itemsByRoom.get(roomId);
      if (latest !== undefined) {
        this.itemsByRoom.set(
          roomId,
          latest.map((item) =>
            item.id === itemId ? { ...item, sending: false, error: message } : item,
          ),
        );
      }
      return false;
    } finally {
      this.dispatchingRooms.delete(roomId);
      if (!this.disposed) this.commitRoom(roomId);
    }
  }

  clearRoom(roomId: string): void {
    const map = this.awakenedByRoom.get(roomId);
    if (map !== undefined) {
      for (const entry of map.values()) {
        if (entry.timer !== undefined) clearTimeout(entry.timer);
      }
      this.awakenedByRoom.delete(roomId);
    }
    this.awakenedVersionByRoom.delete(roomId);
    this.itemsByRoom.delete(roomId);
    this.editingByRoom.delete(roomId);
    this.dispatchingRooms.delete(roomId);
    this.pausedRooms.delete(roomId);
    this.snapshotsByRoom.delete(roomId);
    this.notify(roomId);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const map of this.awakenedByRoom.values()) {
      for (const entry of map.values()) {
        if (entry.timer !== undefined) clearTimeout(entry.timer);
      }
    }
    this.awakenedByRoom.clear();
    this.awakenedVersionByRoom.clear();
    this.itemsByRoom.clear();
    this.editingByRoom.clear();
    this.dispatchingRooms.clear();
    this.pausedRooms.clear();
    this.snapshotsByRoom.clear();
    this.listenersByRoom.clear();
  }

  private bumpAwakenedVersion(roomId: string): void {
    if (this.disposed) return;
    this.awakenedVersionByRoom.set(roomId, (this.awakenedVersionByRoom.get(roomId) ?? 0) + 1);
    this.commitRoom(roomId);
  }

  private commitRoom(roomId: string): void {
    const items = this.itemsByRoom.get(roomId) ?? EMPTY_GROUP_ROOM_QUEUE.items;
    const dispatching = this.dispatchingRooms.has(roomId);
    const paused = items.length > 0 && this.pausedRooms.has(roomId);
    const editingId = this.editingByRoom.get(roomId) ?? null;
    const awakenedVersion = this.awakenedVersionByRoom.get(roomId) ?? 0;
    if (
      items.length === 0 &&
      !dispatching &&
      !paused &&
      editingId === null &&
      awakenedVersion === 0
    ) {
      if (!this.snapshotsByRoom.delete(roomId)) return;
    } else {
      this.snapshotsByRoom.set(roomId, {
        items,
        dispatching,
        paused,
        editingId,
        awakenedVersion,
      });
    }
    this.notify(roomId);
  }

  private notify(roomId: string): void {
    const listeners = this.listenersByRoom.get(roomId);
    if (listeners === undefined) return;
    for (const listener of [...listeners]) listener();
  }
}
