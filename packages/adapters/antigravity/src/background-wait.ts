import { open } from "node:fs/promises";

import type { AntigravityAcpEvent } from "./acp-types.js";

const TAIL_BYTES = 256 * 1024;
const MAX_LOOKBACK_LINES = 16;
const MAX_TASK_COMPLETION_LOOKBACK_LINES = 64;
const MAX_TASK_LOOKUP_BYTES = 16 * 1024 * 1024;
const MAX_DAEMON_LOOKBACK_LINES = 16;
const COMPLETED_TASK_ID_PATTERN =
  /Task id\s+"([^"]+)"\s+(?:finished|was cancel+ed|cancel+ed|failed|stopped|timed out)/gi;
const STARTED_BG_TASK_PATTERN = /Tool is running as a background task with task id:\s*([^\s"'`]+)/i;
const TASK_DESCRIPTION_PATTERN = /Task Description:\s*([^\r\n]+)/i;
const SCHEDULE_DESCRIPTION_PATTERN = /^(?:Cron|Timer):/i;
const CANCELLED_TASK_GENERIC_PATTERN = /Task\s+"([^"]+)"\s+(?:cancel+ed|killed|stopped)/i;
const NO_BG_TASKS_GENERIC_PATTERN = /No background tasks are currently running/i;
const TASK_WORD_PATTERN = /task/i;

export const DEFAULT_SETTLE_MS = 300;
export const DEFAULT_FALLBACK_MS = 1_500;
export const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [200, 400, 800, 1_500, 2_500];

export interface AntigravityPlannerTail {
  stepIndex: number;
  status: string;
  hasToolCalls: boolean;
}

export interface AntigravityTranscriptTail {
  stepIndex: number;
  type: string;
  status: string;
  hasToolCalls: boolean;
  latestPlanner?: AntigravityPlannerTail | null;
  completedTaskIds?: readonly string[];
  hasPendingBackgroundTask?: boolean;
}

export interface AntigravityBackgroundWaitOptions {
  readTail?: (() => Promise<AntigravityTranscriptTail | null>) | null;
  onTailRead?: (tail: AntigravityTranscriptTail) => void;
  canSettle: () => boolean;
  onSettled: () => void;
  settleMs?: number;
  fallbackMs?: number;
  retryDelaysMs?: readonly number[];
}

function nonNegativeFinite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

export function parseAntigravityTranscriptTail(line: string): AntigravityTranscriptTail | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const stepIndex = nonNegativeFinite(record.step_index);
  if (stepIndex === null || typeof record.type !== "string") return null;
  const toolCalls = record.tool_calls;
  return {
    stepIndex,
    type: record.type,
    status: typeof record.status === "string" ? record.status : "",
    hasToolCalls: Array.isArray(toolCalls) && toolCalls.length > 0,
  };
}

function parseRecord(line: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  return parsed as Record<string, unknown>;
}

function unquoteArg(value: unknown): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

interface RunCommandCallInfo {
  commandLine: string;
  isDaemon: boolean;
}

function extractRunCommandCalls(record: Record<string, unknown>): RunCommandCallInfo[] {
  if (record.type !== "PLANNER_RESPONSE" || !Array.isArray(record.tool_calls)) return [];
  const calls: RunCommandCallInfo[] = [];
  for (const call of record.tool_calls) {
    if (call === null || typeof call !== "object" || Array.isArray(call)) continue;
    const obj = call as Record<string, unknown>;
    if (obj.name !== "run_command") continue;
    const args = obj.args;
    if (args === null || typeof args !== "object" || Array.isArray(args)) continue;
    const argObj = args as Record<string, unknown>;
    const isDaemon =
      argObj.IsDaemon === true ||
      unquoteArg(argObj.IsDaemon).toLowerCase() === "true" ||
      argObj.isDaemon === true ||
      unquoteArg(argObj.isDaemon).toLowerCase() === "true";
    const commandLine = unquoteArg(argObj.CommandLine ?? argObj.commandLine).trim();
    if (commandLine) calls.push({ commandLine, isDaemon });
  }
  return calls;
}

function extractDaemonCommandLines(record: Record<string, unknown>): string[] {
  return extractRunCommandCalls(record)
    .filter((call) => call.isDaemon)
    .map((call) => call.commandLine);
}

function matchesCommandDescription(commandLine: string, description: string): boolean {
  return (
    description.length > 0 &&
    (commandLine.startsWith(description) || description.startsWith(commandLine))
  );
}

function shortTaskId(taskId: string): string {
  const slash = taskId.lastIndexOf("/");
  return slash >= 0 ? taskId.slice(slash + 1) : taskId;
}

