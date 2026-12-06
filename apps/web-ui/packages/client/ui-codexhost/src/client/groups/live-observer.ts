/**
 * Scoped live observer for active Group Chat members.
 * Retains up to MAX_CONCURRENT_RETAINS active member Threads under `"groupLivePreview"`
 * only while the Group Chat panel is active, subscribes to their `eventSource`, holds a brief
 * post-turn grace window to prevent flicker before persisted GroupMessages arrive, and releases
 * immediately on completion, room switch, panel exit, or disposal.
 */
import type { GroupMember, GroupMessage } from "@codexhost/shared-contracts";
import type {
  ISessions,
  SessionEventLikeEntry,
  SessionReference,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { GroupPendingInteractionKind } from "./derive.ts";
import {
  deriveLiveActivityFromEvents,
  isSameLiveActivity,
  type GroupMemberLiveActivity,
} from "./live-activity.ts";

declare module "@deepseek-ai/dsh-api-session-controller/client" {
  interface SessionReferenceSourceMap {
    /** Group Chat live progress & streaming preview for active member Threads. */
    groupLivePreview: unknown;
  }
}

export const MAX_GROUP_LIVE_RETAINS = 6;
export const GROUP_LIVE_GRACE_MS = 2_500;
const STREAM_NOTIFY_THROTTLE_MS = 48;

export interface GroupLiveObserverTarget {
  readonly member: GroupMember;
  readonly status: "running" | "needs-you";
  readonly pendingKind?: GroupPendingInteractionKind | undefined;
}

export interface GroupLiveObserverSyncInput {
  readonly active: boolean;
  readonly roomId: string | null;
  readonly targets: readonly GroupLiveObserverTarget[];
  readonly messages: readonly GroupMessage[];
}

export interface GroupLiveMemberEntry {
  readonly member: GroupMember;
  readonly activity: GroupMemberLiveActivity;
  readonly inGracePeriod: boolean;
}

export interface GroupLiveSnapshot {
  readonly roomId: string | null;
  readonly entries: readonly GroupLiveMemberEntry[];
}

export interface GroupLiveStopGuard {
  readonly roomId?: string | null | undefined;
  readonly threadId?: string | undefined;
  readonly slotGeneration?: number | undefined;
  readonly turnKey?: string | null | undefined;
  readonly turnEpoch?: number | undefined;
}

export type GroupLiveClickTurnStatus =
  | { readonly status: "open"; readonly turnKey: string }
  | { readonly status: "closed" }
  | { readonly status: "unknown" };

export interface GroupLiveStopToken {
  readonly roomId: string;
  readonly memberId: string;
  readonly threadId: string;
  readonly slotGeneration: number;
  readonly turnKey: string | null;
  readonly turnEpoch: number;
}

interface LatestTurnInfo {
  readonly turnKey: string;
  readonly closed: boolean;
  readonly startedAtMs?: number | undefined;
}

interface TrackedMemberSlot {
  readonly memberId: string;
  readonly threadId: string;
  readonly generation: number;
  member: GroupMember;
  rosterIndex: number;
  firstStreamedAtMs: number | null;
  graceEnteredAtMs: number | null;
  activeTarget: boolean;
  pendingKind?: GroupPendingInteractionKind | undefined;
  readonly firstObservedAtMs: number;
  baselineSeq: number;
  hasSeenOpenTurn: boolean;
  turnEpoch: number;
  unsettledPriorTurns: number;
  lastObservedTurnKey: string | null;
  settledTurnKey: string | null;
  settledHidden: boolean;
  lastOpenActivity: GroupMemberLiveActivity | null;
  activity: GroupMemberLiveActivity;
  ref: SessionReference | null;
  unsubscribeEvents: (() => void) | null;
  graceTimer: ReturnType<typeof setTimeout> | null;
  inGracePeriod: boolean;
  suppressGrace: boolean;
}

function inspectLatestTurn(entries: readonly SessionEventLikeEntry[]): LatestTurnInfo | null {
  let turnStartIndex = -1;
  let turnKey: string | null = null;
  let startedAtMs: number | undefined;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry?.type === "event" && entry.event.type === "turn/start") {
      turnStartIndex = i;
      turnKey = `${String(entry.event.seq)}:${String(entry.event.data.turn)}`;
      if (
        typeof entry.event.time === "number" &&
        Number.isFinite(entry.event.time) &&
        entry.event.time > 0
      ) {
        startedAtMs = entry.event.time;
      }
      break;
    }
  }
  if (turnStartIndex < 0 || turnKey === null) return null;
  let closed = false;
  for (let i = turnStartIndex + 1; i < entries.length; i++) {
    const entry = entries[i];
    if (entry?.type === "event" && entry.event.type === "turn/end") {
      closed = true;
      break;
    }
  }
  return { turnKey, closed, ...(startedAtMs !== undefined ? { startedAtMs } : {}) };
}

