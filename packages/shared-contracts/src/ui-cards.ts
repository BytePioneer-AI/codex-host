import { z } from "zod";
import { groupMemberIdSchema, groupRoomIdSchema, hostThreadIdSchema } from "./ids.js";
export {
  UI_CARD_RECEIPT_HEADER,
  parseUiCardReceiptMessage,
  parseUiCardReceiptMessages,
  type ParsedUiCardReceiptMessage,
} from "./ui-card-receipt.js";
export * from "./ui-card-spec-expr.js";
export * from "./ui-card-spec.js";
import { uiCardSpecPayloadSchema, uiCardSpecSubmissionSchema } from "./ui-card-spec.js";

export const UI_CARDS_CAPABILITY = "uiCardsV1";
export const UI_CARD_NODE_SOURCE_KIND = "codexhost-ui-card";

export const UI_CARDS_LIST_METHOD = "codexhost/uiCards/list";
export const UI_CARDS_GET_METHOD = "codexhost/uiCards/get";
export const UI_CARDS_SUBMIT_METHOD = "codexhost/uiCards/submit";
export const UI_CARDS_DISMISS_METHOD = "codexhost/uiCards/dismiss";
export const UI_CARDS_WITHDRAW_METHOD = "codexhost/uiCards/withdraw";
export const UI_CARDS_READ_ASSET_METHOD = "codexhost/uiCards/readAsset";

export const UI_CARDS_RPC_METHODS = [
  UI_CARDS_LIST_METHOD,
  UI_CARDS_GET_METHOD,
  UI_CARDS_SUBMIT_METHOD,
  UI_CARDS_DISMISS_METHOD,
  UI_CARDS_WITHDRAW_METHOD,
  UI_CARDS_READ_ASSET_METHOD,
] as const;

export type UiCardsRpcMethod = (typeof UI_CARDS_RPC_METHODS)[number];

export const UI_CARD_DECIDE_MIN_OPTIONS = 2;
export const UI_CARD_DECIDE_MAX_OPTIONS = 4;
export const UI_CARD_MAX_HTML_BYTES = 512 * 1024;
export const UI_CARD_MAX_ASSET_BYTES = 10 * 1024 * 1024;
export const UI_CARD_MAX_NOTE_LENGTH = 4_000;
export const UI_CARD_ASSET_MEDIA_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;
export const UI_CARD_HTML_MIN_HEIGHT = 80;
export const UI_CARD_HTML_MAX_HEIGHT = 640;
export const UI_CARD_WAIT_DEFAULT_SECONDS = 60;
export const UI_CARD_WAIT_MAX_SECONDS = 180;

export type UiCardAssetMediaType = (typeof UI_CARD_ASSET_MEDIA_TYPES)[number];

const UI_CARD_SAFE_ID_PATTERN = /^[a-zA-Z0-9._-]+$/u;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/u;

const nonblankString = z.string().refine((value) => value.trim().length > 0, {
  message: "String must not be empty or whitespace",
});
const timestampSchema = z.iso.datetime();

function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

const safeIdentifierSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(
    UI_CARD_SAFE_ID_PATTERN,
    "Identifier may only contain ASCII letters, digits, '.', '_' and '-'",
  )
  .refine((value) => value !== "." && value !== "..", {
    message: "Identifier must not be '.' or '..'",
  });

export const uiCardIdSchema = safeIdentifierSchema;
export type UiCardId = z.infer<typeof uiCardIdSchema>;

export const uiCardAssetIdSchema = safeIdentifierSchema;
export type UiCardAssetId = z.infer<typeof uiCardAssetIdSchema>;

export const uiCardThreadScopeSchema = z.object({
  kind: z.literal("thread"),
  threadId: hostThreadIdSchema,
  turnId: nonblankString.optional(),
  anchorAfterItemId: nonblankString.optional(),
});
export type UiCardThreadScope = z.infer<typeof uiCardThreadScopeSchema>;

export const uiCardGroupScopeSchema = z.object({
  kind: z.literal("group"),
  roomId: groupRoomIdSchema,
  seq: z.number().int().positive().optional(),
  senderMemberId: groupMemberIdSchema.optional(),
  senderThreadId: hostThreadIdSchema.optional(),
  senderName: z.string().optional(),
  senderHandle: z.string().optional(),
});
export type UiCardGroupScope = z.infer<typeof uiCardGroupScopeSchema>;

export const uiCardScopeSchema = z.discriminatedUnion("kind", [
  uiCardThreadScopeSchema,
  uiCardGroupScopeSchema,
]);
export type UiCardScope = z.infer<typeof uiCardScopeSchema>;

