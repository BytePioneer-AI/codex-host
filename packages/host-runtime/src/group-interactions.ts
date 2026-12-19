import type { HostQuestionInteraction, HostQuestionResponse } from "@codexhost/harness-adapter";
import type { JsonObject } from "@codexhost/protocol-core";
import type {
  ClientInteraction,
  GroupInteractionAnswer,
  GroupInteractionQuestionAnswer,
  GroupMemberId,
} from "@codexhost/shared-contracts";

const MAX_QUESTION_PROMPT_CHARS = 160;
const MAX_RECEIPT_MEMBER_NAME_LEN = 128;
const MAX_RECEIPT_PROMPT_LEN = 1000;
const MAX_RECEIPT_ANSWER_LEN = 2000;
const MAX_RECEIPT_ITEMS = 32;
const MAX_RECEIPT_ANSWERS_PER_ITEM = 64;
const SKIPPED_ANSWER_LABEL = "（已跳过）";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function collapseInlineText(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

function truncateCodeUnits(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  if (maxLen <= 1) return text.slice(0, maxLen);
  let slice = text.slice(0, maxLen - 1);
  // Avoid leaving an unpaired high surrogate at the truncation boundary.
  const lastCode = slice.charCodeAt(slice.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    slice = slice.slice(0, -1);
  }
  return `${slice.trimEnd()}…`;
}

function truncatePrompt(text: string): string {
  const normalized = collapseInlineText(text);
  const chars = Array.from(normalized);
  if (chars.length <= MAX_QUESTION_PROMPT_CHARS) return normalized;
  return `${chars.slice(0, MAX_QUESTION_PROMPT_CHARS).join("")}…`;
}

function cleanAnswerValues(values: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of values) {
    if (out.length >= MAX_RECEIPT_ANSWERS_PER_ITEM) break;
    const cleaned = collapseInlineText(raw);
    if (cleaned.length > 0) out.push(truncateCodeUnits(cleaned, MAX_RECEIPT_ANSWER_LEN));
  }
  return out;
}

function normalizeReceiptItems(
  items: readonly GroupInteractionQuestionAnswer[],
): GroupInteractionQuestionAnswer[] {
  const normalized: GroupInteractionQuestionAnswer[] = [];
  for (const item of items) {
    if (normalized.length >= MAX_RECEIPT_ITEMS) break;
    const prompt = truncateCodeUnits(collapseInlineText(item.prompt), MAX_RECEIPT_PROMPT_LEN);
    if (!prompt) continue;
    const answers = cleanAnswerValues(item.answers);
    normalized.push({
      prompt,
      answers,
      ...(answers.length === 0 ? { skipped: true } : {}),
    });
  }
  return normalized;
}

function formatMultiQuestionBulletLine(prompt: string, answerText: string): string {
  if (/[?？]$/u.test(prompt)) return `• ${prompt} → ${answerText}`;
  if (prompt.endsWith("：")) return `• ${prompt}${answerText}`;
  if (prompt.endsWith(":")) return `• ${prompt} ${answerText}`;
  return `• ${prompt}：${answerText}`;
}

export interface GroupQuestionAnswerWriteback {
  readonly content: string;
  readonly interactionAnswer: GroupInteractionAnswer;
}

/**
 * Builds both the plain-text fallback `content` (no Markdown) and the structured
 * `interactionAnswer` payload for passive group timeline writeback.
 * Returns `null` when all questions were skipped/cancelled or no valid answer text exists.
 */
export function buildGroupQuestionAnswerWriteback(
  memberDisplayName: string,
  items: readonly GroupInteractionQuestionAnswer[],
  memberId?: GroupMemberId,
): GroupQuestionAnswerWriteback | null {
  const normalized = normalizeReceiptItems(items);
  if (normalized.length === 0) return null;
  if (!normalized.some((item) => item.answers.length > 0)) return null;
  const memberName = truncateCodeUnits(
    collapseInlineText(memberDisplayName) || "成员",
    MAX_RECEIPT_MEMBER_NAME_LEN,
  );
  let content: string;
  if (normalized.length === 1) {
    const only = normalized[0]!;
    content = `已回答 ${memberName} 的提问：${truncatePrompt(only.prompt)} → ${only.answers.join("、")}`;
  } else {
    const lines = [`已回答 ${memberName} 的提问：`];
    for (const item of normalized) {
      const answerText = item.answers.length > 0 ? item.answers.join("、") : SKIPPED_ANSWER_LABEL;
      lines.push(formatMultiQuestionBulletLine(truncatePrompt(item.prompt), answerText));
    }
    content = lines.join("\n");
  }
  return {
    content,
    interactionAnswer: {
      ...(memberId !== undefined ? { memberId } : {}),
      memberName,
      items: normalized,
    },
  };
}

/**
 * Formats answered question items into plain text (no Markdown) for passive group timeline writeback.
 * Returns `null` when all questions were skipped/cancelled or no valid answer text exists.
 */
export function formatGroupQuestionAnswerMessage(
  memberDisplayName: string,
  items: readonly GroupInteractionQuestionAnswer[],
): string | null {
  return buildGroupQuestionAnswerWriteback(memberDisplayName, items)?.content ?? null;
}

