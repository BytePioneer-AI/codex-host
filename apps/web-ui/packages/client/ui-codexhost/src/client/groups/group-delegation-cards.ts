/**
 * Pure derivations for workbench-style delegation cards in lightweight Group Chat rooms.
 * Combines Host `WatchSetProgress` waves owned by the room leader with `deriveRoomDelegatedThreads`
 * so parallel `delegate start` + `thread watch-all` batches and standalone delegations render
 * inline in the main timeline without introducing a parallel orchestration protocol.
 */
import type {
  GroupMember,
  GroupMessage,
  GroupRoom,
  ThreadRoleSnapshot,
  WatchSetDeliveryState,
  WatchSetMemberState,
  WatchSetProgress,
  WatchSetProgressMember,
} from "@codexhost/shared-contracts";
import {
  localThreadId,
  threadReferenceUri,
} from "@deepseek-ai/dsh-client-ui-conversation/thread-reference";
import { foldingLeaderId } from "./collaboration-folds.ts";
import type { GroupDelegatedThreadItem, GroupSubsessionPendingKind } from "./subsessions.ts";

export type GroupDelegationCardTone = "warning" | "error" | "active" | "done" | "muted";

export interface GroupDelegationCardItem {
  readonly threadId: string;
  readonly hostId?: string | undefined;
  readonly title: string;
  readonly state: WatchSetMemberState;
  /** True when a settled historical WatchSet recorded `needsInput` that the user has already answered. */
  readonly staleNeedsInput?: boolean | undefined;
  readonly pendingKind?: GroupSubsessionPendingKind | undefined;
  readonly startedAt?: number | undefined;
  readonly durationMs?: number | undefined;
  readonly note?: string | undefined;
  readonly harnessId?: string | undefined;
  readonly roleSnapshot?: ThreadRoleSnapshot | GroupMember["roleSnapshot"] | undefined;
  readonly memberDisplayName?: string | undefined;
  readonly ownerMember?: GroupMember | undefined;
}

export interface GroupDelegationCardCounts {
  readonly total: number;
  readonly needsInput: number;
  readonly error: number;
  readonly running: number;
  readonly completed: number;
}

export interface GroupDelegationCard {
  readonly id: string;
  readonly source: "watch-set" | "delegated";
  readonly items: readonly GroupDelegationCardItem[];
  readonly counts: GroupDelegationCardCounts;
  readonly tone: GroupDelegationCardTone;
  readonly deliveryState?: WatchSetDeliveryState | undefined;
  readonly reportedToLeader: boolean;
  /** Attention-first default: auto-expand when any item needs input or failed. */
  readonly defaultExpanded: boolean;
  readonly startedAt: number;
  readonly updatedAt: number;
  readonly durationMs: number | undefined;
  readonly firstNeedsInputThreadId?: string | undefined;
}

export interface GroupDelegationCardPlacement {
  readonly cards: readonly GroupDelegationCard[];
  readonly byAfterMessageId: ReadonlyMap<string, readonly GroupDelegationCard[]>;
  readonly trailingCards: readonly GroupDelegationCard[];
}

const EMPTY_BY_AFTER: ReadonlyMap<string, readonly GroupDelegationCard[]> = new Map();
const EMPTY_PLACEMENT: GroupDelegationCardPlacement = Object.freeze({
  cards: Object.freeze([]),
  byAfterMessageId: EMPTY_BY_AFTER,
  trailingCards: Object.freeze([]),
});

/** Window for grouping standalone delegated threads that did not use `thread watch-all`. */
const STANDALONE_GROUP_WINDOW_MS = 2 * 60 * 1000;
/** Tolerance for same-turn session persistence skew when detecting reused-thread follow-up completions. */
const REUSED_TURN_SETTLED_GRACE_MS = 5_000;

/** SuperHive-inspired priority: active needsInput > error > running/pending > completed/answered > cancelled. */
function itemPriorityRank(
  item: Pick<GroupDelegationCardItem, "state" | "staleNeedsInput">,
): number {
  if (item.state === "needsInput" && item.staleNeedsInput === true) return 5;
  switch (item.state) {
    case "needsInput":
      return 0;
    case "failed":
    case "unreadable":
    case "notFound":
      return 1;
    case "timedOut":
    case "interrupted":
      return 2;
    case "running":
      return 3;
    case "pending":
      return 4;
    case "completed":
      return 5;
    case "cancelled":
      return 6;
  }
}

