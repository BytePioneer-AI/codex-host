import { lstat, realpath, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { dataRoot, isId } from "./paths.js";
import { call } from "./pipe.js";

// Consult only the database of the bound conversation and only for that turn.
async function withConversation<T>(
  home: string,
  id: string,
  read: (db: DatabaseSync) => T,
): Promise<T | undefined> {
  if (!isId(id)) return;
  const path = join(home, ".gemini", "antigravity", "conversations", id + ".db");
  try {
    if (relative(path, await realpath(path)) || !(await stat(path)).isFile()) return;
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const owners = db.prepare("SELECT cascade_id FROM trajectory_meta LIMIT 2").all();
      if (owners.length !== 1 || owners[0]?.cascade_id !== id) return;
      return read(db);
    } finally {
      db.close();
    }
  } catch {
    // A missing, busy or incompatible native store is not evidence of completion.
    return;
  }
}

export function executorBoundary(home: string, conversationId: string) {
  return withConversation(home, conversationId, (db) => {
    const index = db
      .prepare("SELECT coalesce(max(idx), -1) AS last FROM executor_metadata")
      .get()?.last;
    return typeof index === "number" && Number.isSafeInteger(index) && index >= -1
      ? index
      : undefined;
  });
}

// Only top-level protobuf fields count. Nested messages can contain the same tags.
function metadataFields(data: Uint8Array, fields: number[]): Map<number, number> | undefined;
function metadataFields(
  data: Uint8Array,
  fields: number[],
  bytes: true,
): Map<number, Uint8Array> | undefined;
function metadataFields(data: Uint8Array, fields: number[], bytes = false) {
  let offset = 0;
  function integer() {
    let value = 0;
    for (let shift = 0; shift < 53; shift += 7) {
      const byte = data[offset++];
      if (byte === undefined) break;
      value += (byte & 127) * 2 ** shift;
      if (byte < 128 && Number.isSafeInteger(value)) return value;
    }
    throw new Error("Invalid Desktop metadata");
  }
  const values = new Map<number, number | Uint8Array>();
  while (offset < data.length) {
    const tag = integer();
    if (tag < 8 || tag > 0xffffffff) return;
    const field = tag >>> 3;
    const wire = tag & 7;
    if (fields.includes(field)) {
      if (wire !== (bytes ? 2 : 0) || values.has(field)) return;
      const value = integer();
      if (bytes) {
        values.set(field, data.subarray(offset, offset + value));
        offset += value;
      } else values.set(field, value);
    } else if (wire === 0) integer();
    else if (wire === 1) offset += 8;
    else if (wire === 2) {
      const length = integer();
      offset += length;
    } else if (wire === 5) offset += 4;
    else return;
    if (offset > data.length) return;
  }
  return values;
}

function termination(data: Uint8Array) {
  const fields = metadataFields(data, [1, 3]);
  const reason = fields?.get(1);
  const lastStep = fields?.get(3);
  if (lastStep !== undefined) return { reason, lastStep };
}

function systemMessage(payload: Uint8Array) {
  const system = metadataFields(payload, [114], true)?.get(114);
  const fields = system && metadataFields(system, [1, 3, 4], true);
  if (!fields) return;
  const kind = fields.get(3);
  const envelope = fields.get(4);
  const sender = !kind && envelope && metadataFields(envelope, [3], true)?.get(3);
  return {
    message: fields.get(1),
    system: !!sender && Buffer.from(sender).equals(Buffer.from("system")),
    peer: !!kind && Buffer.from(kind).equals(Buffer.from("agent_message")),
  };
}

// Match the native event type and the same header as the transcript.
// The visible body can be truncated. Quoted text in other fields is irrelevant.
function confirmedMessage(db: DatabaseSync, step: number, header: string, kind: "system" | "peer") {
  const row = db
    .prepare(
      "SELECT metadata, step_payload FROM steps WHERE idx = ? AND step_type = 101 AND status = 3 " +
        "AND length(metadata) <= 1048576 AND length(step_payload) <= 1048576",
    )
    .get(step);
  if (
    !(row?.metadata instanceof Uint8Array) ||
    metadataFields(row.metadata, [3])?.get(3) !== 5 ||
    !(row.step_payload instanceof Uint8Array)
  )
    return false;
  const event = systemMessage(row.step_payload);
  return !!(event?.[kind] && event.message && Buffer.from(event.message).indexOf(header) === 0);
}

