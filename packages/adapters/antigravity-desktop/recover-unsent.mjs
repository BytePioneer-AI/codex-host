// Offline repair for one interrupted Desktop submission. Never call agentapi or the Hub.
import { createHash } from "node:crypto";
import {
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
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
const args = process.argv.slice(2);
const first = args[0] === "--first";
if (first) args.shift();
const [target, request, flag, token] = args;
const conversation = first ? undefined : target;

function check(ok, reason = "Missing or inconsistent submission evidence") {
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

function checkFirst(row, pending) {
  const project = JSON.parse(read(join(app, "..", "config", "projects", row.projectId + ".json")));
  check(project.id === row.projectId && project.sidecar?.sidecarId === "codexhost-desktop");
  for (const name of readdirSync(join(root, "sessions"))) {
    if (!name.endsWith(".json")) continue;
    const session = JSON.parse(read(join(root, "sessions", name)));
    check(!session.turns.some((turn) => turn.requestId === request), "Existing Desktop session");
  }
  for (const name of readdirSync(join(root, "starts"))) {
    if (!name.endsWith(".json") || name === pending.startKey + ".json") continue;
    const entry = JSON.parse(read(join(root, "starts", name)));
    check(
      entry.requestId !== request && (!row.expectedId || entry.conversationId !== row.expectedId),
      "Another registration refers to this request or candidate",
    );
  }
  // A renamed conversation may still have received the prompt. Refuse other recent project activity.
  const candidate = row.expectedId;
  const index = join(app, "conversation_summaries.db");
  const conflicts = query(
    index,
    "SELECT count(*) AS n FROM conversation_summaries WHERE project_id=? AND conversation_id<>? AND " +
      "(title=? OR status IS NOT 'CASCADE_RUN_STATUS_IDLE' OR not_fully_idle IS NOT 0 OR " +
      "unixepoch(last_modified_time) IS NULL OR unixepoch(last_modified_time)>=?)",
    row.projectId,
    candidate ?? "",
    "CodexHost " + request.slice(0, 8),
    Math.floor(pending.submittedAt / 1000),
  );
  check(conflicts.n === 0, "Check the App for a matching conversation or later activity");
  if (!candidate) return;
  // The Hub creates an empty conversation before sending a Skill or Orchestrator prompt.
  const receipt = JSON.parse(read(join(root, "unpaired", candidate + ".json")));
  check(
    receipt.requestId === request &&
      receipt.projectId === row.projectId &&
      receipt.startKey === pending.startKey,
  );
  check(!exists(join(root, "sessions", candidate + ".json")));
  const empty = query(
    index,
    "SELECT step_count FROM conversation_summaries WHERE conversation_id=? AND project_id=? " +
      "AND status='CASCADE_RUN_STATUS_IDLE' AND not_fully_idle=0 AND killed=0 AND coalesce(parent_conversation_id,'')=''",
    candidate,
    row.projectId,
  );
  const state = query(
    join(app, "conversations", candidate + ".db"),
    "SELECT cascade_id, EXISTS(SELECT 1 FROM steps) AS steps, EXISTS(SELECT 1 FROM executor_metadata) AS runs FROM trajectory_meta",
  );
  const log = join(app, "brain", candidate, ".system_generated", "logs", "transcript.jsonl");
  check(
    empty.step_count === 0 &&
      state.cascade_id === candidate &&
      !state.steps &&
      !state.runs &&
      (!exists(log) || !read(log).trim()),
    "Hub candidate is not empty",
  );
}

function main() {
  check(
    uuid.test(target) &&
      uuid.test(request) &&
      (args.length === 2 ||
        (args.length === 4 && flag === "--confirm-unsent" && /^[a-f0-9]{64}$/u.test(token))),
    "Usage: node recover-unsent.mjs (<conversation-id> | --first <thread-id>) <request-id> [--confirm-unsent <preview-token>]",
  );
  const pendingPath = join(root, "pending", request + ".json");
  const backup = "unsent-" + request;
  const archive = join(root, backup);
  const savedPending = join(archive, "pending.json");
  const savedStart = join(archive, "start.json");
  if (exists(archive)) {
    check(
      lstatSync(archive).isDirectory() &&
        !relative(archive, realpathSync.native(archive)) &&
        readdirSync(archive).every((name) => name === "pending.json" || name === "start.json"),
      "Unexpected backup directory",
    );
  }
  const bind = exists(savedPending) ? savedPending : pendingPath;
  check(bind === pendingPath || !exists(pendingPath), "Conflicting pending records");
  const key = JSON.parse(read(bind)).startKey;
  check(
    typeof key === "string" &&
      (first
        ? /^[a-f0-9]{64}$/u.test(key)
        : key.startsWith(conversation + ".") && /^[a-f0-9]{64}$/u.test(key.slice(37))),
  );
  const startPath = join(root, "starts", key + ".json");
  const scope = first ? { thread: target, request } : { conversation, request };

  function inspect(start, bind) {
    if (token) offline();
    const startRaw = read(start);
    const bindRaw = read(bind);
    const row = JSON.parse(startRaw);
    const pending = JSON.parse(bindRaw);
    check(
      (first
        ? row.expectedId === undefined || uuid.test(row.expectedId)
        : row.expectedId === conversation) &&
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
        Number.isSafeInteger(pending.afterStep),
    );
    if (first)
      check(
        row.position === 0 &&
          row.afterLines === 0 &&
          pending.afterStep === -1 &&
          /^[a-f0-9]{64}$/u.test(row.turnKey) &&
          key === hash(JSON.stringify([row.cwd, "thread", target])),
      );
    else check(row.afterLines > 0 && pending.afterStep >= 0);
    check(
      Number.isSafeInteger(pending.submittedAt) &&
        pending.submittedAt > 0 &&
        Number.isSafeInteger(row.deadline) &&
        row.deadline >= pending.submittedAt &&
        row.deadline < Date.now(),
      "Only expired dispatch attempts are eligible",
    );
    if (start === savedStart && !token) return;
    check(start !== savedStart || !exists(startPath), "A new submission has arrived");
    check(
      !readdirSync(join(root, "completed")).some((n) => n.startsWith(request + ".")) &&
        !readdirSync(join(root, "pending")).some(
          (n) => n.startsWith(request + ".") && !(n === request + ".json" && bind === pendingPath),
        ),
      "A result, Stop or new binding exists",
    );
    if (first) {
      checkFirst(row, pending);
      const confirmation = hash(JSON.stringify([startRaw, bindRaw]));
      if (token) check(confirmation === token, "The preview has changed");
      return confirmation;
    }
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

  if (exists(savedStart)) {
    check(
      bind === savedPending && !exists(startPath) && !token,
      "Already archived or conflicting registration. Run preview.",
    );
    inspect(savedStart, savedPending);
    return { dryRun: true, ...scope, archived: true, backup };
  }
  const confirmation = inspect(startPath, bind);
  if (!token) return { dryRun: true, ...scope, confirmation };
  // Each successful rename advances the archive one step. Resume from the first remaining file.
  if (!exists(archive)) mkdirSync(archive, { mode: 0o700 });
  const moved = [];
  try {
    if (bind === pendingPath) {
      check(!exists(savedPending));
      renameSync(pendingPath, savedPending);
      moved.push([savedPending, pendingPath]);
    }
    inspect(startPath, savedPending);
    check(!exists(savedStart));
    renameSync(startPath, savedStart);
    moved.push([savedStart, startPath]);
    inspect(savedStart, savedPending);
  } catch (error) {
    // Restore without ever replacing another writer's records.
    for (const [saved, active] of moved.reverse()) {
      if (exists(saved) && !(saved === savedPending && exists(savedStart))) {
        linkSync(saved, active);
        unlinkSync(saved);
      }
    }
    throw error;
  }
  return { dryRun: false, ...scope, backup };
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
