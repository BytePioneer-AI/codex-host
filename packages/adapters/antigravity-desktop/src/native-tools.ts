import type { DatabaseSync } from "node:sqlite";
import { metadataFields } from "./desktop-fields.js";
import { confirmedTask } from "./native-messages.js";
import { pendingStep, taskNotice, type TurnNotice, type TaskUpdate } from "./transcript-step.js";
import { transcriptOnly } from "./native-activity.js";
import { withConversation } from "./native-acceptance.js";

function field(data: Uint8Array | undefined, key: number) {
  return data && metadataFields(data, [key], true)?.get(key);
}

function text(data: Uint8Array | undefined) {
  return data && Buffer.from(data).toString("utf8");
}

// Read the native tool call, not a command or a tool result quoted in a prompt.
function tool(metadata: unknown, name: string) {
  if (!(metadata instanceof Uint8Array) || metadataFields(metadata, [3])?.get(3) !== 2) return;
  const call = field(metadata, 4);
  if (text(field(call, 2)) === name) return call;
}

// An agent_message alone may also start an independent invocation. Require
// the child ID in the creation result of this input's own invoke_subagent.
export function spawnedHere(db: DatabaseSync, input: number, step: number, child: string) {
  if (input < 0 || step <= input) return false;
  const rows = db
    .prepare(
      "SELECT metadata,step_payload FROM steps WHERE idx > ? AND idx < ? " +
        "AND step_type=132 AND status=3 AND length(metadata)<=1048576 AND length(step_payload)<=1048576 " +
        "AND instr(step_payload,?)>0 AND NOT EXISTS (SELECT 1 FROM steps WHERE idx > ? AND idx < ? AND step_type=14)",
    )
    .iterate(input, step, Buffer.from(child), input, step);
  for (const row of rows) {
    if (!tool(row.metadata, "invoke_subagent") || !(row.step_payload instanceof Uint8Array))
      continue;
    const output = text(field(field(field(row.step_payload, 140), 2), 1));
    if (
      output &&
      /^Created the following subagent:\s*\{\s*"conversationId"\s*:\s*"([^"]+)"/u.exec(
        output,
      )?.[1] === child
    )
      return true;
  }
  return false;
}

// A detached run_command can outlive multiple prompts. A regular async
// command has the same GENERIC/RUNNING placeholder and remains blocking.
function command(id: string, row: Record<string, unknown>) {
  if (row.step_type !== 132 || !(row.step_payload instanceof Uint8Array)) return;
  const args = text(field(tool(row.metadata, "run_command"), 3));
  const task = field(row.step_payload, 148);
  if (!args || !task || text(field(task, 1)) !== id + "/task-" + row.idx) return;
  const flags = metadataFields(task, [6]);
  const input = JSON.parse(args);
  if (!flags || !input || typeof input !== "object" || Array.isArray(input)) return;
  if (input.IsDaemon === true && flags.get(6) === 1) return "daemon";
  if ((input.IsDaemon === undefined || input.IsDaemon === false) && !flags.get(6)) return "regular";
}

export function commandStatus(db: DatabaseSync, id: string, step: number) {
  const row = db
    .prepare(
      "SELECT idx,step_type,metadata,step_payload,status FROM steps WHERE idx=? AND length(metadata)<=1048576 AND length(step_payload)<=1048576",
    )
    .get(step);
  if (row && command(id, row) === "regular") return row.status;
}

export function confirmedDaemon(db: DatabaseSync, id: string, step: number) {
  const row = db
    .prepare(
      "SELECT idx,step_type,metadata,step_payload FROM steps WHERE idx=? AND status IN (2,3,6,7) " +
        "AND length(metadata)<=1048576 AND length(step_payload)<=1048576",
    )
    .get(step);
  return !!row && command(id, row) === "daemon";
}

// A later input closes the previous executor's range. Only that earlier
// range needs to drain before publishing the previous receipt.
export function hasBlockingWork(
  db: DatabaseSync,
  id: string,
  {
    stopping = [],
    range,
  }: { stopping?: readonly number[]; range?: readonly [number, number] } = {},
) {
  const where =
    "FROM steps WHERE (status IS NULL OR status NOT IN (3,6,7))" +
    (range ? " AND idx>=? AND idx<?" : "");
  const rows = db
    .prepare(
      "SELECT idx,step_type,status,CASE WHEN length(metadata)<=1048576 THEN metadata END AS metadata, " +
        "CASE WHEN length(step_payload)<=1048576 THEN step_payload END AS step_payload " +
        where,
    )
    .iterate(...(range ?? []));
  for (const row of rows) {
    if (row.status !== 2) return true;
    const kind = command(id, row);
    if (
      kind !== "daemon" &&
      !(kind === "regular" && typeof row.idx === "number" && stopping.includes(row.idx))
    )
      return true;
  }
  return false;
}

// Only step identity and status are needed here. Keep tool output and
// private model text out of the turn index.
export type WorkStep = {
  step_index: number;
  type: unknown;
  source: unknown;
  status: unknown;
  created_at: unknown;
  tools?: readonly (string | undefined)[];
  background: boolean;
  commandEnd: boolean;
  proof: "planner" | "replay" | "command" | "paired" | undefined;
};

// A legacy store can omit both payloads. Accept only a finished pair
// of the right native types. A partial envelope has to be verified normally.
export function legacyTaskFinish(db: DatabaseSync, task: number, notice: number) {
  return (
    task < notice &&
    !!db
      .prepare(
        "SELECT 1 FROM steps a JOIN steps b ON b.idx=? WHERE a.idx=? AND a.step_type=132 AND a.status=3 AND b.step_type=101 AND b.status=3 " +
          "AND a.metadata IS NULL AND a.step_payload IS NULL AND b.metadata IS NULL AND b.step_payload IS NULL",
      )
      .get(notice, task)
  );
}

