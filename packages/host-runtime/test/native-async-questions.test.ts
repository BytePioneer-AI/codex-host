import { expect, it, vi } from "vitest";
import type { JsonObject } from "@codexhost/protocol-core";
import { ClientChannelEvents } from "../src/client-channel-events.js";
import { NativeClientChannel, type NativeClientReply } from "../src/native-client-channel.js";
import {
  NativeAsyncQuestions,
  type NativeAsyncHistoryOptions,
} from "../src/native-async-questions.js";

const threadId = "native-thread";
function defined<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Missing native test fixture value");
  return value;
}
const questionId = (index = 0) =>
  JSON.stringify(["request_user_input_async", "call-question", index]);
const question: JsonObject = {
  id: "call-question",
  type: "agentMessage",
  delivery: "async",
  text: "Choose a direction\n- Keep\n- Replace",
  questions: [{ title: "Choose a direction", options: ["Keep", "Replace"] }],
};

function reply(index = 0): JsonObject {
  return {
    id: `desktop-answer-${index}`,
    type: "userMessage",
    content: [
      {
        type: "text",
        text: `<send_user_message_question_reply>\n${JSON.stringify([
          { questionItemId: questionId(index), question: "Choose a direction", answer: "Keep" },
        ])}\n</send_user_message_question_reply>\n`,
      },
    ],
  };
}

function fixture(status = "inProgress", owner?: NativeAsyncQuestions) {
  const events = new ClientChannelEvents();
  const turns: JsonObject[] = [{ id: "turn-1", status, items: [structuredClone(question)] }];
  const request = vi.fn(async (method: string, params: JsonObject): Promise<NativeClientReply> => {
    if (method === "thread/resume" || method === "thread/read")
      return {
        result: {
          thread: {
            id: threadId,
            cwd: "/synthetic",
            modelProvider: "openai",
            createdAt: 1,
            updatedAt: 1,
            status: { type: status === "inProgress" ? "active" : "idle" },
          },
        },
      };
    if (method === "thread/turns/list")
      return { result: { data: structuredClone(turns), nextCursor: null } };
    if (method === "turn/steer") return { result: { turnId: params.expectedTurnId ?? null } };
    if (method === "turn/start")
      return { result: { turn: { id: "turn-2", status: "inProgress" } } };
    throw new Error(`Unexpected method ${method}`);
  });
  const respond = vi.fn(async () => undefined);
  const channel = new NativeClientChannel({
    events,
    request,
    respond,
    ...(owner ? { asyncQuestions: owner } : {}),
  });
  const observe = (item: JsonObject, target = threadId) =>
    channel.observeMessage({
      method: "item/completed",
      params: { threadId: target, turnId: "turn-1", item },
    });
  const answer = { answers: { [questionId()]: { answers: ["My own direction"] } } };
  return { channel, request, respond, turns, observe, answer, events, owner };
}

function sharedFixture() {
  const owner = new NativeAsyncQuestions();
  return { ...fixture("inProgress", owner), owner };
}

it("claims one native answer across Web and delegation credentials", async () => {
  const { channel, owner, request, answer } = sharedFixture();
  const web = defined((await channel.snapshot(threadId, {})).interactions[0]);
  const delegate = defined(owner.pending(threadId, "delegate:")[0]);
  const results = await Promise.all([
    channel.respond(web.requestId, threadId, answer),
    owner.respond(delegate.requestId, threadId, answer, "delegate:", request),
  ]);
  expect(results.filter(Boolean)).toHaveLength(1);
  expect(request.mock.calls.filter(([method]) => method === "turn/steer")).toHaveLength(1);
  expect(channel.interactions(threadId)).toEqual([]);
  expect(owner.pending(threadId, "delegate:")).toEqual([]);
});