function memberDisplayChanged(prev: GroupMember, next: GroupMember): boolean {
  return (
    prev.displayName !== next.displayName ||
    prev.harnessId !== next.harnessId ||
    prev.roleSlug !== next.roleSlug ||
    prev.roleSnapshot?.name !== next.roleSnapshot?.name ||
    prev.roleSnapshot?.avatar !== next.roleSnapshot?.avatar ||
    prev.roleSnapshot?.color !== next.roleSnapshot?.color
  );
}

function hasStreamingReply(activity: GroupMemberLiveActivity): boolean {
  return activity.phase === "streaming" && Boolean(activity.streamingText);
}

function compareLiveSlots(a: TrackedMemberSlot, b: TrackedMemberSlot): number {
  // Finished replies sit next to persisted messages, then active replies, then status pills.
  if (a.inGracePeriod !== b.inGracePeriod) return a.inGracePeriod ? -1 : 1;
  if (a.graceEnteredAtMs !== null && b.graceEnteredAtMs !== null) {
    const graceOrder = a.graceEnteredAtMs - b.graceEnteredAtMs;
    if (graceOrder !== 0) return graceOrder;
  } else if (!a.inGracePeriod) {
    const aStreaming = hasStreamingReply(a.activity);
    const bStreaming = hasStreamingReply(b.activity);
    if (aStreaming !== bStreaming) return aStreaming ? -1 : 1;
    if (!aStreaming) return a.rosterIndex - b.rosterIndex;
  }

  if (a.firstStreamedAtMs !== b.firstStreamedAtMs) {
    return (a.firstStreamedAtMs ?? Infinity) - (b.firstStreamedAtMs ?? Infinity);
  }
  return a.rosterIndex - b.rosterIndex;
}

function agentMessagesByMemberMap(
  messages: readonly GroupMessage[],
): Map<string, readonly GroupMessage[]> {
  const map = new Map<string, GroupMessage[]>();
  for (const msg of messages) {
    if (msg.senderType !== "agent" || msg.senderMemberId === undefined) continue;
    let list = map.get(msg.senderMemberId);
    if (list === undefined) {
      list = [];
      map.set(msg.senderMemberId, list);
    }
    list.push(msg);
  }
  return map;
}

function latestSeqOf(messages: readonly GroupMessage[]): number {
  let max = 0;
  for (const msg of messages) {
    if (msg.seq > max) max = msg.seq;
  }
  return max;
}

export interface SessionLatestTurnInfo {
  readonly turnKey: string;
  readonly closed: boolean;
}

/** Read the latest turn identity and completion status from a live SessionReference. */
export function inspectSessionLatestTurn(
  ref: SessionReference | null,
): SessionLatestTurnInfo | null {
  const entries = readEventEntries(ref);
  if (entries === null) return null;
  const latest = inspectLatestTurn(entries);
  if (latest === null) return null;
  return { turnKey: latest.turnKey, closed: latest.closed };
}

