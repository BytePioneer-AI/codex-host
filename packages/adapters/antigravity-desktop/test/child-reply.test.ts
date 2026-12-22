import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { boundTrajectory } from "../src/cancel.js";
import { snapshotHistory } from "../src/native-import.js";
import { dataRoot, transcriptPath } from "../src/paths.js";
import { canCancel, handleStop, recheckStop } from "../src/stop.js";

function varint(n: number): number[] {
  return n < 128 ? [n] : [128 | (n & 127), ...varint(n >>> 7)];
}

function field(key: number, value: string | Buffer) {
  const bytes = Buffer.from(value);
  return Buffer.concat([Buffer.from([...varint(key * 8 + 2), ...varint(bytes.length)]), bytes]);
}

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