it("retains an unknown reply claim across Web and delegation credentials", async () => {
  const { channel, owner, request, answer } = sharedFixture();
  const web = defined((await channel.snapshot(threadId, {})).interactions[0]);
  const delegate = defined(owner.pending(threadId, "delegate:")[0]);
  const original = defined(request.getMockImplementation());
  request.mockImplementation(async (method, params) => {
    if (method === "turn/steer") throw new Error("lost native acknowledgement");
    return original(method, params);
  });
  await expect(channel.respond(web.requestId, threadId, answer)).rejects.toThrow(
    "lost native acknowledgement",
  );
  await expect(
    owner.respond(delegate.requestId, threadId, answer, "delegate:", request),
  ).rejects.toThrow("unknown");
  expect(owner.pending(threadId, "delegate:")).toEqual([]);
  expect(request.mock.calls.filter(([method]) => method === "turn/steer")).toHaveLength(1);
});

it("keeps Web Skip local while the shared native question remains answerable by delegation", async () => {
  const { channel, owner, request, answer } = sharedFixture();
  const web = defined((await channel.snapshot(threadId, {})).interactions[0]);
  request.mockClear();
  await channel.respond(web.requestId, threadId, { answers: { [questionId()]: { answers: [] } } });
  expect(request).not.toHaveBeenCalled();
  expect(channel.interactions(threadId)).toEqual([]);
  expect(await channel.respond(web.requestId, threadId, answer)).toBe(false);
  const delegate = defined(owner.pending(threadId, "delegate:")[0]);
  await expect(
    owner.respond(delegate.requestId, threadId, answer, "delegate:", request),
  ).resolves.toBe(true);
  expect(request.mock.calls.filter(([method]) => method === "turn/steer")).toHaveLength(1);
});

it("does not clear the shared native owner when one borrowing client resets", async () => {
  const { channel, owner } = sharedFixture();
  await channel.snapshot(threadId, {});
  channel.resetGeneration();
  expect(owner.pending(threadId, "delegate:")).toHaveLength(1);
});

it("keeps the upstream unknown-receipt error after observing another client's answer", async () => {
  const { channel, request, answer, observe } = fixture();
  const pending = defined((await channel.snapshot(threadId, {})).interactions[0]);
  const original = defined(request.getMockImplementation());
  request.mockImplementation(async (method, params) => {
    if (method === "turn/steer") throw new Error("lost native acknowledgement");
    return original(method, params);
  });
  await expect(channel.respond(pending.requestId, threadId, answer)).rejects.toThrow(
    "lost native acknowledgement",
  );
  observe(reply());
  await expect(channel.respond(pending.requestId, threadId, answer)).rejects.toThrow("unknown");
  expect(request.mock.calls.filter(([method]) => method === "turn/steer")).toHaveLength(1);
});

it("restores structured async questions from native history as answerable cards", async () => {
  const { channel } = fixture();
  const snapshot = await channel.snapshot(threadId, {});
  expect(snapshot.interactions).toHaveLength(1);
  expect(snapshot.interactions[0]).toMatchObject({
    threadId,
    kind: "question",
    interaction: {
      type: "question",
      questions: [
        {
          id: questionId(),
          prompt: "Choose a direction",
          type: "choice",
          multiple: false,
          allowOther: true,
          options: [
            { value: "Keep", label: "Keep" },
            { value: "Replace", label: "Replace" },
          ],
        },
      ],
    },
  });
  expect((await channel.snapshot(threadId, {})).interactions[0]?.requestId).toBe(
    snapshot.interactions[0]?.requestId,
  );
});

it("observes async questions live without changing the native message", () => {
  const { channel, observe, events } = fixture();
  const changed = vi.spyOn(events, "changed");
  const item = structuredClone(question);
  observe(item);
  observe(item);
  expect(channel.interactions(threadId)).toHaveLength(1);
  expect(item).toEqual(question);
  expect(
    changed.mock.calls.filter(([, method]) => method === "codexhost/thread/questions/updated"),
  ).toHaveLength(1);
});

