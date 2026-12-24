import type { DatabaseSync } from "node:sqlite";
import { readStableFiles } from "@codexhost/harness-adapter/session-import";
import { termination, ownsSlice } from "./cancel.js";
import { nativePrompt, systemMessage, userText } from "./native-messages.js";
import { nativeActivity } from "./native-activity.js";
import { metadataFields } from "./desktop-fields.js";
import { withConversation } from "./native-acceptance.js";
import { hasBlockingWork, commandStatus } from "./native-tools.js";
import type { TranscriptTurn } from "./transcript-turn.js";
import { isId, transcriptPath } from "./paths.js";
import { realpath } from "node:fs/promises";
import { relative } from "node:path";
import { promptBody, taskNotice } from "./transcript-step.js";
import { scanTurn, restartError, prompt, type TurnBinding } from "./turn-slice.js";

async function idleTail(home: string, id: string) {
  const activity = await nativeActivity(home, id);
  if (typeof activity !== "object" || !activity.hasOwnership) return;
  const { input, count } = activity;
  if (
    typeof input === "number" &&
    Number.isSafeInteger(input) &&
    input >= 0 &&
    typeof count === "number" &&
    Number.isSafeInteger(count) &&
    count > input
  )
    return { last: count - 1, input };
}

// A task can wake the same input after an idle planner. Every additional
// executor must start immediately after the previous planner at a verified
// task notification. The caller also checks every native message envelope.
function terminalExecutor(
  db: DatabaseSync,
  id: string,
  turn: TranscriptTurn,
  before: number | undefined,
  last: number,
  nextInput?: number,
) {
  const rows = db
    .prepare(
      "SELECT idx, CASE WHEN length(data)<=1048576 THEN data END AS data " +
        "FROM executor_metadata WHERE idx>? ORDER BY idx LIMIT ?",
    )
    .iterate(before ?? -1, turn.notices.size + 2);
  let index = before;
  let end: ReturnType<typeof termination>;
  for (const row of rows) {
    if (
      typeof row.idx !== "number" ||
      !(row.data instanceof Uint8Array) ||
      (index === undefined ? row.idx !== 0 && row.idx !== 1 : row.idx !== index + 1)
    )
      return;
    const next = termination(row.data);
    if (!next || !next.reason) return;
    if (nextInput !== undefined && next.lastStep >= nextInput) {
      if (end?.lastStep === last) return end;
      return;
    }
    if (end) {
      const wake = turn.notices.get(end.lastStep + 1);
      const planner = turn.plannerAt(end.lastStep);
      if (
        (end.reason !== 4 && end.reason !== 8) ||
        !wake ||
        wake === "reminder" ||
        planner === undefined ||
        (taskNotice(wake) &&
          (wake.task >= planner ||
            (wake.task > turn.inputStep &&
              (!turn.ownsCommand(wake.task) ||
                commandStatus(db, id, wake.task) !== (wake.cancelled ? 6 : 3))))) ||
        !db.prepare("SELECT 1 FROM steps WHERE idx=? AND step_type=15 AND status=3").get(planner)
      )
        return;
    }
    if (next.lastStep > last || (end && next.lastStep <= end.lastStep)) return;
    // A planner can reuse its original index. Only a paired wake and
    // a distinct terminal revision can close an executor at the wake itself.
    if (end && next.lastStep === end.lastStep + 1 && turn.plannerAt(next.lastStep) === undefined)
      return;
    index = row.idx;
    end = next;
  }
  return nextInput === undefined && end?.lastStep === last ? end : undefined;
}

function nativeInput(db: DatabaseSync, idx: number, systemMarker?: string) {
  const row = db
    .prepare(
      "SELECT metadata,step_payload FROM steps WHERE idx=? AND step_type=? AND status=3 AND length(metadata)<=1048576 AND length(step_payload)<=1048576",
    )
    .get(idx, systemMarker ? 101 : 14);
  if (
    !(row?.metadata instanceof Uint8Array) ||
    metadataFields(row.metadata, [3])?.get(3) !== (systemMarker ? 5 : 4) ||
    !(row.step_payload instanceof Uint8Array)
  )
    return;
  if (systemMarker) {
    const content = nativePrompt(row.step_payload, systemMarker, true);
    if (content) return promptBody(content, true).trim();
    return;
  }
  return userText(row.step_payload)?.trim();
}

