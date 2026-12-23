import { randomUUID } from "node:crypto";
import { readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { dispatchBoundary, snapshotHistory } from "../src/native-import.js";
import { result } from "../src/receipt.js";
import { activeInputStep, boundAnswer, handleStop, recheckStop } from "../src/stop.js";
import {
  a,
  b,
  call,
  conversationId,
  createTurn,
  doneA,
  doneB,
  field,
  final,
  input,
  marker,
  planner,
  prompt,
  receipt,
  requestId,
  success,
  trajectory,
} from "./turn-fixture.js";

function* orders<T>(remaining: readonly T[]): Generator<T[]> {
  if (!remaining.length) yield [];
  for (const [i, item] of remaining.entries())
    for (const rest of orders(remaining.filter((_, j) => i !== j))) yield [item, ...rest];
}

for (const hook of [true, false]) {
  const path = hook ? "saved Stop" : "lost Stop";
  it(`recognizes a streaming planner that resolves into tool calls with a ${path}`, async () => {
    const { save, bind, retry } = await createTurn();
    await bind(hook);
    await save(planner, call, doneA, doneB);
    expect(await retry()).toBeUndefined();
    await save(planner, call, doneA, doneB, final);
    expect(await retry()).toMatchObject(success);
  });

  for (const order of orders([doneA, doneB, final])) {
    it(`settles ${order.map((s) => s.step_index).join(" → ")} exactly once with a ${path}`, async () => {
      const { home, root, pending, save, bind, retry } = await createTurn();
      await bind(hook);
      // SQLite may already be idle while only a prefix of the visible log has arrived.
      const events = [call, a, b, ...order];
      await save(...events.slice(0, -1));
      expect(await retry()).toBeUndefined();
      await save(...events);
      await Promise.all([recheckStop(home, receipt), recheckStop(home, receipt)]);
      expect(await result(root, receipt, "test")).toMatchObject(success);
      expect(await readdir(dirname(pending))).toEqual([]);
      expect(await boundAnswer(home, receipt)).toMatchObject({
        plannerStep: 5,
        reply: final.content,
      });
      expect(await snapshotHistory(home, conversationId)).toMatchObject([success]);
      expect(await dispatchBoundary(home, conversationId, false)).toEqual({
        afterStep: 5,
        afterLines: 8,
      });
    });
  }

  it(`converges after duplicate revisions and delayed native writes with a ${path}`, async () => {
    const { db, index, save, bind, retry } = await createTurn();
    await bind(hook);
    await save(planner, call, a, b, final, doneB, doneB, doneA, doneA);
    db.exec("UPDATE steps SET status=2 WHERE idx=3");
    expect(await retry()).toBeUndefined();
    db.exec(
      "UPDATE steps SET status=3 WHERE idx=3; UPDATE executor_metadata SET data=X'1805' WHERE idx=1",
    );
    expect(await retry()).toBeUndefined();
    index.exec("UPDATE conversation_summaries SET not_fully_idle=1");
    db.exec("UPDATE executor_metadata SET data=X'08041805' WHERE idx=1");
    expect(await retry()).toBeUndefined();
    index.exec("UPDATE conversation_summaries SET not_fully_idle=0");
    expect(await retry()).toMatchObject(success);
  });

  it(`agrees on all 120 orders of two planners, two tools and an SDK reminder with a ${path}`, async () => {
    const { root, db, index, save, bind, retry } = await createTurn();
    const reminder = {
      step_index: 6,
      type: "SYSTEM_MESSAGE",
      source: "SYSTEM_SDK",
      status: "DONE",
      content: "format",
    };
    db.exec(
      "UPDATE executor_metadata SET data=X'08041806' WHERE idx=1; INSERT INTO steps VALUES(6,101,3,X'1806','format')",
    );
    index.exec("UPDATE conversation_summaries SET step_count=7");
    const sequences = [...orders([call, doneA, doneB, final, reminder])];
    expect(sequences).toHaveLength(120);
    for (const sequence of sequences) {
      const name = sequence.map((s) => s.step_index).join(",");
      await bind(hook);
      await save(planner, a, b, ...sequence.slice(0, -1));
      expect(await retry(), "partial " + name).toBeUndefined();
      await save(planner, a, b, ...sequence);
      expect(await retry(), name).toMatchObject(success);
      await rm(join(root, "completed", requestId + ".json"));
    }
  });

  it(`matches both command starts to their own completions in all 120 orders with a ${path}`, async () => {
    const { root, save, bind, retry } = await createTurn();
    const sequences = [...orders([a, b, doneA, doneB, final])];
    expect(sequences).toHaveLength(120);
    for (const sequence of sequences) {
      const name = sequence.map((s) => s.step_index + "-" + s.status).join(",");
      await bind(hook);
      await save(call, ...sequence);
      expect(await retry(), name).toMatchObject(success);
      await rm(join(root, "completed", requestId + ".json"));
    }
  });

  it(`checks the command itself if its placeholder arrives after a task finish with a ${path}`, async () => {
    const { home, db, index, save, bind, retry, taskNotice } = await createTurn();
    const finished = taskNotice(6, true);
    const next = { ...final, step_index: 7, content: "next" };
    db.exec(
      "INSERT INTO steps VALUES(7,15,3,NULL,NULL); UPDATE executor_metadata SET data=X'08041807' WHERE idx=1",
    );
    index.exec("UPDATE conversation_summaries SET step_count=8");
    await bind(hook);
    await save(call, doneB, final, finished, next, a);
    db.exec("UPDATE steps SET status=2 WHERE idx=3");
    expect(await retry()).toBeUndefined();
    const original = db.prepare("SELECT step_payload FROM steps WHERE idx=3").get()?.step_payload;
    db.exec("UPDATE steps SET status=3,step_payload=NULL WHERE idx=3");
    expect(await retry()).toBeUndefined();
    db.prepare("UPDATE steps SET step_payload=? WHERE idx=3").run(original as Uint8Array);
    expect(await retry()).toMatchObject({ ...success, reply: "next" });
    expect(await snapshotHistory(home, conversationId)).toMatchObject([
      { previousReplies: [final.content], reply: "next" },
    ]);
  });

  it(`handles stale repeats without accepting conflicting tool results with a ${path}`, async () => {
    const { save, bind, retry } = await createTurn();
    await bind(hook);
    for (const step of [
      { ...doneA, status: "CANCELED" },
      { ...doneA, status: "WAITING" },
      { ...doneA, created_at: "not a timestamp" },
      { ...doneA, status: "OTHER" },
    ]) {
      await save(call, a, doneA, doneB, final, step);
      expect(await retry(), JSON.stringify(step)).toBeUndefined();
    }
    await save(call, a, doneA, doneB, final, a);
    expect(await retry()).toMatchObject(success);
  });

  it(`rejects incompatible revisions, other inputs and unfinished tools with a ${path}`, async () => {
    const { save, bind, retry } = await createTurn();
    await bind(hook);
    for (const events of [
      [planner, { ...call, model: "different" }, doneA, doneB, final],
      [call, a, { ...doneA, created_at: b.created_at }, doneB, final],
      [call, a, { ...doneA, source: "SYSTEM" }, doneB, final],
      [call, a, doneB, final, { ...doneA, type: "RUN_COMMAND" }],
      [call, a, doneB, final, { ...input, step_index: 6, content: "next" }, doneA],
      [call, a, doneB, { ...final, tool_calls: [{ name: "ask_question" }] }, doneA],
      [call, a, doneB, final, doneA, { ...final, status: "RUNNING" }],
    ]) {
      await save(...events);
      expect(await retry(), JSON.stringify(events)).toBeUndefined();
    }
  });
}

it("uses the logical tail for a manual App turn even with an earlier tool on the last line", async () => {
  const { home, save } = await createTurn();
  await save(call, a, b, final, doneB, doneA);
  expect(await snapshotHistory(home, conversationId)).toMatchObject([success]);
  expect(await dispatchBoundary(home, conversationId, false)).toEqual({
    afterStep: 5,
    afterLines: 8,
  });
});

it("keeps a delayed command inside its original turn across a live Stop and a later App input", async () => {
  const { home, root, db, index, save, bind, retry, stop } = await createTurn();
  await bind(false);
  await save(call, a, b, final);
  db.exec("UPDATE steps SET status=2 WHERE idx IN (3,4)");
  await stop();
  expect(await result(root, receipt, "test")).toBeUndefined();
  db.exec(
    "UPDATE steps SET status=3;INSERT INTO steps VALUES(6,14,3,NULL,NULL),(7,15,2,NULL,NULL);INSERT INTO executor_metadata VALUES(2,X'1807')",
  );
  index.exec(
    "UPDATE conversation_summaries SET not_fully_idle=1,step_count=8,last_user_input_step_index=6",
  );
  const next = [
    { ...input, step_index: 6, content: "another prompt" },
    { ...planner, step_index: 7, content: "new progress" },
  ];
  await save(call, a, b, final, doneB, ...next, doneA);
  expect(await retry()).toBeUndefined();
  await save(call, a, b, final, doneB, doneA, ...next);
  expect(await retry()).toMatchObject(success);
  expect(await snapshotHistory(home, conversationId)).toMatchObject([success]);
  await expect(dispatchBoundary(home, conversationId, false)).rejects.toMatchObject({
    code: "sessionBusy",
  });
});

it.each(["normal", "cancelled", "failed"])(
  "checks blocking work before a later input while resolving an earlier %s Stop",
  async (reason) => {
    const { pending, db, index, save, bind, retry } = await createTurn();
    await bind(false);
    await writeFile(
      join(dirname(pending), requestId + "." + conversationId + "." + reason + ".stop"),
      "marked",
    );
    const status = reason === "normal" ? "DONE" : reason === "cancelled" ? "CANCELED" : "ERROR";
    await save(
      call,
      doneA,
      doneB,
      { ...final, status },
      { ...input, step_index: 6, content: "new request" },
      { ...planner, step_index: 7 },
    );
    db.exec(
      "UPDATE steps SET status=2 WHERE idx=3; INSERT INTO steps VALUES(6,14,3,NULL,NULL),(7,15,2,NULL,NULL); INSERT INTO executor_metadata VALUES(2,X'1807')",
    );
    if (reason === "cancelled")
      db.exec(
        "UPDATE executor_metadata SET data=X'08021805' WHERE idx=1; UPDATE steps SET status=6 WHERE idx=5",
      );
    if (reason === "failed") db.exec("UPDATE steps SET status=7 WHERE idx=5");
    index.exec(
      "UPDATE conversation_summaries SET not_fully_idle=1,step_count=8,last_user_input_step_index=6",
    );
    expect(await retry()).toBeUndefined();
    db.exec("UPDATE steps SET status=3 WHERE idx=3");
    expect(await retry()).toMatchObject(
      reason === "normal" ? success : { requestId, status: reason, reply: "" },
    );
  },
);

it.each(["peer", "request"])(
  "waits when SQLite places another %s before the terminal planner ahead of the transcript",
  async (kind) => {
    const { db, save, bind, retry } = await createTurn();
    await bind(true);
    await save(call, doneA, doneB, final);
    const sender = randomUUID();
    const payload =
      kind === "request"
        ? field(114, field(1, "different\n[codexhost:" + randomUUID() + "]"))
        : field(
            114,
            Buffer.concat([
              field(1, "[Message] sender=" + sender + " content=another task"),
              field(3, "agent_message"),
              field(4, Buffer.concat([field(2, conversationId), field(3, sender)])),
            ]),
          );
    db.prepare("UPDATE steps SET step_type=101,metadata=X'1805',step_payload=? WHERE idx=4").run(
      payload,
    );
    expect(await retry()).toBeUndefined();
    db.exec("UPDATE steps SET step_type=132,metadata=NULL,step_payload=NULL WHERE idx=4");
    expect(await retry()).toMatchObject(success);
  },
);

it.each(["user", "system"])(
  "rejects a native task echo in place of the marked %s input while the visible log catches up",
  async (kind) => {
    const { db, home, file, save, bind, retry } = await createTurn();
    await bind(true);
    if (kind === "user") await save(call, doneA, doneB, final);
    else
      await writeFile(
        file,
        [
          { step_index: 0, type: "CHECKPOINT", source: "SYSTEM", status: "DONE" },
          { ...input, type: "SYSTEM_MESSAGE", source: "SYSTEM" },
          call,
          doneA,
          doneB,
          final,
        ]
          .map((row) => JSON.stringify(row))
          .join("\n"),
      );
    const sender = conversationId + "/task-0";
    const original = db.prepare("SELECT step_payload AS body FROM steps WHERE idx=1").get()?.body;
    const task = field(
      114,
      Buffer.concat([
        field(1, "[Message] sender=" + sender + " content=echo\n" + marker),
        field(3, "task_notification"),
        field(4, Buffer.concat([field(2, conversationId), field(3, sender)])),
      ]),
    );
    db.prepare("UPDATE steps SET step_type=101,metadata=X'1805',step_payload=? WHERE idx=1").run(
      task,
    );
    db.exec("UPDATE executor_metadata SET data=X'1805' WHERE idx=1");
    expect.soft(await activeInputStep(home, receipt)).toBeUndefined();
    db.exec("UPDATE executor_metadata SET data=X'08041805' WHERE idx=1");
    expect(await retry()).toBeUndefined();
    if (kind === "user")
      db.prepare("UPDATE steps SET step_type=14,metadata=X'1804',step_payload=? WHERE idx=1").run(
        original as Uint8Array,
      );
    else
      db.prepare("UPDATE steps SET step_payload=? WHERE idx=1").run(field(114, field(1, prompt)));
    expect(await retry()).toMatchObject(success);
  },
);

it.each(["normal", "cancelled", "failed"])(
  "keeps control and verifies an SDK reminder before a %s terminal",
  async (reason) => {
    const { home, pending, db, save, bind, retry } = await createTurn();
    await bind(false);
    const reminder = {
      step_index: 4,
      type: "SYSTEM_MESSAGE",
      source: "SYSTEM_SDK",
      content: "format",
      status: "DONE",
    };
    const status = reason === "normal" ? "DONE" : reason === "failed" ? "ERROR" : "CANCELED";
    db.exec(
      "UPDATE steps SET step_type=101,metadata=X'1806',step_payload='format' WHERE idx=4; UPDATE executor_metadata SET data=X'1805' WHERE idx=1; UPDATE steps SET status=2 WHERE idx=5",
    );
    await save(call, doneA, reminder, { ...final, status: "RUNNING" });
    expect(await activeInputStep(home, receipt)).toBe(1);
    await save(call, doneA, reminder, { ...final, status });
    await writeFile(
      join(dirname(pending), requestId + "." + conversationId + "." + reason + ".stop"),
      "marked",
    );
    db.exec(
      "UPDATE executor_metadata SET data=X'08041805' WHERE idx=1; UPDATE steps SET metadata=X'1805' WHERE idx=4; UPDATE steps SET status=3 WHERE idx=5",
    );
    if (reason === "cancelled")
      db.exec(
        "UPDATE executor_metadata SET data=X'08021805' WHERE idx=1; UPDATE steps SET status=6 WHERE idx=5",
      );
    if (reason === "failed") db.exec("UPDATE steps SET status=7 WHERE idx=5");
    expect(await retry()).toBeUndefined();
    db.exec("UPDATE steps SET metadata=X'1806' WHERE idx=4");
    expect(await retry()).toMatchObject(
      reason === "normal" ? success : { requestId, status: reason, reply: "" },
    );
  },
);

it("withholds a manual answer until its late command completion is verified", async () => {
  const { home, db, save } = await createTurn();
  const unrelated = { ...doneA, model: "other" };
  await save(call, a, doneB, final, unrelated);
  expect(await snapshotHistory(home, conversationId)).toEqual([]);
  await save(call, a, doneB, final, doneA);
  db.exec("UPDATE steps SET status=2 WHERE idx=3");
  expect(await snapshotHistory(home, conversationId)).toEqual([]);
  db.exec("UPDATE steps SET status=3 WHERE idx=3");
  expect(await snapshotHistory(home, conversationId)).toMatchObject([success]);
});

it("uses a verified native command identity for a legacy completion lacking timestamps", async () => {
  const { db, save, bind, retry } = await createTurn();
  await bind(false);
  const running = { ...a, created_at: undefined };
  const done = { ...doneA, created_at: undefined };
  await save(call, running, doneB, final, done);
  const task = db.prepare("SELECT step_payload AS data FROM steps WHERE idx=3").get()?.data;
  db.prepare("UPDATE steps SET step_payload=? WHERE idx=3").run(
    field(148, field(1, conversationId + "/task-4")),
  );
  expect(await retry()).toBeUndefined();
  db.prepare("UPDATE steps SET step_payload=? WHERE idx=3").run(task as Uint8Array);
  expect(await retry()).toMatchObject(success);
});

it("recovers a completed tool even if the first visible command revision is already terminal", async () => {
  const { db, save, bind, retry } = await createTurn();
  await bind(false);
  await save(call, doneB, final, doneA);
  db.exec("UPDATE steps SET status=2 WHERE idx=3");
  expect(await retry()).toBeUndefined();
  db.exec("UPDATE steps SET status=3 WHERE idx=3");
  expect(await retry()).toMatchObject(success);
});

it("does not treat a stale placeholder replay as a normal completion while its native task is active", async () => {
  const { db, save, bind, retry } = await createTurn();
  await bind(true);
  await save(call, a, doneA, doneB, final, a);
  db.exec("UPDATE steps SET status=2 WHERE idx=3");
  expect(await retry()).toBeUndefined();
  db.exec("UPDATE steps SET status=3 WHERE idx=3");
  expect(await retry()).toMatchObject(success);
});

it("blocks a command completion whose native row has a different task identity in either order", async () => {
  const { db, save, bind, retry } = await createTurn();
  await bind(true);
  db.prepare("UPDATE steps SET step_payload=? WHERE idx=3").run(
    field(148, field(1, conversationId + "/task-4")),
  );
  for (const events of [
    [a, doneA, doneB, final],
    [a, doneB, final, doneA],
  ]) {
    await save(call, ...events);
    expect(await retry()).toBeUndefined();
  }
});

it.each([true, false])(
  "matches a timestamped command pair against a minimal native step, Hook %s",
  async (hook) => {
    const { db, save, bind, retry } = await createTurn();
    await bind(hook);
    db.exec("UPDATE steps SET metadata=NULL,step_payload=NULL,status=2 WHERE idx=3");
    await save(call, a, doneB, final, doneA);
    expect(await retry()).toBeUndefined();
    db.exec("UPDATE steps SET status=3,step_type=15 WHERE idx=3");
    expect(await retry()).toBeUndefined();
    db.exec("UPDATE steps SET step_type=132 WHERE idx=3");
    expect(await retry()).toMatchObject(success);
  },
);

it("accepts a legacy transcript-only completion with a Stop and a matching timestamp", async () => {
  const { home, pending, db, index, save, retry, stop } = await createTurn();
  const app = join(home, ".gemini", "antigravity");
  db.close();
  index.close();
  await rm(join(app, "conversations", conversationId + ".db"));
  await rm(join(app, "conversation_summaries.db"));
  await writeFile(pending, JSON.stringify({ ...receipt, marker, afterLines: 1, afterStep: 0 }));
  await save(call, a, doneB, final);
  await stop();
  expect(await retry()).toBeUndefined();
  await save(call, a, doneB, final, doneA);
  expect(await retry()).toMatchObject(success);
});

it.each([true, false])(
  "keeps the latest answer across a stale tool-call planner replay, Hook %s",
  async (hook) => {
    const { root, db, save, bind, retry } = await createTurn();
    for (const replay of [
      [call, planner, a, doneA, doneB, final],
      [call, a, doneA, doneB, final, planner],
    ]) {
      await bind(hook);
      await save(...replay);
      db.exec("UPDATE steps SET status=2 WHERE idx=2");
      expect(await retry()).toBeUndefined();
      db.exec("UPDATE steps SET status=3 WHERE idx=2");
      expect(await retry()).toMatchObject(success);
      await rm(join(root, "completed", requestId + ".json"));
    }
  },
);

it.each([true, false])(
  "requires a terminal planner revision even when a stream starts late, Hook %s",
  async (hook) => {
    const { save, bind, retry } = await createTurn();
    await bind(hook);
    await save(doneA, doneB, final, planner);
    expect(await retry()).toBeUndefined();
    await save(doneA, doneB, final, planner, call);
    expect(await retry()).toMatchObject(success);
  },
);
it("defers an unpaired manual task finish if its native command is still running", async () => {
  const { home, db, index, save, taskNotice } = await createTurn();
  const finish = taskNotice(6, true);
  const next = { ...final, step_index: 7, content: "supplement" };
  db.exec(
    "INSERT INTO steps VALUES(7,15,3,NULL,NULL); UPDATE executor_metadata SET data=X'08041807' WHERE idx=1; UPDATE steps SET status=2 WHERE idx=3",
  );
  index.exec("UPDATE conversation_summaries SET step_count=8");
  await save(call, a, doneB, final, finish, next);
  expect(await snapshotHistory(home, conversationId)).toEqual([]);
  db.exec("UPDATE steps SET status=3 WHERE idx=3");
  expect(await snapshotHistory(home, conversationId)).toMatchObject([{ reply: next.content }]);
});

// Task notifications may start a new executor or arrive after its response.

it("does not let a late pre-wake planner revision settle a new invocation of the same input", async () => {
  const { home, save, taskNotice } = await createTurn();
  const notice = taskNotice(6, true);
  const revision = { ...final, output_tokens: 99 };
  await save(call, a, doneB, final, notice, revision);
  expect.soft(await snapshotHistory(home, conversationId)).toEqual([]);
  const next = {
    ...final,
    step_index: 7,
    content: "new answer",
    created_at: "2026-01-01T00:00:07Z",
  };
  await save(call, a, doneB, final, notice, next, revision);
  expect(await snapshotHistory(home, conversationId)).toMatchObject([{ reply: next.content }]);
  expect(await dispatchBoundary(home, conversationId, false)).toMatchObject({ afterStep: 7 });
});

it("deduplicates task notifications without reopening a completed wake or merging another sender", async () => {
  const { home, db, index, save, bind, retry, taskNotice } = await createTurn();
  const notice = taskNotice(6, true);
  const next = {
    ...final,
    step_index: 7,
    content: "supplement",
    created_at: "2026-01-01T00:00:07Z",
  };
  await bind(true);
  db.exec(
    "INSERT INTO steps VALUES(7,15,3,NULL,NULL); UPDATE executor_metadata SET data=X'08041807' WHERE idx=1",
  );
  index.exec("UPDATE conversation_summaries SET step_count=8");
  await save(call, a, doneB, final, notice, next, {
    ...notice,
    content: notice.content.replaceAll("task-3", "task-4"),
  });
  expect(await retry()).toBeUndefined();
  await save(call, a, doneB, final, notice, notice, next, notice);
  expect(await retry()).toMatchObject({ ...success, reply: next.content });
  expect(await dispatchBoundary(home, conversationId, false)).toEqual({
    afterStep: 7,
    afterLines: 10,
  });
});

it("keeps an independent tool open when a different task completes after the final text", async () => {
  const { save, bind, retry } = await createTurn();
  await bind(true);
  await save(call, { ...a, type: "RUN_COMMAND" }, doneB, final, doneA);
  expect(await retry()).toBeUndefined();
  await save(call, { ...a, type: "RUN_COMMAND" }, doneB, final, { ...doneA, type: "RUN_COMMAND" });
  expect(await retry()).toMatchObject(success);
});

it("does not let a pre-wake revision overwrite the new planner at its reused index", async () => {
  const { home, save, taskNotice } = await createTurn();
  const notice = taskNotice(6, true);
  const fresh = { ...final, created_at: "2026-01-01T00:00:07Z", content: "latest" };
  await save(call, a, doneB, final, notice, fresh, { ...final, output_tokens: 16 });
  expect(await snapshotHistory(home, conversationId)).toMatchObject([
    { reply: fresh.content, incompleteUsage: true },
  ]);
});

it.each([true, false])(
  "aligns progress, a task finish and its supplement in all six orders, Hook %s",
  async (hook) => {
    const { home, root, db, index, save, bind, retry, taskNotice } = await createTurn();
    const progress = taskNotice(6, false);
    const finished = taskNotice(7, true);
    const next = {
      ...final,
      step_index: 8,
      content: "supplement",
      created_at: "2026-01-01T00:00:08Z",
    };
    db.exec(
      "INSERT INTO steps VALUES(8,15,3,NULL,NULL); UPDATE executor_metadata SET data=X'08041808' WHERE idx=1",
    );
    index.exec("UPDATE conversation_summaries SET step_count=9");
    for (const events of orders([progress, finished, next])) {
      await bind(hook);
      await save(call, a, doneB, final, ...events);
      expect(await retry(), events.map((s) => s.step_index).join(",")).toMatchObject({
        ...success,
        reply: next.content,
      });
      expect(await dispatchBoundary(home, conversationId, false)).toEqual({
        afterStep: 8,
        afterLines: 9,
      });
      await rm(join(root, "completed", requestId + ".json"));
    }
  },
);

it("keeps the report and supplement together when the task notification arrives last", async () => {
  const { home, db, index, save, bind, retry, taskNotice } = await createTurn();
  const finished = taskNotice(6, true);
  const next = {
    ...final,
    step_index: 7,
    content: "supplement",
    created_at: "2026-01-01T00:00:07Z",
  };
  db.exec(
    "INSERT INTO steps VALUES(7,15,3,NULL,NULL); UPDATE executor_metadata SET data=X'08041807' WHERE idx=1",
  );
  index.exec("UPDATE conversation_summaries SET step_count=8");
  await bind(false);
  await save(call, a, doneB, final, next, finished);
  expect(await retry()).toMatchObject({ ...success, reply: next.content });
  expect(await snapshotHistory(home, conversationId)).toMatchObject([
    { previousReplies: [final.content], reply: next.content },
  ]);
});

it("keeps the logical high-water mark when a reused planner update arrives behind a newer reply", async () => {
  const { home, save, taskNotice } = await createTurn();
  const notice = taskNotice(6, true);
  const reused = { ...final, content: "older", created_at: "2026-01-01T00:00:07Z" };
  const latest = { ...final, step_index: 7, content: "latest", created_at: "2026-01-01T00:00:08Z" };
  await save(call, a, doneB, final, notice, latest, reused);
  expect(await snapshotHistory(home, conversationId)).toMatchObject([{ reply: latest.content }]);
  expect(await dispatchBoundary(home, conversationId, false)).toMatchObject({ afterStep: 7 });
});

it.each([true, false])(
  "aligns out-of-order planners with their own tools and task follow-up, Hook %s",
  async (hook) => {
    const { home, root, db, index, save, bind, retry, taskNotice } = await createTurn();
    const finished = taskNotice(6, true);
    const supplement = {
      ...final,
      step_index: 7,
      content: "supplement",
      created_at: "2026-01-01T00:00:07Z",
    };
    db.exec(
      "INSERT INTO steps VALUES(7,15,3,NULL,NULL); UPDATE executor_metadata SET data=X'08041807' WHERE idx=1",
    );
    index.exec("UPDATE conversation_summaries SET step_count=8");
    for (const events of orders([finished, final, supplement])) {
      await bind(hook);
      await save(a, doneB, ...events, planner, call);
      const label = events.map((s) => s.step_index).join(",");
      db.exec("UPDATE steps SET status=2 WHERE idx=2");
      expect(await retry(), label).toBeUndefined();
      db.exec("UPDATE steps SET status=3,step_type=132 WHERE idx=2");
      expect(await retry(), label).toBeUndefined();
      db.exec("UPDATE steps SET step_type=15 WHERE idx=2");
      expect(await retry(), label).toMatchObject({ ...success, reply: supplement.content });
      expect(await snapshotHistory(home, conversationId), label).toMatchObject([
        { previousReplies: [final.content], reply: supplement.content },
      ]);
      await rm(join(root, "completed", requestId + ".json"));
    }
  },
);

it("keeps a newer report when old progress or an earlier tool-call revision arrives late", async () => {
  const { home, db, index, save, bind, retry, taskNotice } = await createTurn();
  const progress = taskNotice(5, false);
  const report = { ...final, step_index: 6, created_at: "2026-01-01T00:00:06Z" };
  const finish = taskNotice(7, true);
  const next = { ...final, step_index: 8, created_at: "2026-01-01T00:00:08Z", content: "latest" };
  db.exec(
    "INSERT INTO steps VALUES(6,15,3,NULL,NULL),(8,15,3,NULL,NULL); UPDATE executor_metadata SET data=X'08041808' WHERE idx=1",
  );
  index.exec("UPDATE conversation_summaries SET step_count=9");
  await bind(true);
  await save(planner, a, doneB, report, finish, next, progress, call);
  expect(await retry()).toMatchObject({ ...success, reply: next.content });
  expect(await snapshotHistory(home, conversationId)).toMatchObject([
    { previousReplies: [report.content], reply: next.content },
  ]);
});

it("uses paired progress and completion only if both minimal native rows match the log", async () => {
  const { db, index, save, bind, retry, taskNotice } = await createTurn();
  const finish = taskNotice(6, true);
  const next = { ...final, step_index: 7, content: "supplement" };
  await bind(true);
  db.exec(
    "INSERT INTO steps VALUES(7,15,3,NULL,NULL); UPDATE executor_metadata SET data=X'08041807' WHERE idx=1; UPDATE steps SET metadata=NULL,step_payload=NULL WHERE idx IN (3,6)",
  );
  index.exec("UPDATE conversation_summaries SET step_count=8");
  await save(call, a, doneB, final, finish, next);
  for (const invalid of [
    "UPDATE steps SET status=2 WHERE idx=3",
    "UPDATE steps SET status=3 WHERE idx=3; UPDATE steps SET step_type=14 WHERE idx=6",
    "UPDATE steps SET step_type=101,step_payload=X'01' WHERE idx=6",
  ]) {
    db.exec(invalid);
    expect(await retry()).toBeUndefined();
  }
  db.exec("UPDATE steps SET step_payload=NULL WHERE idx=6");
  expect(await retry()).toMatchObject({ ...success, reply: next.content });
});

it.each(["normal", "pinned"])(
  "recovers only verified task wakes across multiple executors with no Hook (%s)",
  async (kind) => {
    const { home, pending, db, index, save, bind, retry, taskNotice } = await createTurn();
    const finished = taskNotice(6, true);
    const next = { ...final, step_index: 7, content: "latest", created_at: "2026-01-01T00:00:07Z" };
    await bind(false);
    if (kind === "pinned") {
      await writeFile(
        join(dirname(pending), requestId + "." + conversationId + ".background"),
        JSON.stringify({ trajectory, step: 5, executor: 1, targets: [], commands: [3] }),
      );
    }
    db.exec(
      "INSERT INTO steps VALUES(7,15,3,NULL,NULL); INSERT INTO executor_metadata VALUES(2,X'1807')",
    );
    index.exec("UPDATE conversation_summaries SET step_count=8");
    await save(call, a, doneB, final, finished, next);
    expect(await retry()).toBeUndefined();
    db.exec("UPDATE executor_metadata SET data=X'08041807' WHERE idx=2");
    for (const change of [
      "UPDATE executor_metadata SET data=X'08021805' WHERE idx=1",
      "UPDATE executor_metadata SET data=X'08041804' WHERE idx=1",
      "UPDATE executor_metadata SET data=X'08041805' WHERE idx=1; UPDATE steps SET step_type=132 WHERE idx=5",
      "UPDATE steps SET step_type=15 WHERE idx=5; UPDATE executor_metadata SET idx=3 WHERE idx=2",
      "UPDATE executor_metadata SET idx=2 WHERE idx=3; UPDATE steps SET status=2 WHERE idx=3",
      "UPDATE steps SET status=3 WHERE idx=3; UPDATE steps SET step_type=14 WHERE idx=6",
    ]) {
      db.exec(change);
      expect(await retry(), change).toBeUndefined();
    }
    db.exec("UPDATE steps SET step_type=101 WHERE idx=6");
    await save(
      call,
      a,
      doneB,
      final,
      { ...finished, content: finished.content.replaceAll("task-3", "task-4") },
      next,
    );
    expect(await retry()).toBeUndefined();
    await save(call, a, doneB, final, finished, next);
    expect(await retry()).toMatchObject({ ...success, reply: next.content });
    expect(await snapshotHistory(home, conversationId)).toMatchObject([
      { reply: next.content, previousReplies: [final.content] },
    ]);
    expect(await dispatchBoundary(home, conversationId, false)).toMatchObject({ afterStep: 7 });
  },
);

it("recovers both task wakes with an intervening SDK tail only after all previous planners are final", async () => {
  const { home, db, index, save, bind, retry, taskNotice } = await createTurn();
  const first = taskNotice(7, true);
  const second = taskNotice(9, true, 4);
  const before = {
    ...final,
    step_index: 8,
    content: "first follow-up",
    created_at: "2026-01-01T00:00:08Z",
  };
  const after = {
    ...final,
    step_index: 10,
    content: "second follow-up",
    created_at: "2026-01-01T00:00:10Z",
  };
  const sdk = {
    step_index: 6,
    type: "SYSTEM_MESSAGE",
    status: "DONE",
    source: "SYSTEM_SDK",
    content: "usage",
  };
  db.exec(
    "INSERT INTO steps VALUES(6,101,3,X'1806','usage'),(8,15,3,NULL,NULL),(10,15,3,NULL,NULL);" +
      "UPDATE executor_metadata SET data=X'08041806' WHERE idx=1; INSERT INTO executor_metadata VALUES(2,X'08041808'),(3,X'0804180A')",
  );
  index.exec("UPDATE conversation_summaries SET step_count=11");
  await bind(false);
  const log = (report: object) => save(call, a, b, report, first, before, second, after, sdk);
  await log({ ...final, tool_calls: [{ name: "ask_question" }] });
  expect(await retry()).toBeUndefined();
  await log(final);
  db.exec("UPDATE steps SET metadata=X'1805' WHERE idx=6");
  expect(await retry()).toBeUndefined();
  db.exec("UPDATE steps SET metadata=X'1806' WHERE idx=6");
  expect(await retry()).toMatchObject({ ...success, reply: after.content });
  expect(await snapshotHistory(home, conversationId)).toMatchObject([
    { reply: after.content, previousReplies: [final.content, before.content] },
  ]);
});

it.each([true, false])(
  "allows a verified command revision when progress has no separate finish, Hook %s",
  async (hook) => {
    const { home, root, db, index, save, bind, retry, taskNotice } = await createTurn();
    const progress = taskNotice(5, false);
    const report = { ...final, step_index: 6, created_at: "2026-01-01T00:00:06Z" };
    db.exec(
      "INSERT INTO steps VALUES(6,15,3,NULL,NULL); UPDATE executor_metadata SET data=X'08041806' WHERE idx=1",
    );
    index.exec("UPDATE conversation_summaries SET step_count=7");
    await bind(hook);
    await save(call, a, doneB, progress, report);
    expect(await retry()).toBeUndefined();
    await save(call, a, doneB, progress, report, doneA);
    for (const invalid of [
      "UPDATE steps SET status=2 WHERE idx=3",
      "UPDATE steps SET status=3 WHERE idx=3; UPDATE steps SET metadata=X'1806' WHERE idx=5",
      "UPDATE steps SET metadata=X'1805' WHERE idx=5; UPDATE steps SET step_payload=(SELECT step_payload FROM steps WHERE idx=4) WHERE idx=3",
    ]) {
      db.exec(invalid);
      expect(await retry(), invalid).toBeUndefined();
    }
    db.prepare("UPDATE steps SET step_payload=? WHERE idx=3").run(
      field(148, field(1, conversationId + "/task-3")),
    );
    for (const invalid of [
      { ...doneA, type: "RUN_COMMAND" },
      { ...doneA, source: "SYSTEM" },
      { ...doneA, error: "uncertain" },
    ]) {
      await save(call, invalid, doneB, progress, report);
      expect(await retry()).toBeUndefined();
    }
    for (const start of [[a], []])
      for (const order of orders([progress, report, doneA])) {
        await bind(hook);
        await save(call, ...start, doneB, ...order);
        expect(await retry(), order.map((e) => e.step_index).join(",")).toMatchObject(success);
        expect(await dispatchBoundary(home, conversationId, false)).toMatchObject({ afterStep: 6 });
        await rm(join(root, "completed", requestId + ".json"));
      }
  },
);

// Interrupts and questions stay bound to the input that created them.

it.each(["live", "reconnect"])(
  "respects a verified background cancellation over a normal Stop on %s",
  async (kind) => {
    const { pending, db, save, bind, retry, stop } = await createTurn();
    await bind(kind === "reconnect");
    await save(call, a, { ...doneA, status: "CANCELED" }, doneB, final);
    db.exec("UPDATE steps SET status=6 WHERE idx=3");
    await writeFile(
      join(dirname(pending), requestId + "." + conversationId + ".background"),
      JSON.stringify({ trajectory, step: 5, executor: 1, targets: [], commands: [3] }),
    );
    if (kind === "live") await stop();
    expect(await retry()).toMatchObject({ requestId, status: "cancelled", reply: "" });
  },
);

it("recovers a proven normal finish when the interrupt lost the race and no Hook was delivered", async () => {
  const { pending, db, save, bind, retry } = await createTurn();
  await bind(false);
  await save(call, a, doneB, final, doneA);
  await writeFile(
    join(dirname(pending), requestId + "." + conversationId + ".background"),
    JSON.stringify({ trajectory, step: 5, executor: 1, targets: [], commands: [3] }),
  );
  db.exec("UPDATE steps SET status=2 WHERE idx=3");
  expect(await retry()).toBeUndefined();
  db.exec("UPDATE steps SET status=3 WHERE idx=3");
  expect(await retry()).toMatchObject(success);
});

it("keeps a waiting question and its tool call pending across an unrelated planner and Stop", async () => {
  const { db, save, bind, retry } = await createTurn();
  await bind(true);
  const question = { ...a, status: "WAITING", content: "ask_question" };
  await save({ ...call, tool_calls: [{ name: "ask_question" }] }, question, doneB, final);
  expect(await retry()).toBeUndefined();
  await save({ ...call, tool_calls: [{ name: "ask_question" }] }, question, doneB, final, doneA);
  db.exec("UPDATE steps SET status=2 WHERE idx=3");
  expect(await retry()).toBeUndefined();
  db.exec("UPDATE steps SET status=3 WHERE idx=3");
  expect(await retry()).toMatchObject(success);
});

it("does not settle a pending question from a marked failure when native question ownership is still active", async () => {
  const { home, file, db, index, save, bind, retry, stop } = await createTurn();
  await bind(false);
  await save(
    { ...call, tool_calls: [{ name: "ask_question" }] },
    { ...a, status: "WAITING", content: "ask_question" },
  );
  db.exec(
    "UPDATE steps SET status=2 WHERE idx=3; UPDATE executor_metadata SET data=X'1803' WHERE idx=1",
  );
  index.exec(
    "UPDATE conversation_summaries SET status='CASCADE_RUN_STATUS_RUNNING',not_fully_idle=1",
  );
  await handleStop(home, {
    hookEventName: "Stop",
    conversationId,
    rootConversationId: conversationId,
    transcriptPath: file,
    terminationReason: "ERROR",
    lastUserInput: prompt,
  });
  expect(await retry()).toBeUndefined();
  await save(call, doneA, doneB, final);
  db.exec(
    "UPDATE steps SET status=3 WHERE idx=3; UPDATE executor_metadata SET data=X'08041805' WHERE idx=1",
  );
  index.exec("UPDATE conversation_summaries SET status='CASCADE_RUN_STATUS_IDLE',not_fully_idle=0");
  await stop();
  expect(await retry()).toMatchObject(success);
});

it("rejects a replay of the same input after a rewind when an old Stop is marked", async () => {
  const { save, bind, retry } = await createTurn();
  await bind(true);
  await save(call, doneA, doneB, final, input, { ...final, content: "another branch" });
  expect(await retry()).toBeUndefined();
});

it("lets a new verified planner finish after a background stop woke the parent", async () => {
  const { pending, db, index, save, bind, retry } = await createTurn();
  await bind(true);
  await save(call, a, doneB, final, doneA, { ...final, step_index: 6, content: "new final" });
  await writeFile(
    join(dirname(pending), requestId + "." + conversationId + ".background"),
    JSON.stringify({ trajectory, step: 5, executor: 1, targets: [], commands: [3] }),
  );
  db.exec(
    "INSERT INTO steps VALUES (6,15,3,NULL,NULL); INSERT INTO executor_metadata VALUES(2,X'1806')",
  );
  index.exec("UPDATE conversation_summaries SET step_count=7");
  expect(await retry()).toBeUndefined();
  db.exec("UPDATE executor_metadata SET data=X'08041806' WHERE idx=2");
  expect(await retry()).toMatchObject({ ...success, reply: "new final" });
});

it.each(["failed", "cancelled"])(
  "checks the native invocation before accepting an old %s notice",
  async (reason) => {
    const { pending, db, save, bind, retry } = await createTurn();
    await bind(false);
    const failed = reason === "failed";
    await save(call, doneA, doneB, { ...final, status: failed ? "ERROR" : "CANCELED" });
    await writeFile(
      join(dirname(pending), requestId + "." + conversationId + "." + reason + ".stop"),
      "marked",
    );
    db.exec("UPDATE executor_metadata SET data=X'1805' WHERE idx=1");
    expect(await retry()).toBeUndefined();
    db.exec(
      failed
        ? "UPDATE steps SET status=7 WHERE idx=5; UPDATE executor_metadata SET data=X'08081805' WHERE idx=1"
        : "UPDATE steps SET status=6 WHERE idx=5; UPDATE executor_metadata SET data=X'08021805' WHERE idx=1",
    );
    expect(await retry()).toMatchObject({ requestId, status: reason, reply: "" });
  },
);

it("keeps an active native question controllable with conflicting progress but not after another input", async () => {
  const { home, db, save, bind, retry } = await createTurn();
  await bind(true);
  db.exec(
    "UPDATE executor_metadata SET data=X'1805' WHERE idx=1; UPDATE steps SET status=2 WHERE idx=5",
  );
  const steps = [
    planner,
    { ...call, model: "changed" },
    doneA,
    doneB,
    { ...a, step_index: 5, status: "WAITING" },
  ];
  await save(...steps);
  expect(await retry()).toBeUndefined();
  expect(await activeInputStep(home, receipt)).toBe(1);
  await save(...steps, { ...input, step_index: 6, content: "new prompt" });
  expect(await activeInputStep(home, receipt)).toBeUndefined();
});

it.each(["failed", "cancelled"])(
  "recovers a lost normal Stop in the presence of a stale %s notice",
  async (reason) => {
    const { pending, db, save, bind, retry } = await createTurn();
    await bind(false);
    await save(call, a, b, final, doneB, doneA);
    await writeFile(
      join(dirname(pending), requestId + "." + conversationId + "." + reason + ".stop"),
      "marked",
    );
    db.exec("UPDATE executor_metadata SET data=X'1805' WHERE idx=1");
    expect(await retry()).toBeUndefined();
    db.exec("UPDATE executor_metadata SET data=X'08041805' WHERE idx=1");
    expect(await retry()).toMatchObject(success);
  },
);

it("does not publish an interrupt until outstanding commands and children have settled", async () => {
  const { pending, db, index, save, bind, retry } = await createTurn();
  await bind(false);
  await writeFile(
    join(dirname(pending), requestId + "." + conversationId + ".cancelled.stop"),
    "marked",
  );
  db.exec(
    "UPDATE steps SET status=2 WHERE idx=3; UPDATE executor_metadata SET data=X'08021805' WHERE idx=1",
  );
  await save(call, a, doneB, { ...final, status: "CANCELED" });
  expect(await retry()).toBeUndefined();
  db.exec("UPDATE steps SET status=6 WHERE idx=3");
  index
    .prepare(
      "INSERT INTO conversation_summaries VALUES (?,'CASCADE_RUN_STATUS_RUNNING',1,1,0,?,0,NULL,NULL,NULL,NULL)",
    )
    .run(randomUUID(), conversationId);
  expect(await retry()).toBeUndefined();
  index.exec("UPDATE conversation_summaries SET status='CASCADE_RUN_STATUS_IDLE',not_fully_idle=0");
  expect(await retry()).toMatchObject({ requestId, status: "cancelled", reply: "" });
});

it.each(["database", "transcript"])(
  "correlates a cancellation with the same adjacent input when the %s changes first",
  async (first) => {
    const { home, pending, db, save, bind, retry } = await createTurn();
    await bind(false);
    await writeFile(
      join(dirname(pending), requestId + "." + conversationId + ".cancelled.stop"),
      "marked",
    );
    db.exec("UPDATE executor_metadata SET data=X'08021805' WHERE idx=1");
    const original = [call, doneA, doneB, { ...final, status: "CANCELED" }];
    const next = { ...input, step_index: 6, content: "later" };
    const advance = () => db.exec("INSERT INTO steps VALUES(6,14,3,NULL,NULL)");
    await save(...original);
    if (first === "database") advance();
    else await save(...original, next);
    expect(await retry()).toBeUndefined();
    if (first === "database") await save(...original, next);
    else advance();
    db.exec("INSERT INTO executor_metadata VALUES(2,X'1806')");
    expect(await retry()).toMatchObject({ requestId, status: "cancelled", reply: "" });
    expect(await activeInputStep(home, receipt)).toBeUndefined();
  },
);

it.each(["cancelled", "normal"])(
  "rejects a second copy of the request marker in a new input with a %s notice",
  async (reason) => {
    const { pending, db, save, bind, retry } = await createTurn();
    await bind(false);
    await writeFile(
      join(dirname(pending), requestId + "." + conversationId + "." + reason + ".stop"),
      "marked",
    );
    await save(call, doneA, doneB, final, { ...input, step_index: 6 });
    db.prepare("INSERT INTO steps VALUES(6,14,3,X'1804',?)").run(field(19, field(2, prompt)));
    if (reason === "cancelled")
      db.exec("UPDATE executor_metadata SET data=X'08021805' WHERE idx=1");
    expect(await retry()).toBeUndefined();
  },
);

it("does not let an old cancellation close a new invocation when the native tail has moved", async () => {
  const { pending, db, save, bind, retry, stop } = await createTurn();
  await bind(false);
  await writeFile(
    join(dirname(pending), requestId + "." + conversationId + ".cancelled.stop"),
    "marked",
  );
  db.exec("UPDATE executor_metadata SET data=X'08021804' WHERE idx=1");
  await save(call, doneA, doneB, final);
  expect(await retry()).toBeUndefined();
  db.exec("INSERT INTO executor_metadata VALUES(2,X'08041805')");
  await stop();
  expect(await retry()).toMatchObject(success);
});

it.each(["normal", "cancelled"])(
  "checks summary ownership when it is ahead of the %s executor",
  async (reason) => {
    const { pending, db, index, save, bind, retry } = await createTurn();
    await bind(false);
    await writeFile(
      join(dirname(pending), requestId + "." + conversationId + "." + reason + ".stop"),
      "marked",
    );
    if (reason === "cancelled")
      db.exec("UPDATE executor_metadata SET data=X'08021805' WHERE idx=1");
    await save(call, doneA, doneB, final);
    index.exec("UPDATE conversation_summaries SET last_user_input_step_index=4");
    expect(await retry()).toBeUndefined();
    index.exec("UPDATE conversation_summaries SET last_user_input_step_index=1");
    expect(await retry()).toMatchObject(reason === "normal" ? success : { status: "cancelled" });
  },
);