export const uiCardStatusSchema = z.enum(["pending", "submitted", "dismissed", "expired"]);
export type UiCardStatus = z.infer<typeof uiCardStatusSchema>;

export const uiCardKindSchema = z.enum(["decide", "html", "spec"]);
export type UiCardKind = z.infer<typeof uiCardKindSchema>;

export const uiCardInteractionModeSchema = z.enum(["blocking", "passive"]);
export type UiCardInteractionMode = z.infer<typeof uiCardInteractionModeSchema>;

export const uiCardCompareModeSchema = z.enum(["swipe", "side", "flip"]);
export type UiCardCompareMode = z.infer<typeof uiCardCompareModeSchema>;

export const uiCardAssetMediaTypeSchema = z.enum(UI_CARD_ASSET_MEDIA_TYPES);

export const uiCardImagePreviewSchema = z.object({
  kind: z.literal("image"),
  assetId: uiCardAssetIdSchema,
  mediaType: z.string().min(1).optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  alt: z.string().optional(),
});
export type UiCardImagePreview = z.infer<typeof uiCardImagePreviewSchema>;

export const uiCardHtmlPreviewSchema = z.object({
  kind: z.literal("html"),
  html: z
    .string()
    .refine(
      (value) => utf8ByteLength(value) <= UI_CARD_MAX_HTML_BYTES,
      `HTML preview exceeds ${UI_CARD_MAX_HTML_BYTES} UTF-8 bytes`,
    ),
});
export type UiCardHtmlPreview = z.infer<typeof uiCardHtmlPreviewSchema>;

export const uiCardPreviewSchema = z.discriminatedUnion("kind", [
  uiCardImagePreviewSchema,
  uiCardHtmlPreviewSchema,
]);
export type UiCardPreview = z.infer<typeof uiCardPreviewSchema>;

export const uiCardDecideOptionSchema = z.object({
  id: nonblankString.max(128),
  label: nonblankString.max(256),
  summary: z.string(),
  then: z.string().optional(),
  recommended: z.boolean().optional(),
  role: z.enum(["current"]).optional(),
  preview: uiCardPreviewSchema,
});
export type UiCardDecideOption = z.infer<typeof uiCardDecideOptionSchema>;

export const uiCardDecidePayloadSchema = z
  .object({
    kind: z.literal("decide"),
    title: nonblankString.max(256),
    description: z.string().optional(),
    options: z
      .array(uiCardDecideOptionSchema)
      .min(UI_CARD_DECIDE_MIN_OPTIONS)
      .max(UI_CARD_DECIDE_MAX_OPTIONS),
    defaultMode: uiCardCompareModeSchema.optional(),
    allowNote: z.boolean().optional(),
    notePlaceholder: z.string().optional(),
  })
  .superRefine((payload, ctx) => {
    const seen = new Set<string>();
    for (const [index, option] of payload.options.entries()) {
      if (seen.has(option.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["options", index, "id"],
          message: `Duplicate decide option id "${option.id}"`,
        });
      }
      seen.add(option.id);
    }
  });
export type UiCardDecidePayload = z.infer<typeof uiCardDecidePayloadSchema>;

export const uiCardHtmlPayloadSchema = z.object({
  kind: z.literal("html"),
  title: nonblankString.max(256),
  description: z.string().optional(),
  interactionMode: uiCardInteractionModeSchema,
  html: z
    .string()
    .refine(
      (value) => utf8ByteLength(value) <= UI_CARD_MAX_HTML_BYTES,
      `HTML payload exceeds ${UI_CARD_MAX_HTML_BYTES} UTF-8 bytes`,
    ),
  initialHeight: z
    .number()
    .int()
    .min(UI_CARD_HTML_MIN_HEIGHT)
    .max(UI_CARD_HTML_MAX_HEIGHT)
    .optional(),
});
export type UiCardHtmlPayload = z.infer<typeof uiCardHtmlPayloadSchema>;

export const uiCardPayloadSchema = z.discriminatedUnion("kind", [
  uiCardDecidePayloadSchema,
  uiCardHtmlPayloadSchema,
  uiCardSpecPayloadSchema,
]);
export type UiCardPayload = z.infer<typeof uiCardPayloadSchema>;

export const uiCardDecideSubmissionSchema = z.object({
  kind: z.literal("decide"),
  selectedOptionId: nonblankString.max(128),
  note: z.string().max(UI_CARD_MAX_NOTE_LENGTH).optional(),
});
export type UiCardDecideSubmission = z.infer<typeof uiCardDecideSubmissionSchema>;

