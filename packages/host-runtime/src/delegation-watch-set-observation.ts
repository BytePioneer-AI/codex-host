import type {
  ThreadMemberObservation,
  ThreadWatchAllSettleReason,
} from "@codexhost/shared-contracts";
import {
  DelegationControlError,
  type DelegationThreadSnapshot,
  type ThreadWatchAllInput,
} from "./delegation-types.js";
import { parseThreadReferenceInput, isRemotePeerHostId } from "./remote-peer-delegation.js";
import type { PersistedWatchSet } from "./delegation-watch-set-store.js";
export type WatchSetMember = PersistedWatchSet["members"][number];
export const memberKey = (m: { hostId?: string | undefined; threadId: string }) =>
  JSON.stringify([m.hostId ?? "local", m.threadId]);

export function normalizeWatchSetMembers(input: ThreadWatchAllInput): WatchSetMember[] {
  if (!Array.isArray(input.members) || !input.members.length || input.members.length > 64)
    throw new DelegationControlError("INVALID_ARGUMENT", "A watch set requires 1 to 64 members");
  const members = new Map<string, WatchSetMember>();
  for (const raw of input.members) {
    if (!raw || typeof raw !== "object")
      throw new DelegationControlError("INVALID_ARGUMENT", "Invalid watch set member");
    const { threadId, hostId } = parseThreadReferenceInput(raw.threadId, raw.hostId);
    if (!/^[^\s()<>"?#/]+$/u.test(threadId))
      throw new DelegationControlError("INVALID_ARGUMENT", "Invalid member Thread identifier");
    if (hostId && hostId !== "local" && !isRemotePeerHostId(hostId))
      throw new DelegationControlError(
        "UNSUPPORTED",
        "Watch set members must be local or on a paired Peer",
      );
    if (raw.turnId !== undefined && (typeof raw.turnId !== "string" || !raw.turnId.trim()))
      throw new DelegationControlError("INVALID_ARGUMENT", "Invalid member Turn");
    const m: WatchSetMember = {
      threadId,
      ...(hostId && hostId !== "local" ? { hostId } : {}),
      ...(raw.turnId ? { requestedTurnId: raw.turnId } : {}),
      label: threadId,
      state: "pending",
      lastObservedAt: null,
    };
    if (!m.hostId && m.threadId === input.notifyThreadId)
      throw new DelegationControlError("INVALID_ARGUMENT", "A Thread cannot watch itself");
    const key = memberKey(m),
      previous = members.get(key);
    if (previous && previous.requestedTurnId !== m.requestedTurnId)
      throw new DelegationControlError("INVALID_ARGUMENT", "Conflicting Turns for the same member");
    if (!previous) members.set(key, m);
  }
  return [...members.values()];
}

export function evaluateThreadMember(
  member: WatchSetMember,
  snapshot: DelegationThreadSnapshot,
  at: string,
): WatchSetMember {
  const { turnId: _turn, interactionId: _question, note: _note, ...base } = member;
  const requested = member.requestedTurnId;
  const turn =
    !requested || snapshot.turn?.turnId === requested
      ? snapshot.turn
      : snapshot.turns?.find((t) => t.turnId === requested);
  const question = snapshot.pendingQuestions?.find((q) => !requested || requested === q.turnId);
  const status = requested ? turn?.status : snapshot.status;
  const observation = {
    ...base,
    label: snapshot.title || member.label,
    lastObservedAt: at,
    ...(turn?.turnId ? { turnId: turn.turnId } : {}),
  };
  if (status === "completed" || status === "failed" || status === "interrupted")
    return { ...observation, state: status };
  if (question)
    return {
      ...observation,
      state: "needsInput",
      turnId: question.turnId,
      interactionId: question.interactionId,
    };
  return {
    ...observation,
    state: status === "running" ? "running" : status === "creating" ? "pending" : "verifying",
  };
}

const failures: Partial<Record<ThreadMemberObservation["state"], ThreadWatchAllSettleReason>> = {
  failed: "memberFailed",
  interrupted: "memberInterrupted",
  needsInput: "memberNeedsInput",
  timedOut: "memberTimedOut",
  unreadable: "memberUnreadable",
  notFound: "memberNotFound",
  cancelled: "memberCancelled",
};
export function settlement(
  members: WatchSetMember[],
  deadline: number,
): ThreadWatchAllSettleReason | undefined {
  for (const m of members) if (failures[m.state]) return failures[m.state];
  if (members.every((m) => m.state === "completed")) return "allCompleted";
  if (Date.now() >= deadline) return "watchTimedOut";
  return undefined;
}
