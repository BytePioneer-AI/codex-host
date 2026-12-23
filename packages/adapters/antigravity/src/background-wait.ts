import { open } from "node:fs/promises";

import type { AntigravityAcpEvent } from "./acp-types.js";

const TAIL_BYTES = 256 * 1024;
const MAX_LOOKBACK_LINES = 16;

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
}

export interface AntigravityBackgroundWaitOptions {
  readTail?: (() => Promise<AntigravityTranscriptTail | null>) | null;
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

/**
 * Reads up to 256 KiB from the tail of an Antigravity `transcript.jsonl`, skipping `CHECKPOINT`
 * lines. When the newest record is neither `PLANNER_RESPONSE` nor `USER_INPUT`, scans back up to
 * 16 lines (stopping at `USER_INPUT`) to include `latestPlanner`.
 */
export async function readLatestAntigravityTranscriptTail(
  filePath: string,
): Promise<AntigravityTranscriptTail | null> {
  let handle;
  try {
    handle = await open(filePath, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return null;
    throw error;
  }

  let buffer: Buffer;
  let truncatedHead = false;
  try {
    const info = await handle.stat();
    if (info.size === 0) return null;
    const toRead = Math.min(info.size, TAIL_BYTES);
    const offset = info.size - toRead;
    truncatedHead = offset > 0;
    buffer = Buffer.allocUnsafe(toRead);
    let totalRead = 0;
    while (totalRead < toRead) {
      const { bytesRead } = await handle.read(
        buffer,
        totalRead,
        toRead - totalRead,
        offset + totalRead,
      );
      if (bytesRead === 0) break;
      totalRead += bytesRead;
    }
    buffer = buffer.subarray(0, totalRead);
  } finally {
    await handle.close();
  }

  let startBound = 0;
  if (truncatedHead) {
    const firstNewline = buffer.indexOf(0x0a);
    if (firstNewline < 0) return null;
    startBound = firstNewline + 1;
  }

  let latest: AntigravityTranscriptTail | null = null;
  let latestPlanner: AntigravityPlannerTail | null = null;
  let scanned = 0;
  let end = buffer.length;

  while (end > startBound) {
    const newline = buffer.lastIndexOf(0x0a, end - 1);
    const lineStart = newline >= startBound ? newline + 1 : startBound;
    let lineEnd = end;
    if (lineEnd > lineStart && buffer[lineEnd - 1] === 0x0d) {
      lineEnd -= 1;
    }
    end = newline >= startBound ? newline : startBound;

    if (lineEnd <= lineStart) continue;
    const entry = parseAntigravityTranscriptTail(
      buffer.subarray(lineStart, lineEnd).toString("utf8"),
    );
    if (entry === null || entry.type === "CHECKPOINT") continue;

    if (latest === null) {
      latest = entry;
      if (entry.type === "PLANNER_RESPONSE" || entry.type === "USER_INPUT") break;
      continue;
    }

    scanned += 1;
    if (entry.type === "PLANNER_RESPONSE") {
      latestPlanner = {
        stepIndex: entry.stepIndex,
        status: entry.status,
        hasToolCalls: entry.hasToolCalls,
      };
      break;
    }
    if (entry.type === "USER_INPUT" || scanned >= MAX_LOOKBACK_LINES) break;
  }

  if (latest === null) return null;
  return latestPlanner !== null ? { ...latest, latestPlanner } : latest;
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

  #canConfirmNow(generation: number): boolean {
    return (
      this.#active &&
      !this.#settled &&
      this.#generation === generation &&
      this.#pendingInteractions === 0 &&
      this.#activeStepToolIds.size === 0 &&
      this.#canSettle()
    );
  }

  async #confirmSettle(
    generation: number,
    hadText: boolean,
    isFallback: boolean,
    attempt: number,
  ): Promise<void> {
    if (!this.#canConfirmNow(generation)) return;

    if (this.#readTail) {
      if (this.#baseline) await this.#baseline;
      if (!this.#canConfirmNow(generation)) return;

      const tail = await this.#readTail().catch(() => null);
      if (!this.#canConfirmNow(generation)) return;

      if (tail) {
        const fresh = isFreshStep(tail.stepIndex, this.#baselineStep);
        if (isFinishedNoToolReply(tail) && fresh) {
          this.#baselineStep = Math.max(this.#baselineStep ?? -1, tail.stepIndex);
        } else if (tail.type === "PLANNER_RESPONSE" && fresh) {
          // A fresh PLANNER_RESPONSE with tool calls or non-DONE status did not yield control.
          return;
        } else if (hasFreshNoToolPlanner(tail, this.#baselineStep)) {
          this.#baselineStep = Math.max(this.#baselineStep ?? -1, tail.stepIndex);
        } else {
          if (this.#scheduleRetry(generation, hadText, isFallback, attempt)) {
            return;
          }
          if (!hadText) return;
        }
      } else {
        if (this.#scheduleRetry(generation, hadText, isFallback, attempt)) {
          return;
        }
        if (!hadText) return;
      }
    } else if (!hadText) {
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
