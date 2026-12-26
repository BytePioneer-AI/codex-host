import assert from "node:assert/strict";
import { it } from "node:test";
import {
  WEB_REALTIME_TRANSCRIPT_PROJECTION,
  webToolOutputPreviews,
  type ClientThreadSnapshot,
  type WebRealtimeTranscriptProjection,
} from "@codexhost/shared-contracts";
import { ChThreadHistory } from "../src/ch-thread-history.ts";
import { formatThreadAsMarkdown } from "../src/ch-thread-markdown.ts";
import { EXTERNAL_RESUME_TEXT, NATIVE_RESUME_INPUT } from "../src/ch-resume.ts";
import { RpcError } from "../src/transport.ts";
import { FakeChHost } from "./support/ch-host.ts";
import { FakeChChannel } from "./support/ch-channel.ts";
import { TOOL_OUTPUT_PREVIEW } from "../src/tool-output.ts";
import { defined } from "./support/defined.ts";
import type { ChTurn } from "../src/ch-thread-view.ts";

function turns(count: number, start = 0): ChTurn[] {
  return Array.from({ length: count }, (_, index) => {
    const i = index + start;
    return {
      id: `turn-${i}`,
      status: "completed",
      startedAt: 1_700_000_000 + i * 120,
      completedAt: 1_700_000_045 + i * 120,
      items: [
        {
          id: `user-${i}`,
          type: "userMessage",
          content: [{ type: "text", text: `Question ${i}` }],
        },
        { id: `reasoning-${i}`, type: "reasoning", summary: ["Thought"], content: [] },
        {
          id: `tool-${i}`,
          type: "commandExecution",
          command: "pwd",
          aggregatedOutput: "/project",
          exitCode: 0,
        },
        { id: `agent-${i}`, type: "agentMessage", text: `Answer ${i}` },
      ],
    };
  });
}
function fixture(count = 205) {
  const host = new FakeChHost();
  const row = host.add("history", "/project");
  row.turns = turns(count);
  const view = new ChThreadHistory(host, row, "fake", () => {});
  return { host, row, view };
}

it("updates and clears the todo dock when only the Host plan changes", async () => {
  const host = new FakeChChannel();
  const row = host.add("steps", "/project");
  row.turns = turns(1);
  const view = new ChThreadHistory(host, row, "fake", () => {});
  let turnPlan: ClientThreadSnapshot["turnPlan"] = {
    turnId: "turn-0",
    plan: [
      { step: "Read", status: "completed" },
      { step: "Build", status: "inProgress" },
      { step: "Test", status: "pending" },
    ],
  };
  const snapshot = host.snapshot.bind(host);
  host.snapshot = async (id, options) => ({ ...(await snapshot(id, options)), turnPlan });
  await view.refresh();
  assert.deepEqual(view.log.projections.todos, [
    { content: "Read", status: "completed" },
    { content: "Build", status: "in_progress" },
    { content: "Test", status: "pending" },
  ]);
  turnPlan = { turnId: "turn-0", plan: [] };
  await view.refresh();
  assert.deepEqual(view.log.projections.todos, []);
  turnPlan = undefined;
  await view.refresh();
  assert.equal(view.log.projections.todos, null);
});

it("hides marked native resume input in live history, reopened pages, and Markdown", async () => {
  const { host, row } = fixture(7);
  row.modelProvider = "openai";
  const history = new ChThreadHistory(host, row, "codex", () => {});
  const earlierInstruction = "Continue the interrupted task.";
  defined(row.turns[0]?.items[0]).content = [
    {
      ...NATIVE_RESUME_INPUT,
      text: earlierInstruction,
      text_elements: [
        {
          ...NATIVE_RESUME_INPUT.text_elements[0],
          byteRange: { start: 0, end: Buffer.byteLength(earlierInstruction) },
        },
      ],
    },
  ];
  defined(row.turns[6]?.items[0]).content = [NATIVE_RESUME_INPUT];
  const plainText = NATIVE_RESUME_INPUT.text;
  defined(row.turns[5]?.items[0]).content = [{ type: "text", text: plainText }];
  const resumed = defined(row.turns[6]);
  resumed.status = "inProgress";
  row.status = { type: "active" };

  const messages = (view: ChThreadHistory) =>
    view.log.events.filter((event) => event.type === "user/message");
  await history.refresh();
  assert.equal(messages(history).length, 4);
  assert.equal(
    messages(history).filter((event) => JSON.stringify(event.data).includes(plainText)).length,
    1,
  );

  resumed.status = "completed";
  row.status = { type: "idle" };
  const reopened = new ChThreadHistory(host, row, "codex", () => {});
  await reopened.refresh();
  await reopened.loadOlder();
  assert.equal(messages(reopened).length, 5);
  assert.equal(
    messages(reopened).filter((event) => JSON.stringify(event.data).includes(plainText)).length,
    1,
  );
  for (const answer of ["Answer 0", "Answer 6"])
    assert.ok(
      reopened.log.events.some(
        (event) =>
          event.type === "assistant/message" && JSON.stringify(event.data).includes(answer),
      ),
    );
  const { markdown } = formatThreadAsMarkdown(row, row.turns);
  assert.equal(markdown.split(plainText).length - 1, 1);
  assert.ok(!markdown.includes(earlierInstruction));
  assert.match(markdown, /Answer 6/u);
});

