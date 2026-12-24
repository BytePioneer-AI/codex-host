import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { boundTrajectory, executorBoundary } from "../src/cancel.js";
import { snapshotHistory } from "../src/native-import.js";
import { dataRoot, sidecarId, transcriptPath } from "../src/paths.js";
import { canCancel, handleStop, recheckStop } from "../src/stop.js";
import { serve } from "../src/sidecar.js";
import { call } from "../src/pipe.js";

function varint(n: number): number[] {
  return n < 128 ? [n] : [128 | (n & 127), ...varint(n >>> 7)];
}

function field(key: number, value: string | Buffer) {
  const bytes = Buffer.from(value);
  return Buffer.concat([Buffer.from([...varint(key * 8 + 2), ...varint(bytes.length)]), bytes]);
}

it.each([
  "agents",
  "command",
  "command update",
  "command retimed",
  "late command",
  "command first",
  "agent first",
])(
  "interrupts only the current turn and recovers without a second parent Stop (%s)",
  async (kind) => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "desktop-stop-children-")));
    const id = randomUUID(),
      requestId = randomUUID(),
      projectId = randomUUID();
    const receipt = { conversationId: id, requestId };
    const marker = "[codexhost:" + requestId + "]";
    const root = dataRoot(home),
      log = transcriptPath(home, id);
    const cfg = join(home, ".gemini", "config"),
      native = join(home, ".gemini", "antigravity");
    const running = "CASCADE_RUN_STATUS_RUNNING",
      idle = "CASCADE_RUN_STATUS_IDLE";
    const save = (file: string, value: object) => writeFile(file, JSON.stringify(value));
    const databases: DatabaseSync[] = [];
    const summaries: Record<string, object> = {};
    const sent: object[] = [];
    let close: (() => Promise<void>) | undefined;
    try {
      for (const dir of [dirname(log), join(cfg, "projects"), join(native, "conversations")])
        await mkdir(dir, { recursive: true });
      await save(join(cfg, "config.json"), {
        sidecars: { [sidecarId]: { enabled: true, projectId } },
      });
      await save(join(cfg, "hooks.json"), {
        [sidecarId]: { Stop: [{ type: "command", command: "node stop.mjs" }] },
      });
      await save(join(cfg, "projects", projectId + ".json"), {
        id: projectId,
        sidecar: { sidecarId },
      });
      const index = new DatabaseSync(join(native, "conversation_summaries.db"));
      databases.push(index);
      index.exec(
        "CREATE TABLE conversation_summaries(conversation_id,status,not_fully_idle,step_count,killed,parent_conversation_id)",
      );
      const database = (key: string) => {
        const db = new DatabaseSync(join(native, "conversations", key + ".db"));
        databases.push(db);
        db.exec(
          "CREATE TABLE trajectory_meta(cascade_id,trajectory_id); CREATE TABLE trajectory_metadata_blob(data); CREATE TABLE executor_metadata(idx,data); CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type,status,metadata,step_payload)",
        );
        const trajectoryId = randomUUID(),
          parent = key === id;
        db.prepare("INSERT INTO trajectory_meta VALUES(?,?)").run(key, trajectoryId);
        db.prepare("INSERT INTO trajectory_metadata_blob VALUES(?)").run(
          Buffer.concat([
            ...(parent ? [] : [field(5, id)]),
            field(6, id),
            field(7, "file:///test"),
            field(18, projectId),
          ]),
        );
        summaries[key] = {
          trajectoryId,
          status: parent ? idle : running,
          stepCount: parent ? 5 : 2,
          ...(parent ? { lastUserInputStepIndex: 0 } : {}),
          trajectoryMetadata: {
            rootConversationId: id,
            ...(parent ? {} : { parentConversationId: id }),
          },
        };
        index
          .prepare("INSERT INTO conversation_summaries VALUES(?,?,1,?,0,?)")
          .run(key, parent ? idle : running, parent ? 5 : 0, parent ? null : id);
        return db;
      };
      const db = database(id);
      db.exec(
        "INSERT INTO executor_metadata VALUES(0,X'08041804'); INSERT INTO steps VALUES(4,15,3,NULL,NULL)",
      );
      db.prepare("INSERT INTO steps VALUES(0,14,3,NULL,?)").run(Buffer.from(marker));
      const mixed = kind === "command first" || kind === "agent first";
      const late = kind === "late command";
      const retimed = kind === "command retimed" || late;
      const commandOnly = kind === "command" || kind === "command update" || retimed;
      const children =
        kind === "agents" ? [randomUUID(), randomUUID()] : mixed ? [randomUUID()] : [];
      const subs = children.map((key, i) => {
        const sub = database(key);
        sub.exec(
          "INSERT INTO executor_metadata VALUES(0,X'1801'); INSERT INTO steps VALUES(1,15,2,NULL,NULL)",
        );
        const metadata = Buffer.concat([
          Buffer.from([24, 2]),
          field(4, field(2, "invoke_subagent")),
        ]);
        const output =
          "Created the following subagent:\n" + JSON.stringify({ conversationId: key });
        db.prepare("INSERT INTO steps VALUES(?,132,3,?,?)").run(
          i + 1,
          metadata,
          field(140, field(2, field(1, output))),
        );
        return sub;
      });
      const task = (step: number, daemon: boolean) => {
        const metadata = Buffer.concat([
          Buffer.from([24, 2]),
          field(
            4,
            Buffer.concat([
              field(2, "run_command"),
              field(3, JSON.stringify({ IsDaemon: daemon })),
            ]),
          ),
        ]);
        const task = Buffer.concat([
          field(1, id + "/task-" + step),
          ...(daemon ? [Buffer.from([48, 1])] : []),
        ]);
        db.prepare("INSERT OR REPLACE INTO steps VALUES(?,132,2,?,?)").run(
          step,
          metadata,
          field(148, task),
        );
        return {
          step_index: step,
          ...(retimed ? { created_at: "2026-01-01T00:00:02Z" } : {}),
          type: "GENERIC",
          source: "MODEL",
          status: "RUNNING",
          content: "Tool is running as a background task with task id: " + id + "/task-" + step,
        };
      };
      await writeFile(
        log,
        [
          { step_index: 0, type: "USER_INPUT", source: "USER_EXPLICIT", content: marker },
          ...(late
            ? [task(1, true)]
            : commandOnly
              ? [task(1, true), task(2, false)]
              : mixed
                ? [task(2, false)]
                : []),
          {
            step_index: 4,
            type: "PLANNER_RESPONSE",
            source: "MODEL",
            status: "DONE",
            content: "delegated",
          },
          ...(late ? [task(2, false)] : []),
        ]
          .map((x) => JSON.stringify(x))
          .join("\n"),
      );
      let reject = !commandOnly;
      const start = () =>
        serve(
          home,
          home,
          async () => {
            throw Error("unexpected prompt");
          },
          [],
          async (method, body) => {
            if (method === "GetAllCascadeTrajectories") return { trajectorySummaries: summaries };
            if (method === "CancelCascadeSteps") {
              if (reject && kind === "agent first") throw Error("unavailable");
              sent.push(body!);
              return {};
            }
            if (method !== "CancelCascadeInvocation") throw Error("unexpected RPC");
            if (reject && kind !== "agent first") throw Error("unavailable");
            sent.push(body!);
            return {};
          },
        );
      close = await start();
      await save(join(root, "pending", requestId + ".json"), { ...receipt, marker, afterStep: -1 });
      await save(join(root, "sessions", id + ".json"), {
        cwd: home,
        turns: [{ requestId, text: "ask" }],
      });
      const cancel = () => call(root, "/cancel", { ...receipt, cwd: home });
      const done = join(root, "completed", requestId + ".json");
      const refused = async () => {
        await expect(cancel()).rejects.toMatchObject({ code: "invalidState" });
        expect(sent).toEqual([]);
      };
      db.exec("INSERT INTO steps VALUES(5,14,3,NULL,NULL)");
      await refused();
      db.exec("DELETE FROM steps WHERE idx=5");
      const update = (status: string) =>
        writeFile(
          log,
          "\n" +
            JSON.stringify({
              step_index: 2,
              type: "GENERIC",
              source: "MODEL",
              status,
              ...(retimed ? { created_at: "2026-01-01T00:00:07Z" } : {}),
            }),
          { flag: "a" },
        );
      if (mixed) {
        const commandFirst = kind === "command first";
        const stopCommand = { cascadeId: id, stepIndices: [2] };
        const stopChild = {
          cascadeId: children[0],
          killBackgroundTasks: true,
          notifyParent: false,
        };
        const finishChild = () => {
          subs[0]!.exec(
            "UPDATE executor_metadata SET data=X'08021801'; UPDATE steps SET status=6 WHERE idx=1",
          );
          index
            .prepare(
              "UPDATE conversation_summaries SET status=?, not_fully_idle=0, step_count=2 WHERE parent_conversation_id=?",
            )
            .run(idle, id);
          Object.assign(summaries[children[0]!]!, { status: idle });
        };
        await expect(cancel()).rejects.toMatchObject({ code: "nativeFailure" });
        expect(sent.splice(0)).toEqual([commandFirst ? stopCommand : stopChild]);
        if (commandFirst) db.exec("UPDATE steps SET status=6 WHERE idx=2");
        else finishChild();
        await close();
        reject = false;
        close = await start();
        await recheckStop(home, receipt);
        await expect(readFile(done)).rejects.toMatchObject({ code: "ENOENT" });
        if (commandFirst) {
          // A reactivated parent isn't one of the original background targets.
          db.exec("INSERT INTO executor_metadata VALUES(1,X'1804')");
          await refused();
          db.exec("DELETE FROM executor_metadata WHERE idx=1");
          task(3, false);
          await refused();
          db.exec("DELETE FROM steps WHERE idx=3");
        } else {
          // Even an idle child must still belong to the pinned invocation.
          subs[0]!.exec("INSERT INTO executor_metadata VALUES(1,X'08021801')");
          await refused();
          subs[0]!.exec("DELETE FROM executor_metadata WHERE idx=1");
        }
        await expect(cancel()).resolves.toEqual(receipt);
        expect(sent).toEqual([commandFirst ? stopChild : stopCommand]);
        if (commandFirst) finishChild();
        else {
          // The child stopped but the command completed naturally during retry.
          db.exec("UPDATE steps SET status=3 WHERE idx=2");
          await update("DONE");
        }
        index.exec("UPDATE conversation_summaries SET not_fully_idle=0");
        await Promise.all([recheckStop(home, receipt), recheckStop(home, receipt)]);
        expect(JSON.parse(await readFile(done, "utf8"))).toEqual({
          ...receipt,
          status: "cancelled",
          reply: "",
        });
        expect(await readdir(join(root, "pending"))).toEqual([]);
        return;
      }
      if (commandOnly) {
        task(2, true);
        await refused();
        task(2, false);
        await expect(cancel()).resolves.toEqual(receipt);
        expect(sent).toEqual([{ cascadeId: id, stepIndices: [2] }]);
        if (kind === "command update" || retimed) await update("CANCELED");
        index.exec("UPDATE conversation_summaries SET not_fully_idle=0");
        await recheckStop(home, receipt);
        await expect(readFile(done)).rejects.toMatchObject({ code: "ENOENT" });
        db.exec("UPDATE steps SET status=3 WHERE idx=2");
        await recheckStop(home, receipt);
        await expect(readFile(done)).rejects.toMatchObject({ code: "ENOENT" });
        db.exec("UPDATE steps SET status=6 WHERE idx=2");
        const tail = await readFile(log);
        // An appended command status cannot carry the old stop into another tool or input.
        for (const next of [
          { step_index: 3, type: "GENERIC", source: "MODEL", status: "DONE" },
          { step_index: 5, type: "USER_INPUT", source: "USER_EXPLICIT", content: "next" },
        ]) {
          await writeFile(log, "\n" + JSON.stringify(next), { flag: "a" });
          await recheckStop(home, receipt);
          await expect(readFile(done)).rejects.toMatchObject({ code: "ENOENT" });
          await writeFile(log, tail);
        }
        await recheckStop(home, receipt);
        expect(JSON.parse(await readFile(done, "utf8"))).toEqual({
          ...receipt,
          status: "cancelled",
          reply: "",
        });
        expect(await readdir(join(root, "pending"))).toEqual([]);
        return;
      }
      subs[1]!.exec("INSERT INTO steps VALUES(2,14,3,NULL,NULL)");
      await refused();
      subs[1]!.exec("DELETE FROM steps WHERE idx=2");
      db.exec("UPDATE steps SET status=2 WHERE idx=1");
      await refused();
      db.exec("UPDATE steps SET status=3 WHERE idx=1");
      // Desktop can write the first executor row only when the child stops.
      subs[1]!.exec("DELETE FROM executor_metadata");
      await refused();
      const initial = (sender: string) =>
        subs[1]!
          .prepare("INSERT OR REPLACE INTO steps VALUES(0,101,3,NULL,?)")
          .run(
            field(
              114,
              Buffer.concat([
                field(3, "agent_message"),
                field(4, Buffer.concat([field(2, children[1]!), field(3, sender)])),
              ]),
            ),
          );
      initial(randomUUID());
      await refused();
      initial(id);
      // Only a confirmed follow-up from this child's own parent can
      // continue this invocation without making the stop ambiguous.
      const followUp = (sender: string) =>
        subs[0]!
          .prepare("INSERT OR REPLACE INTO steps VALUES(2,101,3,X'1805',?)")
          .run(
            field(
              114,
              Buffer.concat([
                field(
                  1,
                  "[Message] sender=" + sender + " priority=MESSAGE_PRIORITY_HIGH content=continue",
                ),
                field(3, "agent_message"),
                field(4, Buffer.concat([field(2, children[0]!), field(3, sender)])),
              ]),
            ),
          );
      followUp(randomUUID());
      await refused();
      followUp(id);
      await expect(cancel()).rejects.toMatchObject({ code: "nativeFailure" });
      reject = false;
      await recheckStop(home, receipt);
      await expect(readFile(done)).rejects.toMatchObject({ code: "ENOENT" });
      // A retry must not cancel a new invocation on a previously targeted child.
      subs[0]!.exec("INSERT INTO executor_metadata VALUES(1,X'1802')");
      await refused();
      subs[0]!.exec("DELETE FROM executor_metadata WHERE idx=1");
      await expect(cancel()).resolves.toEqual(receipt);
      expect(sent).toEqual(
        children.map((cascadeId) => ({
          cascadeId,
          killBackgroundTasks: true,
          notifyParent: false,
        })),
      );
      await close();
      close = undefined;
      await recheckStop(home, receipt);
      await expect(readFile(done)).rejects.toMatchObject({ code: "ENOENT" });
      subs[0]!.exec("DELETE FROM steps WHERE idx=2");
      subs[1]!.exec("INSERT INTO executor_metadata VALUES(0,X'1801')");
      for (const sub of subs)
        sub.exec(
          "UPDATE executor_metadata SET data=X'08021801'; UPDATE steps SET status=6 WHERE idx=1",
        );
      index.exec(
        "UPDATE conversation_summaries SET status='CASCADE_RUN_STATUS_IDLE',not_fully_idle=0,step_count=2 WHERE parent_conversation_id IS NOT NULL",
      );
      await recheckStop(home, receipt);
      await expect(readFile(done)).rejects.toMatchObject({ code: "ENOENT" });
      index.exec("UPDATE conversation_summaries SET not_fully_idle=0");
      // A newer input in the native database wins over a delayed snapshot.
      db.exec("INSERT INTO steps VALUES(5,14,3,NULL,NULL)");
      await recheckStop(home, receipt);
      await expect(readFile(done)).rejects.toMatchObject({ code: "ENOENT" });
      db.exec("DELETE FROM steps WHERE idx=5");
      await Promise.all([recheckStop(home, receipt), recheckStop(home, receipt)]);
      expect(JSON.parse(await readFile(done, "utf8"))).toEqual({
        ...receipt,
        status: "cancelled",
        reply: "",
      });
      expect(await readdir(join(root, "pending"))).toEqual([]);
      expect(await snapshotHistory(home, id, "align")).toMatchObject([
        { requestId, status: "cancelled" },
      ]);
    } finally {
      await close?.();
      for (const db of databases) db.close();
      await rm(home, { recursive: true, force: true });
    }
  },
);

