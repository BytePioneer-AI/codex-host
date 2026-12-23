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

// Only a running generic placeholder can end via a task notification.
// Waiting steps and independent tool steps require their own resolution.
export function pendingStep(step: Step) {
  if (step.status === "WAITING") return "step";
  if (step.status === "RUNNING")
    return step.type === "GENERIC" && step.source === "MODEL" ? "placeholder" : "step";
}

// Source code and command output can quote the prefix. Only a complete
// request ID on its own line establishes a potential input boundary.
export function requestMarkerId(text: string) {
  for (const match of text.matchAll(/^[ \t]*\[codexhost:([a-f0-9-]+)\][ \t]*$/gmu))
    if (isId(match[1])) return match[1];
}

export function hasMarker(text: string, marker: string) {
  return (
    text.split("[codexhost:").length === 2 &&
    text.split(/\r?\n/u).some((line) => line.trim() === marker)
  );
}

// Only the start of a native system body can contain a message envelope.
// A prompt may paste the exact same line as an example further down.
function messageHeader(text: string) {
  const body = text.startsWith("The following is a <SYSTEM_MESSAGE>")
    ? (text.split(/\r?\n<SYSTEM_MESSAGE>\r?\n/u, 2)[1] ?? text)
    : text.replace(/^<SYSTEM_MESSAGE>\r?\n?/u, "");
  return /^\[Message\] (?:timestamp=\S+ )?sender=(\S+) (?:priority=(\S+) )?content=/u.exec(body);
}

export function matchesInput(step: Step, marker: string) {
  return (
    ((step.type === "USER_INPUT" && step.source === "USER_EXPLICIT") ||
      (step.type === "SYSTEM_MESSAGE" && step.source === "SYSTEM")) &&
    typeof step.content === "string" &&
    (step.type !== "SYSTEM_MESSAGE" || !messageHeader(step.content)) &&
    hasMarker(step.content, marker)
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
  if (matchesInput(step, marker) && typeof step.content === "string") {
    const lines = step.content.split(/\r?\n/u).map((line) => line.trim());
    const next = lines.slice(lines.indexOf(marker) + 1).find(Boolean);
    return !next ||
      next === (step.type === "SYSTEM_MESSAGE" ? "</SYSTEM_MESSAGE>" : "</USER_REQUEST>")
      ? "request"
      : "boundary";
  }
  return taskUpdate(step, id) ?? "boundary";
}

export type TaskUpdate = { task: number; finished: boolean; cancelled: boolean };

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
  return { task, finished, cancelled };
}
