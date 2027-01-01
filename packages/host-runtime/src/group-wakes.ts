import {
  groupMemberThreadKey,
  resolveGroupMaxAgentHops,
  isGroupMessageVisibleToMember,
  maskGroupMentionCode,
  splitGroupMentionSegments,
  type GroupMember,
  type GroupMessage,
  type GroupRoom,
} from "@codexhost/shared-contracts";
import { DelegationControlError } from "./delegation-types.js";
import { isRoutedToGroupMember, receivesOnlyRoutedMessages } from "./group-context-packer.js";
import { canonicalizeAgentGroupMentions } from "./group-mention-parser.js";

/** Messages skipped by lightweight-mode routing during a wake so an overlapping switch to full delivery keeps them unread. */
export interface PartialWakeDelivery {
  readonly firstFilteredOutSeq: number;
  readonly deliveredSeqs: readonly number[];
}

/** Tracks a teammate woken by a CLI post during an active Flight so only immediate wrap-up echoes are suppressed. */
export interface CliAwakenedMember {
  readonly seq: number;
  readonly atMs: number;
}

export interface CliWakeSuppressionFlight {
  readonly wake: Wake;
  readonly previousDeliveredSeq: number;
  lastSteerSeq?: number | undefined;
  readonly cliAwakenedMembers: ReadonlyMap<string, CliAwakenedMember>;
}

export const CLI_WAKE_SUPPRESS_WINDOW_MS = 5_000;

export const memberThreadKey = (member: Pick<GroupMember, "hostId" | "threadId">): string =>
  groupMemberThreadKey(member.hostId, member.threadId);
export const roomMemberKey = (roomId: string, memberId: string): string => `${roomId}:${memberId}`;
export const roomThreadKey = (roomId: string, threadId: string): string => `${roomId}\0${threadId}`;
export const threadTurnKey = (threadId: string, turnId: string): string => `${threadId}\0${turnId}`;
export const roomThreadTurnKey = (roomId: string, threadId: string, turnId: string): string =>
  `${roomId}\0${threadId}\0${turnId}`;
export const relayBudgetKey = (roomId: string, relayGeneration: number, epoch: number): string =>
  `${roomId}:${relayGeneration}:${epoch}`;
export const wakeKey = (wake: Wake): string =>
  roomMemberKey(wake.roomId, wake.memberId) +
  (wake.failureAlert ? ":failure:" + wake.triggerSeq : wake.priority ? ":" + wake.triggerSeq : "");

export function normalizeComparableGroupText(
  text: string,
  members: readonly GroupMember[],
  senderMemberId?: string,
): string {
  const canonical = canonicalizeAgentGroupMentions(text, members, senderMemberId);
  const byMemberId = new Set<string>();
  const byHandle = new Map<string, string>();
  for (const member of members) {
    if (member.status === "removed") continue;
    byMemberId.add(member.memberId);
    const handle = member.handle.trim().toLowerCase();
    if (handle.length > 0) byHandle.set(handle, member.memberId);
  }
  for (const member of members) {
    if (member.status !== "removed") continue;
    byMemberId.add(member.memberId);
    const handle = member.handle.trim().toLowerCase();
    if (handle.length > 0 && !byHandle.has(handle)) byHandle.set(handle, member.memberId);
  }
  let normalized = "";
  let offset = 0;
  for (const segment of splitGroupMentionSegments(maskGroupMentionCode(canonical))) {
    if (segment.kind === "mention") {
      const target = segment.target.trim();
      const resolved = byMemberId.has(target)
        ? target
        : (byHandle.get(target.toLowerCase()) ?? target);
      normalized += `\0mention:${resolved}\0`;
      offset += segment.raw.length;
    } else {
      normalized += canonical.slice(offset, offset + segment.text.length);
      offset += segment.text.length;
    }
  }
  return normalized.replace(/\r\n?/gu, "\n").trim();
}

export function recordCliAwakenedMembers(
  cliAwakenedMembers: Map<string, CliAwakenedMember>,
  targets: readonly Pick<GroupMember, "memberId">[],
  seq: number,
  atMs: number,
): void {
  for (const member of targets) {
    cliAwakenedMembers.set(member.memberId, { seq, atMs });
  }
}

