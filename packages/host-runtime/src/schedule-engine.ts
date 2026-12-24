import { randomUUID } from "node:crypto";

import type { ListScheduleRunsOptions } from "@codexhost/mapping-store";
import {
  SCHEDULE_FORMAT_VERSION,
  SCHEDULE_MAX_ACTIVE,
  SCHEDULE_MAX_CONSECUTIVE_FAILURES,
  SCHEDULE_MAX_PROMPT_BYTES,
  SCHEDULE_MISFIRE_GRACE_MS,
  computeNextScheduleRunAt,
  formatScheduleDeliveryMessage,
  harnessThinkingOptionIdSchema,
  isScheduleNoReply,
  sameNewThreadCreationConfig,
  scheduleUtf8ByteLength,
  validateScheduleTrigger,
  type GroupMessage,
  type ScheduleRecord,
  type ScheduleRunRecord,
  type ScheduleRunStatus,
  type ScheduleRunTriggerKind,
  type ScheduleTarget,
  type ScheduleTrigger,
  type SchedulesCreateParams,
  type SchedulesCreateResult,
  type SchedulesDeleteParams,
  type SchedulesDeleteResult,
  type SchedulesGetParams,
  type SchedulesGetResult,
  type SchedulesListParams,
  type SchedulesListResult,
  type SchedulesPauseParams,
  type SchedulesPauseResult,
  type SchedulesResetBindingParams,
  type SchedulesResetBindingResult,
  type SchedulesResumeParams,
  type SchedulesResumeResult,
  type SchedulesRunNowParams,
  type SchedulesRunNowResult,
  type SchedulesRunsListParams,
  type SchedulesRunsListResult,
  type SchedulesUpdateParams,
  type SchedulesUpdateResult,
} from "@codexhost/shared-contracts";

import {
  DelegationControlError,
  type DelegationStartInput,
  type DelegationStartResult,
  type DelegationThreadSnapshot,
  type ThreadMailInput,
  type ThreadSendMailboxResult,
  type ThreadSendResult,
} from "./delegation-types.js";
import type { PostScheduledGroupMessageInput } from "./group-room-schedules.js";

const DEFAULT_MAX_CONCURRENCY = 4;
const DEFAULT_MAX_TIMER_STEP_MS = 30_000;
const DEFAULT_TURN_POLL_INTERVAL_MS = 250;
const SCHEDULE_CLIENT_ORIGIN = "client:schedule";
const MAX_SUMMARY_LENGTH = 500;

export interface ScheduleEngineStore {
  listSchedules(): Promise<ScheduleRecord[]>;
  getSchedule(scheduleId: string): Promise<ScheduleRecord | null>;
  saveSchedule(record: ScheduleRecord): Promise<ScheduleRecord>;
  deleteSchedule(scheduleId: string): Promise<boolean>;
  listScheduleRuns(
    scheduleId: string,
    options?: ListScheduleRunsOptions,
  ): Promise<ScheduleRunRecord[]>;
  appendScheduleRun(run: ScheduleRunRecord): Promise<ScheduleRunRecord>;
  updateScheduleRun(run: ScheduleRunRecord): Promise<ScheduleRunRecord>;
  appendOrCoalesceSkipScheduleRun(
    run: ScheduleRunRecord,
    options?: { readonly replaceRunId?: string | undefined },
  ): Promise<ScheduleRunRecord>;
  markRunningScheduleRunsInterrupted(
    finishedAtMs: number,
    reason?: string,
  ): Promise<ScheduleRunRecord[]>;
}

