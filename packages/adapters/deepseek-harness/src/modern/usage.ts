import type { HostUsage } from "@codexhost/harness-adapter";

import { isRecord, parseDeepSeekUsage } from "../projection.js";
import type { DeepSeekModernProfile } from "../profiles/profile.js";
import { nonNegativeSafeInteger } from "../profiles/validation.js";
import type { ModernProjectionRow } from "./control-store.js";
import type { ModernJournalEvent } from "./journal.js";

export const MODERN_TOKEN_USAGE_KEY = "tokenUsage";

/** Native totals replace the previous observation; they are never added by Host. */
export function parseModernTokenUsage(row: ModernProjectionRow | undefined): HostUsage | null {
  const value = row?.value;
  if (
    !isRecord(value) ||
    !nonNegativeSafeInteger(value.uncachedInputTokens) ||
    !nonNegativeSafeInteger(value.outputTokens) ||
    !nonNegativeSafeInteger(value.cacheReadTokens) ||
    !nonNegativeSafeInteger(value.cacheWriteTokens)
  ) {
    return null;
  }
  return {
    inputTokens: value.uncachedInputTokens,
    outputTokens: value.outputTokens,
    cachedInputTokens: value.cacheReadTokens,
    cacheWriteInputTokens: value.cacheWriteTokens,
  };
}

/** Only the latest request rate needs journal telemetry; cumulative buckets belong to DSH. */
export function modernSettlementCacheHitRate(
  event: ModernJournalEvent,
  profile: DeepSeekModernProfile,
): number | undefined {
  if (
    (event.type !== "assistant/attempt" && event.type !== "assistant/message") ||
    (event.type === "assistant/message" && event.surfaceOp !== "append") ||
    !isRecord(event.data)
  ) {
    return undefined;
  }
  const raw = profile.settlementUsage(event.data);
  if (!validModernUsage(raw)) {
    return undefined;
  }
  return parseDeepSeekUsage(raw)?.cacheHitRatePercent;
}

export function validModernUsage(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) {
    return false;
  }
  const fields = [
    "inputTokens",
    "outputTokens",
    "totalTokens",
    "cacheReadTokens",
    "cacheWriteTokens",
    "reasoningTokens",
  ] as const;
  if (
    Reflect.ownKeys(value).some((key) => typeof key !== "string" || !fields.includes(key as never))
  ) {
    return false;
  }
  if (!nonNegativeSafeInteger(value.inputTokens) || !nonNegativeSafeInteger(value.outputTokens)) {
    return false;
  }
  return fields
    .slice(2)
    .every((field) => value[field] === undefined || nonNegativeSafeInteger(value[field]));
}