it("projects only native speech in order, with live and reopened history sharing the same timeline", async () => {
  const host = new FakeChChannel();
  const row = host.add("voice-thread", "/project");
  row.modelProvider = "openai";
  const handoff = [
    "<realtime_delegation>",
    "  <input>Current &lt;request&gt; &amp; reply.</input>",
    "  <transcript_delta>assistant: Previous reply.",
    "user: Current &lt;request&gt; &amp; reply.</transcript_delta>",
    "</realtime_delegation>",
  ].join("\n");
  const tail = handoff.replace("  <input>", "  <source>transcript_tail_flush</source>\n  <input>");
  const user = (id: string, text: string, clientId: string | null = null) => ({
    id,
    type: "userMessage",
    clientId,
    content: [{ type: "text", text, text_elements: [] }],
  });
  const delegated = user("delegated", handoff);
  const copied = user("typed", handoff, "web-request");
  const assistant = {
    id: "written",
    type: "agentMessage",
    text: "Identical reply",
    phase: "final_answer",
  };
  const duplicate = user("delegated-again", handoff);
  const raw = [delegated, assistant, duplicate, user("tail", tail), copied];
  const turn = {
    id: "turn-voice",
    status: "inProgress",
    items: [delegated],
  };
  row.turns = [turn];
  row.status = { type: "active" };
  const boundary = (type: string) => ({ type, turnId: turn.id });
  const item = (value: object) => ({ type: "item", turnId: turn.id, item: value });
  const speech = (id: string, role: string, text: string) => ({
    type: "realtime",
    item: { type: "transcriptSegment", id, role, text, realtimeSessionId: "call" },
  });
  const spokenRequest = speech("heard", "user", "Current <request> & reply.");
  const spokenReply = speech("spoken", "assistant", "Identical reply");
  const entries = [
    { type: "realtime", item: { type: "realtimeSessionStarted", realtimeSessionId: "call" } },
    boundary("turnStarted"),
  ];
  const request = host.request.bind(host);
  let materialized = false;
  let legacy = false;
  host.request = async <T>(method: string, params: Record<string, unknown>) => {
    if (method === "thread/timeline/list") {
      if (legacy) throw new RpcError("host/method-unavailable", "Timeline requires a newer Host.");
      if (!materialized)
        throw new RpcError("host/rejected", "thread/timeline/list is not supported yet", {
          hostCode: -32601,
        });
      return {
        data: structuredClone(entries),
        nextCursor: null,
      } as T;
    }
    return request<T>(method, params);
  };
  const live = new ChThreadHistory(host, row, "codex", () => {});
  const read = (view: ChThreadHistory) =>
    view.log.projections[WEB_REALTIME_TRANSCRIPT_PROJECTION] as WebRealtimeTranscriptProjection;
  const users = (view: ChThreadHistory) =>
    view.log.events.filter((event) => event.type === "user/message");
  await live.refresh();
  assert.equal(read(live), undefined);
  assert.deepEqual(users(live), []);
  materialized = true;
  entries.push(spokenRequest);
  await live.refresh(false, { reset: false, realtimeTranscriptChanged: true });
  assert.deepEqual(
    read(live).messages.map(({ id }) => id),
    ["call:heard"],
  );
  assert.deepEqual(users(live), []);

  // Rerouted handoffs arrive in the normal Turn read before the timeline indexes them.
  turn.items = raw;
  await live.refresh(false, { reset: false, realtimeTranscriptChanged: true });
  assert.deepEqual(
    read(live).messages.map(({ id }) => id),
    ["call:heard"],
  );
  assert.equal(users(live).length, 1);
  entries.push(
    item(delegated),
    item(assistant),
    spokenReply,
    item(duplicate),
    item(raw[3]!),
    item(copied),
  );
  await live.refresh(false, { reset: false, realtimeTranscriptChanged: true });
  assert.deepEqual(
    read(live).messages.map(({ role, text }) => [role, text]),
    [
      ["user", "Current <request> & reply."],
      ["assistant", "Identical reply"],
    ],
  );
  assert.equal(users(live).length, 1);
  assert.match(JSON.stringify(users(live)[0]?.data), /realtime_delegation/u);
  assert.deepEqual(defined(live.thread.turns[0]).items[0]?.content, delegated.content);
  turn.status = "completed";
  row.status = { type: "idle" };
  // The second identical utterance has a different identity. Replaying either
  // transcript ID must not add a third speech bubble.
  entries.push(
    speech("heard-again", "user", "Current <request> & reply."),
    spokenReply,
    boundary("turnCompleted"),
  );
  await live.refresh(false, { reset: false, realtimeTranscriptChanged: true });
  const reopened = new ChThreadHistory(host, row, "codex", () => {});
  await reopened.refresh();
  assert.deepEqual(read(reopened), read(live));
  assert.deepEqual(
    read(reopened).messages.map(({ id }) => id),
    ["call:heard", "call:spoken", "call:heard-again"],
  );
  const written = defined(
    reopened.log.events.find(
      (event) =>
        event.type === "assistant/message" && JSON.stringify(event.data).includes(assistant.text),
    ),
  );
  assert.ok(read(reopened).messages[0]!.afterSeq < written.seq);
  assert.equal(read(reopened).messages[1]!.afterSeq, written.seq);
  assert.deepEqual(defined(reopened.thread.turns[0]).items[0]?.content, delegated.content);

  // Some saved calls contain only handoffs. If both call boundaries are present,
  // keep that historical input even when the timeline API itself is supported.
  entries.splice(
    0,
    entries.length,
    { type: "realtime", item: { type: "realtimeSessionStarted", realtimeSessionId: "call" } },
    boundary("turnStarted"),
    item(delegated),
    item(assistant),
    item(duplicate),
    item(copied),
    boundary("turnCompleted"),
    { type: "realtime", item: { type: "realtimeSessionClosed", realtimeSessionId: "call" } },
  );
  const olderHistory = new ChThreadHistory(host, row, "codex", () => {});
  await olderHistory.refresh();
  assert.deepEqual(
    read(olderHistory).messages.map(({ id }) => id),
    ["handoff:turn-voice:delegated", "handoff:turn-voice:delegated-again"],
  );

  legacy = true;
  const olderHost = new ChThreadHistory(host, row, "codex", () => {});
  await olderHost.refresh();
  assert.deepEqual(
    read(olderHost).messages.map(({ text }) => text),
    ["Current <request> & reply.", "Current <request> & reply."],
  );
  assert.equal(users(olderHost).length, 1);
});

