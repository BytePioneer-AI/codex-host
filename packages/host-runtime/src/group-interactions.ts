import type { HostQuestionInteraction, HostQuestionResponse } from "@codexhost/harness-adapter";
import type { JsonObject } from "@codexhost/protocol-core";
import {
  groupMemberThreadKey,
  type ClientInteraction,
  type GroupInteractionAnswer,
  type GroupInteractionQuestionAnswer,
  type GroupMember,
  type GroupMemberId,
  type GroupMemberInteractionEntry,
  type GroupRoom,
  type GroupsListInteractionsResult,
} from "@codexhost/shared-contracts";
import { GroupSteerReceipts } from "./group-steer.js";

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

/** List pending interactions across active local members in a Group Room. */
export async function listGroupMemberInteractions(
  room: GroupRoom,
  access:
    | {
        epoch(): string;
        listForThread(
          threadId: GroupMember["threadId"],
        ): Promise<readonly ClientInteraction[]> | readonly ClientInteraction[];
      }
    | undefined,
): Promise<GroupsListInteractionsResult> {
  if (!access) return { roomId: room.roomId, interactions: [] };
  const epoch = access.epoch();
  const interactions: GroupMemberInteractionEntry[] = [];
  for (const member of room.members) {
    if (member.status === "removed" || member.hostId !== undefined) continue;
    const pending = await access.listForThread(member.threadId);
    for (const interaction of pending) {
      interactions.push({
        memberId: member.memberId,
        threadId: member.threadId,
        epoch,
        interaction,
      });
    }
  }
  return { roomId: room.roomId, interactions };
}

export interface GroupQuestionSteerAuthInput {
  readonly closed: boolean;
  readonly stopping: boolean;
  readonly roomId: string;
  readonly memberId: string;
  readonly threadKey: string;
  readonly turnId: string;
  readonly text: string;
  readonly flight?:
    | {
        readonly wake: { readonly roomId: string; readonly memberId: string };
        readonly turnId?: string | undefined;
        readonly completing?: boolean | undefined;
        readonly steered?: boolean | undefined;
        readonly interrupted?: boolean | undefined;
        readonly stopGeneration: number;
        readonly bindingGeneration: number;
        steering?: GroupSteerReceipts | undefined;
      }
    | undefined;
  readonly stopGeneration: number;
  readonly bindingGeneration: number;
  readonly detached: boolean;
  readonly explicitSticky?: { readonly roomId: string; readonly memberId: string } | undefined;
  readonly hasStickyEntry: boolean;
  readonly compactionIndexLoaded: boolean;
  readonly memberRooms?: ReadonlySet<string> | undefined;
  readonly stickyReceipts: Map<string, GroupSteerReceipts>;
  readonly maxStickyReceipts: number;
}

/**
 * Authorize a group-room async question reply sent via `turn/steer` for an active Flight
 * or currently bound sticky Turn. Withdraws the input if native delivery fails or is rejected.
 */
export function authorizeGroupQuestionSteer(
  input: GroupQuestionSteerAuthInput,
): ((confirmed: boolean) => void) | undefined {
  if (input.closed || input.stopping) return undefined;
  const { flight } = input;
  if (flight) {
    if (
      flight.turnId !== input.turnId ||
      flight.completing ||
      flight.steered ||
      flight.interrupted ||
      flight.wake.roomId !== input.roomId ||
      flight.wake.memberId !== input.memberId ||
      input.stopGeneration !== flight.stopGeneration ||
      input.bindingGeneration !== flight.bindingGeneration
    ) {
      return undefined;
    }
    return (flight.steering ??= new GroupSteerReceipts()).reserveExternalInput(input.text);
  }
  if (input.detached) return undefined;
  const ownsSticky =
    input.explicitSticky !== undefined
      ? input.explicitSticky.roomId === input.roomId &&
        input.explicitSticky.memberId === input.memberId
      : !input.hasStickyEntry &&
        input.compactionIndexLoaded &&
        input.memberRooms?.size === 1 &&
        input.memberRooms.has(input.roomId);
  if (!ownsSticky) return undefined;
  const key = `${input.threadKey}\0${input.turnId}`;
  let receipts = input.stickyReceipts.get(key);
  if (!receipts) {
    receipts = new GroupSteerReceipts();
    input.stickyReceipts.set(key, receipts);
    while (input.stickyReceipts.size > input.maxStickyReceipts) {
      const oldest = input.stickyReceipts.keys().next().value;
      if (oldest === undefined) break;
      input.stickyReceipts.delete(oldest);
    }
  }
  return receipts.reserveExternalInput(input.text);
}

/** Remove all pending/confirmed sticky steer receipts belonging to `threadId`. */
export function clearGroupSteerReceiptsForThread(
  receipts: Map<string, GroupSteerReceipts>,
  threadId: string,
): void {
  const prefix = `${threadId}\0`;
  for (const key of receipts.keys()) {
    if (key.startsWith(prefix)) receipts.delete(key);
  }
}

/** Consume group-authorized sticky `turn/steer` inputs for a completed sticky Turn. */
export async function consumeStickyQuestionSteers(
  receipts: Map<string, GroupSteerReceipts>,
  key: string,
): Promise<readonly string[] | undefined> {
  const confirmed = await receipts.get(key)?.confirmed();
  receipts.delete(key);
  return confirmed;
}

/** Validate a local group interaction target and submit the answer with steer authorization. */
export function respondGroupMemberInteraction(input: {
  readonly room: GroupRoom;
  readonly request: {
    readonly memberId: string;
    readonly requestId: string | number;
    readonly epoch: string;
    readonly result: unknown;
  };
  readonly access:
    | {
        respondForThread(params: {
          readonly threadId: GroupMember["threadId"];
          readonly requestId: string | number;
          readonly epoch: string;
          readonly result: unknown;
          readonly onBeforeSteer?:
            | ((delivery: {
                readonly threadId: string;
                readonly turnId: string;
                readonly text: string;
              }) => ((confirmed: boolean) => void) | void)
            | undefined;
        }): Promise<{ readonly resolved: boolean }>;
      }
    | undefined;
  readonly invalidError: (message: string) => Error;
  readonly unsupportedError: (message: string) => Error;
  readonly authorizeSteer: (
    roomId: string,
    memberId: string,
    threadKey: string,
    delivery: { readonly turnId: string; readonly text: string },
  ) => ((confirmed: boolean) => void) | undefined;
}): Promise<{ readonly resolved: boolean }> {
  const { request } = input;
  const member = input.room.members.find(
    (candidate) => candidate.memberId === request.memberId && candidate.status !== "removed",
  );
  if (!member) throw input.invalidError("Target member is not an active seat in this Group Room");
  if (member.hostId !== undefined)
    throw input.unsupportedError("Remote member interactions must be answered via their Peer host");
  if (!input.access)
    throw input.unsupportedError("Group interaction responses are unavailable on this Host");
  const threadKey = groupMemberThreadKey(member.hostId, member.threadId);
  return input.access.respondForThread({
    threadId: member.threadId,
    requestId: request.requestId,
    epoch: request.epoch,
    result: request.result,
    onBeforeSteer: (delivery) =>
      input.authorizeSteer(input.room.roomId, member.memberId, threadKey, delivery),
  });
}
