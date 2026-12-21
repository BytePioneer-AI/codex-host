type Step = Record<string, unknown>;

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
export function taskNotification(step: Step, id: string) {
  if (
    step.type !== "SYSTEM_MESSAGE" ||
    step.source !== "SYSTEM" ||
    step.status !== "DONE" ||
    typeof step.content !== "string" ||
    step.content.includes("[codexhost:")
  )
    return false;
  const header = messageHeader(step.content);
  return (
    header?.[2] === "MESSAGE_PRIORITY_HIGH" && /^(\S+)\/task-\d+$/u.exec(header[1]!)?.[1] === id
  );
}