/** Update flight steer tracking and reset relay authority when a human message steers an active agent turn. */
export function applyConfirmedSteerToFlight(
  flight: Pick<CliWakeSuppressionFlight, "wake" | "lastSteerSeq">,
  wake: Pick<Wake, "epoch" | "hop" | "relayGeneration">,
  seq: number,
): void {
  flight.lastSteerSeq = Math.max(flight.lastSteerSeq ?? 0, seq);
  if (wake.hop === 0) {
    flight.wake.epoch = wake.epoch;
    flight.wake.hop = 0;
    flight.wake.relayGeneration = wake.relayGeneration;
  }
}

/**
 * Determine which teammates previously woken by a mid-turn CLI post should be suppressed from
 * duplicate waking on the Flight's final completion message. Suppression applies only to an
 * immediate wrap-up echo (< 5s, no intervening steer) while the target is still running or queued
 * for that same CLI message sequence.
 */
export function resolveCliSuppressedMemberIds(
  room: GroupRoom,
  flight: Pick<CliWakeSuppressionFlight, "cliAwakenedMembers" | "lastSteerSeq">,
  nowMs: number,
  flights: ReadonlyMap<
    string,
    Pick<CliWakeSuppressionFlight, "wake" | "previousDeliveredSeq" | "lastSteerSeq"> & {
      readonly completing?: boolean | undefined;
    }
  >,
  pending: ReadonlyMap<string, ReadonlyMap<string, Wake>>,
): Set<string> {
  const suppressed = new Set<string>();
  if (flight.cliAwakenedMembers.size === 0) return suppressed;
  const lastSteerSeq = flight.lastSteerSeq ?? 0;
  for (const [targetId, entry] of flight.cliAwakenedMembers) {
    if (lastSteerSeq > entry.seq) continue;
    if (nowMs - entry.atMs >= CLI_WAKE_SUPPRESS_WINDOW_MS) continue;
    const target = room.members.find((m) => m.memberId === targetId && m.status !== "removed");
    if (!target) continue;
    const targetThreadId = groupMemberThreadKey(target.hostId, target.threadId);
    const targetFlight = flights.get(targetThreadId);
    if (
      targetFlight &&
      !targetFlight.completing &&
      targetFlight.wake.roomId === room.roomId &&
      targetFlight.wake.memberId === targetId &&
      (targetFlight.wake.triggerSeq === entry.seq ||
        (targetFlight.previousDeliveredSeq < entry.seq && target.lastDeliveredSeq >= entry.seq) ||
        (targetFlight.lastSteerSeq ?? 0) >= entry.seq)
    ) {
      suppressed.add(targetId);
      continue;
    }
    const threadPending = pending.get(targetThreadId);
    if (
      threadPending &&
      [...threadPending.values()].some(
        (pendingWake) =>
          pendingWake.roomId === room.roomId &&
          pendingWake.memberId === targetId &&
          [...wakeTriggers(pendingWake)].some((trigger) => trigger.triggerSeq === entry.seq),
      )
    ) {
      suppressed.add(targetId);
    }
  }
  return suppressed;
}

/** Each pending trigger keeps its own routing authority. Newest first for manual steering. */
export interface Wake {
  roomId: string;
  memberId: string;
  senderMemberId?: string | undefined;
  byCreator?: boolean | undefined;
  epoch: number;
  hop: number;
  relayGeneration: number;
  triggerSeq?: number | undefined;
  /** A standalone leader alert must never consume or replay the normal unread batch. */
  failureAlert?: { triggerSeq: number; handle: string; noticeSeq: number };
  /** Relays descending from an alert cannot generate more alerts. */
  fromFailureAlert?: boolean;
  /** Coalesced work that must remain queued if only the newest trigger is steered. */
  previous?: Wake;
  /** Selected for independent delivery ahead of the ordinary unread batch. */
  priority?: boolean;
  private?: boolean | undefined;
  scheduleOriginated?: boolean | undefined;
}

