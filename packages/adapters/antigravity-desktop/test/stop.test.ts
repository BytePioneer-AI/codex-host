import { randomUUID } from "node:crypto";
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { connect } from "../src/bridge.js";
import { executorBoundary } from "../src/cancel.js";
import { dataRoot, transcriptPath } from "../src/paths.js";
import { canCancel, finishBinding, handleStop, recheckStop } from "../src/stop.js";
import { submission } from "../src/submission.js";

// A Windows reader can hold either file open across receipt publication.
const locked = vi.hoisted(() => ({ file: "" }));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    link: vi.fn(fs.link),
    async unlink(path: string) {
      if (locked.file && path.endsWith(locked.file))
        throw Object.assign(new Error("Locked file"), { code: "EPERM" });
      return fs.unlink(path);
    },
  };
});

const conversationId = randomUUID();
const requestId = randomUUID();
const marker = `[codexhost:${requestId}]`;
const input = {
  source: "USER_EXPLICIT",
  type: "USER_INPUT",
  content: `<USER_REQUEST>\nask\n${marker}\n</USER_REQUEST>`,
};
const model = { source: "MODEL", type: "PLANNER_RESPONSE", content: "answer" };
let home: string;
let pending: string;
let transcript: string;
let completed: string;

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "codexhost-desktop-stop-")));
  pending = join(dataRoot(home), "pending", requestId + ".json");
  transcript = transcriptPath(home, conversationId);
  completed = join(dataRoot(home), "completed");
  for (const dir of [dirname(pending), dirname(transcript), completed]) {
    await mkdir(dir, { recursive: true });
  }
  await bind();
});

afterEach(async () => {
  locked.file = "";
  await rm(home, { recursive: true, force: true });
});

function bind(overrides = {}) {
  return writeFile(
    pending,
    JSON.stringify({ requestId, conversationId, marker, afterStep: -1, ...overrides }),
  );
}

function steps(...entries: object[]) {
  return writeFile(
    transcript,
    entries
      .map((step, step_index) => JSON.stringify({ step_index, status: "DONE", ...step }))
      .join("\n"),
  );
}

function stop(overrides = {}) {
  return handleStop(home, {
    hookEventName: "Stop",
    conversationId,
    rootConversationId: conversationId,
    terminationReason: "NO_TOOL_CALL",
    transcriptPath: transcript,
    fullyIdle: true,
    ...overrides,
  });
}

async function result() {
  return JSON.parse(await readFile(join(completed, requestId + ".json"), "utf8"));
}

function recheck() {
  return recheckStop(home, { requestId, conversationId });
}

it("recovers only the server restart cancellation of the same failed request without a Stop", async () => {
  const base = join(home, ".gemini", "antigravity");
  await mkdir(join(base, "conversations"), { recursive: true });
  const db = new DatabaseSync(join(base, "conversations", conversationId + ".db"));
  const index = new DatabaseSync(join(base, "conversation_summaries.db"));
  const message =
    "[Message] timestamp=2026-01-01T00:02:00Z sender=system priority=MESSAGE_PRIORITY_LOW content=[Notice] All your subagents and background tasks have been stopped due to server restart.";
  const first = {
    ...input,
    step_index: 3,
    content: input.content + "\n<ADDITIONAL_METADATA>old</ADDITIONAL_METADATA>",
  };
  const replay = { ...first, content: first.content.replace("old", "new") };
  const failed = {
    type: "PLANNER_RESPONSE",
    source: "MODEL",
    status: "ERROR",
    error: "unexpected EOF",
    step_index: 4,
  };
  const error = {
    type: "ERROR_MESSAGE",
    source: "SYSTEM",
    error: "API retry failed",
    step_index: 5,
  };
  const notice = {
    type: "SYSTEM_MESSAGE",
    source: "SYSTEM",
    step_index: 4,
    content: "<SYSTEM_MESSAGE>\n" + message + "\n</SYSTEM_MESSAGE>",
  };
  const before = { ...model, step_index: 2 };
  const field = (n: number, value: Buffer | string) => {
    const bytes = Buffer.from(value);
    const encode = (i: number): number[] => (i < 128 ? [i] : [128 | (i & 127), ...encode(i >>> 7)]);
    return Buffer.concat([Buffer.from([...encode(8 * n + 2), ...encode(bytes.length)]), bytes]);
  };
  try {
    await bind({ afterLines: 1, afterStep: 2, executorBoundary: 1 });
    db.exec(
      "CREATE TABLE trajectory_meta(cascade_id);CREATE TABLE executor_metadata(idx INTEGER PRIMARY KEY,data);CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type,status,metadata,step_payload); INSERT INTO executor_metadata VALUES (1,X'08041802'), (2,X'08021804')",
    );
    db.prepare("INSERT INTO trajectory_meta VALUES (?)").run(conversationId);
    db.prepare("INSERT INTO steps VALUES(3,14,3,X'1804',?),(4,101,3,X'1805',?)").run(
      field(19, field(2, "ask\n" + marker)),
      field(
        114,
        Buffer.concat([
          field(1, message),
          field(4, Buffer.concat([field(2, conversationId), field(3, "system")])),
        ]),
      ),
    );
    index.exec(
      "CREATE TABLE conversation_summaries(conversation_id,status,not_fully_idle,step_count,killed,parent_conversation_id,last_user_input_step_index)",
    );
    index
      .prepare(
        "INSERT INTO conversation_summaries VALUES (?,'CASCADE_RUN_STATUS_IDLE',1,5,0,NULL,3)",
      )
      .run(conversationId);
    const checkBusy = async () => {
      await recheck();
      expect(await readdir(completed)).toEqual([]);
    };
    const original = [before, first, failed, error, replay, notice];
    await steps(...original);
    await checkBusy();
    index.exec("UPDATE conversation_summaries SET not_fully_idle=0");
    db.exec("UPDATE executor_metadata SET data=X'08041804' WHERE idx=2");
    await checkBusy();
    db.exec(
      "UPDATE executor_metadata SET data=X'08021804' WHERE idx=2; INSERT INTO steps VALUES(2,132,2,NULL,NULL)",
    );
    await checkBusy();
    db.exec("DELETE FROM steps WHERE idx=2");
    for (const rows of [
      [...original, { ...input, step_index: 5, content: "another message" }],
      [
        before,
        first,
        failed,
        error,
        { ...replay, content: replay.content.replace("ask", "different") },
        notice,
      ],
      [before, first, failed, { ...error, type: "TOOL_RESULT" }, replay, notice],
      [
        before,
        first,
        failed,
        error,
        replay,
        { ...notice, content: notice.content.replace("system ", "someone ") },
      ],
    ]) {
      await steps(...rows);
      await checkBusy();
    }
    await steps(...original);
    await Promise.all([recheck(), recheck()]);
    expect(await result()).toEqual({
      conversationId,
      requestId,
      status: "cancelled",
      reply: "",
      restartInputStep: 3,
    });
    expect(await readdir(dirname(pending))).toEqual([]);
  } finally {
    db.close();
    index.close();
  }
});

