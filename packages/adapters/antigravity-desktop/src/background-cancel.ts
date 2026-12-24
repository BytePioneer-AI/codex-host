import type { DatabaseSync } from "node:sqlite";
import { readFile, realpath } from "node:fs/promises";
import { join, relative } from "node:path";
import type { Receipt } from "./bridge.js";
import type { HubCall } from "./desktop-hub.js";
import { ownsSlice, termination, type InputSlice } from "./cancel.js";
import { peerHeader } from "./transcript-step.js";
import { systemMessage } from "./native-messages.js";
import { metadataFields } from "./desktop-fields.js";
import { withConversation } from "./native-acceptance.js";
import { commandStatus, hasBlockingWork, spawnedHere } from "./native-tools.js";
import { dataRoot, isId } from "./paths.js";
import { failure } from "./pipe.js";
import { result } from "./receipt.js";
import { publish } from "./submission.js";

type Pending = Receipt & {
  marker: string;
  executorBoundary?: number;
  afterStep: number;
  afterLines?: number;
};
type Turn = InputSlice & {
  plannerStep: number | undefined;
  reminders: number[];
  commands: number[];
};
type Target = { id: string; trajectoryId: string; executor: number };
type Stop = {
  step: number;
  trajectory: string;
  executor: number;
  targets: Target[];
  commands: number[];
};
type Summary = {
  trajectoryId?: string;
  status?: string;
  killed?: boolean;
  stepCount?: number;
  lastUserInputStepIndex?: number;
  trajectoryMetadata?: { rootConversationId?: string; parentConversationId?: string };
};
const idle = "CASCADE_RUN_STATUS_IDLE";
const running = "CASCADE_RUN_STATUS_RUNNING";

export function backgroundStopPath(root: string, receipt: Receipt) {
  return join(root, "pending", receipt.requestId + "." + receipt.conversationId + ".background");
}

function parse(raw: string) {
  const stop = JSON.parse(raw) as Stop;
  if (
    isId(stop?.trajectory) &&
    Number.isSafeInteger(stop.step) &&
    Number.isSafeInteger(stop.executor) &&
    Array.isArray(stop.targets) &&
    Array.isArray(stop.commands) &&
    stop.commands.every(Number.isSafeInteger) &&
    (stop.targets.length || stop.commands.length) &&
    stop.targets.every(
      (t) => isId(t?.id) && isId(t.trajectoryId) && Number.isSafeInteger(t.executor),
    ) &&
    new Set(stop.targets.map((t) => t.id)).size === stop.targets.length
  )
    return stop;
}

// The Hub omits notFullyIdle on some idle parents. Require independent
// evidence from the local index, including every active direct child.
async function indexed(
  home: string,
  id: string,
  step: number,
  children: string[],
  settled: boolean,
  active = children,
) {
  const file = join(home, ".gemini", "antigravity", "conversation_summaries.db");
  if (relative(file, await realpath(file))) return false;
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = db
      .prepare(
        "SELECT conversation_id,parent_conversation_id,status,killed,not_fully_idle,step_count FROM conversation_summaries WHERE conversation_id=? OR parent_conversation_id=?",
      )
      .all(id, id);
    const root = rows.find((r) => r.conversation_id === id);
    if (
      !root ||
      root.parent_conversation_id ||
      root.killed ||
      root.status !== idle ||
      root.not_fully_idle !== (settled ? 0 : 1) ||
      root.step_count !== step + 1
    )
      return false;
    const expected = new Set(children);
    for (const row of rows) {
      if (row === root) continue;
      const key = row.conversation_id;
      const target = typeof key === "string" && expected.delete(key);
      if (target && row.killed) return false;
      if (!settled && target && active.includes(key)) {
        if (row.status !== running || row.not_fully_idle !== 1) return false;
      } else if (row.status !== idle || row.not_fully_idle !== 0) return false;
    }
    return expected.size === 0;
  } finally {
    db.close();
  }
}

// A settled executor can still own running children. Match it to the exact
// planner and creation records without targeting the parent or its daemons.
async function parentExecutor(
  home: string,
  pending: Pending,
  turn: Turn,
  trajectory: string,
  children: string[],
  settled = false,
) {
  const { conversationId: id } = pending;
  const before =
    pending.executorBoundary ?? (pending.afterStep === -1 && !pending.afterLines ? -1 : undefined);
  if (before === undefined || turn.plannerStep === undefined) return;
  const step = turn.plannerStep + turn.reminders.length;
  return withConversation(home, id, (db) => {
    db.exec("BEGIN");
    if (
      !ownsSlice(db, pending, turn, Number.MAX_SAFE_INTEGER) ||
      hasBlockingWork(db, id, { stopping: settled ? [] : turn.commands })
    )
      return;
    let cancelled = false;
    const active: number[] = [];
    for (const index of turn.commands) {
      if (index <= turn.inputStep || index >= step) return;
      const status = commandStatus(db, id, index);
      if (!settled && status === 2) active.push(index);
      else if (status === 6) cancelled = true;
      else if (status !== 3) return;
    }
    const row = db
      .prepare(
        "SELECT idx,CASE WHEN length(data)<=1048576 THEN data END AS data, " +
          "(SELECT max(idx) FROM steps) AS tail, (SELECT trajectory_id FROM trajectory_meta) AS trajectory, " +
          "(SELECT status FROM steps WHERE idx=? AND step_type=15) AS planner " +
          "FROM executor_metadata WHERE idx>? ORDER BY idx DESC LIMIT 1",
      )
      .get(turn.plannerStep!, before);
    if (
      row?.trajectory !== trajectory ||
      row.tail !== step ||
      row.planner !== 3 ||
      typeof row.idx !== "number" ||
      !(row.data instanceof Uint8Array)
    )
      return;
    const end = termination(row.data);
    if (!end || end.lastStep !== step || !(end.reason === 4 || end.reason === 8)) return;
    if (children.every((child) => spawnedHere(db, turn.inputStep, step, child)))
      return { executor: row.idx, cancelled, active };
  });
}

