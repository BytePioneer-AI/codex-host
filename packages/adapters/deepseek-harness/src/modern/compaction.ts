import type { HostItemOutcome, HostUsage } from "@codexhost/harness-adapter";

import {
  exactKeys,
  fail,
  nonNegativeInteger,
  positiveInteger,
  requiredOptionalKeys,
  requiredString,
  validateSeqArray,
} from "../profiles/validation.js";
import { validModernUsage } from "./usage.js";
import { isRecord } from "../projection.js";
import type { ModernProjectionRow } from "./control-store.js";
import { redactModernCredential } from "./wire.js";

export const MODERN_CONTEXT_PRESSURE_KEY = "contextPressure";

/** DSH reports automatic failure on the compaction, not necessarily on its Turn. */
export function modernCompactionOutcome(data: Readonly<Record<string, unknown>>): HostItemOutcome {
  return typeof data.error === "string"
    ? {
        status: "failed",
        error: {
          code: "nativeFailure",
          message: redactModernCredential(data.error),
          retryable: true,
        },
      }
    : { status: "succeeded" };
}

/** Prefer DSH's replacement-aware occupancy; never subtract from billing counters. */
export function withModernContextPressure(
  usage: HostUsage | null,
  row: ModernProjectionRow | undefined,
): HostUsage | null {
  if (!row || !isRecord(row.value)) return usage;
  const value = row.value;
  const tokens = value.projectedTokens ?? value.pressureTokens;
  const window = value.contextWindow;
  if (
    typeof tokens !== "number" ||
    !Number.isSafeInteger(tokens) ||
    tokens < 0 ||
    typeof window !== "number" ||
    !Number.isSafeInteger(window) ||
    window <= 0
  )
    return usage;
  return { ...usage, contextUsedTokens: tokens, contextWindowTokens: window };
}

export function validateCompaction(type: string, data: Record<string, unknown>): void {
  if (type === "compaction/start" || type === "compaction/end") {
    requiredOptionalKeys(
      data,
      ["compactionId", "turn"],
      type === "compaction/start" ? ["sourceCommandId"] : ["sourceCommandId", "error"],
    );
    requiredString(data.compactionId, "compaction id");
    if (data.turn !== null) positiveInteger(data.turn, "compaction turn");
    if (data.sourceCommandId !== undefined)
      requiredString(data.sourceCommandId, "compaction commandId");
    if (data.error !== undefined && typeof data.error !== "string") {
      fail("Modern history compaction error is malformed");
    }
    return;
  }
  if (type === "compaction/prune") {
    exactKeys(data, ["shadowedRange", "shadowedSeqs", "shadowedTokenCount"]);
    validateShadow(data);
    return;
  }
  requiredOptionalKeys(
    data,
    [
      "compactionId",
      "summary",
      "shadowedRange",
      "shadowedSeqs",
      "shadowedTokenCount",
      "provider",
      "model",
    ],
    [
      "sourceCommandId",
      "maxTokens",
      "usage",
      "rawOutput",
      "llmStreamCall",
      "omittedSeqs",
      "toolResultLimits",
    ],
  );
  requiredString(data.compactionId, "compaction summary id");
  requiredString(data.provider, "compaction summary provider");
  requiredString(data.model, "compaction summary model");
  if (!Array.isArray(data.summary)) fail("Modern history compaction summary is malformed");
  const shadowed = validateShadow(data);
  if (data.omittedSeqs !== undefined) {
    validateSeqArray(data.omittedSeqs, "compaction omittedSeqs");
    const remaining = new Set(shadowed);
    if (data.omittedSeqs.some((seq) => !remaining.delete(seq))) {
      fail("Modern history compaction omittedSeqs must be distinct shadowed nodes");
    }
  }
  if (data.toolResultLimits !== undefined) validateToolResultLimits(data.toolResultLimits);
  if (data.maxTokens !== undefined) positiveInteger(data.maxTokens, "compaction maxTokens");
  if (data.usage !== undefined && !validModernUsage(data.usage))
    fail("Modern history usage is malformed");
  if (data.rawOutput !== undefined && !Array.isArray(data.rawOutput)) {
    fail("Modern history compaction rawOutput is malformed");
  }
  if (data.llmStreamCall !== undefined && data.llmStreamCall !== true) {
    fail("Modern history compaction llmStreamCall is malformed");
  }
}

function validateShadow(data: Record<string, unknown>): number[] {
  if (!isRecord(data.shadowedRange)) fail("Modern history compaction shadowedRange is malformed");
  exactKeys(data.shadowedRange, ["start", "end"]);
  nonNegativeInteger(data.shadowedRange.start, "compaction shadow start");
  nonNegativeInteger(data.shadowedRange.end, "compaction shadow end");
  validateSeqArray(data.shadowedSeqs, "compaction shadowedSeqs");
  nonNegativeInteger(data.shadowedTokenCount, "compaction shadowedTokenCount");
  return data.shadowedSeqs;
}

function validateToolResultLimits(value: unknown): void {
  if (!isRecord(value)) fail("Modern history compaction toolResultLimits is malformed");
  exactKeys(value, ["thresholdChars", "headChars", "tailChars"]);
  const threshold = positiveInteger(value.thresholdChars, "compaction thresholdChars");
  const head = nonNegativeInteger(value.headChars, "compaction headChars");
  const tail = nonNegativeInteger(value.tailChars, "compaction tailChars");
  // DSH compaction-basic includes the 39-character prune marker in the budget.
  if (head + 39 + tail > threshold) fail("Modern history compaction cut exceeds thresholdChars");
}
