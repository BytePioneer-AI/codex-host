import type { GroupSystemNotice } from "@codexhost/shared-contracts";

const GROUP_FAILURE_REASON_MAX_LENGTH = 240;
const ANSI_ESCAPE_RE =
  /[\u001b\u009b](?:\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/gu;
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu;

export function sanitizeGroupFailureReason(
  raw: string | undefined,
  maxLength = GROUP_FAILURE_REASON_MAX_LENGTH,
): string {
  if (typeof raw !== "string") return "";
  const cleaned = raw
    .replace(ANSI_ESCAPE_RE, "")
    .replace(CONTROL_CHAR_RE, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!cleaned) return "";
  const chars = Array.from(cleaned);
  if (chars.length <= maxLength) return cleaned;
  if (maxLength <= 1) return "…";
  return `${chars
    .slice(0, maxLength - 1)
    .join("")
    .trimEnd()}…`;
}

export interface GroupSystemNoticePayload {
  readonly content: string;
  readonly systemNotice: GroupSystemNotice;
}

export type RelayLimitNoticeInput =
  | {
      readonly reason: "hop";
      readonly limit: number;
    }
  | {
      readonly reason: "budget";
      readonly limit: number;
      readonly used: number;
      readonly requested: number;
    };

export function buildRelayLimitSystemNotice(
  input: RelayLimitNoticeInput,
): GroupSystemNoticePayload {
  if (input.reason === "hop") {
    return {
      content: `Automatic relay reached the ${input.limit}-hop limit. Waiting for human input.`,
      systemNotice: {
        kind: "relay_limit",
        reason: "hop",
        limit: input.limit,
      },
    };
  }
  return {
    content: `Automatic relay reached the ${input.limit}-wake limit for this round (${input.used} used, ${input.requested} requested). Waiting for human input.`,
    systemNotice: {
      kind: "relay_limit",
      reason: "budget",
      limit: input.limit,
      used: input.used,
      requested: input.requested,
    },
  };
}

export function buildMemberFailureSystemNotice(
  displayName: string,
  rawReason: string | undefined,
): GroupSystemNoticePayload {
  const reason = sanitizeGroupFailureReason(rawReason);
  return {
    content: reason
      ? `${displayName} failed to reply: ${reason}`
      : `${displayName} failed to reply.`,
    systemNotice: {
      kind: "member_reply_failed",
      memberName: displayName,
      ...(reason ? { reason } : {}),
    },
  };
}