// Recovery checks the same request slice as Stop. Without a Hook, require
// continuous executor coverage, unique prompt identity and an idle root.
export async function missedStop(home: string, pending: TurnBinding) {
  const {
    conversationId: id,
    requestId,
    afterStep,
    afterLines,
    executorBoundary,
    marker,
  } = pending;
  if (
    !isId(id) ||
    !isId(requestId) ||
    marker !== "[codexhost:" + requestId + "]" ||
    afterLines === undefined ||
    (afterStep === -1
      ? afterLines !== 0 || executorBoundary !== undefined
      : !afterLines || executorBoundary === undefined)
  )
    return;
  const file = transcriptPath(home, id);
  if (relative(file, await realpath(file))) return;
  const idle = await idleTail(home, id);
  if (!idle) return;
  return readStableFiles([file], async ([info]) => {
    if (!info?.isFile()) return;
    const log = await scanTurn(home, file, pending, true);
    if (!log?.text || !log.turn.contiguous) return;
    const { turn, inputStep: input, nextInput, plannerStep, message } = log;
    const last = message ? input + 1 : turn.last;
    if (
      nextInput === undefined
        ? idle.input !== input || idle.last !== last
        : idle.input !== nextInput ||
          nextInput !== last + 1 ||
          !log.nextText ||
          idle.last <= nextInput
    )
      return;
    const result = await withConversation(home, id, (db) => {
      db.exec("BEGIN");
      const end = terminalExecutor(db, id, turn, executorBoundary, last, nextInput);
      if (!end || hasBlockingWork(db, id)) return;
      const span = db
        .prepare("SELECT count(*) AS n,max(idx) AS tail FROM steps WHERE idx>=?")
        .get(input);
      if (span?.tail !== idle.last || span.n !== idle.last - input + 1) return;
      const unique = db
        .prepare(
          "SELECT idx FROM steps WHERE step_type IN (14,101) AND instr(step_payload,?)>0 LIMIT 2",
        )
        .all(Buffer.from(marker));
      if (
        unique.length !== 1 ||
        unique[0]?.idx !== input ||
        prompt(nativeInput(db, input, log.systemInput ? marker : undefined) ?? "", marker) !==
          log.text
      )
        return;
      if (nextInput !== undefined) {
        // Both stores must put the same manually entered prompt immediately
        // after the old executor. Never search past a missing or reused input.
        if (
          nativeInput(db, nextInput) !== log.nextText ||
          db.prepare("SELECT 1 FROM steps WHERE idx>? AND step_type=14 LIMIT 1").get(nextInput)
        )
          return;
        const tail = db
          .prepare(
            "SELECT data FROM executor_metadata WHERE length(data)<=1048576 ORDER BY idx DESC LIMIT 1",
          )
          .get();
        const current = tail?.data instanceof Uint8Array && termination(tail.data);
        if (!current || !current.reason || current.lastStep !== idle.last) return;
      }
      if (message) {
        if (end.reason !== 2) return;
        const row = db
          .prepare(
            "SELECT metadata,step_payload FROM steps WHERE idx=? AND step_type=101 AND status=3 AND length(metadata)<=1048576 AND length(step_payload)<=1048576",
          )
          .get(input + 1);
        if (
          !(row?.metadata instanceof Uint8Array) ||
          metadataFields(row.metadata, [3])?.get(3) !== 5 ||
          !(row.step_payload instanceof Uint8Array)
        )
          return;
        const notice = systemMessage(row.step_payload);
        if (
          notice?.system &&
          notice.recipient === id &&
          notice.message &&
          Buffer.from(notice.message).equals(Buffer.from(message))
        )
          return { status: "cancelled", reply: "", restartInputStep: input };
        return;
      }
      if (!ownsSlice(db, pending, { ...log, notices: turn.notices }, last, true)) return;
      if (end.reason === 2) return { status: "cancelled", reply: "" };
      if ((end.reason !== 4 && end.reason !== 8) || plannerStep === undefined) return;
      const failed = !!turn.head && restartError(turn.head) === "planner";
      if (
        !db
          .prepare("SELECT 1 FROM steps WHERE idx=? AND step_type=15 AND status=?")
          .get(plannerStep, failed ? 7 : 3)
      )
        return;
      if (failed) return { status: "failed", reply: "" };
      if (log.reply?.trim()) return { status: "succeeded", reply: log.reply };
    });
    if (!result) return;
    const stillIdle = await idleTail(home, id);
    if (stillIdle?.last === idle.last && stillIdle.input === idle.input) return result;
  });
}
