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

/**
 * Resolve the saved non-tail scroll anchor only when it is hidden inside a collapsed fold.
 * A fold's first message stays visible in `rows` as the collapsed header, so restoring to it
 * must not open the fold.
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
  if (idx <= 0) return undefined;
  const target = messages[idx]!;
  const prev = messages[idx - 1]!;
  return isCollaborationMessage(target, leaderMemberId, messageBySeq) &&
    isCollaborationMessage(prev, leaderMemberId, messageBySeq)
    ? anchorId
    : undefined;
}

/**
 * Bounded per-room fold UI state shared across `GroupTimeline` mounts (for example when switching
 * to an uncached room shows a loading placeholder or navigating away to a 1:1 thread and back).
 */
export class CollaborationFoldUiState {
  private readonly expandedByRoom = new Map<string, ReadonlySet<string>>();
  private readonly resumeFollowRooms = new Set<string>();

  constructor(private readonly maxRooms = MAX_KEPT_EXPANDED_ROOMS) {}

  getExpanded(roomId: string): ReadonlySet<string> | undefined {
    return this.expandedByRoom.get(roomId);
  }

  hasExpanded(roomId: string): boolean {
    return this.expandedByRoom.has(roomId);
  }

  setExpanded(roomId: string, nextIds: ReadonlySet<string>): void {
    this.expandedByRoom.delete(roomId);
    this.expandedByRoom.set(roomId, nextIds);
    while (this.expandedByRoom.size > this.maxRooms) {
      const oldest = this.expandedByRoom.keys().next().value;
      if (oldest === undefined) break;
      this.expandedByRoom.delete(oldest);
    }
  }

  markResumeFollow(roomId: string): void {
    this.resumeFollowRooms.delete(roomId);
    this.resumeFollowRooms.add(roomId);
    while (this.resumeFollowRooms.size > this.maxRooms) {
      const oldest = this.resumeFollowRooms.values().next().value;
      if (oldest === undefined) break;
      this.resumeFollowRooms.delete(oldest);
    }
  }

  consumeResumeFollow(roomId: string): boolean {
    return this.resumeFollowRooms.delete(roomId);
  }

  hasResumeFollow(roomId: string): boolean {
    return this.resumeFollowRooms.has(roomId);
  }

  clear(): void {
    this.expandedByRoom.clear();
    this.resumeFollowRooms.clear();
  }
}

export const groupCollaborationFoldState = new CollaborationFoldUiState();