export interface ScheduleEngineOptions {
  readonly store: ScheduleEngineStore;
  readonly sendDirectThread: (input: {
    threadId: string;
    message: string;
  }) => Promise<ThreadSendResult>;
  readonly mailDirectThread?: (
    input: ThreadMailInput,
  ) => Promise<ThreadSendResult | ThreadSendMailboxResult>;
  readonly startNewThread: (input: DelegationStartInput) => Promise<DelegationStartResult>;
  readonly readThread: (input: {
    threadId: string;
    view: "result";
    watchTurnIds?: string[];
  }) => Promise<DelegationThreadSnapshot>;
  readonly postGroupMessage: (
    input: PostScheduledGroupMessageInput,
  ) => Promise<{ readonly message: GroupMessage; readonly awakenedMemberIds: readonly string[] }>;
  readonly validateCwd?: (cwd: string) => void | Promise<void>;
  readonly isThreadWaiting?: (threadId: string) => boolean;
  readonly changed?: (scheduleId?: string) => void;
  readonly diagnose?: (error: unknown) => void;
  readonly now?: () => number;
  readonly maxConcurrency?: number;
  readonly maxTimerStepMs?: number;
  readonly pollTurnIntervalMs?: number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isTargetGoneError(error: unknown): boolean {
  if (!(error instanceof DelegationControlError)) return false;
  return (
    error.code === "THREAD_NOT_FOUND" ||
    error.code === "HARNESS_NOT_FOUND" ||
    error.code === "ROLE_NOT_FOUND" ||
    error.details?.readOnly === true ||
    error.details?.targetGone === true
  );
}

function isBusyError(error: unknown): boolean {
  return error instanceof DelegationControlError && error.code === "THREAD_BUSY";
}

function truncateSummary(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  return trimmed.length <= MAX_SUMMARY_LENGTH
    ? trimmed
    : `${trimmed.slice(0, MAX_SUMMARY_LENGTH - 1)}…`;
}

function normalizeTriggerForCreate(trigger: ScheduleTrigger, nowMs: number): ScheduleTrigger {
  if (trigger.kind === "every" && trigger.anchorAt === undefined) {
    return { ...trigger, anchorAt: nowMs };
  }
  return trigger;
}

/** Re-enabling a schedule that has used up `maxRuns` starts a new count. */
function completedRunsWhenEnabled(current: ScheduleRecord, maxRuns: number | undefined): number {
  const usedUp = maxRuns !== undefined && current.completedRuns >= maxRuns;
  return usedUp && current.status !== "active" ? 0 : current.completedRuns;
}

function buildNewThreadTaskName(
  schedule: ScheduleRecord,
  target: Extract<ScheduleTarget, { kind: "new_thread" }>,
  runNumber: number,
): string {
  const prefix = target.titlePrefix?.trim() || schedule.name.trim();
  const base = target.sessionMode === "per_run" ? `${prefix} #${runNumber}` : prefix;
  return base.slice(0, 120);
}

function indexedThreadIdOf(target: ScheduleTarget): string | undefined {
  if (target.kind === "thread") return target.threadId;
  if (target.kind === "new_thread") return target.boundThreadId;
  return undefined;
}

function indexedRoomIdOf(target: ScheduleTarget): string | undefined {
  return target.kind === "group" ? target.roomId : undefined;
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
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
function isOnceSpent(schedule: ScheduleRecord, triggerKind: ScheduleRunTriggerKind): boolean {
  return (
    schedule.trigger.kind === "once" && triggerKind === "scheduled" && schedule.nextRunAt === null
  );
}

interface SlotHandle {
  readonly holding: boolean;
  release(): void;
  reclaim(): void;
}

/**
 * Host-owned scheduler engine managing durable schedules, single-timer ticking, misfire skipping,
 * concurrency throttling (excluding waiting-for-human-input threads), and direct/new-thread/group delivery.
 */
export class ScheduleEngine {
  readonly #options: ScheduleEngineOptions;
  readonly #now: () => number;
  readonly #maxConcurrency: number;
  readonly #maxTimerStepMs: number;
  readonly #pollTurnIntervalMs: number;

  readonly #schedules = new Map<string, ScheduleRecord>();
  readonly #byThreadId = new Map<string, Set<string>>();
  readonly #byRoomId = new Map<string, Set<string>>();
  readonly #activeScheduleIds = new Set<string>();
  readonly #inFlightRuns = new Set<Promise<void>>();
  readonly #scheduleOriginatedThreads = new Map<string, number>();
  readonly #hiddenSidebarThreadIds = new Set<string>();
  readonly #changedListeners = new Set<(scheduleId?: string) => void>();

  readonly #abortController = new AbortController();
  #slotWaiters: Array<() => void> = [];
  #occupiedSlots = 0;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #tickInProgress = false;
  #tickRequested = false;
  #started = false;
  #closed = false;

  constructor(options: ScheduleEngineOptions) {
    this.#options = options;
    this.#now = options.now ?? (() => Date.now());
    this.#maxConcurrency = Math.max(1, options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY);
    this.#maxTimerStepMs = Math.max(10, options.maxTimerStepMs ?? DEFAULT_MAX_TIMER_STEP_MS);
    this.#pollTurnIntervalMs = Math.max(
      10,
      options.pollTurnIntervalMs ?? DEFAULT_TURN_POLL_INTERVAL_MS,
    );
  }

  /** True when a timer is currently armed (always false when zero active schedules exist). */
  get hasActiveTimer(): boolean {
    return this.#timer !== null;
  }

  /** Number of concurrency slots currently held by actively executing (non-waiting) runs. */
  get occupiedConcurrencySlots(): number {
    return this.#occupiedSlots;
  }

  /** True while a schedule-originated Turn is executing on `threadId`. */
  isScheduleOriginatedTurn(threadId: string): boolean {
    return (this.#scheduleOriginatedThreads.get(threadId) ?? 0) > 0;
  }

  /** Thread IDs created by schedules with `showInSidebar === false` (covers Official Codex rows). */
  isHiddenFromSidebar(threadId: string): boolean {
    return this.#hiddenSidebarThreadIds.has(threadId);
  }

  /** Subscribe to schedule change notifications (used by secondary Remote Control sessions sharing this engine). */
  subscribeChanged(listener: (scheduleId?: string) => void): () => void {
    this.#changedListeners.add(listener);
    return () => {
      this.#changedListeners.delete(listener);
    };
  }

  async start(): Promise<void> {
    if (this.#started || this.#closed) return;
    this.#started = true;
    const nowMs = this.#now();
    const interrupted = await this.#options.store.markRunningScheduleRunsInterrupted(
      nowMs,
      "Interrupted by Host restart",
    );
    const interruptedIds = new Set(interrupted.map((run) => run.scheduleId));
    const records = await this.#options.store.listSchedules();
    for (const record of records) {
      let current = record;
      const wasActiveInterrupted =
        interruptedIds.has(record.id) &&
        (record.lastRunStatus === "running" || record.lastRunStatus === "queued");
      const stuckDispatchedOnce =
        record.trigger.kind === "once" && record.status === "active" && record.nextRunAt === null;
      if (wasActiveInterrupted || stuckDispatchedOnce) {
        current = await this.#options.store.saveSchedule({
          ...record,
          ...(wasActiveInterrupted ? { lastRunStatus: "interrupted" as const } : {}),
          ...(stuckDispatchedOnce
            ? { status: "completed" as const, enabled: false, nextRunAt: null }
            : {}),
          updatedAt: nowMs,
        });
      }
      this.#setInMemory(current);
      if (
        current.target.kind === "new_thread" &&
        (current.target.showInSidebar ?? current.target.sessionMode === "reuse") === false
      ) {
        const runs = await this.#options.store.listScheduleRuns(current.id);
        for (const run of runs) {
          if (run.deliveryRef?.threadId) {
            this.#hiddenSidebarThreadIds.add(run.deliveryRef.threadId);
          }
        }
      }
    }
    await this.#tick();
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    this.#abortController.abort();
    this.#scheduleOriginatedThreads.clear();
    this.#changedListeners.clear();
    const waiters = this.#slotWaiters;
    this.#slotWaiters = [];
    for (const wake of waiters) wake();
  }