function readEventEntries(ref: SessionReference | null): readonly SessionEventLikeEntry[] | null {
  if (ref === null) return null;
  try {
    return ref.binding.eventSource.getSnapshot().entries;
  } catch {
    return null;
  }
}

function fallbackActivity(
  pendingKind: GroupPendingInteractionKind | undefined,
  startedAtMs: number,
): GroupMemberLiveActivity {
  if (pendingKind !== undefined) {
    return {
      phase: "needs-you",
      pendingKind,
      startedAtMs,
      turnClosed: false,
    };
  }
  return {
    phase: "starting",
    startedAtMs,
    turnClosed: false,
  };
}

export class GroupLiveObserver {
  private readonly listeners = new Set<() => void>();
  private readonly slots = new Map<string, TrackedMemberSlot>();
  private roomId: string | null = null;
  private snapshot: GroupLiveSnapshot = { roomId: null, entries: [] };
  private disposed = false;
  private nextSlotGeneration = 1;
  private throttleTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingThrottledFlush = false;

  constructor(
    private readonly sessions: ISessions | undefined,
    private readonly options: {
      readonly maxRetains?: number;
      readonly graceMs?: number;
      readonly throttleMs?: number;
      readonly now?: () => number;
    } = {},
  ) {}

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private maxRetains(): number {
    return this.options.maxRetains ?? MAX_GROUP_LIVE_RETAINS;
  }

  private graceMs(): number {
    return this.options.graceMs ?? GROUP_LIVE_GRACE_MS;
  }

  private throttleMs(): number {
    return this.options.throttleMs ?? STREAM_NOTIFY_THROTTLE_MS;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): GroupLiveSnapshot => this.snapshot;