it.each(["inProgress", "completed"])(
  "delivers an async answer while the Turn is %s",
  async (status) => {
    const { channel, request, respond, answer } = fixture(status);
    const snapshot = await channel.snapshot(threadId, {});
    const pending = defined(snapshot.interactions[0]);
    expect(pending).toBeDefined();
    await channel.respond(pending.requestId, threadId, answer);
    const method = status === "inProgress" ? "turn/steer" : "turn/start";
    const sent = request.mock.calls.find(([name]) => name === method)?.[1];
    expect(sent).toMatchObject({ threadId, input: [{ type: "text" }] });
    if (status === "inProgress") expect(sent?.expectedTurnId).toBe("turn-1");
    const text = (sent?.input as JsonObject[])[0]?.text as string;
    expect(JSON.parse(text.replace(/<\/?send_user_message_question_reply>/gu, "").trim())).toEqual([
      { questionItemId: questionId(), question: "Choose a direction", answer: "My own direction" },
    ]);
    expect(respond).not.toHaveBeenCalled();
    expect(channel.interactions(threadId)).toEqual([]);
    await channel.snapshot(threadId, {});
    await channel.respond(pending.requestId, threadId, answer);
    expect(request.mock.calls.filter(([name]) => name === method)).toHaveLength(1);
  },
);

it("withdraws Desktop answers and does not resurrect them from a late history page", async () => {
  const { channel, observe } = fixture();
  const pending = defined((await channel.snapshot(threadId, {})).interactions[0]);
  expect(pending).toBeDefined();
  observe(reply());
  expect(channel.interactions(threadId)).toEqual([]);
  expect((await channel.snapshot(threadId, {})).interactions).toEqual([]);
});

it.each(["inProgress", "completed"])(
  "skips a native async question locally while the Turn is %s",
  async (status) => {
    const { channel, request, respond, turns } = fixture(status);
    const pending = defined((await channel.snapshot(threadId, {})).interactions[0]);
    const original = structuredClone(turns);
    request.mockClear();
    await expect(
      channel.respond(pending.requestId, threadId, {
        answers: { [questionId()]: { answers: [] } },
      }),
    ).resolves.toBe(true);
    expect(request).not.toHaveBeenCalled();
    expect(respond).not.toHaveBeenCalled();
    expect((await channel.snapshot(threadId, {})).interactions).toEqual([]);
    expect(turns).toEqual(original);
    channel.resetGeneration();
    expect((await channel.snapshot(threadId, {})).interactions).toHaveLength(1);
  },
);

it("checks native history before delivering an answer that Desktop already supplied", async () => {
  const { channel, request, turns, answer } = fixture();
  const pending = defined((await channel.snapshot(threadId, {})).interactions[0]);
  expect(pending).toBeDefined();
  (defined(turns[0]).items as JsonObject[]).push(reply());
  await channel.respond(pending.requestId, threadId, answer);
  expect(request.mock.calls.some(([method]) => method === "turn/steer")).toBe(false);
  expect(channel.interactions(threadId)).toEqual([]);
});

it("retains unanswered questions and their native indexes across descending history", async () => {
  const { channel, turns } = fixture();
  (defined(turns[0]).items as JsonObject[])[0] = {
    ...question,
    questions: [...(question.questions as JsonObject[]), { title: "Anything else?" }],
  };
  turns.unshift({ id: "turn-2", status: "completed", items: [reply()] });
  const snapshot = await channel.snapshot(threadId, {});
  expect(snapshot.interactions).toHaveLength(1);
  expect(snapshot.interactions[0]?.interaction).toMatchObject({
    questions: [{ id: questionId(1), type: "text", prompt: "Anything else?" }],
  });
});

it("rejects wrong-Thread and invalid answers without consuming the question", async () => {
  const { channel, request, answer } = fixture();
  const pending = defined((await channel.snapshot(threadId, {})).interactions[0]);
  expect(pending).toBeDefined();
  await expect(channel.respond(pending.requestId, "another-thread", answer)).rejects.toThrow(
    "does not belong",
  );
  await expect(channel.respond(pending.requestId, threadId, { answers: {} })).rejects.toThrow();
  await expect(
    channel.respond(pending.requestId, threadId, {
      answers: { [questionId()]: { answers: [" "] } },
    }),
  ).rejects.toThrow();
  expect(channel.interactions(threadId)).toHaveLength(1);
  expect(request.mock.calls.some(([method]) => method === "turn/steer")).toBe(false);
});

