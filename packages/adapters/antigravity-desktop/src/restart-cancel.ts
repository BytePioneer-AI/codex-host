import { createReadStream } from "node:fs";
import { realpath } from "node:fs/promises";
import { join, relative } from "node:path";
import { createInterface } from "node:readline";
import { readStableFiles } from "@codexhost/harness-adapter/session-import";
import { systemMessage, termination } from "./cancel.js";
import { metadataFields } from "./desktop-fields.js";
import { withConversation } from "./native-acceptance.js";
import { hasBlockingWork } from "./native-tools.js";
import { isId, transcriptPath } from "./paths.js";
import { hasMarker, peerHeader } from "./transcript-step.js";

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

// An ordinary cancellation has a single contiguous slice. Only the exact
// restart sequence may rewind it and append a second copy of the input.
async function cancelledSlice(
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
  let tail = input;
  let repeated = false;
  let message: string | undefined;
  try {
    for await (const line of lines) {
      if (!line.trim() || ++position <= afterLines) continue;
      const step: Step = JSON.parse(line);
      if (message) return;
      if (!text) {
        if (step.step_index !== input || !(text = restartPrompt(step, marker))) return;
      } else if (!repeated) {
        if (errors && step.step_index === input && restartPrompt(step, marker) === text)
          repeated = true;
        else if (
          tail === input &&
          step.step_index === input + errors + 1 &&
          restartError(step) === (errors ? "notice" : "planner")
        )
          errors++;
        else if (
          !errors &&
          step.step_index === tail + 1 &&
          typeof step.type === "string" &&
          step.type !== "USER_INPUT" &&
          step.type !== "SYSTEM_MESSAGE"
        )
          tail++;
        else return;
      } else {
        const header = peerHeader(step);
        if (step.step_index !== input + 1 || !header?.includes(" sender=system ")) return;
        const content = String(step.content);
        const wrapped = /<SYSTEM_MESSAGE>\r?\n([\s\S]*?)\r?\n<\/SYSTEM_MESSAGE>/u.exec(content);
        message = (wrapped?.[1] ?? content).trim();
        if (!message.startsWith(header + restart)) return;
      }
    }
    if (text && (message ? last === input + 1 : !errors && tail === last)) return { text, message };
  } finally {
    lines.close();
    stream.destroy();
  }
}

async function idleTail(home: string, id: string, input: number) {
  const file = join(home, ".gemini", "antigravity", "conversation_summaries.db");
  if (relative(file, await realpath(file))) return;
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = db
      .prepare(
        "SELECT conversation_id,status,not_fully_idle,step_count,killed,parent_conversation_id,last_user_input_step_index " +
          "FROM conversation_summaries WHERE conversation_id=? OR parent_conversation_id=?",
      )
      .all(id, id);
    const root = rows.find((r) => r.conversation_id === id);
    if (
      root &&
      !root.killed &&
      !root.parent_conversation_id &&
      typeof root.step_count === "number" &&
      Number.isSafeInteger(root.step_count) &&
      root.step_count > input &&
      root.last_user_input_step_index === input &&
      rows.every((row) => row.status === "CASCADE_RUN_STATUS_IDLE" && row.not_fully_idle === 0)
    )
      return root.step_count - 1;
  } finally {
    db.close();
  }
}

// An interrupt can terminate an executor without firing a Stop. Require one
// new cancelled executor, a settled native tail and the same explicit prompt.
export async function missedCancellation(
  home: string,
  pending: Pending,
): Promise<{ restartInputStep?: number } | undefined> {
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
    afterStep < 0 ||
    !afterLines ||
    executorBoundary === undefined
  )
    return;
  const file = transcriptPath(home, id);
  if (relative(file, await realpath(file))) return;
  const input = afterStep + 1;
  const last = await idleTail(home, id, input);
  if (last === undefined) return;
  return readStableFiles([file], async ([info]) => {
    if (!info?.isFile()) return;
    const log = await cancelledSlice(file, afterLines, input, marker, last);
    if (!log) return;
    return withConversation(home, id, (db) => {
      db.exec("BEGIN");
      const executions = db
        .prepare(
          "SELECT idx, CASE WHEN length(data)<=1048576 THEN data END AS data FROM executor_metadata WHERE idx>? LIMIT 2",
        )
        .all(executorBoundary);
      const row = executions[0];
      if (
        executions.length !== 1 ||
        row?.idx !== executorBoundary + 1 ||
        !(row.data instanceof Uint8Array)
      )
        return;
      const end = termination(row.data);
      if (end?.reason !== 2 || end.lastStep !== last || hasBlockingWork(db, id)) return;
      const span = db
        .prepare("SELECT count(*) AS n,max(idx) AS tail FROM steps WHERE idx>=?")
        .get(input);
      if (span?.tail !== last || span.n !== last - input + 1) return;
      const rows = db
        .prepare(
          "SELECT idx,step_type,status,CASE WHEN length(metadata)<=1048576 THEN metadata END AS metadata, " +
            "CASE WHEN length(step_payload)<=1048576 THEN step_payload END AS payload FROM steps " +
            "WHERE step_type IN (14,101) AND (idx>=? OR instr(step_payload,?)>0) ORDER BY idx LIMIT 3",
        )
        .all(input, Buffer.from(marker));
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
      if (!log.message) return rows.length === 1 ? {} : undefined;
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
        return { restartInputStep: input };
    });
  });
}