export function recordPublicReplyFailure(
  room: GroupRoom,
  member: GroupMember,
  wake: Wake,
  usedRelays: number,
): { leader: GroupMember; wake: Wake } | undefined {
  const { triggerSeq, epoch, relayGeneration, hop } = wake;
  if (triggerSeq !== undefined && member.replyFailure?.triggerSeq === triggerSeq) return;
  member.replyFailure = { count: (member.replyFailure?.count ?? 0) + 1, triggerSeq };
  const max = resolveGroupMaxAgentHops(room);
  if (
    !room.leaderMemberId ||
    !room.allowAgentMentions ||
    room.relayPaused ||
    member.status !== "active" ||
    member.memberId === room.leaderMemberId ||
    triggerSeq === undefined ||
    wake.failureAlert ||
    wake.fromFailureAlert ||
    (max > 0 && (hop >= max || usedRelays >= max))
  )
    return;
  const leader = room.members.find((m) => m.memberId === room.leaderMemberId);
  if (!leader || leader.status !== "active" || leader.replyFailure) return;
  return {
    leader,
    wake: {
      roomId: room.roomId,
      memberId: leader.memberId,
      senderMemberId: member.memberId,
      epoch,
      relayGeneration,
      hop: hop + 1,
      triggerSeq: room.lastSeq,
      failureAlert: { triggerSeq, handle: member.handle, noticeSeq: room.lastSeq },
      scheduleOriginated: wake.scheduleOriginated,
    },
  };
}

export function isCurrentFailureAlert(room: GroupRoom, wake: Wake): boolean {
  const alert = wake.failureAlert;
  if (!alert) return true;
  const failed = room.members.find((m) => m.memberId === wake.senderMemberId);
  return (
    room.leaderMemberId === wake.memberId &&
    !room.members.find((m) => m.memberId === wake.memberId)?.replyFailure &&
    failed?.status === "active" &&
    failed.replyFailure?.triggerSeq === alert.triggerSeq
  );
}

export function preferWake(candidate: Wake, existing: Wake): boolean {
  if (existing.hop === 0 && candidate.hop > 0) return false;
  if (existing.hop > 0 && candidate.hop === 0) return true;
  if (candidate.relayGeneration !== existing.relayGeneration) {
    return candidate.relayGeneration > existing.relayGeneration;
  }
  if (candidate.epoch !== existing.epoch) {
    return candidate.epoch > existing.epoch;
  }
  if (candidate.hop !== existing.hop) {
    return candidate.hop < existing.hop;
  }
  return Boolean(candidate.byCreator) || !existing.byCreator;
}

export function* wakeTriggers(head: Wake): Generator<Wake> {
  for (let current: Wake | undefined = head; current; current = current.previous) yield current;
}

function chain(triggers: Wake[]): Wake | undefined {
  let head: Wake | undefined;
  for (const { previous: _previous, ...trigger } of triggers.reverse()) {
    head = head ? { ...trigger, previous: head } : trigger;
  }
  return head;
}

export function mergeWakes(older: Wake, incoming: Wake): Wake {
  if (!incoming.previous && (incoming.triggerSeq ?? -1) > (older.triggerSeq ?? -1)) {
    return { ...incoming, previous: older };
  }
  // A failed start can requeue an older batch after newer triggers arrived.
  const bySeq = new Map(
    [...wakeTriggers(older), ...wakeTriggers(incoming)].map((w) => [w.triggerSeq, w]),
  );
  return chain([...bySeq.values()].sort((a, b) => (b.triggerSeq ?? -1) - (a.triggerSeq ?? -1)))!;
}

/** Only the ordinary, coalesced wake uses human priority. Never mix it into a selected trigger. */
export function deliveryWake(head: Wake): Wake {
  let selected = head;
  let isPrivate = false;
  for (const trigger of wakeTriggers(head)) {
    if (!preferWake(selected, trigger)) selected = trigger;
    isPrivate ||= !!trigger.private;
  }
  const { previous: _previous, ...wake } = selected;
  return isPrivate ? { ...wake, private: true } : wake;
}

export function retainWakes(
  head: Wake,
  keep: (wake: Wake) => boolean,
  generation?: number,
): Wake | undefined {
  const triggers = [...wakeTriggers(head)];
  const retained = triggers.filter(keep);
  if (retained.length === triggers.length && generation === undefined) return head;
  return chain(
    generation === undefined
      ? retained
      : retained.map((wake) => ({ ...wake, relayGeneration: generation })),
  );
}