for (const load of ["loadOlder", "prefetchOlder"] as const) {
  it(`preserves published speech when ${load} cannot yet read the older timeline window`, async () => {
    const host = new FakeChChannel();
    const row = host.add("voice-pagination", "/project");
    row.modelProvider = "openai";
    row.turns = turns(6);
    const speech = (id: string) => ({
      type: "realtime",
      item: { id, type: "transcriptSegment", realtimeSessionId: "call", role: "user", text: id },
    });
    const entries = row.turns.flatMap(({ id }) => [
      { type: "turnStarted", turnId: id },
      speech(id),
      { type: "turnCompleted", turnId: id },
    ]);
    const request = host.request.bind(host);
    let window: "tail" | "fault" | "complete" = "tail";
    let failedRead = false;
    host.request = async <T>(method: string, params: Record<string, unknown>) => {
      if (method !== "thread/timeline/list") return request<T>(method, params);
      if (window === "fault") {
        failedRead = true;
        if (load === "loadOlder") throw new RpcError("host/rejected", "Timeline timed out.");
      }
      return { data: window === "complete" ? entries : entries.slice(3), nextCursor: null } as T;
    };
    const view = new ChThreadHistory(host, row, "codex", () => {});
    const read = () =>
      view.log.projections[WEB_REALTIME_TRANSCRIPT_PROJECTION] as WebRealtimeTranscriptProjection;
    await view.refresh();
    const before = structuredClone(read());
    assert.equal(before.messages.length, 5);
    window = "fault";
    await view[load]();
    assert.equal(failedRead, true);
    assert.equal(view.thread.turns[0]?.id, "turn-0");
    assert.ok(view.log.events.some((event) => JSON.stringify(event.data).includes("Question 0")));
    assert.deepEqual(read(), before);
    window = "complete";
    await view.refresh();
    assert.deepEqual(
      read().messages.map(({ text }) => text),
      row.turns.map(({ id }) => id),
    );
    assert.deepEqual(read().messages.slice(1), before.messages);
  });
}

it("opens only the latest five full Turns, then pages backwards without renumbering the tail", async () => {
  const { host, row, view } = fixture();
  await view.refresh();
  assert.deepEqual(view.thread.turns, row.turns.slice(-5));
  assert.equal(host.requests.filter((r) => r.method === "thread/turns/list").length, 1);
  assert.deepEqual(host.requests[1]?.params, {
    threadId: row.id,
    cursor: null,
    limit: 5,
    sortDirection: "desc",
    itemsView: "full",
  });
  const tail = structuredClone(view.log.events);
  const cursor = view.log.lastSeq;
  let beforeSeq = view.log.firstSeq;
  let pages = 0;
  while (true) {
    const page = await view.olderPage(cursor, beforeSeq);
    pages++;
    const first = (page.records[0] as { event: { seq: number } })?.event.seq;
    assert.ok(first < beforeSeq);
    beforeSeq = first;
    if (!page.hasMore) break;
    assert.ok(pages < 50);
  }
  assert.equal(pages, 40);
  assert.deepEqual(view.thread.turns, row.turns);
  assert.deepEqual(view.log.events.slice(-tail.length), tail);
  assert.equal(view.log.lastSeq, cursor);
  assert.equal(new Set(view.log.events.map((e) => e.seq)).size, view.log.events.length);
  for (let i = 1; i < view.log.events.length; i++)
    assert.equal(view.log.events[i]?.seq, (view.log.events[i - 1]?.seq ?? 0) + 1);
  for (const event of view.log.events)
    for (const source of event.sourceEventSeqs ?? [])
      assert.ok(
        view.log.events.some((e) => e.seq === source),
        "tool references survive prepend",
      );
  assert.ok(host.requests.every((r) => ["thread/read", "thread/turns/list"].includes(r.method)));
});

it("keeps unknown historical outcomes distinct from success without hiding the answer", async () => {
  const { row, view } = fixture(1);
  defined(row.turns[0]).codexhostTurnOutcome = {
    status: "unknown",
    reason: "No native terminal record",
  };
  await view.refresh();
  const end = defined(view.log.events.find((event) => event.type === "turn/end"));
  assert.deepEqual((end.data as { reason: unknown }).reason, { kind: "unknown" });
  assert.ok(
    view.log.events.some(
      (event) =>
        event.type === "assistant/message" && JSON.stringify(event.data).includes("Answer 0"),
    ),
  );
});

it("shows the output of an external resume without publishing its generated input", async () => {
  const { host, row, view } = fixture(7);
  for (const index of [0, 6]) {
    defined(row.turns[index]).items.shift();
  }
  const actualMessage = defined(row.turns[5]?.items[0]);
  actualMessage.content = [{ type: "text", text: EXTERNAL_RESUME_TEXT }];
  actualMessage.clientId = null;
  const resumed = defined(row.turns[6]);
  resumed.status = "inProgress";
  row.status = { type: "active" };

  const userMessages = (history: ChThreadHistory) =>
    history.log.events.filter((event) => event.type === "user/message");
  await view.refresh();
  assert.equal(userMessages(view).length, 4);
  assert.ok(
    userMessages(view).some((event) => JSON.stringify(event.data).includes(EXTERNAL_RESUME_TEXT)),
  );

  resumed.status = "completed";
  row.status = { type: "idle" };
  await view.refresh(true);
  await view.loadOlder();
  assert.equal(userMessages(view).length, 5);
  for (const answer of ["Answer 0", "Answer 6"])
    assert.ok(
      view.log.events.some(
        (event) =>
          event.type === "assistant/message" && JSON.stringify(event.data).includes(answer),
      ),
    );
  const reopened = new ChThreadHistory(host, row, "fake", () => {});
  await reopened.refresh();
  const displayedInputs = (history: ChThreadHistory) =>
    userMessages(history).map((event) => (event.data as { content: unknown }).content);
  assert.deepEqual(displayedInputs(reopened), displayedInputs(view).slice(-4));
});

