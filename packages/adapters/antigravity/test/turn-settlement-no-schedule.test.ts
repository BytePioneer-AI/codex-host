import { describe, expect, it, vi } from "vitest";

import { TurnSettlement } from "../src/turn-settlement.js";
import type { TranscriptSnapshot } from "../src/transcript-ledger.js";

describe("TurnSettlement transcriptConfirmed signaling (non-schedule hang recovery)", () => {
  it("passes transcriptConfirmed=true when transcript confirms DONE planner response without tool calls", async () => {
    const canSettle = vi.fn((transcriptConfirmed: boolean) => transcriptConfirmed);
    const onSettled = vi.fn();

    const baseline: TranscriptSnapshot = {
      latest: { stepIndex: 0, type: "USER_INPUT", status: "DONE", hasToolCalls: false },
      planner: undefined,
      completedTaskIds: [],
      pending: false,
      incomplete: false,
    };
    const doneSnapshot: TranscriptSnapshot = {
      latest: { stepIndex: 1, type: "PLANNER_RESPONSE", status: "DONE", hasToolCalls: false },
      planner: { stepIndex: 1, type: "PLANNER_RESPONSE", status: "DONE", hasToolCalls: false },
      completedTaskIds: [],
      pending: false,
      incomplete: false,
    };

    const settlement = new TurnSettlement({
      sync: async () => doneSnapshot,
      reconcile: vi.fn(),
      canSettle,
      onSettled,
      settleMs: 10,
      fallbackMs: 25,
      retryDelaysMs: [10],
    });

    settlement.startTurn(Promise.resolve(baseline));
    settlement.onEvent({ type: "agent.text", text: "Ready to move on to Milestone 2?" });
    settlement.onEvent({ type: "usage.context", used: 1000, size: 100_000 });

    await vi.waitFor(() => expect(onSettled).toHaveBeenCalledTimes(1));
    expect(canSettle).toHaveBeenCalledWith(true);
  });

  it("passes transcriptConfirmed=false when transcript file is absent so non-schedule turns do not prematurely settle", async () => {
    const canSettle = vi.fn((transcriptConfirmed: boolean) => transcriptConfirmed);
    const onSettled = vi.fn();

    const settlement = new TurnSettlement({
      sync: async () => null,
      reconcile: vi.fn(),
      canSettle,
      onSettled,
      settleMs: 10,
      fallbackMs: 25,
      retryDelaysMs: [10],
    });

    settlement.startTurn(Promise.resolve(null));
    settlement.onEvent({ type: "agent.text", text: "Streaming without transcript..." });
    settlement.onEvent({ type: "usage.context", used: 1000, size: 100_000 });

    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(canSettle).toHaveBeenCalledWith(false);
    expect(onSettled).not.toHaveBeenCalled();
  });

  it("does not prematurely settle during multi-step tool calls and settles once the final DONE step has no tool calls", async () => {
    const canSettle = vi.fn((transcriptConfirmed: boolean) => transcriptConfirmed);
    const onSettled = vi.fn();

    const baseline: TranscriptSnapshot = {
      latest: { stepIndex: 0, type: "USER_INPUT", status: "DONE", hasToolCalls: false },
      planner: undefined,
      completedTaskIds: [],
      pending: false,
      incomplete: false,
    };
    let currentSnapshot: TranscriptSnapshot = {
      latest: { stepIndex: 1, type: "PLANNER_RESPONSE", status: "DONE", hasToolCalls: true },
      planner: { stepIndex: 1, type: "PLANNER_RESPONSE", status: "DONE", hasToolCalls: true },
      completedTaskIds: [],
      pending: false,
      incomplete: false,
    };

    const settlement = new TurnSettlement({
      sync: async () => currentSnapshot,
      reconcile: vi.fn(),
      canSettle,
      onSettled,
      settleMs: 10,
      fallbackMs: 25,
      retryDelaysMs: [10],
    });

    settlement.startTurn(Promise.resolve(baseline));
    // Step 1: assistant emits text + usage, but transcript shows tool calls are pending
    settlement.onEvent({ type: "agent.text", text: "Let me run the tests first." });
    settlement.onEvent({ type: "usage.context", used: 1000, size: 100_000 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(onSettled).not.toHaveBeenCalled();

    // Tool executes and completes
    settlement.onEvent({ type: "tool.call", toolCallId: "tool-1", title: "run_command" });
    settlement.onEvent({ type: "tool.update", toolCallId: "tool-1", status: "completed" });

    // Step 2: final planner response confirms DONE with no tool calls
    currentSnapshot = {
      latest: { stepIndex: 3, type: "PLANNER_RESPONSE", status: "DONE", hasToolCalls: false },
      planner: { stepIndex: 3, type: "PLANNER_RESPONSE", status: "DONE", hasToolCalls: false },
      completedTaskIds: [],
      pending: false,
      incomplete: false,
    };
    settlement.onEvent({ type: "agent.text", text: "All tests passed." });
    settlement.onEvent({ type: "usage.context", used: 1500, size: 100_000 });

    await vi.waitFor(() => expect(onSettled).toHaveBeenCalledTimes(1));
    expect(canSettle).toHaveBeenCalledWith(true);
  });

  it("does not settle when transcript confirms DONE but blocking background commands or active tools remain", async () => {
    let hasBlockingBackgroundCommands = true;
    const canSettle = vi.fn(
      (transcriptConfirmed: boolean) => transcriptConfirmed && !hasBlockingBackgroundCommands,
    );
    const onSettled = vi.fn();

    const baseline: TranscriptSnapshot = {
      latest: { stepIndex: 0, type: "USER_INPUT", status: "DONE", hasToolCalls: false },
      planner: undefined,
      completedTaskIds: [],
      pending: false,
      incomplete: false,
    };
    const doneSnapshot: TranscriptSnapshot = {
      latest: { stepIndex: 1, type: "PLANNER_RESPONSE", status: "DONE", hasToolCalls: false },
      planner: { stepIndex: 1, type: "PLANNER_RESPONSE", status: "DONE", hasToolCalls: false },
      completedTaskIds: [],
      pending: false,
      incomplete: false,
    };

    const settlement = new TurnSettlement({
      sync: async () => doneSnapshot,
      reconcile: vi.fn(),
      canSettle,
      onSettled,
      settleMs: 10,
      fallbackMs: 25,
      retryDelaysMs: [10],
    });

    settlement.startTurn(Promise.resolve(baseline));
    settlement.onEvent({ type: "agent.text", text: "Started background build." });
    settlement.onEvent({ type: "usage.context", used: 1000, size: 100_000 });

    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(canSettle).toHaveBeenCalledWith(true);
    expect(onSettled).not.toHaveBeenCalled();

    // Once background command finishes and a new turn output arrives, settlement succeeds
    hasBlockingBackgroundCommands = false;
    settlement.onEvent({ type: "agent.text", text: "Build finished." });
    settlement.onEvent({ type: "usage.context", used: 1200, size: 100_000 });

    await vi.waitFor(() => expect(onSettled).toHaveBeenCalledTimes(1));
  });
});
