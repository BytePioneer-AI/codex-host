import type { AntigravityAcpEvent } from "./acp-types.js";
import { compactToolName } from "./tool-projection.js";

const SCHEDULE_REGISTER_WINDOW_MS = 2_000;
const TIMER_EXPIRY_GRACE_MS = 1_500;
const MAX_TIMEOUT_MS = 2_147_483_647;
const INPUT_WRAPPERS = ["input", "arguments", "params", "parameters"] as const;

const BG_RUNNING_PATTERN = /running as a background task/i;
const TASK_ID_PATTERN = /task id:\s*([^\s"'`]+)/i;
const TASK_CANCELLED_PATTERN = /Task\s+"([^"]+)"\s+(?:cancel+ed|killed|stopped)/i;
const ENDED_TEXT_PATTERN = /\b(?:cancel+ed|killed|stopped|fired|expired)\b/i;
const STATUS_TERMINAL_PATTERN = /\bStatus:\s*(?:COMPLETED|FAILED|CANCEL+ED|STOPPED|DONE)\b/i;
const NO_BG_TASKS_PATTERN = /No background tasks are currently running/i;

export type AntigravityToolEvent = Extract<
  AntigravityAcpEvent,
  { type: "tool.call" | "tool.update" }
>;

export interface AntigravityScheduleTrackerOptions {
  now?: () => number;
}

interface TrackedSchedule {
  toolCallId: string;
  mode: "timer" | "cron";
  daemon: boolean;
  startedAt: number;
  status: string;
  durationSeconds: number | undefined;
  fireAtMs: number | undefined;
  timerCondition: string | undefined;
  maxIterations: number | undefined;
  taskId: string | null;
  expiryTimer: ReturnType<typeof setTimeout> | null;
}

interface ParsedScheduleInput {
  mode: "timer" | "cron";
  daemon: boolean;
  durationSeconds: number | undefined;
  fireAtMs: number | undefined;
  timerCondition: string | undefined;
  maxIterations: number | undefined;
}

interface TrackedManageTask {
  action: string | null;
  taskId: string | null;
}