it.each(["owned", "unrelated"])(
  "checks %s agent reports and distinguishes daemons from running tools",
  async (kind) => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "desktop-child-")));
    const id = randomUUID(),
      child = randomUUID(),
      requestId = randomUUID();
    const marker = "[codexhost:" + requestId + "]";
    const receipt = { conversationId: id, requestId };
    const path = transcriptPath(home, id),
      root = dataRoot(home);
    const native = join(home, ".gemini", "antigravity");
    for (const dir of [
      dirname(path),
      join(root, "completed"),
      join(root, "pending"),
      join(native, "conversations"),
    ])
      await mkdir(dir, { recursive: true });
    const db = new DatabaseSync(join(native, "conversations", id + ".db"));
    const index = new DatabaseSync(join(native, "conversation_summaries.db"));
    try {
      const header = "[Message] sender=" + child + " priority=MESSAGE_PRIORITY_HIGH content=";
      const model = {
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        created_at: "2026-01-01T00:00:00Z",
      };
      const tool = { type: "GENERIC", source: "MODEL" };
      const task = id + "/task-5";
      const steps = [
        { type: "USER_INPUT", source: "USER_EXPLICIT", content: "request\n\n" + marker },
        tool,
        { ...model, content: "workers started" },
        { type: "SYSTEM_MESSAGE", source: "SYSTEM", content: header + "report" },
        { ...model, tool_calls: [{ name: "run_command" }] },
        {
          ...tool,
          status: "RUNNING",
          content: "Tool is running as a background task with task id: " + task,
        },
      ];
      for (const full of [false, true]) {
        const final = full
          ? { content: "abcdefgh" }
          : { content: "ab\n<truncated 4 bytes>\ngh", truncated_fields: ["content"] };
        await writeFile(
          full ? join(dirname(path), "transcript_full.jsonl") : path,
          [...steps, { ...model, ...final }]
            .map((s, step_index) => JSON.stringify({ step_index, status: "DONE", ...s }))
            .join("\n"),
        );
      }
      await writeFile(
        join(root, "pending", requestId + ".json"),
        JSON.stringify({ ...receipt, marker, afterStep: -1 }),
      );
      db.exec(
        "CREATE TABLE trajectory_meta(cascade_id,trajectory_id); CREATE TABLE trajectory_metadata_blob(data); CREATE TABLE executor_metadata(idx,data); CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type,status,metadata,step_payload); INSERT INTO executor_metadata VALUES (0,X'08041802'),(1,X'08041806')",
      );
      db.prepare("INSERT INTO trajectory_meta VALUES(?,?)").run(id, randomUUID());
      db.prepare("INSERT INTO trajectory_metadata_blob VALUES(?)").run(
        Buffer.concat([field(6, id), field(7, "file:///workspace"), field(18, randomUUID())]),
      );
      const put = db.prepare("INSERT OR REPLACE INTO steps VALUES(?,?,?,?,?)");
      put.run(0, 14, 3, null, Buffer.from(marker));
      const toolMeta = (name: string, daemon = false) =>
        Buffer.concat([
          Buffer.from([24, 2]),
          field(4, Buffer.concat([field(2, name), field(3, JSON.stringify({ IsDaemon: daemon }))])),
        ]);
      const created = JSON.stringify({ conversationId: kind === "owned" ? child : randomUUID() });
      put.run(
        1,
        132,
        3,
        toolMeta("invoke_subagent"),
        field(140, field(2, field(1, "Created the following subagent:\n" + created))),
      );
      put.run(2, 15, 3, null, null);
      put.run(
        3,
        101,
        3,
        Buffer.from([24, 5]),
        field(
          114,
          Buffer.concat([
            field(1, header + "report"),
            field(3, "agent_message"),
            field(4, Buffer.concat([field(2, id), field(3, child)])),
          ]),
        ),
      );
      const command = (daemon: boolean) =>
        put.run(
          5,
          132,
          2,
          toolMeta("run_command", daemon),
          field(148, Buffer.concat([field(1, task), Buffer.from([48, 1])])),
        );
      command(false);
      put.run(6, 15, 3, null, null);
      db.exec("UPDATE executor_metadata SET data=X'1806' WHERE idx=1");
      expect(await canCancel(home, receipt)).toBe(kind === "owned");
      if (kind === "owned") {
        // The native task result can reach SQLite before the visible log.
        const notice = (recipient: string, output: string) =>
          put.run(
            7,
            101,
            3,
            Buffer.from([24, 5]),
            field(
              114,
              Buffer.concat([
                field(
                  1,
                  `[Message] timestamp=2026-01-01T00:01:00Z sender=${task} priority=MESSAGE_PRIORITY_HIGH content=Task id "${task}" finished with result:\n${output}`,
                ),
                field(3, "task_notification"),
                field(4, Buffer.concat([field(2, recipient), field(3, task)])),
              ]),
            ),
          );
        const output = 'const prefix = "[codexhost:"';
        notice(child, output);
        expect(await canCancel(home, receipt)).toBe(false);
        notice(id, "[codexhost:" + randomUUID() + "]");
        expect(await canCancel(home, receipt)).toBe(false);
        notice(id, output);
        expect(await canCancel(home, receipt)).toBe(true);
        db.exec("DELETE FROM steps WHERE idx=7");
      }
      db.exec("UPDATE executor_metadata SET data=X'08041806' WHERE idx=1");
      expect(await canCancel(home, receipt)).toBe(false);
      index.exec(
        "CREATE TABLE conversation_summaries(conversation_id,status,not_fully_idle,step_count)",
      );
      index
        .prepare("INSERT INTO conversation_summaries VALUES (?,'CASCADE_RUN_STATUS_IDLE',0,7)")
        .run(id);
      await handleStop(home, {
        ...receipt,
        hookEventName: "Stop",
        fullyIdle: true,
        terminationReason: "NO_TOOL_CALL",
        rootConversationId: id,
        transcriptPath: path,
        lastUserInput: marker,
      });
      const saved = join(root, "completed", requestId + ".json");
      if (kind === "owned") {
        await expect(readFile(saved)).rejects.toMatchObject({ code: "ENOENT" });
        expect(await boundTrajectory(home, id, requestId)).toBeUndefined();
        command(true);
        await recheckStop(home, receipt);
        expect(await boundTrajectory(home, id, requestId)).toMatchObject({ step: 6, inputStep: 0 });
      }
      // A peer's unfinished command blocks dispatch without hiding the
      // earlier answer that already has its own executor and receipt.
      if (kind === "unrelated") expect(await executorBoundary(home, id)).toBeUndefined();
      expect(await snapshotHistory(home, id, "align")).toMatchObject([
        {
          requestId,
          status: "succeeded",
          reply: kind === "owned" ? "abcdefgh" : "workers started",
        },
      ]);
      expect(JSON.parse(await readFile(saved, "utf8")).reply).toBe(
        kind === "owned" ? "ab\n<truncated 4 bytes>\ngh" : "workers started",
      );
    } finally {
      db.close();
      index.close();
      await rm(home, { recursive: true, force: true });
    }
  },
);
