import { expect, it, vi } from "vitest";
import type { JsonObject } from "@codexhost/protocol-core";
import { ClientChannelEvents } from "../src/client-channel-events.js";
import { NativeClientChannel, type NativeClientReply } from "../src/native-client-channel.js";
import { NativeThreadProgress } from "../src/native-thread-progress.js";

const itemStarted = (
  type: string,
  extra: JsonObject = {},
  envelope: JsonObject = {},
): JsonObject => ({
  method: "item/started",
  params: {
    threadId: "thread",
    turnId: "turn-1",
    startedAtMs: 1_000,
    item: { id: `${type}-1`, type, ...extra },
    ...envelope,
  },
});
const itemCompleted = (
  type: string,
  completedAtMs: number,
  extra: JsonObject = {},
  turnId = "turn-1",
): JsonObject => ({
  method: "item/completed",
  params: {
    threadId: "thread",
    turnId,
    completedAtMs,
    item: { id: `${type}-1`, type, ...extra },
  },
});
const turnEvent = (
  method: "turn/started" | "turn/completed",
  id: string,
  status: string,
): JsonObject => ({
  method,
  params: { threadId: "thread", turn: { id, status } },
});
const waitingRequest = (id: number, method: string, turnId?: string): JsonObject => ({
  id,
  method,
  params: { threadId: "thread", ...(turnId ? { turnId } : {}), questions: [] },
});

it("records explicit item progress and ignores heartbeats, deltas and output-only items", () => {
  const progress = new NativeThreadProgress();
  progress.observe(itemStarted("commandExecution"));
  expect(progress.snapshot("thread")).toEqual({
    turnId: "turn-1",
    stage: "toolStarted",
    atMs: 1_000,
  });

  // Connection heartbeats, repeated active status, deltas and reads never refresh progress.
  progress.observe(
    {
      method: "thread/status/changed",
      params: { threadId: "thread", status: { type: "active", activeFlags: [] } },
    },
    5_000,
  );
  progress.observeSnapshotStatus("thread", "active", progress.revision("thread"));
  progress.observe(
    {
      method: "item/commandExecution/outputDelta",
      params: { threadId: "thread", turnId: "turn-1", itemId: "commandExecution-1", delta: "x" },
    },
    7_000,
  );
  progress.observe(itemStarted("functionCallOutput", {}, {}), 8_000);
  expect(progress.snapshot("thread")).toEqual({
    turnId: "turn-1",
    stage: "toolStarted",
    atMs: 1_000,
  });

  progress.observe(itemCompleted("commandExecution", 9_000));
  expect(progress.snapshot("thread")).toMatchObject({
    stage: "commandCompleted",
    atMs: 9_000,
  });

  progress.observe(itemStarted("agentMessage", {}, { startedAtMs: 10_000 }));
  expect(progress.snapshot("thread")).toMatchObject({ stage: "replyStarted", atMs: 10_000 });
  progress.observe(itemCompleted("agentMessage", 11_000));
  expect(progress.snapshot("thread")).toMatchObject({ stage: "replyReceived", atMs: 11_000 });
});

it("does not report tool execution from output-only items or deltas", () => {
  const progress = new NativeThreadProgress();
  progress.observe({
    method: "turn/started",
    params: { threadId: "thread", turn: { id: "turn-1", status: "inProgress" } },
  });
  progress.observe(itemStarted("functionCallOutput"), 2_000);
  progress.observe(
    {
      method: "item/commandExecution/outputDelta",
      params: { threadId: "thread", turnId: "turn-1", itemId: "cmd", delta: "partial" },
    },
    3_000,
  );
  progress.observe(
    {
      method: "item/agentMessage/delta",
      params: { threadId: "thread", turnId: "turn-1", itemId: "msg", delta: "partial" },
    },
    4_000,
  );
  expect(progress.snapshot("thread")).toEqual({ turnId: "turn-1" });
});