function extractCompletedTaskIdsFromRecord(record: Record<string, unknown>): string[] {
  if (typeof record.content !== "string") return [];
  const ids: string[] = [];
  if (record.type === "SYSTEM_MESSAGE") {
    COMPLETED_TASK_ID_PATTERN.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = COMPLETED_TASK_ID_PATTERN.exec(record.content)) !== null) {
      const id = match[1]?.trim();
      if (id) ids.push(id);
    }
  } else if (record.type === "GENERIC") {
    const match = CANCELLED_TASK_GENERIC_PATTERN.exec(record.content);
    if (match?.[1]) ids.push(match[1].trim());
  }
  return ids;
}

interface StartedBackgroundTaskRecord {
  taskId: string;
  stepIndex: number;
  description: string;
  isSchedule: boolean;
}

function extractStartedTaskRecord(
  record: Record<string, unknown>,
  stepIndex: number,
): StartedBackgroundTaskRecord | null {
  if (record.type !== "GENERIC" || typeof record.content !== "string") return null;
  const idMatch = STARTED_BG_TASK_PATTERN.exec(record.content);
  const taskId = idMatch?.[1]?.trim();
  if (!taskId) return null;
  const descMatch = TASK_DESCRIPTION_PATTERN.exec(record.content);
  const description = descMatch?.[1]?.trim() ?? "";
  return {
    taskId,
    stepIndex,
    description,
    isSchedule: SCHEDULE_DESCRIPTION_PATTERN.test(description),
  };
}

function extractStartedNonScheduleTask(
  record: Record<string, unknown>,
  stepIndex: number,
): StartedBackgroundTaskRecord | null {
  const started = extractStartedTaskRecord(record, stepIndex);
  return started && !started.isSchedule ? started : null;
}

type FileHandle = Awaited<ReturnType<typeof open>>;

async function readFileSlice(
  handle: FileHandle,
  buffer: Buffer,
  offset: number,
  length: number,
): Promise<Buffer> {
  let totalRead = 0;
  while (totalRead < length) {
    const { bytesRead } = await handle.read(
      buffer,
      totalRead,
      length - totalRead,
      offset + totalRead,
    );
    if (bytesRead === 0) break;
    totalRead += bytesRead;
  }
  return buffer.subarray(0, totalRead);
}

function recordCompletedIds(
  record: Record<string, unknown>,
  stepIndex: number,
  completedTaskSteps: Map<string, number>,
): void {
  if (record.type !== "SYSTEM_MESSAGE" && record.type !== "GENERIC") return;
  for (const id of extractCompletedTaskIdsFromRecord(record)) {
    const prev = completedTaskSteps.get(id) ?? -1;
    if (stepIndex > prev) completedTaskSteps.set(id, stepIndex);
  }
}

async function scanTranscriptGap(
  handle: FileHandle,
  fromOffset: number,
  toOffset: number,
): Promise<Map<string, number>> {
  const completedTaskSteps = new Map<string, number>();
  if (toOffset <= fromOffset) return completedTaskSteps;

  const chunkBuf = Buffer.allocUnsafe(Math.min(TAIL_BYTES, toOffset - fromOffset));
  let carry: Buffer = Buffer.alloc(0);
  let pos = fromOffset;

  const processLine = (raw: Buffer) => {
    let lineEnd = raw.length;
    if (lineEnd > 0 && raw[lineEnd - 1] === 0x0d) lineEnd -= 1;
    if (lineEnd === 0) return;
    const rawLine = raw.subarray(0, lineEnd).toString("utf8");
    if (!TASK_WORD_PATTERN.test(rawLine)) return;
    const record = parseRecord(rawLine);
    if (record === null) return;
    const stepIndex = nonNegativeFinite(record.step_index);
    if (stepIndex === null) return;
    recordCompletedIds(record, stepIndex, completedTaskSteps);
  };

  while (pos < toOffset) {
    const toRead = Math.min(chunkBuf.length, toOffset - pos);
    const slice = await readFileSlice(handle, chunkBuf, pos, toRead);
    if (slice.length === 0) break;
    pos += slice.length;

    const combined = carry.length > 0 ? Buffer.concat([carry, slice]) : slice;
    let lineStart = 0;
    while (lineStart < combined.length) {
      const nl = combined.indexOf(0x0a, lineStart);
      if (nl < 0) break;
      processLine(combined.subarray(lineStart, nl));
      lineStart = nl + 1;
    }
    carry =
      lineStart < combined.length ? Buffer.from(combined.subarray(lineStart)) : Buffer.alloc(0);
  }
  if (carry.length > 0) processLine(carry);
  return completedTaskSteps;
}