// A child can receive follow-up instructions from the parent which spawned it.
// Any other prompt, unknown source or forwarded Host marker changes ownership.
function sameParent(db: DatabaseSync, root: string, id: string) {
  const messages = db
    .prepare(
      "SELECT idx,step_type,status,CASE WHEN length(metadata)<=1048576 THEN metadata END AS metadata, CASE WHEN length(step_payload)<=1048576 THEN step_payload END AS payload FROM steps WHERE step_type=14 OR (step_type=101 AND idx>0)",
    )
    .iterate();
  for (const row of messages) {
    if (
      row.step_type !== 101 ||
      row.status !== 3 ||
      !(row.metadata instanceof Uint8Array) ||
      !(row.payload instanceof Uint8Array) ||
      Buffer.from(row.payload).includes("[codexhost:")
    )
      return false;
    const source = metadataFields(row.metadata, [3])?.get(3);
    if (source === 6) continue;
    const event = systemMessage(row.payload);
    if (
      source !== 5 ||
      !event?.peer ||
      event.sender !== root ||
      event.recipient !== id ||
      !event.message
    )
      return false;
    const header = peerHeader({
      type: "SYSTEM_MESSAGE",
      source: "SYSTEM",
      status: "DONE",
      content: Buffer.from(event.message).toString("utf8"),
    });
    if (!header?.includes(" sender=" + root + " ")) return false;
  }
  return true;
}

async function childState(home: string, root: string, id: string, trajectory: string) {
  return withConversation(home, id, (db) => {
    db.exec("BEGIN");
    const row = db
      .prepare(
        "SELECT e.idx,CASE WHEN length(e.data)<=1048576 THEN e.data END AS data, " +
          "trajectory_id AS trajectory,(SELECT max(idx) FROM steps) AS tail, " +
          "(SELECT data FROM trajectory_metadata_blob WHERE length(data)<=1048576) AS metadata " +
          "FROM trajectory_meta LEFT JOIN executor_metadata e ON 1 " +
          "ORDER BY e.idx DESC LIMIT 1",
      )
      .get();
    if (
      row?.trajectory !== trajectory ||
      !sameParent(db, root, id) ||
      typeof row.tail !== "number" ||
      !(row.metadata instanceof Uint8Array)
    )
      return;
    const meta = metadataFields(row.metadata, [5, 6], true);
    if (![5, 6].every((field) => Buffer.from(meta?.get(field) ?? []).toString() === root)) return;
    // The first executor row is sometimes committed only on termination.
    // Pin index zero only for a fresh invocation addressed by this parent.
    if (row.idx === null && !db.prepare("SELECT 1 FROM executor_metadata LIMIT 1").get()) {
      const initial = db
        .prepare(
          "SELECT step_payload FROM steps WHERE idx=0 AND step_type=101 AND status=3 AND length(step_payload)<=1048576",
        )
        .get()?.step_payload;
      const event = initial instanceof Uint8Array && systemMessage(initial);
      if (event && event.peer && event.sender === root && event.recipient === id)
        return { executor: 0, reason: undefined };
      return;
    }
    if (typeof row.idx !== "number" || !(row.data instanceof Uint8Array)) return;
    const fields = metadataFields(row.data, [1, 3]);
    if (!fields) return;
    const reason = fields.get(1);
    if (reason && (fields.get(3) !== row.tail || hasBlockingWork(db, id))) return;
    return { executor: row.idx, reason };
  });
}

async function pinnedChild(home: string, id: string, target: Target, active: boolean) {
  const state = await childState(home, id, target.id, target.trajectoryId);
  if (!state || state.executor !== target.executor) return;
  const { reason } = state;
  if (active ? !reason : reason === 2 || reason === 4 || reason === 8) return state;
}