it("recovers a lost cancellation Hook only after the same native invocation is fully idle", async () => {
  const base = join(home, ".gemini", "antigravity");
  await mkdir(join(base, "conversations"), { recursive: true });
  const db = new DatabaseSync(join(base, "conversations", conversationId + ".db"));
  const index = new DatabaseSync(join(base, "conversation_summaries.db"));
  try {
    await bind({ afterLines: 1, afterStep: 0, executorBoundary: 0 });
    const log = [
      model,
      input,
      { ...model, tool_calls: [{ name: "run_command" }] },
      { type: "GENERIC", source: "MODEL", status: "RUNNING" },
      { ...model, tool_calls: [{ name: "update_steps" }] },
      { type: "GENERIC", source: "MODEL" },
    ];
    await steps(...log);
    db.exec(
      "CREATE TABLE trajectory_meta(cascade_id); CREATE TABLE executor_metadata(idx INTEGER PRIMARY KEY,data); " +
        "CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type,status,metadata,step_payload); " +
        "INSERT INTO executor_metadata VALUES (0,X'08021800'),(1,X'08021805'); " +
        "INSERT INTO steps VALUES(2,15,3,NULL,NULL),(3,132,2,NULL,NULL),(4,15,3,NULL,NULL),(5,132,3,NULL,NULL)",
    );
    db.prepare("INSERT INTO trajectory_meta VALUES (?)").run(conversationId);
    const body = Buffer.from("ask\n" + marker);
    db.prepare("INSERT INTO steps VALUES (1,14,3,X'1804',?)").run(
      Buffer.concat([Buffer.from([154, 1, body.length + 2, 18, body.length]), body]),
    );
    index.exec(
      "CREATE TABLE conversation_summaries(conversation_id,status,not_fully_idle,step_count,killed,parent_conversation_id,last_user_input_step_index)",
    );
    index
      .prepare(
        "INSERT INTO conversation_summaries VALUES (?,'CASCADE_RUN_STATUS_IDLE',0,6,0,NULL,1)",
      )
      .run(conversationId);
    const busy = async () => {
      await recheck();
      expect(await readdir(completed)).toEqual([]);
    };
    await busy();
    db.exec("UPDATE steps SET status=3 WHERE idx=3");
    index
      .prepare(
        "INSERT INTO conversation_summaries VALUES (?,'CASCADE_RUN_STATUS_RUNNING',1,2,0,?,0)",
      )
      .run(randomUUID(), conversationId);
    await busy();
    index.exec("DELETE FROM conversation_summaries WHERE parent_conversation_id IS NOT NULL");
    db.exec("INSERT INTO executor_metadata VALUES (2,X'1805')");
    await busy();
    db.exec(
      "DELETE FROM executor_metadata WHERE idx=2; UPDATE executor_metadata SET data=X'08041805' WHERE idx=1",
    );
    await busy();
    db.exec(
      "UPDATE executor_metadata SET data=X'08021805' WHERE idx=1; UPDATE steps SET step_type=14 WHERE idx=5",
    );
    await busy();
    db.exec("UPDATE steps SET step_type=132 WHERE idx=5");
    await steps(model, { ...input, content: "different\n" + marker }, ...log.slice(2));
    await busy();
    for (const later of [taskNotice(3, false), { ...input, step_index: 1 }]) {
      await steps(...log.slice(0, -1), later);
      await busy();
    }
    await steps(...log, input);
    await busy();
    await steps(...log);
    await Promise.all([recheck(), recheck()]);
    expect(await result()).toEqual({ conversationId, requestId, status: "cancelled", reply: "" });
    expect(await readdir(dirname(pending))).toEqual([]);
  } finally {
    db.close();
    index.close();
  }
});

