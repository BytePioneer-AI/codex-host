import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { onTestFinished } from "vitest";
import { dataRoot, transcriptPath } from "../src/paths.js";
import { result } from "../src/receipt.js";
import { handleStop, recheckStop } from "../src/stop.js";

export const trajectory = randomUUID();
export const conversationId = randomUUID();
export const requestId = randomUUID();
export const receipt = { conversationId, requestId };
export const marker = "[codexhost:" + requestId + "]";
export const prompt = "test\n" + marker;
const prior = { step_index: 0, type: "CHECKPOINT", source: "SYSTEM", status: "DONE" };
export const input = {
  step_index: 1,
  type: "USER_INPUT",
  source: "USER_EXPLICIT",
  status: "DONE",
  content: prompt,
};
export const planner = {
  step_index: 2,
  type: "PLANNER_RESPONSE",
  source: "MODEL",
  status: "RUNNING",
  model: "test",
  created_at: "2026-01-01T00:00:02Z",
};
export const call = {
  ...planner,
  status: "DONE",
  tool_calls: [{ name: "run_command" }, { name: "run_command" }],
};
function command(step_index: number) {
  return {
    type: "GENERIC",
    source: "MODEL",
    step_index,
    status: "RUNNING",
    created_at: `2026-01-01T00:00:0${step_index}Z`,
    content: `Tool is running as a background task with task id: ${conversationId}/task-${step_index}`,
  };
}
export const a = command(3);
export const b = command(4);
export const doneA = { ...a, status: "DONE", content: "private tool result" };
export const doneB = { ...b, status: "DONE", content: "other tool result" };
export const final = {
  ...planner,
  step_index: 5,
  created_at: "2026-01-01T00:00:05Z",
  status: "DONE",
  content: "final answer",
  thinking: "private",
};
export const success = { requestId, status: "succeeded", reply: final.content };

export function field(n: number, data: string | Buffer) {
  const bytes = Buffer.from(data);
  const encode = (i: number): number[] => (i < 128 ? [i] : [128 | (i & 127), ...encode(i >>> 7)]);
  return Buffer.concat([Buffer.from([...encode(n * 8 + 2), ...encode(bytes.length)]), bytes]);
}

// Give every replay a fresh native database, summary, transcript and receipt journal.
export async function createTurn() {
  const home = await realpath(await mkdtemp(join(tmpdir(), "agd-order-")));
  onTestFinished(async () => {
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  });
  const base = join(home, ".gemini", "antigravity");
  const root = dataRoot(home);
  const file = transcriptPath(home, conversationId);
  const pending = join(root, "pending", requestId + ".json");
  for (const dir of [
    dirname(file),
    dirname(pending),
    join(root, "completed"),
    join(base, "conversations"),
  ]) {
    await mkdir(dir, { recursive: true });
  }
  const db = new DatabaseSync(join(base, "conversations", conversationId + ".db"));
  onTestFinished(() => {
    if (db.isOpen) db.close();
  });
  const index = new DatabaseSync(join(base, "conversation_summaries.db"));
  onTestFinished(() => {
    if (index.isOpen) index.close();
  });
  db.exec(
    "CREATE TABLE trajectory_meta(cascade_id,trajectory_id); CREATE TABLE executor_metadata(idx INTEGER PRIMARY KEY,data); " +
      "CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type,status,metadata,step_payload); " +
      "INSERT INTO executor_metadata VALUES(0,X'08041800'),(1,X'08041805'); " +
      "INSERT INTO steps VALUES(2,15,3,NULL,NULL),(5,15,3,NULL,NULL)",
  );
  db.prepare("INSERT INTO trajectory_meta VALUES (?,?)").run(conversationId, trajectory);
  db.prepare("INSERT INTO steps VALUES (1,14,3,X'1804',?)").run(field(19, field(2, prompt)));
  for (const i of [3, 4]) {
    const args = field(4, Buffer.concat([field(2, "run_command"), field(3, '{"IsDaemon":false}')]));
    db.prepare("INSERT INTO steps VALUES (?,132,3,?,?)").run(
      i,
      Buffer.concat([Buffer.from([24, 2]), args]),
      field(148, field(1, conversationId + "/task-" + i)),
    );
  }
  index.exec(
    "CREATE TABLE conversation_summaries(conversation_id,status,not_fully_idle,step_count,killed,parent_conversation_id,last_user_input_step_index,title,last_modified_time,workspace_uris,project_id)",
  );
  index
    .prepare(
      "INSERT INTO conversation_summaries VALUES (?,'CASCADE_RUN_STATUS_IDLE',0,6,0,NULL,1,'test',0,'[]',NULL)",
    )
    .run(conversationId);

  async function bind(hook: boolean) {
    await writeFile(
      pending,
      JSON.stringify({ ...receipt, marker, afterStep: 0, afterLines: 1, executorBoundary: 0 }),
    );
    if (hook)
      await writeFile(
        join(dirname(pending), `${requestId}.${conversationId}.normal.stop`),
        "marked",
      );
  }
  function save(...events: object[]) {
    return writeFile(file, [prior, input, ...events].map((s) => JSON.stringify(s)).join("\n"));
  }
  async function retry() {
    await recheckStop(home, receipt);
    return result(root, receipt, "test");
  }

  function stop() {
    return handleStop(home, {
      hookEventName: "Stop",
      conversationId,
      rootConversationId: conversationId,
      transcriptPath: file,
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
      lastUserInput: prompt,
    });
  }

  function taskNotice(step: number, finished: boolean, task = 3) {
    const sender = conversationId + "/task-" + task;
    const body = finished
      ? 'Task id "' + sender + '" finished with result:\nOK'
      : "Background command is still running after 10s";
    const content =
      "[Message] timestamp=2026-01-01T00:00:06Z sender=" +
      sender +
      " priority=MESSAGE_PRIORITY_HIGH content=" +
      body;
    const address = Buffer.concat([field(2, conversationId), field(3, sender)]);
    const payload = field(
      114,
      Buffer.concat([field(1, content), field(3, "task_notification"), field(4, address)]),
    );
    db.prepare("INSERT OR REPLACE INTO steps VALUES(?,101,3,X'1805',?)").run(step, payload);
    return { type: "SYSTEM_MESSAGE", source: "SYSTEM", status: "DONE", step_index: step, content };
  }

  return { home, root, file, pending, db, index, save, bind, retry, stop, taskNotice };
}
