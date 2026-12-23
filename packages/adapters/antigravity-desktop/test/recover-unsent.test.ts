import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { connect } from "../src/bridge.js";
import { dataRoot, transcriptPath } from "../src/paths.js";
import { submission } from "../src/submission.js";

const conversation = randomUUID();
const request = randomUUID();
const project = randomUUID();
const first = randomUUID();
let home: string, root: string, start: string, pending: string, log: string, native: string;

function withDatabase<T>(path: string, use: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path);
  try {
    return use(db);
  } finally {
    db.close();
  }
}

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
  withDatabase(join(app, "conversation_summaries.db"), (summaries) => {
    summaries.exec(`CREATE TABLE conversation_summaries(conversation_id, project_id, status, step_count, killed, parent_conversation_id, not_fully_idle, title, last_modified_time);
    INSERT INTO conversation_summaries VALUES ('${conversation}','${project}','CASCADE_RUN_STATUS_IDLE',2,0,NULL,0,'old','2020-01-01T00:00:00Z')`);
  });
  native = join(app, "conversations", conversation + ".db");
  withDatabase(native, (db) => {
    db.exec(`CREATE TABLE trajectory_meta(cascade_id);
    INSERT INTO trajectory_meta VALUES ('${conversation}');
    CREATE TABLE steps(idx,step_payload); INSERT INTO steps VALUES(0,'first'),(1,'done');
    CREATE TABLE executor_metadata(idx); INSERT INTO executor_metadata VALUES (0)`);
  });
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
  await interruptFollowUp(1);
});

async function interruptFollowUp(position: number) {
  const entry = submission(
    home,
    { cwd: home, text: "sensitive", conversationId: conversation, imported: position === 0 },
    randomUUID(),
  );
  const writer = await entry.reserve(request, project, 2, position);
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
}

afterEach(() => rmSync(home, { recursive: true, force: true }));

it("releases the first imported follow-up only with its original workspace and import evidence", async () => {
  rmSync(start);
  rmSync(join(root, "sessions", conversation + ".json"));
  rmSync(join(root, "completed", first + ".json"));
  await interruptFollowUp(0);
  const token = withDatabase(
    join(home, ".gemini", "antigravity", "conversation_summaries.db"),
    (index) => {
      index.exec("ALTER TABLE conversation_summaries ADD COLUMN workspace_uris");
      const change = index.prepare("UPDATE conversation_summaries SET workspace_uris=?");
      change.run(JSON.stringify([pathToFileURL(home).href]));
      const original = readFileSync(start, "utf8");
      const row = JSON.parse(original);
      expect.soft(row.imported).toBe(true);
      writeFileSync(start, JSON.stringify({ ...row, imported: undefined }));
      expect(run().status).toBe(1);
      writeFileSync(start, original);
      const token = preview();
      index.exec(
        "CREATE TEMP TABLE original AS SELECT * FROM conversation_summaries; DELETE FROM conversation_summaries",
      );
      expect(run("--confirm-unsent", token).status).toBe(1);
      expect(existsSync(start) && existsSync(pending)).toBe(true);
      index.exec("INSERT INTO conversation_summaries SELECT * FROM original");
      change.run(JSON.stringify([pathToFileURL(dirname(home)).href]));
      expect(run("--confirm-unsent", token).status).toBe(1);
      change.run(JSON.stringify([pathToFileURL(home).href]));
      return token;
    },
  );
  const old = readFileSync(log);
  expect(run("--confirm-unsent", token).status).toBe(0);
  expect(readFileSync(log)).toEqual(old);
  expect(existsSync(start) || existsSync(pending)).toBe(false);
});

