/** Folds leader dispatches and member reports so a lightweight room reads as user ↔ leader. */
import type { GroupMessage, GroupRoom } from "@codexhost/shared-contracts";

export interface CollaborationFold {
  readonly messages: readonly GroupMessage[];
  readonly expanded: boolean;
}

export interface CollaborationFoldView {
  /** Rows to render: conversation messages, expanded folds, and one message standing in for each collapsed fold. */
  readonly rows: readonly GroupMessage[];
  /** Folds keyed by the message ID of their first row, which also renders the fold header. */
  readonly foldByRowId: ReadonlyMap<string, CollaborationFold>;
  /** Fold of every folded message, so a jump to a hidden message can open it first. */
  readonly foldBySeq: ReadonlyMap<number, CollaborationFold>;
}

const EMPTY_FOLDS: ReadonlyMap<never, CollaborationFold> = new Map();

/** The leader whose conversation stays in the foreground, or undefined when nothing is folded. */
export function foldingLeaderId(
  room: Pick<GroupRoom, "lightweightMode" | "leaderMemberId" | "members">,
): string | undefined {
  if (room.lightweightMode !== true || room.leaderMemberId === undefined) return undefined;
  return room.members.some(
    (member) => member.memberId === room.leaderMemberId && member.status !== "removed",
  )
    ? room.leaderMemberId
    : undefined;
}

/** Whether a message is teamwork between agents rather than part of the user's own conversation. */
export function isCollaborationMessage(
  msg: GroupMessage,
  leaderMemberId: string,
  messageBySeq: ReadonlyMap<number, GroupMessage>,
): boolean {
  if (msg.senderType !== "agent" || msg.visibleToMemberIds !== undefined) return false;
  if (msg.senderMemberId === leaderMemberId) {
    return msg.mentionAll === true || msg.mentionedMemberIds.some((id) => id !== leaderMemberId);
  }
  // A member answering the user directly belongs to the conversation. If the trigger message
  // sits before the loaded history window, keep the reply visible instead of guessing.
  if (msg.triggerSeq === undefined) return true;
  const trigger = messageBySeq.get(msg.triggerSeq);
  return trigger !== undefined && trigger.senderType !== "user";
}

/**
 * Group consecutive collaboration messages. A fold is open when any of its messages is in
 * `expandedMessageIds`, so it stays open while messages join it at either end.
 */
export function foldCollaboration(
  messages: readonly GroupMessage[],
  leaderMemberId: string | undefined,
  messageBySeq: ReadonlyMap<number, GroupMessage>,
  expandedMessageIds: ReadonlySet<string>,
): CollaborationFoldView {
  if (leaderMemberId === undefined) {
    return { rows: messages, foldByRowId: EMPTY_FOLDS, foldBySeq: EMPTY_FOLDS };
  }
  const rows: GroupMessage[] = [];
  const foldByRowId = new Map<string, CollaborationFold>();
  const foldBySeq = new Map<number, CollaborationFold>();
  let run: GroupMessage[] = [];
  const closeRun = (): void => {
    const first = run[0];
    if (first === undefined) return;
    const fold: CollaborationFold = {
      messages: run,
      expanded: run.some((msg) => expandedMessageIds.has(msg.messageId)),
    };
    foldByRowId.set(first.messageId, fold);
    for (const msg of run) foldBySeq.set(msg.seq, fold);
    rows.push(...(fold.expanded ? run : [first]));
    run = [];
  };
  for (const msg of messages) {
    if (isCollaborationMessage(msg, leaderMemberId, messageBySeq)) {
      run.push(msg);
    } else {
      closeRun();
      rows.push(msg);
    }
  }
  closeRun();
  return { rows, foldByRowId, foldBySeq };
}