async function hasUnclassifiedPendingCompletion(
  handle: FileHandle,
  searchEndOffset: number,
  unclassified: readonly { taskId: string; completedStep: number }[],
  tailDaemonCommandLines: readonly string[],
): Promise<boolean> {
  if (unclassified.length === 0 || searchEndOffset <= 0) return false;

  const remainingTargets = new Map<string, { taskId: string; shortId: string }>();
  for (const item of unclassified) {
    remainingTargets.set(item.taskId, {
      taskId: item.taskId,
      shortId: shortTaskId(item.taskId),
    });
  }
  const awaitingDaemon: Array<{
    taskId: string;
    stepIndex: number;
    description: string;
    linesSinceStart: number;
  }> = [];

  const matchTargetKey = (taskId: string): string | null => {
    if (remainingTargets.has(taskId)) return taskId;
    const candidateShort = shortTaskId(taskId);
    for (const [key, target] of remainingTargets) {
      if (target.shortId === candidateShort) return key;
    }
    return null;
  };

  const chunkBuf = Buffer.allocUnsafe(Math.min(TAIL_BYTES, searchEndOffset));
  let carry: Buffer = Buffer.alloc(0);
  let endOffset = searchEndOffset;
  let bytesScanned = 0;

  while (
    endOffset > 0 &&
    bytesScanned < MAX_TASK_LOOKUP_BYTES &&
    (remainingTargets.size > 0 || awaitingDaemon.length > 0)
  ) {
    const chunkStart = Math.max(0, endOffset - chunkBuf.length);
    const toRead = endOffset - chunkStart;
    const slice = await readFileSlice(handle, chunkBuf, chunkStart, toRead);
    if (slice.length === 0) break;
    endOffset = chunkStart;
    bytesScanned += slice.length;

    const combined = carry.length > 0 ? Buffer.concat([slice, carry]) : slice;
    let startBound = 0;
    if (chunkStart > 0) {
      const firstNewline = combined.indexOf(0x0a);
      if (firstNewline < 0) {
        carry = Buffer.from(combined);
        continue;
      }
      carry = Buffer.from(combined.subarray(0, firstNewline));
      startBound = firstNewline + 1;
    } else {
      carry = Buffer.alloc(0);
    }

    let lineEndCursor = combined.length;
    while (lineEndCursor > startBound && (remainingTargets.size > 0 || awaitingDaemon.length > 0)) {
      const newline = combined.lastIndexOf(0x0a, lineEndCursor - 1);
      const lineStart = newline >= startBound ? newline + 1 : startBound;
      let lineEnd = lineEndCursor;
      if (lineEnd > lineStart && combined[lineEnd - 1] === 0x0d) lineEnd -= 1;
      lineEndCursor = newline >= startBound ? newline : startBound;
      if (lineEnd <= lineStart) continue;

      const rawLine = combined.subarray(lineStart, lineEnd).toString("utf8");

      if (awaitingDaemon.length > 0) {
        if (rawLine.includes("PLANNER_RESPONSE") || rawLine.includes("USER_INPUT")) {
          const record = parseRecord(rawLine);
          const stepIndex = record ? nonNegativeFinite(record.step_index) : null;
          if (record && stepIndex !== null) {
            if (record.type === "USER_INPUT") {
              if (awaitingDaemon.some((task) => stepIndex < task.stepIndex)) return true;
            } else if (record.type === "PLANNER_RESPONSE") {
              const calls = extractRunCommandCalls(record);
              for (let i = awaitingDaemon.length - 1; i >= 0; i -= 1) {
                const task = awaitingDaemon[i]!;
                if (stepIndex >= task.stepIndex) continue;
                const matched = calls.find((call) =>
                  matchesCommandDescription(call.commandLine, task.description),
                );
                if (matched) {
                  if (!matched.isDaemon) return true;
                  awaitingDaemon.splice(i, 1);
                }
              }
            }
          }
        }
        for (const task of awaitingDaemon) {
          task.linesSinceStart += 1;
          if (task.linesSinceStart > MAX_DAEMON_LOOKBACK_LINES) return true;
        }
      }

      if (remainingTargets.size > 0) {
        let maybeMatchesTarget = false;
        for (const target of remainingTargets.values()) {
          if (rawLine.includes(target.shortId)) {
            maybeMatchesTarget = true;
            break;
          }
        }
        if (!maybeMatchesTarget) continue;
        const record = parseRecord(rawLine);
        if (record === null) continue;
        const stepIndex = nonNegativeFinite(record.step_index);
        if (stepIndex === null) continue;
        const started = extractStartedTaskRecord(record, stepIndex);
        if (!started) continue;
        const key = matchTargetKey(started.taskId);
        if (!key) continue;
        remainingTargets.delete(key);
        if (started.isSchedule) continue;
        if (started.description.length === 0) return true;
        if (
          tailDaemonCommandLines.some((cmd) => matchesCommandDescription(cmd, started.description))
        ) {
          continue;
        }
        awaitingDaemon.push({
          taskId: started.taskId,
          stepIndex: started.stepIndex,
          description: started.description,
          linesSinceStart: 0,
        });
      }
    }
  }

  return awaitingDaemon.length > 0;
}