export function nextWake(wakes: ReadonlyMap<string, Wake>) {
  for (const entry of wakes) if (entry[1].priority) return entry;
  return wakes.entries().next().value;
}

export function wakeMessages(
  room: GroupRoom,
  unread: GroupMessage[],
  member: GroupMember,
  threadId: string,
  pending: Wake,
  wake: Wake,
) {
  if (wake.priority) return { messages: unread.filter((m) => m.seq === wake.triggerSeq) };
  const delivered = new Set(member.steeredSeqs);
  const triggerSeqs = new Set<number>();
  // A refusal whose reservation rollback could not be saved is still explicitly pending.
  for (const trigger of wakeTriggers(pending)) {
    if (trigger.triggerSeq === undefined) continue;
    delivered.delete(trigger.triggerSeq);
    triggerSeqs.add(trigger.triggerSeq);
  }
  const messages: GroupMessage[] = [];
  let firstFilteredOutSeq: number | undefined;
  for (const m of unread) {
    if (delivered.has(m.seq)) continue;
    if (triggerSeqs.has(m.seq) || isRoutedToGroupMember(room, member, m)) {
      messages.push(m);
    } else if (
      firstFilteredOutSeq === undefined &&
      isGroupMessageVisibleToMember(m, member.memberId)
    ) {
      firstFilteredOutSeq = m.seq;
    }
  }
  const partialDelivery: PartialWakeDelivery | undefined =
    firstFilteredOutSeq !== undefined
      ? { firstFilteredOutSeq, deliveredSeqs: messages.map((m) => m.seq) }
      : undefined;
  let latestSelfSeq = 0;
  let latestUnreadOtherSeq = 0;
  for (const msg of messages) {
    if (msg.senderType === "system") continue;
    if (!isGroupMessageVisibleToMember(msg, member.memberId)) continue;
    const sameThread =
      msg.senderThreadId !== undefined &&
      groupMemberThreadKey(msg.senderHostId, msg.senderThreadId) === threadId;
    if (sameThread || msg.senderMemberId === member.memberId) {
      if (msg.seq > latestSelfSeq) latestSelfSeq = msg.seq;
    } else if (msg.seq > latestUnreadOtherSeq) {
      latestUnreadOtherSeq = msg.seq;
    }
  }
  const supersededBySelfSeq =
    wake.hop > 0 &&
    wake.triggerSeq !== undefined &&
    latestSelfSeq > 0 &&
    latestUnreadOtherSeq > 0 &&
    latestUnreadOtherSeq < latestSelfSeq
      ? latestSelfSeq
      : undefined;
  return { messages, supersededBySelfSeq, partialDelivery };
}

export function recordWakeDelivery(
  member: GroupMember,
  wake: Wake,
  lastSeq: number,
  options?: {
    readonly room: GroupRoom;
    readonly partialDelivery?: PartialWakeDelivery | undefined;
  },
) {
  if (wake.failureAlert) return;
  if (wake.priority && wake.triggerSeq !== undefined) {
    if (!member.steeredSeqs?.includes(wake.triggerSeq))
      (member.steeredSeqs ??= []).push(wake.triggerSeq);
    return;
  }
  const partial = options?.partialDelivery;
  if (
    partial !== undefined &&
    options !== undefined &&
    !receivesOnlyRoutedMessages(options.room, member)
  ) {
    const safeLastSeq = Math.max(member.lastDeliveredSeq, partial.firstFilteredOutSeq - 1);
    member.lastDeliveredSeq = safeLastSeq;
    const retained = new Set<number>(member.steeredSeqs?.filter((seq) => seq > safeLastSeq));
    for (const seq of partial.deliveredSeqs) {
      if (seq > safeLastSeq) retained.add(seq);
    }
    if (retained.size > 0) member.steeredSeqs = [...retained].sort((a, b) => a - b);
    else delete member.steeredSeqs;
    return;
  }
  member.lastDeliveredSeq = lastSeq;
  const subsequent = member.steeredSeqs?.filter((seq) => seq > lastSeq);
  if (subsequent?.length) member.steeredSeqs = subsequent;
  else delete member.steeredSeqs;
}