/** Distinct sender names in speaking order. */
export function foldSenderNames(
  fold: CollaborationFold,
  nameOf: (msg: GroupMessage) => string | undefined,
): string[] {
  const names = new Map<string, string>();
  for (const msg of fold.messages) {
    const name = nameOf(msg);
    if (name) names.set(msg.senderMemberId ?? name, name);
  }
  return [...names.values()];
}

export const MAX_KEPT_EXPANDED_ROOMS = 20;

/**
 * Scope virtualizer row keys by fold representation so collapsing or expanding a row never
 * inherits a stale measured height cached for its previous representation.
 */
export function collaborationFoldRowKey(
  msg: Pick<GroupMessage, "messageId">,
  foldByRowId: ReadonlyMap<string, CollaborationFold>,
  coarsePointer = false,
): string {
  const fold = foldByRowId.get(msg.messageId);
  if (fold === undefined) return msg.messageId;
  if (fold.expanded) return `${msg.messageId}#fold-open`;
  return coarsePointer
    ? `${msg.messageId}#fold-collapsed-coarse`
    : `${msg.messageId}#fold-collapsed`;
}

function hasUnloadedAgentTrigger(
  msg: GroupMessage,
  leaderMemberId: string,
  messageBySeq: ReadonlyMap<number, GroupMessage>,
): boolean {
  return (
    msg.senderType === "agent" &&
    msg.visibleToMemberIds === undefined &&
    msg.senderMemberId !== leaderMemberId &&
    msg.triggerSeq !== undefined &&
    !messageBySeq.has(msg.triggerSeq)
  );
}

/**
 * Resolve the saved non-tail scroll anchor when restoring it needs expansion protection:
 * - interior messages currently hidden inside a collapsed fold, or
 * - member replies whose `triggerSeq` sits before the loaded window (temporarily visible now,
 *   but liable to collapse into a fold once earlier history loads).
 * A collapsed fold's first message stays visible as the fold header, so restoring to it must not
 * open the fold.
 */
export function resolveHiddenSavedFoldAnchorId(
  saved:
    | {
        readonly followingTail?: boolean | undefined;
        readonly anchorKey?: string | undefined;
        readonly anchorSeq?: number | undefined;
      }
    | undefined,
  messages: readonly GroupMessage[],
  leaderMemberId: string | undefined,
  messageBySeq: ReadonlyMap<number, GroupMessage>,
): string | undefined {
  if (leaderMemberId === undefined || saved === undefined || saved.followingTail === true) {
    return undefined;
  }
  const anchorId =
    saved.anchorKey ??
    (saved.anchorSeq !== undefined && saved.anchorSeq > 0
      ? messageBySeq.get(saved.anchorSeq)?.messageId
      : undefined);
  if (anchorId === undefined) return undefined;
  const idx = messages.findIndex((msg) => msg.messageId === anchorId);
  if (idx < 0) return undefined;
  const target = messages[idx]!;
  if (hasUnloadedAgentTrigger(target, leaderMemberId, messageBySeq)) {
    return anchorId;
  }
  if (idx === 0) return undefined;
  const prev = messages[idx - 1]!;
  return isCollaborationMessage(target, leaderMemberId, messageBySeq) &&
    isCollaborationMessage(prev, leaderMemberId, messageBySeq)
    ? anchorId
    : undefined;
}

/**
 * Collect message IDs currently rendered as standalone replies only because their `triggerSeq`
 * lies before the loaded history window. Used to preserve in-view reading continuity if loading
 * earlier history subsequently reclassifies them into a collaboration fold.
 */
export function collectVisiblePendingTriggerIds(
  displayMessages: readonly GroupMessage[],
  foldByRowId: ReadonlyMap<string, CollaborationFold>,
  leaderMemberId: string | undefined,
  messageBySeq: ReadonlyMap<number, GroupMessage>,
): ReadonlySet<string> {
  if (leaderMemberId === undefined) return EMPTY_SET;
  const ids = new Set<string>();
  for (const msg of displayMessages) {
    if (foldByRowId.get(msg.messageId)?.expanded === false) continue;
    if (hasUnloadedAgentTrigger(msg, leaderMemberId, messageBySeq)) {
      ids.add(msg.messageId);
    }
  }
  return ids;
}