interface TailReadResult {
  tail: AntigravityTranscriptTail;
  scannedFromOffset: number;
  completeEndOffset: number;
  fileSize: number;
}

function collectUnclassifiedCompletions(
  completedTaskSteps: ReadonlyMap<string, number>,
  startedIds: ReadonlySet<string>,
  latestPlannerStep: number,
): Array<{ taskId: string; completedStep: number }> {
  const unclassified: Array<{ taskId: string; completedStep: number }> = [];
  for (const [taskId, completedStep] of completedTaskSteps) {
    if (startedIds.has(taskId)) continue;
    if (latestPlannerStep <= completedStep) {
      unclassified.push({ taskId, completedStep });
    }
  }
  return unclassified;
}

async function readTailWithHandle(
  handle: FileHandle,
  previousCursorOffset: number | null,
): Promise<TailReadResult | null> {
  const info = await handle.stat();
  if (info.size === 0) return null;
  const toRead = Math.min(info.size, TAIL_BYTES);
  const offset = info.size - toRead;
  const truncatedHead = offset > 0;
  const buffer = await readFileSlice(handle, Buffer.allocUnsafe(toRead), offset, toRead);

  let startBound = 0;
  if (truncatedHead) {
    const firstNewline = buffer.indexOf(0x0a);
    if (firstNewline < 0) return null;
    startBound = firstNewline + 1;
  }

  const lastNewline = buffer.lastIndexOf(0x0a);
  const completeEndOffset = lastNewline >= startBound ? offset + lastNewline + 1 : offset;

  let latest: AntigravityTranscriptTail | null = null;
  let latestPlanner: AntigravityPlannerTail | null = null;
  let plannerSearchDone = false;
  let scanned = 0;
  let totalScanned = 0;
  let scannedFromOffset = offset + startBound;
  const completedTaskSteps = new Map<string, number>();
  const startedTasks: StartedBackgroundTaskRecord[] = [];
  const daemonCommandLines: string[] = [];
  let latestNoBgTasksStep = -1;
  let end = buffer.length;

  while (end > startBound && totalScanned < MAX_TASK_COMPLETION_LOOKBACK_LINES) {
    const newline = buffer.lastIndexOf(0x0a, end - 1);
    const lineStart = newline >= startBound ? newline + 1 : startBound;
    let lineEnd = end;
    if (lineEnd > lineStart && buffer[lineEnd - 1] === 0x0d) {
      lineEnd -= 1;
    }
    end = newline >= startBound ? newline : startBound;

    if (lineEnd <= lineStart) continue;
    const rawLine = buffer.subarray(lineStart, lineEnd).toString("utf8");
    const record = parseRecord(rawLine);
    if (record === null) continue;
    const entry = parseAntigravityTranscriptTail(rawLine);
    if (entry === null) continue;
    totalScanned += 1;
    scannedFromOffset = offset + lineStart;

    if (entry.type === "SYSTEM_MESSAGE" || entry.type === "GENERIC") {
      recordCompletedIds(record, entry.stepIndex, completedTaskSteps);
      if (
        entry.type === "GENERIC" &&
        typeof record.content === "string" &&
        NO_BG_TASKS_GENERIC_PATTERN.test(record.content)
      ) {
        if (entry.stepIndex > latestNoBgTasksStep) latestNoBgTasksStep = entry.stepIndex;
      }
      const started = extractStartedNonScheduleTask(record, entry.stepIndex);
      if (started) startedTasks.push(started);
    } else if (entry.type === "PLANNER_RESPONSE") {
      daemonCommandLines.push(...extractDaemonCommandLines(record));
    }

    if (entry.type === "CHECKPOINT") continue;

    if (latest === null) {
      latest = entry;
      if (entry.type === "PLANNER_RESPONSE" || entry.type === "USER_INPUT") {
        plannerSearchDone = true;
      }
      continue;
    }

    if (!plannerSearchDone) {
      scanned += 1;
      if (entry.type === "PLANNER_RESPONSE") {
        latestPlanner = {
          stepIndex: entry.stepIndex,
          status: entry.status,
          hasToolCalls: entry.hasToolCalls,
        };
        plannerSearchDone = true;
      } else if (entry.type === "USER_INPUT" || scanned >= MAX_LOOKBACK_LINES) {
        plannerSearchDone = true;
      }
    }
  }

  if (latest === null) return null;

  const effectiveCursor =
    previousCursorOffset !== null && previousCursorOffset > info.size ? 0 : previousCursorOffset;
  if (effectiveCursor !== null && effectiveCursor < scannedFromOffset) {
    const gapCompleted = await scanTranscriptGap(handle, effectiveCursor, scannedFromOffset);
    for (const [id, step] of gapCompleted) {
      const prev = completedTaskSteps.get(id) ?? -1;
      if (step > prev) completedTaskSteps.set(id, step);
    }
  }

  const latestPlannerStep =
    latest.type === "PLANNER_RESPONSE" ? latest.stepIndex : (latestPlanner?.stepIndex ?? -1);
  const startedIds = new Set<string>();
  let hasPendingBackgroundTask = false;
  for (const started of startedTasks) {
    startedIds.add(started.taskId);
    if (started.stepIndex < latestNoBgTasksStep) continue;
    const isDaemonCommand = daemonCommandLines.some((cmd) =>
      matchesCommandDescription(cmd, started.description),
    );
    if (isDaemonCommand) continue;
    const completedStep = completedTaskSteps.get(started.taskId);
    // Block settlement while a non-schedule background task has not finished yet, OR finished
    // after the latest PLANNER_RESPONSE (so the model has not processed its completion yet).
    if (
      completedStep === undefined ||
      completedStep <= started.stepIndex ||
      latestPlannerStep <= completedStep
    ) {
      hasPendingBackgroundTask = true;
      break;
    }
  }
  if (!hasPendingBackgroundTask) {
    const unclassified = collectUnclassifiedCompletions(
      completedTaskSteps,
      startedIds,
      latestPlannerStep,
    );
    if (unclassified.length > 0) {
      hasPendingBackgroundTask = await hasUnclassifiedPendingCompletion(
        handle,
        scannedFromOffset,
        unclassified,
        daemonCommandLines,
      );
    }
  }
  const completedTaskIds = completedTaskSteps.size > 0 ? [...completedTaskSteps.keys()] : undefined;
  return {
    tail: {
      ...latest,
      ...(latestPlanner !== null ? { latestPlanner } : {}),
      ...(completedTaskIds ? { completedTaskIds } : {}),
      ...(hasPendingBackgroundTask ? { hasPendingBackgroundTask: true } : {}),
    },
    scannedFromOffset,
    completeEndOffset,
    fileSize: info.size,
  };
}