function taskNotice(index: number, done: boolean, id: string = conversationId) {
  const sender = `${id}/task-${index}`;
  const content = done
    ? `Task id "${sender}" finished with result:\nOK`
    : "Background command is still running after 1200s: example";
  return {
    type: "SYSTEM_MESSAGE",
    source: "SYSTEM",
    content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-01-01T01:02:03Z sender=${sender} priority=MESSAGE_PRIORITY_HIGH content=${content}\n</SYSTEM_MESSAGE>`,
  };
}

const running = { type: "GENERIC", source: "MODEL", status: "RUNNING" };

it.each(["task", "tool"])(
  "waits for both a task and a same-numbered tool when the %s finishes first",
  async (first) => {
    const tool = { ...running, type: "RUN_COMMAND" };
    const done = { ...tool, step_index: 1, status: "DONE" };
    const task = taskNotice(1, true);
    const partial = [input, tool, taskNotice(1, false), first === "task" ? task : done];
    await steps(...partial, { ...model, content: "progress" });
    await stop();
    expect(await readdir(completed)).toEqual([]);
    await steps(...partial, first === "task" ? done : task, model);
    await recheck();
    expect(await result()).toMatchObject({ status: "succeeded", reply: "answer" });
  },
);

it("keeps the same follow-up across concurrent task notices and publishes only the final answer", async () => {
  await bind({ afterLines: 1 });
  const progress = taskNotice(2, false);
  const finished = taskNotice(3, true);
  const partial = [
    model,
    input,
    running,
    running,
    { ...model, content: "progress" },
    { ...progress, content: progress.content.replace("example", "grep '[codexhost:'") },
    { ...finished, content: finished.content.replace("OK", 'const marker = "[codexhost:" + id;') },
    { ...model, content: "still working" },
  ];
  await steps(...partial);
  await stop({ lastUserInput: input.content });
  expect(await readdir(completed)).toEqual([]);
  await steps(...partial, taskNotice(2, true), { ...model, tool_calls: [{ name: "check" }] });
  await recheck();
  expect(await readdir(completed)).toEqual([]);
  await steps(...partial, taskNotice(2, true), model);
  await Promise.all([stop(), stop(), recheck()]);
  expect(await result()).toMatchObject({
    requestId,
    conversationId,
    reply: "answer",
    status: "succeeded",
  });
  expect(await readdir(dirname(pending))).toEqual([]);
});

it("does not settle a running tool, a different request, or a message quoting the marker", async () => {
  await bind({ afterLines: 1 });
  const other = taskNotice(1, true, randomUUID());
  const own = taskNotice(1, true);
  for (const step of [
    running,
    other,
    { ...own, content: own.content.replace("2026-01-01T01:02:03Z", "invalid") },
    { ...own, content: own.content.replace('task-1" finished', 'task-2" finished') },
    { ...input, content: "another question" },
    { ...other, content: "[codexhost:" + randomUUID() + "]" },
    { ...other, content: other.content.replace("OK", marker) },
    {
      ...taskNotice(1, true),
      content: taskNotice(1, true).content.replace("OK", "[codexhost:" + randomUUID() + "]"),
    },
  ]) {
    await steps(model, input, taskNotice(1, true), step, model);
    await stop();
    expect(await readdir(completed)).toEqual([]);
  }
  await steps(model, { ...input, content: marker + "\nquoted text" }, model);
  await stop({ lastUserInput: input.content });
  expect(await readdir(completed)).toEqual([]);
});

it.each(["early", "first", "follow-up", "running", "tool"])(
  "recovers a delayed final reply after the %s Stop has exited",
  async (when) => {
    const prior = when === "follow-up" ? [model] : [];
    if (when === "early") await bind({ conversationId: undefined });
    else {
      await bind({ afterLines: prior.length });
      if (when === "running") await steps(input, { ...model, status: "RUNNING" });
      else if (when === "tool") await steps(input, { ...model, tool_calls: [{ name: "search" }] });
      else await steps(...prior, input);
    }
    await stop(when === "follow-up" ? { lastUserInput: input.content } : {});
    if (when === "early") {
      await bind();
      await finishBinding(home, requestId, conversationId);
    }
    expect(await readdir(completed)).toEqual([]);
    await steps(...prior, input, { ...model, tool_calls: [{ name: "search" }] });
    await recheck();
    expect(await readdir(completed)).toEqual([]);
    await steps(...prior, input, { ...model, tool_calls: [{ name: "search" }] }, model);
    await recheck();
    expect(await result()).toMatchObject({ status: "succeeded", reply: "answer" });
    expect(await readdir(dirname(pending))).toEqual([]);
  },
);

it.each(["pending", "temp"])(
  "preserves the publication result when %s cleanup is denied",
  async (file) => {
    await steps(input, model);
    locked.file = file === "pending" ? pending : ".tmp";
    if (file === "temp") {
      vi.mocked(link).mockRejectedValueOnce(
        Object.assign(new Error("No space"), { code: "ENOSPC" }),
      );
      await expect(stop()).rejects.toMatchObject({ code: "ENOSPC" });
      await expect(result()).rejects.toMatchObject({ code: "ENOENT" });
      await recheck();
      expect(await readdir(dirname(pending))).toEqual([]);
    } else await stop();
    expect(await result()).toMatchObject({ status: "succeeded", reply: "answer" });
  },
);

it("retries only the follow-up planner confirmed by the live transcript-only Stop", async () => {
  await bind({ afterLines: 1 });
  await steps(model, input, model);
  vi.mocked(link).mockRejectedValueOnce(Object.assign(new Error("Busy"), { code: "EBUSY" }));
  await expect(stop()).rejects.toMatchObject({ code: "EBUSY" });
  await steps(model, input, { ...model, content: "replaced" });
  await recheck();
  expect(await readdir(completed)).toEqual([]);
  await steps(model, input, model, { ...model, content: "other" });
  await recheck();
  expect(await readdir(completed)).toEqual([]);
  await steps(model, input, model);
  await recheck();
  expect(await result()).toMatchObject({ requestId, status: "succeeded", reply: "answer" });
  expect(await readdir(dirname(pending))).toEqual([]);
});

it("publishes only the final visible reply once, including simultaneous Stop calls", async () => {
  await steps(
    input,
    { ...model, content: "progress" },
    { type: "TOOL_RESULT", content: "internal" },
    { ...model, thinking: "private" },
  );
  await Promise.all(Array.from({ length: 8 }, () => stop()));
  expect(await readdir(dirname(pending))).toEqual([]);
  await stop({ terminationReason: "ERROR" });
  expect(await readdir(completed)).toEqual([requestId + ".json"]);
  expect(await result()).toEqual({
    requestId,
    conversationId,
    status: "succeeded",
    reply: "answer",
  });
});

it("matches a new trajectory even if its step numbers restart", async () => {
  await bind({ afterStep: 55, afterLines: 1 });
  await steps({ type: "CHECKPOINT" }, input, model);
  await stop();
  expect(await result()).toMatchObject({ status: "succeeded", reply: "answer" });
});

it("uses the visible transcript when App 2.41 reports the full log path", async () => {
  await steps(input, model);
  await stop({ transcriptPath: join(dirname(transcript), "transcript_full.jsonl") });
  expect(await result()).toMatchObject({ status: "succeeded", reply: "answer" });
});

it("requires a matching top-level App event and a fully idle answer", async () => {
  await steps(input, model);
  await stop({ rootConversationId: randomUUID() });
  await stop({ hookEventName: "PostInvocation" });
  await stop({ transcriptPath: transcript.replace("antigravity", "antigravity-cli") });
  await stop({ conversationId: "../invalid", rootConversationId: "../invalid" });
  await stop({ fullyIdle: false });
  await stop({ lastUserInput: `[codexhost:${randomUUID()}]` });
  expect(await readdir(completed)).toEqual([]);
});

it("ignores an unmarked Stop belonging to the superseding App input", async () => {
  await steps(input, model, { ...input, content: "next" }, { ...model, content: "new reply" });
  await stop({ lastUserInput: "next" });
  await recheck();
  expect(await readdir(completed)).toEqual([]);
});

it.each([
  ["answer", "succeeded"],
  ["", "failed"],
])(
  "keeps the deferred '%s' result when the App has appended a new input",
  async (reply, status) => {
    await bind({ afterLines: 1 });
    await steps(model, input);
    await stop({ lastUserInput: input.content });
    expect(await readdir(completed)).toEqual([]);
    const next = [
      { ...input, content: "new question" },
      { ...model, content: "new reply" },
    ];
    await steps(model, input, { ...model, tool_calls: [{ name: "search" }] }, ...next);
    await recheck();
    expect(await readdir(completed)).toEqual([]);
    await steps(model, input, { ...model, content: reply }, ...next);
    await recheck();
    expect(await result()).toMatchObject({ reply, status });
  },
);

it.each(["after the hook", "during the hook"])(
  "recovers an unmarked first Stop if the App appends a new input %s",
  async (when) => {
    await steps(input);
    const callback = stop();
    if (when === "after the hook") await callback;
    else await delay(125);
    const next = [
      { ...input, content: "next" },
      { ...model, content: "new reply" },
    ];
    if (when === "during the hook") {
      await steps(input, model, ...next);
      await callback;
      expect(await result()).toMatchObject({ requestId, status: "succeeded", reply: "answer" });
      return;
    }
    for (const progress of [
      { ...model, tool_calls: [{ name: "search" }] },
      { type: "TOOL_RESULT", content: "private" },
    ]) {
      await steps(input, progress, ...next);
      await recheck();
      expect(await readdir(completed)).toEqual([]);
    }
    await steps(input, model, ...next);
    await stop({ lastUserInput: "next", terminationReason: "USER_CANCELED" });
    await recheck();
    expect(await result()).toMatchObject({ requestId, status: "succeeded", reply: "answer" });
    expect(await readdir(dirname(pending))).toEqual([]);
  },
);

it("preserves the matched turn through SDK reminders, including after the final reply", async () => {
  const reminder = { type: "SYSTEM_MESSAGE", source: "SYSTEM_SDK", content: "Remember to lint" };
  await steps(input, { ...reminder, content: "[codexhost:" + randomUUID() + "]" }, model);
  await stop({ lastUserInput: input.content });
  expect(await readdir(completed)).toEqual([]);
  await steps(input, { ...reminder, source: "SYSTEM" }, model);
  await recheck();
  expect(await readdir(completed)).toEqual([]);
  await steps(input, reminder, { ...model, tool_calls: [{ name: "search" }] }, reminder);
  await recheck();
  expect(await readdir(completed)).toEqual([]);
  await steps(input, reminder, model, reminder);
  await recheck();
  expect(await result()).toMatchObject({ status: "succeeded", reply: "answer" });
});

it("excludes old steps, marker echoes, and unrelated later user messages", async () => {
  await bind({ afterStep: 1 });
  await steps(input, model, { ...model, content: marker }, model);
  await stop();
  await steps(input, model, input, model, { ...input, content: "different question" }, model);
  await stop();
  expect(await readdir(completed)).toEqual([]);
});

it.each(["immediate", "delayed"])(
  "fails closed for a %s terminal Stop with only progress and tool output",
  async (when) => {
    if (when === "delayed") {
      await steps(input, { ...model, status: "RUNNING" });
      await stop();
      await recheck();
      expect(await readdir(completed)).toEqual([]);
    }
    await steps(input, model, { type: "TOOL_RESULT", content: "internal" });
    if (when === "delayed") await recheck();
    else await stop();
    expect(await result()).toMatchObject({ status: "failed", reply: "" });
    expect(await readdir(dirname(pending))).toEqual([]);
  },
);

it.each([
  ["USER_CANCELED", "cancelled", "CANCELED", false],
  ["ERROR", "failed", "ERROR", false],
  ["USER_CANCELED", "cancelled", "CANCELED", true],
  ["ERROR", "failed", "ERROR", true],
] as const)(
  "requires matching delayed %s evidence (%s, %s) for an unmarked follow-up, later input: %s",
  async (terminationReason, status, terminal, later) => {
    await bind({ afterLines: 1 });
    await steps(model, input);
    await stop({ terminationReason });
    await steps(model, input, { ...model, status: "RUNNING" });
    await recheck();
    expect(await readdir(completed)).toEqual([]);
    const next = later
      ? [
          { ...input, content: "manual" },
          { ...model, status: terminal },
        ]
      : [];
    await steps(
      model,
      input,
      { type: later ? "RUN_COMMAND" : "TOOL_RESULT", source: "MODEL", status: terminal },
      ...next,
    );
    await recheck();
    expect(await readdir(completed)).toEqual([]);
    if (later) {
      await steps(model, input, model, ...next);
      await recheck();
      expect(await readdir(completed)).toEqual([]);
    }
    await steps(model, input, { ...model, status: terminal }, ...next);
    await recheck();
    expect(await result()).toMatchObject({ requestId, conversationId, status, reply: "" });
    expect(await readdir(dirname(pending))).toEqual([]);
  },
);

it.each([
  ["USER_CANCELED", "cancelled", "early"],
  ["ERROR", "failed", "early"],
  ["USER_CANCELED", "cancelled", "follow-up"],
  ["ERROR", "failed", "follow-up"],
] as const)(
  "retains %s for a %s receipt until the matching input is visible (%s)",
  async (terminationReason, status, when) => {
    const early = when === "early";
    const prior = early ? [] : [model];
    if (early) await bind({ conversationId: undefined });
    else await bind({ afterLines: prior.length });
    await stop({ terminationReason, lastUserInput: input.content });
    if (early) {
      await bind();
      await finishBinding(home, requestId, conversationId);
    }
    await steps(...prior, { ...input, content: `[codexhost:${randomUUID()}]` });
    await recheck();
    expect(await readdir(completed)).toEqual([]);
    await steps(...prior, input);
    await Promise.all([recheck(), recheck()]);
    expect(await result()).toMatchObject({ requestId, conversationId, status, reply: "" });
    expect(await readdir(dirname(pending))).toEqual([]);
  },
);

it.each([
  ["USER_CANCELED", "cancelled"],
  ["ERROR", "failed"],
  ["MAX_TOKEN_BUDGET_EXCEEDED", "failed"],
])(
  "maps %s without forwarding prior messages or native errors",
  async (terminationReason, status) => {
    await steps(input, model);
    await stop({ terminationReason, error: "sensitive detail" });
    const value = await result();
    expect(value).toMatchObject({ requestId, conversationId, reply: "", status });
    expect(JSON.stringify(value)).not.toContain("sensitive detail");
  },
);

it("waits for Sidecar binding on fast first responses and accepts the documented home shorthand", async () => {
  await bind({ conversationId: undefined });
  await steps(
    {
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      content: `<SYSTEM_MESSAGE>\n${marker}\n</SYSTEM_MESSAGE>`,
    },
    model,
  );
  const task = stop({
    transcriptPath: `~/.gemini/antigravity/brain/${conversationId}/.system_generated/logs/transcript.jsonl`,
  });
  await delay(25);
  expect(await readdir(completed)).toEqual([]);
  await bind();
  await task;
  expect(await result()).toMatchObject({ status: "succeeded", reply: "answer" });
});

it("skips a stale binding left behind after a successful publication", async () => {
  const stale = "00000000-0000-0000-0000-000000000000";
  const receipt = { requestId: stale, conversationId, status: "succeeded", reply: "prior" };
  await writeFile(join(completed, stale + ".json"), JSON.stringify(receipt));
  await writeFile(
    join(dirname(pending), stale + ".json"),
    JSON.stringify({
      requestId: stale,
      conversationId,
      marker: "[codexhost:" + stale + "]",
      afterStep: -1,
    }),
  );
  await steps(input, model);
  await stop();
  expect(await result()).toMatchObject({ status: "succeeded", reply: "answer" });
  expect(JSON.parse(await readFile(join(completed, stale + ".json"), "utf8"))).toEqual(receipt);
});

it("accepts an empty completed planner as evidence for an unmarked follow-up", async () => {
  await bind({ afterLines: 1 });
  const prior = [model, input];
  await steps(...prior, { ...model, tool_calls: [{ name: "search" }] }, { type: "TOOL_RESULT" });
  await stop();
  expect(await readdir(completed)).toEqual([]);
  await steps(...prior, { type: "TOOL_RESULT" });
  await stop();
  expect(await readdir(completed)).toEqual([]);
  await steps(...prior, { ...model, content: "", tool_calls: [] });
  await stop();
  expect(await result()).toMatchObject({ requestId, status: "failed", reply: "" });
});

it("uses only a terminal planner error for a normal Stop on transcript-only profiles", async () => {
  await bind({ afterLines: 1 });
  await steps(model, input, { type: "TOOL_RESULT", status: "ERROR" });
  await stop();
  expect(await readdir(completed)).toEqual([]);
  await steps(model, input, { ...model, status: "ERROR", content: "private" });
  await stop();
  expect(await result()).toMatchObject({ requestId, status: "failed", reply: "" });
});

it("keeps the next turn active when a delayed, unmarked Stop sees only its input", async () => {
  await bind({ afterLines: 1 });
  await steps(model, input);
  await stop();
  expect(await readdir(completed)).toEqual([]);
  await stop({ lastUserInput: "truncated", terminationReason: "USER_CANCELED" });
  expect(await readdir(completed)).toEqual([]);
  await steps(model, input, model);
  await recheck();
  expect(await readdir(completed)).toEqual([]);
  await stop();
  expect(await result()).toMatchObject({ status: "succeeded", reply: "answer" });
});

it.each([
  "before",
  "after",
  "before a later App input",
  "peer cancellation ahead of the transcript",
  "marked progress",
  "marked first progress",
  "unmarked first progress",
  "interrupt after termination",
  "cancel after a later App input",
  "delayed normal reply",
  "answered before an agent message",
  "answered before a new input",
  "new input already visible at Stop",
  "duplicate normal Stop",
  "terminal planner error",
  "SDK reminders",
  "SDK reminders before a later App input",
])("correlates each Stop and interrupt with its own executor (%s)", async (when) => {
  const dir = join(home, ".gemini", "antigravity", "conversations");
  await mkdir(dir);
  const db = new DatabaseSync(join(dir, conversationId + ".db"));
  try {
    db.exec(`
      CREATE TABLE trajectory_meta(cascade_id TEXT);
      CREATE TABLE executor_metadata(idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_payload BLOB, step_type INTEGER, status INTEGER);
    `);
    db.prepare("INSERT INTO trajectory_meta VALUES (?)").run(conversationId);
    expect(await executorBoundary(home, conversationId)).toBe(-1);
    const put = db.prepare("INSERT OR REPLACE INTO executor_metadata VALUES (?,?)");
    // Step indices restarted. The previous executor also ended in a cancellation.
    put.run(0, Buffer.from([8, 2, 24, 55]));
    const save = db.prepare("INSERT OR REPLACE INTO steps VALUES (1,?,14,3)");
    save.run(Buffer.from(marker));
    const boundary = await executorBoundary(home, conversationId);
    expect(boundary).toBe(0);
    await bind({ afterLines: 1, afterStep: 55, executorBoundary: boundary });
    await steps({ ...model, step_index: 55 }, input);
    if (when === "interrupt after termination") {
      const interrupt = () => canCancel(home, { requestId, conversationId });
      db.exec("INSERT INTO steps VALUES(2,'answer',15,3)");
      put.run(1, Buffer.from([24, 2]));
      expect(await interrupt()).toBe(true);
      put.run(1, Buffer.from([8, 4, 24, 2]));
      expect(await interrupt()).toBe(false);
      return;
    }
    if (when.endsWith("progress")) {
      if (when.includes("first")) await bind();
      const progress = { ...model, content: "progress" };
      await steps(model, input, progress);
      db.exec("INSERT INTO steps VALUES(2,'progress',15,3),(3,'answer',15,3)");
      put.run(1, Buffer.from([8, 4, 24, 3]));
      const index = new DatabaseSync(join(dirname(dir), "conversation_summaries.db"));
      try {
        index.exec(
          "CREATE TABLE conversation_summaries(conversation_id, status, not_fully_idle, step_count)",
        );
        index
          .prepare("INSERT INTO conversation_summaries VALUES (?, 'CASCADE_RUN_STATUS_IDLE', 0, 4)")
          .run(conversationId);
      } finally {
        index.close();
      }
      await stop(when === "unmarked first progress" ? {} : { lastUserInput: input.content });
      expect(await readdir(completed)).toEqual([]);
      await recheck();
      expect(await readdir(completed)).toEqual([]);
      await steps(model, input, progress, model);
      await recheck();
      expect(await result()).toMatchObject({ status: "succeeded", reply: "answer" });
      return;
    }
    if (
      when === "answered before an agent message" ||
      when === "peer cancellation ahead of the transcript"
    ) {
      await stop({ lastUserInput: input.content });
      const header = "[Message] sender=peer priority=MESSAGE_PRIORITY_HIGH content=";
      const next = { type: "SYSTEM_MESSAGE", source: "SYSTEM", content: header + "new task" };
      await steps(model, input, model, next, { ...model, content: "new answer" });
      db.exec("ALTER TABLE steps ADD COLUMN metadata BLOB");
      db.exec("INSERT INTO steps VALUES(2,'answer',15,3,NULL),(4,'new answer',15,3,NULL)");
      const message = (kind: string, prefix = header) => {
        const text = Buffer.from(prefix + "new task");
        const body = Buffer.concat([
          Buffer.from([10, text.length]),
          text,
          Buffer.from([26, kind.length]),
          Buffer.from(kind),
        ]);
        // CortexStep.system_message (114), with message (1) and event_type (3).
        const payload = Buffer.concat([Buffer.from([146, 7, body.length]), body]);
        db.prepare("INSERT OR REPLACE INTO steps VALUES(3,?,101,3,X'1805')").run(payload);
      };
      if (when === "peer cancellation ahead of the transcript") {
        await steps(model, input, model);
        message("agent_message");
        put.run(1, Buffer.from([8, 4, 24, 2]));
        put.run(2, Buffer.from([8, 2, 24, 4]));
        await stop({ terminationReason: "USER_CANCELED" });
        await recheck();
        expect(await readdir(completed)).toEqual([]);
        await stop({ terminationReason: "USER_CANCELED", lastUserInput: input.content });
        expect(await readdir(completed)).toEqual([]);
        await steps(model, input, model, next, { ...model, status: "CANCELED" });
        await recheck();
        expect(await result()).toMatchObject({ status: "succeeded", reply: "answer" });
        return;
      }
      put.run(2, Buffer.from([24, 4]));
      message("agent_message");
      await recheck();
      expect(await readdir(completed)).toEqual([]);
      put.run(1, Buffer.from([8, 4, 24, 2]));
      message("task_notification");
      await recheck();
      expect(await readdir(completed)).toEqual([]);
      message("agent_message", header.replace("peer", "other"));
      await recheck();
      expect(await readdir(completed)).toEqual([]);
      message("agent_message");
      await recheck();
      expect(await result()).toMatchObject({ requestId, status: "succeeded", reply: "answer" });

      // A manual App input has no Host receipt. Its answer, tools and usage
      // still end at this native invocation boundary.
      const client = await connect(home, home, conversationId);
      const manual = { ...input, content: "original" };
      const answer = { ...model, input_tokens: 3, output_tokens: 1 };
      const later = { ...model, content: "other answer", input_tokens: 6, output_tokens: 2 };
      db.exec("UPDATE steps SET step_payload='original' WHERE idx=1");
      await steps(model, manual, answer, next, { ...later, status: "RUNNING" });
      await expect(client.history(conversationId, home, "align")).rejects.toMatchObject({
        code: "sessionBusy",
      });
      await steps(model, manual, answer, next, later);
      expect.soft(await client.history(conversationId, home, "align")).toMatchObject([
        {
          text: "original",
          reply: "answer",
          incompleteUsage: true,
          requests: [{ requestId: "step-1/0", inputTokens: 3, outputTokens: 1 }],
        },
      ]);
      put.run(1, Buffer.from([24, 2]));
      await expect(client.history(conversationId, home, "align")).rejects.toMatchObject({
        code: "sessionBusy",
      });
      return;
    }
    if (when === "SDK reminders" || when === "SDK reminders before a later App input") {
      const later = when !== "SDK reminders";
      const reminder = { type: "SYSTEM_MESSAGE", source: "SYSTEM_SDK", content: "Lint" };
      const next = later ? [{ ...input, content: "manual" }] : [];
      db.exec(`
        ALTER TABLE steps ADD COLUMN metadata BLOB;
        INSERT INTO steps VALUES(2,'answer',15,3,NULL),(3,'Lint',101,3,X'0A0218051806'),
          (4,'Lint',101,3,X'1806');
      `);
      put.run(1, Buffer.from([8, 4, 24, 4]));
      const index = new DatabaseSync(join(dirname(dir), "conversation_summaries.db"));
      try {
        index.exec(
          "CREATE TABLE conversation_summaries(conversation_id TEXT, status TEXT, not_fully_idle INTEGER, step_count INTEGER)",
        );
        index
          .prepare("INSERT INTO conversation_summaries VALUES (?, 'CASCADE_RUN_STATUS_IDLE', 0, 3)")
          .run(conversationId);
        if (later) {
          db.exec("INSERT INTO steps VALUES(5,'manual',14,3,NULL),(6,'later',15,3,NULL)");
          put.run(2, Buffer.from([8, 4, 24, 6]));
        }
        await stop();
        await steps(model, input, model, reminder, reminder, ...next);
        if (!later) {
          await recheck();
          expect(await readdir(completed)).toEqual([]);
          index.exec("UPDATE conversation_summaries SET step_count=5");
        }
        for (const metadata of [
          [24, 5],
          [10, 2, 24, 6],
          [24, 6, 24, 5],
        ]) {
          db.prepare("UPDATE steps SET metadata=? WHERE idx=3").run(Buffer.from(metadata));
          await recheck();
          expect(await readdir(completed)).toEqual([]);
        }
        db.exec("UPDATE steps SET metadata=X'0A0218051806', status=2 WHERE idx=3");
        await recheck();
        expect(await readdir(completed)).toEqual([]);
        db.exec("UPDATE steps SET status=3, step_payload='[codexhost:other]' WHERE idx=3");
        await recheck();
        expect(await readdir(completed)).toEqual([]);
        db.exec("UPDATE steps SET step_payload='Lint' WHERE idx=3");
        for (const unexpected of [
          { ...reminder, step_index: 4 },
          { ...reminder, source: "SYSTEM" },
          {
            ...reminder,
            source: "SYSTEM",
            content: `[Message] timestamp=1 sender=${conversationId}/task-2 priority=MESSAGE_PRIORITY_HIGH content=done`,
          },
        ]) {
          await steps(model, input, model, unexpected, reminder, ...next);
          await recheck();
          expect(await readdir(completed)).toEqual([]);
        }
        await steps(model, input, model, reminder, reminder, ...next);
        await recheck();
        expect(await result()).toMatchObject({ requestId, status: "succeeded", reply: "answer" });
      } finally {
        index.close();
      }
      return;
    }
    if (when === "terminal planner error") {
      const index = new DatabaseSync(join(dirname(dir), "conversation_summaries.db"));
      try {
        index.exec(
          "CREATE TABLE conversation_summaries(conversation_id TEXT, status TEXT, not_fully_idle INTEGER, step_count INTEGER)",
        );
        index
          .prepare("INSERT INTO conversation_summaries VALUES (?, 'CASCADE_RUN_STATUS_IDLE', 0, 3)")
          .run(conversationId);
        await steps(model, input, { type: "TOOL_RESULT", status: "ERROR" });
        await stop({ terminationReason: "TERMINAL_STEP_TYPE" });
        db.exec("INSERT INTO steps VALUES(2,'private',15,7)");
        put.run(1, Buffer.from([8, 8, 24, 2]));
        await recheck();
        expect(await readdir(completed)).toEqual([]);
        await steps(model, input, { ...model, status: "ERROR", content: "private" });
        await recheck();
        expect(await result()).toMatchObject({ requestId, status: "failed", reply: "" });
      } finally {
        index.close();
      }
      return;
    }
    if (when === "answered before a new input" || when === "new input already visible at Stop") {
      if (when === "answered before a new input") await stop();
      const next = { ...input, content: "manual" };
      await steps(model, input, model, next, { ...model, content: "later reply" });
      db.exec("INSERT INTO steps VALUES(2,'answer',15,3),(3,'manual',14,3),(4,'later reply',15,3)");
      put.run(2, Buffer.from([8, 4, 24, 4]));
      if (when === "new input already visible at Stop") await stop();
      await recheck();
      expect(await readdir(completed)).toEqual([]);
      put.run(1, Buffer.from([8, 4, 24, 2]));
      await steps(model, input, { ...model, tool_calls: [{ name: "search" }] }, next);
      await recheck();
      expect(await readdir(completed)).toEqual([]);
      await steps(model, input, model, { ...next, step_index: 0 });
      await recheck();
      expect(await readdir(completed)).toEqual([]);
      await steps(model, input, model, next);
      if (when === "new input already visible at Stop") {
        // An unknown range or an unfinished executor in this input must block the receipt.
        for (const data of [null, Buffer.from([8, 4]), Buffer.from([24, 2])]) {
          put.run(2, data);
          await recheck();
          expect(await readdir(completed)).toEqual([]);
        }
        // The later executor has published its range, but no termination reason yet.
        put.run(2, Buffer.from([24, 4]));
      }
      await recheck();
      expect(await result()).toMatchObject({ requestId, status: "succeeded", reply: "answer" });
      return;
    }
    if (when === "delayed normal reply" || when === "duplicate normal Stop") {
      if (when === "delayed normal reply") await stop();
      await steps(model, input, model);
      await recheck();
      expect(await readdir(completed)).toEqual([]);
      const index = new DatabaseSync(join(dirname(dir), "conversation_summaries.db"));
      try {
        index.exec(
          "CREATE TABLE conversation_summaries(conversation_id TEXT, status TEXT, not_fully_idle INTEGER, step_count INTEGER)",
        );
        index
          .prepare("INSERT INTO conversation_summaries VALUES (?, 'CASCADE_RUN_STATUS_IDLE', 1, 3)")
          .run(conversationId);
        db.exec("INSERT INTO steps VALUES(2,'answer',15,3)");
        put.run(1, Buffer.from([8, 4, 24, 2]));
        if (when === "duplicate normal Stop") await stop();
        await recheck();
        expect(await readdir(completed)).toEqual([]);
        index.exec("UPDATE conversation_summaries SET not_fully_idle=0");
        for (const data of [
          [8, 4, 24, 1],
          [8, 2, 24, 2],
        ]) {
          put.run(1, Buffer.from(data));
          await recheck();
          expect(await readdir(completed)).toEqual([]);
        }
        put.run(1, Buffer.from([8, 4, 24, 2]));
        save.run(Buffer.from("another request"));
        await recheck();
        expect(await readdir(completed)).toEqual([]);
        save.run(Buffer.from(marker));
        db.exec("UPDATE steps SET status=2 WHERE idx=2");
        await recheck();
        expect(await readdir(completed)).toEqual([]);
        db.exec("UPDATE steps SET status=3 WHERE idx=2");
        await recheck();
        expect(await result()).toMatchObject({ status: "succeeded", reply: "answer" });
      } finally {
        index.close();
      }
      return;
    }
    if (when === "before") {
      put.run(1, Buffer.from([8, 2, 24, 1]));
      await stop({ terminationReason: "USER_CANCELED", lastUserInput: "truncated" });
      expect(await result()).toMatchObject({ status: "cancelled", reply: "" });
      return;
    }
    if (when !== "cancel after a later App input")
      await stop({ terminationReason: "USER_CANCELED" });
    expect(await readdir(completed)).toEqual([]);
    if (when === "before a later App input" || when === "cancel after a later App input") {
      const later = { ...input, content: "manual" };
      const previous = { ...model, step_index: 55 };
      db.exec("INSERT INTO steps VALUES(2,'manual',14,3), (3,'new answer',15,3)");
      put.run(1, Buffer.from([8, 2, 24, 2]));
      // The database alone already shows that a new input owns this executor.
      await recheck();
      expect(await readdir(completed)).toEqual([]);
      await steps(previous, input, later, model);
      if (when === "cancel after a later App input")
        await stop({ terminationReason: "USER_CANCELED" });
      await recheck();
      expect(await readdir(completed)).toEqual([]);
      put.run(1, Buffer.from([8, 2, 24, 1]));
      await steps(previous, input, { ...later, step_index: 0 }, model);
      await recheck();
      expect(await readdir(completed)).toEqual([]);
      // A newer executor must not hide the old cancellation or be applied to it.
      put.run(2, Buffer.from([8, 4, 24, 3]));
      await steps(previous, input, later, model);
      await recheck();
      expect(await result()).toMatchObject({ requestId, status: "cancelled", reply: "" });
      return;
    }
    for (const data of [
      [8, 4, 24, 1], // normal completion
      [8, 2, 24, 0], // ends before this input
      [8, 2, 24, 55], // points beyond the current trajectory
      [8, 2, 24, 1, 16, 128], // truncated varint
      [8, 2, 24, 1, 42, 127], // truncated payload
      [8, 2, 24, 1, 8, 4], // conflicting reasons
    ]) {
      put.run(1, Buffer.from(data));
      await recheck();
      expect(await readdir(completed)).toEqual([]);
    }
    // A quoted cancellation in another field is not the executor's own result.
    put.run(1, Buffer.from([42, 4, 8, 2, 24, 1]));
    await recheck();
    expect(await readdir(completed)).toEqual([]);
    // Native metadata can be persisted after the Hook exits. Verify the actual input identity.
    put.run(1, Buffer.from([24, 1, 42, 2, 8, 4, 8, 2]));
    save.run(Buffer.from("another request"));
    await recheck();
    expect(await readdir(completed)).toEqual([]);
    save.run(Buffer.from(marker));
    db.prepare("UPDATE trajectory_meta SET cascade_id=?").run(randomUUID());
    await recheck();
    expect(await readdir(completed)).toEqual([]);
    db.prepare("UPDATE trajectory_meta SET cascade_id=?").run(conversationId);
    await recheck();
    expect(await result()).toEqual({ requestId, conversationId, status: "cancelled", reply: "" });
    expect(await readdir(dirname(pending))).toEqual([]);
  } finally {
    db.close();
  }
});

it("does not attach an old callback to a newer submission even when its text has arrived", async () => {
  const received = Date.now();
  await bind({ submittedAt: received + 1, afterStep: 0 });
  await steps({ type: "CHECKPOINT" }, input, model);
  await handleStop(
    home,
    {
      hookEventName: "Stop",
      conversationId,
      rootConversationId: conversationId,
      terminationReason: "NO_TOOL_CALL",
      transcriptPath: transcript,
      fullyIdle: true,
    },
    received,
  );
  expect(await readdir(completed)).toEqual([]);
});

it("stores no notice for an unrelated Stop after a first submission has expired", async () => {
  await bind({ conversationId: undefined, submittedAt: Date.now() - 60_000 });
  await stop();
  expect(await readdir(dirname(pending))).toEqual([requestId + ".json"]);
});

it("retains a marked Stop after expiry until native acceptance becomes visible", async () => {
  const thread = randomUUID();
  const project = randomUUID();
  const entry = submission(home, { cwd: home, text: "ask" }, randomUUID(), thread);
  await mkdir(join(dataRoot(home), "starts"));
  const row = await entry.reserve(requestId, project, 0, 0);
  await row.dispatch();
  await row.unconfirmed();
  await bind({ conversationId: undefined, startKey: entry.key, submittedAt: Date.now() - 60_000 });
  const client = await connect(home, home, undefined, thread);
  await stop();
  await stop({ lastUserInput: input.content + "\n[codexhost:" + randomUUID() + "]" });
  expect(await readdir(dirname(pending))).toEqual([requestId + ".json"]);
  await stop({ lastUserInput: input.content });
  await expect(client.recoverThread?.()).rejects.toThrow(/unconfirmed/iu);
  expect(await readdir(completed)).toEqual([]);

  const db = new DatabaseSync(join(home, ".gemini", "antigravity", "conversation_summaries.db"));
  try {
    db.exec(
      "CREATE TABLE conversation_summaries(conversation_id, project_id, title, parent_conversation_id, killed)",
    );
    db.prepare("INSERT INTO conversation_summaries VALUES(?,?,?,NULL,0)").run(
      conversationId,
      project,
      "CodexHost " + requestId.slice(0, 8),
    );
  } finally {
    db.close();
  }
  await steps({ ...input, content: "unrelated" }, model);
  await expect(client.recoverThread?.()).rejects.toThrow(/unconfirmed/iu);
  await steps(input, model);
  expect(await client.recoverThread?.()).toEqual({ conversationId, requestId });
  expect(await client.history(conversationId, home)).toMatchObject([
    { requestId, status: "succeeded", reply: "answer" },
  ]);
  expect(await readdir(dirname(pending))).toEqual([]);
});