function confirmedStep(
  db: DatabaseSync,
  id: string,
  step: WorkStep,
  finish?: number,
  expectedTool?: string,
) {
  const index = step.step_index;
  if (step.proof === "planner" || step.proof === "replay") {
    return !!db.prepare("SELECT 1 FROM steps WHERE idx=? AND step_type=15 AND status=3").get(index);
  }
  const status = step.status === "CANCELED" ? 6 : 3;
  const row = db
    .prepare(
      "SELECT idx,step_type,metadata,step_payload,status FROM steps WHERE idx=? AND step_type=132 " +
        "AND (metadata IS NULL OR length(metadata)<=1048576) AND (step_payload IS NULL OR length(step_payload)<=1048576)",
    )
    .get(index);
  if (!row) return false;
  // Older stores have no command metadata. Only a matching, timestamped
  // placeholder and completion can supply the missing step identity.
  if (row.metadata === null && row.step_payload === null) {
    if (row.status !== status) return false;
    if (step.proof === "paired") return true;
    return finish !== undefined && !step.proof && legacyTaskFinish(db, index, finish);
  }
  if (
    finish !== undefined &&
    !confirmedTask(db, id, finish, { task: index, finished: true, cancelled: false })
  )
    return false;
  // A late GENERIC line need not be a command. Resolve a normal tool
  // only at the position assigned by its own planner and native call.
  if (expectedTool && expectedTool !== "run_command") {
    return (
      !step.background &&
      finish === undefined &&
      row.status === status &&
      !!tool(row.metadata, expectedTool) &&
      row.step_payload instanceof Uint8Array &&
      !!field(row.step_payload, 140)
    );
  }
  const kind = command(id, row);
  return kind === "daemon"
    ? [2, 3, 6, 7].includes(Number(row.status))
    : kind === "regular" && row.status === status;
}

// Derive the work still owned by this request from the last revision of
// each step and the logical indices of notifications, independent of arrival.
export async function pendingWork(
  home: string,
  id: string,
  steps: ReadonlyMap<number, WorkStep>,
  notices: ReadonlyMap<number, TurnNotice>,
  late: ReadonlySet<number>,
  inputStep: number,
) {
  const commands: number[] = [];
  const checks: WorkStep[] = [];
  const finished = new Map<number, number>();
  const verify = new Map<number, TaskUpdate>();
  const revisions = new Map<number, number>();
  for (const [index, notice] of notices) {
    if (!taskNotice(notice)) continue;
    if (notice.finished)
      finished.set(notice.task, Math.max(finished.get(notice.task) ?? -1, index));
    if (late.has(index) || notice.cancelled || notice.task <= inputStep) verify.set(index, notice);
  }
  let blocked = false;
  const planned = new Map<number, string | undefined>();
  for (const [index, step] of steps) {
    step.tools?.forEach((name, i) => planned.set(index + i + 1, name));
    const open = pendingStep(step);
    if (!open) {
      if (step.proof) checks.push(step);
      continue;
    }
    // Legacy streams can advance to a new planner without a closing
    // revision. WAITING always needs its own resolution.
    if (
      step.type === "PLANNER_RESPONSE" &&
      step.source === "MODEL" &&
      step.status === "RUNNING" &&
      (step.created_at === undefined || step.proof === "replay")
    ) {
      if (step.proof) checks.push(step);
      continue;
    }
    const notice = finished.get(index);
    if (open === "placeholder" && notice !== undefined && notice > index) {
      const update = notices.get(notice);
      if (step.background && taskNotice(update) && !update.cancelled) checks.push(step);
      continue;
    }
    if (open === "placeholder" && step.background) commands.push(index);
    else blocked = true;
  }
  for (const [index, notice] of notices) {
    if (!taskNotice(notice) || notice.finished || (finished.get(notice.task) ?? -1) > index)
      continue;
    // A regular command may finish by revising its own step instead of
    // sending a separate task notification. Verify the exact native command
    // and progress envelope. A same-numbered tool cannot close the task.
    const step = steps.get(notice.task);
    if (notice.task >= index || finished.has(notice.task)) {
      blocked = true;
      continue;
    }
    if (step?.commandEnd) revisions.set(notice.task, step.status === "CANCELED" ? 6 : 3);
    else if (!commands.includes(notice.task)) blocked = true;
    verify.set(index, notice);
  }
  if (!commands.length && !checks.length && !verify.size) return { blocked, commands };
  const native = await withConversation(home, id, (db) => {
    db.exec("BEGIN");
    for (const [index, notice] of verify)
      if (
        !confirmedTask(db, id, index, notice) ||
        (notice.task <= inputStep && (!notice.cancelled || !confirmedDaemon(db, id, notice.task)))
      )
        return { blocked: true, commands: [] };
    for (const [step, status] of revisions)
      if (commandStatus(db, id, step) !== status) return { blocked: true, commands: [] };
    for (const check of checks) {
      const finish = check.status === "RUNNING" ? finished.get(check.step_index) : undefined;
      if (!confirmedStep(db, id, check, finish, planned.get(check.step_index)))
        return { blocked: true, commands: [] };
    }
    const active = commands.filter((index) => !confirmedDaemon(db, id, index));
    return { blocked: blocked || active.length > 0, commands: active };
  });
  if (native) return native;
  if (
    !commands.length &&
    !verify.size &&
    checks.every((step) => step.proof === "paired" || !step.proof) &&
    (await transcriptOnly(home, id))
  )
    return { blocked, commands };
  return { blocked: true, commands };
}
