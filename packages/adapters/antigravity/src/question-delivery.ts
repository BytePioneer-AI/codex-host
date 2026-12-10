import type { HarnessError } from "@codexhost/harness-adapter";

import type { AntigravityAcpEvent } from "./acp-types.js";

/**
 * `agy acp` reports `ask_question` as `pending` and then sends `elicitation/create` right away.
 * Some releases (observed with 1.5.27) never send the form, leaving the prompt blocked forever.
 */
export const ANTIGRAVITY_QUESTION_DELIVERY_TIMEOUT_MS = 15_000;

type ToolEvent = Extract<AntigravityAcpEvent, { type: "tool.call" | "tool.update" }>;

/** Watches the `ask_question` tools of one foreground prompt for a form that never arrives. */
export class AntigravityQuestionDeliveryWatch {
  readonly #questionToolCallIds = new Set<string>();
  readonly #delivered = new Set<string>();
  readonly #timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly timeoutMs: number,
    private readonly onMissing: (toolCallId: string) => void,
  ) {}

  observe(event: ToolEvent): void {
    const { toolCallId } = event;
    if (event.name === "ask_question") this.#questionToolCallIds.add(toolCallId);
    if (!this.#questionToolCallIds.has(toolCallId)) return;
    if (event.status === "completed" || event.status === "failed") {
      this.delivered(toolCallId);
      return;
    }
    if (event.status !== "pending" || this.#delivered.has(toolCallId)) return;
    if (this.#timers.has(toolCallId)) return;
    const timer = setTimeout(() => {
      this.#timers.delete(toolCallId);
      this.onMissing(toolCallId);
    }, this.timeoutMs);
    timer.unref?.();
    this.#timers.set(toolCallId, timer);
  }

  delivered(toolCallId: string): void {
    this.#delivered.add(toolCallId);
    clearTimeout(this.#timers.get(toolCallId));
    this.#timers.delete(toolCallId);
  }

  stop(): void {
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
  }
}

export function questionDeliveryError(rawInput: unknown, timeoutMs: number): HarnessError {
  const questions = questionTexts(rawInput);
  return {
    code: "nativeFailure",
    message:
      `Antigravity did not send the ask_question form within ${Math.round(timeoutMs / 1000)}s, ` +
      "so the blocked prompt was stopped. Answer in chat to continue" +
      (questions.length ? `: ${questions.join(" / ")}` : "."),
    retryable: false,
  };
}

function questionTexts(rawInput: unknown): string[] {
  const list =
    rawInput && typeof rawInput === "object" && "questions" in rawInput
      ? (rawInput as { questions: unknown }).questions
      : rawInput;
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry: unknown) => {
    const question =
      entry && typeof entry === "object" && "question" in entry
        ? (entry as { question: unknown }).question
        : undefined;
    return typeof question === "string" && question.trim() ? [question.trim()] : [];
  });
}