/** Extracts human-readable question/answer pairs from an external Harness question response. */
export function extractHostQuestionAnswerItems(
  interaction: HostQuestionInteraction,
  response: HostQuestionResponse,
): GroupInteractionQuestionAnswer[] {
  if (response.cancelled) return [];
  const items: GroupInteractionQuestionAnswer[] = [];
  for (const question of interaction.questions) {
    const rawValues = response.answers[question.id] ?? [];
    const mapped =
      question.type === "choice"
        ? rawValues.map((value) => {
            const option = question.options.find(
              (candidate) => candidate.value === value || candidate.label === value,
            );
            return option?.label ?? value;
          })
        : rawValues;
    const answers = cleanAnswerValues(mapped);
    items.push({
      prompt: question.prompt,
      answers,
      ...(answers.length === 0 ? { skipped: true } : {}),
    });
  }
  return items;
}

type ClientQuestion = Extract<ClientInteraction["interaction"], { type: "question" }>;

/**
 * Extracts human-readable question/answer pairs from a native Codex `ClientInteraction`
 * (`item/tool/requestUserInput`, `request_user_input_async`, or form elicitation) and its accepted reply.
 */
export function extractClientQuestionAnswerItems(
  interaction: ClientQuestion,
  replyResult: unknown,
): GroupInteractionQuestionAnswer[] {
  if (!isRecord(replyResult)) return [];
  // MCP form elicitation reply: `{ action: "accept", content: { [id]: value } }`.
  if (typeof replyResult.action === "string") {
    if (replyResult.action !== "accept" || !isRecord(replyResult.content)) return [];
    const content = replyResult.content;
    return interaction.questions.map((question) => {
      const raw = content[question.id];
      const values = Array.isArray(raw)
        ? raw.filter((entry): entry is string => typeof entry === "string")
        : typeof raw === "string" || typeof raw === "number" || typeof raw === "boolean"
          ? [String(raw)]
          : [];
      const answers = cleanAnswerValues(values);
      return {
        prompt: question.prompt,
        answers,
        ...(answers.length === 0 ? { skipped: true } : {}),
      };
    });
  }
  const rawAnswers = isRecord(replyResult.answers) ? replyResult.answers : undefined;
  if (!rawAnswers) return [];
  const items: GroupInteractionQuestionAnswer[] = [];
  for (const question of interaction.questions) {
    const entry = rawAnswers[question.id];
    const rawList =
      isRecord(entry) && Array.isArray(entry.answers)
        ? entry.answers.filter((v): v is string => typeof v === "string")
        : Array.isArray(entry)
          ? entry.filter((v): v is string => typeof v === "string")
          : typeof entry === "string"
            ? [entry]
            : [];
    const mapped =
      question.type === "choice"
        ? rawList.map((value) => {
            const option = question.options.find(
              (candidate) => candidate.value === value || candidate.label === value,
            );
            return option?.label ?? value;
          })
        : rawList;
    const answers = cleanAnswerValues(mapped);
    items.push({
      prompt: question.prompt,
      answers,
      ...(answers.length === 0 ? { skipped: true } : {}),
    });
  }
  return items;
}

/** Projects a native `item/tool/requestUserInput` request params object into `ClientInteraction`. */
export function projectNativeRequestUserInputToClientInteraction(input: {
  readonly requestId: string | number;
  readonly threadId: string;
  readonly params: JsonObject;
}): ClientInteraction | null {
  const { params } = input;
  if (!Array.isArray(params.questions)) return null;
  if (params.questions.some((question) => isRecord(question) && question.isSecret === true)) {
    return null;
  }
  const questions: ClientQuestion["questions"] = [];
  params.questions.forEach((value, index) => {
    if (!isRecord(value)) return;
    const id = nonEmptyString(value.id) ?? `question-${index + 1}`;
    const prompt = nonEmptyString(value.question) ?? nonEmptyString(value.header) ?? id;
    const options = Array.isArray(value.options)
      ? value.options.flatMap((option) => {
          if (!isRecord(option)) return [];
          const rawVal = option.value ?? option.label ?? option.name;
          const optionValueText =
            typeof rawVal === "string" || typeof rawVal === "number" || typeof rawVal === "boolean"
              ? String(rawVal)
              : undefined;
          if (!optionValueText) return [];
          const label = nonEmptyString(option.label) ?? optionValueText;
          const description = nonEmptyString(option.description);
          return [
            {
              value: optionValueText,
              label,
              ...(description ? { description } : {}),
            },
          ];
        })
      : [];
    if (options.length > 0) {
      questions.push({
        type: "choice",
        id,
        prompt,
        multiple: value.multiSelect === true,
        allowOther: value.isOther === true,
        options,
      });
    } else {
      questions.push({
        type: "text",
        id,
        prompt,
        ...(value.optional === true ? { optional: true } : {}),
      });
    }
  });
  if (questions.length === 0) return null;
  return {
    requestId: input.requestId,
    threadId: input.threadId,
    kind: "question",
    interaction: {
      type: "question",
      questions,
    },
    request: {
      method: "item/tool/requestUserInput",
      params,
    },
  };
}