  sync(input: GroupLiveObserverSyncInput): void {
    if (this.disposed) return;

    if (!input.active || input.roomId === null) {
      const hadAnything = this.roomId !== null || this.slots.size > 0;
      this.releaseAllSlots();
      this.roomId = null;
      if (hadAnything) this.publishImmediate();
      return;
    }

    if (this.roomId !== input.roomId) {
      this.releaseAllSlots();
      this.roomId = input.roomId;
    }

    const agentMessagesByMember = agentMessagesByMemberMap(input.messages);
    const targetByMemberId = new Map(
      input.targets.map((target, rosterIndex) => [target.member.memberId, { target, rosterIndex }]),
    );

    let changed = false;

    const needsRecompute = new Set<string>();

    // 1. Reconcile existing slots: update active targets, resolve persisted messages, or retire.
    for (const [memberId, slot] of [...this.slots]) {
      const match = targetByMemberId.get(memberId);
      const memberMessages = agentMessagesByMember.get(memberId) ?? [];
      const newMessages = memberMessages.filter((msg) => msg.seq > slot.baselineSeq);
      const currentSeq = latestSeqOf(memberMessages);

      // If member's threadId was rebound, recreate the slot cleanly.
      if (match !== undefined && match.target.member.threadId !== slot.threadId) {
        this.removeSlot(memberId);
        changed = true;
        continue;
      }

      if (match !== undefined) {
        const { target, rosterIndex } = match;
        if (memberDisplayChanged(slot.member, target.member)) {
          changed = true;
        }
        slot.member = target.member;
        if (slot.rosterIndex !== rosterIndex) {
          slot.rosterIndex = rosterIndex;
          changed = true;
        }
        const wasInactive = !slot.activeTarget;
        slot.activeTarget = true;
        const pendingChanged = slot.pendingKind !== target.pendingKind;
        slot.pendingKind = target.pendingKind;

        // If a persisted GroupMessage arrived while the member is still reported running
        // (whether already in grace or before turn/end), settle the current turn only when the
        // message belongs to it — never let a late message from a previous turn hide a newer
        // active turn that has already started streaming.
        let messageSettledCurrentTurn = false;
        if (newMessages.length > 0) {
          slot.baselineSeq = currentSeq;
          const consumedPrior = Math.min(slot.unsettledPriorTurns, newMessages.length);
          slot.unsettledPriorTurns -= consumedPrior;
          const remainingNewMessages = newMessages.length - consumedPrior;

          if (remainingNewMessages > 0) {
            const entries = readEventEntries(slot.ref);
            const turnInfo = entries === null ? null : inspectLatestTurn(entries);
            const latestNewMsg = newMessages.reduce((best, msg) =>
              msg.seq > best.seq ? msg : best,
            );
            const latestCreatedAtMs = Date.parse(latestNewMsg.createdAt);
            const messagePredatesOpenTurn =
              turnInfo !== null &&
              !turnInfo.closed &&
              turnInfo.startedAtMs !== undefined &&
              Number.isFinite(latestCreatedAtMs) &&
              latestCreatedAtMs < turnInfo.startedAtMs;

            const currentOpenIsStreaming =
              entries !== null &&
              turnInfo !== null &&
              !turnInfo.closed &&
              deriveLiveActivityFromEvents(entries, slot.pendingKind, slot.firstObservedAtMs)
                ?.phase === "streaming";

            if (
              !messagePredatesOpenTurn &&
              turnInfo !== null &&
              (turnInfo.closed || currentOpenIsStreaming)
            ) {
              this.clearGraceTimer(slot);
              slot.inGracePeriod = false;
              slot.graceEnteredAtMs = null;
              slot.firstStreamedAtMs = null;
              slot.suppressGrace = false;
              slot.hasSeenOpenTurn = false;
              slot.lastOpenActivity = null;
              if (turnInfo.closed) {
                slot.turnEpoch += 1;
              }
              slot.settledTurnKey = turnInfo.turnKey;
              slot.settledHidden = slot.pendingKind === undefined;
              messageSettledCurrentTurn = true;
              changed = true;
            } else if (slot.inGracePeriod) {
              this.clearGraceTimer(slot);
              slot.inGracePeriod = false;
              slot.graceEnteredAtMs = null;
              slot.firstStreamedAtMs = null;
              slot.suppressGrace = false;
              slot.hasSeenOpenTurn = false;
              slot.lastOpenActivity = null;
              slot.turnEpoch += 1;
              messageSettledCurrentTurn = true;
              changed = true;
            }
          }
        }

        if (messageSettledCurrentTurn || pendingChanged || wasInactive || slot.ref === null) {
          needsRecompute.add(memberId);
        }
      } else {
        slot.activeTarget = false;
        slot.pendingKind = undefined;

        if (currentSeq > slot.baselineSeq) {
          // Persisted GroupMessage arrived: immediately remove without flicker or duplication.
          this.removeSlot(memberId);
          changed = true;
          continue;
        }

        if (slot.inGracePeriod) {
          if (slot.suppressGrace) {
            this.removeSlot(memberId);
            changed = true;
          } else {
            // Release the retain slot now that the member is no longer running while keeping
            // the frozen streaming preview and grace timer alive.
            this.releaseSlotRef(slot);
          }
          continue;
        }

        if (this.shouldKeepGrace(slot)) {
          this.enterGracePeriod(slot);
          changed = true;
        } else {
          this.removeSlot(memberId);
          changed = true;
        }
      }
    }

    // 2. Add newly active targets.
    for (const [memberId, { target, rosterIndex }] of targetByMemberId) {
      if (this.slots.has(memberId)) continue;
      const startedAtMs = this.now();
      const slot: TrackedMemberSlot = {
        memberId,
        threadId: target.member.threadId,
        generation: this.nextSlotGeneration++,
        member: target.member,
        rosterIndex,
        firstStreamedAtMs: null,
        graceEnteredAtMs: null,
        activeTarget: true,
        pendingKind: target.pendingKind,
        firstObservedAtMs: startedAtMs,
        baselineSeq: latestSeqOf(agentMessagesByMember.get(memberId) ?? []),
        hasSeenOpenTurn: false,
        turnEpoch: 0,
        unsettledPriorTurns: 0,
        lastObservedTurnKey: null,
        settledTurnKey: null,
        settledHidden: false,
        lastOpenActivity: null,
        activity: fallbackActivity(target.pendingKind, startedAtMs),
        ref: null,
        unsubscribeEvents: null,
        graceTimer: null,
        inGracePeriod: false,
        suppressGrace: false,
      };
      this.slots.set(memberId, slot);
      needsRecompute.add(memberId);
      changed = true;
    }

    // 3. Allocate freed retain slots to active members without a ref, then recompute.
    for (const [memberId, slot] of this.slots) {
      if (!slot.activeTarget) continue;
      const hadRef = slot.ref !== null;
      if (!hadRef && this.sessions !== undefined) {
        this.tryAttachRetain(slot);
      }
      const refAttached = !hadRef && slot.ref !== null;
      if (refAttached || needsRecompute.has(memberId)) {
        if (this.recomputeSlot(slot)) changed = true;
      }
    }

    if (changed || this.snapshot.roomId !== this.roomId) {
      this.publishImmediate();
    }
  }

