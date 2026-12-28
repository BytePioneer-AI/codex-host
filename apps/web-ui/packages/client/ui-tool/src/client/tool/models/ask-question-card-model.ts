/** Pure ask-user transcript card data and row presentation derivation. @module */

import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import type {
  AskUserQuestionAnswerItem,
  AskUserQuestionItem,
  AskUserQuestionOption,
  SettledUserQuestion,
} from "@deepseek-ai/dsh-user-questions/types";
import type { ToolCallViewProps } from "../../contract/slots.ts";
import { singleResultText } from "./raw-tool-call.ts";
import { toolRowModel, type ToolRowState } from "./tool-call-model.ts";

export interface AnsweredQuestionCardItem {
  readonly id: string;
  readonly question: string;
  readonly answers: readonly string[];
}

export interface UnansweredQuestionCardItem {
  readonly id: string;
  readonly question: string;
}

/** Visual status tone of an inline ask-user card in the message stream. */
export type AskQuestionCardTone = "answered" | "cancelled" | "interrupted" | "closed" | "pending";

/** Validated, localized data rendered by the ask-user transcript card. */
export type AskQuestionCardModel =
  | {
      readonly kind: "answered";
      /** Header status title, e.g. "Answered 3/3" or "已回答 3/3". */
      readonly title: string;
      readonly questions: readonly AnsweredQuestionCardItem[];
      readonly skippedLabel: string;
    }
  | {
      readonly kind: "unanswered";
      readonly tone: Exclude<AskQuestionCardTone, "answered">;
      /** Header status title, e.g. "Cancelled", "Interrupted", "Closed", or "Waiting for answer". */
      readonly title: string;
      readonly questions: readonly UnansweredQuestionCardItem[];
      readonly verdict: string;
    };

/** Resolved display mode for one `ask_user_question` row in the message stream. */
export interface AskQuestionRowPresentation {
  /** Whether the row should try the interactive inline question slot first. */
  readonly interactive: boolean;
  /** Expanded inline card for answered, cancelled, interrupted, closed, or pending fallback states. */
  readonly card: AskQuestionCardModel | null;
  /** Fallback summary text when the row falls back to `ToolRow`. */
  readonly summary: string;
  /** Fallback tool row state. */
  readonly state: ToolRowState;
}

