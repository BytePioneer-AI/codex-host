import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AntigravityBackgroundWaitDetector,
  readLatestAntigravityTranscriptTail,
  type AntigravityTranscriptTail,
} from "../src/background-wait.js";

const tempDirs: string[] = [];

async function makeTempTranscript(lines: readonly string[]): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agy-bg-wait-"));
  tempDirs.push(dir);
  const filePath = path.join(dir, "transcript.jsonl");
  await writeFile(filePath, `${lines.join("\n")}\n`, "utf8");
  return filePath;
}

describe("readLatestAntigravityTranscriptTail", () => {
  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });

  it("returns null for ENOENT and skips trailing CHECKPOINT while looking back past SYSTEM_MESSAGE/GENERIC", async () => {
    expect(
      await readLatestAntigravityTranscriptTail("/nonexistent/agy/transcript.jsonl"),
    ).toBeNull();

    const filePath = await makeTempTranscript([
      JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE" }),
      JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [] }),
      JSON.stringify({ step_index: 3, type: "GENERIC", status: "DONE" }),
      JSON.stringify({ step_index: 4, type: "SYSTEM_MESSAGE", status: "DONE" }),
      JSON.stringify({ step_index: 5, type: "CHECKPOINT", status: "DONE" }),
    ]);

    const tail = await readLatestAntigravityTranscriptTail(filePath);
    expect(tail).toEqual({
      stepIndex: 4,
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      hasToolCalls: false,
      latestPlanner: {
        stepIndex: 2,
        status: "DONE",
        hasToolCalls: false,
      },
    });
  });

  it("stops lookback at USER_INPUT so an older turn planner is not reused", async () => {
    const filePath = await makeTempTranscript([
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [] }),
      JSON.stringify({ step_index: 2, type: "USER_INPUT", status: "DONE" }),
      JSON.stringify({ step_index: 3, type: "SYSTEM_MESSAGE", status: "DONE" }),
    ]);

    const tail = await readLatestAntigravityTranscriptTail(filePath);
    expect(tail).toEqual({
      stepIndex: 3,
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      hasToolCalls: false,
    });
  });
});

