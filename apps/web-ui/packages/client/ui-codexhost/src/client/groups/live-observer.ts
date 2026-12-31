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
  SessionEventWindow,
  SessionReference,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { GroupPendingInteractionKind } from "./derive.ts";
import {
  isSameLiveActivity,
  LiveActivityTracker,
  type GroupMemberLiveActivity,
  type LiveTrackerApplyKind,
  type TrackedLatestTurnInfo,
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

export interface GroupLiveMetaSnapshot {
  readonly roomId: string | null;
  readonly hasEntries: boolean;
  readonly entryMemberIds: readonly string[];
  readonly needsYouMemberIds: readonly string[];
}

export interface GroupLiveDiagnostics {
  readonly activeRoomId: string | null;
  readonly retainedCount: number;
  readonly graceCount: number;
  readonly estimatedBytes: number;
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
  latestMemberMessageAtMs: number | null;
  hasSeenOpenTurn: boolean;
  turnEpoch: number;
  unsettledPriorTurns: number;
  lastObservedTurnKey: string | null;
  settledTurnKey: string | null;
  settledHidden: boolean;
  lastOpenActivity: GroupMemberLiveActivity | null;
  activity: GroupMemberLiveActivity;
  ref: SessionReference | null;
  tracker: LiveActivityTracker;
  lastEventRevision: number | null;
  dirtyDelta: boolean;
  unsubscribeEvents: (() => void) | null;
  graceTimer: ReturnType<typeof setTimeout> | null;
  inGracePeriod: boolean;
  suppressGrace: boolean;
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameLiveTarget(a: GroupLiveObserverTarget, b: GroupLiveObserverTarget): boolean {
  return (
    a.status === b.status &&
    a.pendingKind === b.pendingKind &&
    a.member.memberId === b.member.memberId &&
    a.member.threadId === b.member.threadId &&
    a.member.displayName === b.member.displayName &&
    a.member.harnessId === b.member.harnessId &&
    a.member.roleSlug === b.member.roleSlug &&
    a.member.roleSnapshot?.name === b.member.roleSnapshot?.name &&
    a.member.roleSnapshot?.accentColor === b.member.roleSnapshot?.accentColor &&
    JSON.stringify(a.member.roleSnapshot?.avatar) === JSON.stringify(b.member.roleSnapshot?.avatar)
  );
}

/** Returns whether two live-observer target lists match in order and rendered member metadata. */
export function sameLiveTargetList(
  prev: readonly GroupLiveObserverTarget[],
  next: readonly GroupLiveObserverTarget[],
): boolean {
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    if (!sameLiveTarget(prev[i]!, next[i]!)) return false;
  }
  return true;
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
  // Finished replies in grace sit next to persisted messages; active members keep stable roster order
  // so toggling between mid-turn prose and tool calls does not bounce rows around.
  if (a.inGracePeriod !== b.inGracePeriod) return a.inGracePeriod ? -1 : 1;
  if (a.inGracePeriod) {
    if (a.graceEnteredAtMs !== null && b.graceEnteredAtMs !== null) {
      const graceOrder = a.graceEnteredAtMs - b.graceEnteredAtMs;
      if (graceOrder !== 0) return graceOrder;
    }
    if (a.firstStreamedAtMs !== b.firstStreamedAtMs) {
      return (a.firstStreamedAtMs ?? Infinity) - (b.firstStreamedAtMs ?? Infinity);
    }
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

function latestMessageCreatedAtMsOf(messages: readonly GroupMessage[]): number | null {
  let max: number | null = null;
  for (const msg of messages) {
    const parsed = Date.parse(msg.createdAt);
    if (Number.isFinite(parsed) && (max === null || parsed > max)) {
      max = parsed;
    }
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

function readEventWindow(ref: SessionReference | null): SessionEventWindow | null {
  if (ref === null) return null;
  try {
    return ref.binding.eventSource.getSnapshot();
  } catch {
    return null;
  }
}

function readEventEntries(ref: SessionReference | null): readonly SessionEventLikeEntry[] | null {
  const window = readEventWindow(ref);
  if (window === null) return null;
  try {
    return window.entries;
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
  private readonly metaListeners = new Set<() => void>();
  private readonly slots = new Map<string, TrackedMemberSlot>();
  private roomId: string | null = null;
  private snapshot: GroupLiveSnapshot = { roomId: null, entries: [] };
  private metaSnapshot: GroupLiveMetaSnapshot = {
    roomId: null,
    hasEntries: false,
    entryMemberIds: [],
    needsYouMemberIds: [],
  };
  private disposed = false;
  private nextSlotGeneration = 1;
  private throttleTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingThrottledFlush = false;
  private pendingSnapshotPublish = false;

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

  subscribeMeta = (listener: () => void): (() => void) => {
    this.metaListeners.add(listener);
    return () => {
      this.metaListeners.delete(listener);
    };
  };

  getMetaSnapshot = (): GroupLiveMetaSnapshot => this.metaSnapshot;

  getDiagnostics(): GroupLiveDiagnostics {
    let retainedCount = 0;
    let graceCount = 0;
    let estimatedBytes = 0;
    for (const slot of this.slots.values()) {
      if (slot.inGracePeriod) graceCount += 1;
      if (slot.ref !== null) {
        retainedCount += 1;
        const raw = this.sessions?.estimatedBytes?.(slot.threadId as SessionId) ?? 0;
        if (Number.isFinite(raw) && raw > 0) {
          estimatedBytes += raw;
        }
      }
    }
    return {
      activeRoomId: this.disposed ? null : this.roomId,
      retainedCount,
      graceCount,
      estimatedBytes,
    };
  }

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
        const latestMemberMsgAtMs = latestMessageCreatedAtMsOf(memberMessages);
        if (
          latestMemberMsgAtMs !== null &&
          (slot.latestMemberMessageAtMs === null ||
            latestMemberMsgAtMs > slot.latestMemberMessageAtMs)
        ) {
          slot.latestMemberMessageAtMs = latestMemberMsgAtMs;
        }
        let messageSettledCurrentTurn = false;
        let progressSuperseded = false;
        if (newMessages.length > 0) {
          slot.baselineSeq = currentSeq;
          const consumedPrior = Math.min(slot.unsettledPriorTurns, newMessages.length);
          slot.unsettledPriorTurns -= consumedPrior;
          const remainingNewMessages = newMessages.length - consumedPrior;

          if (remainingNewMessages > 0) {
            const hasAttachedWindow = this.syncSlotTracker(slot) !== "detached";
            const turnInfo: TrackedLatestTurnInfo | null = hasAttachedWindow
              ? slot.tracker.getLatestTurn()
              : null;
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
              hasAttachedWindow &&
              turnInfo !== null &&
              !turnInfo.closed &&
              slot.tracker.derive(slot.pendingKind, slot.firstObservedAtMs)?.phase === "streaming";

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
            } else if (!messagePredatesOpenTurn && turnInfo !== null && !turnInfo.closed) {
              // Member published a mid-turn group update (e.g. via CLI `group post`) while
              // continuing background tool/thinking work; clear superseded pre-post progress text.
              slot.tracker.clearProgressUpdates();
              progressSuperseded = true;
            }
          }
        }

        if (
          messageSettledCurrentTurn ||
          progressSuperseded ||
          pendingChanged ||
          wasInactive ||
          slot.ref === null
        ) {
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

        if (!slot.suppressGrace && slot.ref !== null) {
          this.flushPendingOpenTextBeforeRetire(slot);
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
      const existingMemberMessages = agentMessagesByMember.get(memberId) ?? [];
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
        baselineSeq: latestSeqOf(existingMemberMessages),
        latestMemberMessageAtMs: latestMessageCreatedAtMsOf(existingMemberMessages),
        hasSeenOpenTurn: false,
        turnEpoch: 0,
        unsettledPriorTurns: 0,
        lastObservedTurnKey: null,
        settledTurnKey: null,
        settledHidden: false,
        lastOpenActivity: null,
        activity: fallbackActivity(target.pendingKind, startedAtMs),
        ref: null,
        tracker: new LiveActivityTracker({ roomId: this.roomId }),
        lastEventRevision: null,
        dirtyDelta: false,
        unsubscribeEvents: null,
        graceTimer: null,
        inGracePeriod: false,
        suppressGrace: false,
      };
      this.slots.set(memberId, slot);
      needsRecompute.add(memberId);
      changed = true;
    }

    // 3. Allocate freed retain slots to active members without a ref, prioritizing `needs-you`
    // members so remote/local approval & question interactions stay hydrated even in large groups.
    const activeEntries = Array.from(this.slots.entries()).filter(([, slot]) => slot.activeTarget);
    activeEntries.sort(([, a], [, b]) => {
      const aNeeds = a.pendingKind !== undefined ? 0 : 1;
      const bNeeds = b.pendingKind !== undefined ? 0 : 1;
      if (aNeeds !== bNeeds) return aNeeds - bNeeds;
      return a.rosterIndex - b.rosterIndex;
    });
    for (const [memberId, slot] of activeEntries) {
      const hadRef = slot.ref !== null;
      if (!hadRef && this.sessions !== undefined) {
        if (slot.pendingKind !== undefined && this.activeRetainCount() >= this.maxRetains()) {
          const evictable = Array.from(this.slots.values()).find(
            (candidate) =>
              candidate.memberId !== memberId &&
              candidate.ref !== null &&
              candidate.pendingKind === undefined,
          );
          if (evictable !== undefined) {
            this.releaseSlotRef(evictable);
          }
        }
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
      const hasAttachedWindow = this.syncSlotTracker(slot) !== "detached";
      const latestTurn = hasAttachedWindow ? slot.tracker.getLatestTurn() : null;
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
    const hasAttachedWindow = this.syncSlotTracker(slot) !== "detached";
    const latestTurn = hasAttachedWindow ? slot.tracker.getLatestTurn() : null;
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
    this.roomId = null;
    if (this.throttleTimer !== null) {
      clearTimeout(this.throttleTimer);
      this.throttleTimer = null;
    }
    this.pendingThrottledFlush = false;
    this.pendingSnapshotPublish = false;
    this.listeners.clear();
    this.metaListeners.clear();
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

  private syncSlotTracker(slot: TrackedMemberSlot): LiveTrackerApplyKind | "replace" | "detached" {
    const window = readEventWindow(slot.ref);
    if (window === null) return "detached";
    const revision = window.revision;
    if (slot.lastEventRevision !== null && revision === slot.lastEventRevision) {
      return "noop";
    }
    if (
      slot.lastEventRevision !== null &&
      typeof revision === "number" &&
      revision === slot.lastEventRevision + 1 &&
      window.change !== undefined
    ) {
      const change = window.change;
      slot.lastEventRevision = revision;
      switch (change.kind) {
        case "prepend": {
          // If the window already includes the latest turn's start, prepending older history
          // cannot change the latest turn. Otherwise the window started mid-turn and prepending
          // may supply the missing `turn/start`, so rehydrate from the full window.
          if (slot.tracker.getLatestTurn() !== null) {
            return "noop";
          }
          const entries = readEventEntries(slot.ref);
          if (entries === null) return "detached";
          slot.tracker.resetFromEntries(entries);
          return "replace";
        }
        case "append": {
          let highest: LiveTrackerApplyKind = "noop";
          for (const entry of change.entries) {
            const kind = slot.tracker.applyEntry(entry);
            if (kind === "lifecycle") highest = "lifecycle";
            else if (kind === "delta" && highest === "noop") highest = "delta";
          }
          return highest;
        }
        case "settle-assistant": {
          const settled = slot.tracker.settleAssistant(String(change.attemptId), change.entry);
          if (settled === "rehydrate") {
            const entries = readEventEntries(slot.ref);
            if (entries === null) return "detached";
            slot.tracker.resetFromEntries(entries);
            return "lifecycle";
          }
          return settled;
        }
        case "replace": {
          const entries = readEventEntries(slot.ref);
          if (entries === null) return "detached";
          slot.tracker.resetFromEntries(entries);
          return "replace";
        }
      }
    }
    const entries = readEventEntries(slot.ref);
    if (entries === null) return "detached";
    slot.tracker.resetFromEntries(entries);
    slot.lastEventRevision = typeof revision === "number" ? revision : null;
    return "replace";
  }

  private handleEventSourceChange(memberId: string): void {
    if (this.disposed) return;
    const slot = this.slots.get(memberId);
    if (slot === undefined) return;
    const changeKind = this.syncSlotTracker(slot);
    if (changeKind === "detached" || changeKind === "noop") return;
    if (!slot.activeTarget && slot.inGracePeriod) return;

    if (changeKind === "delta" && this.throttleMs() > 0) {
      if (this.throttleTimer !== null) {
        slot.dirtyDelta = true;
        this.pendingThrottledFlush = true;
        return;
      }
      slot.dirtyDelta = false;
      const changed = this.recomputeSlot(slot);
      if (changed) {
        this.scheduleThrottledPublish();
      }
      return;
    }

    slot.dirtyDelta = false;
    const prev = slot.activity;
    const changed = this.recomputeSlot(slot);
    if (!changed) return;

    // Throttle high-frequency text streaming deltas on replace-only sources; flush lifecycle transitions immediately.
    const textOnlyStreamingDelta =
      changeKind === "replace" &&
      prev.phase === "streaming" &&
      slot.activity.phase === "streaming" &&
      prev.turnClosed === slot.activity.turnClosed &&
      prev.startedAtMs === slot.activity.startedAtMs &&
      (prev.progressUpdates?.length ?? 0) === (slot.activity.progressUpdates?.length ?? 0) &&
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

    const attached = this.syncSlotTracker(slot) !== "detached";
    slot.dirtyDelta = false;

    if (!attached) {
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

    const turnInfo = slot.tracker.getLatestTurn();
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

    let derived = slot.tracker.derive(slot.pendingKind, slot.firstObservedAtMs);

    if (
      derived !== null &&
      turnInfo !== null &&
      !turnInfo.closed &&
      derived.progressUpdates !== undefined &&
      derived.progressUpdates.length > 0 &&
      slot.latestMemberMessageAtMs !== null &&
      (turnInfo.startedAtMs === undefined || slot.latestMemberMessageAtMs >= turnInfo.startedAtMs)
    ) {
      const cutoffMs = slot.latestMemberMessageAtMs;
      const freshUpdates = derived.progressUpdates.filter(
        (update) => update.timestampMs === undefined || update.timestampMs > cutoffMs,
      );
      if (freshUpdates.length !== derived.progressUpdates.length) {
        const { progressUpdates: _dropped, ...rest } = derived;
        derived = freshUpdates.length > 0 ? { ...rest, progressUpdates: freshUpdates } : rest;
      }
    }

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
    // Preserve any streaming text received during the throttle cooldown before `turn/end`
    // cleared the tracker's open-turn buffers.
    if (turnInfo !== null && turnInfo.closed && slot.hasSeenOpenTurn) {
      const closedSnap = slot.tracker.getClosedTurnStreamingSnapshot();
      if (closedSnap !== null && closedSnap.turnKey === slot.lastObservedTurnKey) {
        slot.lastOpenActivity = {
          phase: "streaming",
          startedAtMs:
            closedSnap.startedAtMs ?? slot.lastOpenActivity?.startedAtMs ?? slot.firstObservedAtMs,
          streamingText: closedSnap.streamingText,
          turnClosed: false,
        };
      }
    }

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

  private flushPendingOpenTextBeforeRetire(slot: TrackedMemberSlot): void {
    const attached = this.syncSlotTracker(slot) !== "detached";
    slot.dirtyDelta = false;
    if (!attached) return;
    const turnInfo = slot.tracker.getLatestTurn();
    if (turnInfo === null) return;
    if (slot.settledTurnKey !== null && turnInfo.turnKey === slot.settledTurnKey) return;
    if (!turnInfo.closed) {
      const derived = slot.tracker.derive(undefined, slot.firstObservedAtMs);
      if (derived !== null && derived.phase === "streaming") {
        slot.lastObservedTurnKey = turnInfo.turnKey;
        slot.hasSeenOpenTurn = true;
        slot.lastOpenActivity = derived;
      }
      return;
    }
    if (slot.hasSeenOpenTurn) {
      const closedSnap = slot.tracker.getClosedTurnStreamingSnapshot();
      if (closedSnap !== null && closedSnap.turnKey === slot.lastObservedTurnKey) {
        slot.lastOpenActivity = {
          phase: "streaming",
          startedAtMs:
            closedSnap.startedAtMs ?? slot.lastOpenActivity?.startedAtMs ?? slot.firstObservedAtMs,
          streamingText: closedSnap.streamingText,
          turnClosed: false,
        };
      }
    }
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
      slot.lastEventRevision = null;
      slot.dirtyDelta = false;
      slot.tracker.reset();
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

  private flushDirtySlots(): boolean {
    let anyChanged = false;
    for (const slot of this.slots.values()) {
      if (!slot.dirtyDelta) continue;
      slot.dirtyDelta = false;
      if (this.recomputeSlot(slot)) {
        anyChanged = true;
      }
    }
    return anyChanged;
  }

  private scheduleThrottledPublish(): void {
    if (this.throttleTimer !== null) {
      this.pendingThrottledFlush = true;
      this.pendingSnapshotPublish = true;
      return;
    }
    this.publishImmediate();
    this.startThrottleCooldown();
  }

  private startThrottleCooldown(): void {
    this.throttleTimer = setTimeout(() => {
      this.throttleTimer = null;
      if ((this.pendingThrottledFlush || this.pendingSnapshotPublish) && !this.disposed) {
        const forcePublish = this.pendingSnapshotPublish;
        this.pendingThrottledFlush = false;
        this.pendingSnapshotPublish = false;
        const dirtyChanged = this.flushDirtySlots();
        if (forcePublish || dirtyChanged) {
          this.publishImmediate();
          this.startThrottleCooldown();
        }
      }
    }, this.throttleMs());
  }

  private publishImmediate(): void {
    if (this.throttleTimer !== null) {
      clearTimeout(this.throttleTimer);
      this.throttleTimer = null;
    }
    this.pendingThrottledFlush = false;
    this.pendingSnapshotPublish = false;
    this.flushDirtySlots();
    const entries = [...this.slots.values()]
      .filter((slot) => !slot.settledHidden)
      .sort(compareLiveSlots)
      .map(({ member, activity, inGracePeriod }) => ({ member, activity, inGracePeriod }));
    this.snapshot = {
      roomId: this.roomId,
      entries,
    };
    const nextHasEntries = entries.length > 0;
    const nextEntryMemberIds = entries.map((entry) => entry.member.memberId);
    const nextNeedsYouIds = entries
      .filter((entry) => entry.activity.phase === "needs-you")
      .map((entry) => entry.member.memberId);
    const metaChanged =
      this.metaSnapshot.roomId !== this.roomId ||
      this.metaSnapshot.hasEntries !== nextHasEntries ||
      !sameStringArray(this.metaSnapshot.entryMemberIds, nextEntryMemberIds) ||
      !sameStringArray(this.metaSnapshot.needsYouMemberIds, nextNeedsYouIds);
    if (metaChanged) {
      this.metaSnapshot = {
        roomId: this.roomId,
        hasEntries: nextHasEntries,
        entryMemberIds: nextEntryMemberIds,
        needsYouMemberIds: nextNeedsYouIds,
      };
    }
    for (const listener of this.listeners) {
      listener();
    }
    if (metaChanged) {
      for (const listener of this.metaListeners) {
        listener();
      }
    }
  }
}