it("claims concurrent answers once and never resends an uncertain delivery", async () => {
  const { channel, request, answer } = fixture();
  const pending = defined((await channel.snapshot(threadId, {})).interactions[0]);
  expect(pending).toBeDefined();
  const original = defined(request.getMockImplementation());
  request.mockImplementation(async (method, params) => {
    if (method === "turn/steer") throw new Error("Synthetic transport failure");
    return original(method, params);
  });
  const results = await Promise.allSettled([
    channel.respond(pending.requestId, threadId, answer),
    channel.respond(pending.requestId, threadId, answer),
  ]);
  expect(results.some((result) => result.status === "rejected")).toBe(true);
  expect(request.mock.calls.filter(([method]) => method === "turn/steer")).toHaveLength(1);
  await channel.snapshot(threadId, {});
  await expect(channel.respond(pending.requestId, threadId, answer)).rejects.toThrow("unknown");
});

it("keeps a question answerable after an explicit native validation refusal", async () => {
  const { channel, request, answer } = fixture();
  const pending = defined((await channel.snapshot(threadId, {})).interactions[0]);
  const original = defined(request.getMockImplementation());
  request.mockImplementation(async (method, params) =>
    method === "turn/steer"
      ? { error: { code: -32600, message: "active Turn changed" } }
      : original(method, params),
  );
  await expect(channel.respond(pending.requestId, threadId, answer)).rejects.toThrow(
    "active Turn changed",
  );
  expect(channel.interactions(threadId)).toHaveLength(1);
  request.mockImplementation(original);
  await expect(channel.respond(pending.requestId, threadId, answer)).resolves.toBe(true);
});

it("does not deliver an answer after the Host resets during the native refresh", async () => {
  const { channel, request, answer } = fixture();
  const pending = defined((await channel.snapshot(threadId, {})).interactions[0]);
  const original = defined(request.getMockImplementation());
  request.mockImplementation(async (method, params) => {
    if (method === "thread/turns/list") channel.resetGeneration();
    return original(method, params);
  });
  await expect(channel.respond(pending.requestId, threadId, answer)).rejects.toThrow(
    "generation changed",
  );
  expect(request.mock.calls.some(([method]) => method === "turn/steer")).toBe(false);
});

it("ignores ordinary or malformed messages and invalidates IDs after a Host reset", async () => {
  const { channel, observe, answer } = fixture();
  observe({ ...question, delivery: "normal" });
  observe({ ...question, questions: [{ title: "Invalid", options: [1] }] });
  expect(channel.interactions(threadId)).toEqual([]);
  observe(question);
  const pending = defined(channel.interactions(threadId)[0]);
  expect(pending).toBeDefined();
  channel.resetGeneration();
  expect(channel.interactions(threadId)).toEqual([]);
  expect(channel.isStaleRequestId(pending.requestId)).toBe(true);
  expect(await channel.respond(pending.requestId, threadId, answer)).toBe(false);
  observe(question);
  expect(channel.interactions(threadId)[0]?.requestId).not.toBe(pending.requestId);
});

const windowPage = (last: JsonObject, count = 5): JsonObject[] => [
  ...Array.from({ length: count - 1 }, (_, index) => ({
    id: `window-turn-${index}`,
    status: "completed",
    items: [],
  })),
  last,
];
const activeWindow = (): JsonObject[] =>
  windowPage({ id: "window-last", status: "inProgress", items: [] });
const asyncAnswer = { answers: { [questionId()]: { answers: ["Keep"] } } };
const observeIn = (owner: NativeAsyncQuestions, turn: string, item: JsonObject) =>
  owner.observe("item/completed", { threadId, turnId: turn, item });

function ownerFixture() {
  const owner = new NativeAsyncQuestions();
  const request = vi.fn(async (method: string, params: JsonObject): Promise<NativeClientReply> => {
    if (method === "thread/turns/list") return { result: { data: activeWindow() } };
    if (method === "turn/steer") return { result: { turnId: params.expectedTurnId ?? null } };
    return { result: { turn: { id: "started-turn", status: "inProgress" } } };
  });
  return { owner, request };
}