it("preserves native message times across paging, refreshes and reopening", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const { host, row, view } = fixture(12);
  for (const turn of row.turns)
    turn.items = turn.items.filter((item) => ["userMessage", "agentMessage"].includes(item.type));
  const times = (type: string) =>
    view.log.events.filter((event) => event.type === type).map((event) => event.time);
  const expected = (key: "startedAt" | "completedAt", count: number) =>
    row.turns.slice(-count).map((turn) => Number(turn[key]) * 1000);
  const labels = (history: ChThreadHistory) =>
    Object.values(history.log.projections.codexhostTurnTimes ?? {});
  const expectedLabels = (count: number) =>
    row.turns.slice(-count).map((turn) => ({
      start: Number(turn.startedAt) * 1000,
      end: Number(turn.completedAt) * 1000,
    }));

  await view.refresh();
  assert.deepEqual(times("user/message"), expected("startedAt", 5));
  assert.deepEqual(times("assistant/message"), expected("completedAt", 5));
  assert.deepEqual(times("turn/start"), expected("startedAt", 5));
  assert.deepEqual(times("turn/end"), expected("completedAt", 5));
  assert.equal(view.log.clock, undefined);
  assert.deepEqual(labels(view), expectedLabels(5));

  const tail = structuredClone(view.log.events);
  t.mock.timers.tick(60_000);
  await view.prefetchOlder();
  await view.loadOlder();
  await view.refresh(true);
  assert.deepEqual(times("user/message"), expected("startedAt", 12));
  assert.deepEqual(times("assistant/message"), expected("completedAt", 12));
  assert.deepEqual(view.log.events.slice(-tail.length), tail);
  assert.deepEqual(labels(view), expectedLabels(12));

  const reopened = new ChThreadHistory(host, row, "fake", () => {});
  await reopened.refresh();
  assert.deepEqual(labels(reopened), expectedLabels(5));
  for (const type of ["user/message", "assistant/message"])
    assert.deepEqual(
      reopened.log.events.filter((event) => event.type === type).map((event) => event.time),
      times(type).slice(-5),
    );
  assert.equal(view.log.append("test/notice", {}).time, Date.now());
});

it("uses stable historical fallbacks when native timing is missing or invalid", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const { row, view } = fixture(5);
  Object.assign(defined(row.turns[0]), { startedAt: 0, completedAt: 10 });
  Object.assign(defined(row.turns[1]), { startedAt: null, completedAt: null });
  Object.assign(defined(row.turns[2]), { startedAt: undefined, completedAt: undefined });
  Object.assign(defined(row.turns[3]), { startedAt: NaN, completedAt: -1 });
  Object.assign(defined(row.turns[4]), { startedAt: 20, completedAt: 15 });
  await view.refresh();
  assert.deepEqual(
    view.log.events.filter((event) => event.type === "user/message").map((event) => event.time),
    [0, 10_000, 10_000, 10_000, 20_000],
  );
  assert.deepEqual(
    view.log.events.filter((event) => event.type === "turn/end").map((event) => event.time),
    [10_000, 10_000, 10_000, 10_000, 20_000],
  );
  assert.deepEqual(Object.values(view.log.projections.codexhostTurnTimes ?? {}), [
    { start: 0, end: 10_000 },
    { start: null, end: null },
    { start: null, end: null },
    { start: null, end: null },
    { start: 20_000, end: null },
  ]);

  const untimed = fixture(1);
  Object.assign(defined(untimed.row.turns[0]), { startedAt: null, completedAt: null });
  await untimed.view.refresh();
  assert.ok(untimed.view.log.events.every((event) => event.time === untimed.row.createdAt * 1000));
  assert.deepEqual(Object.values(untimed.view.log.projections.codexhostTurnTimes ?? {}), [
    { start: null, end: null },
  ]);
});

it("publishes only available native boundaries even when the journal needs a fallback", async () => {
  const { row, view } = fixture(2);
  Object.assign(defined(row.turns[0]), { startedAt: 100, completedAt: null });
  Object.assign(defined(row.turns[1]), { startedAt: null, completedAt: 200 });
  await view.refresh();
  assert.deepEqual(Object.values(view.log.projections.codexhostTurnTimes ?? {}), [
    { start: 100_000, end: null },
    { start: null, end: 200_000 },
  ]);
  Object.assign(defined(row.turns[0]), { completedAt: 150 });
  await view.refresh(true);
  assert.deepEqual(Object.values(view.log.projections.codexhostTurnTimes ?? {}), [
    { start: 100_000, end: 150_000 },
    { start: null, end: 200_000 },
  ]);
});

it("does not drain history on refresh and fills new-Turn gaps beyond five Turns", async () => {
  const { host, row, view } = fixture(20);
  await view.refresh();
  await view.refresh();
  assert.equal(host.requests.filter((r) => r.method === "thread/turns/list").length, 1);
  const tail = structuredClone(view.log.events);
  row.turns.push(...turns(12, 20));
  row.updatedAt++;
  await view.refresh();
  assert.deepEqual(view.thread.turns, row.turns.slice(15));
  assert.deepEqual(view.log.events.slice(0, tail.length), tail);
  await view.loadOlder();
  assert.deepEqual(view.thread.turns, row.turns.slice(10));
});

