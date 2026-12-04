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

interface TrackedMemberSlot {
  readonly memberId: string;
  readonly threadId: string;
  member: GroupMember;
  rosterIndex: number;
  firstStreamedAtMs: number | null;
  graceEnteredAtMs: number | null;
  activeTarget: boolean;
  pendingKind?: GroupPendingInteractionKind | undefined;
  readonly firstObservedAtMs: number;
  baselineSeq: number;
  hasSeenOpenTurn: boolean;
  lastOpenActivity: GroupMemberLiveActivity | null;
  activity: GroupMemberLiveActivity;
  ref: SessionReference | null;
  unsubscribeEvents: (() => void) | null;
  graceTimer: ReturnType<typeof setTimeout> | null;
  inGracePeriod: boolean;
  suppressGrace: boolean;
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

function latestAgentSeqMap(messages: readonly GroupMessage[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const msg of messages) {
    if (msg.senderType !== "agent" || msg.senderMemberId === undefined) continue;
    const prev = map.get(msg.senderMemberId) ?? 0;
    if (msg.seq > prev) map.set(msg.senderMemberId, msg.seq);
  }
  return map;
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

    const latestSeqByMember = latestAgentSeqMap(input.messages);
    const targetByMemberId = new Map(
      input.targets.map((target, rosterIndex) => [target.member.memberId, { target, rosterIndex }]),
    );

    let changed = false;

    // 1. Reconcile existing slots: update active targets, clear resolved grace periods, or retire.
    for (const [memberId, slot] of [...this.slots]) {
      const match = targetByMemberId.get(memberId);
      const currentSeq = latestSeqByMember.get(memberId) ?? 0;

      // If member's threadId was rebound, recreate the slot cleanly.
      if (match !== undefined && match.target.member.threadId !== slot.threadId) {
        this.removeSlot(memberId);
        changed = true;
        continue;
      }

      if (match !== undefined) {
        const { target, rosterIndex } = match;
        slot.member = target.member;
        if (slot.rosterIndex !== rosterIndex) {
          slot.rosterIndex = rosterIndex;
          changed = true;
        }
        slot.activeTarget = true;
        const pendingChanged = slot.pendingKind !== target.pendingKind;
        slot.pendingKind = target.pendingKind;

        // If a persisted message arrived while in grace period, reset baseline and exit grace.
        const graceResolved = slot.inGracePeriod && currentSeq > slot.baselineSeq;
        if (graceResolved) {
          this.clearGraceTimer(slot);
          slot.inGracePeriod = false;
          slot.graceEnteredAtMs = null;
          slot.firstStreamedAtMs = null;
          slot.suppressGrace = false;
          slot.baselineSeq = currentSeq;
          slot.hasSeenOpenTurn = false;
          slot.lastOpenActivity = null;
          changed = true;
        }

        if (slot.ref === null && this.sessions !== undefined) {
          this.tryAttachRetain(slot);
        }

        if (graceResolved || pendingChanged || slot.ref === null) {
          if (this.recomputeSlot(slot)) changed = true;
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
        member: target.member,
        rosterIndex,
        firstStreamedAtMs: null,
        graceEnteredAtMs: null,
        activeTarget: true,
        pendingKind: target.pendingKind,
        firstObservedAtMs: startedAtMs,
        baselineSeq: latestSeqByMember.get(memberId) ?? 0,
        hasSeenOpenTurn: false,
        lastOpenActivity: null,
        activity: fallbackActivity(target.pendingKind, startedAtMs),
        ref: null,
        unsubscribeEvents: null,
        graceTimer: null,
        inGracePeriod: false,
        suppressGrace: false,
      };
      this.slots.set(memberId, slot);
      this.tryAttachRetain(slot);
      this.recomputeSlot(slot);
      changed = true;
    }

    if (changed || this.snapshot.roomId !== this.roomId) {
      this.publishImmediate();
    }
  }

  /** Bypass post-turn streaming grace when the user explicitly stops a member Turn. */
  suppressGrace(memberId: string): void {
    if (this.disposed) return;
    const slot = this.slots.get(memberId);
    if (slot === undefined) return;
    slot.suppressGrace = true;
    if (slot.inGracePeriod) {
      this.removeSlot(memberId);
      this.publishImmediate();
    }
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

    // A retired member in its post-turn grace window holds its frozen streaming preview
    // until either the persisted GroupMessage arrives or the grace timer expires.
    if (!slot.activeTarget && slot.inGracePeriod) {
      return false;
    }

    const entries = readEventEntries(slot.ref);

    if (entries === null) {
      const next = fallbackActivity(slot.pendingKind, slot.firstObservedAtMs);
      slot.activity = next;
      return !isSameLiveActivity(prevActivity, next) || prevGrace !== slot.inGracePeriod;
    }

    const derived = deriveLiveActivityFromEvents(entries, slot.pendingKind, slot.firstObservedAtMs);

    if (derived !== null) {
      if (derived.phase !== "starting" || this.hasOpenTurnStart(entries)) {
        slot.hasSeenOpenTurn = true;
      }
      slot.lastOpenActivity = derived;
      if (slot.inGracePeriod) {
        this.clearGraceTimer(slot);
        slot.inGracePeriod = false;
        slot.graceEnteredAtMs = null;
      }
      slot.activity = derived;
      if (slot.firstStreamedAtMs === null && hasStreamingReply(derived)) {
        slot.firstStreamedAtMs = this.now();
      }
      return !isSameLiveActivity(prevActivity, derived) || prevGrace !== slot.inGracePeriod;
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
      return !isSameLiveActivity(prevActivity, slot.activity) || prevGrace !== slot.inGracePeriod;
    }

    if (slot.activeTarget) {
      if (slot.suppressGrace) return false;
      const next = fallbackActivity(slot.pendingKind, slot.firstObservedAtMs);
      slot.activity = next;
      return !isSameLiveActivity(prevActivity, next) || prevGrace !== slot.inGracePeriod;
    }

    this.removeSlot(slot.memberId);
    return true;
  }

  private hasOpenTurnStart(entries: readonly SessionEventLikeEntry[]): boolean {
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (entry?.type !== "event") continue;
      if (entry.event.type === "turn/end") return false;
      if (entry.event.type === "turn/start") return true;
    }
    return false;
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
      if (!slot.activeTarget || slot.inGracePeriod) {
        this.removeSlot(slot.memberId);
        this.publishImmediate();
      }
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