it.each([
  { name: "a full window of Turn IDs", turns: 5, removed: 1, dropId: false },
  { name: "a partial page", turns: 4, removed: 0, dropId: false },
  { name: "a full-length page whose last Turn has no ID", turns: 5, removed: 0, dropId: true },
])("expires questions outside the newest window only for $name", ({ turns, removed, dropId }) => {
  const owner = new NativeAsyncQuestions();
  observeIn(owner, "older-turn", structuredClone(question));
  const last: JsonObject = dropId
    ? { status: "completed", items: [] }
    : { id: "window-last", status: "completed", items: [] };
  expect(owner.captureHistory(threadId)(windowPage(last, turns), { newestWindow: true })).toEqual({
    applied: true,
    removed,
  });
  expect(owner.pending(threadId, "delegate:")).toHaveLength(removed === 1 ? 0 : 1);
});

it("expires only Turns the delegation history proves sit before the newest window", () => {
  const owner = new NativeAsyncQuestions();
  observeIn(owner, "evicted-turn", structuredClone(question));
  observeIn(owner, "running-turn", { ...structuredClone(question), id: "running-call" });
  observeIn(owner, "window-last", { ...structuredClone(question), id: "window-call" });
  // A duplicate ID the window still lists is not an eviction: the window wins.
  const evictedTurnIds = new Set(["evicted-turn", "window-last"]);
  const history = owner.captureHistory(threadId)(
    windowPage({ id: "window-last", status: "completed", items: [] }),
    { evictedTurnIds },
  );
  expect(history).toEqual({ applied: true, removed: 1 });
  expect(owner.pending(threadId, "delegate:").map(({ question: item }) => item.id)).toEqual([
    JSON.stringify(["request_user_input_async", "running-call", 0]),
    JSON.stringify(["request_user_input_async", "window-call", 0]),
  ]);
});

it("keeps a question observed live while the history read it races with", () => {
  const owner = new NativeAsyncQuestions();
  observeIn(owner, "older-turn", structuredClone(question));
  const apply = owner.captureHistory(threadId);
  observeIn(owner, "fresh-turn", { ...structuredClone(question), id: "fresh-call" });
  // The window expires the older question but not the one that arrived mid-read.
  expect(
    apply(windowPage({ id: "window-last", status: "completed", items: [] }), {
      newestWindow: true,
    }),
  ).toEqual({ applied: true, removed: 1 });
  expect(owner.pending(threadId, "delegate:").map(({ question: item }) => item.id)).toEqual([
    JSON.stringify(["request_user_input_async", "fresh-call", 0]),
  ]);
});

it("does not treat a history replay as a live observation", () => {
  const owner = new NativeAsyncQuestions();
  const replayed = [{ id: "older-turn", status: "completed", items: [structuredClone(question)] }];
  expect(owner.captureHistory(threadId)(replayed)).toEqual({ applied: true, removed: 0 });
  expect(owner.pending(threadId, "delegate:")).toHaveLength(1);
  // No live observation ever stamped it, so a later full window still expires it.
  const newest = windowPage({ id: "window-last", status: "completed", items: [] });
  expect(owner.captureHistory(threadId)(newest, { newestWindow: true })).toEqual({
    applied: true,
    removed: 1,
  });
  expect(owner.pending(threadId, "delegate:")).toEqual([]);
});

it("drops a late history read that a newer one already superseded", () => {
  const owner = new NativeAsyncQuestions();
  observeIn(owner, "older-turn", structuredClone(question));
  const newest = windowPage({ id: "window-last", status: "completed", items: [] });
  // The late page still carries the question: replaying it would resurrect the expired item.
  const stale = windowPage({
    id: "older-turn",
    status: "completed",
    items: [structuredClone(question)],
  });
  const early = owner.captureHistory(threadId);
  const late = owner.captureHistory(threadId);
  expect(late(newest, { newestWindow: true, updatedAt: 200 })).toEqual({
    applied: true,
    removed: 1,
  });
  expect(early(stale, { newestWindow: true, updatedAt: 100 })).toEqual({
    applied: false,
    reason: "superseded",
    removed: 0,
  });
  // The stale page neither resurrects the expired question nor rolls the sync stamp back.
  expect(owner.pending(threadId, "delegate:")).toEqual([]);
  expect(owner.hasFreshHistorySync(threadId, 60_000, 200)).toBe(true);
  expect(owner.hasFreshHistorySync(threadId, 60_000, 100)).toBe(false);
});