it("refreshes title fallbacks on both full reads and unchanged idle history", async () => {
  const { host, row, view } = fixture(0);
  row.name = "";
  await view.refresh();
  assert.equal(view.log.projections.title, "project");
  const reads = () => host.requests.filter((r) => r.method === "thread/turns/list").length;
  assert.equal(reads(), 1);

  row.name = " \n ";
  row.preview = " First prompt ";
  await view.refresh();
  assert.equal(view.log.projections.title, "First prompt");
  row.name = " Stored title ";
  await view.refresh();
  assert.equal(view.log.projections.title, "Stored title");
  row.name = "";
  row.preview = "";
  row.cwd = "";
  await view.refresh();
  assert.equal(view.log.projections.title, row.id);
  assert.equal(reads(), 1, "title-only updates reuse unchanged idle history");

  row.preview = " Full refresh title ";
  await view.refresh(true);
  assert.equal(view.log.projections.title, "Full refresh title");
  assert.equal(reads(), 2);
});

it("keeps imported branch provenance current on full and unchanged idle reads", async () => {
  const { host, row, view } = fixture(0);
  const source = { harnessId: "pi", nativeSessionId: "native-source" };
  row.codexhostImportSource = source;
  await view.refresh();
  assert.deepEqual(view.log.projections.codexhostImportSource, source);
  const reads = () => host.requests.filter((r) => r.method === "thread/turns/list").length;
  assert.equal(reads(), 1);

  delete row.codexhostImportSource;
  await view.refresh();
  assert.equal(view.log.projections.codexhostImportSource, null);
  assert.equal(reads(), 1, "metadata refresh does not reread unchanged history");

  row.codexhostImportSource = source;
  await view.refresh(true);
  assert.deepEqual(view.log.projections.codexhostImportSource, source);
  assert.equal(reads(), 2);
});

it("coalesces older pages and retries errors without advancing the cursor", async () => {
  const { host, view } = fixture(12);
  await view.refresh();
  host.historyError = "temporary history failure";
  const boundary = view.log.firstSeq;
  await assert.rejects(view.loadOlder(), /temporary history failure/);
  assert.equal(view.log.firstSeq, boundary);
  host.historyError = undefined;
  const before = host.requests.length;
  await Promise.all([view.loadOlder(), view.loadOlder(), view.loadOlder()]);
  assert.equal(host.requests.length - before, 1);
  assert.equal(view.thread.turns.length, 10);
});

it("keeps one Turn and message identity while active output becomes complete", async () => {
  const { row, view } = fixture(6);
  const last = row.turns.at(-1);
  assert.ok(last);
  last.status = "inProgress";
  last.items = [{ id: "a", type: "agentMessage", text: "hello" }];
  row.status.type = "active";
  await view.refresh();
  await view.loadOlder();
  const item = last.items[0];
  assert.ok(item);
  item.text = "hello world";
  last.status = "completed";
  row.status.type = "idle";
  await view.refresh();
  const starts = view.log.events.filter((e) => e.type === "turn/start");
  assert.equal(starts.length, 6);
  assert.equal(new Set(starts.map((e) => (e.data as { turn: number }).turn)).size, 6);
  assert.ok(JSON.stringify(view.log.events).includes("hello world"));
});

it("uses native boundaries for live Turns without applying the replay clock to live updates", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const { row, view } = fixture(1);
  const turn = defined(row.turns[0]);
  turn.status = "inProgress";
  turn.completedAt = null;
  turn.items = [
    { id: "user", type: "userMessage", content: [{ type: "text", text: "Live question" }] },
    { id: "answer", type: "agentMessage", text: "Live answer" },
  ];
  row.status.type = "active";
  await view.refresh();
  assert.equal(
    view.log.events.find((event) => event.type === "user/message")?.time,
    Number(turn.startedAt) * 1000,
  );
  assert.equal(view.log.clock, undefined);

  t.mock.timers.tick(5000);
  turn.items.push({ id: "tool", type: "commandExecution", command: "pwd" });
  await view.refresh();
  assert.equal(view.log.events.find((event) => event.type === "tool/call")?.time, Date.now());

  turn.items.push({ id: "final", type: "agentMessage", text: "Final answer" });
  turn.status = "completed";
  turn.completedAt = 1_800_000_004;
  row.status.type = "idle";
  await view.refresh();
  assert.equal(
    view.log.events.findLast((event) => event.type === "assistant/message")?.time,
    turn.completedAt * 1000,
  );
  assert.equal(view.log.events.at(-1)?.time, turn.completedAt * 1000);
  assert.equal(view.log.clock, undefined);
});

it("handles empty history and new Turns without rereading an unavailable older prefix", async () => {
  const { row, view } = fixture(0);
  await view.refresh();
  assert.equal(view.log.events.length, 0);
  row.turns = turns(2);
  row.updatedAt++;
  await view.refresh();
  assert.equal(view.thread.turns.length, 2);
  assert.equal((await view.olderPage(view.log.lastSeq, view.log.firstSeq)).hasMore, false);
});

it("rejects replaced live Items before appending any replacement output", async () => {
  const { row, view } = fixture(1);
  const turn = row.turns[0];
  assert.ok(turn);
  turn.status = "inProgress";
  row.status.type = "active";
  await view.refresh();
  const events = structuredClone(view.log.events);
  turn.items = turn.items.map((item) => ({ ...item, id: `persisted-${item.id}` }));
  turn.status = "completed";
  row.status.type = "idle";
  await assert.rejects(view.refresh(), { code: "host/items-replaced" });
  assert.deepEqual(view.log.events, events);
});

it("clears the historical clock when projecting a changed transcript fails", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const { row, view } = fixture(1);
  const turn = defined(row.turns[0]);
  turn.status = "inProgress";
  turn.items = [{ id: "answer", type: "agentMessage", text: "Original answer" }];
  row.status.type = "active";
  await view.refresh();
  defined(turn.items[0]).text = "Rewritten answer";
  turn.status = "completed";
  row.status.type = "idle";
  await assert.rejects(view.refresh(), { code: "host/history-changed" });
  assert.equal(view.log.clock, undefined);
  assert.equal(view.log.append("test/notice", {}).time, Date.now());
});