it("tracks clock.sleep with reliable wake time and clears it on completion or terminal states", () => {
  const progress = new NativeThreadProgress();
  progress.observe({
    method: "turn/started",
    params: { threadId: "thread", turn: { id: "turn-1", status: "inProgress" } },
  });
  progress.observe(itemStarted("commandExecution", {}, { startedAtMs: 500 }));
  progress.observe(
    itemStarted(
      "sleep",
      { durationMs: 3_600_000 },
      { startedAtMs: 2_000, startedAtMsTopLevel: undefined },
    ),
  );
  expect(progress.snapshot("thread")).toEqual({
    turnId: "turn-1",
    stage: "sleeping",
    atMs: 2_000,
    sleep: {
      itemId: "sleep-1",
      startedAtMs: 2_000,
      durationMs: 3_600_000,
      expectedWakeAtMs: 3_602_000,
    },
  });

  // Without duration, no wake time is invented.
  progress.observe({
    method: "item/started",
    params: {
      threadId: "thread",
      turnId: "turn-1",
      startedAtMs: 3_000,
      item: { id: "sleep-2", type: "sleep" },
    },
  });
  expect(progress.snapshot("thread")).toMatchObject({
    stage: "sleeping",
    sleep: { itemId: "sleep-2", startedAtMs: 3_000 },
  });
  expect(progress.snapshot("thread")?.sleep).not.toHaveProperty("expectedWakeAtMs");

  progress.observe({
    method: "item/completed",
    params: {
      threadId: "thread",
      turnId: "turn-1",
      completedAtMs: 4_000,
      item: { id: "sleep-2", type: "sleep" },
    },
  });
  expect(progress.snapshot("thread")).toMatchObject({
    stage: "toolCompleted",
    atMs: 4_000,
  });
  expect(progress.snapshot("thread")).not.toHaveProperty("sleep");

  for (const status of ["completed", "failed", "interrupted"]) {
    progress.observe({
      method: "turn/started",
      params: { threadId: "thread", turn: { id: `turn-${status}`, status: "inProgress" } },
    });
    progress.observe(
      itemStarted(
        "sleep",
        { durationMs: 10_000 },
        { turnId: `turn-${status}`, startedAtMs: 5_000 },
      ),
    );
    expect(progress.snapshot("thread")?.sleep).toBeDefined();
    progress.observe({
      method: "turn/completed",
      params: { threadId: "thread", turn: { id: `turn-${status}`, status } },
    });
    expect(progress.snapshot("thread")).toEqual({});
  }
});

it("isolates a new Turn from late events of an older Turn", () => {
  const progress = new NativeThreadProgress();
  progress.observe({
    method: "turn/started",
    params: { threadId: "thread", turn: { id: "turn-1", status: "inProgress" } },
  });
  progress.observe(itemStarted("commandExecution"));
  progress.observe({
    method: "turn/started",
    params: { threadId: "thread", turn: { id: "turn-2", status: "inProgress" } },
  });
  expect(progress.snapshot("thread")).toEqual({ turnId: "turn-2" });

  progress.observe({
    method: "item/started",
    params: {
      threadId: "thread",
      turnId: "turn-2",
      startedAtMs: 2_000,
      item: { id: "cmd-2", type: "commandExecution" },
    },
  });
  progress.observe({
    method: "item/completed",
    params: {
      threadId: "thread",
      turnId: "turn-1",
      completedAtMs: 3_000,
      item: { id: "sleep-1", type: "sleep" },
    },
  });
  progress.observe({
    method: "item/started",
    params: {
      threadId: "thread",
      turnId: "turn-1",
      startedAtMs: 3_100,
      item: { id: "sleep-1", type: "sleep", durationMs: 60_000 },
    },
  });
  progress.observe({
    method: "turn/completed",
    params: { threadId: "thread", turn: { id: "turn-1", status: "completed" } },
  });
  expect(progress.snapshot("thread")).toEqual({
    turnId: "turn-2",
    stage: "toolStarted",
    atMs: 2_000,
  });

  progress.observe({
    method: "turn/completed",
    params: { threadId: "thread", turn: { id: "turn-2", status: "completed" } },
  });
  // A late duplicate start for an ended Turn cannot reopen progress.
  progress.observe({
    method: "turn/started",
    params: { threadId: "thread", turn: { id: "turn-2", status: "inProgress" } },
  });
  expect(progress.snapshot("thread")).toEqual({});
});

