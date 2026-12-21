// Offline repair for a single interrupted Desktop follow-up. Never call agentapi or the Hub.
import { createHash } from "node:crypto";
import {
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";

const app = join(homedir(), ".gemini", "antigravity");
const root = join(app, "sidecar_data", "codexhost-desktop", "data");
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const hash = (value) => createHash("sha256").update(value).digest("hex");
const exists = (path) => !!lstatSync(path, { throwIfNoEntry: false });
const [conversation, request, flag, token] = process.argv.slice(2);

function check(ok, reason = "Missing or inconsistent follow-up evidence") {
  if (!ok) throw new Error(reason, { cause: "recovery" });
}

function regular(path) {
  const info = lstatSync(path);
  check(info.isFile() && info.nlink === 1 && !relative(path, realpathSync.native(path)));
  return path;
}

function read(path) {
  return readFileSync(regular(path), "utf8");
}

function offline() {
  const checkPid = (file) => {
    const { pid } = JSON.parse(read(file));
    check(Number.isSafeInteger(pid) && pid > 0);
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === "ESRCH") return;
    }
    check(false, "Exit Desktop and the shared Host before confirming");
  };
  const ready = join(
    process.env.CODEXHOST_DATA_DIR || join(homedir(), ".codexhost"),
    "shared-host-ready.json",
  );
  if (exists(ready)) checkPid(ready);
  const daemon = join(app, "daemon");
  if (exists(daemon)) {
    for (const name of readdirSync(daemon))
      if (/^hub_\d+\.json$/u.test(name)) checkPid(join(daemon, name));
  }
  // A crashed Sidecar can leave an endpoint file behind. Check the pipe without sending data.
  const endpoint = join(root, "endpoint");
  if (exists(endpoint)) {
    const key = read(endpoint);
    check(uuid.test(key));
    const id = hash(key).slice(0, 32);
    const live =
      process.platform === "win32"
        ? readdirSync("\\\\.\\pipe\\").includes("codexhost-desktop-" + id)
        : exists(join(tmpdir(), "ch-ag-" + id + ".sock"));
    check(!live, "Exit the Sidecar before confirming");
  }
}

function query(path, sql, ...params) {
  const db = new DatabaseSync(regular(path), { readOnly: true });
  try {
    const rows = db.prepare(sql).all(...params);
    check(rows.length === 1);
    return rows[0];
  } finally {
    db.close();
  }
}

function checkNative(row, pending) {
  const summary = query(
    join(app, "conversation_summaries.db"),
    "SELECT project_id,step_count,status,not_fully_idle,killed,parent_conversation_id FROM conversation_summaries WHERE conversation_id=?",
    conversation,
  );
  check(
    summary.project_id === row.projectId &&
      summary.status === "CASCADE_RUN_STATUS_IDLE" &&
      summary.not_fully_idle === 0 &&
      summary.killed === 0 &&
      !summary.parent_conversation_id &&
      summary.step_count === pending.afterStep + 1,
    "The App conversation is not idle at the original boundary",
  );
  const state = query(
    join(app, "conversations", conversation + ".db"),
    "SELECT cascade_id, (SELECT max(idx) FROM steps) AS last, " +
      "(SELECT coalesce(max(idx),-1) FROM executor_metadata) AS executor, " +
      "EXISTS(SELECT 1 FROM steps WHERE instr(step_payload,?)>0) AS delivered FROM trajectory_meta",
    Buffer.from(pending.marker),
  );
  check(
    state.cascade_id === conversation &&
      state.executor === pending.executorBoundary &&
      state.last === pending.afterStep &&
      !state.delivered,
    "The native database has changed",
  );
  const log = read(
    join(app, "brain", conversation, ".system_generated", "logs", "transcript.jsonl"),
  );
  const lines = log.split("\n").filter((line) => line.trim());
  const last = JSON.parse(lines.at(-1));
  check(
    lines.length === row.afterLines &&
      last.step_index === pending.afterStep &&
      ["DONE", "CANCELED", "ERROR"].includes(last.status) &&
      !log.includes(pending.marker),
    "The native log has changed",
  );
  return hash(log);
}