/**
 * Collect message IDs currently rendered as unfolded rows (excluding collapsed fold headers),
 * so enabling lightweight mode or switching leaders can keep in-view interior messages open.
 */
export function collectVisibleUnfoldedIds(
  displayMessages: readonly GroupMessage[],
  foldByRowId: ReadonlyMap<string, CollaborationFold>,
): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const msg of displayMessages) {
    if (foldByRowId.get(msg.messageId)?.expanded === false) continue;
    ids.add(msg.messageId);
  }
  return ids;
}

/**
 * Given previously visible unfolded message IDs (for example those inside the current viewport
 * before prepending older history or changing the effective folding leader), return any IDs that
 * would now collapse into a fold (including a newly collapsed fold's first message, whose body
 * would otherwise disappear behind a summary row). Already-collapsed summary rows are excluded by
 * `collectVisibleUnfoldedIds` before reaching this helper.
 */
export function resolveNewlyFoldedVisibleIds(
  visibleCandidateIds: readonly string[],
  messages: readonly GroupMessage[],
  leaderMemberId: string | undefined,
  messageBySeq: ReadonlyMap<number, GroupMessage>,
  expandedIds: ReadonlySet<string>,
): readonly string[] {
  if (leaderMemberId === undefined || visibleCandidateIds.length === 0) return [];
  const next = foldCollaboration(messages, leaderMemberId, messageBySeq, expandedIds);
  const collapsedIds = new Set<string>();
  for (const fold of next.foldByRowId.values()) {
    if (fold.expanded) continue;
    for (const msg of fold.messages) collapsedIds.add(msg.messageId);
  }
  if (collapsedIds.size === 0) return [];
  const protectedIds: string[] = [];
  for (const id of visibleCandidateIds) {
    if (collapsedIds.has(id) && !expandedIds.has(id)) protectedIds.push(id);
  }
  return protectedIds;
}

export interface TopInViewAnchor {
  readonly messageId: string;
  readonly offsetInRow: number;
}

/** Capture the topmost message currently intersecting the scroll viewport and its pixel offset. */
export function readTopInViewAnchor(
  displayMessages: readonly GroupMessage[],
  scrollEl: HTMLElement | null,
  virtualizer: {
    getVirtualItems: () => readonly {
      readonly index: number;
      readonly start: number;
      readonly end: number;
    }[];
    getMeasurements?: () => readonly {
      readonly index: number;
      readonly start: number;
      readonly end: number;
    }[];
  },
): TopInViewAnchor | null {
  if (scrollEl === null || displayMessages.length === 0) return null;
  const offset = scrollEl.scrollTop;
  const items = virtualizer.getMeasurements?.() ?? virtualizer.getVirtualItems();
  for (const item of items) {
    if (item.end <= offset) continue;
    const row = displayMessages[item.index];
    if (row !== undefined) {
      return { messageId: row.messageId, offsetInRow: Math.max(0, offset - item.start) };
    }
  }
  return null;
}

/** Return candidate message IDs currently intersecting the timeline viewport (or saved anchor). */
export function readInViewMessageIds(
  candidateIds: ReadonlySet<string>,
  displayMessages: readonly GroupMessage[],
  scrollEl: HTMLElement | null,
  virtualizer: {
    readonly scrollOffset: number | null;
    getVirtualItems: () => readonly {
      readonly index: number;
      readonly start: number;
      readonly end: number;
    }[];
    getMeasurements?: () => readonly {
      readonly index: number;
      readonly start: number;
      readonly end: number;
    }[];
  },
  savedAnchorKey: string | undefined,
): readonly string[] {
  if (candidateIds.size === 0) return [];
  if (scrollEl !== null && displayMessages.length > 0) {
    const offset = scrollEl.scrollTop;
    const bottom = offset + scrollEl.clientHeight;
    const items = virtualizer.getMeasurements?.() ?? virtualizer.getVirtualItems();
    const inView: string[] = [];
    for (const item of items) {
      if (item.end <= offset || item.start >= bottom) continue;
      const row = displayMessages[item.index];
      if (row !== undefined && candidateIds.has(row.messageId)) inView.push(row.messageId);
    }
    if (inView.length > 0) return inView;
  }
  return savedAnchorKey !== undefined && candidateIds.has(savedAnchorKey) ? [savedAnchorKey] : [];
}