export interface UnsettledGroupPublicTurn {
  readonly threadId: string;
  readonly turnId: string;
}

export interface GroupTurnFlightState {
  readonly wake: Pick<Wake, "roomId">;
  readonly turnId?: string | undefined;
  readonly notified?: boolean | undefined;
}

export interface MutableGroupTurnFlightState extends GroupTurnFlightState {
  notified?: boolean | undefined;
}

export type GroupTurnNotificationHandler = (event: {
  readonly threadId: string;
  readonly turnId: string;
  readonly roomId?: string;
  readonly silent: boolean;
  readonly failed?: boolean;
  readonly roomSettled?: boolean;
}) => void;

/**
 * True when no other active un-notified flight or queued wake remains for `roomId`.
 * Pass `completing = undefined` when checking settlement outside a turn completion
 * (for example after `cancelWake` removes queued wakes), or pass `{ threadId, turnId, flight }`
 * so a delayed sticky turn never skips a newly claimed flight on the same thread.
 */
export function isGroupRoomSettled(
  roomId: string,
  completing:
    | string
    | {
        readonly threadId: string;
        readonly turnId?: string | undefined;
        readonly flight?: object | undefined;
      }
    | undefined,
  flights: ReadonlyMap<string, GroupTurnFlightState>,
  pending: ReadonlyMap<string, ReadonlyMap<string, Pick<Wake, "roomId">>>,
): boolean {
  const completingThreadId = typeof completing === "string" ? completing : completing?.threadId;
  const completingFlight = typeof completing === "object" ? completing.flight : undefined;
  const completingTurnId = typeof completing === "object" ? completing.turnId : undefined;
  for (const [flightThreadId, flight] of flights) {
    if (flight.notified) continue;
    if (completingFlight !== undefined) {
      if (flight === completingFlight) continue;
    } else if (completingTurnId !== undefined) {
      if (
        flightThreadId === completingThreadId &&
        flight.turnId !== undefined &&
        flight.turnId === completingTurnId
      ) {
        continue;
      }
    } else if (completingThreadId !== undefined && flightThreadId === completingThreadId) {
      continue;
    }
    if (flight.wake.roomId === roomId) return false;
  }
  for (const threadWakes of pending.values()) {
    for (const wake of threadWakes.values()) {
      if (wake.roomId === roomId) return false;
    }
  }
  return true;
}

/**
 * Resolves `roomSettled` for a room turn notification and returns a deferred settled
 * notification for the latest local public turn when either:
 * - a later silent turn settles the room, or
 * - an undeliverable remote non-leader public turn settles the room (whose local-host
 *   event carries `\0` and is dropped while standalone remote push is muted).
 */
export function resolveGroupTurnNotificationSettlement(input: {
  readonly roomId: string | undefined;
  readonly threadId: string;
  readonly turnId: string;
  readonly silent: boolean;
  readonly failed: boolean;
  readonly eventUndeliverable?: boolean | undefined;
  readonly completingFlight?: object | undefined;
  readonly flights: ReadonlyMap<string, GroupTurnFlightState>;
  readonly pending: ReadonlyMap<string, ReadonlyMap<string, Pick<Wake, "roomId">>>;
  readonly unsettledPublicByRoom: Map<string, UnsettledGroupPublicTurn>;
}): {
  readonly roomSettled: boolean | undefined;
  readonly deferredSettled: UnsettledGroupPublicTurn | undefined;
} {
  const {
    roomId,
    threadId,
    turnId,
    silent,
    failed,
    eventUndeliverable = false,
    completingFlight,
    flights,
    pending,
    unsettledPublicByRoom,
  } = input;
  if (roomId === undefined) return { roomSettled: undefined, deferredSettled: undefined };
  const settled = isGroupRoomSettled(
    roomId,
    { threadId, turnId, ...(completingFlight !== undefined ? { flight: completingFlight } : {}) },
    flights,
    pending,
  );
  if (!silent && !failed) {
    if (settled) {
      const pendingPublic = unsettledPublicByRoom.get(roomId);
      unsettledPublicByRoom.delete(roomId);
      if (eventUndeliverable && pendingPublic !== undefined) {
        return { roomSettled: true, deferredSettled: pendingPublic };
      }
    } else if (!threadId.includes("\0")) {
      unsettledPublicByRoom.set(roomId, { threadId, turnId });
    }
    return { roomSettled: settled, deferredSettled: undefined };
  }
  if (!settled) return { roomSettled: undefined, deferredSettled: undefined };
  const pendingPublic = unsettledPublicByRoom.get(roomId);
  unsettledPublicByRoom.delete(roomId);
  if (silent && pendingPublic !== undefined) {
    return { roomSettled: undefined, deferredSettled: pendingPublic };
  }
  return { roomSettled: undefined, deferredSettled: undefined };
}