function main() {
  check(
    uuid.test(conversation) &&
      uuid.test(request) &&
      (process.argv.length === 4 ||
        (process.argv.length === 6 &&
          flag === "--confirm-unsent" &&
          /^[a-f0-9]{64}$/u.test(token))),
    "Usage: node recover-unsent.mjs <conversation-id> <request-id> [--confirm-unsent <preview-token>]",
  );
  const pendingPath = join(root, "pending", request + ".json");
  const key = JSON.parse(read(pendingPath)).startKey;
  check(
    typeof key === "string" &&
      key.startsWith(conversation + ".") &&
      /^[a-f0-9]{64}$/u.test(key.slice(37)),
  );
  const startPath = join(root, "starts", key + ".json");
  const backup = "unsent-" + request;
  const archive = join(root, backup);
  const savedPending = join(archive, "pending.json");
  const savedStart = join(archive, "start.json");

  function inspect(start, bind) {
    if (token) offline();
    const startRaw = read(start);
    const bindRaw = read(bind);
    const row = JSON.parse(startRaw);
    const pending = JSON.parse(bindRaw);
    check(
      row.expectedId === conversation &&
        row.requestId === request &&
        uuid.test(row.projectId) &&
        Array.isArray(row.turns) &&
        row.turns.length === 1 &&
        typeof row.turns[0].text === "string" &&
        row.turns[0].requestId === request &&
        !("conversationId" in row) &&
        !("preparing" in row),
    );
    check(
      pending.requestId === request &&
        pending.conversationId === conversation &&
        pending.startKey === key &&
        pending.marker === "[codexhost:" + request + "]" &&
        row.afterLines === pending.afterLines &&
        Number.isSafeInteger(row.afterLines) &&
        row.afterLines > 0 &&
        Number.isSafeInteger(pending.afterStep) &&
        pending.afterStep >= 0,
    );
    check(
      Number.isSafeInteger(pending.submittedAt) &&
        pending.submittedAt > 0 &&
        Number.isSafeInteger(row.deadline) &&
        row.deadline >= pending.submittedAt &&
        row.deadline < Date.now(),
      "Only expired dispatch attempts are eligible",
    );
    check(
      !readdirSync(join(root, "completed")).some((n) => n.startsWith(request + ".")) &&
        !readdirSync(join(root, "pending")).some(
          (n) => n.startsWith(request + ".") && !(n === request + ".json" && bind === pendingPath),
        ),
      "A result, Stop or new binding exists",
    );
    const sessionRaw = read(join(root, "sessions", conversation + ".json"));
    const session = JSON.parse(sessionRaw);
    check(
      session.cwd === row.cwd &&
        Array.isArray(session.turns) &&
        row.position === session.turns.length &&
        row.position > 0 &&
        !session.turns.some((turn) => turn.requestId === request),
    );
    const last = session.turns.at(-1).requestId;
    check(uuid.test(last));
    const receipt = JSON.parse(read(join(root, "completed", last + ".json")));
    check(
      receipt.requestId === last &&
        receipt.conversationId === conversation &&
        ["succeeded", "failed", "cancelled"].includes(receipt.status),
      "Previous Host turn still pending",
    );
    for (const name of readdirSync(join(root, "starts"))) {
      if (!name.startsWith(conversation + ".") || (name === key + ".json" && start === startPath))
        continue;
      const prior = JSON.parse(read(join(root, "starts", name)));
      check(
        prior.conversationId === conversation &&
          prior.position < row.position &&
          session.turns[prior.position]?.requestId === prior.requestId,
        "Another follow-up is unresolved",
      );
    }
    const native = checkNative(row, pending);
    const confirmation = hash(JSON.stringify([startRaw, bindRaw, sessionRaw, receipt, native]));
    if (token) check(token === confirmation, "The preview has changed");
    return confirmation;
  }

  const confirmation = inspect(startPath, pendingPath);
  if (!token) return { dryRun: true, conversation, request, confirmation };
  // Exclusive directory serializes repairs. Keep the journal blocking new sends until the last rename.
  mkdirSync(archive, { mode: 0o700 });
  try {
    renameSync(pendingPath, savedPending);
    inspect(startPath, savedPending);
    renameSync(startPath, savedStart);
    inspect(savedStart, savedPending);
  } catch (error) {
    // Restore without ever replacing another writer's records.
    for (const [saved, active] of [
      [savedStart, startPath],
      [savedPending, pendingPath],
    ]) {
      if (exists(saved)) {
        linkSync(saved, active);
        unlinkSync(saved);
      }
    }
    rmdirSync(archive);
    throw error;
  }
  return { dryRun: false, conversation, request, backup };
}

try {
  console.log(JSON.stringify(main()));
} catch (error) {
  console.error(
    error.cause === "recovery"
      ? error.message
      : "Recovery refused. Check local records and any unsent backup.",
  );
  process.exitCode = 1;
}
