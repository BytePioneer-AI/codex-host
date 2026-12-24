import type { DatabaseSync } from "node:sqlite";
import { metadataFields } from "./desktop-fields.js";
import { matchesInput, taskUpdate, type TaskUpdate } from "./transcript-step.js";

export function systemMessage(payload: Uint8Array) {
  const system = metadataFields(payload, [114], true)?.get(114);
  const fields = system && metadataFields(system, [1, 3, 4], true);
  if (!fields) return;
  const kind = fields.get(3);
  const envelope = fields.get(4);
  const address = envelope && metadataFields(envelope, [2, 3], true);
  const sender = address?.get(3);
  const recipient = address?.get(2);
  return {
    message: fields.get(1),
    prompt: !kind && !envelope,
    system: !kind && !!sender && Buffer.from(sender).equals(Buffer.from("system")),
    sender: sender && Buffer.from(sender).toString("utf8"),
    recipient: recipient && Buffer.from(recipient).toString("utf8"),
    peer: !!kind && Buffer.from(kind).equals(Buffer.from("agent_message")),
    task: !!kind && Buffer.from(kind).equals(Buffer.from("task_notification")),
  };
}

export function userText(payload: Uint8Array) {
  const user = metadataFields(payload, [19], true)?.get(19);
  const text = user && metadataFields(user, [2], true)?.get(2);
  if (text) return Buffer.from(text).toString("utf8");
}

// Legacy stores can keep plain text. Structured steps must contain the
// marker in the prompt itself, never in tool output or adjacent metadata.
export function nativePrompt(payload: unknown, marker: string, system: boolean) {
  if (!(payload instanceof Uint8Array)) return;
  if (system) {
    const event = systemMessage(payload);
    if (!event?.prompt || !event.message) return;
    const content = Buffer.from(event.message).toString("utf8");
    if (matchesInput({ type: "SYSTEM_MESSAGE", source: "SYSTEM", content }, marker)) return content;
    return;
  }
  const raw = Buffer.from(payload).toString("utf8");
  const content = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffd]/u.test(raw)
    ? userText(payload)
    : raw;
  if (matchesInput({ type: "USER_INPUT", source: "USER_EXPLICIT", content }, marker))
    return content;
}

// Match the native event type and the same header as the transcript.
// The visible body can be truncated. Quoted text in other fields is irrelevant.
export function confirmedMessage(db: DatabaseSync, step: number, header: string) {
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
    return;
  const event = systemMessage(row.step_payload);
  if (event?.message && Buffer.from(event.message).indexOf(header) === 0) return event;
}

// A task cancellation ends only that command. Confirm the notification
// envelope, recipient and native command before releasing the placeholder.
export function confirmedTask(db: DatabaseSync, id: string, step: number, expected: TaskUpdate) {
  const notice = confirmedMessage(db, step, "[Message] ");
  if (
    !notice?.task ||
    !notice.message ||
    notice.recipient !== id ||
    notice.sender !== id + "/task-" + expected.task
  )
    return false;
  const update = taskUpdate(
    {
      type: "SYSTEM_MESSAGE",
      source: "SYSTEM",
      status: "DONE",
      content: Buffer.from(notice.message).toString("utf8"),
    },
    id,
  );
  if (
    !update ||
    update.task !== expected.task ||
    update.finished !== expected.finished ||
    update.cancelled !== expected.cancelled ||
    (expected.time !== undefined && expected.time !== update.time)
  )
    return false;
  if (!update.cancelled) return true;
  if (update.task >= step) return false;
  const row = db
    .prepare(
      "SELECT step_payload FROM steps WHERE idx=? AND step_type=132 AND status=6 AND length(step_payload)<=1048576",
    )
    .get(update.task);
  if (!(row?.step_payload instanceof Uint8Array)) return false;
  const payload = metadataFields(row.step_payload, [148], true)?.get(148);
  const sender = payload && metadataFields(payload, [1], true)?.get(1);
  return !!sender && Buffer.from(sender).toString("utf8") === notice.sender;
}