  /**
   * Synchronously inspect the member's click-time Turn identity from the currently retained
   * event source (or any already-live Session mounted elsewhere in the client) without creating
   * a new scope or performing async session loads (preventing a later Turn from being
   * misattributed to the click).
   */
  inspectMemberClickTurn(memberId: string, threadId: string): GroupLiveClickTurnStatus {
    if (this.disposed || this.roomId === null) return { status: "unknown" };
    const slot = this.slots.get(memberId);
    if (slot !== undefined && slot.threadId === threadId) {
      const latestTurn = inspectSessionLatestTurn(slot.ref);
      if (latestTurn !== null) {
        return latestTurn.closed
          ? { status: "closed" }
          : { status: "open", turnKey: latestTurn.turnKey };
      }
      if (slot.activity.turnClosed) return { status: "closed" };
      if (slot.lastObservedTurnKey !== null) {
        return { status: "open", turnKey: slot.lastObservedTurnKey };
      }
    }
    const sessions = this.sessions;
    if (sessions !== undefined && typeof sessions.retainInfo === "function") {
      const retainedCount = sessions.retainInfo(threadId as SessionId).getSnapshot().referenceCount;
      if (retainedCount > 0) {
        let tempRef: SessionReference | null = null;
        try {
          tempRef = sessions.retain(threadId as SessionId, { source: "groupLivePreview" });
          void tempRef.ready.catch(() => undefined);
          const latestTurn = inspectSessionLatestTurn(tempRef);
          if (latestTurn !== null) {
            return latestTurn.closed
              ? { status: "closed" }
              : { status: "open", turnKey: latestTurn.turnKey };
          }
        } catch {
          /* fall through to unknown */
        } finally {
          tempRef?.release();
        }
      }
    }
    return { status: "unknown" };
  }

  /** Capture the current room/thread/slot/turn identity before issuing an async cancel(). */
  getMemberStopToken(memberId: string, threadId: string): GroupLiveStopToken | null {
    if (this.disposed || this.roomId === null) return null;
    const slot = this.slots.get(memberId);
    if (slot === undefined || slot.threadId !== threadId) return null;
    return {
      roomId: this.roomId,
      memberId,
      threadId: slot.threadId,
      slotGeneration: slot.generation,
      turnKey: slot.lastObservedTurnKey,
      turnEpoch: slot.turnEpoch,
    };
  }