export const uiCardHtmlSubmissionSchema = z.object({
  kind: z.literal("html"),
  value: z.unknown(),
  summary: z.string().max(UI_CARD_MAX_NOTE_LENGTH).optional(),
  submittedState: z.unknown().optional(),
});
export type UiCardHtmlSubmission = z.infer<typeof uiCardHtmlSubmissionSchema>;

export const uiCardSubmissionSchema = z.discriminatedUnion("kind", [
  uiCardDecideSubmissionSchema,
  uiCardHtmlSubmissionSchema,
  uiCardSpecSubmissionSchema,
]);
export type UiCardSubmission = z.infer<typeof uiCardSubmissionSchema>;

export const uiCardExpiredReasonSchema = z.enum([
  "withdrawn",
  "thread_archived",
  "thread_deleted",
  "room_deleted",
]);
export type UiCardExpiredReason = z.infer<typeof uiCardExpiredReasonSchema>;

export const uiCardRecordSchema = z
  .object({
    cardId: uiCardIdSchema,
    scope: uiCardScopeSchema,
    kind: uiCardKindSchema,
    interactionMode: uiCardInteractionModeSchema,
    status: uiCardStatusSchema,
    payload: uiCardPayloadSchema,
    submission: uiCardSubmissionSchema.optional(),
    dismissedReason: z.string().max(UI_CARD_MAX_NOTE_LENGTH).optional(),
    expiredReason: uiCardExpiredReasonSchema.optional(),
    version: z.number().int().positive().optional(),
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
    submittedAt: timestampSchema.optional(),
    dismissedAt: timestampSchema.optional(),
    expiredAt: timestampSchema.optional(),
    receiptDeliveredAt: timestampSchema.optional(),
  })
  .superRefine((record, ctx) => {
    if (record.kind !== record.payload.kind) {
      ctx.addIssue({
        code: "custom",
        path: ["payload", "kind"],
        message: `Payload kind "${record.payload.kind}" does not match card kind "${record.kind}"`,
      });
    }
  });
export type UiCardRecord = z.infer<typeof uiCardRecordSchema>;

export const uiCardAssetMetaSchema = z.object({
  assetId: uiCardAssetIdSchema,
  cardId: uiCardIdSchema,
  mediaType: uiCardAssetMediaTypeSchema,
  fileName: z.string().min(1).max(256).optional(),
  byteLength: z.number().int().nonnegative().max(UI_CARD_MAX_ASSET_BYTES),
  sha256: z
    .string()
    .regex(SHA256_HEX_PATTERN, "Asset sha256 must be a 64-char lowercase hex string"),
  createdAt: timestampSchema,
});
export type UiCardAssetMeta = z.infer<typeof uiCardAssetMetaSchema>;

export const uiCardsListParamsSchema = z.object({
  threadId: hostThreadIdSchema.optional(),
  roomId: groupRoomIdSchema.optional(),
  status: uiCardStatusSchema.optional(),
});
export type UiCardsListParams = z.infer<typeof uiCardsListParamsSchema>;

export const uiCardsListResultSchema = z.object({
  cards: z.array(uiCardRecordSchema),
});
export type UiCardsListResult = z.infer<typeof uiCardsListResultSchema>;

export const uiCardsGetParamsSchema = z.object({
  cardId: uiCardIdSchema,
});
export type UiCardsGetParams = z.infer<typeof uiCardsGetParamsSchema>;

export const uiCardsGetResultSchema = z.object({
  card: uiCardRecordSchema.nullable(),
});
export type UiCardsGetResult = z.infer<typeof uiCardsGetResultSchema>;

export const uiCardsSubmitParamsSchema = z.object({
  cardId: uiCardIdSchema,
  submission: uiCardSubmissionSchema,
});
export type UiCardsSubmitParams = z.infer<typeof uiCardsSubmitParamsSchema>;

export const uiCardsSubmitResultSchema = z.object({
  card: uiCardRecordSchema,
});
export type UiCardsSubmitResult = z.infer<typeof uiCardsSubmitResultSchema>;

export const uiCardsDismissParamsSchema = z.object({
  cardId: uiCardIdSchema,
  reason: z.string().max(UI_CARD_MAX_NOTE_LENGTH).optional(),
});
export type UiCardsDismissParams = z.infer<typeof uiCardsDismissParamsSchema>;

