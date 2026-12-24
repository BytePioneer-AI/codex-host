import type { DatabaseSync } from "node:sqlite";
import { dataRoot, isId } from "./paths.js";
import { nativeActivity, transcriptOnly } from "./native-activity.js";
import { metadataFields } from "./desktop-fields.js";
import { hasBlockingWork, legacyTaskFinish, spawnedHere, confirmedDaemon } from "./native-tools.js";
import { call } from "./pipe.js";
import { withConversation } from "./native-acceptance.js";
import { turnInput, taskNotice, type TurnNotice } from "./transcript-step.js";
import { confirmedMessage, confirmedTask, nativePrompt, systemMessage } from "./native-messages.js";

// Older schemas can expose status without the metadata needed to
// distinguish a detached daemon from an ordinary running command.
function blocksTurn(db: DatabaseSync, id: string, range?: readonly [number, number]) {
  const columns = new Set(
    db
      .prepare("PRAGMA table_info(steps)")
      .all()
      .map((c) => c.name),
  );
  if (!columns.has("status")) return false;
  if (columns.has("metadata")) return hasBlockingWork(db, id, range ? { range } : {});
  const filter = range ? " AND idx>=? AND idx<?" : "";
  return !!db
    .prepare(
      "SELECT 1 FROM steps WHERE (status IS NULL OR status NOT IN (3,6,7))" + filter + " LIMIT 1",
    )
    .get(...(range ?? []));
}

export function executorBoundary(home: string, conversationId: string) {
  return withConversation(home, conversationId, (db) => {
    db.exec("BEGIN");
    if (blocksTurn(db, conversationId)) return;
    const row = db
      .prepare(
        "SELECT idx, data IS NULL AS legacy,CASE WHEN length(data)<=1048576 THEN data END AS data FROM executor_metadata ORDER BY idx DESC LIMIT 1",
      )
      .get();
    if (!row) return -1;
    const index = row.idx;
    if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) return;
    // A new executor can appear before both the transcript and the summary.
    // Older installations persisted only its index.
    if (!row.legacy) {
      if (!(row.data instanceof Uint8Array)) return;
      const end = termination(row.data);
      if (!end?.reason) return;
      const tail = db.prepare("SELECT max(idx) AS last FROM steps").get()?.last;
      if (typeof tail === "number" && tail > end.lastStep) return;
    }
    return index;
  });
}

export function termination(data: Uint8Array) {
  const fields = metadataFields(data, [1, 3]);
  const reason = fields?.get(1);
  const lastStep = fields?.get(3);
  if (lastStep !== undefined) return { reason, lastStep };
}

function confirmedPeer(db: DatabaseSync, id: string, step: number, header: string) {
  const event = confirmedMessage(db, step, header);
  if (!event?.peer) return false;
  // Legacy agent messages have a header but no address. Never accept
  // a partial address or a message addressed to a different conversation.
  if (!event.sender && !event.recipient) {
    // A named child could be resuming this turn. A bare UUID is not
    // sufficient evidence that it started a separate conversation.
    const sender = / sender=(\S+) /u.exec(header)?.[1];
    return !!sender && sender !== "system" && !isId(sender);
  }
  return (
    event.recipient === id &&
    !!event.sender &&
    event.sender !== id &&
    header.includes(" sender=" + event.sender + " ")
  );
}

export function continuation(
  db: DatabaseSync,
  id: string,
  input: number,
  step: number,
  header: string,
) {
  const event = confirmedMessage(db, step, header);
  if (!event || (event.recipient !== undefined && event.recipient !== id)) return;
  if (event.system && header.includes(" sender=system ")) return "system" as const;
  if (
    event.peer &&
    event.recipient === id &&
    isId(event.sender) &&
    event.sender !== id &&
    header.includes(" sender=" + event.sender + " ") &&
    spawnedHere(db, input, step, event.sender)
  )
    return "child" as const;
}

export function continuationNotice(
  home: string,
  id: string,
  input: number,
  step: number,
  header: string,
) {
  return withConversation(home, id, (db) => {
    db.exec("BEGIN");
    const kind = continuation(db, id, input, step, header);
    if (kind) return { kind, header };
  });
}

