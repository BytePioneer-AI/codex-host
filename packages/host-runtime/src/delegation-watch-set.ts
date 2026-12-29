import { randomUUID } from "node:crypto";
import { formatThreadWatchNotice } from "@codexhost/shared-contracts";
import {
  DelegationControlError,
  DEFAULT_WATCH_TIMEOUT_MS,
  type ThreadWatchAllInput,
  type ThreadReadInput,
  type DelegationThreadSnapshot,
} from "./delegation-types.js";
import { parseThreadReferenceInput, isRemotePeerHostId } from "./remote-peer-delegation.js";
import { memberFailures, type PersistedWatchSet } from "./delegation-watch-set-store.js";
import { isSyntheticOrigin } from "./external-client-origin.js";
export type WatchSetMember = PersistedWatchSet["members"][number];
const memberKey = (m: { hostId?: string | undefined; threadId: string }) =>
  JSON.stringify([m.hostId ?? "local", m.threadId]);

function normalizeWatchSetMembers(input: ThreadWatchAllInput): WatchSetMember[] {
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

export function settlement(members: WatchSetMember[], deadline: number) {
  for (const { state } of members)
    if (state !== "completed" && state !== "running" && state !== "pending")
      return memberFailures[state];
  if (members.every((m) => m.state === "completed")) return "allCompleted";
  if (Date.now() >= deadline) return "watchTimedOut";
  return undefined;
}

export function isActiveWatchSet(record: PersistedWatchSet, now: number): boolean {
  return (
    (record.deliveryState === "watching" && record.deadline > now) ||
    (record.deliveryState === "pendingDelivery" && (record.deliveryDeadline ?? 0) > now) ||
    record.deliveryState === "inFlight"
  );
}

export function watchSetSuppressesTurn(
  record: PersistedWatchSet,
  threadId: string,
  turnId: string,
  status: "completed" | "failed",
  now: number,
  held: boolean,
): boolean {
  if (isSyntheticOrigin(record.notifyThreadId)) return false;
  const active = isActiveWatchSet(record, now);
  if (record.notifyThreadId === threadId) return status === "completed" && active;
  if (!active && record.deliveryState !== "delivered") return false;
  return record.members.some((member) => {
    if (member.hostId || member.threadId !== threadId) return false;
    if (member.state === "pending" || member.state === "running")
      return (
        record.deliveryState === "watching" &&
        !held &&
        (!member.requestedTurnId || member.requestedTurnId === turnId)
      );
    return member.turnId === turnId && member.state === status;
  });
}

export type WatchSetSnapshot = PersistedWatchSet & { completedCount: number };
export function snapshot(record: PersistedWatchSet): WatchSetSnapshot {
  return structuredClone({
    ...record,
    members: record.members.map(({ startedAt: _progressStart, ...member }) => member),
    completedCount: record.members.filter((m) => m.state === "completed").length,
  });
}
export function roster(members: WatchSetMember[]) {
  return JSON.stringify(
    members.map((m) => JSON.stringify([memberKey(m), m.requestedTurnId])).sort(),
  );
}
export function watchSetRecord(input: ThreadWatchAllInput): PersistedWatchSet {
  const timeoutMs = input.timeoutMs === undefined ? DEFAULT_WATCH_TIMEOUT_MS : input.timeoutMs;
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs <= 0 ||
    !Number.isSafeInteger(Date.now() + timeoutMs)
  )
    throw new DelegationControlError("INVALID_ARGUMENT", "Invalid timeoutMs");
  if (
    input.requestId !== undefined &&
    (typeof input.requestId !== "string" || !input.requestId.trim())
  )
    throw new DelegationControlError("INVALID_ARGUMENT", "Invalid requestId");
  return {
    watchSetId: randomUUID(),
    members: normalizeWatchSetMembers(input),
    notifyThreadId: input.notifyThreadId,
    ...(input.requestId ? { requestId: input.requestId } : {}),
    deadline: Date.now() + timeoutMs,
    revision: 1,
    deliveryState: "watching",
  };
}

/** Once scanned, only the new history tail or the page containing a pinned Turn is needed. */
export async function readMemberTurn(
  page: DelegationThreadSnapshot,
  id: string,
  cursor: { turnNumber?: number; scannedTo?: number },
  read: (range: Pick<ThreadReadInput, "view" | "from" | "to">) => Promise<DelegationThreadSnapshot>,
) {
  let turn = page.turn;
  if (turn?.turnId !== id && page.matchedTurns)
    turn = page.matchedTurns.find((t) => t.turnId === id) ?? null;
  else if (turn?.turnId !== id) {
    const pinned = cursor.turnNumber;
    page = await read({ view: "messages", ...(pinned ? { from: pinned, to: pinned } : {}) });
    const end = page.to ?? 0;
    const floor = (cursor.scannedTo ?? 0) <= end ? (cursor.scannedTo ?? 0) : 0;
    for (;;) {
      const found = page.turns?.find((t) => t.turnId === id);
      turn = found ? { turnId: id, status: found.status } : null;
      if (found) {
        cursor.turnNumber = found.turnNumber;
        break;
      }
      if (pinned) {
        delete cursor.turnNumber;
        delete cursor.scannedTo;
        break;
      }
      if (!page.from || page.from <= floor + 1) break;
      const to = page.from - 1;
      page = await read({ view: "messages", to });
      if (page.from && page.from > to)
        throw new DelegationControlError("INTERNAL_ERROR", "Invalid Turn history range");
    }
    if (!pinned) cursor.scannedTo = end;
  }
  return {
    ...page,
    turn,
    status: turn?.status ?? "creating",
    pendingQuestions: page.pendingQuestions?.filter((q) => q.turnId === id) ?? [],
  };
}

export function setNotice(record: PersistedWatchSet) {
  const { watchSetId, completedCount, members } = snapshot(record);
  return {
    watchSetId,
    reason: record.reason!,
    completedCount,
    members: members.map(({ requestedTurnId, ...member }) => ({
      ...member,
      turnId: member.turnId ?? requestedTurnId,
    })),
  };
}
export function commandArg(text: string) {
  return /^[a-zA-Z0-9._:-]+$/u.test(text) ? text : "'" + text.replaceAll("'", "'\\''") + "'";
}
export function formatSetNotice(record: PersistedWatchSet) {
  const { watchSetId, reason, completedCount, members } = setNotice(record);
  return formatThreadWatchNotice(
    members.map((m) => {
      const target = commandArg(m.threadId) + (m.hostId ? ` --host ${m.hostId}` : "");
      const watchCommand = `codexhost thread watch ${target}`;
      const note =
        m.state === "needsInput"
          ? `Read the question with \`codexhost thread read ${target}\`. Answer it yourself with \`codexhost thread answer ${target} --interaction ${commandArg(m.interactionId!)} --answers-file <file>\` and run \`${watchCommand}\` again whenever the task, context, or reasonable technical judgment is enough to proceed. Only when it genuinely requires the user's own decision or additional authorization, do not ask the user the same Question again in a message or with a tool (they can already see and answer it in that Thread); briefly tell the user it is waiting there and run \`${watchCommand} --skip-question ${commandArg(m.interactionId!)}\`. Add \`--skip-question <id>\` for each other Question that \`thread read\` shows the user still needs to answer.`
          : m.note;
      return { ...m, outcome: m.state, note };
    }),
    `Watch set ${watchSetId}: ${reason} (${completedCount}/${members.length} completed).`,
  );
}