it("preserves identical text from distinct Items when neither Item was replaced", async () => {
  const { row, view } = fixture(1);
  const turn = row.turns[0];
  assert.ok(turn);
  turn.status = "inProgress";
  turn.items = [{ id: "first", type: "agentMessage", text: "Repeated text" }];
  row.status.type = "active";
  await view.refresh();
  turn.items.push({ id: "second", type: "agentMessage", text: "Repeated text" });
  turn.status = "completed";
  row.status.type = "idle";
  await view.refresh();
  assert.equal(JSON.stringify(view.log.events).split("Repeated text").length - 1, 2);
});

it("rejects repeated cursors and rewritten history rather than looping or fabricating continuity", async () => {
  const { host, row, view } = fixture(12);
  await view.refresh();
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "thread/turns/list" && params.cursor)
      return { data: [], nextCursor: params.cursor } as T;
    return request<T>(method, params);
  };
  await assert.rejects(view.loadOlder(), /cursor did not advance/);
  host.request = request;
  row.turns = turns(3);
  row.updatedAt++;
  await assert.rejects(view.refresh(), /history was rewritten/);
});

it("opens an empty history at the wire's empty cursor, then continues from the rendering origin", async () => {
  const { row, view } = fixture(0);
  await view.refresh();
  const frames: Array<{ cursor: number; records: Array<{ event: { seq: number } }> }> = [];
  const follow = () =>
    view.log.follow(
      {
        id: "empty-history-follower",
        closed: false,
        push: (frame: unknown) => {
          const value = frame as { type: string };
          if (value.type === "snapshot") frames.push(frame as (typeof frames)[number]);
        },
        onClose: () => undefined,
        end: () => undefined,
        fail: () => undefined,
      },
      { assistantStream: true },
    );
  follow();
  const empty = defined(frames.at(-1));
  assert.equal(empty.records.length, 0);
  assert.equal(empty.cursor, -1);

  row.turns = turns(1);
  row.updatedAt++;
  await view.refresh();
  follow();
  const filled = defined(frames.at(-1));
  assert.ok(filled.records.length > 0);
  assert.equal(filled.cursor, defined(filled.records.at(-1)).event.seq);
  assert.equal(defined(filled.records[0]).event.seq, 2 ** 40);
});

it("uses hostThreadId for Host requests while preserving display id and empty cwd on the view", async () => {
  const host = new FakeChHost();
  const nativeRow = host.add("native-thread-1", "/remote/secret/path");
  nativeRow.turns = turns(10);
  const displayId = "web-remote:display-id-1";
  const view = new ChThreadHistory(
    host,
    { ...nativeRow, id: displayId, cwd: "" },
    "fake",
    () => {},
    undefined,
    undefined,
    undefined,
    { hostThreadId: nativeRow.id },
  );

  await view.refresh();
  assert.equal(view.thread.id, displayId);
  assert.equal(view.thread.cwd, "");
  assert.equal(view.log.header.id, displayId);
  assert.equal(view.log.header.cwd, "");
  assert.equal(view.thread.turns.length, 5);
  assert.ok(
    host.requests.every((r) => r.params.threadId === nativeRow.id),
    "all Host requests must use native hostThreadId",
  );

  const page = await view.olderPage(view.log.lastSeq, view.log.firstSeq);
  assert.equal(page.hasMore, false);
  assert.equal(view.thread.id, displayId);
  assert.equal(view.thread.cwd, "");
  assert.equal(view.thread.turns.length, 10);

  nativeRow.updatedAt += 1;
  await view.refresh(true);
  assert.equal(view.thread.id, displayId);
  assert.equal(view.thread.cwd, "");
});

it("reloads compacted tool output across stale -32602 cursors and >200 pages without scanning on non-cursor errors", async () => {
  const { host, row, view } = fixture(10);
  const bigOutput = "TAIL-OK-" + "Z".repeat(70_000);
  defined(
    defined(row.turns[0]).items.find((item) => item.type === "commandExecution"),
  ).aggregatedOutput = bigOutput;
  await view.refresh();
  await view.loadOlder();

  const oldestTool = defined(view.log.events.find((event) => event.type === "tool/result"));
  const ref = defined(
    webToolOutputPreviews((oldestTool.data as { meta?: unknown }).meta)[0],
  ).reference;

  // Local host/rejected and remote remote/request-failed with hostCode -32602 fall back to head scan.
  const baseRequest = host.request.bind(host);
  for (const staleCursorError of [
    new RpcError("host/rejected", "cursor anchor is no longer present", { hostCode: -32602 }),
    new RpcError("remote/request-failed", "cursor anchor is no longer present", {
      httpStatus: 400,
      hostCode: -32602,
    }),
  ]) {
    let rejectedOnce = false;
    host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
      if (method === "thread/turns/list" && params.cursor !== null && !rejectedOnce) {
        rejectedOnce = true;
        throw staleCursorError;
      }
      return baseRequest<T>(method, params);
    };
    const loaded = await view.readToolOutput(ref);
    assert.equal(loaded.text, bigOutput);
    assert.equal(rejectedOnce, true);
  }

  // Non-cursor errors propagate immediately without falling back to a head scan.
  for (const nonCursorError of [
    new RpcError("host/rejected", "internal failure", { hostCode: -32603 }),
    new RpcError("host/rejected", "Thread access revoked"),
    new RpcError("remote/request-failed", "Remote peer returned HTTP 500", { httpStatus: 500 }),
    new RpcError("remote/auth-error", "Remote peer rejected the access token", { httpStatus: 401 }),
  ]) {
    const calls: Array<unknown> = [];
    host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
      if (method === "thread/turns/list") {
        calls.push(params.cursor);
        throw nonCursorError;
      }
      return baseRequest<T>(method, params);
    };
    await assert.rejects(view.readToolOutput(ref), { code: nonCursorError.code });
    assert.equal(calls.length, 1, "non-cursor error must not trigger head scan");
  }

  // History deeper than 200 pages (5 turns/page -> 202 pages) still resolves without stale false positive.
  const deep = fixture(1010);
  defined(
    defined(deep.row.turns[0]).items.find((item) => item.type === "commandExecution"),
  ).aggregatedOutput = bigOutput;
  await deep.view.refresh();
  const deepBase = deep.host.request.bind(deep.host);
  // Load all the way to the oldest turn so its tool reference exists, then invalidate its stored cursor.
  while (deep.view.thread.turns.length < deep.row.turns.length) {
    await deep.view.loadOlder();
  }
  const deepOldestTool = defined(
    deep.view.log.events.find((event) => event.type === "tool/result"),
  );
  const deepRef = defined(
    webToolOutputPreviews((deepOldestTool.data as { meta?: unknown }).meta)[0],
  ).reference;
  let invalidated = false;
  deep.host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "thread/turns/list" && params.cursor !== null && !invalidated) {
      invalidated = true;
      throw new RpcError("host/rejected", "cursor anchor is no longer present", {
        hostCode: -32602,
      });
    }
    return deepBase<T>(method, params);
  };
  const deepLoaded = await deep.view.readToolOutput(deepRef);
  assert.equal(deepLoaded.text, bigOutput);
  assert.equal(invalidated, true);
});

