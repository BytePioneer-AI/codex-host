import type { UsageStatisticsSession } from "@codexhost/shared-contracts";
import { describe, expect, it } from "vitest";

import { consoleMessages } from "../src/console/messages.js";
import { buildSessionRunReceipt } from "../src/console/receipt.js";

function session(extra: Partial<UsageStatisticsSession> = {}): UsageStatisticsSession {
  return {
    harness: "pi",
    sessionId: "session-1",
    project: null,
    models: ["model-1"],
    firstAtMs: 1_000,
    lastAtMs: 2_000,
    requests: 1,
    inputTokens: 100,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    cacheKnownInputTokens: 100,
    cacheHitCachedInputTokens: 0,
    cacheHitInputTokens: 0,
    outputTokens: 20,
    reasoningOutputTokens: 0,
    costUsd: 1,
    unpricedRequests: 0,
    unmeteredRequests: 0,
    ...extra,
  };
}

function receipt(value: UsageStatisticsSession) {
  const messages = consoleMessages("en").usageStatistics;
  return buildSessionRunReceipt({
    session: value,
    messages,
    locale: "en",
    timeZone: "UTC",
    harnessName: (id) => id,
    modelName: (id) => id,
    projectName: (id) => id,
  });
}

describe("usage session receipts", () => {
  it("keeps current-session and descendant incompleteness distinct", () => {
    const result = receipt(
      session({ incomplete: true, subagentIncomplete: true, missingSubagentCount: 1 }),
    );

    expect(result.summary).toEqual(
      expect.arrayContaining([
        {
          label: "Session incomplete",
          value: "Some session usage or pricing is missing.",
        },
        {
          label: "Incomplete",
          value: "1 subagent(s) missing usage data",
        },
      ]),
    );
    expect(result.totalValue).toBe("≥$1.00");
  });
});