export const uiCardsDismissResultSchema = z.object({
  card: uiCardRecordSchema,
});
export type UiCardsDismissResult = z.infer<typeof uiCardsDismissResultSchema>;

export const uiCardsWithdrawParamsSchema = z.object({
  cardId: uiCardIdSchema,
  reason: z.string().max(UI_CARD_MAX_NOTE_LENGTH).optional(),
});
export type UiCardsWithdrawParams = z.infer<typeof uiCardsWithdrawParamsSchema>;

export const uiCardsWithdrawResultSchema = z.object({
  card: uiCardRecordSchema,
});
export type UiCardsWithdrawResult = z.infer<typeof uiCardsWithdrawResultSchema>;

export const uiCardsReadAssetParamsSchema = z.object({
  assetId: uiCardAssetIdSchema,
});
export type UiCardsReadAssetParams = z.infer<typeof uiCardsReadAssetParamsSchema>;

export const uiCardsReadAssetResultSchema = z.object({
  assetId: uiCardAssetIdSchema,
  mediaType: uiCardAssetMediaTypeSchema,
  byteLength: z.number().int().nonnegative().max(UI_CARD_MAX_ASSET_BYTES),
  base64: z.string(),
});
export type UiCardsReadAssetResult = z.infer<typeof uiCardsReadAssetResultSchema>;

const SUMMARY_MAX_CHARS = 180;

function compactSingleLine(text: string, maxChars = SUMMARY_MAX_CHARS): string {
  const collapsed = text.replace(/\s+/gu, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function summarizeUnknownValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    const line = compactSingleLine(value);
    return line.length > 0 ? line : null;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  try {
    const serialized = JSON.stringify(value);
    return serialized ? compactSingleLine(serialized) : null;
  } catch {
    return null;
  }
}

function summarizeSpecState(
  state: Record<string, string | number | boolean | null | string[]>,
  action?: string,
): string | null {
  const parts: string[] = [];
  const entries = Object.entries(state);
  let nonEmptyCount = 0;
  for (const [key, value] of entries) {
    if (value === null) continue;
    let formatted: string;
    if (typeof value === "string") {
      formatted = compactSingleLine(value, 40);
      if (formatted.length === 0) continue;
    } else if (Array.isArray(value)) {
      const joined = value
        .map((item) => compactSingleLine(item, 24))
        .filter((item) => item.length > 0)
        .join(", ");
      if (joined.length === 0) continue;
      formatted = compactSingleLine(joined, 40);
    } else {
      formatted = String(value);
    }
    nonEmptyCount += 1;
    if (parts.length < 4) {
      parts.push(`${compactSingleLine(key, 32)}=${formatted}`);
    }
  }
  if (parts.length > 0) {
    const remaining = nonEmptyCount - parts.length;
    if (remaining > 0) {
      parts.push(`+${remaining}`);
    }
    return compactSingleLine(parts.join(" · "));
  }
  if (action) {
    const actionLine = compactSingleLine(action, 80);
    if (actionLine.length > 0) return actionLine;
  }
  return null;
}

/** Produce a compact, single-line human-readable summary for a UI Card's current state. */
export function summarizeUiCardSubmission(card: UiCardRecord): string {
  const { submission } = card;
  if (card.status === "submitted" && submission) {
    if (submission.kind === "decide") {
      const matched =
        card.payload.kind === "decide"
          ? card.payload.options.find((option) => option.id === submission.selectedOptionId)
          : undefined;
      const label = compactSingleLine(matched?.label ?? submission.selectedOptionId, 80);
      const note = submission.note ? compactSingleLine(submission.note, 90) : "";
      return note ? compactSingleLine(`${label} — ${note}`) : label;
    }
    if (submission.kind === "spec") {
      const explicit = submission.summary ? compactSingleLine(submission.summary) : "";
      if (explicit) return explicit;
      return summarizeSpecState(submission.state, submission.action) ?? "Submitted";
    }
    const htmlSummary = submission.summary ? compactSingleLine(submission.summary) : "";
    if (htmlSummary) return htmlSummary;
    const valueSummary = summarizeUnknownValue(submission.value);
    return valueSummary ?? "Submitted";
  }

  if (card.status === "dismissed") {
    const reason = card.dismissedReason ? compactSingleLine(card.dismissedReason, 140) : "";
    return reason ? `Dismissed: ${reason}` : "Dismissed";
  }

  if (card.status === "expired") {
    return card.expiredReason ? `Expired (${card.expiredReason})` : "Expired";
  }

  return compactSingleLine(card.payload.title);
}