function confirmedPeer(db: DatabaseSync, step: number, header: string) {
  return confirmedMessage(db, step, header, "peer");
}

// The same envelope is used for system notifications and agent invocations.
// Require a stored system sender and no agent event type in addition to the visible header.
export function systemNotice(home: string, id: string, step: number, header: string) {
  if (!header.includes(" sender=system ")) return false;
  return withConversation(home, id, (db) => confirmedMessage(db, step, header, "system"));
}

export function boundTrajectory(home: string, id: string, requestId: string) {
  return withConversation(home, id, (db) => {
    const row = db
      .prepare(
        "SELECT trajectory_id,data,(SELECT max(idx) FROM steps) AS tail, " +
          "(SELECT max(idx) FROM steps WHERE step_type=14) AS lastInput, " +
          "(SELECT max(idx) FROM steps WHERE step_type IN (14,101) AND instr(step_payload,?)>0) AS input, " +
          "(SELECT CASE WHEN length(data)<=1048576 THEN data END FROM executor_metadata ORDER BY idx DESC LIMIT 1) AS executor, " +
          "(SELECT count(*) FROM steps WHERE status IS NULL OR status NOT IN (3,6,7)) AS active " +
          "FROM trajectory_meta CROSS JOIN trajectory_metadata_blob WHERE length(data)<=1048576 LIMIT 2",
      )
      .all(Buffer.from("[codexhost:" + requestId + "]"));
    const owner = row[0];
    if (
      row.length !== 1 ||
      !owner ||
      !isId(owner.trajectory_id) ||
      !(owner.data instanceof Uint8Array) ||
      !(owner.executor instanceof Uint8Array) ||
      typeof owner.tail !== "number" ||
      typeof owner.input !== "number" ||
      (typeof owner.lastInput === "number" && owner.lastInput > owner.input) ||
      owner.active !== 0
    )
      return;
    const end = termination(owner.executor);
    if (!end?.reason || ![2, 4, 8].includes(end.reason) || end.lastStep !== owner.tail) return;
    const fields = metadataFields(owner.data, [5, 6, 7, 18], true);
    const text = (n: number) => Buffer.from(fields?.get(n) ?? []).toString("utf8");
    const projectId = text(18),
      uri = text(7);
    if (!fields || fields.has(5) || text(6) !== id || !isId(projectId) || !uri.startsWith("file:"))
      return;
    return {
      projectId,
      uri,
      trajectoryId: owner.trajectory_id,
      step: owner.tail,
      inputStep: owner.input,
      reason: end.reason,
    };
  });
}

// Desktop counts post-invocation SDK steps in both the executor and the summary.
// Require the same contiguous tail in both stores, including each step's native source.
function confirmedReminders(db: DatabaseSync, planner: number, reminders: number[]) {
  if (!reminders.length) return true;
  const rows = db
    .prepare(
      "SELECT idx, CASE WHEN length(metadata) <= 1048576 THEN metadata END AS metadata " +
        "FROM steps WHERE idx > ? AND idx <= ? AND step_type = 101 AND status = 3 " +
        "AND instr(step_payload, ?) = 0 ORDER BY idx",
    )
    .iterate(planner, planner + reminders.length, Buffer.from("[codexhost:"));
  let count = 0;
  for (const row of rows) {
    if (
      row.idx !== planner + count + 1 ||
      row.idx !== reminders[count] ||
      !(row.metadata instanceof Uint8Array) ||
      metadataFields(row.metadata, [3])?.get(3) !== 6 // CortexStepMetadata.source = SYSTEM_SDK
    )
      return false;
    count++;
  }
  return count === reminders.length;
}

