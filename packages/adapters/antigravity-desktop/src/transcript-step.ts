import { isId } from "./paths.js";

type Step = Record<string, unknown>;

export function noTools(step: Step) {
  return (
    step.tool_calls === undefined || (Array.isArray(step.tool_calls) && !step.tool_calls.length)
  );
}

export function sameStepRevision(previous: Step, step: Step) {
  return (
    step.type === previous.type &&
    step.source === previous.source &&
    step.step_index === previous.step_index &&
    typeof step.created_at === "string" &&
    step.created_at === previous.created_at &&
    Number.isFinite(Date.parse(step.created_at)) &&
    step.model === previous.model
  );
}

export function finalPlanner(step: Step) {
  return (
    step.type === "PLANNER_RESPONSE" &&
    step.source === "MODEL" &&
    step.status === "DONE" &&
    !step.error &&
    noTools(step)
  );
}

// Keep only the fields used to identify and display public text. Private
// reasoning, attachments and tool arguments must not enter the reply index.
export function visibleStep<T extends Step>(step: T) {
  const {
    type,
    source,
    status,
    model,
    created_at,
    step_index,
    input_tokens,
    output_tokens,
    cache_read_tokens,
    truncated_fields,
  } = step;
  return {
    type,
    source,
    status,
    model,
    created_at,
    step_index,
    input_tokens,
    output_tokens,
    cache_read_tokens,
    truncated_fields,
    content: step.content as T["content"],
    ...(step.error ? { error: true } : {}),
  };
}

export function clipped(step: Step) {
  return Array.isArray(step.truncated_fields) && step.truncated_fields.includes("content");
}

// A shortened replay and an extended final must agree on this entire
// identity. Different invocations can reuse the same planner index.
export function extendsAnswer(prefix: Step, full: Step) {
  return (
    sameStepRevision(prefix, full) &&
    finalPlanner(prefix) &&
    finalPlanner(full) &&
    prefix.input_tokens === full.input_tokens &&
    prefix.cache_read_tokens === full.cache_read_tokens &&
    Number.isSafeInteger(prefix.output_tokens) &&
    Number(prefix.output_tokens) >= 0 &&
    Number.isSafeInteger(full.output_tokens) &&
    Number(full.output_tokens) > Number(prefix.output_tokens) &&
    !clipped(prefix) &&
    !clipped(full) &&
    typeof prefix.content === "string" &&
    !!prefix.content.trim() &&
    typeof full.content === "string" &&
    full.content.startsWith(prefix.content)
  );
}

// Only a running generic placeholder can end via a task notification.
// Waiting steps and independent tool steps require their own resolution.
export function pendingStep(step: Step) {
  if (step.status === "WAITING") return "step";
  if (step.status === "RUNNING")
    return step.type === "GENERIC" && step.source === "MODEL" ? "placeholder" : "step";
}

// Source code and command output can quote the prefix. Only a complete
// request ID on its own line establishes a potential input boundary.
// Check complete request IDs only at line boundaries.
export function requestMarkerId(text: string) {
  for (const match of text.matchAll(/^[ \t]*\[codexhost:([a-f0-9-]+)\][ \t]*$/gmu))
    if (isId(match[1])) return match[1];
}

// Only transcript records have an outer wrapper. Native prompt fields already
// contain the user's original text, which may itself be a complete transcript.
const systemStart =
  /^(?:The following is a <SYSTEM_MESSAGE>[^\n]*\n(?:[ \t]*\r?\n)*)?<SYSTEM_MESSAGE>(?:\r?\n)?/u;
const userStart = /^<USER_REQUEST>(?:\r?\n)?/u;
const manualStart = /^(?:[^<>\n]*\n)+<USER_REQUEST>\r?\n/u;

function beforeSpace(text: string, end: number) {
  while (end && /\s/u.test(text[end - 1]!)) end--;
  return end;
}

