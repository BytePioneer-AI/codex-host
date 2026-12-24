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
  // A member answering the user directly belongs to the conversation.
  return msg.triggerSeq === undefined || messageBySeq.get(msg.triggerSeq)?.senderType !== "user";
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
