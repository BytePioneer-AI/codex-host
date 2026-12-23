import { createReadStream } from "node:fs";
import { realpath } from "node:fs/promises";
import { relative } from "node:path";
import { createInterface } from "node:readline";
import type { DatabaseSync } from "node:sqlite";
import { readStableFiles } from "@codexhost/harness-adapter/session-import";
import { termination } from "./cancel.js";
import { confirmedTask, systemMessage } from "./native-messages.js";
import { nativeActivity } from "./native-activity.js";
import { metadataFields } from "./desktop-fields.js";
import { withConversation } from "./native-acceptance.js";
import { hasBlockingWork, commandStatus } from "./native-tools.js";
import { TranscriptTurn } from "./transcript-turn.js";
import { isId, transcriptPath } from "./paths.js";
import { hasMarker, peerHeader, turnInput } from "./transcript-step.js";

type Step = Record<string, unknown>;
type Pending = {
  conversationId: string;
  requestId: string;
  marker: string;
  executorBoundary?: number;
  afterStep: number;
  afterLines?: number;
};

const restart =
  "[Notice] All your subagents and background tasks have been stopped due to server restart.";

function prompt(text: string, marker: string) {
  const raw = text.trim();
  if (hasMarker(raw, marker) && raw.endsWith(marker))
    return raw.slice(0, -marker.length).trim() || undefined;
}

export function restartPrompt(step: Step, marker: string) {
  if (
    step.type !== "USER_INPUT" ||
    step.source !== "USER_EXPLICIT" ||
    step.status !== "DONE" ||
    step.error ||
    typeof step.content !== "string"
  )
    return;
  // The App regenerates ADDITIONAL_METADATA when replaying the same input.
  const wrapped =
    /^<USER_REQUEST>\r?\n?([\s\S]*?)\r?\n?<\/USER_REQUEST>(?=\s*(?:<ADDITIONAL_METADATA>|$))/u.exec(
      step.content,
    );
  return prompt(wrapped?.[1] ?? step.content, marker);
}

export function restartError(step: Step) {
  if (
    typeof step.error !== "string" ||
    !step.error.trim() ||
    (step.content !== undefined && step.content !== "") ||
    (step.tool_calls !== undefined && (!Array.isArray(step.tool_calls) || step.tool_calls.length))
  )
    return;
  if (step.type === "PLANNER_RESPONSE" && step.source === "MODEL" && step.status === "ERROR")
    return "planner";
  if (step.type === "ERROR_MESSAGE" && step.source === "SYSTEM" && step.status === "DONE")
    return "notice";
}

// Without a Hook we require an uninterrupted slice through the executor
// tail. Only a confirmed restart may rewind and repeat the original prompt.
async function terminalSlice(
  home: string,
  id: string,
  file: string,
  afterLines: number,
  input: number,
  marker: string,
  last: number,
) {
  const stream = createReadStream(file, { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let position = 0;
  let text: string | undefined;
  let errors = 0;
  const turn = new TranscriptTurn(id, input);
  let repeated = false;
  let message: string | undefined;
  try {
    for await (const line of lines) {
      if (!line.trim() || ++position <= afterLines) continue;
      const step: Step = JSON.parse(line);
      if (message) return;
      if (!text) {
        if (
          !afterLines &&
          step.step_index === position - 1 &&
          position <= input &&
          step.type === "CHECKPOINT" &&
          step.source === "SYSTEM" &&
          step.status === "DONE"
        )
          continue;
        if (step.step_index !== input || !(text = restartPrompt(step, marker))) return;
      } else if (!repeated) {
        if (errors && step.step_index === input && restartPrompt(step, marker) === text)
          repeated = true;
        else if (
          turn.last === input &&
          step.step_index === input + errors + 1 &&
          restartError(step) === (errors ? "notice" : "planner")
        )
          errors++;
        else {
          if (errors || typeof step.type !== "string" || step.type === "USER_INPUT") return;
          if (step.type === "SYSTEM_MESSAGE") {
            const index = step.step_index;
            const update = turnInput(step, id, marker);
            if (typeof index !== "number" || !Number.isSafeInteger(index)) return;
            if (update === "reminder") {
              turn.reminder(index);
            } else {
              if (typeof update !== "object" || update.task <= input || update.task >= index)
                return;
              turn.wake(index, update);
            }
          } else turn.observe(step);
          if (turn.conflicted) return;
        }
      } else {
        const header = peerHeader(step);
        if (step.step_index !== input + 1 || !header?.includes(" sender=system ")) return;
        const content = String(step.content);
        const wrapped = /<SYSTEM_MESSAGE>\r?\n([\s\S]*?)\r?\n<\/SYSTEM_MESSAGE>/u.exec(content);
        message = (wrapped?.[1] ?? content).trim();
        if (!message.startsWith(header + restart)) return;
      }
    }
    if (!text || !turn.contiguous || (message ? last !== input + 1 : errors || turn.last !== last))
      return;
    const snapshot = await turn.snapshot(home);
    return {
      text,
      message,
      reply: snapshot.reply?.trim() ? snapshot.reply : undefined,
      turn,
      planner: snapshot.plannerStep,
    };
  } finally {
    lines.close();
    stream.destroy();
  }
}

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
    if (end) {
      const wake = turn.notices.get(end.lastStep + 1);
      const planner = turn.plannerAt(end.lastStep);
      if (
        (end.reason !== 4 && end.reason !== 8) ||
        !wake ||
        wake === "reminder" ||
        planner === undefined ||
        wake.task >= planner ||
        !turn.ownsCommand(wake.task) ||
        !db.prepare("SELECT 1 FROM steps WHERE idx=? AND step_type=15 AND status=3").get(planner) ||
        commandStatus(db, id, wake.task) !== (wake.cancelled ? 6 : 3)
      )
        return;
    }
    const next = termination(row.data);
    if (!next || !next.reason || next.lastStep > last || (end && next.lastStep <= end.lastStep + 1))
      return;
    index = row.idx;
    end = next;
  }
  return end?.lastStep === last ? end : undefined;
}