it("passes truncateToolOutput: true on realtime snapshots and reloads full tool outputs and diffs on demand", async () => {
  const host = new FakeChChannel();
  const row = host.add("truncated-snapshot", "/project");
  const fullCmdOutput = "CMD-HEAD-" + "A".repeat(75_000) + "-CMD-TAIL";
  const fullMcpOutput = "MCP-HEAD-" + "B".repeat(72_000) + "-MCP-TAIL";
  const fullDiffBody = Array.from({ length: 1200 }, (_, i) => `+line-${i}-${"x".repeat(60)}`).join(
    "\n",
  );
  row.turns = [
    {
      id: "turn-0",
      status: "completed",
      items: [
        { id: "u-0", type: "userMessage", content: [{ type: "text", text: "inspect" }] },
        {
          id: "cmd-0",
          type: "commandExecution",
          status: "completed",
          command: "cat big.log",
          cwd: "/project",
          aggregatedOutput: fullCmdOutput,
          exitCode: 1,
        },
        {
          id: "mcp-0",
          type: "mcpToolCall",
          status: "completed",
          server: "docs",
          tool: "fetch",
          arguments: {},
          result: { content: [{ type: "text", text: fullMcpOutput }] },
        },
        {
          id: "diff-0",
          type: "fileChange",
          status: "completed",
          changes: [
            {
              path: "src/huge.ts",
              kind: { type: "add" },
              diff: `--- /dev/null\n+++ b/src/huge.ts\n@@ -0,0 +1,1200 @@\n${fullDiffBody}\n`,
            },
          ],
        },
        { id: "a-0", type: "agentMessage", text: "Done" },
      ],
    },
  ];

  const view = new ChThreadHistory(host, row, "fake", () => {});
  await view.refresh();
  assert.deepEqual(host.snapshotOptions, [
    { knownTurns: [], truncateToolOutput: true, acknowledgeHistory: true },
  ]);

  // Placeholder mismatch fallback also preserves truncateToolOutput and acknowledgeHistory.
  host.forgeUnchanged = true;
  row.turns.push({
    id: "turn-1",
    status: "completed",
    items: [
      { id: "u-1", type: "userMessage", content: [{ type: "text", text: "next" }] },
      { id: "a-1", type: "agentMessage", text: "ok" },
    ],
  });
  await view.refresh(true);
  assert.equal(host.snapshotOptions.length, 3);
  assert.ok(
    host.snapshotOptions.every(
      (options) => options.truncateToolOutput === true && options.acknowledgeHistory === true,
    ),
  );
  host.forgeUnchanged = false;

  // Both settled oversized tool results in turn-0 expose 8 KiB previews with expandable references.
  const toolResults = view.log.events.filter((event) => event.type === "tool/result");
  const cmdEvent = defined(
    toolResults.find(
      (event) =>
        (event.data as { message?: { source?: { callId?: string } } }).message?.source?.callId ===
        "cmd-0",
    ),
  );
  const mcpEvent = defined(
    toolResults.find(
      (event) =>
        (event.data as { message?: { source?: { callId?: string } } }).message?.source?.callId ===
        "mcp-0",
    ),
  );
  for (const event of [cmdEvent, mcpEvent]) {
    const data = event.data as { meta?: unknown; message: { content: Array<{ text: string }> } };
    assert.equal(defined(data.message.content[0]).text.length, TOOL_OUTPUT_PREVIEW);
    assert.equal(webToolOutputPreviews(data.meta).length, 1);
  }

  const cmdRef = defined(
    webToolOutputPreviews((cmdEvent.data as { meta?: unknown }).meta)[0],
  ).reference;
  const mcpRef = defined(
    webToolOutputPreviews((mcpEvent.data as { meta?: unknown }).meta)[0],
  ).reference;
  assert.equal((await view.readToolOutput(cmdRef)).text, `${fullCmdOutput}\n[exit code: 1]`);
  assert.equal((await view.readToolOutput(mcpRef)).text, fullMcpOutput);

  // Scoped diff read reloads the full untruncated fileChange diff on demand,
  // while Turn summary and projected tool/result meta already carry the full line/byte totals.
  const renderTurn = (cmdEvent.data as { turn: number }).turn;
  const turnChanges = (
    view.log.projections.codexhostTurnChanges as Record<
      number,
      Array<{ path: string; added: number; removed: number }>
    >
  )[renderTurn];
  assert.equal(turnChanges?.length, 1);
  assert.equal(turnChanges?.[0]?.path, "src/huge.ts");
  assert.equal(turnChanges?.[0]?.added, 1200);
  assert.equal(turnChanges?.[0]?.removed, 0);
  const diffEvent = defined(
    toolResults.find(
      (event) =>
        (event.data as { message?: { source?: { callId?: string } } }).message?.source?.callId ===
        "diff-0",
    ),
  );
  const inlineDiffMeta = (
    diffEvent.data as {
      meta?: { diffs?: Array<{ stats?: { added: number; removed: number; bytes: number } }> };
    }
  ).meta?.diffs?.[0];
  assert.equal(inlineDiffMeta?.stats?.added, 1200);
  assert.equal(inlineDiffMeta?.stats?.removed, 0);
  assert.ok((inlineDiffMeta?.stats?.bytes ?? 0) > 64 * 1024);

  const diffs = await view.turnDiffsAsync(renderTurn, "src/huge.ts");
  assert.equal(diffs.length, 1);
  assert.equal(diffs[0]?.newText.split("\n").length, 1200);

  // If loadTurn itself still returns a truncated item (with codexhostTruncated intact),
  // readToolOutput must reject as stale rather than returning preview text stripped of [exit code: N].
  const originalRequest = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "thread/turns/list") {
      const snap = await host.snapshot(row.id, { truncateToolOutput: true });
      return { data: snap.turnsPage.data, nextCursor: null } as T;
    }
    return originalRequest<T>(method, params);
  };
  await assert.rejects(view.readToolOutput(cmdRef), { code: "session/tool-output-stale" });
  host.request = originalRequest;

  // Mutating the underlying Host output invalidates the Host-truncated version check.
  defined(defined(row.turns[0]).items.find((item) => item.id === "cmd-0")).aggregatedOutput =
    "MUTATED-" + "A".repeat(75_000);
  await assert.rejects(view.readToolOutput(cmdRef), { code: "session/tool-output-stale" });
});