  /**
   * Check whether a previously captured stop token still matches the member's active turn.
   * When clicked before initial history arrived (`turnKey === null`), loading that first open
   * turn (`turnEpoch <= 1` and not closed) is treated as initial observation rather than replacement.
   */
  isMemberStopTokenCurrent(token: GroupLiveStopToken | null): boolean {
    if (this.disposed || token === null || this.roomId !== token.roomId) return false;
    const slot = this.slots.get(token.memberId);
    if (slot === undefined || !slot.activeTarget) return false;
    if (slot.threadId !== token.threadId) return false;
    if (slot.generation !== token.slotGeneration) return false;
    const latestTurn = inspectSessionLatestTurn(slot.ref);
    if (slot.activity.turnClosed || latestTurn?.closed === true) return false;
    if (token.turnKey === null) {
      return slot.turnEpoch <= 1;
    }
    if (slot.turnEpoch !== token.turnEpoch) return false;
    if (slot.lastObservedTurnKey !== token.turnKey) return false;
    return true;
  }

  /** Bypass post-turn streaming grace when the user explicitly stops a member Turn. */
  suppressGrace(memberId: string, guard?: GroupLiveStopGuard): boolean {
    if (this.disposed) return false;
    if (guard?.roomId !== undefined && this.roomId !== guard.roomId) return false;
    const slot = this.slots.get(memberId);
    if (slot === undefined) return false;
    if (guard?.threadId !== undefined && slot.threadId !== guard.threadId) return false;
    if (guard?.slotGeneration !== undefined && slot.generation !== guard.slotGeneration) {
      return false;
    }
    if (guard?.turnEpoch !== undefined && slot.turnEpoch !== guard.turnEpoch) {
      return false;
    }
    if (guard?.turnKey !== undefined && slot.lastObservedTurnKey !== guard.turnKey) {
      return false;
    }
    slot.suppressGrace = true;
    if (slot.inGracePeriod) {
      this.removeSlot(memberId);
      this.publishImmediate();
    }
    return true;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.releaseAllSlots();
    if (this.throttleTimer !== null) {
      clearTimeout(this.throttleTimer);
      this.throttleTimer = null;
    }
    this.pendingThrottledFlush = false;
    this.listeners.clear();
  }

  private activeRetainCount(): number {
    let count = 0;
    for (const slot of this.slots.values()) {
      if (slot.ref !== null) count++;
    }
    return count;
  }

  private tryAttachRetain(slot: TrackedMemberSlot): void {
    if (this.sessions === undefined || slot.ref !== null) return;
    if (this.activeRetainCount() >= this.maxRetains()) return;
    let ref: SessionReference;
    try {
      ref = this.sessions.retain(slot.threadId as SessionId, { source: "groupLivePreview" });
    } catch {
      return;
    }
    slot.ref = ref;
    void ref.ready.catch(() => undefined);
    try {
      slot.unsubscribeEvents = ref.binding.eventSource.subscribe(() => {
        this.handleEventSourceChange(slot.memberId);
      });
    } catch {
      this.releaseSlotRef(slot);
    }
  }

  private handleEventSourceChange(memberId: string): void {
    if (this.disposed) return;
    const slot = this.slots.get(memberId);
    if (slot === undefined) return;
    const prev = slot.activity;
    const changed = this.recomputeSlot(slot);
    if (!changed) return;

    // Throttle high-frequency text streaming deltas; flush phase/tool/lifecycle transitions immediately.
    const textOnlyStreamingDelta =
      prev.phase === "streaming" &&
      slot.activity.phase === "streaming" &&
      prev.turnClosed === slot.activity.turnClosed &&
      prev.startedAtMs === slot.activity.startedAtMs &&
      !slot.inGracePeriod;

    if (textOnlyStreamingDelta && this.throttleMs() > 0) {
      this.scheduleThrottledPublish();
    } else {
      this.publishImmediate();
    }
  }

