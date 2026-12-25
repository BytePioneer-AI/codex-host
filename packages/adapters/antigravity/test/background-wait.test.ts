import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AntigravityBackgroundWaitDetector,
  createAntigravityTranscriptTailReader,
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

  it("never settles during quiet fallback after intro text while a large tool call is still generating", async () => {
    vi.useFakeTimers();
    const onSettled = vi.fn();
    const detector = new AntigravityBackgroundWaitDetector({
      readTail: async () => ({
        stepIndex: 10,
        type: "USER_INPUT",
        status: "DONE",
        hasToolCalls: false,
      }),
      canSettle: () => true,
      onSettled,
    });

    detector.startTurn(0);
    await vi.advanceTimersByTimeAsync(0);

    // Model streams an intro sentence, then spends >10s generating a large run_command payload
    // without emitting usage.context or tool.call yet.
    detector.onEvent({ type: "agent.text", text: "Checking PR status and running cleanup..." });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(onSettled).not.toHaveBeenCalled();

    // Also must not settle on quiet fallback when transcript is absent.
    const onSettledNull = vi.fn();
    const detectorNull = new AntigravityBackgroundWaitDetector({
      readTail: async () => null,
      canSettle: () => true,
      onSettled: onSettledNull,
    });
    detectorNull.startTurn(0);
    await vi.advanceTimersByTimeAsync(0);
    detectorNull.onEvent({ type: "agent.text", text: "Starting long tool..." });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(onSettledNull).not.toHaveBeenCalled();
  });

  it("aborts immediately when a trailing GENERIC record has a fresh tool-calling latestPlanner", async () => {
    vi.useFakeTimers();
    let reads = 0;
    const onSettled = vi.fn();
    const detector = new AntigravityBackgroundWaitDetector({
      readTail: async () => {
        reads += 1;
        if (reads === 1) {
          return { stepIndex: 10, type: "USER_INPUT", status: "DONE", hasToolCalls: false };
        }
        return {
          stepIndex: 12,
          type: "GENERIC",
          status: "RUNNING",
          hasToolCalls: false,
          latestPlanner: {
            stepIndex: 11,
            status: "DONE",
            hasToolCalls: true,
          },
        };
      },
      canSettle: () => true,
      onSettled,
    });

    detector.startTurn(0);
    await vi.advanceTimersByTimeAsync(0);

    detector.onEvent({ type: "agent.text", text: "Running command in background..." });
    detector.onEvent({ type: "usage.context", used: 2_000, size: 1_000_000 });
    await vi.advanceTimersByTimeAsync(15_000);

    expect(onSettled).not.toHaveBeenCalled();
    expect(reads).toBe(2); // baseline + single check, aborted without retrying
  });

  it("does not blindly settle after usage.context when an existing transcript never confirms a fresh no-tool reply", async () => {
    vi.useFakeTimers();
    const onSettled = vi.fn();
    const detector = new AntigravityBackgroundWaitDetector({
      readTail: async () => ({
        stepIndex: 10,
        type: "USER_INPUT",
        status: "DONE",
        hasToolCalls: false,
      }),
      canSettle: () => true,
      onSettled,
    });

    detector.startTurn(0);
    await vi.advanceTimersByTimeAsync(0);

    detector.onEvent({ type: "agent.text", text: "Intro before slow tool..." });
    detector.onEvent({ type: "usage.context", used: 2_200, size: 1_000_000 });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(onSettled).not.toHaveBeenCalled();
  });

  it("extracts completedTaskIds from trailing SYSTEM_MESSAGE entries and notifies onTailRead before canSettle", async () => {
    const filePath = await makeTempTranscript([
      JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE" }),
      JSON.stringify({
        step_index: 2,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: 'Task id "sess-1/task-55" finished with result:\nCommand exited with code 0.',
      }),
      JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [] }),
    ]);

    const tail = await readLatestAntigravityTranscriptTail(filePath);
    expect(tail).toEqual({
      stepIndex: 3,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      hasToolCalls: false,
      completedTaskIds: ["sess-1/task-55"],
    });

    vi.useFakeTimers();
    const activeCommands = new Set(["sess-1/task-55"]);
    const onSettled = vi.fn();
    let readCount = 0;
    const detector = new AntigravityBackgroundWaitDetector({
      readTail: async () => {
        readCount += 1;
        if (readCount === 1) {
          return { stepIndex: 1, type: "USER_INPUT", status: "DONE", hasToolCalls: false };
        }
        return tail;
      },
      onTailRead: (observed) => {
        for (const id of observed.completedTaskIds ?? []) activeCommands.delete(id);
      },
      canSettle: () => activeCommands.size === 0,
      onSettled,
    });

    detector.startTurn(0);
    await vi.advanceTimersByTimeAsync(0);
    detector.onEvent({ type: "agent.text", text: "Command done, waiting on timer." });
    detector.onEvent({ type: "usage.context", used: 1_800, size: 1_000_000 });
    await vi.advanceTimersByTimeAsync(300);
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it("blocks settlement when transcript shows an unresolved non-schedule background task until a post-completion reply lands", async () => {
    const fileStep7 = await makeTempTranscript([
      JSON.stringify({
        step_index: 5,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { name: "run_command", args: { CommandLine: '"sleep 12 && echo BG_CMD_DONE_999"' } },
        ],
      }),
      JSON.stringify({
        step_index: 6,
        type: "GENERIC",
        status: "RUNNING",
        content:
          "Tool is running as a background task with task id: sess-1/task-6\nTask Description: sleep 12 && echo BG_CMD_DONE_999",
      }),
      JSON.stringify({ step_index: 7, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [] }),
    ]);

    const tailStep7 = await readLatestAntigravityTranscriptTail(fileStep7);
    expect(tailStep7).toMatchObject({
      stepIndex: 7,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      hasToolCalls: false,
      hasPendingBackgroundTask: true,
    });

    const fileStep9 = await makeTempTranscript([
      JSON.stringify({
        step_index: 5,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { name: "run_command", args: { CommandLine: '"sleep 12 && echo BG_CMD_DONE_999"' } },
        ],
      }),
      JSON.stringify({
        step_index: 6,
        type: "GENERIC",
        status: "RUNNING",
        content:
          "Tool is running as a background task with task id: sess-1/task-6\nTask Description: sleep 12 && echo BG_CMD_DONE_999",
      }),
      JSON.stringify({ step_index: 7, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [] }),
      JSON.stringify({
        step_index: 8,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: 'Task id "sess-1/task-6" finished with result:\nBG_CMD_DONE_999',
      }),
      JSON.stringify({ step_index: 9, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [] }),
    ]);

    const tailStep9 = await readLatestAntigravityTranscriptTail(fileStep9);
    expect(tailStep9).toMatchObject({
      stepIndex: 9,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      hasToolCalls: false,
      completedTaskIds: ["sess-1/task-6"],
    });
    expect(tailStep9?.hasPendingBackgroundTask).toBeUndefined();

    // Daemon run_command and schedule tasks do NOT set hasPendingBackgroundTask.
    const fileDaemonAndSchedule = await makeTempTranscript([
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { name: "run_command", args: { CommandLine: '"npm run dev"', IsDaemon: "true" } },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        type: "GENERIC",
        status: "RUNNING",
        content:
          "Tool is running as a background task with task id: sess-1/task-2\nTask Description: npm run dev",
      }),
      JSON.stringify({
        step_index: 3,
        type: "GENERIC",
        status: "RUNNING",
        content:
          "Tool is running as a background task with task id: sess-1/task-3\nTask Description: Timer: 90s, Prompt: ping",
      }),
      JSON.stringify({ step_index: 4, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [] }),
    ]);
    const tailDaemon = await readLatestAntigravityTranscriptTail(fileDaemonAndSchedule);
    expect(tailDaemon?.hasPendingBackgroundTask).toBeUndefined();

    // Detector refuses to settle at Step 7 and settles cleanly once Step 9 lands.
    vi.useFakeTimers();
    let currentTail: AntigravityTranscriptTail | null = {
      stepIndex: 4,
      type: "USER_INPUT",
      status: "DONE",
      hasToolCalls: false,
    };
    const onSettled = vi.fn();
    const detector = new AntigravityBackgroundWaitDetector({
      readTail: async () => currentTail,
      canSettle: () => true,
      onSettled,
    });
    detector.startTurn(0);
    await vi.advanceTimersByTimeAsync(0);

    currentTail = tailStep7;
    detector.onEvent({ type: "agent.text", text: "Command moved to background, waiting..." });
    detector.onEvent({ type: "usage.context", used: 1_500, size: 1_000_000 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onSettled).not.toHaveBeenCalled();

    currentTail = tailStep9;
    detector.onEvent({ type: "agent.text", text: "FINAL_AFTER_CMD_999" });
    detector.onEvent({ type: "usage.context", used: 1_900, size: 1_000_000 });
    await vi.advanceTimersByTimeAsync(300);
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it("reconciles completedTaskIds that fell out of the 64-line and 256 KiB tail window during long tool loops", async () => {
    const filePath = await makeTempTranscript([
      JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE" }),
    ]);
    const reader = createAntigravityTranscriptTailReader(filePath);
    const primed = await reader.prime();
    expect(primed?.stepIndex).toBe(1);
    expect(await reader.read()).toEqual(primed);

    // Append background command start + completion followed by 70 steps exceeding 256 KiB.
    const filler = "x".repeat(4_500);
    const lines = [
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "run_command", args: { CommandLine: '"sleep 5 && echo ok"' } }],
      }),
      JSON.stringify({
        step_index: 3,
        type: "GENERIC",
        status: "RUNNING",
        content:
          "Tool is running as a background task with task id: sess-1/task-old\nTask Description: sleep 5 && echo ok",
      }),
      JSON.stringify({
        step_index: 4,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: 'Task id "sess-1/task-old" finished with result:\nCommand exited with code 0.',
      }),
    ];
    for (let step = 5; step <= 74; step += 1) {
      lines.push(
        JSON.stringify({
          step_index: step,
          type: "GENERIC",
          status: "DONE",
          content: filler,
        }),
      );
    }
    lines.push(
      JSON.stringify({ step_index: 75, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [] }),
    );
    const existing = await import("node:fs/promises");
    await existing.appendFile(filePath, `${lines.join("\n")}\n`, "utf8");

    // Stateless tail read misses task-old because it fell outside both 64 lines and 256 KiB.
    const statelessTail = await readLatestAntigravityTranscriptTail(filePath);
    expect(statelessTail?.completedTaskIds).toBeUndefined();

    // Stateful reader catches task-old across the gap so onTailRead clears it and canSettle passes.
    const readerTail = await reader.read();
    expect(readerTail).toMatchObject({
      stepIndex: 75,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      hasToolCalls: false,
      completedTaskIds: ["sess-1/task-old"],
    });
    expect(readerTail?.hasPendingBackgroundTask).toBeUndefined();
  });

  it("blocks settlement when a completion is in the tail window and its non-daemon start fell outside the 64-line and 256 KiB window", async () => {
    const filler = "y".repeat(4_500);
    const nonDaemonLines = [
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "run_command", args: { CommandLine: '"sleep 12 && echo late"' } }],
      }),
      JSON.stringify({
        step_index: 3,
        type: "GENERIC",
        status: "RUNNING",
        content:
          "Tool is running as a background task with task id: sess-1/task-late\nTask Description: sleep 12 && echo late",
      }),
    ];
    for (let step = 4; step <= 70; step += 1) {
      nonDaemonLines.push(
        JSON.stringify({
          step_index: step,
          type: "GENERIC",
          status: "DONE",
          content: filler,
        }),
      );
    }
    nonDaemonLines.push(
      JSON.stringify({ step_index: 71, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [] }),
      JSON.stringify({
        step_index: 72,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: 'Task id "sess-1/task-late" finished with result:\nCommand exited with code 0.',
      }),
    );
    const nonDaemonFile = await makeTempTranscript(nonDaemonLines);
    const nonDaemonTail = await readLatestAntigravityTranscriptTail(nonDaemonFile);
    expect(nonDaemonTail).toMatchObject({
      stepIndex: 72,
      type: "SYSTEM_MESSAGE",
      completedTaskIds: ["sess-1/task-late"],
      hasPendingBackgroundTask: true,
    });

    // Daemon command and schedule starts outside the window do NOT trigger hasPendingBackgroundTask.
    const daemonLines = [
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { name: "run_command", args: { CommandLine: '"npm run dev"', IsDaemon: "true" } },
        ],
      }),
      JSON.stringify({
        step_index: 3,
        type: "GENERIC",
        status: "RUNNING",
        content:
          "Tool is running as a background task with task id: sess-1/task-daemon\nTask Description: npm run dev",
      }),
      JSON.stringify({
        step_index: 4,
        type: "GENERIC",
        status: "RUNNING",
        content:
          "Tool is running as a background task with task id: sess-1/task-timer\nTask Description: Timer: 90s, Prompt: ping",
      }),
    ];
    for (let step = 5; step <= 70; step += 1) {
      daemonLines.push(
        JSON.stringify({
          step_index: step,
          type: "GENERIC",
          status: "DONE",
          content: filler,
        }),
      );
    }
    daemonLines.push(
      JSON.stringify({ step_index: 71, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [] }),
      JSON.stringify({
        step_index: 72,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: 'Task id "sess-1/task-daemon" finished with result:\nStopped.',
      }),
      JSON.stringify({
        step_index: 73,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: 'Task id "sess-1/task-timer" finished with result:\nTimer fired.',
      }),
    );
    const daemonFile = await makeTempTranscript(daemonLines);
    const daemonTail = await readLatestAntigravityTranscriptTail(daemonFile);
    expect(daemonTail?.completedTaskIds).toEqual(
      expect.arrayContaining(["sess-1/task-daemon", "sess-1/task-timer"]),
    );
    expect(daemonTail?.hasPendingBackgroundTask).toBeUndefined();
  });

  it("checks pending status across a gap when completion fell outside the tail without a newer planner", async () => {
    const filePath = await makeTempTranscript([
      JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE" }),
    ]);
    const reader = createAntigravityTranscriptTailReader(filePath);
    await reader.prime();
    await reader.read();

    // Non-daemon task finishes after step 4 planner, then >64 GENERIC lines push step 5 out.
    const lines = [
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "run_command", args: { CommandLine: '"sleep 5 && echo gap"' } }],
      }),
      JSON.stringify({
        step_index: 3,
        type: "GENERIC",
        status: "RUNNING",
        content:
          "Tool is running as a background task with task id: sess-1/task-gap\nTask Description: sleep 5 && echo gap",
      }),
      JSON.stringify({ step_index: 4, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [] }),
      JSON.stringify({
        step_index: 5,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: 'Task id "sess-1/task-gap" finished with result:\nok',
      }),
    ];
    for (let step = 6; step <= 70; step += 1) {
      lines.push(JSON.stringify({ step_index: step, type: "GENERIC", status: "DONE" }));
    }
    const fs = await import("node:fs/promises");
    await fs.appendFile(filePath, `${lines.join("\n")}\n`, "utf8");

    const tail = await reader.read();
    expect(tail?.completedTaskIds).toContain("sess-1/task-gap");
    expect(tail?.hasPendingBackgroundTask).toBe(true);
  });
});
