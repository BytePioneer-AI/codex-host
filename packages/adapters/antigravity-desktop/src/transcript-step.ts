type Step = Record<string, unknown>;

export function hasMarker(text: string, marker: string) {
  return (
    text.split("[codexhost:").length === 2 &&
    text.split(/\r?\n/u).some((line) => line.trim() === marker)
  );
}

export function matchesInput(step: Step, marker: string) {
  return (
    ((step.type === "USER_INPUT" && step.source === "USER_EXPLICIT") ||
      (step.type === "SYSTEM_MESSAGE" && step.source === "SYSTEM")) &&
    typeof step.content === "string" &&
    // A native message envelope can quote another request. An ordinary
    // "[Message]" line inside a system prompt is still user text.
    (step.type !== "SYSTEM_MESSAGE" ||
      !/(?:^|\n)\[Message\] timestamp=\S+ sender=\S+ /u.test(step.content)) &&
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
  const message =
    /(?:^|<SYSTEM_MESSAGE>\r?\n)\[Message\] timestamp=\S+ sender=(\S+)\/task-\d+ priority=MESSAGE_PRIORITY_HIGH content=/u.exec(
      step.content,
    );
  return message?.[1] === id;
}
