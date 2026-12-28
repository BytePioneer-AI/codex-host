import type { KeyboardEvent } from "react";
import type {
  AskUserQuestionAnswerItem,
  AskUserQuestionItem,
} from "@deepseek-ai/dsh-user-questions/types";
import type { QuestionAnswer, QuestionCardSnapshot } from "./contract/slots.ts";
import type { QuestionDraftAnswer, QuestionDraftProgress } from "./draft-store.ts";

/**
 * Displayed feedback: validation feedback is stored as a dictionary KEY and
 * translated at render, so already-shown feedback follows a locale switch;
 * runtime failure messages (finished strings from the wire) pass through
 * verbatim.
 */
export type QuestionFeedback =
  | {
      readonly key:
        | "error.incomplete"
        | "error.unanswered"
        | "error.unavailable"
        | "error.resubmit"
        | "status.sent";
    }
  | { readonly text: string };

/** A removed card can remain mounted briefly until its seat or slot updates. */
export const REMOVED_CARD: QuestionCardSnapshot = {
  state: "open",
  waitState: "counting",
  countdown: undefined,
  channel: "none",
  submitting: false,
  closed: true,
};

/**
 * Split the conventional recommendation suffix without changing the answer value.
 * @param label - Original option label returned if selected.
 * @returns Display label plus recommendation state.
 */
export function parseRecommendedLabel(label: string): { label: string; recommended: boolean } {
  const suffix = /\s*(?:\((?:recommended|推荐)\)|（(?:recommended|推荐)）)\s*$/i;
  return suffix.test(label)
    ? { label: label.replace(suffix, ""), recommended: true }
    : { label, recommended: false };
}

/** Only a marked first choice is an implicit draft; the user still submits it. */
export function recommendedFirstOption(question: AskUserQuestionItem): string | undefined {
  const label = question.options?.[0]?.label;
  return label !== undefined && parseRecommendedLabel(label).recommended ? label : undefined;
}

/** Build initial drafts for a question batch, pre-selecting marked first choices. */
export function buildInitialDrafts(
  questions: readonly AskUserQuestionItem[],
  review?: readonly AskUserQuestionAnswerItem[],
): QuestionDraftAnswer[] {
  const recorded = new Map((review ?? []).map((answer) => [answer.id, answer]));
  return questions.map((item) => {
    const answer = recorded.get(item.id);
    const custom = answer?.custom ?? "";
    const recommended = review === undefined ? recommendedFirstOption(item) : undefined;
    return {
      selected:
        answer === undefined && recommended !== undefined
          ? [recommended]
          : [...(answer?.selected ?? [])],
      custom,
      skipped: answer !== undefined && answer.selected.length === 0 && custom === "",
    };
  });
}

/** Accept persisted progress only when it still describes this question batch. */
export function isQuestionDraftProgress(
  value: unknown,
  questionCount: number,
): value is QuestionDraftProgress {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const progress = value as Record<string, unknown>;
  if (
    typeof progress.index !== "number" ||
    !Number.isInteger(progress.index) ||
    progress.index < 0 ||
    progress.index >= questionCount ||
    !Array.isArray(progress.drafts) ||
    progress.drafts.length !== questionCount ||
    (progress.wait !== undefined && progress.wait !== "editing" && progress.wait !== "waiting")
  )
    return false;
  return progress.drafts.every((item: unknown) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return false;
    const draft = item as Record<string, unknown>;
    return (
      Array.isArray(draft.selected) &&
      draft.selected.every((label: unknown) => typeof label === "string") &&
      typeof draft.custom === "string" &&
      typeof draft.skipped === "boolean"
    );
  });
}

/** Return whether a text-field key event belongs to an active IME composition. */
export function isComposing(event: KeyboardEvent<HTMLTextAreaElement>): boolean {
  // keyCode 229 is the legacy IME-composition signal engines emit without isComposing.
  return event.nativeEvent.isComposing || Reflect.get(event.nativeEvent, "keyCode") === 229;
}

/** Whether one question draft currently carries an answer (selection or non-blank text). */
export function isDraftAnswered(item: QuestionDraftAnswer): boolean {
  return item.selected.length > 0 || item.custom.trim() !== "";
}

/** Whether one question draft is satisfied (answered or explicitly skipped). */
export function isDraftCompleted(item: QuestionDraftAnswer): boolean {
  return isDraftAnswered(item) || item.skipped;
}

/** Build the wire `QuestionAnswer` payload from validated question drafts. */
export function buildQuestionAnswer(
  questions: readonly AskUserQuestionItem[],
  values: readonly QuestionDraftAnswer[],
): QuestionAnswer {
  return {
    answers: questions.map((item, itemIndex) => {
      const value = values[itemIndex] as QuestionDraftAnswer;
      if (value.skipped) return { id: item.id, selected: [] };
      const custom = value.custom.trim();
      return {
        id: item.id,
        selected: custom === "" || item.multiSelect === true ? value.selected : [],
        ...(custom === "" ? {} : { custom }),
      };
    }),
  };
}
