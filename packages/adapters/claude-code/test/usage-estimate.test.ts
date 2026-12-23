import { describe, expect, it } from "vitest";

import { estimateClaudeRequestCostUsd } from "../src/usage-estimate.js";

const usage = {
  requestId: "request-1",
  model: "claude-sonnet-4-6",
  provider: "firstParty",
  inputTokens: 100_000,
  outputTokens: 10_000,
  cacheCreationInputTokens: 20_000,
  cacheReadInputTokens: 500_000,
} as const;

describe("Claude request cost estimate", () => {
  it("prices actual first-party Sonnet request attribution including cache categories", () => {
    expect(estimateClaudeRequestCostUsd(usage)).toBeCloseTo(0.3 + 0.075 + 0.15 + 0.15, 12);
  });

  it("prices Claude Opus 5 at the Opus tier", () => {
    expect(estimateClaudeRequestCostUsd({ ...usage, model: "claude-opus-5" })).toBeCloseTo(
      0.5 + 0.125 + 0.25 + 0.25,
      12,
    );
  });

  it("prices Claude Fable 5 and Claude Fable 5.1 apart on their cache read rate", () => {
    expect(estimateClaudeRequestCostUsd({ ...usage, model: "claude-fable-5" })).toBeCloseTo(
      1 + 0.25 + 0.5 + 0.5,
      12,
    );
    expect(estimateClaudeRequestCostUsd({ ...usage, model: "claude-fable-5-1" })).toBeCloseTo(
      1 + 0.25 + 0.125 + 0.5,
      12,
    );
  });

  it("does not price an unknown model or third-party Provider", () => {
    const usageWithoutModel = {
      requestId: usage.requestId,
      provider: usage.provider,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheCreationInputTokens: usage.cacheCreationInputTokens,
      cacheReadInputTokens: usage.cacheReadInputTokens,
    };
    const usageWithoutProvider = {
      requestId: usage.requestId,
      model: usage.model,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheCreationInputTokens: usage.cacheCreationInputTokens,
      cacheReadInputTokens: usage.cacheReadInputTokens,
    };

    expect(estimateClaudeRequestCostUsd({ ...usage, model: "custom-model" })).toBeUndefined();
    expect(estimateClaudeRequestCostUsd({ ...usage, provider: "bedrock" })).toBeUndefined();
    expect(estimateClaudeRequestCostUsd(usageWithoutProvider)).toBeUndefined();
    expect(estimateClaudeRequestCostUsd(usageWithoutModel)).toBeUndefined();
  });

  it("prices official Claude 3.7 Sonnet and Claude 3.5 Haiku model IDs", () => {
    expect(
      estimateClaudeRequestCostUsd({ ...usage, model: "claude-3-7-sonnet-20250219" }),
    ).toBeCloseTo(0.3 + 0.075 + 0.15 + 0.15, 12);
    expect(
      estimateClaudeRequestCostUsd({ ...usage, model: "claude-3-5-haiku-20241022" }),
    ).toBeCloseTo(0.08 + 0.02 + 0.04 + 0.04, 12);
    expect(
      estimateClaudeRequestCostUsd({ ...usage, model: "claude-haiku-4-5-20251001" }),
    ).toBeCloseTo(0.1 + 0.025 + 0.05 + 0.05, 12);
  });
});