export function boundTrajectory(home: string, id: string, requestId: string) {
  return withConversation(home, id, (db) => {
    db.exec("BEGIN");
    const row = db
      .prepare(
        "SELECT trajectory_id,data,(SELECT max(idx) FROM steps) AS tail, " +
          "(SELECT max(idx) FROM steps WHERE step_type=14) AS lastInput, " +
          "(SELECT max(idx) FROM steps WHERE step_type IN (14,101) AND instr(step_payload,?)>0) AS input, " +
          "(SELECT CASE WHEN length(data)<=1048576 THEN data END FROM executor_metadata ORDER BY idx DESC LIMIT 1) AS executor " +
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
      hasBlockingWork(db, id)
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

export type InputSlice = {
  inputStep: number;
  notices: ReadonlyMap<number, TurnNotice>;
  systemInput: boolean;
  ignoredPeers?: ReadonlySet<string>;
};

// Stop and interrupt must both see the native inputs ahead of the transcript.
// An executor may end before a later input, so only check through its own tail.
export function ownsSlice(
  db: DatabaseSync,
  { conversationId, marker }: { conversationId: string; marker: string },
  { inputStep, notices, systemInput, ignoredPeers }: InputSlice,
  through: number,
  strict = false,
) {
  const rows = db
    .prepare(
      "SELECT idx, step_type, CASE WHEN length(step_payload) <= 1048576 THEN step_payload END AS payload " +
        "FROM steps WHERE idx BETWEEN ? AND ? AND step_type IN (14,101) AND (idx > ? OR instr(step_payload, ?) > 0)",
    )
    .iterate(inputStep, through, inputStep, Buffer.from(marker));
  let found = false;
  let matched = 0;
  for (const row of rows) {
    if (row.idx === inputStep) {
      if (found || row.step_type !== (systemInput ? 101 : 14)) return false;
      if (!nativePrompt(row.payload, marker, systemInput)) return false;
      found = true;
      continue;
    }
    if (row.step_type === 14 || typeof row.idx !== "number") return false;
    const notice = notices.get(row.idx);
    if (notice === "reminder") {
      if (!confirmedReminders(db, row.idx - 1, [row.idx])) return false;
      matched++;
      continue;
    }
    if (notice && !taskNotice(notice)) {
      if (continuation(db, conversationId, inputStep, row.idx, notice.header) !== notice.kind)
        return false;
      matched++;
      continue;
    }
    if (notice) {
      if (
        notice.task <= inputStep &&
        (!notice.cancelled || !confirmedDaemon(db, conversationId, notice.task))
      )
        return false;
      if (
        !confirmedTask(db, conversationId, row.idx, notice) &&
        !(
          !strict &&
          notice.finished &&
          !notice.cancelled &&
          notice.task > inputStep &&
          legacyTaskFinish(db, notice.task, row.idx)
        )
      )
        return false;
      matched++;
      continue;
    }
    if (strict || !(row.payload instanceof Uint8Array)) return false;
    if (Buffer.from(row.payload).includes("[codexhost:")) {
      // A task result can quote source code before its log entry arrives.
      const event = confirmedMessage(db, row.idx, "[Message] ");
      if (!event?.task || event.recipient !== conversationId || !event.message) return false;
      const content = Buffer.from(event.message).toString("utf8");
      const update = turnInput(
        { type: "SYSTEM_MESSAGE", source: "SYSTEM", status: "DONE", content },
        conversationId,
        marker,
      );
      if (typeof update !== "object" || event.sender !== conversationId + "/task-" + update.task)
        return false;
      continue;
    }
    const event = systemMessage(row.payload);
    if (!event) return false;
    if (event.peer && !ignoredPeers?.has(event.sender ?? "")) return false;
  }
  return found && matched === notices.size;
}

// The Hub accepts only a conversation id. Check ownership and termination in
// one snapshot as close to dispatch as possible, even if Stop has not arrived.
export async function latestInput(
  home: string,
  pending: { conversationId: string; marker: string; executorBoundary?: number },
  turn: InputSlice,
): Promise<false | { trajectoryId: string | undefined }> {
  const { inputStep } = turn;
  if (!Number.isSafeInteger(inputStep) || inputStep < 0) return false;
  const { conversationId } = pending;
  if (pending.executorBoundary === undefined && (await transcriptOnly(home, conversationId)))
    return { trajectoryId: undefined };
  const activity = await nativeActivity(home, conversationId, "control").catch(
    () => "blocked" as const,
  );
  if (
    activity === "blocked" ||
    (typeof activity === "object" && activity.input != null && activity.input !== inputStep)
  )
    return false;
  const matched = await withConversation(home, conversationId, (db) => {
    db.exec("BEGIN");
    if (!ownsSlice(db, pending, turn, Number.MAX_SAFE_INTEGER)) return;
    const row = db
      .prepare(
        "SELECT CASE WHEN length(data) <= 1048576 THEN data END AS data " +
          "FROM executor_metadata WHERE idx > ? ORDER BY idx DESC LIMIT 1",
      )
      .get(pending.executorBoundary ?? -1);
    if (row) {
      if (!(row.data instanceof Uint8Array)) return;
      const end = termination(row.data);
      if (!end || end.reason || end.lastStep < inputStep) return;
    }
    const owner = db.prepare("SELECT * FROM trajectory_meta LIMIT 1").get();
    if (!owner || ("trajectory_id" in owner && !isId(owner.trajectory_id))) return;
    return { trajectoryId: isId(owner.trajectory_id) ? owner.trajectory_id : undefined };
  });
  return matched || false;
}

async function idleAt(
  home: string,
  id: string,
  input: number,
  step: number | undefined,
  cancelled: boolean,
) {
  const activity = await nativeActivity(home, id);
  // Older profiles lack an activity index. A cancellation can still be
  // confirmed by the exact executor, its input and the absence of active tools.
  if (cancelled && activity === "unindexed") return true;
  if (step === undefined) return false;
  if (activity === "missing") {
    // A fullyIdle Stop still needs a current independent idle check.
    const status = (await call(dataRoot(home), "/idle", { conversationId: id, step })) as {
      idle?: boolean;
    };
    return status?.idle === true;
  }
  return (
    typeof activity === "object" &&
    (activity.input === undefined || activity.input === null || activity.input === input) &&
    (cancelled || activity.count === step + 1)
  );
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
        confirmedPeer(db, id, step, header)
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
  turn: InputSlice & {
    nextInput?: number;
    peer?: string | undefined;
    plannerStep: number | undefined;
    reminders: number[];
    terminal: unknown;
    last: number;
    ignoredPeers?: ReadonlySet<string>;
  },
  reason: "cancelled" | "normal" | "failed",
): Promise<boolean> {
  const { conversationId } = pending;
  const { inputStep, nextInput, plannerStep, peer } = turn;
  const first = pending.afterStep === -1 && !pending.afterLines;
  const before = pending.executorBoundary ?? (first ? -1 : undefined);
  const tail = turn.last;
  if (!Number.isSafeInteger(inputStep) || inputStep < 0) return false;
  if (nextInput !== undefined && (!Number.isSafeInteger(nextInput) || nextInput <= inputStep))
    return false;
  if (reason === "normal" && plannerStep === undefined) return false;
  if (before === undefined)
    return reason === "normal" && nextInput === undefined && transcriptOnly(home, conversationId);
  const confirmed = await withConversation(home, conversationId, (db) => {
    db.exec("BEGIN");
    if (
      blocksTurn(db, conversationId, nextInput === undefined ? undefined : [inputStep, nextInput])
    )
      return false;
    // Desktop stores numeric step types: USER_INPUT (14), SYSTEM_MESSAGE
    // (101), PLANNER_RESPONSE (15). The database can lead the visible log.
    const rows = db
      .prepare(
        "SELECT CASE WHEN length(data) <= 1048576 THEN data END AS data, " +
          "(SELECT max(idx) FROM steps) AS lastStep, " +
          "(SELECT min(idx) FROM steps WHERE idx > ? AND step_type = 14) AS nextUser, " +
          "(SELECT status FROM steps WHERE idx = ? AND step_type = 15) AS plannerStatus " +
          "FROM executor_metadata WHERE idx > ? ORDER BY idx DESC",
      )
      .iterate(inputStep, plannerStep ?? null, before);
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
      // Align both stores before accepting any outcome, including a cancel.
      // A newer input in only one store can still be a replay or a rewrite.
      if (
        nextInput === undefined
          ? row.nextUser !== null || end.lastStep !== row.lastStep
          : boundary !== nextInput || end.lastStep !== nextInput - 1
      )
        return false;
      if (!ownsSlice(db, pending, turn, end.lastStep)) return false;
      if (reason === "cancelled")
        return end.reason === 2 && tail !== undefined && tail <= end.lastStep;
      if (reason === "failed") {
        // An earlier failure can be followed by a replay of the same input.
        // A normal executor can only report failure at a failed planner.
        const normal = end.reason === 4 || end.reason === 8;
        return (
          !!end.reason &&
          end.reason !== 2 &&
          (!normal || (turn.terminal === "ERROR" && row.plannerStatus === 7)) &&
          end.lastStep === tail
        );
      }
      // NO_TOOL_CALL or TERMINAL_STEP_TYPE with the same planner DONE (3) or ERROR (7).
      // A subsequent input in both stores closes the slice even if the App
      // is now busy on that newer turn. Never skip past intervening work.
      return (
        row.plannerStatus === (turn.terminal === "ERROR" ? 7 : 3) &&
        (end.reason === 4 || end.reason === 8) &&
        end.lastStep === tail &&
        (!peer ||
          (nextInput !== undefined &&
            (row.nextUser === null ||
              (typeof row.nextUser === "number" && row.nextUser > nextInput)) &&
            confirmedPeer(db, conversationId, nextInput, peer))) &&
        plannerStep !== undefined &&
        // A reused planner can finish logically after a notification that
        // occupies a higher step. Every trailing index must be accounted for.
        tail - plannerStep === [...turn.notices.keys()].filter((i) => i > plannerStep).length
      );
    }
    return false;
  });
  if (!confirmed) return false;
  if (nextInput !== undefined) return true;
  return idleAt(home, conversationId, inputStep, tail, reason === "cancelled").catch(() => false);
}