export async function interruptBackground(
  home: string,
  pending: Pending,
  turn: Turn,
  call: HubCall,
  closed: () => boolean,
) {
  const { conversationId: id } = pending;
  const response = (await call("GetAllCascadeTrajectories", { excludeSubtrajectories: false })) as {
    trajectorySummaries?: Record<string, Summary>;
  };
  const rows = response?.trajectorySummaries,
    root = rows?.[id];
  if (
    !rows ||
    root?.status !== idle ||
    root.killed ||
    !isId(root.trajectoryId) ||
    root.trajectoryMetadata?.rootConversationId !== id ||
    root.trajectoryMetadata.parentConversationId ||
    (root.lastUserInputStepIndex ?? 0) !== turn.inputStep ||
    turn.plannerStep === undefined
  )
    return false;
  const step = turn.plannerStep + turn.reminders.length;
  if (root.stepCount !== step + 1) return false;
  const targets: Target[] = [];
  for (const [key, row] of Object.entries(rows)) {
    const meta = row?.trajectoryMetadata;
    if (key === id || meta?.rootConversationId !== id || row.status === idle) continue;
    if (
      !isId(key) ||
      row.killed ||
      row.status !== running ||
      meta.parentConversationId !== id ||
      !isId(row.trajectoryId)
    )
      return false;
    const active = await childState(home, id, key, row.trajectoryId);
    if (!active || active.reason) return false;
    targets.push({ id: key, trajectoryId: row.trajectoryId, executor: active.executor });
  }
  const ids = targets.map((t) => t.id);
  if (
    (!ids.length && !turn.commands.length) ||
    !(await indexed(home, id, step, ids, false).catch(() => false))
  )
    return false;
  const initial = await parentExecutor(home, pending, turn, root.trajectoryId, ids);
  if (!initial || (!ids.length && !initial.active.length) || closed()) return false;
  const { executor, active: commands } = initial;
  const dir = dataRoot(home);
  const path = backgroundStopPath(dir, pending);
  // Pin the first attempt across partial failure, retry and Sidecar restart.
  // Check every original target, but only interrupt those still running.
  let stop: Stop = { step, trajectory: root.trajectoryId, executor, targets, commands };
  try {
    await publish(path, JSON.stringify(stop), true);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const saved = parse(await readFile(path, "utf8"));
    if (
      !saved ||
      saved.step !== step ||
      saved.executor !== executor ||
      saved.trajectory !== root.trajectoryId ||
      !commands.every((index) => saved.commands.includes(index)) ||
      !targets.every((t) =>
        saved.targets.some(
          (s) => s.id === t.id && s.executor === t.executor && s.trajectoryId === t.trajectoryId,
        ),
      )
    )
      return false;
    stop = saved;
  }
  const pinned = stop.targets.map((t) => t.id);
  if (
    pinned.length !== ids.length &&
    !(await indexed(home, id, step, pinned, false, ids).catch(() => false))
  )
    return false;
  for (const target of stop.targets) {
    if (!(await pinnedChild(home, id, target, ids.includes(target.id)))) return false;
  }
  const current = await parentExecutor(
    home,
    pending,
    { ...turn, commands: stop.commands },
    stop.trajectory,
    pinned,
  );
  if (
    current?.executor !== executor ||
    (!ids.length && !current.active.length) ||
    !current.active.every((index) => commands.includes(index)) ||
    (await result(dir, pending, "", false)) ||
    closed()
  )
    return false;
  // Match Desktop's per-agent interrupt. Keep the parent asleep and wait
  // for every response before releasing the same-conversation send lock.
  const requests = ids.map((cascadeId) =>
    call("CancelCascadeInvocation", {
      cascadeId,
      killBackgroundTasks: true,
      notifyParent: false,
    }),
  );
  if (current.active.length)
    requests.push(call("CancelCascadeSteps", { cascadeId: id, stepIndices: current.active }));
  const answers = await Promise.allSettled(requests);
  for (const answer of answers) {
    if (answer.status === "rejected") throw answer.reason;
    const value = answer.value;
    if (!value || typeof value !== "object" || Array.isArray(value) || "error" in value)
      throw failure("protocolError");
  }
  return true;
}

export async function backgroundOutcome(home: string, pending: Pending, turn: Turn, raw: string) {
  try {
    const stop = parse(raw);
    if (!stop || turn.plannerStep === undefined) return;
    const tail = turn.plannerStep + turn.reminders.length;
    // A later answer has its own executor check. A pinned stop cannot
    // cancel it and must not suppress its normal Stop.
    if (stop.step < tail) return "superseded";
    if (stop.step !== tail) return;
    const { step, trajectory, executor, targets, commands } = stop;
    const id = pending.conversationId;
    const ids = targets.map((t) => t.id);
    if (!(await indexed(home, id, step, ids, true))) return;
    let cancelled = false;
    for (const target of targets) {
      const state = await pinnedChild(home, id, target, false);
      if (!state) return;
      if (state.reason === 2) cancelled = true;
    }
    const state = await parentExecutor(home, pending, { ...turn, commands }, trajectory, ids, true);
    if (state?.executor === executor)
      return state.cancelled || cancelled ? "cancelled" : "finished";
  } catch {
    return;
  }
}