it.each(["equivalent path", "missing cache", "stale cache"])(
  "validates prior receipts with %s",
  async (mode) => {
    const cache = join(root, "sessions", conversation + ".json");
    const cached = JSON.parse(readFileSync(cache, "utf8"));
    const previous = await submission(home, { cwd: home, text: "first" }, randomUUID()).reserve(
      first,
      project,
      0,
      0,
    );
    await previous.commit(conversation);
    if (mode === "missing cache") rmSync(cache);
    if (mode === "equivalent path")
      writeFileSync(cache, JSON.stringify({ ...cached, cwd: home + sep }));
    if (mode === "stale cache") {
      rmSync(start);
      const second = randomUUID();
      const entry = submission(
        home,
        { cwd: home, text: "next", conversationId: conversation },
        randomUUID(),
      );
      const sent = await entry.reserve(second, project, 2, 1);
      await sent.commit(conversation);
      await interruptFollowUp(2);
      expect(run().status).toBe(1);
      writeFileSync(
        join(root, "completed", second + ".json"),
        JSON.stringify({
          requestId: second,
          conversationId: conversation,
          status: "succeeded",
          reply: "next reply",
        }),
      );
      // A second published registration conflicts. An interrupted publish can
      // leave the same bytes under the temporary name beside the real record.
      const journal = join(root, "starts", entry.key + ".json");
      const duplicate = join(root, "starts", conversation + "." + "0".repeat(64) + ".json");
      writeFileSync(duplicate, readFileSync(journal));
      expect(run().status).toBe(1);
      renameSync(duplicate, journal + "." + randomUUID() + ".tmp");
    }
    const token = preview();
    writeFileSync(cache, JSON.stringify({ ...cached, cwd: dirname(home) }));
    expect(run().status).toBe(1);
    if (mode === "missing cache") rmSync(cache);
    else
      writeFileSync(
        cache,
        JSON.stringify({ ...cached, cwd: mode === "equivalent path" ? home + sep : home }),
      );
    expect(run("--confirm-unsent", token).status).toBe(0);
    const bridge = await connect(home, home);
    expect((await bridge.history(conversation, home)).map((t) => t.text)).toEqual(
      mode === "stale cache" ? ["first", "next"] : ["first"],
    );
  },
);

it("accepts only the unfinished Stop publication link for a previous receipt without modifying it", () => {
  const receipt = join(root, "completed", first + ".json");
  const original = readFileSync(receipt);
  const temporary = receipt + "." + randomUUID() + ".tmp";
  const outside = join(home, first + ".json." + randomUUID() + ".tmp");
  linkSync(receipt, outside);
  expect(run().status).toBe(1);
  // A lookalike temporary file with the same bytes cannot prove the link's identity.
  writeFileSync(temporary, original);
  expect(run().status).toBe(1);
  rmSync(temporary);
  const unrelated = receipt + ".other.tmp";
  renameSync(outside, unrelated);
  expect(run().status).toBe(1);
  renameSync(unrelated, temporary);
  // A concurrent publisher can also leave its own unlinked temporary file.
  const orphan = receipt + "." + randomUUID() + ".tmp";
  writeFileSync(orphan, "unpublished");
  const token = preview();
  expect(lstatSync(temporary).nlink).toBe(2);
  linkSync(receipt, outside);
  expect(run("--confirm-unsent", token).status).toBe(1);
  rmSync(outside);
  expect(run("--confirm-unsent", token).status).toBe(0);
  expect(lstatSync(temporary).nlink).toBe(2);
  expect(readFileSync(receipt)).toEqual(original);
  expect(readFileSync(orphan, "utf8")).toBe("unpublished");
});