  /** Wait until all currently dispatched runs finish (useful for deterministic tests). */
  async waitForIdle(): Promise<void> {
    while (this.#inFlightRuns.size > 0) {
      await Promise.allSettled([...this.#inFlightRuns]);
    }
  }

  /** Trigger a scheduler evaluation tick immediately (useful for deterministic clock tests). */
  async tickNow(): Promise<void> {
    await this.#tick();
  }

  async list(params: SchedulesListParams = {}): Promise<SchedulesListResult> {
    let candidateIds: Set<string> | undefined;
    if (params.targetThreadId !== undefined) {
      candidateIds = new Set(this.#byThreadId.get(params.targetThreadId) ?? []);
    }
    if (params.roomId !== undefined) {
      const roomSet = this.#byRoomId.get(params.roomId) ?? new Set<string>();
      if (candidateIds === undefined) {
        candidateIds = new Set(roomSet);
      } else {
        candidateIds = new Set([...candidateIds].filter((id) => roomSet.has(id)));
      }
    }
    const items: ScheduleRecord[] = [];
    if (candidateIds !== undefined) {
      for (const id of candidateIds) {
        const record = this.#schedules.get(id);
        if (!record) continue;
        if (params.status !== undefined && record.status !== params.status) continue;
        items.push(structuredClone(record));
      }
    } else {
      for (const record of this.#schedules.values()) {
        if (params.status !== undefined && record.status !== params.status) continue;
        items.push(structuredClone(record));
      }
    }
    items.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    return { schedules: items };
  }

  async get(params: SchedulesGetParams): Promise<SchedulesGetResult> {
    const record = this.#schedules.get(params.id) ?? null;
    return { schedule: record ? structuredClone(record) : null };
  }

  async create(params: SchedulesCreateParams): Promise<SchedulesCreateResult> {
    const nowMs = this.#now();
    this.#assertPromptWithinLimit(params.prompt);
    const trigger = normalizeTriggerForCreate(params.trigger, nowMs);
    const check = validateScheduleTrigger(trigger, nowMs);
    if (!check.ok) {
      throw new DelegationControlError("INVALID_ARGUMENT", check.message);
    }
    if (params.target.kind === "new_thread") {
      await this.#validateNewThreadCwd(params.target.cwd);
    }
    const enabled = params.enabled ?? true;
    if (enabled) {
      this.#assertActiveLimit(undefined);
    }
    const nextRunAt = enabled ? computeNextScheduleRunAt(trigger, nowMs) : null;
    if (enabled && nextRunAt === null) {
      throw new DelegationControlError(
        "INVALID_ARGUMENT",
        "Schedule trigger has no future occurrence after the current time",
      );
    }
    const record: ScheduleRecord = {
      formatVersion: SCHEDULE_FORMAT_VERSION,
      id: randomUUID(),
      name: params.name.trim(),
      prompt: params.prompt,
      enabled,
      status: enabled ? "active" : "paused",
      trigger,
      target: params.target,
      busyPolicy: params.busyPolicy ?? "queue",
      misfirePolicy: params.misfirePolicy ?? "skip",
      silentNoReply: params.silentNoReply ?? true,
      ...(params.maxRuns !== undefined ? { maxRuns: params.maxRuns } : {}),
      completedRuns: 0,
      consecutiveFailures: 0,
      runNumber: 0,
      checkedThrough: nowMs,
      nextRunAt,
      createdBy: params.createdBy?.trim() || "user",
      createdAt: nowMs,
      updatedAt: nowMs,
    };
    const saved = await this.#persistSchedule(record);
    this.#armTimer();
    this.#emitChanged(saved.id);
    return { schedule: structuredClone(saved) };
  }

  async update(params: SchedulesUpdateParams): Promise<SchedulesUpdateResult> {
    const current = this.#requireSchedule(params.id);
    const nowMs = this.#now();
    const prompt = params.prompt ?? current.prompt;
    this.#assertPromptWithinLimit(prompt);
    const trigger =
      params.trigger !== undefined
        ? normalizeTriggerForCreate(params.trigger, nowMs)
        : current.trigger;
    const check = validateScheduleTrigger(trigger, nowMs);
    if (!check.ok) {
      throw new DelegationControlError("INVALID_ARGUMENT", check.message);
    }
    if (params.target?.kind === "new_thread") {
      await this.#validateNewThreadCwd(params.target.cwd);
    }
    const enabled = params.enabled ?? current.enabled;
    const nextStatus = enabled ? "active" : "paused";
    if (nextStatus === "active") {
      this.#assertActiveLimit(current.id);
    }
    const nextRunAt = nextStatus === "active" ? computeNextScheduleRunAt(trigger, nowMs) : null;
    if (nextStatus === "active" && nextRunAt === null) {
      throw new DelegationControlError(
        "INVALID_ARGUMENT",
        "Schedule trigger has no future occurrence after the current time",
      );
    }
    const maxRuns =
      params.maxRuns === undefined
        ? current.maxRuns
        : params.maxRuns === null
          ? undefined
          : params.maxRuns;

    let nextTarget: ScheduleTarget = params.target ?? current.target;
    if (
      params.target?.kind === "new_thread" &&
      current.target.kind === "new_thread" &&
      params.target.boundThreadId !== undefined &&
      params.target.boundThreadId === current.target.boundThreadId &&
      !sameNewThreadCreationConfig(current.target, params.target)
    ) {
      const { boundThreadId: _staleBound, ...restTarget } = params.target;
      void _staleBound;
      nextTarget = restTarget;
    }

    const updated: ScheduleRecord = {
      ...current,
      name: params.name !== undefined ? params.name.trim() : current.name,
      prompt,
      trigger,
      target: nextTarget,
      enabled,
      status: nextStatus,
      busyPolicy: params.busyPolicy ?? current.busyPolicy,
      misfirePolicy: params.misfirePolicy ?? current.misfirePolicy,
      silentNoReply: params.silentNoReply ?? current.silentNoReply,
      completedRuns: enabled ? completedRunsWhenEnabled(current, maxRuns) : current.completedRuns,
      consecutiveFailures: 0,
      checkedThrough: nowMs,
      nextRunAt,
      updatedAt: nowMs,
    };
    if (maxRuns !== undefined) {
      (updated as { maxRuns?: number }).maxRuns = maxRuns;
    } else {
      delete (updated as { maxRuns?: number }).maxRuns;
    }
    delete (updated as { autoPauseReason?: string }).autoPauseReason;

    const saved = await this.#persistSchedule(updated);
    this.#armTimer();
    this.#emitChanged(saved.id);
    return { schedule: structuredClone(saved) };
  }

  async delete(params: SchedulesDeleteParams): Promise<SchedulesDeleteResult> {
    const deleted = await this.#options.store.deleteSchedule(params.id);
    this.#deleteInMemory(params.id);
    this.#armTimer();
    if (deleted) this.#emitChanged(params.id);
    return { deleted };
  }

  async pause(params: SchedulesPauseParams): Promise<SchedulesPauseResult> {
    const current = this.#requireSchedule(params.id);
    const nowMs = this.#now();
    const updated: ScheduleRecord = {
      ...current,
      enabled: false,
      status: "paused",
      nextRunAt: null,
      updatedAt: nowMs,
    };
    const saved = await this.#persistSchedule(updated);
    this.#armTimer();
    this.#emitChanged(saved.id);
    return { schedule: structuredClone(saved) };
  }

  async resume(params: SchedulesResumeParams): Promise<SchedulesResumeResult> {
    const current = this.#requireSchedule(params.id);
    const nowMs = this.#now();
    this.#assertActiveLimit(current.id);
    const nextRunAt = computeNextScheduleRunAt(current.trigger, nowMs);
    if (nextRunAt === null) {
      throw new DelegationControlError(
        "INVALID_ARGUMENT",
        "Schedule trigger has no future occurrence after the current time",
      );
    }
    const updated: ScheduleRecord = {
      ...current,
      enabled: true,
      status: "active",
      completedRuns: completedRunsWhenEnabled(current, current.maxRuns),
      consecutiveFailures: 0,
      checkedThrough: nowMs,
      nextRunAt,
      updatedAt: nowMs,
    };
    delete (updated as { autoPauseReason?: string }).autoPauseReason;
    const saved = await this.#persistSchedule(updated);
    this.#armTimer();
    this.#emitChanged(saved.id);
    return { schedule: structuredClone(saved) };
  }

  async resetBinding(params: SchedulesResetBindingParams): Promise<SchedulesResetBindingResult> {
    const current = this.#requireSchedule(params.id);
    if (current.target.kind !== "new_thread" || current.target.sessionMode !== "reuse") {
      throw new DelegationControlError(
        "INVALID_ARGUMENT",
        'reset-binding is only supported for new_thread schedules with sessionMode "reuse"',
      );
    }
    const nowMs = this.#now();
    const { boundThreadId: _removed, ...restTarget } = current.target;
    void _removed;
    const nextRunAt = computeNextScheduleRunAt(current.trigger, nowMs);
    const activate = nextRunAt !== null;
    if (activate) {
      this.#assertActiveLimit(current.id);
    }
    const updated: ScheduleRecord = {
      ...current,
      target: restTarget,
      enabled: activate,
      status: activate ? "active" : "completed",
      completedRuns: activate
        ? completedRunsWhenEnabled(current, current.maxRuns)
        : current.completedRuns,
      consecutiveFailures: 0,
      checkedThrough: nowMs,
      nextRunAt,
      updatedAt: nowMs,
    };
    delete (updated as { autoPauseReason?: string }).autoPauseReason;
    const saved = await this.#persistSchedule(updated);
    this.#armTimer();
    this.#emitChanged(saved.id);
    return { schedule: structuredClone(saved) };
  }

  async runNow(params: SchedulesRunNowParams): Promise<SchedulesRunNowResult> {
    const current = this.#requireSchedule(params.id);
    if (this.#activeScheduleIds.has(current.id)) {
      throw new DelegationControlError(
        "THREAD_BUSY",
        `Schedule ${current.id} already has an active run`,
      );
    }
    const nowMs = this.#now();
    this.#activeScheduleIds.add(current.id);
    const runId = randomUUID();
    const runNumber = current.runNumber + 1;
    const initialRun: ScheduleRunRecord = {
      runId,
      runNumber,
      scheduleId: current.id,
      triggerKind: "manual",
      scheduledFor: nowMs,
      startedAt: nowMs,
      status: "queued",
    };
    try {
      await this.#persistSchedule({
        ...current,
        runNumber,
        lastRunAt: nowMs,
        lastRunStatus: "queued",
        updatedAt: nowMs,
      });
      await this.#options.store.appendScheduleRun(initialRun);
      this.#emitChanged(current.id);
    } catch (error) {
      this.#activeScheduleIds.delete(current.id);
      throw error;
    }
    this.#launchExecution(current.id, initialRun);
    return { runId, runNumber, status: "queued" };
  }

  async listRuns(params: SchedulesRunsListParams): Promise<SchedulesRunsListResult> {
    const runs = await this.#options.store.listScheduleRuns(params.scheduleId, {
      ...(params.limit !== undefined ? { limit: params.limit } : {}),
    });
    return { runs };
  }

  async #tick(): Promise<void> {
    if (this.#closed) return;
    if (this.#tickInProgress) {
      this.#tickRequested = true;
      return;
    }
    this.#tickInProgress = true;
    try {
      do {
        this.#tickRequested = false;
        await this.#tickOnce();
      } while (this.#tickRequested && !this.#closed);
    } catch (error) {
      this.#options.diagnose?.(error);
    } finally {
      this.#tickInProgress = false;
      this.#armTimer();
    }
  }

  async #tickOnce(): Promise<void> {
    if (this.#closed) return;
    const nowMs = this.#now();
    const due = [...this.#schedules.values()]
      .filter(
        (record) =>
          record.enabled &&
          record.status === "active" &&
          record.nextRunAt !== null &&
          record.nextRunAt <= nowMs &&
          !this.#activeScheduleIds.has(record.id),
      )
      .sort((a, b) => (a.nextRunAt ?? 0) - (b.nextRunAt ?? 0));

    for (const schedule of due) {
      if (this.#closed) break;
      const latest = this.#schedules.get(schedule.id);
      if (
        !latest ||
        !latest.enabled ||
        latest.status !== "active" ||
        latest.nextRunAt === null ||
        latest.nextRunAt > nowMs ||
        this.#activeScheduleIds.has(latest.id)
      ) {
        continue;
      }
      const scheduledFor = latest.nextRunAt;
      if (nowMs - scheduledFor > SCHEDULE_MISFIRE_GRACE_MS) {
        await this.#recordMisfireSkip(latest, scheduledFor, nowMs);
        continue;
      }

      this.#activeScheduleIds.add(latest.id);
      const runId = randomUUID();
      const runNumber = latest.runNumber + 1;
      const nextRunAt =
        latest.trigger.kind === "once"
          ? null
          : computeNextScheduleRunAt(latest.trigger, Math.max(nowMs, scheduledFor));
      const initialRun: ScheduleRunRecord = {
        runId,
        runNumber,
        scheduleId: latest.id,
        triggerKind: "scheduled",
        scheduledFor,
        startedAt: nowMs,
        status: "queued",
      };
      try {
        await this.#persistSchedule({
          ...latest,
          runNumber,
          checkedThrough: nowMs,
          nextRunAt,
          lastRunAt: nowMs,
          lastRunStatus: "queued",
          updatedAt: nowMs,
        });
        await this.#options.store.appendScheduleRun(initialRun);
        this.#emitChanged(latest.id);
      } catch (error) {
        this.#activeScheduleIds.delete(latest.id);
        this.#options.diagnose?.(error);
        continue;
      }
      this.#launchExecution(latest.id, initialRun);
    }
  }

  async #recordMisfireSkip(
    schedule: ScheduleRecord,
    scheduledFor: number,
    nowMs: number,
  ): Promise<void> {
    const runNumber = schedule.runNumber + 1;
    const isOnce = schedule.trigger.kind === "once";
    const nextRunAt = isOnce ? null : computeNextScheduleRunAt(schedule.trigger, nowMs);
    const updated: ScheduleRecord = {
      ...schedule,
      runNumber,
      checkedThrough: nowMs,
      nextRunAt,
      ...(isOnce ? { status: "completed" as const, enabled: false } : {}),
      lastRunAt: nowMs,
      lastRunStatus: "skipped_missed",
      updatedAt: nowMs,
    };
    await this.#options.store.appendOrCoalesceSkipScheduleRun({
      runId: randomUUID(),
      runNumber,
      scheduleId: schedule.id,
      triggerKind: "scheduled",
      scheduledFor,
      startedAt: nowMs,
      finishedAt: nowMs,
      status: "skipped_missed",
      summary: "Missed scheduled run window",
    });
    await this.#persistSchedule(updated);
    this.#emitChanged(schedule.id);
  }

  #launchExecution(scheduleId: string, initialRun: ScheduleRunRecord): void {
    const task = this.#executeRun(scheduleId, initialRun)
      .catch((error) => {
        this.#options.diagnose?.(error);
      })
      .finally(() => {
        this.#activeScheduleIds.delete(scheduleId);
        this.#inFlightRuns.delete(task);
        this.#armTimer();
      });
    this.#inFlightRuns.add(task);
  }

  async #acquireSlot(): Promise<SlotHandle | null> {
    while (this.#occupiedSlots >= this.#maxConcurrency) {
      if (this.#closed) return null;
      await new Promise<void>((resolve) => {
        this.#slotWaiters.push(resolve);
      });
    }
    if (this.#closed) return null;
    this.#occupiedSlots += 1;
    let held = true;
    return {
      get holding() {
        return held;
      },
      release: () => {
        if (!held) return;
        held = false;
        this.#occupiedSlots = Math.max(0, this.#occupiedSlots - 1);
        const next = this.#slotWaiters.shift();
        if (next) next();
      },
      reclaim: () => {
        if (held || this.#closed) return;
        held = true;
        this.#occupiedSlots += 1;
      },
    };
  }

  async #executeRun(scheduleId: string, initialRun: ScheduleRunRecord): Promise<void> {
    const slot = await this.#acquireSlot();
    if (!slot) return;
    try {
      const schedule = this.#schedules.get(scheduleId);
      if (!schedule || this.#closed) return;

      if (schedule.target.kind === "group") {
        await this.#executeGroupRun(schedule, initialRun);
      } else if (schedule.target.kind === "thread") {
        await this.#executeDirectThreadRun(schedule, initialRun, schedule.target.threadId, slot);
      } else if (
        schedule.target.kind === "new_thread" &&
        schedule.target.sessionMode === "reuse" &&
        schedule.target.boundThreadId
      ) {
        await this.#executeDirectThreadRun(
          schedule,
          initialRun,
          schedule.target.boundThreadId,
          slot,
        );
      } else {
        await this.#executeNewThreadRun(schedule, initialRun, schedule.target, slot);
      }
    } finally {
      slot.release();
    }
  }

  async #executeGroupRun(schedule: ScheduleRecord, initialRun: ScheduleRunRecord): Promise<void> {
    if (schedule.target.kind !== "group") return;
    const runningRun: ScheduleRunRecord = {
      ...initialRun,
      status: "running",
      deliveryRef: { roomId: schedule.target.roomId },
    };
    await this.#options.store.updateScheduleRun(runningRun);
    await this.#updateScheduleStatusOnly(schedule.id, { lastRunStatus: "running" });

    try {
      const posted = await this.#options.postGroupMessage({
        roomId: schedule.target.roomId,
        prompt: schedule.prompt,
        mentionMode: schedule.target.mentionMode,
        targetMemberIds: schedule.target.targetMemberIds,
        schedule: {
          id: schedule.id,
          name: schedule.name,
          runId: initialRun.runId,
          runNumber: initialRun.runNumber,
        },
      });
      const finishedAt = this.#now();
      const summary =
        posted.awakenedMemberIds.length > 0
          ? `Delivered to group room (${posted.awakenedMemberIds.length} member(s) awakened)`
          : "Delivered to group room";
      await this.#finishRunSuccess(
        schedule.id,
        {
          ...runningRun,
          status: "completed",
          finishedAt,
          deliveryRef: {
            roomId: schedule.target.roomId,
            messageSeq: posted.message.seq,
            messageId: posted.message.messageId,
          },
          summary,
        },
        initialRun.triggerKind,
      );
    } catch (error) {
      if (isTargetGoneError(error)) {
        await this.#finishRunTargetGone(schedule.id, initialRun, errorMessage(error));
        return;
      }
      await this.#finishRunFailure(schedule.id, runningRun, errorMessage(error));
    }
  }

  async #executeDirectThreadRun(
    schedule: ScheduleRecord,
    initialRun: ScheduleRunRecord,
    threadId: string,
    slot: SlotHandle,
  ): Promise<void> {
    const message = formatScheduleDeliveryMessage({
      id: schedule.id,
      runNumber: initialRun.runNumber,
      name: schedule.name,
      prompt: schedule.prompt,
    });
    let sendResult: ThreadSendResult | undefined;
    this.#markScheduleOriginated(threadId, 1);
    let keepMarked = false;
    try {
      try {
        sendResult = await this.#options.sendDirectThread({ threadId, message });
      } catch (error) {
        if (isBusyError(error)) {
          if (schedule.busyPolicy === "skip") {
            await this.#finishRunBusySkip(schedule.id, initialRun, threadId);
            return;
          }
          if (!this.#options.mailDirectThread) {
            await this.#finishRunFailure(
              schedule.id,
              initialRun,
              "Thread is busy and mailbox queueing is unavailable",
            );
            return;
          }
          try {
            const mailed = await this.#options.mailDirectThread({
              threadId,
              message,
              callerThreadId: SCHEDULE_CLIENT_ORIGIN,
              dedupeKey: `schedule:${schedule.id}`,
              directDelivery: true,
              scheduleOriginated: true,
            });
            if (mailed.delivery === "mailbox") {
              const nowMs = this.#now();
              await this.#options.store.updateScheduleRun({
                ...initialRun,
                status: "queued",
                finishedAt: nowMs,
                deliveryRef: {
                  threadId,
                  ...(mailed.coalesced ? { mailboxCoalesced: true } : {}),
                },
                summary: mailed.coalesced
                  ? `Queued in busy thread mailbox (merged ${mailed.coalescedCount ?? 2} updates)`
                  : "Queued in busy thread mailbox",
              });
              const latest = this.#schedules.get(schedule.id);
              if (latest) {
                const completedRuns = latest.completedRuns + (mailed.coalesced ? 0 : 1);
                const reachedMaxRuns =
                  latest.maxRuns !== undefined && completedRuns >= latest.maxRuns;
                const finishedOnce = isOnceSpent(latest, initialRun.triggerKind);
                const completeSchedule = reachedMaxRuns || finishedOnce;
                await this.#persistSchedule({
                  ...latest,
                  completedRuns,
                  consecutiveFailures: 0,
                  ...(completeSchedule
                    ? { status: "completed" as const, enabled: false, nextRunAt: null }
                    : {}),
                  lastRunAt: nowMs,
                  lastRunStatus: "queued",
                  updatedAt: nowMs,
                });
                this.#emitChanged(schedule.id);
              }
              return;
            }
            sendResult = mailed;
          } catch (mailError) {
            if (isTargetGoneError(mailError)) {
              await this.#finishRunTargetGone(schedule.id, initialRun, errorMessage(mailError));
              return;
            }
            await this.#finishRunFailure(schedule.id, initialRun, errorMessage(mailError));
            return;
          }
        } else if (isTargetGoneError(error)) {
          await this.#finishRunTargetGone(schedule.id, initialRun, errorMessage(error));
          return;
        } else {
          await this.#finishRunFailure(schedule.id, initialRun, errorMessage(error));
          return;
        }
      }
      keepMarked = true;
    } finally {
      if (!keepMarked) this.#markScheduleOriginated(threadId, -1);
    }

    try {
      await this.#trackRunningTurn(
        schedule,
        initialRun,
        sendResult.threadId,
        sendResult.turnId,
        slot,
      );
    } finally {
      this.#markScheduleOriginated(threadId, -1);
    }
  }

  async #executeNewThreadRun(
    schedule: ScheduleRecord,
    initialRun: ScheduleRunRecord,
    target: Extract<ScheduleTarget, { kind: "new_thread" }>,
    slot: SlotHandle,
  ): Promise<void> {
    const message = formatScheduleDeliveryMessage({
      id: schedule.id,
      runNumber: initialRun.runNumber,
      name: schedule.name,
      prompt: schedule.prompt,
    });
    const showInSidebar =
      target.showInSidebar !== undefined ? target.showInSidebar : target.sessionMode === "reuse";
    const taskName = buildNewThreadTaskName(schedule, target, initialRun.runNumber);
    const worktreeBranch = target.worktree
      ? target.sessionMode === "per_run"
        ? `${target.worktree}-r${initialRun.runNumber}`.slice(0, 256)
        : target.worktree
      : undefined;
    let started: DelegationStartResult;
    try {
      started = await this.#options.startNewThread({
        parentThreadId: SCHEDULE_CLIENT_ORIGIN,
        ...(target.harnessId ? { harnessId: target.harnessId } : {}),
        ...(target.roleSlug ? { roleSlug: target.roleSlug } : {}),
        ...(target.model ? { model: target.model } : {}),
        ...(target.thinkingOptionId
          ? { thinkingOptionId: harnessThinkingOptionIdSchema.parse(target.thinkingOptionId) }
          : {}),
        ...(target.permissionModeId ? { permissionModeId: target.permissionModeId } : {}),
        cwd: target.cwd,
        ...(worktreeBranch ? { worktree: worktreeBranch } : {}),
        task: message,
        taskName,
        showInSidebar,
        scheduleRef: {
          scheduleId: schedule.id,
          runId: initialRun.runId,
          runNumber: initialRun.runNumber,
        },
      });
    } catch (error) {
      if (isTargetGoneError(error)) {
        await this.#finishRunTargetGone(schedule.id, initialRun, errorMessage(error));
        return;
      }
      await this.#finishRunFailure(schedule.id, initialRun, errorMessage(error));
      return;
    }

    this.#markScheduleOriginated(started.threadId, 1);
    if (!showInSidebar) {
      this.#hiddenSidebarThreadIds.add(started.threadId);
    }
    try {
      if (target.sessionMode === "reuse") {
        const latest = this.#schedules.get(schedule.id);
        if (
          latest &&
          latest.target.kind === "new_thread" &&
          latest.target.sessionMode === "reuse" &&
          latest.target.boundThreadId === undefined &&
          sameNewThreadCreationConfig(latest.target, target)
        ) {
          await this.#persistSchedule({
            ...latest,
            target: { ...latest.target, boundThreadId: started.threadId },
            updatedAt: this.#now(),
          });
          this.#emitChanged(schedule.id);
        }
      }
      await this.#trackRunningTurn(schedule, initialRun, started.threadId, started.turnId, slot);
    } finally {
      this.#markScheduleOriginated(started.threadId, -1);
    }
  }

  async #trackRunningTurn(
    schedule: ScheduleRecord,
    initialRun: ScheduleRunRecord,
    threadId: string,
    turnId: string,
    slot: SlotHandle,
  ): Promise<void> {
    const runningRun: ScheduleRunRecord = {
      ...initialRun,
      status: "running",
      deliveryRef: { threadId, turnId },
    };
    await this.#options.store.updateScheduleRun(runningRun);
    await this.#updateScheduleStatusOnly(schedule.id, { lastRunStatus: "running" });

    const outcome = await this.#awaitTurnCompletion(threadId, turnId, slot);
    if (this.#closed) return;
    const finishedAt = this.#now();

    if (outcome.status === "completed") {
      const silent = schedule.silentNoReply && isScheduleNoReply(outcome.text);
      const summary = silent ? undefined : truncateSummary(outcome.text);
      await this.#finishRunSuccess(
        schedule.id,
        {
          ...runningRun,
          status: silent ? "completed_silent" : "completed",
          finishedAt,
          ...(summary !== undefined ? { summary } : {}),
        },
        initialRun.triggerKind,
      );
      return;
    }
    if (outcome.status === "interrupted") {
      await this.#options.store.updateScheduleRun({
        ...runningRun,
        status: "interrupted",
        finishedAt,
        error: outcome.error ?? "Turn was interrupted",
      });
      const current = this.#schedules.get(schedule.id);
      if (current) {
        const finalizeOnce =
          isOnceSpent(current, initialRun.triggerKind) && current.status === "active";
        await this.#persistSchedule({
          ...current,
          ...(finalizeOnce
            ? { status: "completed" as const, enabled: false, nextRunAt: null }
            : {}),
          lastRunAt: finishedAt,
          lastRunStatus: "interrupted",
          updatedAt: finishedAt,
        });
        this.#emitChanged(schedule.id);
      }
      return;
    }
    if (outcome.targetGone) {
      await this.#finishRunTargetGone(
        schedule.id,
        runningRun,
        outcome.error ?? "Target thread disappeared",
      );
      return;
    }
    await this.#finishRunFailure(schedule.id, runningRun, outcome.error ?? "Scheduled turn failed");
  }

  async #awaitTurnCompletion(
    threadId: string,
    turnId: string,
    slot: SlotHandle,
  ): Promise<{
    readonly status: "completed" | "failed" | "interrupted";
    readonly text: string;
    readonly error?: string;
    readonly targetGone?: boolean;
  }> {
    while (!this.#closed && !this.#abortController.signal.aborted) {
      let waiting = Boolean(this.#options.isThreadWaiting?.(threadId));
      if (waiting) {
        slot.release();
      }
      let snapshot: DelegationThreadSnapshot;
      try {
        snapshot = await this.#options.readThread({
          threadId,
          view: "result",
          watchTurnIds: [turnId],
        });
      } catch (error) {
        if (isTargetGoneError(error)) {
          return { status: "failed", text: "", error: errorMessage(error), targetGone: true };
        }
        return { status: "failed", text: "", error: errorMessage(error) };
      }
      waiting = waiting || (snapshot.pendingQuestions?.length ?? 0) > 0;
      if (waiting) {
        slot.release();
      } else if (!slot.holding) {
        slot.reclaim();
      }
      const matched = snapshot.matchedTurns?.find((t) => t.turnId === turnId);
      const turnStatus =
        matched?.status ??
        (snapshot.turn?.turnId === turnId ? snapshot.turn.status : snapshot.status);

      if (turnStatus === "completed" || turnStatus === "failed" || turnStatus === "interrupted") {
        const isLatestTurn = snapshot.turn === null || snapshot.turn.turnId === turnId;
        const text =
          matched && (!isLatestTurn || matched.text !== undefined)
            ? (matched.text ?? "")
            : (snapshot.result?.text ?? "");
        const errorText =
          matched && (!isLatestTurn || matched.errorMessage !== undefined)
            ? (matched.errorMessage ?? "Scheduled turn failed")
            : (snapshot.result?.message ?? "Scheduled turn failed");
        return {
          status: turnStatus,
          text,
          ...(turnStatus === "failed" ? { error: errorText } : {}),
        };
      }
      await abortableDelay(this.#pollTurnIntervalMs, this.#abortController.signal);
    }
    return { status: "interrupted", text: "", error: "Schedule engine closed" };
  }

  async #finishRunSuccess(
    scheduleId: string,
    completedRun: ScheduleRunRecord,
    triggerKind: ScheduleRunTriggerKind,
  ): Promise<void> {
    await this.#options.store.updateScheduleRun(completedRun);
    const current = this.#schedules.get(scheduleId);
    if (!current) return;
    const nowMs = completedRun.finishedAt ?? this.#now();
    const completedRuns = current.completedRuns + 1;
    const reachedMaxRuns = current.maxRuns !== undefined && completedRuns >= current.maxRuns;
    const finishedOnce = isOnceSpent(current, triggerKind);
    const completeSchedule = reachedMaxRuns || finishedOnce;
    const updated: ScheduleRecord = {
      ...current,
      completedRuns,
      consecutiveFailures: 0,
      ...(completeSchedule
        ? { status: "completed" as const, enabled: false, nextRunAt: null }
        : {}),
      lastRunAt: nowMs,
      lastRunStatus: completedRun.status,
      updatedAt: nowMs,
    };
    await this.#persistSchedule(updated);
    this.#emitChanged(scheduleId);
  }

  async #finishRunFailure(
    scheduleId: string,
    run: ScheduleRunRecord,
    errorText: string,
  ): Promise<void> {
    const finishedAt = this.#now();
    await this.#options.store.updateScheduleRun({
      ...run,
      status: "failed",
      finishedAt,
      error: errorText,
    });
    const current = this.#schedules.get(scheduleId);
    if (!current) return;
    const consecutiveFailures = current.consecutiveFailures + 1;
    const tripped = consecutiveFailures >= SCHEDULE_MAX_CONSECUTIVE_FAILURES;
    const finalizeOnce =
      !tripped && isOnceSpent(current, run.triggerKind) && current.status === "active";
    const updated: ScheduleRecord = {
      ...current,
      consecutiveFailures,
      ...(tripped
        ? {
            status: "auto_paused" as const,
            enabled: false,
            autoPauseReason: `Auto-paused after ${SCHEDULE_MAX_CONSECUTIVE_FAILURES} consecutive failures: ${errorText}`,
            nextRunAt: null,
          }
        : finalizeOnce
          ? { status: "completed" as const, enabled: false, nextRunAt: null }
          : {}),
      lastRunAt: finishedAt,
      lastRunStatus: "failed",
      updatedAt: finishedAt,
    };
    await this.#persistSchedule(updated);
    this.#emitChanged(scheduleId);
  }

  async #finishRunBusySkip(
    scheduleId: string,
    initialRun: ScheduleRunRecord,
    threadId: string,
  ): Promise<void> {
    const finishedAt = this.#now();
    // Replace the placeholder queued run with a coalesced skipped_busy entry.
    await this.#replacePlaceholderWithCoalescedSkip(scheduleId, initialRun, {
      ...initialRun,
      status: "skipped_busy",
      finishedAt,
      deliveryRef: { threadId },
      summary: "Skipped because target thread is busy",
    });
    const current = this.#schedules.get(scheduleId);
    if (!current) return;
    const finalizeOnce =
      isOnceSpent(current, initialRun.triggerKind) && current.status === "active";
    await this.#persistSchedule({
      ...current,
      ...(finalizeOnce ? { status: "completed" as const, enabled: false, nextRunAt: null } : {}),
      lastRunAt: finishedAt,
      lastRunStatus: "skipped_busy",
      updatedAt: finishedAt,
    });
    this.#emitChanged(scheduleId);
  }

  async #finishRunTargetGone(
    scheduleId: string,
    initialRun: ScheduleRunRecord,
    reason: string,
  ): Promise<void> {
    const finishedAt = this.#now();
    await this.#replacePlaceholderWithCoalescedSkip(scheduleId, initialRun, {
      ...initialRun,
      status: "skipped_target_gone",
      finishedAt,
      error: reason,
    });
    const current = this.#schedules.get(scheduleId);
    if (!current) return;
    await this.#persistSchedule({
      ...current,
      status: "auto_paused",
      enabled: false,
      autoPauseReason: reason,
      nextRunAt: null,
      lastRunAt: finishedAt,
      lastRunStatus: "skipped_target_gone",
      updatedAt: finishedAt,
    });
    this.#emitChanged(scheduleId);
  }

  async #replacePlaceholderWithCoalescedSkip(
    _scheduleId: string,
    placeholder: ScheduleRunRecord,
    skipRun: ScheduleRunRecord,
  ): Promise<void> {
    await this.#options.store.appendOrCoalesceSkipScheduleRun(skipRun, {
      replaceRunId: placeholder.runId,
    });
  }

  async #updateScheduleStatusOnly(
    scheduleId: string,
    patch: { readonly lastRunAt?: number; readonly lastRunStatus?: ScheduleRunStatus },
  ): Promise<void> {
    const current = this.#schedules.get(scheduleId);
    if (!current) return;
    await this.#persistSchedule({
      ...current,
      ...(patch.lastRunAt !== undefined ? { lastRunAt: patch.lastRunAt } : {}),
      ...(patch.lastRunStatus !== undefined ? { lastRunStatus: patch.lastRunStatus } : {}),
      updatedAt: this.#now(),
    });
    this.#emitChanged(scheduleId);
  }

  #armTimer(): void {
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    if (this.#closed) return;
    let earliest: number | null = null;
    for (const schedule of this.#schedules.values()) {
      if (
        !schedule.enabled ||
        schedule.status !== "active" ||
        schedule.nextRunAt === null ||
        this.#activeScheduleIds.has(schedule.id)
      ) {
        continue;
      }
      if (earliest === null || schedule.nextRunAt < earliest) {
        earliest = schedule.nextRunAt;
      }
    }
    if (earliest === null) return;
    const delayMs = Math.min(this.#maxTimerStepMs, Math.max(0, earliest - this.#now()));
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.#tick();
    }, delayMs);
    this.#timer.unref?.();
  }

  async #validateNewThreadCwd(cwd: string): Promise<void> {
    if (!this.#options.validateCwd) return;
    await this.#options.validateCwd(cwd);
  }

  #assertPromptWithinLimit(prompt: string): void {
    if (scheduleUtf8ByteLength(prompt) > SCHEDULE_MAX_PROMPT_BYTES) {
      throw new DelegationControlError(
        "INVALID_ARGUMENT",
        `Schedule prompt exceeds ${SCHEDULE_MAX_PROMPT_BYTES} bytes`,
      );
    }
  }

  #assertActiveLimit(excludeScheduleId: string | undefined): void {
    let activeCount = 0;
    for (const record of this.#schedules.values()) {
      if (record.id === excludeScheduleId) continue;
      if (record.status === "active" && record.enabled) activeCount += 1;
    }
    if (activeCount >= SCHEDULE_MAX_ACTIVE) {
      throw new DelegationControlError(
        "INVALID_ARGUMENT",
        `Active schedule limit (${SCHEDULE_MAX_ACTIVE}) reached`,
      );
    }
  }

  #requireSchedule(id: string): ScheduleRecord {
    const record = this.#schedules.get(id);
    if (!record) {
      throw new DelegationControlError("THREAD_NOT_FOUND", `Schedule not found: ${id}`);
    }
    return record;
  }

  async #persistSchedule(record: ScheduleRecord): Promise<ScheduleRecord> {
    const saved = await this.#options.store.saveSchedule(record);
    this.#setInMemory(saved);
    return saved;
  }

  #setInMemory(record: ScheduleRecord): void {
    const previous = this.#schedules.get(record.id);
    if (previous) {
      this.#removeIndexEntries(previous);
    }
    this.#schedules.set(record.id, record);
    this.#addIndexEntries(record);
  }

  #deleteInMemory(id: string): void {
    const previous = this.#schedules.get(id);
    if (!previous) return;
    this.#removeIndexEntries(previous);
    this.#schedules.delete(id);
  }

  #addIndexEntries(record: ScheduleRecord): void {
    const threadId = indexedThreadIdOf(record.target);
    if (threadId) {
      let set = this.#byThreadId.get(threadId);
      if (!set) {
        set = new Set();
        this.#byThreadId.set(threadId, set);
      }
      set.add(record.id);
    }
    const roomId = indexedRoomIdOf(record.target);
    if (roomId) {
      let set = this.#byRoomId.get(roomId);
      if (!set) {
        set = new Set();
        this.#byRoomId.set(roomId, set);
      }
      set.add(record.id);
    }
  }

  #removeIndexEntries(record: ScheduleRecord): void {
    const threadId = indexedThreadIdOf(record.target);
    if (threadId) {
      const set = this.#byThreadId.get(threadId);
      if (set) {
        set.delete(record.id);
        if (set.size === 0) this.#byThreadId.delete(threadId);
      }
    }
    const roomId = indexedRoomIdOf(record.target);
    if (roomId) {
      const set = this.#byRoomId.get(roomId);
      if (set) {
        set.delete(record.id);
        if (set.size === 0) this.#byRoomId.delete(roomId);
      }
    }
  }

  #markScheduleOriginated(threadId: string, delta: 1 | -1): void {
    const next = (this.#scheduleOriginatedThreads.get(threadId) ?? 0) + delta;
    if (next <= 0) {
      this.#scheduleOriginatedThreads.delete(threadId);
    } else {
      this.#scheduleOriginatedThreads.set(threadId, next);
    }
  }

  #emitChanged(scheduleId?: string): void {
    this.#options.changed?.(scheduleId);
    for (const listener of this.#changedListeners) {
      try {
        listener(scheduleId);
      } catch (error) {
        this.#options.diagnose?.(error);
      }
    }
  }
}
