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
  statSync,
  unlinkSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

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

function regular(path, backup) {
  const info = lstatSync(path, { bigint: true });
  check(info.isFile() && !relative(path, realpathSync.native(path)));
  if (backup) {
    // An interrupted rollback or Stop publication can leave two names for one record.
    const other = lstatSync(backup, { bigint: true });
    check(
      other.isFile() &&
        !relative(backup, realpathSync.native(backup)) &&
        info.nlink === 2n &&
        other.nlink === 2n &&
        info.dev === other.dev &&
        info.ino !== 0n &&
        info.ino === other.ino,
      "Conflicting hard links for a Desktop record",
    );
  } else check(info.nlink === 1n);
  return path;
}

function read(path, backup) {
  return readFileSync(regular(path, backup && exists(backup) ? backup : undefined), "utf8");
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

// Match the Bridge's absolute-path comparison, including native casing and trailing separators.
function sameDirectory(a, b) {
  return (
    typeof a === "string" &&
    typeof b === "string" &&
    isAbsolute(a) &&
    isAbsolute(b) &&
    relative(a, b) === ""
  );
}

function importedWorkspace() {
  const { workspace_uris: raw } = query(
    join(app, "conversation_summaries.db"),
    "SELECT workspace_uris FROM conversation_summaries WHERE conversation_id=?",
    conversation,
  );
  if (!raw || raw === "[]") {
    const file = join(app, "..", "config", "sidecars", "codexhost-desktop", "sidecar.json");
    const folder = JSON.parse(read(file)).args?.[1];
    if (typeof folder === "string" && isAbsolute(folder) && statSync(folder).isDirectory())
      return folder;
    return;
  }
  for (const item of JSON.parse(raw)) {
    if (typeof item !== "string" || !item.startsWith("file:")) continue;
    const url = new URL(item);
    if (url.hostname && url.hostname !== "localhost") continue;
    const dir = fileURLToPath(url);
    if (statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return dir;
  }
}

function previousReceipt(id) {
  const dir = join(root, "completed");
  const target = join(dir, id + ".json");
  const info = lstatSync(target, { bigint: true });
  if (info.nlink !== 2n) return JSON.parse(read(target));
  // Stop publishes the complete receipt with link(temp, target) before unlinking temp.
  // Another publisher's temporary file may have the same name pattern.
  const prefix = id + ".json.";
  const temp = readdirSync(dir).find((name) => {
    if (
      !name.startsWith(prefix) ||
      !name.endsWith(".tmp") ||
      !uuid.test(name.slice(prefix.length, -4))
    )
      return false;
    const other = lstatSync(join(dir, name), { bigint: true });
    return info.dev === other.dev && info.ino === other.ino;
  });
  check(temp, "Cannot identify the temporary Stop receipt");
  return JSON.parse(read(target, join(dir, temp)));
}

// Verify the prefix without rewriting a stale cache or promoting unconfirmed journal entries.
function history(row, key) {
  const file = join(root, "sessions", conversation + ".json");
  const cached = exists(file) ? read(file) : undefined;
  const turns = [];
  if (cached !== undefined) {
    const session = JSON.parse(cached);
    check(
      sameDirectory(session.cwd, row.cwd) &&
        Array.isArray(session.turns) &&
        session.turns.length > 0,
    );
    for (const turn of session.turns) turns.push(turn);
  }
  const commits = new Map();
  for (const name of readdirSync(join(root, "starts"))) {
    if (name === key + ".json") continue;
    const follow =
      name.startsWith(conversation + ".") && /^[a-f0-9]{64}\.json$/u.test(name.slice(37));
    if (!follow && (cached !== undefined || !/^[a-f0-9]{64}\.json$/u.test(name))) continue;
    const prior = JSON.parse(read(join(root, "starts", name)));
    if (!follow && prior.conversationId !== conversation) continue;
    const i = prior.position;
    check(
      prior.conversationId === conversation &&
        prior.projectId === row.projectId &&
        sameDirectory(prior.cwd, row.cwd) &&
        Number.isSafeInteger(i) &&
        i >= 0 &&
        i < row.position &&
        (follow ? prior.expectedId === conversation : i === 0) &&
        !commits.has(i) &&
        prior.turns?.length === 1 &&
        prior.turns[0].requestId === prior.requestId,
      "Another submission is unresolved or inconsistent",
    );
    commits.set(i, prior.turns[0]);
  }
  for (const [i, turn] of [...commits].sort(([a], [b]) => a - b)) {
    if (i === turns.length) turns.push(turn);
    else check(turns[i]?.requestId === turn.requestId && turns[i].text === turn.text);
  }
  check(
    turns.length === row.position && new Set(turns.map((t) => t.requestId)).size === turns.length,
  );
  if (!turns.length) {
    check(
      row.imported === true && sameDirectory(importedWorkspace(), row.cwd),
      "Missing import evidence or original workspace",
    );
    return;
  }
  const receipts = turns.map((turn) => {
    check(uuid.test(turn.requestId) && turn.requestId !== request && typeof turn.text === "string");
    const receipt = previousReceipt(turn.requestId);
    check(
      receipt.requestId === turn.requestId &&
        receipt.conversationId === conversation &&
        ["succeeded", "failed", "cancelled"].includes(receipt.status),
      "Previous Host turn still pending",
    );
    return hash(JSON.stringify(receipt));
  });
  return [cached, turns, receipts];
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

// An agentapi first turn has no preallocated ID. A crash may leave a native file before
// its summary row exists. Check metadata only, excluding known conversations of other projects.
function checkNativeFiles(index, projectId, submittedAt) {
  const db = new DatabaseSync(regular(index), { readOnly: true });
  const unrelated = new Set();
  try {
    const ids = db.prepare(
      "SELECT conversation_id FROM conversation_summaries WHERE project_id<>? AND project_id<>''",
    );
    for (const row of ids.iterate(projectId)) unrelated.add(row.conversation_id);
  } finally {
    db.close();
  }
  const before = submittedAt - 2000; // Allow for coarse filesystem timestamps.
  function unchanged(path, directory = false) {
    const info = lstatSync(path);
    check(
      (directory ? info.isDirectory() : info.isFile()) &&
        !relative(path, realpathSync.native(path)) &&
        info.mtimeMs > 0 &&
        info.birthtimeMs > 0 &&
        Math.max(info.mtimeMs, info.birthtimeMs) < before,
      "Recent or unverifiable Desktop files may belong to this submission",
    );
  }
  const files = join(app, "conversations");
  for (const name of readdirSync(files)) {
    const id = name.slice(0, 36);
    if (uuid.test(id) && !unrelated.has(id) && /^\.db(?:-wal|-journal)?$/u.test(name.slice(36)))
      unchanged(join(files, name));
  }
  const brain = join(app, "brain");
  for (const id of readdirSync(brain)) {
    if (!uuid.test(id) || unrelated.has(id)) continue;
    unchanged(join(brain, id), true);
    for (const name of ["transcript.jsonl", "transcript_full.jsonl"]) {
      const log = join(brain, id, ".system_generated", "logs", name);
      if (exists(log)) unchanged(log);
    }
  }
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
    // Accept ISO dates and contemporary Unix seconds or milliseconds. Ambiguous units block recovery.
    `SELECT count(*) AS n FROM conversation_summaries WHERE project_id=? AND conversation_id<>? AND
      (title=? OR status IS NOT 'CASCADE_RUN_STATUS_IDLE' OR not_fully_idle IS NOT 0 OR
        (CASE
          WHEN typeof(last_modified_time)='text' AND last_modified_time GLOB '????-??-??*'
            THEN unixepoch(last_modified_time)
          WHEN typeof(last_modified_time) IN ('integer','real') THEN CASE
            WHEN last_modified_time >= 1000000000 AND last_modified_time < 10000000000
              THEN last_modified_time
            WHEN last_modified_time >= 1000000000000 AND last_modified_time < 10000000000000
              THEN last_modified_time / 1000.0
          END
        END < ?) IS NOT TRUE)`,
    row.projectId,
    candidate ?? "",
    "CodexHost " + request.slice(0, 8),
    Math.floor(pending.submittedAt / 1000),
  );
  check(conflicts.n === 0, "Check the App for a matching conversation or later activity");
  if (!candidate) return checkNativeFiles(index, row.projectId, pending.submittedAt);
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
  const bind = exists(pendingPath) ? pendingPath : savedPending;
  const key = JSON.parse(read(bind, bind === pendingPath ? savedPending : undefined)).startKey;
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
    const startRaw = read(start, start === startPath ? savedStart : undefined);
    const bindRaw = read(bind, bind === pendingPath ? savedPending : undefined);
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
    check(start !== savedStart || !exists(startPath), "A new submission has arrived");
    check(
      !exists(join(root, "starts", request + ".unconfirmed")) &&
        !readdirSync(join(root, "completed")).some((n) => n.startsWith(request + ".")) &&
        !readdirSync(join(root, "pending")).some(
          (n) => n.startsWith(request + ".") && !(n === request + ".json" && bind === pendingPath),
        ),
      "A transport failure, result, Stop or new binding exists",
    );
    if (first) {
      checkFirst(row, pending);
      const confirmation = hash(JSON.stringify([startRaw, bindRaw]));
      if (token) check(confirmation === token, "The preview has changed");
      return confirmation;
    }
    const prior = history(row, key);
    const native = checkNative(row, pending);
    const confirmation = hash(JSON.stringify([startRaw, bindRaw, prior, native]));
    if (token) check(token === confirmation, "The preview has changed");
    return confirmation;
  }

  if (exists(savedStart) && !exists(startPath)) {
    check(
      bind === savedPending && !token,
      "Already archived or conflicting registration. Run preview.",
    );
    // Older tools moved both files before their last check. Revalidate on every preview.
    inspect(savedStart, savedPending);
    return { dryRun: true, ...scope, archived: true, backup };
  }
  const confirmation = inspect(startPath, bind);
  if (!token) return { dryRun: true, ...scope, confirmation };
  // Keep the journal blocking new sends until the final move.
  if (!exists(archive)) mkdirSync(archive, { mode: 0o700 });
  function move(active, saved) {
    if (exists(saved)) {
      regular(active, saved);
      unlinkSync(active);
    } else renameSync(active, saved);
  }
  if (bind === pendingPath) move(pendingPath, savedPending);
  try {
    inspect(startPath, savedPending);
    // The final rename (or removal of a duplicate hard link) is the commit.
    move(startPath, savedStart);
  } catch (error) {
    // Restore only our pending move and never replace another writer's records.
    if (bind === pendingPath && exists(startPath) && !exists(savedStart)) {
      linkSync(regular(savedPending), pendingPath);
      unlinkSync(savedPending);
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