interface AnswerPresentation {
  readonly summary: string;
  readonly transcript: AskQuestionCardModel | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Answer records from the result JSON; null when the result is malformed. */
function answerEntries(text: string): AskUserQuestionAnswerItem[] | null {
  const parsed = parseJson(text);
  if (!isRecord(parsed)) return null;
  const answers = parsed.answers;
  if (!Array.isArray(answers) || !answers.every(isRecord)) return null;
  const entries: AskUserQuestionAnswerItem[] = [];
  for (const answer of answers) {
    if (
      typeof answer.id !== "string" ||
      !Array.isArray(answer.selected) ||
      !answer.selected.every((item) => typeof item === "string") ||
      (answer.custom !== undefined && typeof answer.custom !== "string")
    )
      return null;
    entries.push({
      id: answer.id,
      selected: answer.selected,
      ...(answer.custom === undefined ? {} : { custom: answer.custom }),
    });
  }
  return entries;
}

/** Answers from a submitted steer that still awaits admission to a step. */
function queuedAnswerEntries(message: unknown, callId: string): AskUserQuestionAnswerItem[] | null {
  if (!isRecord(message) || !Array.isArray(message.content)) return null;
  const content: unknown = message.content[0];
  if (!isRecord(content) || content.type !== "text" || typeof content.text !== "string")
    return null;
  const parsed = parseJson(content.text);
  if (!isRecord(parsed) || parsed.kind !== "answer_to_pending_question" || parsed.callId !== callId)
    return null;
  return answerEntries(content.text);
}

/** One question's choices from call JSON; absent when any entry is malformed. */
function optionEntries(value: unknown): AskUserQuestionOption[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const options: AskUserQuestionOption[] = [];
  for (const option of value) {
    if (!isRecord(option) || typeof option.label !== "string") return undefined;
    options.push({
      label: option.label,
      ...(typeof option.description === "string" ? { description: option.description } : {}),
    });
  }
  return options;
}

/** Questions from call JSON; null when pairing with answers would be ambiguous. */
function questionEntries(argsRaw: string): AskUserQuestionItem[] | null {
  const parsed = parseJson(argsRaw);
  if (!isRecord(parsed) || !Array.isArray(parsed.questions) || parsed.questions.length === 0)
    return null;
  const questions: AskUserQuestionItem[] = [];
  const ids = new Set<string>();
  for (const question of parsed.questions) {
    if (
      !isRecord(question) ||
      typeof question.id !== "string" ||
      typeof question.question !== "string" ||
      ids.has(question.id)
    )
      return null;
    ids.add(question.id);
    const options = optionEntries(question.options);
    questions.push({
      id: question.id,
      question: question.question,
      ...(typeof question.header === "string" ? { header: question.header } : {}),
      ...(typeof question.detail === "string" ? { detail: question.detail } : {}),
      ...(options === undefined ? {} : { options }),
      // The tool schema spells the multi-select flag in snake case.
      ...(typeof question.multi_select === "boolean" ? { multiSelect: question.multi_select } : {}),
    });
  }
  return questions;
}

/** Pair questions with result entries by their echoed stable ids. */
function pairAnswers(
  questions: readonly AskUserQuestionItem[],
  answers: readonly AskUserQuestionAnswerItem[],
): AnsweredQuestionCardItem[] | null {
  if (questions.length !== answers.length) return null;
  const byId = new Map<string, AskUserQuestionAnswerItem>();
  for (const answer of answers) {
    if (byId.has(answer.id)) return null;
    byId.set(answer.id, answer);
  }
  const paired: AnsweredQuestionCardItem[] = [];
  for (const question of questions) {
    const answer = byId.get(question.id);
    if (answer === undefined) return null;
    paired.push({
      id: question.id,
      question: question.question,
      answers: [
        ...answer.selected,
        ...(answer.custom === undefined || answer.custom === "" ? [] : [answer.custom]),
      ],
    });
  }
  return paired;
}

function answeredPresentation(
  questions: readonly AskUserQuestionItem[] | null,
  answers: readonly AskUserQuestionAnswerItem[],
  t: TranslateNS<"conversation">,
): AnswerPresentation {
  const answered = answers.filter(
    (answer) => answer.selected.length > 0 || (answer.custom ?? "") !== "",
  ).length;
  const summary = t("ask.answered", { answered, total: answers.length });
  const paired = questions === null ? null : pairAnswers(questions, answers);
  return {
    summary,
    transcript:
      paired === null
        ? null
        : {
            kind: "answered",
            title: summary,
            questions: paired,
            skippedLabel: t("ask.skipped"),
          },
  };
}

function answeredSummary(text: string, t: TranslateNS<"conversation">): string | null {
  const parsed = parseJson(text);
  if (!isRecord(parsed)) return null;
  const answers = parsed.answers;
  if (!Array.isArray(answers) || !answers.every(isRecord)) return null;
  const answered = answers.filter(
    (a) =>
      (Array.isArray(a.selected) && a.selected.length > 0) ||
      (typeof a.custom === "string" && a.custom !== ""),
  ).length;
  return t("ask.answered", { answered, total: answers.length });
}

function isPendingResult(text: string): boolean {
  const parsed = parseJson(text);
  return isRecord(parsed) && parsed.pending === true && typeof parsed.callId === "string";
}

/**
 * Derive the message-stream presentation for an `ask_user_question` tool call.
 */
export function deriveAskQuestionPresentation(input: {
  readonly callId: string;
  readonly toolName: string;
  readonly block: ToolCallViewProps["block"];
  readonly answerable: boolean;
  readonly settled: SettledUserQuestion | undefined;
  readonly queuedReply: unknown;
  readonly t: TranslateNS<"conversation">;
}): AskQuestionRowPresentation {
  const { callId, toolName, block, answerable, settled, queuedReply, t } = input;
  const model = toolRowModel(toolName, block);
  const code = "kind" in block ? block.error?.code : undefined;
  const argsRaw = model.bodyRaw ?? "";
  let summary = model.summary;
  let state = model.state;
  let card: AskQuestionCardModel | null = null;
  let interactive = false;

  if (model.state === "preparing") {
    return { interactive: false, card: null, summary, state };
  }

  if (code === "ASK_CANCELLED") {
    summary = t("ask.cancelled");
    state = "ok";
    const questions = questionEntries(argsRaw);
    if (questions !== null) {
      card = {
        kind: "unanswered",
        tone: "cancelled",
        title: summary,
        questions,
        verdict: t("ask.cancelledDetail"),
      };
    }
  } else if (code === "ASK_ABORTED") {
    summary = t("ask.interrupted");
    state = "stopped";
    const questions = questionEntries(argsRaw);
    if (questions !== null) {
      card = {
        kind: "unanswered",
        tone: "interrupted",
        title: summary,
        questions,
        verdict: t("ask.interruptedDetail"),
      };
    }
  } else if (model.state === "running") {
    summary = t("ask.waiting");
    interactive = true;
    const questions = questionEntries(argsRaw);
    if (questions !== null) {
      card = {
        kind: "unanswered",
        tone: "pending",
        title: summary,
        questions,
        verdict: "",
      };
    }
  } else if (code === "TOOL_OUTCOME_UNKNOWN" && (answerable || settled !== undefined)) {
    state = "ok";
    const questions = questionEntries(argsRaw);
    if (answerable) {
      summary = t("ask.pending");
      interactive = true;
      if (questions !== null) {
        card = {
          kind: "unanswered",
          tone: "pending",
          title: summary,
          questions,
          verdict: t("ask.pendingDetail"),
        };
      }
    } else if (settled?.answers.length === 0) {
      summary = t("ask.closed");
      if (questions !== null) {
        card = {
          kind: "unanswered",
          tone: "closed",
          title: summary,
          questions,
          verdict: t("ask.closedDetail"),
        };
      }
    } else if (settled !== undefined) {
      const presentation = answeredPresentation(questions, settled.answers, t);
      summary = presentation.summary;
      card = presentation.transcript;
    }
  } else if ("kind" in block && model.state === "ok") {
    const text = singleResultText(block);
    if (text !== undefined) {
      const questions = questionEntries(argsRaw);
      const pending = isPendingResult(text);
      if (pending && answerable) {
        summary = t("ask.pending");
        interactive = true;
        if (questions !== null) {
          card = {
            kind: "unanswered",
            tone: "pending",
            title: summary,
            questions,
            verdict: t("ask.pendingDetail"),
          };
        }
      } else if (pending && (settled === undefined || settled.answers.length === 0)) {
        summary = t("ask.closed");
        if (questions !== null) {
          card = {
            kind: "unanswered",
            tone: "closed",
            title: summary,
            questions,
            verdict: t("ask.closedDetail"),
          };
        }
      } else {
        const answers = settled?.answers ?? answerEntries(text);
        const presentation = answers === null ? null : answeredPresentation(questions, answers, t);
        summary = presentation?.summary ?? answeredSummary(text, t) ?? model.summary;
        card = presentation?.transcript ?? null;
      }
    }
  }

  // A steered reply queued in the durable Inbox immediately flips the inline
  // card to its answered summary while awaiting step admission.
  if (answerable && queuedReply !== undefined && interactive) {
    const answers = queuedAnswerEntries(queuedReply, callId);
    const presentation =
      answers === null ? null : answeredPresentation(questionEntries(argsRaw), answers, t);
    if (presentation !== null && presentation.transcript !== null) {
      interactive = false;
      summary = presentation.summary;
      card = presentation.transcript;
    }
  }

  return { interactive, card, summary, state };
}