/**
 * Reads up to 256 KiB from the tail of an Antigravity `transcript.jsonl`, skipping `CHECKPOINT`
 * lines. When the newest record is neither `PLANNER_RESPONSE` nor `USER_INPUT`, scans back up to
 * 16 lines (stopping at `USER_INPUT`) to include `latestPlanner`. Also scans up to 64 trailing
 * lines for background task start/completion records so unresolved non-schedule background tasks
 * (such as commands that exceeded `WaitMsBeforeAsync`) prevent premature turn settlement; when a
 * completion newer than `latestPlanner` lacks an in-window start record, scans backwards (up to
 * 16 MiB) to classify whether that task was a non-schedule non-daemon command.
 */
export async function readLatestAntigravityTranscriptTail(
  filePath: string,
): Promise<AntigravityTranscriptTail | null> {
  let handle: FileHandle;
  try {
    handle = await open(filePath, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return null;
    throw error;
  }
  try {
    const result = await readTailWithHandle(handle, null);
    return result?.tail ?? null;
  } finally {
    await handle.close();
  }
}

export interface AntigravityTranscriptTailReader {
  prime: () => Promise<AntigravityTranscriptTail | null>;
  read: () => Promise<AntigravityTranscriptTail | null>;
}

/**
 * Stateful per-turn reader for `transcript.jsonl` that keeps a byte offset cursor across reads so
 * task completion notices that fall out of the 64-line / 256 KiB tail window during long tool loops
 * are still discovered and reconciled before checking `canSettle`.
 */
export function createAntigravityTranscriptTailReader(
  filePath: string,
): AntigravityTranscriptTailReader {
  let cursorOffset: number | null = null;
  let primed = false;
  let primedTail: AntigravityTranscriptTail | null = null;

  const readWithCursor = async (useCursor: boolean): Promise<AntigravityTranscriptTail | null> => {
    let handle: FileHandle;
    try {
      handle = await open(filePath, "r");
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
        cursorOffset = 0;
        return null;
      }
      throw error;
    }
    try {
      const scanFrom = useCursor ? cursorOffset : null;
      const result = await readTailWithHandle(handle, scanFrom);
      if (!result) {
        cursorOffset = 0;
        return null;
      }
      if (cursorOffset === null || result.fileSize < cursorOffset) {
        cursorOffset = result.completeEndOffset;
      } else {
        cursorOffset = Math.max(cursorOffset, result.completeEndOffset);
      }
      return result.tail;
    } finally {
      await handle.close();
    }
  };

  return {
    async prime() {
      const tail = await readWithCursor(false);
      primed = true;
      primedTail = tail;
      return tail;
    },
    async read() {
      if (primed) {
        primed = false;
        const tail = primedTail;
        primedTail = null;
        return tail;
      }
      return readWithCursor(true);
    },
  };
}

