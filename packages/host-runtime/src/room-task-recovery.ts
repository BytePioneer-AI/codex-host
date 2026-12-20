import type { RoomTask, RoomTaskAttempt } from "@codexhost/shared-contracts";

import {
  DelegationControlError,
  type DelegationControlErrorCode,
  type DelegationThreadSnapshot,
  type DelegationThreadStatus,
} from "./delegation-types.js";

/** Room tasks dispatch only to this Host; an attempt records it so a read can be matched exactly. */
export const LOCAL_HOST_ID = "local";

type TaskStatus = RoomTask["status"];
type AttemptStatus = RoomTaskAttempt["status"];

/** The observed state of one attempt and the task status it implies while the task is tracked. */
export interface Observation {
  attempt: RoomTaskAttempt;
  status: TaskStatus;
  reason?: string;
}

/**
 * Task records are visible to every room client, so reasons come from this closed set plus a
 * control error code; raw error messages and Turn output are never persisted.
 */
export const REASONS = {
  orphaned: "The Host stopped before the dispatch receipt was saved",
  noReceipt: "No dispatch receipt was recorded for this attempt",
  ownerUnconfirmed: "Task not sent because the owner seat and Thread could not be confirmed",
  unconfirmed: "Send did not confirm the owner Turn",
  sendUnknown: "Dispatch outcome unknown; refresh before deciding to retry",
  wrongThread: "Read returned a different Thread",
  wrongHost: "Read returned a different Host",
  folderMissing: "The owner Thread's folder could not be confirmed",
  folderChanged: "The owner Thread now uses a different folder than the dispatched step",
  turnMissing: "The recorded Turn was not found in the owner Thread",
  turnFailed: "Turn failed",
  turnInterrupted: "Turn was interrupted",
  stopped: "Stopped",
  stoppedTracking: "Stopped tracking; the owner Turn was not cancelled",
} as const;

/** Send refusals that prove no Turn was started; any other failure leaves the outcome unknown. */
const KNOWN_REFUSALS: ReadonlySet<DelegationControlErrorCode> = new Set([
  "INVALID_ARGUMENT",
  "THREAD_NOT_FOUND",
  "THREAD_BUSY",
  "FORBIDDEN",
  "UNSUPPORTED",
  "UNAUTHORIZED",
  "MAILBOX_FULL",
  "CONFLICT",
]);

const UNRESOLVED: ReadonlySet<AttemptStatus> = new Set([
  "sending",
  "running",
  "needsInput",
  "unknown",
]);
const LIVE: ReadonlySet<AttemptStatus> = new Set(["sending", "running", "needsInput"]);

/** The attempt may still have (or start) a Turn; nothing may be dispatched or reassigned over it. */
export function isUnresolved(attempt: RoomTaskAttempt): boolean {
  return UNRESOLVED.has(attempt.status);
}

/** Last observed as holding the owner Thread. */
export function isLive(attempt: RoomTaskAttempt): boolean {
  return LIVE.has(attempt.status);
}

/** A Turn observed as failed or interrupted: the only outcome a user may retry. */
export function isConfirmedFailure(attempt: RoomTaskAttempt): boolean {
  return attempt.status === "failed" || attempt.status === "interrupted";
}

/** A refusal recorded at send time: proven to have started no Turn, so there is nothing to read. */
export function isTurnlessRefusal(attempt: RoomTaskAttempt): boolean {
  return attempt.status === "failed" && attempt.turnId === undefined;
}

function errorCode(error: unknown): string {
  return error instanceof DelegationControlError ? error.code : "UNKNOWN";
}

export function notStarted(attempt: RoomTaskAttempt, reason: string): Observation {
  return { attempt: { ...attempt, status: "failed", reason }, status: "failed", reason };
}