describe("AntigravityBackgroundWaitDetector", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("settles once after a tool-less reply, usage.context, 300ms settle delay, and transcript confirmation", async () => {
    vi.useFakeTimers();
    let tail: AntigravityTranscriptTail | null = {
      stepIndex: 1,
      type: "USER_INPUT",
      status: "DONE",
      hasToolCalls: false,
    };
    const onSettled = vi.fn();
    const detector = new AntigravityBackgroundWaitDetector({
      readTail: async () => tail,
      canSettle: () => true,
      onSettled,
    });

    detector.startTurn(0);
    await vi.advanceTimersByTimeAsync(0);

    detector.onEvent({ type: "agent.text", text: "Timer scheduled." });
    tail = {
      stepIndex: 2,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      hasToolCalls: false,
    };
    detector.onEvent({ type: "usage.context", used: 1_200, size: 1_000_000 });

    await vi.advanceTimersByTimeAsync(299);
    expect(onSettled).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(onSettled).toHaveBeenCalledTimes(1);

    // Subsequent events in the same settled turn do not re-trigger onSettled.
    detector.onEvent({ type: "agent.text", text: "extra" });
    detector.onEvent({ type: "usage.context", used: 1_300, size: 1_000_000 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it("handles agy 1.5.18+ wire order where usage.context arrives before tool.call", async () => {
    vi.useFakeTimers();
    let tail: AntigravityTranscriptTail | null = {
      stepIndex: 1,
      type: "USER_INPUT",
      status: "DONE",
      hasToolCalls: false,
    };
    const onSettled = vi.fn();
    const detector = new AntigravityBackgroundWaitDetector({
      readTail: async () => tail,
      canSettle: () => true,
      onSettled,
    });

    detector.startTurn(0);
    await vi.advanceTimersByTimeAsync(0);

    // Step 1: thought -> usage.context -> tool.call -> tool.update(completed).
    detector.onEvent({ type: "agent.thought", text: "Scheduling timer..." });
    detector.onEvent({ type: "usage.context", used: 1_000, size: 1_000_000 });
    await vi.advanceTimersByTimeAsync(50);

    detector.onEvent({
      type: "tool.call",
      toolCallId: "tc-schedule",
      name: "schedule",
      status: "in_progress",
    });
    detector.onEvent({
      type: "tool.update",
      toolCallId: "tc-schedule",
      status: "completed",
    });

    await vi.advanceTimersByTimeAsync(5_000);
    expect(onSettled).not.toHaveBeenCalled();

    // Step 2: tool-less final reply -> usage.context -> settles after 300ms.
    detector.onEvent({ type: "agent.text", text: "All set." });
    // Late update for retired step-1 tool must be ignored.
    detector.onEvent({
      type: "tool.update",
      toolCallId: "tc-schedule",
      status: "in_progress",
    });
    tail = {
      stepIndex: 3,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      hasToolCalls: false,
    };
    detector.onEvent({ type: "usage.context", used: 1_400, size: 1_000_000 });

    await vi.advanceTimersByTimeAsync(300);
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it("never triggers on zero-output usage.context (reconnect or pre-step token report)", async () => {
    vi.useFakeTimers();
    const onSettledNoTail = vi.fn();
    const detectorNoTail = new AntigravityBackgroundWaitDetector({
      canSettle: () => true,
      onSettled: onSettledNoTail,
    });
    detectorNoTail.startTurn(0);
    detectorNoTail.onEvent({ type: "usage.context", used: 2_500, size: 1_000_000 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onSettledNoTail).not.toHaveBeenCalled();

    const onSettledWithTail = vi.fn();
    const detectorWithTail = new AntigravityBackgroundWaitDetector({
      readTail: async () => ({
        stepIndex: 4,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        hasToolCalls: false,
      }),
      canSettle: () => true,
      onSettled: onSettledWithTail,
    });
    detectorWithTail.startTurn(0);
    await vi.advanceTimersByTimeAsync(0);
    detectorWithTail.onEvent({ type: "usage.context", used: 2_500, size: 1_000_000 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onSettledWithTail).not.toHaveBeenCalled();
  });

  it("does not trigger while canSettle() is false or an interaction is open", async () => {
    vi.useFakeTimers();
    let allowSettle = false;
    const onSettled = vi.fn();
    const detector = new AntigravityBackgroundWaitDetector({
      canSettle: () => allowSettle,
      onSettled,
    });

    detector.startTurn(0);
    detector.onEvent({ type: "agent.text", text: "Reply without blocking schedule." });
    detector.onEvent({ type: "usage.context", used: 900, size: 1_000_000 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onSettled).not.toHaveBeenCalled();

    allowSettle = true;
    detector.startTurn(900);
    detector.onInteractionStart();
    detector.onEvent({ type: "agent.text", text: "Need approval." });
    detector.onEvent({ type: "usage.context", used: 1_100, size: 1_000_000 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onSettled).not.toHaveBeenCalled();

    detector.onInteractionEnd();
    detector.onEvent({ type: "agent.text", text: "Proceeding." });
    detector.onEvent({ type: "usage.context", used: 1_200, size: 1_000_000 });
    await vi.advanceTimersByTimeAsync(300);
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it("retries with bounded backoff when transcript.jsonl flushes late and accepts trailing SYSTEM_MESSAGE lookback", async () => {
    vi.useFakeTimers();
    let reads = 0;
    const onSettled = vi.fn();
    const detector = new AntigravityBackgroundWaitDetector({
      readTail: async () => {
        reads += 1;
        if (reads <= 1) {
          return { stepIndex: 1, type: "USER_INPUT", status: "DONE", hasToolCalls: false };
        }
        if (reads <= 3) {
          return { stepIndex: 2, type: "GENERIC", status: "DONE", hasToolCalls: false };
        }
        return {
          stepIndex: 4,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          hasToolCalls: false,
          latestPlanner: {
            stepIndex: 3,
            status: "DONE",
            hasToolCalls: false,
          },
        };
      },
      canSettle: () => true,
      onSettled,
    });

    detector.startTurn(0);
    await vi.advanceTimersByTimeAsync(0);

    detector.onEvent({ type: "agent.text", text: "Done." });
    detector.onEvent({ type: "usage.context", used: 1_500, size: 1_000_000 });

    // Initial 300ms settle check sees GENERIC (read #2) -> schedules 200ms retry.
    await vi.advanceTimersByTimeAsync(300);
    expect(onSettled).not.toHaveBeenCalled();

    // First retry (+200ms) sees GENERIC (read #3) -> schedules 400ms retry.
    await vi.advanceTimersByTimeAsync(200);
    expect(onSettled).not.toHaveBeenCalled();

    // Second retry (+400ms) sees SYSTEM_MESSAGE with fresh DONE latestPlanner (read #4) -> settles.
    await vi.advanceTimersByTimeAsync(400);
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it("confirms via 1500ms fallback when usage.context is omitted", async () => {
    vi.useFakeTimers();
    let tail: AntigravityTranscriptTail | null = {
      stepIndex: 1,
      type: "USER_INPUT",
      status: "DONE",
      hasToolCalls: false,
    };
    const onSettled = vi.fn();
    const detector = new AntigravityBackgroundWaitDetector({
      readTail: async () => tail,
      canSettle: () => true,
      onSettled,
    });

    detector.startTurn(0);
    await vi.advanceTimersByTimeAsync(0);

    detector.onEvent({ type: "agent.text", text: "Waiting on timer..." });
    tail = {
      stepIndex: 2,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      hasToolCalls: false,
    };

    await vi.advanceTimersByTimeAsync(1_499);
    expect(onSettled).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it("prevents in-flight readTail from calling onSettled after stop()", async () => {
    vi.useFakeTimers();
    let resolveTail!: (value: AntigravityTranscriptTail | null) => void;
    let firstRead = true;
    const onSettled = vi.fn();
    const detector = new AntigravityBackgroundWaitDetector({
      readTail: () => {
        if (firstRead) {
          firstRead = false;
          return Promise.resolve({
            stepIndex: 1,
            type: "USER_INPUT",
            status: "DONE",
            hasToolCalls: false,
          });
        }
        return new Promise((resolve) => {
          resolveTail = resolve;
        });
      },
      canSettle: () => true,
      onSettled,
    });

    detector.startTurn(0);
    await vi.advanceTimersByTimeAsync(0);

    detector.onEvent({ type: "agent.text", text: "Reply." });
    detector.onEvent({ type: "usage.context", used: 1_000, size: 1_000_000 });
    await vi.advanceTimersByTimeAsync(300);

    detector.stop();
    resolveTail({
      stepIndex: 2,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      hasToolCalls: false,
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onSettled).not.toHaveBeenCalled();
  });

  it("does not settle on thought-only output when retries exhaust or readTail is absent", async () => {
    vi.useFakeTimers();
    const onSettledNoTail = vi.fn();
    const detectorNoTail = new AntigravityBackgroundWaitDetector({
      canSettle: () => true,
      onSettled: onSettledNoTail,
      settleMs: 50,
      fallbackMs: 100,
      retryDelaysMs: [20, 30],
    });
    detectorNoTail.startTurn(0);
    detectorNoTail.onEvent({ type: "agent.thought", text: "Thinking through the plan..." });
    await vi.advanceTimersByTimeAsync(500);
    expect(onSettledNoTail).not.toHaveBeenCalled();

    detectorNoTail.onEvent({ type: "usage.context", used: 1_200, size: 1_000_000 });
    await vi.advanceTimersByTimeAsync(500);
    expect(onSettledNoTail).not.toHaveBeenCalled();

    // With readTail returning only stale/non-planner records, thought-only must not settle after retries exhaust.
    const onSettledStale = vi.fn();
    let reads = 0;
    const detectorStale = new AntigravityBackgroundWaitDetector({
      readTail: async () => {
        reads += 1;
        return {
          stepIndex: 1,
          type: "USER_INPUT",
          status: "DONE",
          hasToolCalls: false,
        };
      },
      canSettle: () => true,
      onSettled: onSettledStale,
      settleMs: 50,
      fallbackMs: 100,
      retryDelaysMs: [20, 30],
    });
    detectorStale.startTurn(0);
    await vi.advanceTimersByTimeAsync(0);
    detectorStale.onEvent({ type: "agent.thought", text: "Still thinking..." });
    await vi.advanceTimersByTimeAsync(500);
    expect(onSettledStale).not.toHaveBeenCalled();
    expect(reads).toBe(4); // baseline + initial check + 2 retries

    detectorStale.onEvent({ type: "usage.context", used: 1_500, size: 1_000_000 });
    await vi.advanceTimersByTimeAsync(500);
    expect(onSettledStale).not.toHaveBeenCalled();

    // When readTail returns null, thought-only must also not settle after retries exhaust.
    const onSettledNull = vi.fn();
    const detectorNull = new AntigravityBackgroundWaitDetector({
      readTail: async () => null,
      canSettle: () => true,
      onSettled: onSettledNull,
      settleMs: 50,
      fallbackMs: 100,
      retryDelaysMs: [20, 30],
    });
    detectorNull.startTurn(0);
    await vi.advanceTimersByTimeAsync(0);
    detectorNull.onEvent({ type: "agent.thought", text: "Waiting on transcript..." });
    await vi.advanceTimersByTimeAsync(500);
    expect(onSettledNull).not.toHaveBeenCalled();

    // Thought-only DOES still settle once readTail confirms a fresh DONE no-tool PLANNER_RESPONSE.
    const onSettledConfirmed = vi.fn();
    let tail: AntigravityTranscriptTail = {
      stepIndex: 1,
      type: "USER_INPUT",
      status: "DONE",
      hasToolCalls: false,
    };
    const detectorConfirmed = new AntigravityBackgroundWaitDetector({
      readTail: async () => tail,
      canSettle: () => true,
      onSettled: onSettledConfirmed,
      settleMs: 50,
      fallbackMs: 100,
      retryDelaysMs: [20, 30],
    });
    detectorConfirmed.startTurn(0);
    await vi.advanceTimersByTimeAsync(0);
    detectorConfirmed.onEvent({ type: "agent.thought", text: "Done silently." });
    tail = {
      stepIndex: 2,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      hasToolCalls: false,
    };
    await vi.advanceTimersByTimeAsync(100);
    expect(onSettledConfirmed).toHaveBeenCalledTimes(1);
  });
});