it.each(["new", "empty", "pending", "pending link", "start link"])(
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
    if (state.endsWith(" link")) {
      const active = state === "pending link" ? pending : start;
      const saved = join(archive, state.split(" ")[0] + ".json");
      if (active === start) renameSync(pending, join(archive, "pending.json"));
      // A rollback stopped between re-linking the active name and dropping the backup name.
      linkSync(active, saved);
      const extra = join(home, "outside");
      linkSync(active, extra);
      expect(run("--confirm-unsent", token).status).toBe(1);
      expect(lstatSync(extra).nlink).toBe(3);
      rmSync(extra);
      expect(preview()).toBe(token);
      expect(run("--confirm-unsent", "a".repeat(64)).status).toBe(1);
      expect(lstatSync(active).nlink).toBe(2);
    }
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
  const allocated = hub ? await writer.prepareCascade() : undefined;
  if (allocated) {
    withDatabase(summaries, (index) => {
      index
        .prepare(
          "INSERT INTO conversation_summaries VALUES (?,?,'CASCADE_RUN_STATUS_IDLE',0,0,NULL,0,'','2020-01-01T00:00:00Z')",
        )
        .run(allocated, projectId);
    });
    withDatabase(join(dirname(native), allocated + ".db"), (db) => {
      db.exec(`CREATE TABLE trajectory_meta(cascade_id);
      INSERT INTO trajectory_meta VALUES ('${allocated}');
      CREATE TABLE steps(idx,step_payload); CREATE TABLE executor_metadata(idx)`);
    });
  }
  await writer.dispatch();
  const journal = join(root, "starts", entry.key + ".json");
  const row = JSON.parse(readFileSync(journal, "utf8"));
  const bind = join(root, "pending", id + ".json");
  const submittedAt = Date.now() - 100000;
  writeFileSync(
    bind,
    JSON.stringify({
      requestId: id,
      marker: "[codexhost:" + id + "]",
      startKey: entry.key,
      afterStep: -1,
      afterLines: 0,
      submittedAt,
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
  const other = randomUUID();
  withDatabase(summaries, (index) => {
    index
      .prepare(
        "INSERT INTO conversation_summaries VALUES (?,?,'CASCADE_RUN_STATUS_IDLE',1,0,NULL,0,?,'2020-01-01T00:00:00Z')",
      )
      .run(other, projectId, "CodexHost " + id.slice(0, 8));
    expect(confirm().status).toBe(1);
    const modified = index.prepare(
      "UPDATE conversation_summaries SET title='other',last_modified_time=? WHERE conversation_id=?",
    );
    const unit = hub ? 1000 : 1;
    modified.run(Date.parse("2020-01-01T00:00:00Z") / unit, other);
    preview(firstRun());
    modified.run(Math.floor(submittedAt / unit), other);
    expect(confirm().status).toBe(1);
    modified.run(hub ? null : 10000000000, other);
    expect(confirm().status).toBe(1);
    index.prepare("DELETE FROM conversation_summaries WHERE conversation_id=?").run(other);
  });
  if (allocated) {
    withDatabase(join(dirname(native), allocated + ".db"), (db) => {
      db.exec("INSERT INTO steps VALUES(0,'arrived')");
      expect(confirm().status).toBe(1);
      db.exec("DELETE FROM steps");
    });
  } else {
    const notice = join(root, "pending", id + "." + other + ".normal.stop");
    writeFileSync(notice, "marked");
    expect(confirm().status).toBe(1);
    rmSync(notice);
    // Desktop can persist input before the summary row is available after a crash.
    const orphan = join(dirname(native), other + ".db");
    withDatabase(orphan, (db) => {
      db.exec("CREATE TABLE steps(step_payload)");
      db.prepare("INSERT INTO steps VALUES(?)").run(Buffer.from("[codexhost:" + id + "]"));
    });
    expect(confirm().status).toBe(1);
    rmSync(orphan);
    writeFileSync(orphan + "-wal", "uncheckpointed input");
    expect(firstRun().status).toBe(1);
    rmSync(orphan + "-wal");
    const transcript = transcriptPath(home, other);
    mkdirSync(dirname(transcript), { recursive: true });
    writeFileSync(
      transcript,
      JSON.stringify({ type: "USER_INPUT", content: "[codexhost:" + id + "]" }),
    );
    expect(firstRun().status).toBe(1);
    expect(confirm().status).toBe(1);
    expect(existsSync(bind) && existsSync(journal)).toBe(true);
    rmSync(join(home, ".gemini", "antigravity", "brain", other), { recursive: true });
  }
  const bridge = await connect(home, home, undefined, thread);
  await expect(bridge.recoverThread?.()).rejects.toThrow(/unconfirmed/iu);
  const result = confirm();
  expect(result.status, result.stderr).toBe(0);
  await expect(bridge.recoverThread?.()).resolves.toBeUndefined();
  expect(JSON.parse(firstRun().stdout)).toMatchObject({ archived: true });
  if (allocated) expect(existsSync(join(root, "unpaired", allocated + ".json"))).toBe(true);
});

it("rechecks both archived files left by a legacy exit before final verification", () => {
  const archive = join(root, "unsent-" + request);
  mkdirSync(archive);
  renameSync(pending, join(archive, "pending.json"));
  renameSync(start, join(archive, "start.json"));
  const notice = join(root, "pending", request + "." + conversation + ".normal.stop");
  writeFileSync(notice, "marked");
  expect(run().status).toBe(1);
  rmSync(notice);
  expect(JSON.parse(run().stdout)).toMatchObject({ dryRun: true, archived: true });
  withDatabase(native, (db) => db.exec("INSERT INTO steps VALUES (2,'received')"));
  expect(run().status).toBe(1);
  expect(existsSync(start) || existsSync(pending)).toBe(false);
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
  const uncertain = join(root, "starts", request + ".unconfirmed");
  writeFileSync(uncertain, "");
  expect(confirm().status).toBe(1);
  rmSync(uncertain);
  const original = readFileSync(start, "utf8");
  writeFileSync(start, original.replace("sensitive", "changed"));
  expect(confirm().status).toBe(1);
  writeFileSync(start, original);
  withDatabase(native, (db) => {
    db.exec("INSERT INTO steps VALUES(2,'new input')");
  });
  expect(confirm().status).toBe(1);
  expect(existsSync(start) && existsSync(pending)).toBe(true);
});
