import type { ChItem } from "./ch-thread-view.ts";

const RESUME_INSTRUCTION =
  "The user selected Resume for the interrupted task. Continue the unfinished request in this conversation from its last confirmed progress, checking pending operations before retrying them.";

export const EXTERNAL_RESUME_TEXT = `[CodexHost Resume] ${RESUME_INSTRUCTION}`;

const NATIVE_RESUME_MARKER = "codexhost:resume-interrupted-task";

export const NATIVE_RESUME_INPUT = {
  type: "text",
  text: RESUME_INSTRUCTION,
  // A native text element survives history replay without adding a tool result to the model input.
  text_elements: [
    {
      byteRange: { start: 0, end: Buffer.byteLength(RESUME_INSTRUCTION) },
      placeholder: NATIVE_RESUME_MARKER,
    },
  ],
} as const;

export function isNativeResumeMessage(item: ChItem): boolean {
  if (item.type !== "userMessage" || !Array.isArray(item.content) || item.content.length !== 1)
    return false;
  const part = item.content[0];
  return (
    part?.type === "text" &&
    Array.isArray(part.text_elements) &&
    part.text_elements.length === 1 &&
    part.text_elements[0]?.placeholder === NATIVE_RESUME_MARKER
  );
}