// Read only the trailing fields, from right to left. Their values can quote
// whole transcripts. The prompt itself may contain any number of unpaired tags.
function promptEnd(text: string, start: number, closing: string) {
  let end = beforeSpace(text, text.length);
  let depth = 0;
  let boundary = -1;
  while (end > start) {
    if (!depth && text.endsWith(closing, end)) return end;
    const tag = text.lastIndexOf("<", end - 1);
    if (tag < start) break;
    if (
      text.startsWith("</ADDITIONAL_METADATA>", tag) ||
      text.startsWith("</USER_SETTINGS_CHANGE>", tag)
    ) {
      if (!depth && text.indexOf(">", tag) + 1 !== end) return -1;
      depth++;
    } else if (!depth) return -1;
    else if (
      text.startsWith("<ADDITIONAL_METADATA>", tag) ||
      text.startsWith("<USER_SETTINGS_CHANGE>", tag)
    ) {
      depth--;
      // Fallback for a literal closing tag in a metadata value.
      if (depth && text.endsWith(closing, beforeSpace(text, tag)))
        boundary = beforeSpace(text, tag);
    }
    end = beforeSpace(text, tag);
  }
  return boundary;
}

function unfinishedFields(fields: string) {
  if (!/^\s*<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>/u.test(fields)) return false;
  let depth = 0;
  for (const [, slash] of fields.matchAll(/<(\/?)(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>/gu))
    depth = slash ? Math.max(depth - 1, 0) : depth + 1;
  return depth > 0;
}

export function promptBody(text: string, system: boolean) {
  const opening =
    text.match(system ? systemStart : userStart) ??
    (!system && !text.includes("[codexhost:") ? text.match(manualStart) : null);
  if (!opening) return text;
  const start = opening[0].length;
  const close = system ? "</SYSTEM_MESSAGE>" : "</USER_REQUEST>";
  const end = promptEnd(text, start, close) - close.length;
  if (end < start) {
    // Raw input can itself be a complete example followed by the real marker.
    // A marker inside a still-open trailer is not a prompt.
    const tail = text.lastIndexOf(close);
    if (tail >= start && unfinishedFields(text.slice(tail + close.length))) return "";
    return text;
  }
  // A single inline tag pair without a marker may just be manual App text.
  if (!opening[0].endsWith("\n") && !text.includes("[codexhost:") && !system) return text;
  const body = text.slice(start, end);
  return body.endsWith("\n") ? body.slice(0, body.endsWith("\r\n") ? -2 : -1) : body;
}
// Check native message headers only at the start of the decoded body.
function envelope(body: string) {
  return /^\[Message\] (?:timestamp=\S+ )?sender=(\S+) (?:priority=(\S+) )?content=/u.exec(body);
}
function messageHeader(text: string) {
  return envelope(promptBody(text, true));
}

// SQLite stores raw prompt text. Decode a transcript wrapper exactly once,
// then check the same final line in both representations and Stop callbacks.
export function markedPrompt(body: string, system: boolean, expected?: string) {
  const marker = body.indexOf("[codexhost:");
  if (marker === -1 || marker !== body.lastIndexOf("[codexhost:") || (system && envelope(body)))
    return;
  const match = body.match(/(?:^|(?:\r?\n){1,2})[ \t]*\[codexhost:([a-f0-9-]+)\]\s*$/u);
  if (
    match &&
    isId(match[1]) &&
    (expected === undefined || expected === "[codexhost:" + match[1] + "]")
  )
    return { requestId: match[1], text: body.slice(0, match.index) };
}

export function inputPrompt(step: Step, marker?: string) {
  const system = step.type === "SYSTEM_MESSAGE" && step.source === "SYSTEM";
  if (
    (!system && (step.type !== "USER_INPUT" || step.source !== "USER_EXPLICIT")) ||
    typeof step.content !== "string" ||
    !step.content.includes(marker ?? "[codexhost:")
  )
    return;
  return markedPrompt(promptBody(step.content, system), system, marker);
}

export function matchesInput(step: Step, marker: string) {
  return !!inputPrompt(step, marker);
}

// Desktop may normalize line endings and trim whitespace around the prompt.
export function samePrompt(native: string | undefined, logged: string) {
  return (
    native !== undefined &&
    native.trim().replaceAll("\r\n", "\n") === logged.trim().replaceAll("\r\n", "\n")
  );
}

// Desktop marks injected Hook reminders as SDK steps. They can precede
// the model call or follow the answer, and supply no terminal evidence.
export function sdkReminder(step: Step) {
  return (
    step.type === "SYSTEM_MESSAGE" &&
    step.source === "SYSTEM_SDK" &&
    step.status === "DONE" &&
    !step.error &&
    (step.content === undefined ||
      (typeof step.content === "string" && !step.content.includes("[codexhost:")))
  );
}

// A peer can wake this conversation or join a running invocation. Only a
// matching native agent_message and executor boundary can distinguish them.
export function peerHeader(step: Step) {
  if (
    step.type !== "SYSTEM_MESSAGE" ||
    step.source !== "SYSTEM" ||
    step.status !== "DONE" ||
    step.error ||
    typeof step.content !== "string" ||
    step.content.includes("[codexhost:")
  )
    return;
  const header = messageHeader(step.content);
  if (header && !/\/task-\d+$/u.test(header[1]!)) return header[0];
}

// Background tasks send system notifications between the prompt and Stop.
// Only a task belonging to this same conversation can continue its request.
function taskHeader(step: Step, id: string) {
  if (
    step.type !== "SYSTEM_MESSAGE" ||
    step.source !== "SYSTEM" ||
    step.status !== "DONE" ||
    typeof step.content !== "string"
  )
    return;
  const header = messageHeader(step.content);
  if (!header || /^(\S+)\/task-\d+$/u.exec(header[1]!)?.[1] !== id || requestMarkerId(step.content))
    return;
  if (header[2] === "MESSAGE_PRIORITY_HIGH") return header;
  // Desktop reports a cancelled background command at LOW priority.
  // Other low-priority messages cannot extend the current request.
  if (
    header[2] === "MESSAGE_PRIORITY_LOW" &&
    header.input
      .slice(header[0].length)
      .startsWith(`Task id "${header[1]}" was canceled with result:`)
  )
    return header;
}

export function taskNotification(step: Step, id: string) {
  return !!taskHeader(step, id);
}

export function backgroundTask(step: Step, id: string) {
  return (
    step.type === "GENERIC" &&
    step.source === "MODEL" &&
    step.status === "RUNNING" &&
    typeof step.content === "string" &&
    step.content
      .split(/\r?\n/u)
      .includes(
        "Tool is running as a background task with task id: " + id + "/task-" + step.step_index,
      )
  );
}

// Live progress and Stop must agree about which input owns this step.
// A task's output can quote prompts and completion text, so match the envelope first.
export function turnInput(step: Step, id: string, marker: string) {
  if (step.type !== "SYSTEM_MESSAGE" && step.type !== "USER_INPUT") return;
  if (sdkReminder(step)) return "reminder";
  if (matchesInput(step, marker)) return "request";
  return taskUpdate(step, id) ?? "boundary";
}

export type TaskUpdate = { task: number; finished: boolean; cancelled: boolean; time?: number };
export type Continuation = { kind: "child" | "system"; header: string };
export type TurnNotice = "reminder" | TaskUpdate | Continuation | undefined;

export function taskNotice(notice: TurnNotice): notice is TaskUpdate {
  return typeof notice === "object" && "task" in notice;
}

export function taskUpdate(step: Step, id: string): TaskUpdate | undefined {
  const header = taskHeader(step, id);
  if (!header || step.error) return;
  const timestamp = /^\[Message\] timestamp=(\S+) /u.exec(header[0])?.[1];
  if (!timestamp || !Number.isFinite(Date.parse(timestamp))) return;
  const sender = header[1]!;
  const task = Number(sender.slice(id.length + "/task-".length));
  if (!Number.isSafeInteger(task)) return;
  const body = header.input.slice(header[0].length);
  const cancelled = header[2] === "MESSAGE_PRIORITY_LOW";
  const finished = cancelled || body.startsWith(`Task id "${sender}" finished with result:`);
  if (!finished && !body.startsWith("Background command is still running after ")) return;
  return { task, finished, cancelled, time: Date.parse(timestamp) };
}