it("tracks waiting for user input from status flags and pending requests", () => {
  const progress = new NativeThreadProgress();
  progress.observe({
    method: "turn/started",
    params: { threadId: "thread", turn: { id: "turn-1", status: "inProgress" } },
  });
  progress.observe(itemStarted("commandExecution", {}, { startedAtMs: 1_000 }));
  progress.observe(
    {
      method: "thread/status/changed",
      params: {
        threadId: "thread",
        status: { type: "active", activeFlags: ["waitingOnUserInput"] },
      },
    },
    2_000,
  );
  expect(progress.snapshot("thread")).toMatchObject({ stage: "awaitingInput", atMs: 2_000 });

  // Repeated waiting status does not refresh the waiting start time.
  progress.observe(
    {
      method: "thread/status/changed",
      params: {
        threadId: "thread",
        status: { type: "active", activeFlags: ["waitingOnUserInput"] },
      },
    },
    4_000,
  );
  expect(progress.snapshot("thread")).toMatchObject({ stage: "awaitingInput", atMs: 2_000 });

  progress.observe(
    {
      method: "thread/status/changed",
      params: { threadId: "thread", status: { type: "active", activeFlags: [] } },
    },
    5_000,
  );
  expect(progress.snapshot("thread")).toMatchObject({ stage: "toolStarted", atMs: 1_000 });

  progress.observe(
    {
      id: 7,
      method: "item/tool/requestUserInput",
      params: { threadId: "thread", turnId: "turn-1", questions: [] },
    },
    6_000,
  );
  expect(progress.snapshot("thread")).toMatchObject({ stage: "awaitingInput", atMs: 6_000 });
  progress.observe(
    {
      method: "serverRequest/resolved",
      params: { threadId: "thread", requestId: 7 },
    },
    7_000,
  );
  expect(progress.snapshot("thread")).toMatchObject({ stage: "toolStarted", atMs: 1_000 });
});

it("clears a pending request's waiting progress once its response is confirmed", () => {
  const progress = new NativeThreadProgress();
  progress.observe(turnEvent("turn/started", "turn-1", "inProgress"));
  progress.observe(itemStarted("commandExecution", {}, { startedAtMs: 1_000 }));
  progress.observe(waitingRequest(41, "item/tool/requestUserInput", "turn-1"), 2_000);
  expect(progress.snapshot("thread")).toEqual({
    turnId: "turn-1",
    stage: "awaitingInput",
    atMs: 2_000,
  });
  const waitingRevision = progress.revision("thread");

  progress.observeRequestAnswered(41);
  expect(progress.revision("thread")).not.toBe(waitingRevision);
  expect(progress.snapshot("thread")).toEqual({
    turnId: "turn-1",
    stage: "toolStarted",
    atMs: 1_000,
  });

  // Repeating the confirmation or naming an unknown request changes nothing.
  const clearedRevision = progress.revision("thread");
  progress.observeRequestAnswered(41);
  progress.observeRequestAnswered(999);
  expect(progress.revision("thread")).toBe(clearedRevision);
  expect(progress.snapshot("thread")).toEqual({
    turnId: "turn-1",
    stage: "toolStarted",
    atMs: 1_000,
  });
});

it("falls back to last confirmed progress when sleep or waiting cannot be confirmed after reset", () => {
  const progress = new NativeThreadProgress();
  progress.observe({
    method: "turn/started",
    params: { threadId: "thread", turn: { id: "turn-1", status: "inProgress" } },
  });
  progress.observe(itemStarted("commandExecution", {}, { startedAtMs: 1_000 }));
  progress.observe(itemCompleted("commandExecution", 2_000));
  progress.observe(itemStarted("sleep", { durationMs: 3_600_000 }, { startedAtMs: 3_000 }));
  expect(progress.snapshot("thread")).toMatchObject({ stage: "sleeping", atMs: 3_000 });

  progress.resetTransient();
  expect(progress.snapshot("thread")).toEqual({
    turnId: "turn-1",
    stage: "commandCompleted",
    atMs: 2_000,
  });

  progress.observe(
    {
      method: "thread/status/changed",
      params: {
        threadId: "thread",
        status: { type: "active", activeFlags: ["waitingOnApproval"] },
      },
    },
    4_000,
  );
  expect(progress.snapshot("thread")).toMatchObject({ stage: "awaitingInput", atMs: 4_000 });
  progress.resetTransient("thread");
  expect(progress.snapshot("thread")).toMatchObject({ stage: "commandCompleted", atMs: 2_000 });
});

