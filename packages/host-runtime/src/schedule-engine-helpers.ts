import { randomUUID } from "node:crypto";

import {
  computeNextScheduleRunAt,
  sameNewThreadCreationConfig,
  type ScheduleRecord,
  type ScheduleRunRecord,
  type ScheduleRunTriggerKind,
  type ScheduleTarget,
  type ScheduleTrigger,
} from "@codexhost/shared-contracts";

import { DelegationControlError } from "./delegation-types.js";

const MAX_SUMMARY_LENGTH = 500;

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isTargetGoneError(error: unknown): boolean {
  if (!(error instanceof DelegationControlError)) return false;
  return (
    error.code === "THREAD_NOT_FOUND" ||
    error.code === "HARNESS_NOT_FOUND" ||
    error.code === "ROLE_NOT_FOUND" ||
    error.details?.readOnly === true ||
    error.details?.targetGone === true
  );
}

export function isBusyError(error: unknown): boolean {
  return error instanceof DelegationControlError && error.code === "THREAD_BUSY";
}

export function truncateSummary(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  return trimmed.length <= MAX_SUMMARY_LENGTH
    ? trimmed
    : `${trimmed.slice(0, MAX_SUMMARY_LENGTH - 1)}…`;
}

export function normalizeTriggerForCreate(
  trigger: ScheduleTrigger,
  nowMs: number,
): ScheduleTrigger {
  if (trigger.kind === "every" && trigger.anchorAt === undefined) {
    return { ...trigger, anchorAt: nowMs };
  }
  return trigger;
}

/** Re-enabling a schedule that has used up `maxRuns` starts a new count. */
export function completedRunsWhenEnabled(
  current: ScheduleRecord,
  maxRuns: number | undefined,
): number {
  const usedUp = maxRuns !== undefined && current.completedRuns >= maxRuns;
  return usedUp && current.status !== "active" ? 0 : current.completedRuns;
}

/** Builds the next record from the last saved one, or returns null to leave it as it is. */
export type ScheduleChange = (
  current: ScheduleRecord,
) => ScheduleRecord | null | Promise<ScheduleRecord | null>;

/** False once a pause, an edit or another run has moved the schedule off this occurrence. */
export function isStillDue(current: ScheduleRecord, scheduledFor: number): boolean {
  return current.enabled && current.status === "active" && current.nextRunAt === scheduledFor;
}

export function nextRunAfter(trigger: ScheduleTrigger, afterMs: number): number | null {
  return trigger.kind === "once" ? null : computeNextScheduleRunAt(trigger, afterMs);
}

export function newQueuedRun(
  schedule: ScheduleRecord,
  triggerKind: ScheduleRunTriggerKind,
  scheduledFor: number,
  startedAt: number,
): ScheduleRunRecord {
  return {
    runId: randomUUID(),
    runNumber: schedule.runNumber,
    scheduleId: schedule.id,
    triggerKind,
    scheduledFor,
    startedAt,
    status: "queued",
  };
}

/** Adds delivered runs and completes a schedule that has used up `maxRuns` or its only time. */
export function countDeliveredRun(
  current: ScheduleRecord,
  triggerKind: ScheduleRunTriggerKind,
  added: 0 | 1,
): ScheduleRecord {
  const completedRuns = current.completedRuns + added;
  const reachedMaxRuns = current.maxRuns !== undefined && completedRuns >= current.maxRuns;
  return {
    ...current,
    completedRuns,
    consecutiveFailures: 0,
    ...(reachedMaxRuns || isOnceSpent(current, triggerKind)
      ? { status: "completed" as const, enabled: false, nextRunAt: null }
      : {}),
  };
}

/** Drops a bound thread that no longer matches how the edited schedule creates threads. */
export function targetAfterUpdate(
  current: ScheduleTarget,
  next: ScheduleTarget | undefined,
): ScheduleTarget {
  if (
    next?.kind === "new_thread" &&
    current.kind === "new_thread" &&
    next.boundThreadId !== undefined &&
    next.boundThreadId === current.boundThreadId &&
    !sameNewThreadCreationConfig(current, next)
  ) {
    const { boundThreadId: _staleBound, ...restTarget } = next;
    void _staleBound;
    return restTarget;
  }
  return next ?? current;
}

export function buildNewThreadTaskName(
  schedule: ScheduleRecord,
  target: Extract<ScheduleTarget, { kind: "new_thread" }>,
  runNumber: number,
): string {
  const prefix = target.titlePrefix?.trim() || schedule.name.trim();
  const base = target.sessionMode === "per_run" ? `${prefix} #${runNumber}` : prefix;
  return base.slice(0, 120);
}

export function indexedThreadIdOf(target: ScheduleTarget): string | undefined {
  if (target.kind === "thread") return target.threadId;
  if (target.kind === "new_thread") return target.boundThreadId;
  return undefined;
}

export function indexedRoomIdOf(target: ScheduleTarget): string | undefined {
  return target.kind === "group" ? target.roomId : undefined;
}

export function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * A one-time schedule is spent once its scheduled run ends. Dispatch clears `nextRunAt`, so a value
 * here means it was given a new time while that run was still going.
 */
export function isOnceSpent(
  schedule: ScheduleRecord,
  triggerKind: ScheduleRunTriggerKind,
): boolean {
  return (
    schedule.trigger.kind === "once" && triggerKind === "scheduled" && schedule.nextRunAt === null
  );
}
