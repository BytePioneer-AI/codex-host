import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { connect } from "../src/bridge.js";
import { activeInputStep } from "../src/stop.js";
import { dispatchBoundary, snapshotHistory } from "../src/native-import.js";
import { result } from "../src/receipt.js";
import {
  a,
  b,
  call,
  conversationId as id,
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

const later = { ...final, step_index: 7, created_at: "2026-01-01T00:00:07Z", content: "verified" };
const invocation =
  "INSERT INTO steps VALUES(7,15,3,NULL,NULL); INSERT INTO executor_metadata VALUES(2,X'08041807')";
const visible = { ...success, reply: later.content };

function message(content: string, sender: string, kind?: string, recipient = id) {
  return field(
    114,
    Buffer.concat([
      field(1, content),
      ...(kind ? [field(3, kind)] : []),
      field(4, Buffer.concat([field(2, recipient), field(3, sender)])),
    ]),
  );
}
function tool(name: string, args = "{}") {
  return Buffer.concat([
    Buffer.from([24, 2]),
    field(4, Buffer.concat([field(2, name), field(3, args)])),
  ]);
}

for (const hook of [true, false]) {
  it.each(["child", "system"])(
    "settles a verified %s report across replay, reconnect and delayed delivery, Hook " + hook,
    async (kind) => {
      const { db, index, save, bind, retry, home, root } = await createTurn();
      const child = kind === "child",
        sender = child ? randomUUID() : "system";
      const content =
        "[Message] sender=" + sender + " priority=MESSAGE_PRIORITY_HIGH content=report";
      const report = {
        step_index: 6,
        type: "SYSTEM_MESSAGE",
        source: "SYSTEM",
        status: "DONE",
        content,
      };
      const created =
        "Created the following subagent:\n" + JSON.stringify({ conversationId: sender });
      const prefix = child
        ? [
            { ...call, tool_calls: [{ name: "invoke_subagent" }, { name: "run_command" }] },
            { ...doneA, content: created },
            doneB,
            final,
          ]
        : [call, doneA, doneB, final];
      if (child)
        db.prepare("UPDATE steps SET metadata=?,step_payload=? WHERE idx=3").run(
          tool("invoke_subagent"),
          field(140, field(2, field(1, created))),
        );
      const put = (to: string) =>
        db
          .prepare("INSERT OR REPLACE INTO steps VALUES(6,101,3,X'1805',?)")
          .run(message(content, sender, child ? "agent_message" : undefined, to));
      db.exec(invocation);
      index.exec("UPDATE conversation_summaries SET step_count=8");
      await bind(hook);
      await save(...prefix, report, later);
      put(randomUUID());
      expect(await retry()).toBeUndefined();
      if (child) {
        db.prepare("UPDATE steps SET step_payload=? WHERE idx=6").run(
          field(114, Buffer.concat([field(1, content), field(3, "agent_message")])),
        );
        expect(await retry()).toBeUndefined();
      }
      put(id);
      db.exec("UPDATE executor_metadata SET data=X'1807' WHERE idx=2");
      expect(await retry()).toBeUndefined();
      db.exec("UPDATE executor_metadata SET data=X'08041807' WHERE idx=2");
      for (const order of [
        [report, later],
        [later, report],
        [report, later, report],
      ]) {
        await save(...prefix, ...order);
        await Promise.all([retry(), retry()]);
        expect(await result(root, receipt, "test")).toMatchObject(visible);
        expect(await snapshotHistory(home, id, "align")).toMatchObject([visible]);
        expect(await dispatchBoundary(home, id, true)).toMatchObject({ afterStep: 7 });
        expect(await readdir(join(root, "pending"))).toEqual([]);
        if (order.length === 2) {
          await unlink(join(root, "completed", requestId + ".json"));
          await bind(hook);
        }
      }
    },
  );

  it(
    "accepts cancellation of an earlier daemon only with matching command evidence, Hook " + hook,
    async () => {
      const { db, index, home, file, pending, retry, taskNotice } = await createTurn();
      const sender = id + "/task-2";
      const notice = taskNotice(7, true, 2);
      notice.content = notice.content
        .replace("MESSAGE_PRIORITY_HIGH", "MESSAGE_PRIORITY_LOW")
        .replace("finished with result:", "was canceled with result:");
      const put = db.prepare("INSERT OR REPLACE INTO steps VALUES(?,?,?,?,?)");
      put.run(0, 14, 3, Buffer.from([24, 4]), field(19, field(2, "previous")));
      put.run(1, 15, 3, null, null);
      const setDaemon = (daemon: boolean) =>
        put.run(
          2,
          132,
          6,
          tool("run_command", JSON.stringify({ IsDaemon: daemon })),
          field(148, Buffer.concat([field(1, sender), Buffer.from([48, 1])])),
        );
      put.run(3, 15, 3, null, null);
      put.run(4, 14, 3, Buffer.from([24, 4]), field(19, field(2, prompt)));
      put.run(6, 132, 3, tool("stop_background_task"), field(140, field(1, "ok")));
      put.run(
        7,
        101,
        3,
        Buffer.from([24, 5]),
        message(notice.content, sender, "task_notification"),
      );
      put.run(8, 15, 3, null, null);
      db.exec(
        "UPDATE executor_metadata SET data=X'08041803' WHERE idx=0; UPDATE executor_metadata SET data=X'08041808' WHERE idx=1",
      );
      index.exec("UPDATE conversation_summaries SET step_count=9,last_user_input_step_index=4");
      const prefix = [
        { ...input, step_index: 0, content: "previous" },
        { ...call, step_index: 1 },
        {
          ...a,
          step_index: 2,
          content: "Tool is running as a background task with task id: " + sender,
        },
        { ...final, step_index: 3 },
        { ...input, step_index: 4 },
        { ...call, step_index: 5, tool_calls: [{ name: "stop_background_task" }] },
        { ...doneB, step_index: 6 },
      ];
      const log = (...end: object[]) =>
        writeFile(file, [...prefix, ...end].map((s) => JSON.stringify(s)).join("\n"));
      const answer = { ...later, step_index: 8 };
      await writeFile(
        pending,
        JSON.stringify({ ...receipt, marker, afterStep: 3, afterLines: 4, executorBoundary: 0 }),
      );
      if (hook)
        await writeFile(join(dirname(pending), requestId + "." + id + ".normal.stop"), "marked");
      setDaemon(false);
      await log(notice, answer);
      expect(await retry()).toBeUndefined();
      setDaemon(true);
      await log(answer, notice, notice);
      expect(await retry()).toMatchObject(visible);
      expect((await snapshotHistory(home, id, "align")).at(-1)).toMatchObject(visible);
    },
  );

  it(
    "checks a late ordinary tool against its actual terminal native row, Hook " + hook,
    async () => {
      const { db, save, bind, retry, home } = await createTurn();
      await bind(hook);
      const plan = { ...call, tool_calls: [{ name: "view_file" }, { name: "run_command" }] };
      await save(plan, doneB, final, doneA);
      const replace = (status: number, name: string) =>
        db
          .prepare("UPDATE steps SET status=?,metadata=?,step_payload=? WHERE idx=3")
          .run(status, tool(name), field(140, field(1, "read")));
      replace(2, "view_file");
      expect(await retry()).toBeUndefined();
      replace(3, "run_command");
      expect(await retry()).toBeUndefined();
      replace(3, "view_file");
      expect(await retry()).toMatchObject(success);
      expect(await snapshotHistory(home, id, "align")).toMatchObject([success]);
    },
  );
}

it("restores an earlier completed request after a manual App turn without claiming its answer", async () => {
  const { db, index, home, root, save, bind } = await createTurn();
  await bind(false);
  const other = { ...input, step_index: 6, content: "manual" };
  await save(call, doneA, doneB, final, other, later);
  await mkdir(join(root, "sessions"));
  await writeFile(
    join(root, "sessions", id + ".json"),
    JSON.stringify({ cwd: home, turns: [{ requestId, text: "test" }] }),
  );
  db.prepare("INSERT INTO steps VALUES(6,14,3,X'1804',?)").run(field(19, field(2, "different")));
  db.exec(invocation);
  index.exec("UPDATE conversation_summaries SET step_count=8,last_user_input_step_index=6");
  const history = async (imported: boolean) =>
    (await connect(home, home, imported ? id : undefined)).history(id, home, "align");
  for (const imported of [true, false])
    await expect(history(imported)).rejects.toMatchObject({ code: "sessionBusy" });
  // A detached import must not publish an apparent success on either side of a pending binding.
  expect(await snapshotHistory(home, id)).toEqual([]);
  db.prepare("UPDATE steps SET step_payload=? WHERE idx=6").run(field(19, field(2, other.content)));
  db.exec("UPDATE steps SET status=2 WHERE idx=4");
  await expect(history(false)).rejects.toMatchObject({ code: "sessionBusy" });
  db.exec("UPDATE steps SET status=3 WHERE idx=4");
  for (const imported of [true, false])
    expect(await history(imported)).toMatchObject([
      success,
      { text: "manual", reply: later.content },
    ]);
  expect(await result(root, receipt, "test")).toMatchObject(success);
  expect(await dispatchBoundary(home, id, false)).toMatchObject({ afterStep: 7 });
});

it("ignores an unrelated browser subagent notice after the final reply", async () => {
  const { save, bind, retry, index, home, file } = await createTurn();
  await bind(false);
  const sender = randomUUID();
  index
    .prepare(
      "INSERT INTO conversation_summaries VALUES (?,'CASCADE_RUN_STATUS_IDLE',0,1,0,?,?,?,0,'[]',NULL)",
    )
    .run(sender, id, -1, "browser");
  const notice = {
    step_index: 6,
    type: "SYSTEM_MESSAGE",
    source: "SYSTEM",
    status: "DONE",
    content:
      "[Message] timestamp=2026-12-24T09:56:30Z sender=" +
      sender +
      " priority=MESSAGE_PRIORITY_HIGH content=Browser subagent completed",
  };
  await save(call, doneA, doneB, final, notice);
  expect(await retry()).toMatchObject(success);
});

it("recovers a missing Stop on a wrapped system prompt only for a matching native input", async () => {
  const { db, save, home, file, bind, retry } = await createTurn();
  await bind(false);
  await save(call, doneA, doneB, final);
  const system = {
    ...input,
    type: "SYSTEM_MESSAGE",
    source: "SYSTEM",
    content:
      "<SYSTEM_MESSAGE>\n" +
      prompt +
      "\n</SYSTEM_MESSAGE>\n<ADDITIONAL_METADATA>private</ADDITIONAL_METADATA>",
  };
  await writeFile(
    file,
    (await readFile(file, "utf8")).replace(JSON.stringify(input), JSON.stringify(system)),
  );
  const put = db.prepare(
    "UPDATE steps SET step_type=101,metadata=X'1805',step_payload=? WHERE idx=1",
  );
  for (const body of [
    field(114, field(1, "another\n" + marker)),
    message(prompt, randomUUID(), "agent_message"),
    message(prompt, id + "/task-3", "task_notification"),
    message(prompt, "system"),
    message(prompt, randomUUID(), undefined, randomUUID()),
  ]) {
    put.run(body);
    expect(await retry()).toBeUndefined();
  }
  put.run(field(114, field(1, prompt)));
  expect(await retry()).toMatchObject(success);
  expect(await snapshotHistory(home, id, "align")).toMatchObject([success]);
});

it("refuses a quoted marker in a native explicit input before offering control or a result", async () => {
  const { db, home, save, bind, retry } = await createTurn();
  await bind(true);
  await save(call, doneA, doneB, final);
  const put = db.prepare("UPDATE steps SET step_payload=? WHERE idx=1");
  for (const body of [
    "look " + marker,
    prompt + "\nmore",
    prompt + "\n" + marker,
    "<USER_REQUEST>\n" +
      prompt +
      "\n</USER_REQUEST>\n<ADDITIONAL_METADATA>log</ADDITIONAL_METADATA>",
  ]) {
    put.run(field(19, field(2, body)));
    db.exec("UPDATE executor_metadata SET data=X'1805' WHERE idx=1");
    expect.soft(await activeInputStep(home, receipt)).toBeUndefined();
    db.exec("UPDATE executor_metadata SET data=X'08041805' WHERE idx=1");
    expect(await retry()).toBeUndefined();
  }
  put.run(field(19, field(2, prompt)));
  expect(await retry()).toMatchObject(success);
});

it("recovers a clipped prefix only if the unique marker, prompt, step and executor all match", async () => {
  const { db, home, save, file, bind, retry } = await createTurn();
  await bind(false);
  await save(call, doneA, doneB, final);
  await writeFile(file, (await readFile(file, "utf8")).split("\n").slice(1).join("\n"));
  db.exec("UPDATE executor_metadata SET data=X'1805' WHERE idx=1");
  expect(await retry()).toBeUndefined();
  db.exec("UPDATE executor_metadata SET data=X'08041805' WHERE idx=1");
  expect(await retry()).toMatchObject(success);
  expect(await snapshotHistory(home, id, "align")).toMatchObject([success]);
  const put = db.prepare("UPDATE steps SET step_type=?, step_payload=? WHERE idx=1");
  for (const [kind, data] of [
    [14, field(19, field(2, prompt + "\nquoted"))],
    [101, message("example\n" + marker, "system")],
    [101, field(114, field(1, prompt))],
    [14, field(19, field(2, "different\n" + marker))],
  ] as const) {
    put.run(kind, data);
    await expect
      .soft(snapshotHistory(home, id, "align"), String(kind))
      .rejects.toMatchObject({ code: "sessionBusy" });
  }
});

it("recognizes a missing failure Hook only for a native terminal error with explicit error evidence", async () => {
  const { db, save, bind, retry } = await createTurn();
  await bind(false);
  const failed = { ...final, status: "ERROR", content: "", error: "native failure" };
  await save(call, doneA, doneB, failed);
  expect(await retry()).toBeUndefined();
  db.exec(
    "UPDATE steps SET status=7 WHERE idx=5;UPDATE executor_metadata SET data=X'08081805' WHERE idx=1",
  );
  expect(await retry()).toMatchObject({ requestId, status: "failed", reply: "" });
});

it("keeps a loaded receipt authoritative across a missing disk read and an ambiguous marker", async () => {
  const { save, home, file } = await createTurn();
  const saved = { ...success, text: "original" };
  const read = () => snapshotHistory(home, id, "settled", [saved]);
  await save(call, doneA, doneB, { ...final, content: "replacement" });
  expect.soft(await read()).toMatchObject([saved]);
  const raw = await readFile(file, "utf8");
  const quoted = "quoted\\n[codexhost:" + randomUUID() + "]\\n" + marker;
  await writeFile(file, raw.replace(JSON.stringify(prompt), '"' + quoted + '"'));
  const [turn] = await read();
  expect.soft(turn?.requestId).toBe("step-1");
  expect.soft(turn?.reply).toBe("replacement");
});

it("retains terminal usage after a stale running planner is replayed", async () => {
  const { home, save } = await createTurn();
  await save(
    { ...call, input_tokens: 10, output_tokens: 1 },
    doneA,
    doneB,
    { ...final, input_tokens: 20, output_tokens: 8 },
    planner,
  );
  const [turn] = await snapshotHistory(home, id, "align");
  expect(turn?.requests?.map((entry) => entry.outputTokens)).toEqual([1, 8]);
  expect(turn?.incompleteUsage).toBeUndefined();
});

it.each([true, false])(
  "binds a reused planner index to its delayed wake instead of arrival order, Hook %s",
  async (hook) => {
    const { db, index, home, root, taskNotice, bind, save, retry } = await createTurn();
    const notice = taskNotice(6, true);
    const fresh = { ...later, step_index: 5 };
    db.exec("UPDATE executor_metadata SET data=X'08041806' WHERE idx=1");
    index.exec("UPDATE conversation_summaries SET step_count=7");
    await bind(hook);
    for (const tail of [
      [fresh, fresh],
      [{ ...fresh, created_at: final.created_at }, notice],
      [notice, { ...fresh, created_at: "2026-01-01T00:00:05.500Z" }],
    ]) {
      await save(call, a, doneB, final, ...tail);
      expect(await retry()).toBeUndefined();
    }
    for (const tail of [
      [fresh, notice, fresh],
      [fresh, notice, final],
      [notice, fresh, notice],
      [fresh, final, notice],
    ]) {
      await bind(hook);
      await save(call, a, doneB, final, ...tail);
      expect(await retry()).toMatchObject(visible);
      expect(await snapshotHistory(home, id, "align")).toMatchObject([visible]);
      expect(await dispatchBoundary(home, id, false)).toMatchObject({ afterStep: 6 });
      await unlink(join(root, "completed", requestId + ".json"));
    }
  },
);

it("restores a clipped terminal revision when the same step is reused across an owned wake", async () => {
  const { save, file, db, index, bind, retry, taskNotice, home } = await createTurn();
  const first = { ...final, content: "first" };
  const notice = taskNotice(6, true);
  const current = { ...later, step_index: 5, content: "abcdefgh" };
  const clip = {
    ...current,
    content: "ab\n<truncated 4 bytes>\ngh",
    truncated_fields: ["content"],
  };
  db.exec("UPDATE executor_metadata SET data=X'08041806' WHERE idx=1");
  index.exec("UPDATE conversation_summaries SET step_count=7");
  await bind(false);
  await save(call, a, doneB, first, clip, notice);
  expect(await retry()).toMatchObject({ ...success, reply: clip.content });
  const path = join(dirname(file), "transcript_full.jsonl");
  const full = async (body: object) =>
    writeFile(
      path,
      [input, call, a, doneB, first, notice, body].map((step) => JSON.stringify(step)).join("\n"),
    );
  await full({ ...current, created_at: first.created_at });
  expect(await snapshotHistory(home, id)).toMatchObject([{ reply: clip.content }]);
  await full(current);
  const [turn] = await snapshotHistory(home, id, "align");
  expect(turn?.reply).toBe(current.content);
  expect(JSON.stringify(turn)).not.toContain("private");
});

it("restores public App reply parts only for a unique, matching input and terminal planner", async () => {
  const { home, file, save, db, index, taskNotice } = await createTurn();
  const notice = taskNotice(6, true);
  const clipped = "ab\n<truncated 4 bytes>\ngh",
    full = "abcdefgh";
  const part = { ...final, content: clipped, truncated_fields: ["content"] };
  const app = { ...input, created_at: "2026-01-01T00:00:01Z", content: "manual" };
  const path = join(dirname(file), "transcript_full.jsonl");
  db.prepare("UPDATE steps SET step_payload=? WHERE idx=1").run(field(19, field(2, app.content)));
  db.exec(invocation);
  index.exec("UPDATE conversation_summaries SET step_count=8");
  await save(call, a, doneB, part, notice, later);
  await writeFile(
    file,
    (await readFile(file, "utf8")).replace(JSON.stringify(input), JSON.stringify(app)),
  );
  const show = () => snapshotHistory(home, id, "align");
  const rows = [app, call, a, doneB, { ...final, content: full }, notice, later];
  const log = (events: object[]) =>
    writeFile(path, events.map((s) => JSON.stringify(s)).join("\n"));
  for (const foreign of [
    [{ ...app, content: "other" }, ...rows.slice(1)],
    [...rows, ...rows],
    [...rows.slice(0, -1), { ...later, content: "different" }],
  ]) {
    await log(foreign);
    expect(await show()).toMatchObject([
      { text: "manual", previousReplies: [clipped], reply: later.content },
    ]);
  }
  await log(rows);
  expect(await show()).toMatchObject([
    { text: "manual", previousReplies: [full], reply: later.content },
  ]);
  await log([{ ...app, content: "manual" }, call, doneA, doneB, { ...final, content: full }]);
  await save(call, doneA, doneB, part);
  await writeFile(
    file,
    (await readFile(file, "utf8")).replace(JSON.stringify(input), JSON.stringify(app)),
  );
  index.exec("UPDATE conversation_summaries SET step_count=6");
  db.exec("DELETE FROM steps WHERE idx>5;DELETE FROM executor_metadata WHERE idx>1");
  expect(await show()).toMatchObject([{ reply: full }]);
});

it("projects a confirmed terminal extension without changing the write-once receipt", async () => {
  const { home, save, root, bind, retry, db } = await createTurn();
  const before = { ...final, input_tokens: 20, output_tokens: 2 };
  const after = { ...before, output_tokens: 7, content: before.content + " extended" };
  await bind(true);
  await save(call, doneA, doneB, before);
  expect(await retry()).toMatchObject(success);
  await mkdir(join(root, "sessions"));
  await writeFile(
    join(root, "sessions", id + ".json"),
    JSON.stringify({ cwd: home, turns: [{ requestId, text: "test" }] }),
  );
  const client = await connect(home, home);
  const read = () => client.history(id, home, "align");
  for (const foreign of [
    { ...after, model: "other" },
    { ...after, content: "different" },
    { ...after, output_tokens: 1 },
  ]) {
    await save(call, doneA, doneB, before, foreign);
    expect(await read()).toMatchObject([success]);
  }
  await save(call, doneA, doneB, before, after);
  db.exec("UPDATE steps SET status=2 WHERE idx=5");
  expect(await read()).toMatchObject([success]);
  db.exec("UPDATE steps SET status=3 WHERE idx=5");
  expect(await read()).toMatchObject([{ ...success, reply: after.content }]);
  await save(call, doneA, doneB, before, after, before);
  const [latest] = await read();
  expect.soft(latest?.reply).toBe(after.content);
  expect.soft(latest?.requests?.at(-1)?.outputTokens).toBe(7);
  expect(await result(root, receipt, "test")).toMatchObject(success);
});

it("restores an imported planner and its usage when a notification is delayed past the stream", async () => {
  const { db, index, home, file, save, taskNotice } = await createTurn();
  db.prepare("UPDATE steps SET step_payload=? WHERE idx=1").run(field(19, field(2, "manual")));
  const notice = taskNotice(6, true);
  index.exec("UPDATE conversation_summaries SET step_count=7");
  const original = { ...final, input_tokens: 4, output_tokens: 2 };
  const fresh = { ...later, step_index: 5, input_tokens: 8, output_tokens: 5 };
  const stream = { ...fresh, status: "RUNNING", content: "" };
  const prefix = { ...fresh, output_tokens: 3, content: "ver" };
  const start = { ...call, input_tokens: 3, output_tokens: 1 };
  for (const order of [
    [original, fresh, notice, fresh],
    [original, stream, notice, fresh],
    [original, notice, stream, fresh],
    [fresh, notice, original],
    [notice, original, fresh],
    [notice, fresh, original],
    [fresh, original, notice],
    [original, notice, prefix, fresh, prefix],
    [original, notice, fresh, prefix],
  ]) {
    await save(start, a, doneB, ...order);
    await writeFile(
      file,
      (await readFile(file, "utf8")).replace(JSON.stringify(prompt), JSON.stringify("manual")),
    );
    const [item] = await snapshotHistory(home, id);
    const label = order.map((o) => o.content).join(" then ");
    expect.soft(item?.reply, label).toBe(fresh.content);
    expect
      .soft(
        item?.requests?.map((e) => e.outputTokens),
        label,
      )
      .toEqual([1, 2, 5]);
    if (item?.reply === fresh.content) {
      expect(await snapshotHistory(home, id, "align")).toMatchObject([{ reply: fresh.content }]);
      expect(await dispatchBoundary(home, id, true)).toMatchObject({ afterStep: 6 });
    }
  }
});

it("recovers a later interrupted question after a pinned background stop when neither Hook arrives", async () => {
  const { pending, db, index, save, bind, retry, taskNotice } = await createTurn();
  const notice = taskNotice(6, true);
  await bind(false);
  await writeFile(
    join(dirname(pending), requestId + "." + id + ".background"),
    JSON.stringify({ trajectory, step: 5, executor: 1, targets: [], commands: [3] }),
  );
  db.exec(
    "INSERT INTO steps VALUES(7,15,3,NULL,NULL),(8,132,2,NULL,NULL); INSERT INTO executor_metadata VALUES(2,X'1808')",
  );
  index.exec("UPDATE conversation_summaries SET step_count=9");
  await save(
    call,
    a,
    doneB,
    final,
    notice,
    { ...later, content: "", tool_calls: [{ name: "ask_question" }] },
    { ...doneB, step_index: 8, status: "WAITING" },
  );
  expect(await retry()).toBeUndefined();
  db.exec("UPDATE executor_metadata SET data=X'08021808' WHERE idx=2");
  expect(await retry()).toBeUndefined();
  db.exec("UPDATE steps SET status=6 WHERE idx=8");
  expect(await retry()).toMatchObject({ requestId, status: "cancelled", reply: "" });
});

it("reconciles multiple reuses in every order with one distinct owned wake per invocation", async () => {
  const { save, home, db, index, taskNotice, bind, retry } = await createTurn();
  const first = taskNotice(6, true);
  const second = taskNotice(7, true, 4);
  second.content = second.content.replace("00:00:06Z", "00:00:08Z");
  const sender = id + "/task-4";
  db.prepare("UPDATE steps SET step_payload=? WHERE idx=7").run(
    message(second.content, sender, "task_notification"),
  );
  db.exec("UPDATE executor_metadata SET data=X'08041807' WHERE idx=1");
  index.exec("UPDATE conversation_summaries SET step_count=8");
  const one = { ...final, input_tokens: 10, output_tokens: 2 };
  const two = { ...one, content: "second", created_at: later.created_at, output_tokens: 3 };
  const three = { ...one, content: "third", created_at: "2026-01-01T00:00:09Z", output_tokens: 4 };
  function* orders(items: object[]): Generator<object[]> {
    if (!items.length) yield [];
    for (const [pos, item] of items.entries())
      for (const rest of orders(items.filter((_, i) => pos !== i))) yield [item, ...rest];
  }
  const start = { ...call, input_tokens: 5, output_tokens: 1 };
  for (const order of orders([one, first, two, second, three])) {
    await save(start, a, b, ...order);
    const [turn] = await snapshotHistory(home, id);
    expect(
      turn?.reply,
      order.map((x) => [one, first, two, second, three].indexOf(x as typeof one)).join(","),
    ).toBe(three.content);
    expect(turn?.requests?.map((x) => x.outputTokens)).toEqual([1, 2, 3, 4]);
  }
  await save(start, a, b, one, first, two, three);
  await expect(snapshotHistory(home, id, "align")).rejects.toMatchObject({ code: "sessionBusy" });
  await bind(false);
  db.exec(
    "UPDATE executor_metadata SET data=X'08041805' WHERE idx=1;INSERT INTO executor_metadata VALUES(2,X'08041806'),(3,X'08041807')",
  );
  await save(start, a, b, first, one, two, second);
  expect(await retry()).toBeUndefined();
  await save(start, a, b, first, one, two, second, three);
  db.exec("UPDATE executor_metadata SET data=X'1806' WHERE idx=2");
  expect(await retry()).toBeUndefined();
  db.exec("UPDATE executor_metadata SET data=X'08041806' WHERE idx=2");
  expect(await retry()).toMatchObject({ ...success, reply: three.content });
});