function isFinishedNoToolReply(
  tail: Pick<AntigravityTranscriptTail, "type" | "status" | "hasToolCalls">,
): boolean {
  return tail.type === "PLANNER_RESPONSE" && tail.status === "DONE" && !tail.hasToolCalls;
}

function isFreshStep(stepIndex: number, baselineStep: number | null): boolean {
  return baselineStep === null || stepIndex > baselineStep;
}

function hasFreshNoToolPlanner(
  tail: AntigravityTranscriptTail,
  baselineStep: number | null,
): boolean {
  const planner = tail.latestPlanner;
  if (!planner) return false;
  return (
    planner.status === "DONE" &&
    !planner.hasToolCalls &&
    isFreshStep(planner.stepIndex, baselineStep)
  );
}

/**
 * Detects when an Antigravity turn has completed its model reply and is only waiting on background
 * tasks (such as non-daemon schedules) while `session/prompt` remains open.
 */
export class AntigravityBackgroundWaitDetector {
  readonly #readTail: (() => Promise<AntigravityTranscriptTail | null>) | null;
  readonly #onTailRead: ((tail: AntigravityTranscriptTail) => void) | undefined;
  readonly #canSettle: () => boolean;
  readonly #onSettled: () => void;
  readonly #settleMs: number;
  readonly #fallbackMs: number;
  readonly #retryDelaysMs: readonly number[];

  #active = false;
  #settled = false;
  #sawOutput = false;
  #sawText = false;
  #sawTool = false;
  #toolAfterUsage = false;
  #usageJustArrived = false;
  #hadStepActivity = false;
  readonly #stepToolIds = new Set<string>();
  readonly #activeStepToolIds = new Set<string>();
  readonly #priorToolIds = new Set<string>();
  #pendingInteractions = 0;
  #lastUsed: number | null = null;
  #lastSize: number | null = null;
  #settleTimer: ReturnType<typeof setTimeout> | null = null;
  #fallbackTimer: ReturnType<typeof setTimeout> | null = null;
  #generation = 0;
  #baselineStep: number | null = null;
  #baseline: Promise<void> | null = null;