const EMPTY_SET: ReadonlySet<string> = new Set();

interface RoomFoldUiState {
  expanded: ReadonlySet<string>;
  resumeFollowIds?: ReadonlySet<string> | undefined;
}

/**
 * Bounded per-room fold UI state shared across `GroupTimeline` mounts (for example when switching
 * to an uncached room shows a loading placeholder or navigating away to a 1:1 thread and back).
 * Expansion sets and tail-return marks live in one LRU map so eviction always clears both.
 */
export class CollaborationFoldUiState {
  private readonly rooms = new Map<string, RoomFoldUiState>();

  constructor(private readonly maxRooms = MAX_KEPT_EXPANDED_ROOMS) {}

  private touch(roomId: string, entry: RoomFoldUiState): void {
    this.rooms.delete(roomId);
    this.rooms.set(roomId, entry);
    while (this.rooms.size > this.maxRooms) {
      const oldest = this.rooms.keys().next().value;
      if (oldest === undefined) break;
      this.rooms.delete(oldest);
    }
  }

  getExpanded(roomId: string): ReadonlySet<string> | undefined {
    return this.rooms.get(roomId)?.expanded;
  }

  hasExpanded(roomId: string): boolean {
    return this.rooms.has(roomId);
  }

  setExpanded(roomId: string, nextIds: ReadonlySet<string>): void {
    const existing = this.rooms.get(roomId);
    this.touch(roomId, {
      expanded: nextIds,
      ...(existing?.resumeFollowIds !== undefined
        ? { resumeFollowIds: existing.resumeFollowIds }
        : {}),
    });
  }

  /** Merge a restored anchor ID into the room's expansion set; returns true when modified. */
  mergeExpanded(roomId: string, messageId: string): boolean {
    const existing = this.rooms.get(roomId);
    if (existing?.expanded.has(messageId) === true) return false;
    const next = new Set(existing?.expanded);
    next.add(messageId);
    this.touch(roomId, {
      expanded: next,
      ...(existing?.resumeFollowIds !== undefined
        ? { resumeFollowIds: existing.resumeFollowIds }
        : {}),
    });
    return true;
  }

  markResumeFollow(roomId: string, foldMessageIds: readonly string[]): void {
    const existing = this.rooms.get(roomId);
    this.touch(roomId, {
      expanded: existing?.expanded ?? new Set<string>(),
      resumeFollowIds: new Set(foldMessageIds),
    });
  }

  clearResumeFollow(roomId: string): void {
    const existing = this.rooms.get(roomId);
    if (existing !== undefined && existing.resumeFollowIds !== undefined) {
      existing.resumeFollowIds = undefined;
    }
  }

  consumeResumeFollow(roomId: string, foldMessageIds: readonly string[]): boolean {
    const existing = this.rooms.get(roomId);
    const marked = existing?.resumeFollowIds;
    if (existing === undefined || marked === undefined) return false;
    const matches = foldMessageIds.some((id) => marked.has(id));
    if (!matches) return false;
    existing.resumeFollowIds = undefined;
    return true;
  }

  hasResumeFollow(roomId: string): boolean {
    return this.rooms.get(roomId)?.resumeFollowIds !== undefined;
  }

  clear(): void {
    this.rooms.clear();
  }
}

export const groupCollaborationFoldState = new CollaborationFoldUiState();

