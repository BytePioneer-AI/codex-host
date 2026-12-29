import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TranscriptSnapshot } from "../src/transcript-ledger.js";
import { TurnSettlement } from "../src/turn-settlement.js";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

function reply(stepIndex: number): TranscriptSnapshot {
  const planner = { type: "PLANNER_RESPONSE", stepIndex, status: "DONE", hasToolCalls: false };
  return { latest: planner, planner, completedTaskIds: [], pending: false, incomplete: false };
}
const usage = { type: "usage.context", used: 900, size: 100000 } as const;
const text = { type: "agent.text", text: "Timer scheduled" } as const;
const thought = { type: "agent.thought", text: "Thinking" } as const;
const tool = {
  type: "tool.call",
  toolCallId: "a",
  name: "schedule",
  status: "in_progress",
} as const;

function setup(initial: TranscriptSnapshot | null = reply(1)) {
  const state = {
    disk: initial,
    blocked: new Set<string>(),
    observed: [] as string[],
    settled: 0,
    read: (): Promise<TranscriptSnapshot | null> => Promise.resolve(state.disk),
  };
  const turn = new TurnSettlement({
    sync: () => state.read(),
    reconcile: (ids) => {
      state.observed.push(...ids);
      for (const id of ids) state.blocked.delete(id);
    },
    canSettle: () => !state.blocked.size,
    onSettled: () => state.settled++,
  });
  turn.startTurn();
  const send = () => {
    turn.onEvent(text);
    turn.onEvent(usage);
  };
  return { state, turn, send };
}

it("cancels pre-tool usage, ignores retired updates and settles exactly once after new text", async () => {
  const { turn, state, send } = setup();
  state.disk = reply(2);
  send();
  await vi.advanceTimersByTimeAsync(100);
  turn.onEvent(tool);
  turn.onEvent({ type: "tool.update", toolCallId: "a", status: "completed" });
  turn.onEvent(usage);
  await vi.runAllTimersAsync();
  expect(state.settled).toBe(0);
  turn.onEvent(text);
  turn.onEvent({ type: "tool.update", toolCallId: "a", status: "in_progress" });
  turn.onEvent(usage);
  await vi.advanceTimersByTimeAsync(349);
  expect(state.settled).toBe(0);
  await vi.advanceTimersByTimeAsync(1);
  expect(state.settled).toBe(1);
  send();
  await vi.runAllTimersAsync();
  expect(state.settled).toBe(1);
});

it.each([null, reply(2)])(
  "requires visible output even with usage or a fresh planner (%j)",
  async (disk) => {
    const { turn, state } = setup(null);
    state.disk = disk;
    turn.onEvent(usage);
    await vi.runAllTimersAsync();
    turn.onEvent(thought);
    await vi.runAllTimersAsync();
    turn.onEvent(usage);
    await vi.runAllTimersAsync();
    expect(state.settled).toBe(0);
  },
);

it("respects nested interactions and external active tool gates", async () => {
  const { turn, state, send } = setup();
  state.disk = reply(2);
  send();
  turn.onInteractionStart();
  turn.onInteractionStart();
  turn.onInteractionEnd();
  send();
  await vi.runAllTimersAsync();
  expect(state.settled).toBe(0);
  turn.onInteractionEnd();
  state.blocked.add("tool");
  send();
  await vi.runAllTimersAsync();
  expect(state.settled).toBe(0);
  state.blocked.clear();
  send();
  await vi.runAllTimersAsync();
  expect(state.settled).toBe(1);
});

it("backs off for late flushes and rechecks a trailing system message before parking", async () => {
  const { state, send } = setup();
  send();
  await vi.advanceTimersByTimeAsync(600);
  state.disk = reply(2);
  await vi.advanceTimersByTimeAsync(499);
  expect(state.settled).toBe(0);
  await vi.advanceTimersByTimeAsync(1);
  expect(state.settled).toBe(1);

  const race = setup();
  race.state.disk = { ...reply(2), latest: { ...reply(3).latest!, type: "SYSTEM_MESSAGE" } };
  race.send();
  await vi.advanceTimersByTimeAsync(350);
  expect(race.state.settled).toBe(0);
  await vi.advanceTimersByTimeAsync(250);
  expect(race.state.settled).toBe(1);
});

it("requires a fresh planner on quiet fallback, even during prolonged tool argument generation", async () => {
  for (const initial of [null, reply(1)]) {
    const { turn, state } = setup(initial);
    turn.onEvent(text);
    await vi.advanceTimersByTimeAsync(20000);
    expect(state.settled).toBe(0);
    turn.onEvent(text);
    state.disk = reply(2);
    await vi.advanceTimersByTimeAsync(1799);
    expect(state.settled).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.settled).toBe(1);
  }
});