it("aligns progress ownership with the active Turn read from a restored snapshot", () => {
  const progress = new NativeThreadProgress();
  progress.observe(turnEvent("turn/started", "turn-1", "inProgress"));
  progress.observe(itemStarted("commandExecution", {}, { startedAtMs: 1_000 }));
  progress.observe(itemCompleted("commandExecution", 2_000));
  progress.observe(itemStarted("sleep", { durationMs: 3_600_000 }, { startedAtMs: 3_000 }));
  progress.resetTransient();

  // Still the same Turn: the history fallback is kept and the read is not progress.
  progress.observeSnapshotActiveTurn("thread", "turn-1", progress.revision("thread"));
  expect(progress.snapshot("thread")).toEqual({
    turnId: "turn-1",
    stage: "commandCompleted",
    atMs: 2_000,
  });

  // Another Turn runs now and its start notification was never replayed.
  progress.observeSnapshotActiveTurn("thread", "turn-2", progress.revision("thread"));
  expect(progress.snapshot("thread")).toEqual({ turnId: "turn-2" });
  progress.observe(itemStarted("commandExecution", {}, { turnId: "turn-2", startedAtMs: 5_000 }));
  progress.observe(
    itemStarted("sleep", { durationMs: 60_000 }, { turnId: "turn-2", startedAtMs: 6_000 }),
  );
  const sleeping = {
    turnId: "turn-2",
    stage: "sleeping",
    atMs: 6_000,
    sleep: { itemId: "sleep-1", startedAtMs: 6_000, durationMs: 60_000, expectedWakeAtMs: 66_000 },
  };
  expect(progress.snapshot("thread")).toEqual(sleeping);

  // Late events of the replaced Turn cannot reopen it.
  progress.observe(itemCompleted("commandExecution", 7_000, {}, "turn-1"));
  progress.observe(waitingRequest(21, "item/tool/requestUserInput", "turn-1"), 7_100);
  expect(progress.snapshot("thread")).toEqual(sleeping);
});

it("keeps late waiting requests of an ended Turn out of the new Turn", () => {
  const progress = new NativeThreadProgress();
  progress.observe(turnEvent("turn/started", "turn-1", "inProgress"));
  progress.observe(itemCompleted("commandExecution", 2_000));
  progress.observe(turnEvent("turn/completed", "turn-1", "completed"));
  progress.observe(turnEvent("turn/started", "turn-2", "inProgress"));
  progress.observe(itemStarted("commandExecution", {}, { turnId: "turn-2", startedAtMs: 3_000 }));
  const current = { turnId: "turn-2", stage: "toolStarted", atMs: 3_000 };

  progress.observe(waitingRequest(11, "item/tool/requestUserInput", "turn-1"), 4_000);
  progress.observe(waitingRequest(12, "item/commandExecution/requestApproval", "turn-1"), 4_100);
  expect(progress.snapshot("thread")).toEqual(current);
  // Leaving the waiting flags does not release a request that was never recorded.
  progress.observe(
    {
      method: "thread/status/changed",
      params: { threadId: "thread", status: { type: "active", activeFlags: [] } },
    },
    4_500,
  );
  expect(progress.snapshot("thread")).toEqual(current);

  // A request of the running Turn is still tracked.
  progress.observe(waitingRequest(13, "item/tool/requestUserInput", "turn-2"), 5_000);
  expect(progress.snapshot("thread")).toMatchObject({ stage: "awaitingInput", atMs: 5_000 });

  // Once the Turn ended, its own late request cannot reopen waiting.
  progress.observe(turnEvent("turn/completed", "turn-2", "completed"));
  progress.observe(waitingRequest(14, "item/tool/requestUserInput", "turn-2"), 6_000);
  expect(progress.snapshot("thread")).toEqual({});

  // A request that names no Turn keeps its native meaning.
  progress.observe(waitingRequest(15, "mcpServer/elicitation/request"), 6_500);
  expect(progress.snapshot("thread")).toEqual({ stage: "awaitingInput", atMs: 6_500 });
});