/** Classify a failed send: a known refusal is a verified failure, anything else is unknown. */
export function sendFailure(attempt: RoomTaskAttempt, error: unknown): Observation {
  if (
    error instanceof DelegationControlError &&
    (error.details?.notStarted === true || KNOWN_REFUSALS.has(error.code))
  ) {
    return notStarted(attempt, `The owner Thread refused the task (${error.code})`);
  }
  return unresolved(attempt, REASONS.sendUnknown);
}

export function unresolved(attempt: RoomTaskAttempt, reason: string): Observation {
  return { attempt: { ...attempt, status: "unknown", reason }, status: "unknown", reason };
}

/**
 * Reconcile one attempt against a read of its own Thread. Only the exact local Host, Thread, Turn
 * and (when recorded) folder count; a later or different Turn never stands in for this one.
 */
export function reconcile(
  attempt: RoomTaskAttempt,
  read: { snapshot: DelegationThreadSnapshot } | { error: unknown },
): Observation {
  if (!attempt.turnId) return unresolved(attempt, REASONS.noReceipt);
  if ("error" in read) {
    return unresolved(attempt, `The owner Turn could not be read (${errorCode(read.error)})`);
  }
  const { snapshot } = read;
  if (snapshot.threadId !== attempt.threadId) return unresolved(attempt, REASONS.wrongThread);
  if ((snapshot.hostId ?? LOCAL_HOST_ID) !== attempt.hostId) {
    return unresolved(attempt, REASONS.wrongHost);
  }
  if (attempt.cwd !== undefined && snapshot.cwd !== attempt.cwd) {
    return unresolved(attempt, snapshot.cwd ? REASONS.folderChanged : REASONS.folderMissing);
  }
  const current = snapshot.turn?.turnId === attempt.turnId ? snapshot.turn : undefined;
  const turnStatus: DelegationThreadStatus | undefined =
    current?.status ??
    snapshot.matchedTurns?.find((turn) => turn.turnId === attempt.turnId)?.status;
  const { reason: _reason, evidence: _evidence, ...base } = attempt;
  switch (turnStatus) {
    case "creating":
    case "running": {
      const waiting = current !== undefined && (snapshot.pendingQuestions?.length ?? 0) > 0;
      const status = waiting ? "needsInput" : "running";
      return { attempt: { ...base, status }, status };
    }
    case "completed":
      return {
        attempt: { ...base, status: "completed", evidence: `Turn ${attempt.turnId} completed` },
        status: "review",
      };
    case "failed":
      return {
        attempt: { ...base, status: "failed", reason: REASONS.turnFailed },
        status: "failed",
        reason: REASONS.turnFailed,
      };
    case "interrupted":
      return {
        attempt: { ...base, status: "interrupted", reason: REASONS.turnInterrupted },
        status: "failed",
        reason: REASONS.turnInterrupted,
      };
    case undefined:
      return unresolved(attempt, REASONS.turnMissing);
  }
}

/**
 * Replace the task's last attempt with an observation of it. A stopped task keeps its status: the
 * user ended tracking, so only the attempt record follows the Turn.
 */
export function applyObservation(task: RoomTask, observation: Observation): RoomTask {
  const attempts = [...task.attempts.slice(0, -1), observation.attempt];
  if (task.status === "stopped") return { ...task, attempts };
  const { reason: _previous, ...rest } = task;
  const next: RoomTask = { ...rest, status: observation.status, attempts };
  return observation.reason === undefined ? next : { ...next, reason: observation.reason };
}

/**
 * Every room operation holds the room lock from the `sending` write until the outcome is written,
 * so a `sending` attempt seen at load was left by a Host that stopped mid-dispatch. Its Turn may or
 * may not exist: it becomes unknown (Refresh only) and is never dispatched again.
 * Returns undefined when nothing needed recovery.
 */
export function recoverOrphanedDispatches(tasks: RoomTask[]): RoomTask[] | undefined {
  let changed = false;
  const next = tasks.map((task) => {
    const last = task.attempts.at(-1);
    if (last?.status !== "sending") return task;
    changed = true;
    return applyObservation(task, unresolved(last, REASONS.orphaned));
  });
  return changed ? next : undefined;
}