it("accepts late usage after a quiet check but never forgets a transcript seen during retries", async () => {
  for (const appeared of [false, true]) {
    const { turn, state } = setup(null);
    turn.onEvent(text);
    if (appeared) state.disk = { ...reply(1), planner: undefined };
    await vi.advanceTimersByTimeAsync(1800);
    state.disk = null;
    turn.onEvent(usage);
    await vi.runAllTimersAsync();
    expect(state.settled).toBe(appeared ? 0 : 1);
  }
});

it("never treats stale, missing-after-baseline, empty or partial files as ENOENT throughout", async () => {
  for (const disk of [
    reply(1),
    null,
    { ...reply(2), incomplete: true },
    { ...reply(1), latest: undefined, planner: undefined },
  ]) {
    const { state, send } = setup();
    state.disk = disk;
    send();
    await vi.runAllTimersAsync();
    expect(state.settled).toBe(0);
  }
  const missing = setup(null);
  missing.send();
  await vi.runAllTimersAsync();
  expect(missing.state.settled).toBe(1);
});

it("rejects a tool-calling or unfinished planner behind generic output without retrying it", async () => {
  for (const change of [{ hasToolCalls: true }, { status: "RUNNING" }]) {
    const { state, send } = setup();
    state.disk = {
      ...reply(2),
      planner: { ...reply(2).planner!, ...change },
      latest: { ...reply(3).latest!, type: "GENERIC" },
    };
    send();
    await vi.advanceTimersByTimeAsync(350);
    state.disk = reply(4);
    await vi.runAllTimersAsync();
    expect(state.settled).toBe(0);
  }
});

it("reconciles completions before the external gate but waits for planner consumption", async () => {
  const { state, send } = setup();
  state.blocked.add("cmd");
  state.disk = { ...reply(2), pending: true, completedTaskIds: ["cmd"] };
  send();
  await vi.advanceTimersByTimeAsync(350);
  expect(state.blocked.size).toBe(0);
  expect(state.settled).toBe(0);
  state.blocked.add("another");
  state.disk = { ...reply(4), completedTaskIds: ["another"] };
  await vi.advanceTimersByTimeAsync(250);
  expect(state.settled).toBe(1);
});

it.each(["stop", "steer", "tool"])("discards in-flight results after %s", async (action) => {
  const { state, turn, send } = setup();
  let finish!: (result: TranscriptSnapshot) => void;
  state.read = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  send();
  await vi.advanceTimersByTimeAsync(350);
  if (action === "stop") turn.stop();
  if (action === "steer") turn.startTurn(Promise.resolve(reply(3)));
  if (action === "tool") turn.onEvent(tool);
  finish({ ...reply(2), completedTaskIds: ["old"] });
  await vi.runAllTimersAsync();
  expect(state.observed).toEqual([]);
  expect(state.settled).toBe(0);
});

it("allows new usage to re-trigger verification after retries exhaust or canSettle returns false", async () => {
  const exhausted = setup(reply(1));
  exhausted.send();
  await vi.runAllTimersAsync();
  expect(exhausted.state.settled).toBe(0);
  exhausted.state.disk = reply(2);
  exhausted.turn.onEvent(usage);
  await vi.runAllTimersAsync();
  expect(exhausted.state.settled).toBe(1);

  const gated = setup(reply(1));
  gated.state.disk = reply(2);
  gated.state.blocked.add("tool");
  gated.send();
  await vi.runAllTimersAsync();
  expect(gated.state.settled).toBe(0);
  gated.state.blocked.clear();
  gated.turn.onEvent(usage);
  await vi.runAllTimersAsync();
  expect(gated.state.settled).toBe(1);
});

it("recovers safely from a failed baseline read without settling on stale or missing transcripts", async () => {
  const recovered = setup(reply(1));
  recovered.state.blocked.add("old");
  recovered.turn.startTurn(Promise.resolve(undefined));
  recovered.state.read = () => Promise.reject(new Error("EACCES"));
  recovered.send();
  await vi.advanceTimersByTimeAsync(350);
  expect(recovered.state.settled).toBe(0);

  recovered.state.read = () =>
    Promise.resolve({ ...recovered.state.disk!, completedTaskIds: ["old"] });
  recovered.state.disk = reply(1);
  await vi.advanceTimersByTimeAsync(250);
  expect(recovered.state.observed).toEqual(["old"]);
  expect(recovered.state.blocked.size).toBe(0);
  expect(recovered.state.settled).toBe(0);

  recovered.state.disk = reply(2);
  await vi.runAllTimersAsync();
  expect(recovered.state.settled).toBe(1);

  const missing = setup(null);
  missing.turn.startTurn(Promise.resolve(undefined));
  missing.send();
  await vi.runAllTimersAsync();
  expect(missing.state.settled).toBe(0);
});
