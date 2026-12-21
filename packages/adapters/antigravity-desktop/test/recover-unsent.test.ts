import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { connect } from "../src/bridge.js";
import { dataRoot, transcriptPath } from "../src/paths.js";
import { submission } from "../src/submission.js";

const conversation = randomUUID();
const request = randomUUID();
const project = randomUUID();
const first = randomUUID();
let home: string, root: string, start: string, pending: string, log: string, native: string;

function command(...args: string[]) {
  return spawnSync(
    process.execPath,
    [join(import.meta.dirname, "../recover-unsent.mjs"), ...args],
    {
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        CODEXHOST_DATA_DIR: join(home, ".codexhost"),
      },
      windowsHide: true,
      encoding: "utf8",
      timeout: 5000,
    },
  );
}

const run = (...args: string[]) => command(conversation, request, ...args);

function preview(check = run()) {
  expect(check.status, check.stderr).toBe(0);
  expect(check.stdout).not.toContain("sensitive");
  const report = JSON.parse(check.stdout);
  expect(report).toMatchObject({
    dryRun: true,
    confirmation: expect.stringMatching(/^[a-f0-9]{64}$/u),
  });
  return report.confirmation as string;
}

beforeEach(async () => {
  home = realpathSync.native(mkdtempSync(join(tmpdir(), "agd-offline-")));
  root = dataRoot(home);
  for (const folder of ["sessions", "starts", "completed", "pending"])
    mkdirSync(join(root, folder), { recursive: true });
  const app = join(home, ".gemini", "antigravity");
  mkdirSync(join(app, "conversations"));
  const summaries = new DatabaseSync(join(app, "conversation_summaries.db"));
  summaries.exec(`CREATE TABLE conversation_summaries(conversation_id, project_id, status, step_count, killed, parent_conversation_id, not_fully_idle, title, last_modified_time);
    INSERT INTO conversation_summaries VALUES ('${conversation}','${project}','CASCADE_RUN_STATUS_IDLE',2,0,NULL,0,'old','2020-01-01T00:00:00Z')`);
  summaries.close();
  native = join(app, "conversations", conversation + ".db");
  const db = new DatabaseSync(native);
  db.exec(`CREATE TABLE trajectory_meta(cascade_id);
    INSERT INTO trajectory_meta VALUES ('${conversation}');
    CREATE TABLE steps(idx,step_payload); INSERT INTO steps VALUES(0,'first'),(1,'done');
    CREATE TABLE executor_metadata(idx); INSERT INTO executor_metadata VALUES (0)`);
  db.close();
  log = transcriptPath(home, conversation);
  mkdirSync(dirname(log), { recursive: true });
  writeFileSync(log, '{"step_index":0,"status":"DONE"}\n{"step_index":1,"status":"DONE"}\n');
  writeFileSync(
    join(root, "sessions", conversation + ".json"),
    JSON.stringify({ cwd: home, turns: [{ requestId: first, text: "first" }] }),
  );
  writeFileSync(
    join(root, "completed", first + ".json"),
    JSON.stringify({
      requestId: first,
      conversationId: conversation,
      status: "succeeded",
      reply: "answer",
    }),
  );
  const entry = submission(
    home,
    { cwd: home, text: "sensitive", conversationId: conversation },
    randomUUID(),
  );
  const writer = await entry.reserve(request, project, 2, 1);
  // Crash between dispatch intent and invoking the App. No recovery callback ran.
  await writer.dispatch();
  start = join(root, "starts", entry.key + ".json");
  const row = JSON.parse(readFileSync(start, "utf8"));
  row.deadline = Date.now() - 60_000;
  writeFileSync(start, JSON.stringify(row));
  pending = join(root, "pending", request + ".json");
  writeFileSync(
    pending,
    JSON.stringify({
      conversationId: conversation,
      requestId: request,
      marker: "[codexhost:" + request + "]",
      startKey: entry.key,
      afterStep: 1,
      afterLines: 2,
      executorBoundary: 0,
      submittedAt: row.deadline - 40_000,
    }),
  );
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

it.each(["new", "empty", "pending"])(
  "resumes archive state %s after confirmation, keeping both records",
  async (state) => {
    const bridge = await connect(home, home);
    const prior = [start, pending].map((file) => readFileSync(file));
    const token = preview();
    await expect(bridge.history(conversation, home)).rejects.toMatchObject({ code: "sessionBusy" });
    expect(run("--confirm-unsent", "a".repeat(64)).status).toBe(1);
    expect(existsSync(pending)).toBe(true);
    const archive = join(root, "unsent-" + request);
    if (state !== "new") mkdirSync(archive);
    if (state === "pending") {
      renameSync(pending, join(archive, "pending.json"));
      writeFileSync(pending, prior[1]!);
      expect(run("--confirm-unsent", token).status).toBe(1);
      expect(readFileSync(pending)).toEqual(prior[1]);
      rmSync(pending);
    }
    expect(preview()).toBe(token);
    const result = run("--confirm-unsent", token);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain("sensitive");
    const backup = JSON.parse(result.stdout).backup;
    expect(
      ["start.json", "pending.json"].map((name) => readFileSync(join(root, backup, name))),
    ).toEqual(prior);
    expect(existsSync(start) || existsSync(pending)).toBe(false);
    expect(await bridge.history(conversation, home)).toMatchObject([
      { requestId: first, reply: "answer" },
    ]);
    expect(run("--confirm-unsent", token).status).toBe(1);
    expect(JSON.parse(run().stdout)).toMatchObject({ dryRun: true, archived: true, backup });
  },
);

it.each([false, true])("releases only a verified unsent first turn (Hub %s)", async (hub) => {
  const thread = randomUUID();
  const id = randomUUID();
  const projectId = randomUUID();
  const entry = submission(
    home,
    { cwd: home, text: "sensitive", ...(hub ? { planner: "opus-low" } : {}) },
    randomUUID(),
    thread,
  );
  const cfg = join(home, ".gemini", "config", "projects");
  mkdirSync(cfg, { recursive: true });
  writeFileSync(
    join(cfg, projectId + ".json"),
    JSON.stringify({ id: projectId, sidecar: { sidecarId: "codexhost-desktop" } }),
  );
  const writer = await entry.reserve(id, projectId, 0, 0);
  const summaries = join(home, ".gemini", "antigravity", "conversation_summaries.db");
  mkdirSync(join(root, "unpaired"));
  let allocated: string | undefined;
  if (hub) {
    allocated = await writer.prepareCascade();
    const index = new DatabaseSync(summaries);
    index
      .prepare(
        "INSERT INTO conversation_summaries VALUES (?,?,'CASCADE_RUN_STATUS_IDLE',0,0,NULL,0,'','2020-01-01T00:00:00Z')",
      )
      .run(allocated, projectId);
    index.close();
    const db = new DatabaseSync(join(dirname(native), allocated + ".db"));
    db.exec(`CREATE TABLE trajectory_meta(cascade_id);
      INSERT INTO trajectory_meta VALUES ('${allocated}');
      CREATE TABLE steps(idx,step_payload); CREATE TABLE executor_metadata(idx)`);
    db.close();
  }
  await writer.dispatch();
  const journal = join(root, "starts", entry.key + ".json");
  const row = JSON.parse(readFileSync(journal, "utf8"));
  const bind = join(root, "pending", id + ".json");
  writeFileSync(
    bind,
    JSON.stringify({
      requestId: id,
      marker: "[codexhost:" + id + "]",
      startKey: entry.key,
      afterStep: -1,
      afterLines: 0,
      submittedAt: Date.now() - 100000,
    }),
  );
  const firstRun = (...args: string[]) => command("--first", thread, id, ...args);
  expect(firstRun().status).toBe(1);
  writeFileSync(journal, JSON.stringify({ ...row, deadline: 0 }));
  expect(firstRun().status).toBe(1);
  writeFileSync(journal, JSON.stringify({ ...row, deadline: Date.now() - 60000 }));
  expect(command("--first", randomUUID(), id).status).toBe(1);
  const token = preview(firstRun());
  const confirm = () => firstRun("--confirm-unsent", token);
  const index = new DatabaseSync(summaries);
  const other = randomUUID();
  index
    .prepare(
      "INSERT INTO conversation_summaries VALUES (?,?,'CASCADE_RUN_STATUS_IDLE',1,0,NULL,0,?,'2020-01-01T00:00:00Z')",
    )
    .run(other, projectId, "CodexHost " + id.slice(0, 8));
  expect(confirm().status).toBe(1);
  index.prepare("DELETE FROM conversation_summaries WHERE conversation_id=?").run(other);
  index.close();
  if (allocated) {
    const db = new DatabaseSync(join(dirname(native), allocated + ".db"));
    db.exec("INSERT INTO steps VALUES(0,'arrived')");
    expect(confirm().status).toBe(1);
    db.exec("DELETE FROM steps");
    db.close();
  } else {
    const notice = join(root, "pending", id + "." + other + ".normal.stop");
    writeFileSync(notice, "marked");
    expect(confirm().status).toBe(1);
    rmSync(notice);
  }
  const bridge = await connect(home, home, undefined, thread);
  await expect(bridge.recoverThread?.()).rejects.toThrow(/unconfirmed/iu);
  const result = confirm();
  expect(result.status, result.stderr).toBe(0);
  await expect(bridge.recoverThread?.()).resolves.toBeUndefined();
  expect(JSON.parse(firstRun().stdout)).toMatchObject({ archived: true });
  if (allocated) expect(existsSync(join(root, "unpaired", allocated + ".json"))).toBe(true);
});

it("refuses changed or concurrently active state after preview, without releasing the claim", () => {
  const token = preview();
  const confirm = () => run("--confirm-unsent", token);
  const ready = join(home, ".codexhost", "shared-host-ready.json");
  mkdirSync(dirname(ready));
  writeFileSync(ready, JSON.stringify({ pid: process.pid }));
  expect(confirm().status).toBe(1);
  rmSync(ready);
  const notice = join(root, "pending", request + "." + conversation + ".normal.stop");
  writeFileSync(notice, "");
  expect(confirm().status).toBe(1);
  rmSync(notice);
  const original = readFileSync(start, "utf8");
  writeFileSync(start, original.replace("sensitive", "changed"));
  expect(confirm().status).toBe(1);
  writeFileSync(start, original);
  const db = new DatabaseSync(native);
  db.exec("INSERT INTO steps VALUES(2,'new input')");
  db.close();
  expect(confirm().status).toBe(1);
  expect(existsSync(start) && existsSync(pending)).toBe(true);
});