// Recover only the same native invocation. A timeout, a quiet transcript
// or an idle root alone cannot distinguish a result from ongoing work.
export async function missedStop(home: string, pending: Pending) {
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
  if (!idle || (afterStep !== -1 && idle.input !== afterStep + 1)) return;
  const { input, last } = idle;
  return readStableFiles([file], async ([info]) => {
    if (!info?.isFile()) return;
    const log = await terminalSlice(home, id, file, afterLines, input, marker, last);
    if (!log) return;
    const result = await withConversation(home, id, (db) => {
      db.exec("BEGIN");
      const end = terminalExecutor(db, id, log.turn, executorBoundary, last);
      if (!end || hasBlockingWork(db, id)) return;
      const cancelled = end.reason === 2;
      if (!cancelled) {
        if ((end.reason !== 4 && end.reason !== 8) || !log.reply || log.message) return;
        if (
          typeof log.planner !== "number" ||
          !db
            .prepare("SELECT 1 FROM steps WHERE idx=? AND step_type=15 AND status=3")
            .get(log.planner)
        )
          return;
      }
      const span = db
        .prepare("SELECT count(*) AS n,max(idx) AS tail FROM steps WHERE idx>=?")
        .get(input);
      if (span?.tail !== last || span.n !== last - input + 1) return;
      const rows = db
        .prepare(
          "SELECT idx,step_type,status,CASE WHEN length(metadata)<=1048576 THEN metadata END AS metadata, " +
            "CASE WHEN length(step_payload)<=1048576 THEN step_payload END AS payload FROM steps " +
            "WHERE step_type IN (14,101) AND (idx>=? OR instr(step_payload,?)>0) ORDER BY idx LIMIT ?",
        )
        .all(input, Buffer.from(marker), log.turn.notices.size + 3);
      const [user, system] = rows;
      if (
        user?.idx !== input ||
        user.step_type !== 14 ||
        user.status !== 3 ||
        !(user.metadata instanceof Uint8Array) ||
        metadataFields(user.metadata, [3])?.get(3) !== 4 ||
        !(user.payload instanceof Uint8Array)
      )
        return;
      const request = metadataFields(user.payload, [19], true)?.get(19);
      const text = request && metadataFields(request, [2], true)?.get(2);
      if (!text || prompt(Buffer.from(text).toString("utf8"), marker) !== log.text) return;
      if (!log.message) {
        if (rows.length !== log.turn.notices.size + 1) return;
        for (const row of rows.slice(1)) {
          if (
            row.step_type !== 101 ||
            row.status !== 3 ||
            typeof row.idx !== "number" ||
            !(row.metadata instanceof Uint8Array)
          )
            return;
          const expected = log.turn.notices.get(row.idx);
          const source = metadataFields(row.metadata, [3])?.get(3);
          if (expected === "reminder") {
            if (
              source !== 6 ||
              !(typeof row.payload === "string" || row.payload instanceof Uint8Array) ||
              Buffer.from(row.payload).includes("[codexhost:")
            )
              return;
            continue;
          }
          if (!expected || !confirmedTask(db, id, row.idx, expected)) return;
        }
        if (cancelled) return { status: "cancelled", reply: "" };
        return { status: "succeeded", reply: log.reply };
      }
      if (
        rows.length !== 2 ||
        system?.idx !== input + 1 ||
        system.step_type !== 101 ||
        system.status !== 3 ||
        !(system.metadata instanceof Uint8Array) ||
        metadataFields(system.metadata, [3])?.get(3) !== 5 ||
        !(system.payload instanceof Uint8Array)
      )
        return;
      const notice = systemMessage(system.payload);
      if (
        notice?.system &&
        notice.recipient === id &&
        notice.message &&
        Buffer.from(notice.message).equals(Buffer.from(log.message))
      )
        return { status: "cancelled", reply: "", restartInputStep: input };
    });
    if (!result) return;
    const stillIdle = await idleTail(home, id);
    if (stillIdle?.last === last && stillIdle.input === input) return result;
  });
}