/** Drops stale unsettled public-turn state when a room becomes idle outside turn completion (e.g. `cancelWake`). */
export function clearUnsettledPublicTurnIfSettled(
  roomId: string,
  flights: ReadonlyMap<string, GroupTurnFlightState>,
  pending: ReadonlyMap<string, ReadonlyMap<string, Pick<Wake, "roomId">>>,
  unsettledPublicByRoom: Map<string, UnsettledGroupPublicTurn>,
): boolean {
  if (!unsettledPublicByRoom.has(roomId)) return false;
  if (!isGroupRoomSettled(roomId, undefined, flights, pending)) return false;
  return unsettledPublicByRoom.delete(roomId);
}

/** Records turn notification settlement state and dispatches the primary + optional deferred settled events. */
export function emitGroupTurnNotification(input: {
  readonly threadId: string;
  readonly turnId: string;
  readonly roomId: string | undefined;
  readonly silent: boolean;
  readonly failed: boolean;
  readonly completingFlight?: object | undefined;
  readonly roomLeaderThreads: ReadonlyMap<string, string>;
  readonly flights: ReadonlyMap<string, GroupTurnFlightState>;
  readonly pending: ReadonlyMap<string, ReadonlyMap<string, Pick<Wake, "roomId">>>;
  readonly unsettledPublicByRoom: Map<string, UnsettledGroupPublicTurn>;
  readonly settledTurnNotifications: Map<
    string,
    { readonly roomId: string; readonly silent: boolean }
  >;
  readonly maxSettledEntries: number;
  readonly onTurnNotification?: GroupTurnNotificationHandler | undefined;
}): void {
  const { roomId, threadId, turnId, silent, failed, completingFlight } = input;
  const leaderThreadKey = roomId !== undefined ? input.roomLeaderThreads.get(roomId) : undefined;
  const eventUndeliverable =
    threadId.includes("\0") && leaderThreadKey !== undefined && leaderThreadKey !== threadId;
  const { roomSettled, deferredSettled } = resolveGroupTurnNotificationSettlement({
    roomId,
    threadId,
    turnId,
    silent,
    failed,
    eventUndeliverable,
    completingFlight,
    flights: input.flights,
    pending: input.pending,
    unsettledPublicByRoom: input.unsettledPublicByRoom,
  });
  if (roomId !== undefined) {
    recordSettledTurnNotification(
      input.settledTurnNotifications,
      roomThreadKey(threadId, turnId),
      roomId,
      silent,
      input.maxSettledEntries,
    );
  }
  input.onTurnNotification?.({
    threadId,
    turnId,
    ...(roomId !== undefined ? { roomId } : {}),
    silent,
    failed,
    ...(roomSettled !== undefined ? { roomSettled } : {}),
  });
  if (deferredSettled !== undefined && roomId !== undefined) {
    input.onTurnNotification?.({
      threadId: deferredSettled.threadId,
      turnId: deferredSettled.turnId,
      roomId,
      silent: false,
      failed: false,
      roomSettled: true,
    });
  }
}

/** Tracks per-room turn notification settlement, leader thread keys, and deferred local fallback turns. */
export class GroupTurnNotificationTracker {
  readonly #settled = new Map<string, { readonly roomId: string; readonly silent: boolean }>();
  readonly #leaders = new Map<string, string>();
  readonly #unsettled = new Map<string, UnsettledGroupPublicTurn>();