/**
 * Expand the collapsed collaboration fold containing `seq` (if any) and clear any pending
 * tail-return mark so programmatic jumps (annotation reveal or find-bar navigation) land on
 * the target message instead of snapping back to the bottom.
 */
export function expandHiddenFoldForSeq(
  state: CollaborationFoldUiState,
  roomId: string,
  foldBySeq: ReadonlyMap<number, CollaborationFold>,
  seq: number,
): { readonly expandedFold: boolean; readonly stateChanged: boolean } {
  const fold = foldBySeq.get(seq);
  if (fold === undefined || fold.expanded) {
    return { expandedFold: false, stateChanged: false };
  }
  state.clearResumeFollow(roomId);
  let stateChanged = false;
  for (const msg of fold.messages) {
    if (state.mergeExpanded(roomId, msg.messageId)) {
      stateChanged = true;
    }
  }
  return { expandedFold: true, stateChanged };
}

const USER_SCROLL_INTENT_WINDOW_MS = 400;
const USER_SCROLL_KEYS = new Set([
  "ArrowUp",
  "ArrowDown",
  "PageUp",
  "PageDown",
  "Home",
  "End",
  " ",
  "Tab",
]);

function isInsideDisclosureRow(target: EventTarget | null): boolean {
  return (
    typeof Element !== "undefined" &&
    target instanceof Element &&
    target.closest("[data-disclosure-row]") !== null
  );
}

/**
 * Invoke `onUserScroll` when real user scrolling occurs on `scrollEl`, ignoring un-armed
 * programmatic scroll writes (fold hold or room restore), Ctrl+wheel zoom, and Space toggles
 * on disclosure headers.
 */
export function observeUserTimelineScroll(
  scrollEl: HTMLElement,
  isEditableTarget: (target: EventTarget | null) => boolean,
  onUserScroll: () => void,
): () => void {
  let intentUntil = 0;
  let pointerHeld = false;
  const armIntent = (): void => {
    intentUntil = Date.now() + USER_SCROLL_INTENT_WINDOW_MS;
  };
  const onWheel = (event: WheelEvent): void => {
    if (event.deltaY !== 0 && !event.ctrlKey) armIntent();
  };
  const onTouchMove = (): void => {
    armIntent();
  };
  const onPointerDown = (event: PointerEvent): void => {
    if (isInsideDisclosureRow(event.target)) return;
    pointerHeld = true;
    armIntent();
  };
  const onPointerEnd = (): void => {
    pointerHeld = false;
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    if (
      event.defaultPrevented ||
      !USER_SCROLL_KEYS.has(event.key) ||
      (event.key !== "Tab" && isEditableTarget(event.target))
    ) {
      return;
    }
    if (event.key === " " && isInsideDisclosureRow(event.target)) {
      return;
    }
    armIntent();
  };
  const onScroll = (): void => {
    if (!pointerHeld && Date.now() > intentUntil) return;
    onUserScroll();
  };
  scrollEl.addEventListener("wheel", onWheel, { passive: true });
  scrollEl.addEventListener("touchmove", onTouchMove, { passive: true });
  scrollEl.addEventListener("pointerdown", onPointerDown, { passive: true });
  window.addEventListener("pointerup", onPointerEnd, { passive: true });
  window.addEventListener("pointercancel", onPointerEnd, { passive: true });
  window.addEventListener("keydown", onKeyDown);
  scrollEl.addEventListener("scroll", onScroll, { passive: true });
  return () => {
    scrollEl.removeEventListener("wheel", onWheel);
    scrollEl.removeEventListener("touchmove", onTouchMove);
    scrollEl.removeEventListener("pointerdown", onPointerDown);
    window.removeEventListener("pointerup", onPointerEnd);
    window.removeEventListener("pointercancel", onPointerEnd);
    window.removeEventListener("keydown", onKeyDown);
    scrollEl.removeEventListener("scroll", onScroll);
  };
}