interface TrackedBackgroundCommand {
  toolCallId: string;
  taskId: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function finiteNonNegative(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

function unwrapToolInput(value: unknown, depth = 0): Record<string, unknown> | null {
  if (depth > 6 || value === undefined || value === null) return null;
  let raw: Record<string, unknown> | null;
  if (typeof value === "string") {
    try {
      raw = asRecord(JSON.parse(value));
    } catch {
      return null;
    }
  } else {
    raw = asRecord(value);
  }
  if (!raw) return null;
  for (const wrapper of INPUT_WRAPPERS) {
    if (raw[wrapper] !== undefined) {
      const nested = unwrapToolInput(raw[wrapper], depth + 1);
      if (nested) return { ...raw, ...nested };
    }
  }
  return raw;
}

function extractToolInput(event: AntigravityToolEvent): Record<string, unknown> | null {
  const fromArgs = unwrapToolInput(event.args);
  const fromRaw = unwrapToolInput(event.rawInput);
  if (fromArgs && fromRaw) return { ...fromRaw, ...fromArgs };
  return fromArgs ?? fromRaw;
}

function eventOutputText(event: AntigravityToolEvent): string {
  const parts: string[] = [];
  if (Array.isArray(event.content)) {
    for (const part of event.content) {
      const block = asRecord(part);
      if (!block) continue;
      const target = block.type === "content" ? asRecord(block.content) : block;
      if (typeof target?.text === "string" && target.text.length > 0) {
        parts.push(target.text);
      }
    }
  }
  const raw = event.rawOutput;
  if (typeof raw === "string") {
    parts.push(raw);
  } else {
    const obj = asRecord(raw);
    if (obj) {
      if (typeof obj.output === "string") parts.push(obj.output);
      if (typeof obj.text === "string") parts.push(obj.text);
      if (typeof obj.message === "string") parts.push(obj.message);
      if (typeof obj.taskId === "string") parts.push(`task id: ${obj.taskId}`);
      if (typeof obj.task_id === "string") parts.push(`task id: ${obj.task_id}`);
    }
  }
  return parts.join("\n");
}

function extractTaskId(event: AntigravityToolEvent, outputText: string): string | null {
  const raw = asRecord(event.rawOutput);
  const direct = nonEmptyString(raw?.taskId) ?? nonEmptyString(raw?.task_id);
  if (direct) return direct;
  const match = TASK_ID_PATTERN.exec(outputText);
  return match?.[1] ? match[1].trim() : null;
}

function extractCancelledTaskId(outputText: string): string | null {
  const match = TASK_CANCELLED_PATTERN.exec(outputText);
  return match?.[1] ? match[1].trim() : null;
}

function shortTaskId(taskId: string): string {
  const slash = taskId.lastIndexOf("/");
  return slash >= 0 ? taskId.slice(slash + 1) : taskId;
}

function parseScheduleInput(
  input: Record<string, unknown>,
  now: number,
): ParsedScheduleInput | null {
  const cron = nonEmptyString(input.CronExpression ?? input.cronExpression);
  if (cron !== null) {
    return {
      mode: "cron",
      daemon: input.IsDaemon === true || input.isDaemon === true,
      durationSeconds: undefined,
      fireAtMs: undefined,
      timerCondition: undefined,
      maxIterations: positiveInteger(input.MaxIterations ?? input.maxIterations),
    };
  }
  const durationSeconds = finiteNonNegative(input.DurationSeconds ?? input.durationSeconds);
  if (durationSeconds !== null) {
    const condition = nonEmptyString(input.TimerCondition ?? input.timerCondition) ?? undefined;
    return {
      mode: "timer",
      daemon: false,
      durationSeconds,
      fireAtMs: now + Math.round(durationSeconds * 1_000),
      timerCondition: condition,
      maxIterations: undefined,
    };
  }
  return null;
}

function parseListedTaskIds(event: AntigravityToolEvent, outputText: string): string[] | null {
  let items: unknown = null;
  if (Array.isArray(event.rawOutput)) {
    items = event.rawOutput;
  } else {
    const start = outputText.indexOf("[");
    const end = outputText.lastIndexOf("]");
    if (start >= 0 && end > start) {
      try {
        items = JSON.parse(outputText.slice(start, end + 1));
      } catch {
        return null;
      }
    }
  }
  if (!Array.isArray(items)) return null;
  const ids: string[] = [];
  for (const item of items) {
    const obj = asRecord(item);
    const id = nonEmptyString(obj?.taskId ?? obj?.task_id);
    if (id) ids.push(id);
  }
  return ids;
}

function isScheduleToolName(event: AntigravityToolEvent): boolean {
  const candidate = event.name ?? event.title ?? "";
  return compactToolName(candidate) === "schedule" || event.title === "Run schedule";
}

function isManageTaskToolName(event: AntigravityToolEvent): boolean {
  const candidate = event.name ?? event.title ?? "";
  return compactToolName(candidate) === "managetask" || event.title === "Run manage_task";
}

function isRunCommandToolName(event: AntigravityToolEvent): boolean {
  const candidate = event.name ?? event.title ?? "";
  return (
    compactToolName(candidate) === "runcommand" ||
    event.title === "Run command" ||
    event.kind === "execute"
  );
}

/**
 * Tracks active Antigravity `schedule` timers/crons and non-daemon backgrounded `run_command`
 * tasks across ACP tool events so the adapter knows both whether background work protects the
 * session from idle eviction and whether non-daemon schedules alone are keeping `session/prompt`
 * open.
 */
export class AntigravityScheduleTracker {
  readonly #now: () => number;
  readonly #schedules = new Map<string, TrackedSchedule>();
  readonly #pendingScheduleCalls = new Set<string>();
  readonly #manageCalls = new Map<string, TrackedManageTask>();
  readonly #backgroundCommands = new Map<string, TrackedBackgroundCommand>();
  readonly #commandDaemonFlags = new Map<string, boolean>();

  constructor(options?: AntigravityScheduleTrackerOptions) {
    this.#now = options?.now ?? Date.now;
  }

  observeToolEvent(event: AntigravityToolEvent): void {
    const now = this.#now();

    if (this.#manageCalls.has(event.toolCallId) || isManageTaskToolName(event)) {
      this.#observeManageTask(event);
      return;
    }

    const isKnownSchedule =
      this.#schedules.has(event.toolCallId) || this.#pendingScheduleCalls.has(event.toolCallId);
    if (isKnownSchedule || isScheduleToolName(event)) {
      this.#observeSchedule(event, now);
      return;
    }

    if (
      this.#backgroundCommands.has(event.toolCallId) ||
      this.#commandDaemonFlags.has(event.toolCallId) ||
      isRunCommandToolName(event)
    ) {
      this.#observeRunCommand(event);
    }
  }

  hasActiveSchedules(): boolean {
    return this.#schedules.size > 0;
  }

  hasBlockingSchedules(): boolean {
    for (const entry of this.#schedules.values()) {
      if (!entry.daemon) return true;
    }
    return false;
  }

  hasBlockingBackgroundCommands(): boolean {
    return this.#backgroundCommands.size > 0;
  }

  reconcileCompletedTaskIds(completedTaskIds: readonly string[] | undefined): void {
    if (!completedTaskIds?.length) return;
    for (const taskId of completedTaskIds) {
      this.#removeBackgroundCommandByTaskId(taskId);
      this.#removeTimerByTaskId(taskId);
    }
  }

  onNonDaemonTurnSettled(): void {
    for (const [toolCallId, entry] of this.#schedules) {
      if (!entry.daemon) {
        this.#removeSchedule(toolCallId, entry);
      }
    }
    this.#backgroundCommands.clear();
    this.#commandDaemonFlags.clear();
  }

  onWakeActivity(now?: number): void {
    const currentNow = now ?? this.#now();
    for (const [toolCallId, entry] of this.#schedules) {
      if (entry.mode !== "timer") continue;
      if (
        (entry.fireAtMs !== undefined && entry.fireAtMs <= currentNow) ||
        entry.timerCondition === "any"
      ) {
        this.#removeSchedule(toolCallId, entry);
      }
    }
  }

  clearAll(): void {
    for (const entry of this.#schedules.values()) {
      this.#clearExpiryTimer(entry);
    }
    this.#schedules.clear();
    this.#pendingScheduleCalls.clear();
    this.#manageCalls.clear();
    this.#backgroundCommands.clear();
    this.#commandDaemonFlags.clear();
  }

  dispose(): void {
    this.clearAll();
  }

  #observeRunCommand(event: AntigravityToolEvent): void {
    const input = extractToolInput(event);
    if (input) {
      const daemon = input.IsDaemon === true || input.isDaemon === true;
      this.#commandDaemonFlags.set(event.toolCallId, daemon);
    }
    const isDaemon = this.#commandDaemonFlags.get(event.toolCallId) === true;

    if (event.status === "failed") {
      this.#backgroundCommands.delete(event.toolCallId);
      this.#commandDaemonFlags.delete(event.toolCallId);
      return;
    }

    const outputText = eventOutputText(event);
    if (ENDED_TEXT_PATTERN.test(outputText)) {
      this.#backgroundCommands.delete(event.toolCallId);
      this.#commandDaemonFlags.delete(event.toolCallId);
      return;
    }

    if (!isDaemon && BG_RUNNING_PATTERN.test(outputText)) {
      const taskId = extractTaskId(event, outputText);
      if (taskId) {
        this.#backgroundCommands.set(event.toolCallId, {
          toolCallId: event.toolCallId,
          taskId,
        });
      }
    } else if (event.status === "completed") {
      this.#commandDaemonFlags.delete(event.toolCallId);
    }
  }

  #observeSchedule(event: AntigravityToolEvent, now: number): void {
    const status = event.status;
    let entry = this.#schedules.get(event.toolCallId);

    if (status === "failed") {
      this.#pendingScheduleCalls.delete(event.toolCallId);
      if (entry) this.#removeSchedule(event.toolCallId, entry);
      return;
    }

    if (!entry) {
      const input = extractToolInput(event);
      const parsed = input ? parseScheduleInput(input, now) : null;
      if (!parsed) {
        if (status !== "completed") {
          this.#pendingScheduleCalls.add(event.toolCallId);
        } else {
          this.#pendingScheduleCalls.delete(event.toolCallId);
        }
        return;
      }
      this.#pendingScheduleCalls.delete(event.toolCallId);
      entry = {
        toolCallId: event.toolCallId,
        mode: parsed.mode,
        daemon: parsed.daemon,
        startedAt: now,
        status: status ?? "pending",
        durationSeconds: parsed.durationSeconds,
        fireAtMs: parsed.fireAtMs,
        timerCondition: parsed.timerCondition,
        maxIterations: parsed.maxIterations,
        taskId: null,
        expiryTimer: null,
      };
      this.#schedules.set(event.toolCallId, entry);
    }

    const outputText = eventOutputText(event);
    const extractedTaskId = extractTaskId(event, outputText);
    if (extractedTaskId) {
      entry.taskId = extractedTaskId;
    }

    if (status === "in_progress") {
      if (entry.status === "pending") {
        entry.startedAt = now;
        if (entry.mode === "timer" && entry.durationSeconds !== undefined) {
          entry.fireAtMs = now + Math.round(entry.durationSeconds * 1_000);
        }
      }
      entry.status = status;
      this.#armExpiryTimer(entry, now);
      return;
    }

    if (status === "completed") {
      entry.status = status;
      if (ENDED_TEXT_PATTERN.test(outputText)) {
        this.#removeSchedule(event.toolCallId, entry);
        return;
      }
      const elapsed = Math.max(0, now - entry.startedAt);
      const withinRegisterWindow =
        elapsed < SCHEDULE_REGISTER_WINDOW_MS &&
        (entry.mode === "cron" || (entry.fireAtMs !== undefined && now < entry.fireAtMs));
      const keepArmed =
        BG_RUNNING_PATTERN.test(outputText) || extractedTaskId !== null || withinRegisterWindow;
      if (keepArmed) {
        this.#armExpiryTimer(entry, now);
      } else {
        this.#removeSchedule(event.toolCallId, entry);
      }
      return;
    }

    entry.status = status ?? entry.status;
    this.#armExpiryTimer(entry, now);
  }

  #observeManageTask(event: AntigravityToolEvent): void {
    let call = this.#manageCalls.get(event.toolCallId);
    const input = extractToolInput(event);
    const action = nonEmptyString(input?.Action ?? input?.action)?.toLowerCase() ?? null;
    const taskId = nonEmptyString(input?.TaskId ?? input?.taskId ?? input?.task_id);
    if (!call) {
      call = { action, taskId };
      this.#manageCalls.set(event.toolCallId, call);
    } else {
      if (action) call.action = action;
      if (taskId) call.taskId = taskId;
    }

    if (event.status !== "completed" && event.status !== "failed") return;
    this.#manageCalls.delete(event.toolCallId);
    if (event.status === "failed") return;

    const outputText = eventOutputText(event);

    if (call.action === "kill") {
      const targetId =
        call.taskId ?? extractCancelledTaskId(outputText) ?? extractTaskId(event, outputText);
      if (targetId) {
        this.#removeByTaskId(targetId);
        this.#removeBackgroundCommandByTaskId(targetId);
      }
      return;
    }

    if (call.action === "status" && STATUS_TERMINAL_PATTERN.test(outputText)) {
      const targetId = call.taskId ?? extractTaskId(event, outputText);
      if (targetId) {
        this.#removeBackgroundCommandByTaskId(targetId);
        this.#removeTimerByTaskId(targetId);
      }
      return;
    }

    if (call.action === "list") {
      if (NO_BG_TASKS_PATTERN.test(outputText)) {
        for (const [toolCallId, entry] of this.#schedules) {
          this.#removeSchedule(toolCallId, entry);
        }
        this.#backgroundCommands.clear();
        return;
      }
      const listedIds = parseListedTaskIds(event, outputText);
      if (!listedIds) return;
      const liveIds = new Set(listedIds);
      const liveShortIds = new Set(listedIds.map(shortTaskId));
      for (const [toolCallId, entry] of this.#schedules) {
        if (!entry.taskId) continue;
        if (!liveIds.has(entry.taskId) && !liveShortIds.has(shortTaskId(entry.taskId))) {
          this.#removeSchedule(toolCallId, entry);
        }
      }
      for (const [toolCallId, entry] of this.#backgroundCommands) {
        if (!liveIds.has(entry.taskId) && !liveShortIds.has(shortTaskId(entry.taskId))) {
          this.#backgroundCommands.delete(toolCallId);
        }
      }
    }
  }

  #removeByTaskId(targetId: string): void {
    const targetShort = shortTaskId(targetId);
    for (const [toolCallId, entry] of this.#schedules) {
      if (
        toolCallId === targetId ||
        (entry.taskId !== null &&
          (entry.taskId === targetId || shortTaskId(entry.taskId) === targetShort))
      ) {
        this.#removeSchedule(toolCallId, entry);
      }
    }
  }

  #removeTimerByTaskId(targetId: string): void {
    const targetShort = shortTaskId(targetId);
    for (const [toolCallId, entry] of this.#schedules) {
      if (entry.mode !== "timer") continue;
      if (
        toolCallId === targetId ||
        (entry.taskId !== null &&
          (entry.taskId === targetId || shortTaskId(entry.taskId) === targetShort))
      ) {
        this.#removeSchedule(toolCallId, entry);
      }
    }
  }

  #removeBackgroundCommandByTaskId(targetId: string): void {
    const targetShort = shortTaskId(targetId);
    for (const [toolCallId, entry] of this.#backgroundCommands) {
      if (
        toolCallId === targetId ||
        entry.taskId === targetId ||
        shortTaskId(entry.taskId) === targetShort
      ) {
        this.#backgroundCommands.delete(toolCallId);
      }
    }
  }

  #armExpiryTimer(entry: TrackedSchedule, now: number): void {
    if (entry.mode !== "timer" || entry.fireAtMs === undefined) return;
    this.#clearExpiryTimer(entry);
    const delay = Math.max(0, entry.fireAtMs - now) + TIMER_EXPIRY_GRACE_MS;
    if (delay > MAX_TIMEOUT_MS) return;
    entry.expiryTimer = setTimeout(() => {
      entry.expiryTimer = null;
      if (this.#schedules.get(entry.toolCallId) === entry) {
        this.#schedules.delete(entry.toolCallId);
      }
    }, delay);
    entry.expiryTimer.unref?.();
  }

  #clearExpiryTimer(entry: TrackedSchedule): void {
    if (entry.expiryTimer) {
      clearTimeout(entry.expiryTimer);
      entry.expiryTimer = null;
    }
  }

  #removeSchedule(toolCallId: string, entry: TrackedSchedule): void {
    this.#clearExpiryTimer(entry);
    this.#schedules.delete(toolCallId);
  }
}
