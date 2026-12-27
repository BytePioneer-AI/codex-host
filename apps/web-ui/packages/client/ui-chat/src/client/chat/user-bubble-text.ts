import { parseAnnotatedMessage } from "@codexhost/shared-contracts/annotations";
import {
  splitBrowserAnnotationsPrompt,
  type BrowserElementAnnotation,
} from "@codexhost/shared-contracts/browser-annotation";
import {
  parseBrowserHandbackNotice,
  parseThreadWatchNoticeSections,
  parseUiCardReceiptMessages,
  type BrowserHandbackNotice,
  type ParsedThreadWatchNoticeSection,
  type ParsedUiCardReceiptMessage,
} from "@codexhost/shared-contracts/constants";
import {
  parseGroupContextMessage,
  type ParsedGroupContextMessage,
} from "@codexhost/shared-contracts/group-chat";
import {
  restoreDelegationMentionCarriersForEdit,
  stripDelegationMentionFooter,
  stripDelegationMentions,
} from "@codexhost/shared-contracts/mentions";
import {
  parseScheduleDeliveryMessage,
  type ParsedScheduleDeliveryMessage,
} from "@codexhost/shared-contracts/schedules";

const ARTIFACT_ANNOTATIONS_BLOCK_RE =
  /(?:\r?\n)*<artifact-annotations>[\s\S]*?<\/artifact-annotations>(?:\r?\n)*/gu;

function stripArtifactAnnotationsBlock(input: string): string {
  if (!input.includes("<artifact-annotations>")) return input;
  return input.replace(ARTIFACT_ANNOTATIONS_BLOCK_RE, "\n\n").trim();
}

export interface ResolvedUserBubbleEnvelope {
  readonly text: string;
  readonly browserAnnotations: readonly BrowserElementAnnotation[];
  readonly notice: ParsedThreadWatchNoticeSection[] | undefined;
  readonly browserHandback: BrowserHandbackNotice | undefined;
  readonly groupContext: ParsedGroupContextMessage | null;
  readonly scheduleDelivery: ParsedScheduleDeliveryMessage | null;
  readonly uiCardReceipt: ParsedUiCardReceiptMessage | null;
  readonly uiCardReceipts: readonly ParsedUiCardReceiptMessage[] | null;
}

/**
 * Detect structured user envelopes (watch notices, browser handback notices, group wakes,
 * schedule deliveries, UI card receipts) on raw text blocks first so nested `## My request:`
 * lines inside annotated group entries do not truncate the outer envelope. When raw
 * text does not match an envelope, strip ordinary annotation/Desktop request headers
 * and check the restored body for structured envelopes as well.
 */
export function resolveUserBubbleEnvelope(rawTexts: readonly string[]): ResolvedUserBubbleEnvelope {
  const rawText = rawTexts.join("");
  const rawNotice = parseThreadWatchNoticeSections(rawText);
  const rawBrowserHandback = rawNotice ? undefined : parseBrowserHandbackNotice(rawText);
  const rawGroupContext =
    rawNotice || rawBrowserHandback ? null : parseGroupContextMessage(rawText);
  const rawScheduleDelivery =
    rawNotice || rawBrowserHandback || rawGroupContext
      ? null
      : parseScheduleDeliveryMessage(rawText);
  const rawUiCardReceipts =
    rawNotice || rawBrowserHandback || rawGroupContext || rawScheduleDelivery
      ? null
      : parseUiCardReceiptMessages(rawText);
  if (
    rawNotice ||
    rawBrowserHandback ||
    rawGroupContext ||
    rawScheduleDelivery ||
    rawUiCardReceipts
  ) {
    return {
      text: rawText,
      browserAnnotations: [],
      notice: rawNotice,
      browserHandback: rawBrowserHandback,
      groupContext: rawGroupContext,
      scheduleDelivery: rawScheduleDelivery,
      uiCardReceipt: rawUiCardReceipts?.[0] ?? null,
      uiCardReceipts: rawUiCardReceipts,
    };
  }
  const browserAnnotations: BrowserElementAnnotation[] = [];
  const strippedParts = rawTexts.map((part) => {
    const split = splitBrowserAnnotationsPrompt(part);
    if (split !== null) {
      browserAnnotations.push(...split.annotations);
      return split.text;
    }
    return part;
  });
  let partsForResponse = strippedParts;
  if (browserAnnotations.length === 0 && rawTexts.length > 1) {
    const joinedSplit = splitBrowserAnnotationsPrompt(rawText);
    if (joinedSplit !== null) {
      browserAnnotations.push(...joinedSplit.annotations);
      partsForResponse = [joinedSplit.text];
    }
  }
  const text = stripArtifactAnnotationsBlock(
    partsForResponse.map((part) => parseAnnotatedMessage(part).body).join(""),
  );
  const notice = parseThreadWatchNoticeSections(text);
  const browserHandback = notice ? undefined : parseBrowserHandbackNotice(text);
  const groupContext = notice || browserHandback ? null : parseGroupContextMessage(text);
  const scheduleDelivery =
    notice || browserHandback || groupContext ? null : parseScheduleDeliveryMessage(text);
  const uiCardReceipts =
    notice || browserHandback || groupContext || scheduleDelivery
      ? null
      : parseUiCardReceiptMessages(text);
  return {
    text,
    browserAnnotations,
    notice,
    browserHandback,
    groupContext,
    scheduleDelivery,
    uiCardReceipt: uiCardReceipts?.[0] ?? null,
    uiCardReceipts,
  };
}

interface QuestionReply {
  question: string;
  answer: string;
}

/** Recognize complete native async replies and Host delegation footers without hiding quoted prose. */
export function userBubbleText(text: string): {
  copyText: string;
  /** null means the target identities cannot be restored safely. */
  editText?: string | null;
  replies?: QuestionReply[];
} {
  const plain = { copyText: text };
  const body =
    /^\s*<send_user_message_question_reply>([\s\S]*)<\/send_user_message_question_reply>\s*$/u.exec(
      text,
    )?.[1];
  if (!body) {
    const editText = restoreDelegationMentionCarriersForEdit(text);
    if (editText === text) {
      return text.includes("subagent://codexhost")
        ? { copyText: stripDelegationMentions(text).text }
        : plain;
    }
    return { copyText: stripDelegationMentionFooter(text), editText };
  }
  try {
    const entries: unknown = JSON.parse(body);
    if (!Array.isArray(entries) || !entries.length) return plain;
    const replies: QuestionReply[] = [];
    for (const entry of entries) {
      if (
        typeof entry?.questionItemId !== "string" ||
        typeof entry.question !== "string" ||
        !entry.question.trim() ||
        typeof entry.answer !== "string" ||
        !entry.answer.trim()
      )
        return plain;
      const id: unknown = JSON.parse(entry.questionItemId);
      if (
        !Array.isArray(id) ||
        id.length !== 3 ||
        id[0] !== "request_user_input_async" ||
        typeof id[1] !== "string" ||
        !id[1] ||
        !Number.isSafeInteger(id[2]) ||
        id[2] < 0
      )
        return plain;
      replies.push({ question: entry.question, answer: entry.answer });
    }
    return {
      replies,
      copyText: replies.map(({ question, answer }) => `${question}\n${answer}`).join("\n\n"),
    };
  } catch {
    return plain;
  }
}