async function absent(path: string) {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

export function missingConversation(home: string, id: string) {
  return absent(join(home, ".gemini", "antigravity", "conversations", id + ".db"));
}

// Legacy transcript-only profiles have no native databases. Only the live
// fullyIdle hook can confirm their visible planner, never an old saved notice.
export async function transcriptOnly(home: string, id: string) {
  return (
    (await missingConversation(home, id)) &&
    absent(join(home, ".gemini", "antigravity", "conversation_summaries.db"))
  );
}

// Stop and interrupt must both see the native inputs ahead of the transcript.
// An executor may end before a later input, so only check through its own tail.
function ownsSlice(db: DatabaseSync, marker: string, inputStep: number, through: number) {
  const rows = db
    .prepare(
      "SELECT idx, step_type, CASE WHEN length(step_payload) <= 1048576 THEN step_payload END AS payload " +
        "FROM steps WHERE idx BETWEEN ? AND ? AND step_type IN (14,101) AND (idx > ? OR instr(step_payload, ?) > 0)",
    )
    .iterate(inputStep, through, inputStep, Buffer.from(marker));
  let found = false;
  for (const row of rows) {
    if (row.idx === inputStep) found = true;
    else if (
      row.step_type === 14 ||
      !(row.payload instanceof Uint8Array) ||
      Buffer.from(row.payload).includes("[codexhost:") ||
      systemMessage(row.payload)?.peer !== false
    )
      return false;
  }
  return found;
}

// The Hub accepts only a conversation id. Check ownership and termination in
// one snapshot as close to dispatch as possible, even if Stop has not arrived.
export async function latestInput(
  home: string,
  pending: { conversationId: string; marker: string; executorBoundary?: number },
  inputStep: number,
) {
  if (!Number.isSafeInteger(inputStep) || inputStep < 0) return false;
  const { conversationId, marker } = pending;
  if (pending.executorBoundary === undefined && (await transcriptOnly(home, conversationId)))
    return true;
  const matched = await withConversation(home, conversationId, (db) => {
    db.exec("BEGIN");
    if (!ownsSlice(db, marker, inputStep, Number.MAX_SAFE_INTEGER)) return false;
    const row = db
      .prepare(
        "SELECT CASE WHEN length(data) <= 1048576 THEN data END AS data " +
          "FROM executor_metadata WHERE idx > ? ORDER BY idx DESC LIMIT 1",
      )
      .get(pending.executorBoundary ?? -1);
    if (!row) return true;
    if (!(row.data instanceof Uint8Array)) return false;
    const end = termination(row.data);
    return !!end && !end.reason && end.lastStep >= inputStep;
  });
  return matched === true;
}

async function idleAt(home: string, id: string, step: number) {
  const path = join(home, ".gemini", "antigravity", "conversation_summaries.db");
  if (relative(path, await realpath(path)) || !(await stat(path)).isFile()) return false;
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const row = db
      .prepare(
        "SELECT status, not_fully_idle, step_count FROM conversation_summaries WHERE conversation_id = ?",
      )
      .get(id);
    if (!row) {
      // A fullyIdle Stop still needs a current independent idle check.
      const status = (await call(dataRoot(home), "/idle", { conversationId: id, step })) as {
        idle?: boolean;
      };
      return status?.idle === true;
    }
    return (
      row.status === "CASCADE_RUN_STATUS_IDLE" &&
      row.not_fully_idle === 0 &&
      row.step_count === step + 1
    );
  } finally {
    db.close();
  }
}

// App turns have no Host marker. Only split at a peer if Desktop records
// a separate executor ending at the preceding answer (plus any SDK tail).
export function peerAfterAnswer(
  home: string,
  id: string,
  step: number,
  header: string,
  planner: number,
  reminders: number[],
) {
  if (planner < 0 || step !== planner + reminders.length + 1) return false;
  return withConversation(home, id, (db) => {
    const rows = db
      .prepare(
        "SELECT CASE WHEN length(data) <= 1048576 THEN data END AS data, " +
          "(SELECT status FROM steps WHERE idx = ? AND step_type = 15) AS status " +
          "FROM executor_metadata ORDER BY idx DESC",
      )
      .iterate(planner);
    for (const row of rows) {
      if (row.status !== 3 || !(row.data instanceof Uint8Array)) return false;
      const end = termination(row.data);
      if (!end) return false;
      if (end.lastStep >= step) continue;
      return (
        end.lastStep === step - 1 &&
        (end.reason === 4 || end.reason === 8) &&
        confirmedReminders(db, planner, reminders) &&
        confirmedPeer(db, step, header)
      );
    }
    return false;
  });
}