it("rejects history as rewritten when native split inserts a Turn before the newest known Turn", async () => {
  // Multi-turn thread: [turn-0, turn-2] -> [turn-0, turn-1, turn-2]
  const multi = fixture(2);
  await multi.view.refresh();
  const [first, last] = multi.row.turns;
  assert.ok(first && last);
  multi.row.turns = [
    first,
    {
      id: "turn-split-mid",
      status: "completed",
      items: [{ id: "u-mid", type: "userMessage", content: [{ type: "text", text: "opening" }] }],
    },
    last,
  ];
  multi.row.updatedAt++;
  await assert.rejects(multi.view.refresh(), { code: "host/history-changed" });

  // Single-turn thread: [turn-0] -> [turn-split-first, turn-0]
  const single = fixture(1);
  await single.view.refresh();
  const only = defined(single.row.turns[0]);
  single.row.turns = [
    {
      id: "turn-split-first",
      status: "completed",
      items: [{ id: "u-first", type: "userMessage", content: [{ type: "text", text: "opening" }] }],
    },
    only,
  ];
  single.row.updatedAt++;
  await assert.rejects(single.view.refresh(), { code: "host/history-changed" });
});

function firstHistoryFixture(start: "new" | "turnSeen") {
  const host = new FakeChChannel();
  const row = host.add("first-history", "/project");
  row.turns = [];
  const hint = { value: start as "new" | "turnSeen" | undefined };
  const view = new ChThreadHistory(host, row, "codex", () => {}, undefined, undefined, undefined, {
    firstHistory: () => hint.value,
  });
  return { host, row, view, hint };
}

it("sends the first-history hint and treats an empty page before any send as a loaded, empty Thread", async () => {
  const { host, view } = firstHistoryFixture("new");
  await view.refresh();
  assert.equal(view.isLoaded, true);
  assert.deepEqual(view.thread.turns, []);
  assert.equal(host.snapshotOptions[0]?.nativeFirstHistory, "new");
});

it("does not publish an empty or shell-only first page once a Turn is known", async () => {
  for (const turnSeen of [true, false]) {
    const { row, view, hint } = firstHistoryFixture(turnSeen ? "turnSeen" : "new");
    if (!turnSeen) row.turns = [{ id: "shell", status: "inProgress", items: [] }];
    await assert.rejects(view.refresh(), { code: "host/initial-history-unavailable" });
    assert.equal(view.isLoaded, false);
    assert.equal(view.ownerSnapshot, undefined);
    assert.equal(view.log.events.length, 0);
    assert.equal(hint.value, turnSeen ? "turnSeen" : "new");
  }
});

it("rereads once as turnSeen when a Turn appears during an empty first read", async () => {
  const { host, row, view, hint } = firstHistoryFixture("new");
  host.delaySnapshot = async () => {
    host.delaySnapshot = undefined;
    hint.value = "turnSeen";
    row.turns = turns(1);
  };
  await view.refresh();
  assert.deepEqual(
    host.snapshotOptions.map((options) => options.nativeFirstHistory),
    ["new", "turnSeen"],
  );
  assert.deepEqual(
    view.thread.turns.map((turn) => turn.id),
    ["turn-0"],
  );
});

it("maps a Host rejection of the hinted read to a final error but keeps connectivity errors retryable", async () => {
  const { host, view } = firstHistoryFixture("turnSeen");
  const reject = (hostCode: number) =>
    Object.assign(host.realtime, {
      snapshot: async () => {
        throw new RpcError("host/rejected", "failed to read C:\secret\rollout.jsonl", { hostCode });
      },
    });
  reject(-32603);
  await assert.rejects(view.refresh(), (error: RpcError) => {
    assert.equal(error.code, "host/initial-history-unavailable");
    assert.deepEqual(error.details, { hostCode: -32603 });
    assert.doesNotMatch(error.message, /secret/);
    return true;
  });
  reject(-32093);
  await assert.rejects(view.refresh(), { code: "host/rejected" });
});

it("sends no hint after the first-turn scope ended", async () => {
  const { host, view, hint } = firstHistoryFixture("new");
  hint.value = undefined;
  host.add("other", "/project");
  await view.refresh();
  assert.equal("nativeFirstHistory" in (host.snapshotOptions[0] ?? {}), false);
});