export function isDelegationErrorState(state: WatchSetMemberState): boolean {
  return (
    state === "failed" ||
    state === "timedOut" ||
    state === "interrupted" ||
    state === "unreadable" ||
    state === "notFound"
  );
}

export function isDelegationActiveState(state: WatchSetMemberState): boolean {
  return state === "running" || state === "pending";
}

function mapDelegatedStatusToWatchState(
  item: Pick<GroupDelegatedThreadItem, "status">,
): WatchSetMemberState {
  switch (item.status) {
    case "needsYou":
      return "needsInput";
    case "running":
      return "running";
    case "failed":
      return "failed";
    case "completed":
      return "completed";
  }
}

function parseTimestampMs(iso: string | null | undefined): number | undefined {
  if (!iso) return undefined;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function computeDurationMs(
  startedAt: number | undefined,
  endedAt: number | undefined,
  active: boolean,
  nowMs: number,
): number | undefined {
  if (startedAt === undefined || !Number.isFinite(startedAt)) return undefined;
  const target = active ? nowMs : endedAt;
  if (target === undefined || !Number.isFinite(target)) return undefined;
  const delta = Math.max(0, target - startedAt);
  // Adopted WatchSets reconstruct start times from lastObservedAt, yielding 0ms for settled items.
  if (!active && delta < 1_000) return undefined;
  return delta;
}

export function formatDelegationDuration(ms: number | undefined): string | undefined {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return undefined;
  const totalSec = Math.floor(ms / 1_000);
  if (totalSec < 60) return `${String(totalSec)}s`;
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (min < 60) return sec > 0 ? `${String(min)}m ${String(sec)}s` : `${String(min)}m`;
  const hrs = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0 ? `${String(hrs)}h ${String(remMin)}m` : `${String(hrs)}h`;
}

function summarizeCard(
  id: string,
  source: "watch-set" | "delegated",
  rawItems: readonly GroupDelegationCardItem[],
  meta: {
    readonly startedAt: number;
    readonly updatedAt: number;
    readonly durationStartedAt?: number | undefined;
    readonly deliveryState?: WatchSetDeliveryState | undefined;
    readonly nowMs: number;
  },
): GroupDelegationCard {
  const items = [...rawItems].sort((left, right) => {
    const rankDiff = itemPriorityRank(left) - itemPriorityRank(right);
    if (rankDiff !== 0) return rankDiff;
    return (
      (left.startedAt ?? 0) - (right.startedAt ?? 0) || left.threadId.localeCompare(right.threadId)
    );
  });

  let needsInput = 0;
  let error = 0;
  let running = 0;
  let completed = 0;
  let firstNeedsInputThreadId: string | undefined;

  for (const item of items) {
    if (item.state === "needsInput" && item.staleNeedsInput !== true) {
      needsInput += 1;
      firstNeedsInputThreadId ??= item.threadId;
    } else if (isDelegationErrorState(item.state)) {
      error += 1;
    } else if (isDelegationActiveState(item.state)) {
      running += 1;
    } else if (item.state === "completed") {
      completed += 1;
    }
  }

  const tone: GroupDelegationCardTone =
    needsInput > 0
      ? "warning"
      : error > 0 || meta.deliveryState === "undeliverable"
        ? "error"
        : running > 0
          ? "active"
          : completed > 0
            ? "done"
            : "muted";

  const allCompleted = items.length > 0 && completed === items.length;
  // Standalone delegated threads carry only child execution status without a WatchSet delivery
  // receipt, so only delivered/settled WatchSet waves claim "reported to leader".
  const reportedToLeader =
    source === "watch-set" &&
    (meta.deliveryState === "delivered" || meta.deliveryState === "settled") &&
    allCompleted;

  const isRunning = running > 0 || meta.deliveryState === "watching";
  const durationMs = computeDurationMs(
    meta.durationStartedAt,
    meta.updatedAt,
    isRunning,
    meta.nowMs,
  );

  return {
    id,
    source,
    items,
    counts: { total: items.length, needsInput, error, running, completed },
    tone,
    deliveryState: meta.deliveryState,
    reportedToLeader,
    defaultExpanded: needsInput > 0 || error > 0,
    startedAt: meta.startedAt,
    updatedAt: meta.updatedAt,
    durationMs,
    ...(firstNeedsInputThreadId !== undefined ? { firstNeedsInputThreadId } : {}),
  };
}

export interface StandaloneDelegationAnchorState {
  readonly anchorAt: number;
  readonly wasTerminal: boolean;
}

const MAX_KEPT_DELEGATION_ROOMS = 20;

interface RoomDelegationUiState {
  readonly standaloneAnchors: Map<string, StandaloneDelegationAnchorState>;
  readonly answeredNeedsInputKeys: Set<string>;
}

/**
 * Bounded per-room delegation UI state shared across `GroupTimeline` mounts and room switches:
 * - preserves standalone turn anchors so switching rooms or toggling sender filters never loses
 *   the original turn anchor;
 * - monotonically remembers historical WatchSet `needsInput` prompts once answered so a later
 *   `needsYou` on the same reused thread never reactivates an older settled wave.
 */
export class GroupDelegationUiState {
  private readonly rooms = new Map<string, RoomDelegationUiState>();

  constructor(private readonly maxRooms = MAX_KEPT_DELEGATION_ROOMS) {}

  private ensureRoom(roomId: string): RoomDelegationUiState {
    const existing = this.rooms.get(roomId);
    if (existing !== undefined) {
      this.rooms.delete(roomId);
      this.rooms.set(roomId, existing);
      return existing;
    }
    const created: RoomDelegationUiState = {
      standaloneAnchors: new Map(),
      answeredNeedsInputKeys: new Set(),
    };
    this.rooms.set(roomId, created);
    while (this.rooms.size > this.maxRooms) {
      const oldest = this.rooms.keys().next().value;
      if (oldest === undefined) break;
      this.rooms.delete(oldest);
    }
    return created;
  }

  getStandaloneAnchors(roomId: string): Map<string, StandaloneDelegationAnchorState> {
    return this.ensureRoom(roomId).standaloneAnchors;
  }

  getAnsweredNeedsInputKeys(roomId: string): Set<string> {
    return this.ensureRoom(roomId).answeredNeedsInputKeys;
  }

  hasRoom(roomId: string): boolean {
    return this.rooms.has(roomId);
  }

  clear(): void {
    this.rooms.clear();
  }
}

export const groupDelegationUiState = new GroupDelegationUiState();

/** Stable key identifying a specific WatchSet wave's `needsInput` snapshot for a thread. */
export function watchSetNeedsInputKey(watchSetId: string, sessionThreadId: string): string {
  return `${watchSetId}:${sessionThreadId}`;
}

/**
 * Maintain per-thread anchor timestamps for standalone delegated cards across turn boundaries:
 * - While a turn is active or stays terminal, freeze `anchorAt` so non-active `updatedAt` bumps
 *   never drag settled cards to the tail.
 * - When a previously terminal thread enters a new active turn (`running` or `needsYou`), refresh
 *   `anchorAt` so the new turn anchors after the newer request once it settles.
 */
export function syncStandaloneDelegationAnchors(
  stateMap: Map<string, StandaloneDelegationAnchorState>,
  delegatedItems: readonly Pick<GroupDelegatedThreadItem, "threadId" | "status" | "updatedAt">[],
): ReadonlyMap<string, number> {
  const anchors = new Map<string, number>();
  for (const item of delegatedItems) {
    const id = String(item.threadId);
    const isTerminal = item.status === "completed" || item.status === "failed";
    const prev = stateMap.get(id);
    let next: StandaloneDelegationAnchorState;
    if (prev === undefined || (prev.wasTerminal && !isTerminal)) {
      next = { anchorAt: item.updatedAt, wasTerminal: isTerminal };
    } else if (prev.wasTerminal !== isTerminal) {
      next = { anchorAt: prev.anchorAt, wasTerminal: isTerminal };
    } else {
      next = prev;
    }
    stateMap.set(id, next);
    anchors.set(id, next.anchorAt);
  }
  return anchors;
}

/** Prune cached standalone anchors for threads no longer surfaced as standalone cards. */
export function pruneStandaloneDelegationAnchors(
  stateMap: Map<string, StandaloneDelegationAnchorState>,
  cards: readonly Pick<GroupDelegationCard, "source" | "items">[],
): void {
  const activeStandaloneIds = new Set<string>();
  for (const card of cards) {
    if (card.source !== "delegated") continue;
    for (const item of card.items) activeStandaloneIds.add(item.threadId);
  }
  for (const key of stateMap.keys()) {
    if (!activeStandaloneIds.has(key)) stateMap.delete(key);
  }
}

export interface BuildGroupDelegationCardsInput {
  readonly room: Pick<GroupRoom, "lightweightMode" | "leaderMemberId" | "members" | "remote">;
  readonly watchSets: readonly WatchSetProgress[];
  readonly delegatedItems: readonly GroupDelegatedThreadItem[];
  readonly timelineRows: readonly GroupMessage[];
  /** Optional first-observed anchor timestamps frozen per standalone thread ID so mutable `updatedAt` never drags settled cards to the tail. */
  readonly standaloneAnchorAtByThreadId?: ReadonlyMap<string, number> | undefined;
  /** Optional mutable set tracking historical WatchSet `needsInput` keys once observed as answered. */
  readonly answeredNeedsInputKeys?: Set<string> | undefined;
  readonly nowMs?: number | undefined;
}

/** Resolve a WatchSet member's client-side session identity (projecting remote peers like WatchSetProgressDock). */
export function resolveWatchSetMemberSessionId(
  member: Pick<WatchSetProgressMember, "threadId" | "hostId">,
): string {
  const hostId = member.hostId?.trim();
  if (hostId && hostId !== "local") {
    const href = threadReferenceUri({ threadId: member.threadId, hostId, title: "" });
    return localThreadId(href) ?? member.threadId;
  }
  return member.threadId;
}

/**
 * Build and anchor workbench delegation cards for a lightweight room.
 * Returns an empty placement when lightweight mode or leader mode is off.
 */
export function buildGroupDelegationCards({
  room,
  watchSets,
  delegatedItems,
  timelineRows,
  standaloneAnchorAtByThreadId,
  answeredNeedsInputKeys,
  nowMs = Date.now(),
}: BuildGroupDelegationCardsInput): GroupDelegationCardPlacement {
  const leaderMemberId = foldingLeaderId(room);
  if (leaderMemberId === undefined) return EMPTY_PLACEMENT;

  const delegatedByThreadId = new Map<string, GroupDelegatedThreadItem>();
  for (const item of delegatedItems) {
    delegatedByThreadId.set(String(item.threadId), item);
  }

  // Track the latest WatchSet per thread so an older settled `needsInput` wave never stays active
  // alongside a newer wave for the same reused child thread.
  const latestWaveByThreadId = new Map<string, { watchSetId: string; startedAt: number }>();
  for (const ws of watchSets) {
    for (const member of ws.members) {
      const sessionThreadId = resolveWatchSetMemberSessionId(member);
      const prev = latestWaveByThreadId.get(sessionThreadId);
      if (
        prev === undefined ||
        ws.startedAt > prev.startedAt ||
        (ws.startedAt === prev.startedAt && ws.watchSetId.localeCompare(prev.watchSetId) > 0)
      ) {
        latestWaveByThreadId.set(sessionThreadId, {
          watchSetId: ws.watchSetId,
          startedAt: ws.startedAt,
        });
      }
    }
  }

  const coveredByThreadId = new Map<
    string,
    {
      hasLive: boolean;
      hasActiveNeedsInput: boolean;
      hasFailed: boolean;
      latestSettledAt: number;
    }
  >();
  const cards: GroupDelegationCard[] = [];

  // 1. Primary source: Host WatchSets owned by the room leader (parallel `watch-all` batches).
  for (const ws of watchSets) {
    const isWatchingWave = ws.deliveryState === "watching";
    const isLiveWave =
      ws.deliveryState === "watching" ||
      ws.deliveryState === "pendingDelivery" ||
      ws.deliveryState === "inFlight";
    const items: GroupDelegationCardItem[] = ws.members.map((member) => {
      const sessionThreadId = resolveWatchSetMemberSessionId(member);
      const sub = delegatedByThreadId.get(sessionThreadId);
      const normalizedHostId =
        member.hostId !== undefined &&
        member.hostId.trim() !== "" &&
        member.hostId.trim() !== "local"
          ? member.hostId.trim()
          : sub?.hostId;
      // Preserve member snapshots on settled waves so a later `thread send` turn on the same
      // child thread never overwrites a historical wave's completed state.
      const liveState: WatchSetMemberState =
        isWatchingWave && isDelegationActiveState(member.state) && sub?.status === "needsYou"
          ? "needsInput"
          : member.state;
      const startedAt = member.startedAt ?? ws.startedAt;
      const endedAt = parseTimestampMs(member.lastObservedAt) ?? ws.updatedAt;
      const needsInputKey = watchSetNeedsInputKey(ws.watchSetId, sessionThreadId);
      const isSupersededByNewerWave =
        latestWaveByThreadId.get(sessionThreadId)?.watchSetId !== ws.watchSetId;
      const isAnsweredNow =
        !isLiveWave && liveState === "needsInput" && sub !== undefined && sub.status !== "needsYou";
      if (isAnsweredNow) {
        answeredNeedsInputKeys?.add(needsInputKey);
      }
      // Once a settled wave's `needsInput` has been answered or superseded by a newer wave for the
      // same thread, keep it historical so later questions on that thread never reactivate it.
      const staleNeedsInput =
        !isLiveWave &&
        liveState === "needsInput" &&
        (isAnsweredNow ||
          answeredNeedsInputKeys?.has(needsInputKey) === true ||
          isSupersededByNewerWave);
      const activeNeedsInput = liveState === "needsInput" && !staleNeedsInput;
      const coverage = coveredByThreadId.get(sessionThreadId) ?? {
        hasLive: false,
        hasActiveNeedsInput: false,
        hasFailed: false,
        latestSettledAt: 0,
      };
      if (isLiveWave) {
        coverage.hasLive = true;
      } else {
        coverage.latestSettledAt = Math.max(coverage.latestSettledAt, endedAt, ws.updatedAt);
      }
      if (activeNeedsInput) coverage.hasActiveNeedsInput = true;
      if (isDelegationErrorState(liveState)) coverage.hasFailed = true;
      coveredByThreadId.set(sessionThreadId, coverage);
      return {
        threadId: sessionThreadId,
        ...(normalizedHostId !== undefined ? { hostId: normalizedHostId } : {}),
        title: sub?.title || member.label,
        state: liveState,
        ...(staleNeedsInput ? { staleNeedsInput: true } : {}),
        ...(activeNeedsInput && sub?.pendingKind !== undefined
          ? { pendingKind: sub.pendingKind }
          : {}),
        startedAt,
        durationMs: computeDurationMs(
          startedAt,
          endedAt,
          isDelegationActiveState(liveState),
          nowMs,
        ),
        ...(member.note !== undefined ? { note: member.note } : {}),
        ...(sub?.threadHarnessId !== undefined || sub?.harnessId !== undefined
          ? { harnessId: sub.threadHarnessId ?? sub.harnessId }
          : {}),
        ...(sub?.threadRoleSnapshot !== undefined || sub?.roleSnapshot !== undefined
          ? { roleSnapshot: sub.threadRoleSnapshot ?? sub.roleSnapshot }
          : {}),
        ...(sub?.displayName !== undefined ? { memberDisplayName: sub.displayName } : {}),
        ...(sub?.member !== undefined ? { ownerMember: sub.member } : {}),
      };
    });
    if (items.length === 0) continue;
    cards.push(
      summarizeCard(`watch-set:${ws.watchSetId}`, "watch-set", items, {
        startedAt: ws.startedAt,
        updatedAt: ws.updatedAt,
        durationStartedAt: ws.startedAt,
        deliveryState: ws.deliveryState,
        nowMs,
      }),
    );
  }

  // 2. Fallback source: standalone delegated threads owned by the room leader not actively
  // covered by a watchSet. Settled waves keep their historical snapshot, so a subsequent
  // `thread send` turn still surfaces whether running, needing input, failed, or newly completed.
  const anchorAtOf = (item: GroupDelegatedThreadItem): number =>
    standaloneAnchorAtByThreadId?.get(String(item.threadId)) ?? item.updatedAt;

  const standalone = delegatedItems
    .filter((item) => {
      if (item.memberId !== leaderMemberId || item.depth !== 1) return false;
      const coverage = coveredByThreadId.get(String(item.threadId));
      if (coverage === undefined) return true;
      if (coverage.hasLive) return false;
      if (item.status === "running") return true;
      if (item.status === "needsYou") return !coverage.hasActiveNeedsInput;
      const isNewerTurn = item.updatedAt > coverage.latestSettledAt + REUSED_TURN_SETTLED_GRACE_MS;
      if (item.status === "failed") return !coverage.hasFailed || isNewerTurn;
      return isNewerTurn;
    })
    .sort(
      (a, b) =>
        anchorAtOf(a) - anchorAtOf(b) || String(a.threadId).localeCompare(String(b.threadId)),
    );

  let batch: GroupDelegatedThreadItem[] = [];
  const flushStandalone = (): void => {
    const first = batch[0];
    const last = batch.at(-1);
    if (first === undefined || last === undefined) return;
    const items: GroupDelegationCardItem[] = batch.map((sub) => {
      const state = mapDelegatedStatusToWatchState(sub);
      return {
        threadId: String(sub.threadId),
        ...(sub.hostId !== undefined ? { hostId: sub.hostId } : {}),
        title: sub.title,
        state,
        ...(sub.pendingKind !== undefined ? { pendingKind: sub.pendingKind } : {}),
        ...(sub.threadHarnessId !== undefined || sub.harnessId !== undefined
          ? { harnessId: sub.threadHarnessId ?? sub.harnessId }
          : {}),
        ...(sub.threadRoleSnapshot !== undefined || sub.roleSnapshot !== undefined
          ? { roleSnapshot: sub.threadRoleSnapshot ?? sub.roleSnapshot }
          : {}),
        memberDisplayName: sub.displayName,
        ownerMember: sub.member,
      };
    });
    cards.push(
      summarizeCard(`delegated:${String(first.threadId)}`, "delegated", items, {
        startedAt: anchorAtOf(first),
        updatedAt: last.updatedAt,
        nowMs,
      }),
    );
    batch = [];
  };

  for (const item of standalone) {
    const prev = batch.at(-1);
    if (prev !== undefined && anchorAtOf(item) - anchorAtOf(prev) > STANDALONE_GROUP_WINDOW_MS) {
      flushStandalone();
    }
    batch.push(item);
  }
  flushStandalone();

  if (cards.length === 0) return EMPTY_PLACEMENT;
  cards.sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));

  // 3. Anchor cards inline in the timeline (after the latest visible row at or before startedAt),
  // keeping live/unsettled cards or cards newer than the latest row at the tail.
  const rowTimestamps = timelineRows.map((row) => ({
    messageId: row.messageId,
    ts: parseTimestampMs(row.createdAt) ?? 0,
  }));
  const latestRowTs = rowTimestamps.at(-1)?.ts;

  const byAfter = new Map<string, GroupDelegationCard[]>();
  const trailingCards: GroupDelegationCard[] = [];

  for (const card of cards) {
    const isLiveCard =
      card.counts.running > 0 ||
      card.counts.needsInput > 0 ||
      card.deliveryState === "watching" ||
      card.deliveryState === "pendingDelivery" ||
      card.deliveryState === "inFlight";
    if (isLiveCard || latestRowTs === undefined || card.startedAt >= latestRowTs) {
      trailingCards.push(card);
      continue;
    }
    let anchorId: string | undefined;
    for (const row of rowTimestamps) {
      if (row.ts <= card.startedAt) anchorId = row.messageId;
      else break;
    }
    if (anchorId === undefined) {
      trailingCards.push(card);
      continue;
    }
    const existing = byAfter.get(anchorId);
    if (existing !== undefined) existing.push(card);
    else byAfter.set(anchorId, [card]);
  }

  return {
    cards,
    byAfterMessageId: byAfter,
    trailingCards,
  };
}