it("trusts only native sleep timing that yields a representable date", () => {
  const progress = new NativeThreadProgress();
  const sleepStarted = (duration: unknown, params: JsonObject, receivedAtMs: number) =>
    progress.observe(
      {
        method: "item/started",
        params: {
          threadId: "thread",
          turnId: "turn-1",
          item: { id: "sleep-1", type: "sleep", durationMs: duration },
          ...params,
        },
      },
      receivedAtMs,
    );
  // Missing, negative or non-numeric native start: receiving the event is not the start of the wait.
  for (const params of [{}, { startedAtMs: -1 }, { startedAtMs: "2_000" }]) {
    sleepStarted(60_000, params, 5_000);
    expect(progress.snapshot("thread")).toEqual({ turnId: "turn-1", stage: "sleeping" });
  }
  sleepStarted(60_000, { startedAtMs: 2_000 }, 5_100);
  expect(progress.snapshot("thread")).toEqual({
    turnId: "turn-1",
    stage: "sleeping",
    atMs: 2_000,
    sleep: { itemId: "sleep-1", startedAtMs: 2_000, durationMs: 60_000, expectedWakeAtMs: 62_000 },
  });

  // A finite duration whose wake time leaves the Date range yields no wake time.
  sleepStarted(8.64e15, { startedAtMs: 2_000 }, 5_200);
  expect(progress.snapshot("thread")?.sleep).toEqual({
    itemId: "sleep-1",
    startedAtMs: 2_000,
    durationMs: 8.64e15,
  });
  // A duration no Date can hold is not consumed at all.
  sleepStarted(Number.MAX_VALUE, { startedAtMs: 2_000 }, 5_300);
  expect(progress.snapshot("thread")?.sleep).toEqual({ itemId: "sleep-1", startedAtMs: 2_000 });
});

it("ignores snapshot results that predate live progress for the same Thread", () => {
  const progress = new NativeThreadProgress();
  const beforeLive = progress.revision("thread");
  progress.observe(turnEvent("turn/started", "turn-2", "inProgress"));
  progress.observe(itemStarted("commandExecution", {}, { turnId: "turn-2", startedAtMs: 5_000 }));
  progress.observeSnapshotStatus("thread", "idle", beforeLive);
  progress.observeSnapshotActiveTurn("thread", "turn-1", beforeLive);
  expect(progress.snapshot("thread")).toEqual({
    turnId: "turn-2",
    stage: "toolStarted",
    atMs: 5_000,
  });

  // Resolving a request without a Thread ID still advances the owning Thread's revision.
  progress.observe(waitingRequest(31, "item/tool/requestUserInput", "turn-2"), 6_000);
  const waitingRevision = progress.revision("thread");
  progress.observe({ method: "serverRequest/resolved", params: { requestId: 31 } });
  expect(progress.revision("thread")).not.toBe(waitingRevision);
  expect(progress.snapshot("thread")).toEqual({
    turnId: "turn-2",
    stage: "toolStarted",
    atMs: 5_000,
  });

  // A snapshot read that matches the current revision still applies.
  progress.observeSnapshotStatus("thread", "idle", progress.revision("thread"));
  expect(progress.snapshot("thread")).toEqual({});
});

it("publishes progress in the native snapshot only while the Thread is active", async () => {
  const events = new ClientChannelEvents();
  let status: JsonObject = { type: "active", activeFlags: [] };
  let pageTurn: JsonObject = { id: "turn-1", status: "inProgress", items: [], itemsView: "full" };
  const request = vi.fn(async (method: string): Promise<NativeClientReply> => {
    if (method === "thread/resume") return { result: {} };
    if (method === "thread/read")
      return {
        result: {
          thread: {
            id: "thread",
            cwd: "/tmp",
            modelProvider: "openai",
            createdAt: 1,
            updatedAt: 1,
            status,
          },
        },
      };
    if (method === "thread/turns/list")
      return {
        result: { data: [pageTurn], nextCursor: null },
      };
    throw new Error(method);
  });
  const channel = new NativeClientChannel({ events, request, respond: async () => {} });
  channel.observeMessage(itemStarted("commandExecution"));
  expect((await channel.snapshot("thread", {})).threadProgress).toEqual({
    turnId: "turn-1",
    stage: "toolStarted",
    atMs: 1_000,
  });

  channel.observeMessage({
    method: "turn/completed",
    params: { threadId: "thread", turn: { id: "turn-1", status: "completed" } },
  });
  expect((await channel.snapshot("thread", {})).threadProgress).toEqual({});

  channel.observeMessage({
    method: "turn/started",
    params: { threadId: "thread", turn: { id: "turn-2", status: "inProgress" } },
  });
  channel.observeMessage(
    itemStarted("sleep", { durationMs: 60_000 }, { turnId: "turn-2", startedAtMs: 5_000 }),
  );
  channel.resetGeneration();
  // Reconnect cannot confirm the timer still waits, so it falls back without inventing sleep.
  expect((await channel.snapshot("thread", {})).threadProgress).toEqual({ turnId: "turn-2" });

  // The Turn changed while unsubscribed and its start was never replayed.
  pageTurn = { id: "turn-3", status: "inProgress", items: [], itemsView: "full" };
  expect((await channel.snapshot("thread", {})).threadProgress).toEqual({ turnId: "turn-3" });
  channel.observeMessage(
    itemStarted("sleep", { durationMs: 60_000 }, { turnId: "turn-3", startedAtMs: 8_000 }),
  );
  expect((await channel.snapshot("thread", {})).threadProgress).toEqual({
    turnId: "turn-3",
    stage: "sleeping",
    atMs: 8_000,
    sleep: { itemId: "sleep-1", startedAtMs: 8_000, durationMs: 60_000, expectedWakeAtMs: 68_000 },
  });

  status = { type: "idle" };
  expect((await channel.snapshot("thread", {})).threadProgress).toBeUndefined();
});

