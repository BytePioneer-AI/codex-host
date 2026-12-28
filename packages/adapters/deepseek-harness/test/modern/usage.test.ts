import { describe, expect, it } from "vitest";

import { DEEPSEEK_V4_PROFILE } from "../../src/profiles/profile.js";
import type { ModernProjectionRow } from "../../src/modern/control-store.js";
import type { ModernJournalEvent } from "../../src/modern/journal.js";
import { modernSettlementCacheHitRate, parseModernTokenUsage } from "../../src/modern/usage.js";

describe("Modern native usage", () => {
  const totals = {
    uncachedInputTokens: 11,
    outputTokens: 7,
    cacheReadTokens: 3,
    cacheWriteTokens: 2,
  };

  it("maps disjoint buckets without inventing request, reasoning or context facts", () => {
    expect(parseModernTokenUsage({ value: totals, seq: 20 })).toEqual({
      inputTokens: 11,
      outputTokens: 7,
      cachedInputTokens: 3,
      cacheWriteInputTokens: 2,
    });
    expect(
      parseModernTokenUsage({
        value: Object.fromEntries(Object.keys(totals).map((key) => [key, 0])),
        seq: 21,
      }),
    ).toEqual({ inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0 });
  });

  it.each([
    undefined,
    null,
    {},
    { ...totals, cacheReadTokens: undefined },
    { ...totals, outputTokens: -1 },
    { ...totals, outputTokens: 0.5 },
    { ...totals, outputTokens: Number.MAX_SAFE_INTEGER + 1 },
    { ...totals, outputTokens: "7" },
  ])("treats absent or invalid native totals as unknown: %j", (value) => {
    const row = value === undefined ? undefined : ({ value, seq: 1 } as ModernProjectionRow);
    expect(parseModernTokenUsage(row)).toBeNull();
  });

  it("reads only settled request cache rates, keeping top-level usage authoritative", () => {
    const event: ModernJournalEvent = {
      seq: 3,
      time: 100,
      type: "assistant/message",
      surfaceOp: "append",
      data: {
        usage: { inputTokens: 11, outputTokens: 7, cacheReadTokens: 3, cacheWriteTokens: 2 },
        stream: [
          {
            type: "chunk",
            time: 100,
            chunk: {
              type: "usage",
              usage: { inputTokens: 0, outputTokens: 7, cacheReadTokens: 100 },
            },
          },
        ],
      },
    };
    expect(modernSettlementCacheHitRate(event, DEEPSEEK_V4_PROFILE)).toBe(18.75);
    expect(
      modernSettlementCacheHitRate(
        {
          ...event,
          surfaceOp: {
            op: "replace",
            startSeq: 1,
            endSeq: 2,
          },
        },
        DEEPSEEK_V4_PROFILE,
      ),
    ).toBeUndefined();
    expect(
      modernSettlementCacheHitRate(
        {
          ...event,
          data: {
            ...(event.data as Record<string, never>),
            usage: { inputTokens: "broken", outputTokens: 7 },
          },
        },
        DEEPSEEK_V4_PROFILE,
      ),
    ).toBeUndefined();
  });
});