export async function executorConfirms(
  home: string,
  pending: {
    conversationId: string;
    marker: string;
    executorBoundary?: number;
    afterStep: number;
    afterLines?: number;
  },
  turn: {
    inputStep: number;
    nextInput?: number;
    peer?: string | undefined;
    plannerStep: number | undefined;
    reminders: number[];
    terminal: unknown;
  },
  reason: "cancelled" | "normal",
): Promise<boolean> {
  const { conversationId, marker } = pending;
  const { inputStep, nextInput, plannerStep, reminders, peer } = turn;
  const first = pending.afterStep === -1 && !pending.afterLines;
  const before = pending.executorBoundary ?? (first ? -1 : undefined);
  const tail = plannerStep === undefined ? undefined : plannerStep + reminders.length;
  if (!Number.isSafeInteger(inputStep) || inputStep < 0) return false;
  if (nextInput !== undefined && (!Number.isSafeInteger(nextInput) || nextInput <= inputStep))
    return false;
  if (reason === "normal" && plannerStep === undefined) return false;
  if (before === undefined)
    return reason === "normal" && nextInput === undefined && transcriptOnly(home, conversationId);
  const confirmed = await withConversation(home, conversationId, (db) => {
    // Desktop stores numeric step types: USER_INPUT (14), SYSTEM_MESSAGE
    // (101), PLANNER_RESPONSE (15). The database can lead the visible log.
    const rows = db
      .prepare(
        "SELECT CASE WHEN length(data) <= 1048576 THEN data END AS data, " +
          "(SELECT max(idx) FROM steps) AS lastStep, " +
          "(SELECT min(idx) FROM steps WHERE idx > ? AND step_type = 14) AS nextUser, " +
          "(SELECT status FROM steps WHERE idx = ? AND step_type = 15) AS plannerStatus " +
          "FROM executor_metadata WHERE idx > ? AND EXISTS " +
          "(SELECT 1 FROM steps WHERE idx = ? AND step_type IN (14,101) AND instr(step_payload, ?) > 0) " +
          "ORDER BY idx DESC",
      )
      .iterate(inputStep, plannerStep ?? null, before, inputStep, Buffer.from(marker));
    for (const row of rows) {
      if (!(row.data instanceof Uint8Array) || typeof row.lastStep !== "number") return false;
      const end = termination(row.data);
      if (!end || end.lastStep > row.lastStep || end.lastStep < inputStep) return false;
      const boundary = peer ? nextInput : row.nextUser;
      // A still-running executor is safe to skip only when both stores put it
      // after the same new input. Missing ranges always block confirmation.
      if (end.reason === undefined) {
        if (nextInput !== undefined && boundary === nextInput && end.lastStep >= nextInput)
          continue;
        return false;
      }
      // The latest executor inside the matched input's slice is authoritative.
      if (nextInput !== undefined && end.lastStep >= nextInput) continue;
      if (typeof row.nextUser === "number" && end.lastStep >= row.nextUser) continue;
      if (reason === "cancelled")
        return end.reason === 2 && ownsSlice(db, marker, inputStep, end.lastStep);
      // NO_TOOL_CALL or TERMINAL_STEP_TYPE with the same planner DONE (3) or ERROR (7).
      // A subsequent input in both stores closes the slice even if the App
      // is now busy on that newer turn. Never skip past intervening work.
      return (
        row.plannerStatus === (turn.terminal === "ERROR" ? 7 : 3) &&
        (end.reason === 4 || end.reason === 8) &&
        end.lastStep === tail &&
        (nextInput === undefined
          ? row.nextUser === null && end.lastStep === row.lastStep
          : boundary === nextInput && end.lastStep === nextInput - 1) &&
        (!peer ||
          (nextInput !== undefined &&
            (row.nextUser === null ||
              (typeof row.nextUser === "number" && row.nextUser > nextInput)) &&
            confirmedPeer(db, nextInput, peer))) &&
        plannerStep !== undefined &&
        confirmedReminders(db, plannerStep, reminders)
      );
    }
    return false;
  });
  if (!confirmed) return false;
  if (reason === "cancelled" || nextInput !== undefined) return true;
  return tail !== undefined && idleAt(home, conversationId, tail).catch(() => false);
}