it("clears waiting progress after a native request is answered but keeps it when the outcome is unknown", async () => {
  const events = new ClientChannelEvents();
  const status: JsonObject = { type: "active", activeFlags: [] };
  const pageTurn: JsonObject = { id: "turn-1", status: "inProgress", items: [], itemsView: "full" };
  const request = vi.fn(async (method: string): Promise<NativeClientReply> => {
    if (method === "thread/resume") return { result: {} };
    if (method === "thread/read")
      return {
        result: {
          thread: {
            id: "thread",
            cwd: "/tmp",
            modelProvider: "openai",
            createdAt: 1,
            updatedAt: 1,
            status,
          },
        },
      };
    if (method === "thread/turns/list") return { result: { data: [pageTurn], nextCursor: null } };
    throw new Error(method);
  });
  const respond = vi.fn(async (requestId: string | number) => {
    if (requestId === 88) throw new Error("native response failed");
  });
  const channel = new NativeClientChannel({ events, request, respond });
  channel.observeMessage(itemStarted("commandExecution"));
  const askUser = (id: number) => ({
    id,
    method: "item/tool/requestUserInput",
    params: {
      threadId: "thread",
      turnId: "turn-1",
      questions: [{ id: "choice", question: "Pick one", options: [{ label: "A" }] }],
    },
  });
  const answer = { answers: { choice: { answers: ["A"] } } };

  channel.observeMessage(askUser(77));
  const waiting = await channel.snapshot("thread", {});
  expect(waiting.threadProgress).toMatchObject({ turnId: "turn-1", stage: "awaitingInput" });
  const interaction = waiting.interactions[0];
  if (!interaction) throw new Error("Missing native question");
  expect(await channel.respond(interaction.requestId, "thread", answer)).toBe(true);
  expect(respond).toHaveBeenCalledWith(77, answer);
  expect((await channel.snapshot("thread", {})).threadProgress).toEqual({
    turnId: "turn-1",
    stage: "toolStarted",
    atMs: 1_000,
  });

  // A failed delivery leaves the outcome unknown, so waiting stays visible.
  channel.observeMessage(askUser(88));
  const unknown = await channel.snapshot("thread", {});
  expect(unknown.threadProgress).toMatchObject({ stage: "awaitingInput" });
  const failing = unknown.interactions[0];
  if (!failing) throw new Error("Missing native question");
  await expect(channel.respond(failing.requestId, "thread", answer)).rejects.toThrow(
    "native response failed",
  );
  expect((await channel.snapshot("thread", {})).threadProgress).toMatchObject({
    stage: "awaitingInput",
  });
});