  constructor(options: AntigravityBackgroundWaitOptions) {
    this.#readTail = options.readTail ?? null;
    this.#onTailRead = options.onTailRead;
    this.#canSettle = options.canSettle;
    this.#onSettled = options.onSettled;
    this.#settleMs = options.settleMs ?? DEFAULT_SETTLE_MS;
    this.#fallbackMs = options.fallbackMs ?? DEFAULT_FALLBACK_MS;
    this.#retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  }

  startTurn(currentUsed: number | null = null): void {
    this.#clearTimers();
    this.#generation += 1;
    this.#active = true;
    this.#settled = false;
    this.#sawOutput = false;
    this.#sawText = false;
    this.#sawTool = false;
    this.#toolAfterUsage = false;
    this.#usageJustArrived = false;
    this.#hadStepActivity = false;
    this.#stepToolIds.clear();
    this.#activeStepToolIds.clear();
    this.#priorToolIds.clear();
    this.#lastUsed = currentUsed;
    this.#lastSize = null;
    this.#baseline = null;
    this.#refreshBaseline();
  }

  onEvent(event: AntigravityAcpEvent): void {
    if (!this.#active || this.#settled) return;

    switch (event.type) {
      case "agent.text":
      case "agent.thought": {
        if (event.text.length === 0) return;
        this.#clearTimers();
        this.#generation += 1;
        if (this.#sawTool) this.#retireStepTools();
        this.#sawOutput = true;
        if (event.type === "agent.text") this.#sawText = true;
        this.#usageJustArrived = false;
        this.#hadStepActivity = true;
        if (this.#pendingInteractions === 0) {
          this.#scheduleFallback();
        }
        return;
      }
      case "tool.call": {
        this.#clearTimers();
        this.#generation += 1;
        this.#stepToolIds.add(event.toolCallId);
        if (event.status !== "completed" && event.status !== "failed") {
          this.#activeStepToolIds.add(event.toolCallId);
        } else {
          this.#activeStepToolIds.delete(event.toolCallId);
        }
        this.#priorToolIds.delete(event.toolCallId);
        this.#sawTool = true;
        this.#hadStepActivity = true;
        if (this.#usageJustArrived && !this.#sawOutput) {
          this.#toolAfterUsage = true;
        }
        return;
      }
      case "tool.update": {
        if (this.#priorToolIds.has(event.toolCallId)) return;
        if (event.status === "pending" || event.status === "in_progress") {
          this.#clearTimers();
          this.#generation += 1;
          this.#stepToolIds.add(event.toolCallId);
          this.#activeStepToolIds.add(event.toolCallId);
          this.#sawTool = true;
          this.#hadStepActivity = true;
          return;
        }
        if (event.status === "completed" || event.status === "failed") {
          this.#activeStepToolIds.delete(event.toolCallId);
          this.#hadStepActivity = true;
        }
        return;
      }
      case "usage.context": {
        const usageChanged = this.#lastUsed === null || event.used !== this.#lastUsed;
        const sizeChanged = this.#lastSize !== null && event.size !== this.#lastSize;
        this.#lastUsed = event.used;
        this.#lastSize = event.size;

        const repeatedAfterActivity =
          !usageChanged &&
          !sizeChanged &&
          !this.#sawOutput &&
          event.used > 0 &&
          this.#hadStepActivity &&
          this.#readTail !== null;
        const hadStep =
          this.#sawOutput ||
          (usageChanged && event.used > 0 && (!sizeChanged || this.#hadStepActivity)) ||
          repeatedAfterActivity;
        if (!hadStep) return;

        if (this.#fallbackTimer) {
          clearTimeout(this.#fallbackTimer);
          this.#fallbackTimer = null;
        }

        const hadTool = this.#sawTool && !this.#toolAfterUsage;
        const hadText = this.#sawText;
        this.#sawOutput = false;
        this.#sawText = false;
        this.#retireStepTools();
        this.#usageJustArrived = true;

        if (hadTool || this.#pendingInteractions > 0) {
          if (this.#settleTimer) {
            clearTimeout(this.#settleTimer);
            this.#settleTimer = null;
          }
          return;
        }

        // Never settle on a thought-only or zero-output usage_update without transcript corroboration.
        if (!hadText && this.#readTail === null) {
          if (this.#settleTimer) {
            clearTimeout(this.#settleTimer);
            this.#settleTimer = null;
          }
          return;
        }

        this.#scheduleSettle(hadText);
        return;
      }
      default:
        return;
    }
  }

  onInteractionStart(): void {
    this.#pendingInteractions += 1;
    this.#clearTimers();
    this.#generation += 1;
  }

  onInteractionEnd(): void {
    this.#pendingInteractions = Math.max(0, this.#pendingInteractions - 1);
  }

  stop(): void {
    this.#clearTimers();
    this.#generation += 1;
    this.#active = false;
    this.#baseline = null;
  }

  #retireStepTools(): void {
    for (const id of this.#stepToolIds) {
      this.#priorToolIds.add(id);
    }
    this.#stepToolIds.clear();
    this.#activeStepToolIds.clear();
    this.#sawTool = false;
    this.#toolAfterUsage = false;
  }

  #clearTimers(): void {
    if (this.#settleTimer) {
      clearTimeout(this.#settleTimer);
      this.#settleTimer = null;
    }
    if (this.#fallbackTimer) {
      clearTimeout(this.#fallbackTimer);
      this.#fallbackTimer = null;
    }
  }

  #refreshBaseline(): void {
    if (!this.#readTail) return;
    const read = this.#readTail()
      .then((tail) => {
        if (!this.#active || this.#baseline !== read) return;
        if (tail) {
          this.#baselineStep = Math.max(this.#baselineStep ?? -1, tail.stepIndex);
          this.#onTailRead?.(tail);
        }
      })
      .catch(() => {});
    this.#baseline = read;
  }

  #scheduleSettle(hadText: boolean): void {
    if (this.#settleTimer) clearTimeout(this.#settleTimer);
    const generation = ++this.#generation;
    this.#settleTimer = setTimeout(() => {
      this.#settleTimer = null;
      void this.#confirmSettle(generation, hadText, false, 0);
    }, this.#settleMs);
    this.#settleTimer.unref?.();
  }

  #scheduleFallback(): void {
    if (this.#fallbackTimer) clearTimeout(this.#fallbackTimer);
    const generation = this.#generation;
    const hadText = this.#sawText;
    this.#fallbackTimer = setTimeout(() => {
      this.#fallbackTimer = null;
      void this.#confirmSettle(generation, hadText, true, 0);
    }, this.#fallbackMs);
    this.#fallbackTimer.unref?.();
  }

  #scheduleRetry(
    generation: number,
    hadText: boolean,
    isFallback: boolean,
    attempt: number,
  ): boolean {
    const delay = this.#retryDelaysMs[attempt];
    if (delay === undefined) return false;
    if (isFallback) {
      if (this.#fallbackTimer) clearTimeout(this.#fallbackTimer);
      this.#fallbackTimer = setTimeout(() => {
        this.#fallbackTimer = null;
        void this.#confirmSettle(generation, hadText, true, attempt + 1);
      }, delay);
      this.#fallbackTimer.unref?.();
      return true;
    }
    if (this.#settleTimer) clearTimeout(this.#settleTimer);
    this.#settleTimer = setTimeout(() => {
      this.#settleTimer = null;
      void this.#confirmSettle(generation, hadText, false, attempt + 1);
    }, delay);
    this.#settleTimer.unref?.();
    return true;
  }

  #canConfirmPreTail(generation: number): boolean {
    return (
      this.#active &&
      !this.#settled &&
      this.#generation === generation &&
      this.#pendingInteractions === 0 &&
      this.#activeStepToolIds.size === 0
    );
  }

  #canConfirmNow(generation: number): boolean {
    return this.#canConfirmPreTail(generation) && this.#canSettle();
  }

  async #confirmSettle(
    generation: number,
    hadText: boolean,
    isFallback: boolean,
    attempt: number,
  ): Promise<void> {
    if (!this.#canConfirmPreTail(generation)) return;

    if (this.#readTail) {
      if (this.#baseline) await this.#baseline;
      if (!this.#canConfirmPreTail(generation)) return;

      const tail = await this.#readTail().catch(() => null);
      if (tail) this.#onTailRead?.(tail);
      if (!this.#canConfirmNow(generation)) return;

      if (tail) {
        if (tail.hasPendingBackgroundTask) {
          // A non-schedule background task (such as a run_command that exceeded WaitMsBeforeAsync)
          // has not finished and been processed by a subsequent PLANNER_RESPONSE yet.
          return;
        }
        const fresh = isFreshStep(tail.stepIndex, this.#baselineStep);
        if (isFinishedNoToolReply(tail) && fresh) {
          this.#baselineStep = Math.max(this.#baselineStep ?? -1, tail.stepIndex);
        } else if (tail.type === "PLANNER_RESPONSE" && fresh) {
          // A fresh PLANNER_RESPONSE with tool calls or non-DONE status did not yield control.
          return;
        } else if (hasFreshNoToolPlanner(tail, this.#baselineStep)) {
          if (tail.type === "SYSTEM_MESSAGE" && attempt === 0) {
            if (this.#scheduleRetry(generation, hadText, isFallback, attempt)) {
              return;
            }
          }
          this.#baselineStep = Math.max(this.#baselineStep ?? -1, tail.stepIndex);
        } else if (
          tail.latestPlanner &&
          isFreshStep(tail.latestPlanner.stepIndex, this.#baselineStep)
        ) {
          // A fresh trailing non-planner record (such as GENERIC for a backgrounded command)
          // whose latestPlanner called tools or is not DONE did not yield control.
          return;
        } else {
          if (this.#scheduleRetry(generation, hadText, isFallback, attempt)) {
            return;
          }
          // When transcript.jsonl exists on disk, never blindly settle without confirming a fresh
          // tool-less DONE PLANNER_RESPONSE (for example while a model spends >6.9s generating a
          // large tool-call argument payload after streaming an intro sentence).
          return;
        }
      } else {
        if (this.#scheduleRetry(generation, hadText, isFallback, attempt)) {
          return;
        }
        // Without usage.context confirmation (quiet fallback), never settle when transcript is absent.
        if (isFallback || !hadText || this.#baselineStep !== null) return;
      }
    } else if (isFallback || !hadText) {
      return;
    } else if (!this.#canConfirmNow(generation)) {
      return;
    }

    this.#finishSettled();
  }

  #finishSettled(): void {
    if (!this.#active || this.#settled) return;
    this.#settled = true;
    this.#clearTimers();
    this.#generation += 1;
    this.#onSettled();
  }
}