  private recomputeSlot(slot: TrackedMemberSlot): boolean {
    const prevActivity = slot.activity;
    const prevGrace = slot.inGracePeriod;
    const prevHidden = slot.settledHidden;

    // A retired member in its post-turn grace window holds its frozen streaming preview
    // until either the persisted GroupMessage arrives or the grace timer expires.
    if (!slot.activeTarget && slot.inGracePeriod) {
      return false;
    }

    const entries = readEventEntries(slot.ref);

    if (entries === null) {
      if (slot.settledTurnKey !== null && slot.pendingKind === undefined) {
        slot.settledHidden = true;
        return prevHidden !== slot.settledHidden || prevGrace !== slot.inGracePeriod;
      }
      slot.settledHidden = false;
      const next = fallbackActivity(slot.pendingKind, slot.firstObservedAtMs);
      slot.activity = next;
      return (
        !isSameLiveActivity(prevActivity, next) ||
        prevGrace !== slot.inGracePeriod ||
        prevHidden !== slot.settledHidden
      );
    }

    const turnInfo = inspectLatestTurn(entries);
    const prevSettledTurnKey = slot.settledTurnKey;

    // If the latest turn matches one whose persisted GroupMessage already arrived, suppress
    // both open streaming duplicates and any late turn/end grace revival until a new turn starts.
    if (slot.settledTurnKey !== null) {
      if (turnInfo === null || turnInfo.turnKey === slot.settledTurnKey) {
        if (slot.pendingKind !== undefined) {
          slot.settledHidden = false;
          const next = fallbackActivity(slot.pendingKind, slot.firstObservedAtMs);
          slot.activity = next;
          return (
            !isSameLiveActivity(prevActivity, next) ||
            prevGrace !== slot.inGracePeriod ||
            prevHidden !== slot.settledHidden
          );
        }
        slot.settledHidden = true;
        return prevHidden !== slot.settledHidden || prevGrace !== slot.inGracePeriod;
      }
      slot.settledTurnKey = null;
      slot.settledHidden = false;
    }

    const derived = deriveLiveActivityFromEvents(entries, slot.pendingKind, slot.firstObservedAtMs);

    if (derived !== null) {
      const isNewTurn =
        turnInfo !== null &&
        !turnInfo.closed &&
        slot.lastObservedTurnKey !== null &&
        turnInfo.turnKey !== slot.lastObservedTurnKey;
      if (turnInfo !== null && !turnInfo.closed && slot.lastObservedTurnKey !== turnInfo.turnKey) {
        if (isNewTurn && slot.lastObservedTurnKey !== prevSettledTurnKey && !slot.suppressGrace) {
          slot.unsettledPriorTurns += 1;
        }
        slot.turnEpoch += 1;
        slot.lastObservedTurnKey = turnInfo.turnKey;
      }
      if (derived.phase !== "starting" || (turnInfo !== null && !turnInfo.closed)) {
        slot.hasSeenOpenTurn = true;
      }
      if (isNewTurn || slot.inGracePeriod) {
        this.clearGraceTimer(slot);
        slot.inGracePeriod = false;
        slot.graceEnteredAtMs = null;
        slot.firstStreamedAtMs = null;
        slot.suppressGrace = false;
      }
      slot.settledHidden = false;
      slot.lastOpenActivity = derived;
      slot.activity = derived;
      if (slot.firstStreamedAtMs === null && hasStreamingReply(derived)) {
        slot.firstStreamedAtMs = this.now();
      }
      return (
        !isSameLiveActivity(prevActivity, derived) ||
        prevGrace !== slot.inGracePeriod ||
        prevHidden !== slot.settledHidden
      );
    }

    // Latest turn in entries is closed (`turn/end` seen) and no pending interaction.
    if (
      slot.hasSeenOpenTurn &&
      slot.lastOpenActivity?.phase === "streaming" &&
      !slot.suppressGrace
    ) {
      if (!slot.inGracePeriod) {
        this.enterGracePeriod(slot);
      }
      return (
        !isSameLiveActivity(prevActivity, slot.activity) ||
        prevGrace !== slot.inGracePeriod ||
        prevHidden !== slot.settledHidden
      );
    }

    if (slot.activeTarget) {
      if (slot.suppressGrace) return false;
      const next = fallbackActivity(slot.pendingKind, slot.firstObservedAtMs);
      slot.activity = next;
      return (
        !isSameLiveActivity(prevActivity, next) ||
        prevGrace !== slot.inGracePeriod ||
        prevHidden !== slot.settledHidden
      );
    }

    this.removeSlot(slot.memberId);
    return true;
  }