  constructor(
    private readonly maxSettledEntries: number,
    private readonly flights: ReadonlyMap<string, MutableGroupTurnFlightState>,
    private readonly pending: ReadonlyMap<string, ReadonlyMap<string, Pick<Wake, "roomId">>>,
    private readonly getOnTurnNotification: () => GroupTurnNotificationHandler | undefined,
  ) {}

  clear(): void {
    this.#settled.clear();
    this.#leaders.clear();
    this.#unsettled.clear();
  }

  syncRoom(room: Pick<GroupRoom, "roomId" | "leaderMemberId" | "members">): void {
    const leader =
      room.leaderMemberId === undefined
        ? undefined
        : room.members.find((m) => m.status !== "removed" && m.memberId === room.leaderMemberId);
    if (leader) this.#leaders.set(room.roomId, memberThreadKey(leader));
    else this.#leaders.delete(room.roomId);
  }

  deleteRoom(roomId: string): void {
    this.#leaders.delete(roomId);
    this.#unsettled.delete(roomId);
  }

  getSettled(threadId: string, turnId: string) {
    return this.#settled.get(roomThreadKey(threadId, turnId));
  }

  hasSettled(threadId: string, turnId: string): boolean {
    return this.#settled.has(roomThreadKey(threadId, turnId));
  }

  clearUnsettledIfSettled(roomId: string): boolean {
    return clearUnsettledPublicTurnIfSettled(roomId, this.flights, this.pending, this.#unsettled);
  }

  emit(
    threadId: string,
    turnId: string,
    roomId: string | undefined,
    silent: boolean,
    failed: boolean,
    completingFlight?: object,
  ): void {
    const flight = this.flights.get(threadId);
    const matchesCompletingFlight =
      flight !== undefined &&
      (completingFlight !== undefined
        ? flight === completingFlight
        : flight.turnId !== undefined && flight.turnId === turnId);
    if (matchesCompletingFlight) {
      flight.notified = true;
    }
    emitGroupTurnNotification({
      threadId,
      turnId,
      roomId,
      silent,
      failed,
      completingFlight,
      flights: this.flights,
      pending: this.pending,
      onTurnNotification: this.getOnTurnNotification(),
      roomLeaderThreads: this.#leaders,
      unsettledPublicByRoom: this.#unsettled,
      settledTurnNotifications: this.#settled,
      maxSettledEntries: this.maxSettledEntries,
    });
  }
}

export function recordSettledTurnNotification(
  settled: Map<string, { readonly roomId: string; readonly silent: boolean }>,
  key: string,
  roomId: string,
  silent: boolean,
  maxEntries: number,
): void {
  settled.delete(key);
  settled.set(key, { roomId, silent });
  if (settled.size > maxEntries) {
    const oldest = settled.keys().next().value;
    if (oldest !== undefined) settled.delete(oldest);
  }
}
const NON_RETRYABLE_START_ERROR_CODES = new Set([
  "THREAD_NOT_FOUND",
  "INVALID_ARGUMENT",
  "FORBIDDEN",
  "ROLE_NOT_FOUND",
  "UNSUPPORTED",
  "CONFLICT",
]);
const NON_RETRYABLE_EXTERNAL_THREAD_ERROR_CODES = new Set([
  -32602, // Invalid request or parameters
  -32070, // External Harness is unavailable
  -32077, // Authentication, configuration, rate limit, quota, or CLI unavailable
  -32079, // External Native Session not found
  -32080, // External Fork Checkpoint not found
]);

export function isRetryableStartTurnError(error: unknown, claimed: boolean): boolean {
  if (error instanceof DelegationControlError) {
    if (NON_RETRYABLE_START_ERROR_CODES.has(error.code)) return false;
    if (error.details?.peerOffline === true) return false;
    const externalThreadCode = error.details?.externalThreadCode;
    if (
      typeof externalThreadCode === "number" &&
      NON_RETRYABLE_EXTERNAL_THREAD_ERROR_CODES.has(externalThreadCode)
    )
      return false;
    // Once claimWake() has crossed the send boundary, only retry when the backend explicitly
    // rejected the Turn before starting it (never re-send outcome-unknown submissions).
    return !claimed || error.details?.notStarted === true;
  }
  if (claimed) return false;
  if (error instanceof Error && error.message === "Group roster exceeds the context budget") {
    return false;
  }
  return true;
}
