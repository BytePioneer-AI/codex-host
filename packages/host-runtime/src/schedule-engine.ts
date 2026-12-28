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
import {
  abortableDelay,
  advancePastMissedRun,
  buildNewThreadTaskName,
  completedRunsWhenEnabled,
  errorMessage,
  indexedRoomIdOf,
  indexedThreadIdOf,
  isBusyError,
  isOnceSpent,
  isTargetGoneError,
  normalizeTriggerForCreate,
  truncateSummary,
} from "./schedule-engine-helpers.js";

const DEFAULT_MAX_CONCURRENCY = 4;
const DEFAULT_MAX_TIMER_STEP_MS = 30_000;
const DEFAULT_TURN_POLL_INTERVAL_MS = 250;
const SCHEDULE_CLIENT_ORIGIN = "client:schedule";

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
  readonly #deleting = new Map<string, Promise<void>>();
  readonly #pendingStoreWrites = new Map<string, Set<Promise<unknown>>>();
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
    const saved = await this.#options.store.saveSchedule(record);
    this.#setInMemory(saved);
    this.#armTimer();
    this.#emitChanged(saved.id);
    return { schedule: structuredClone(saved) };
  }

  async update(params: SchedulesUpdateParams): Promise<SchedulesUpdateResult> {
    if (params.target?.kind === "new_thread") {
      await this.#validateNewThreadCwd(params.target.cwd);
    }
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

    return { schedule: structuredClone(await this.#saveUpdatedOrThrow(updated)) };
  }

  async delete(params: SchedulesDeleteParams): Promise<SchedulesDeleteResult> {
    const { id } = params;
    while (this.#deleting.has(id)) {
      await this.#deleting.get(id);
    }
    const { promise: deleteGate, resolve: finishDelete } = Promise.withResolvers<void>();
    this.#deleting.set(id, deleteGate);
    try {
      const pending = this.#pendingStoreWrites.get(id);
      if (pending) await Promise.allSettled([...pending]);
      const deleted = await this.#options.store.deleteSchedule(id);
      this.#deleteInMemory(id);
      this.#armTimer();
      if (deleted) this.#emitChanged(id);
      return { deleted };
    } catch (error) {
      this.#armTimer();
      throw error;
    } finally {
      this.#deleting.delete(id);
      finishDelete();
    }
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
    return { schedule: structuredClone(await this.#saveUpdatedOrThrow(updated)) };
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
    return { schedule: structuredClone(await this.#saveUpdatedOrThrow(updated)) };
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
    return { schedule: structuredClone(await this.#saveUpdatedOrThrow(updated)) };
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
      const saved = await this.#persistSchedule({
        ...current,
        runNumber,
        lastRunAt: nowMs,
        lastRunStatus: "queued",
        updatedAt: nowMs,
      });
      if (
        !saved ||
        !(await this.#writeRunIfLive(current.id, () =>
          this.#options.store.appendScheduleRun(initialRun),
        ))
      ) {
        throw new DelegationControlError("THREAD_NOT_FOUND", `Schedule not found: ${current.id}`);
      }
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
        const saved = await this.#persistSchedule({
          ...latest,
          runNumber,
          checkedThrough: nowMs,
          nextRunAt,
          lastRunAt: nowMs,
          lastRunStatus: "queued",
          updatedAt: nowMs,
        });
        if (
          !saved ||
          !(await this.#writeRunIfLive(latest.id, () =>
            this.#options.store.appendScheduleRun(initialRun),
          ))
        ) {
          this.#activeScheduleIds.delete(latest.id);
          continue;
        }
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
    const skipped = await this.#writeRunIfLive(schedule.id, () =>
      this.#options.store.appendOrCoalesceSkipScheduleRun({
        runId: randomUUID(),
        runNumber,
        scheduleId: schedule.id,
        triggerKind: "scheduled",
        scheduledFor,
        startedAt: nowMs,
        finishedAt: nowMs,
        status: "skipped_missed",
        summary: "Missed scheduled run window",
      }),
    );
    const current = this.#schedules.get(schedule.id);
    if (!skipped || !current) return;
    await this.#persistAndEmit({
      ...advancePastMissedRun(current, scheduledFor, nowMs),
      runNumber,
      lastRunAt: nowMs,
      lastRunStatus: "skipped_missed",
      updatedAt: nowMs,
    });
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
      if (!(await this.#waitUntilNotDeleting(scheduleId))) return;
      const schedule = this.#schedules.get(scheduleId);
      if (!schedule) return;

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
    const updatedRun = await this.#writeRunIfLive(schedule.id, () =>
      this.#options.store.updateScheduleRun(runningRun),
    );
    if (!updatedRun) return;
    await this.#updateScheduleStatusOnly(schedule.id, { lastRunStatus: "running" });
    while (this.#deleting.has(schedule.id)) await this.#deleting.get(schedule.id);
    if (this.#closed || !this.#schedules.has(schedule.id)) return;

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
          while (this.#deleting.has(schedule.id)) await this.#deleting.get(schedule.id);
          if (this.#closed || !this.#schedules.has(schedule.id)) return;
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
              const updatedRun = await this.#writeRunIfLive(schedule.id, () =>
                this.#options.store.updateScheduleRun({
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
                }),
              );
              if (!updatedRun) return;
              const latest = this.#schedules.get(schedule.id);
              if (latest) {
                const completedRuns = latest.completedRuns + (mailed.coalesced ? 0 : 1);
                const reachedMaxRuns =
                  latest.maxRuns !== undefined && completedRuns >= latest.maxRuns;
                const finishedOnce = isOnceSpent(latest, initialRun.triggerKind);
                const completeSchedule = reachedMaxRuns || finishedOnce;
                await this.#persistAndEmit({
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
          await this.#persistAndEmit({
            ...latest,
            target: { ...latest.target, boundThreadId: started.threadId },
            updatedAt: this.#now(),
          });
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
    try {
      const updatedRun = await this.#writeRunIfLive(schedule.id, () =>
        this.#options.store.updateScheduleRun(runningRun),
      );
      if (updatedRun) {
        await this.#updateScheduleStatusOnly(schedule.id, { lastRunStatus: "running" });
      }
    } catch (error) {
      this.#options.diagnose?.(error);
    }

    const outcome = await this.#awaitTurnCompletion(threadId, turnId, slot);
    if (!(await this.#waitUntilNotDeleting(schedule.id))) return;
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
      const updatedRun = await this.#writeRunIfLive(schedule.id, () =>
        this.#options.store.updateScheduleRun({
          ...runningRun,
          status: "interrupted",
          finishedAt,
          error: outcome.error ?? "Turn was interrupted",
        }),
      );
      if (!updatedRun) return;
      const current = this.#schedules.get(schedule.id);
      if (current) {
        const finalizeOnce =
          isOnceSpent(current, initialRun.triggerKind) && current.status === "active";
        await this.#persistAndEmit({
          ...current,
          ...(finalizeOnce
            ? { status: "completed" as const, enabled: false, nextRunAt: null }
            : {}),
          lastRunAt: finishedAt,
          lastRunStatus: "interrupted",
          updatedAt: finishedAt,
        });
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
    const updatedRun = await this.#writeRunIfLive(scheduleId, () =>
      this.#options.store.updateScheduleRun(completedRun),
    );
    if (!updatedRun) return;
    const current = this.#schedules.get(scheduleId);
    if (!current) return;
    const nowMs = completedRun.finishedAt ?? this.#now();
    const completedRuns = current.completedRuns + 1;
    const reachedMaxRuns = current.maxRuns !== undefined && completedRuns >= current.maxRuns;
    const finishedOnce = isOnceSpent(current, triggerKind);
    const completeSchedule = reachedMaxRuns || finishedOnce;
    await this.#persistAndEmit({
      ...current,
      completedRuns,
      consecutiveFailures: 0,
      ...(completeSchedule
        ? { status: "completed" as const, enabled: false, nextRunAt: null }
        : {}),
      lastRunAt: nowMs,
      lastRunStatus: completedRun.status,
      updatedAt: nowMs,
    });
  }

  async #finishRunFailure(
    scheduleId: string,
    run: ScheduleRunRecord,
    errorText: string,
  ): Promise<void> {
    const finishedAt = this.#now();
    const updatedRun = await this.#writeRunIfLive(scheduleId, () =>
      this.#options.store.updateScheduleRun({
        ...run,
        status: "failed",
        finishedAt,
        error: errorText,
      }),
    );
    if (!updatedRun) return;
    const current = this.#schedules.get(scheduleId);
    if (!current) return;
    const consecutiveFailures = current.consecutiveFailures + 1;
    const tripped = consecutiveFailures >= SCHEDULE_MAX_CONSECUTIVE_FAILURES;
    const finalizeOnce =
      !tripped && isOnceSpent(current, run.triggerKind) && current.status === "active";
    await this.#persistAndEmit({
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
    });
  }

  async #finishRunBusySkip(
    scheduleId: string,
    initialRun: ScheduleRunRecord,
    threadId: string,
  ): Promise<void> {
    const finishedAt = this.#now();
    const skipped = await this.#writeRunIfLive(scheduleId, () =>
      this.#options.store.appendOrCoalesceSkipScheduleRun(
        {
          ...initialRun,
          status: "skipped_busy",
          finishedAt,
          deliveryRef: { threadId },
          summary: "Skipped because target thread is busy",
        },
        { replaceRunId: initialRun.runId },
      ),
    );
    if (!skipped) return;
    const current = this.#schedules.get(scheduleId);
    if (!current) return;
    const finalizeOnce =
      isOnceSpent(current, initialRun.triggerKind) && current.status === "active";
    await this.#persistAndEmit({
      ...current,
      ...(finalizeOnce ? { status: "completed" as const, enabled: false, nextRunAt: null } : {}),
      lastRunAt: finishedAt,
      lastRunStatus: "skipped_busy",
      updatedAt: finishedAt,
    });
  }

  async #finishRunTargetGone(
    scheduleId: string,
    initialRun: ScheduleRunRecord,
    reason: string,
  ): Promise<void> {
    const finishedAt = this.#now();
    const skipped = await this.#writeRunIfLive(scheduleId, () =>
      this.#options.store.appendOrCoalesceSkipScheduleRun(
        { ...initialRun, status: "skipped_target_gone", finishedAt, error: reason },
        { replaceRunId: initialRun.runId },
      ),
    );
    if (!skipped) return;
    const current = this.#schedules.get(scheduleId);
    if (!current) return;
    await this.#persistAndEmit({
      ...current,
      status: "auto_paused",
      enabled: false,
      autoPauseReason: reason,
      nextRunAt: null,
      lastRunAt: finishedAt,
      lastRunStatus: "skipped_target_gone",
      updatedAt: finishedAt,
    });
  }

  async #updateScheduleStatusOnly(
    scheduleId: string,
    patch: { readonly lastRunAt?: number; readonly lastRunStatus?: ScheduleRunStatus },
  ): Promise<void> {
    const current = this.#schedules.get(scheduleId);
    if (!current) return;
    await this.#persistAndEmit({
      ...current,
      ...(patch.lastRunAt !== undefined ? { lastRunAt: patch.lastRunAt } : {}),
      ...(patch.lastRunStatus !== undefined ? { lastRunStatus: patch.lastRunStatus } : {}),
      updatedAt: this.#now(),
    });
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

  async #waitUntilNotDeleting(id: string): Promise<boolean> {
    while (this.#deleting.has(id)) {
      await this.#deleting.get(id);
    }
    return !this.#closed && this.#schedules.has(id);
  }

  async #trackStoreWrite<T>(id: string, write: () => Promise<T>): Promise<T> {
    const promise = write();
    let pending = this.#pendingStoreWrites.get(id);
    if (!pending) {
      pending = new Set();
      this.#pendingStoreWrites.set(id, pending);
    }
    pending.add(promise);
    try {
      return await promise;
    } finally {
      pending.delete(promise);
      if (pending.size === 0) this.#pendingStoreWrites.delete(id);
    }
  }

  async #writeRunIfLive(scheduleId: string, write: () => Promise<unknown>): Promise<boolean> {
    while (this.#deleting.has(scheduleId)) await this.#deleting.get(scheduleId);
    if (this.#closed || !this.#schedules.has(scheduleId)) return false;
    await this.#trackStoreWrite(scheduleId, write);
    return this.#waitUntilNotDeleting(scheduleId);
  }

  #requireSchedule(id: string): ScheduleRecord {
    const record = this.#schedules.get(id);
    if (!record || this.#deleting.has(id)) {
      throw new DelegationControlError("THREAD_NOT_FOUND", `Schedule not found: ${id}`);
    }
    return record;
  }

  async #saveUpdatedOrThrow(record: ScheduleRecord): Promise<ScheduleRecord> {
    const saved = await this.#persistAndEmit(record);
    if (!saved) {
      throw new DelegationControlError("THREAD_NOT_FOUND", `Schedule not found: ${record.id}`);
    }
    this.#armTimer();
    return saved;
  }

  async #persistAndEmit(record: ScheduleRecord): Promise<ScheduleRecord | null> {
    const saved = await this.#persistSchedule(record);
    if (saved) this.#emitChanged(saved.id);
    return saved;
  }

  async #persistSchedule(record: ScheduleRecord): Promise<ScheduleRecord | null> {
    while (this.#deleting.has(record.id)) await this.#deleting.get(record.id);
    const previous = this.#schedules.get(record.id);
    if (this.#closed || !previous) return null;
    // Later changes build on the in-memory record, so it must not lag behind the write.
    this.#setInMemory(record);
    try {
      const save = () => this.#options.store.saveSchedule(record);
      const saved = await this.#trackStoreWrite(record.id, save);
      if (this.#schedules.get(record.id) === record) this.#setInMemory(saved);
      return this.#schedules.has(record.id) ? saved : null;
    } catch (error) {
      const stored = await this.#options.store.getSchedule(record.id).catch(() => null);
      if (this.#schedules.get(record.id) === record) this.#setInMemory(stored ?? previous);
      throw error;
    }
  }

  #setInMemory(record: ScheduleRecord): void {
    const previous = this.#schedules.get(record.id);
    if (previous) this.#updateIndex(previous, false);
    this.#schedules.set(record.id, record);
    this.#updateIndex(record, true);
  }

  #deleteInMemory(id: string): void {
    const previous = this.#schedules.get(id);
    if (!previous) return;
    this.#updateIndex(previous, false);
    this.#schedules.delete(id);
  }

  #updateIndex(record: ScheduleRecord, add: boolean): void {
    for (const [map, key] of [
      [this.#byThreadId, indexedThreadIdOf(record.target)],
      [this.#byRoomId, indexedRoomIdOf(record.target)],
    ] as const) {
      if (!key) continue;
      if (add) {
        let set = map.get(key);
        if (!set) {
          set = new Set();
          map.set(key, set);
        }
        set.add(record.id);
      } else {
        const set = map.get(key);
        if (!set) continue;
        set.delete(record.id);
        if (set.size === 0) map.delete(key);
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