  private shouldKeepGrace(slot: TrackedMemberSlot): boolean {
    return (
      !slot.suppressGrace &&
      slot.hasSeenOpenTurn &&
      slot.lastOpenActivity?.phase === "streaming" &&
      Boolean(slot.lastOpenActivity.streamingText?.trim())
    );
  }

  private enterGracePeriod(slot: TrackedMemberSlot): void {
    slot.inGracePeriod = true;
    slot.graceEnteredAtMs = this.now();
    if (slot.lastOpenActivity !== null) {
      slot.activity = { ...slot.lastOpenActivity, turnClosed: true };
    }
    if (!slot.activeTarget) {
      // Once the member is no longer running, release the SessionReference immediately;
      // the frozen streaming text stays cached in memory for the brief grace window.
      this.releaseSlotRef(slot);
    }
    this.clearGraceTimer(slot);
    slot.graceTimer = setTimeout(() => {
      slot.graceTimer = null;
      if (this.disposed) return;
      const current = this.slots.get(slot.memberId);
      if (current !== slot) return;
      if (!slot.activeTarget) {
        this.removeSlot(slot.memberId);
        this.publishImmediate();
        return;
      }
      if (!slot.inGracePeriod) return;
      // Member is still reported active: clear the expired grace preview but preserve the slot
      // and event subscription so the next turn is observed immediately without waiting for sync.
      slot.inGracePeriod = false;
      slot.graceEnteredAtMs = null;
      slot.firstStreamedAtMs = null;
      slot.hasSeenOpenTurn = false;
      slot.lastOpenActivity = null;
      slot.suppressGrace = false;
      slot.turnEpoch += 1;
      this.recomputeSlot(slot);
      this.publishImmediate();
    }, this.graceMs());
  }

  private clearGraceTimer(slot: TrackedMemberSlot): void {
    if (slot.graceTimer !== null) {
      clearTimeout(slot.graceTimer);
      slot.graceTimer = null;
    }
  }

  private releaseSlotRef(slot: TrackedMemberSlot): void {
    if (slot.unsubscribeEvents !== null) {
      try {
        slot.unsubscribeEvents();
      } catch {
        // Ignore teardown errors.
      }
      slot.unsubscribeEvents = null;
    }
    if (slot.ref !== null) {
      const ref = slot.ref;
      slot.ref = null;
      try {
        ref.release();
      } catch {
        // Ignore already-released errors.
      }
    }
  }

  private removeSlot(memberId: string): void {
    const slot = this.slots.get(memberId);
    if (slot === undefined) return;
    this.clearGraceTimer(slot);
    this.releaseSlotRef(slot);
    this.slots.delete(memberId);
  }

  private releaseAllSlots(): void {
    for (const memberId of [...this.slots.keys()]) {
      this.removeSlot(memberId);
    }
  }

  private scheduleThrottledPublish(): void {
    if (this.throttleTimer !== null) {
      this.pendingThrottledFlush = true;
      return;
    }
    this.publishImmediate();
    this.throttleTimer = setTimeout(() => {
      this.throttleTimer = null;
      if (this.pendingThrottledFlush && !this.disposed) {
        this.pendingThrottledFlush = false;
        this.publishImmediate();
      }
    }, this.throttleMs());
  }

  private publishImmediate(): void {
    if (this.throttleTimer !== null) {
      clearTimeout(this.throttleTimer);
      this.throttleTimer = null;
    }
    this.pendingThrottledFlush = false;
    const entries = [...this.slots.values()]
      .filter((slot) => !slot.settledHidden)
      .sort(compareLiveSlots)
      .map(({ member, activity, inGracePeriod }) => ({ member, activity, inGracePeriod }));
    this.snapshot = {
      roomId: this.roomId,
      entries,
    };
    for (const listener of this.listeners) {
      listener();
    }
  }
}