it("retries once and delivers when a concurrent read wins the reconcile", async () => {
  const { owner, request } = ownerFixture();
  observeIn(owner, "window-last", structuredClone(question));
  const asked = defined(owner.pending(threadId, "delegate:")[0]);
  const original = defined(request.getMockImplementation());
  let racing = true;
  request.mockImplementation(async (method, params) => {
    if (method === "thread/turns/list" && racing) {
      racing = false;
      owner.captureHistory(threadId)(activeWindow(), { newestWindow: true });
    }
    return original(method, params);
  });
  await expect(
    owner.respond(asked.requestId, threadId, asyncAnswer, "delegate:", request),
  ).resolves.toBe(true);
  expect(request.mock.calls.filter(([method]) => method === "turn/steer")).toHaveLength(1);
  expect(owner.pending(threadId, "delegate:")).toEqual([]);
});

it("refuses retryably instead of dropping an answer every concurrent read wins", async () => {
  const { owner, request } = ownerFixture();
  observeIn(owner, "window-last", structuredClone(question));
  const asked = defined(owner.pending(threadId, "delegate:")[0]);
  const original = defined(request.getMockImplementation());
  request.mockImplementation(async (method, params) => {
    if (method === "thread/turns/list")
      owner.captureHistory(threadId)(activeWindow(), { newestWindow: true });
    return original(method, params);
  });
  await expect(
    owner.respond(asked.requestId, threadId, asyncAnswer, "delegate:", request),
  ).rejects.toMatchObject({ code: -32078 });
  expect(request.mock.calls.some(([method]) => method === "turn/steer")).toBe(false);
  expect(owner.pending(threadId, "delegate:")).toHaveLength(1);
  // No claim leaked from the refusals, so a clean retry still delivers.
  request.mockImplementation(original);
  await expect(
    owner.respond(asked.requestId, threadId, asyncAnswer, "delegate:", request),
  ).resolves.toBe(true);
});

it("returns false without delivering when a concurrent read expires the question", async () => {
  const { owner, request } = ownerFixture();
  observeIn(owner, "window-last", structuredClone(question));
  const asked = defined(owner.pending(threadId, "delegate:")[0]);
  const original = defined(request.getMockImplementation());
  request.mockImplementation(async (method, params) => {
    if (method === "thread/turns/list") {
      // A newer read returns a window that no longer lists this question's Turn.
      const movedOn = windowPage({ id: "other-last", status: "completed", items: [] });
      owner.captureHistory(threadId)(movedOn, { newestWindow: true });
    }
    return original(method, params);
  });
  await expect(
    owner.respond(asked.requestId, threadId, asyncAnswer, "delegate:", request),
  ).resolves.toBe(false);
  expect(
    request.mock.calls.filter(([method]) => method === "turn/steer" || method === "turn/start"),
  ).toEqual([]);
  expect(owner.pending(threadId, "delegate:")).toEqual([]);
});

it("keeps an in-flight answer alive when a full window read lands mid-delivery", async () => {
  const { owner, request } = ownerFixture();
  observeIn(owner, "window-last", structuredClone(question));
  const asked = defined(owner.pending(threadId, "delegate:")[0]);
  const original = defined(request.getMockImplementation());
  const delivering = Promise.withResolvers<void>();
  request.mockImplementation(async (method, params) => {
    if (method === "turn/steer") await delivering.promise;
    return original(method, params);
  });
  const answering = owner.respond(asked.requestId, threadId, asyncAnswer, "delegate:", request);
  await vi.waitFor(() =>
    expect(request.mock.calls.some(([method]) => method === "turn/steer")).toBe(true),
  );
  // The claim is unconfirmed, so a window that no longer lists its Turn cannot withdraw it.
  expect(
    owner.captureHistory(threadId)(
      windowPage({ id: "other-last", status: "inProgress", items: [] }),
      { newestWindow: true },
    ),
  ).toEqual({ applied: true, removed: 0 });
  delivering.resolve();
  await expect(answering).resolves.toBe(true);
  expect(owner.pending(threadId, "delegate:")).toEqual([]);
});