it("notifies clients when an auto error response clears waiting progress", async () => {
  const events = new ClientChannelEvents();
  const status: JsonObject = { type: "active", activeFlags: [] };
  const pageTurn: JsonObject = { id: "turn-1", status: "inProgress", items: [], itemsView: "full" };
  const request = vi.fn(async (method: string): Promise<NativeClientReply> => {
    if (method === "thread/resume") return { result: {} };
    if (method === "thread/read")
      return {
        result: {
          thread: {
            id: "thread",
            cwd: "/tmp",
            modelProvider: "openai",
            createdAt: 1,
            updatedAt: 1,
            status,
          },
        },
      };
    if (method === "thread/turns/list") return { result: { data: [pageTurn], nextCursor: null } };
    throw new Error(method);
  });
  const pendingResponses: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
  const respond = vi.fn(
    () =>
      new Promise<void>((resolve, reject) => {
        pendingResponses.push({ resolve, reject });
      }),
  );
  const channel = new NativeClientChannel({ events, request, respond });
  channel.observeMessage(itemStarted("commandExecution"));
  const resolved: Array<{ threadId: string; method: string }> = [];
  const unsubscribe = events.subscribe((event) => {
    if (event.type === "changed" && event.method === "serverRequest/resolved")
      resolved.push({ threadId: event.threadId, method: event.method });
  });
  const secretRequest = (id: number): JsonObject => ({
    id,
    method: "item/tool/requestUserInput",
    params: {
      threadId: "thread",
      turnId: "turn-1",
      questions: [{ id: "secret", question: "Secret", isSecret: true }],
    },
  });
  const flush = () => new Promise<void>((done) => setImmediate(done));

  // Web cannot render secret questions, so the Host answers with an automatic error.
  channel.observeMessage(secretRequest(91));
  expect(respond).toHaveBeenCalledWith(91, null, { code: -32601, message: expect.any(String) });
  const whilePending = await channel.snapshot("thread", {});
  expect(whilePending.threadProgress).toMatchObject({ turnId: "turn-1", stage: "awaitingInput" });
  expect(whilePending.interactions).toEqual([]);
  expect(resolved).toEqual([]);

  pendingResponses[0]?.resolve();
  await flush();
  expect(resolved).toEqual([{ threadId: "thread", method: "serverRequest/resolved" }]);
  expect((await channel.snapshot("thread", {})).threadProgress).toEqual({
    turnId: "turn-1",
    stage: "toolStarted",
    atMs: 1_000,
  });

  // A failed automatic response leaves the outcome unknown: waiting stays and no event fires.
  channel.observeMessage(secretRequest(92));
  expect(respond).toHaveBeenCalledWith(92, null, { code: -32601, message: expect.any(String) });
  expect((await channel.snapshot("thread", {})).threadProgress).toMatchObject({
    stage: "awaitingInput",
  });
  pendingResponses[1]?.reject(new Error("native response failed"));
  await flush();
  expect(resolved).toEqual([{ threadId: "thread", method: "serverRequest/resolved" }]);
  expect((await channel.snapshot("thread", {})).threadProgress).toMatchObject({
    stage: "awaitingInput",
  });
  unsubscribe();
});

it("keeps progress started during a snapshot read over the stale snapshot status", async () => {
  const events = new ClientChannelEvents();
  let status: JsonObject = { type: "idle" };
  let releaseTurns!: () => void;
  const turnsGate = new Promise<void>((resolve) => {
    releaseTurns = resolve;
  });
  let markTurnsRequested!: () => void;
  const turnsRequested = new Promise<void>((resolve) => {
    markTurnsRequested = resolve;
  });
  const request = vi.fn(async (method: string): Promise<NativeClientReply> => {
    if (method === "thread/resume") return { result: {} };
    if (method === "thread/read")
      return {
        result: {
          thread: {
            id: "thread",
            cwd: "/tmp",
            modelProvider: "openai",
            createdAt: 1,
            updatedAt: 1,
            status,
          },
        },
      };
    if (method === "thread/turns/list") {
      markTurnsRequested();
      await turnsGate;
      return { result: { data: [], nextCursor: null } };
    }
    throw new Error(method);
  });
  const channel = new NativeClientChannel({ events, request, respond: async () => {} });
  const pending = channel.snapshot("thread", {});
  // The read reported idle; the new Turn starts while the Turn page is still loading.
  await turnsRequested;
  channel.observeMessage(turnEvent("turn/started", "turn-B", "inProgress"));
  channel.observeMessage(
    itemStarted("commandExecution", {}, { turnId: "turn-B", startedAtMs: 9_000 }),
  );
  releaseTurns();
  expect((await pending).threadProgress).toEqual({
    turnId: "turn-B",
    stage: "toolStarted",
    atMs: 9_000,
  });

  // Later events of the Turn that began during the stale read are still accepted.
  channel.observeMessage(
    itemStarted("agentMessage", {}, { turnId: "turn-B", startedAtMs: 10_000 }),
  );
  status = { type: "active", activeFlags: [] };
  expect((await channel.snapshot("thread", {})).threadProgress).toEqual({
    turnId: "turn-B",
    stage: "replyStarted",
    atMs: 10_000,
  });
});