it("keeps a question a revert restored to pending past the newest window", () => {
  const owner = new NativeAsyncQuestions();
  observeIn(owner, "turn-1", structuredClone(question));
  observeIn(owner, "turn-8", reply());
  expect(owner.pending(threadId, "delegate:")).toEqual([]);
  expect(owner.revertLastTurn(threadId, "turn-8")).toBe(true);
  expect(owner.pending(threadId, "delegate:")).toHaveLength(1);
  // The revert restored it, so the immediate post-revert Five-Turn window keeps it pending.
  const newest = windowPage({ id: "window-last", status: "completed", items: [] });
  expect(owner.captureHistory(threadId)(newest, { newestWindow: true })).toEqual({
    applied: true,
    removed: 0,
  });
  expect(owner.pending(threadId, "delegate:")).toHaveLength(1);
  // Answering it again and reverting again restores the same protection.
  observeIn(owner, "turn-9", reply());
  expect(owner.pending(threadId, "delegate:")).toEqual([]);
  expect(owner.revertLastTurn(threadId, "turn-9")).toBe(true);
  expect(owner.pending(threadId, "delegate:")).toHaveLength(1);
});

it("expires a reopened question once its own Turn slides out of the newest window", () => {
  const owner = new NativeAsyncQuestions();
  observeIn(owner, "turn-6", structuredClone(question));
  observeIn(owner, "turn-7", reply());
  expect(owner.pending(threadId, "delegate:")).toEqual([]);
  expect(owner.revertLastTurn(threadId, "turn-7")).toBe(true);
  // The window after revert still lists turn-6, so the question returns to ordinary window rules.
  const sync = (ids: string[], options?: NativeAsyncHistoryOptions) =>
    owner.captureHistory(threadId)(
      ids.map((id) => ({ id, status: "completed", items: [] })),
      options,
    );
  expect(sync(["turn-6", "turn-5", "turn-4", "turn-3", "turn-2"], { newestWindow: true })).toEqual({
    applied: true,
    removed: 0,
  });
  expect(owner.pending(threadId, "delegate:")).toHaveLength(1);
  // Five newer Turns push turn-6 out, so the reopened question expires like any other.
  expect(
    sync(["turn-12", "turn-11", "turn-10", "turn-9", "turn-8"], { newestWindow: true }),
  ).toEqual({
    applied: true,
    removed: 1,
  });
  expect(owner.pending(threadId, "delegate:")).toEqual([]);
});

it.each(["newestWindow", "evictedTurnIds"])(
  "keeps a reopened out-of-window question until the reopening window is pushed out (%s)",
  (mode) => {
    const owner = new NativeAsyncQuestions();
    observeIn(owner, "turn-1", structuredClone(question));
    observeIn(owner, "turn-8", reply());
    expect(owner.pending(threadId, "delegate:")).toEqual([]);
    expect(owner.revertLastTurn(threadId, "turn-8")).toBe(true);
    expect(owner.pending(threadId, "delegate:")).toHaveLength(1);
    const sync = (ids: string[]) => {
      const window = ids.map((id) => ({ id, status: "completed", items: [] }));
      const inWindow = new Set(ids);
      // Delegation lists every surviving Turn before the newest window as provably evicted.
      const evictedTurnIds = new Set(
        ["turn-1", "turn-2", "turn-3", "turn-4", "turn-5", "turn-6", "turn-7"].filter(
          (id) => !inWindow.has(id),
        ),
      );
      return owner.captureHistory(threadId)(
        window,
        mode === "newestWindow" ? { newestWindow: true } : { evictedTurnIds },
      );
    };
    // The window at the moment of the revert does not list turn-1, but keeps the question.
    expect(sync(["turn-7", "turn-6", "turn-5", "turn-4", "turn-3"])).toMatchObject({ removed: 0 });
    expect(owner.pending(threadId, "delegate:")).toHaveLength(1);
    // A single newer Turn still leaves that whole window reachable.
    expect(sync(["turn-9", "turn-7", "turn-6", "turn-5", "turn-4"])).toMatchObject({ removed: 0 });
    expect(owner.pending(threadId, "delegate:")).toHaveLength(1);
    // Five newer Turns push the reopening window out, so the grace ends with it.
    expect(sync(["turn-13", "turn-12", "turn-11", "turn-10", "turn-9"])).toMatchObject({
      removed: 1,
    });
    expect(owner.pending(threadId, "delegate:")).toEqual([]);
  },
);
