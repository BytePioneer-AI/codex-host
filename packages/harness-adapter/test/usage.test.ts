import { describe, expect, it } from "vitest";

import { nativeUsageForPublication, parseHostUsage, parseHostUsageRequest } from "../src/index.js";

it("preserves and validates declarative Composer countdowns", () => {
  const composerIndicators = [{ kind: "countdown", id: "cache", expiresAtUnix: 1234 }];
  expect(parseHostUsage({ composerIndicators })).toEqual({ composerIndicators });
  expect(() =>
    parseHostUsage({ composerIndicators: [{ ...composerIndicators[0], kind: "action" }] }),
  ).toThrow();
});

describe("Harness Usage", () => {
  it("publishes only validated native fallback fields, without mutating the Adapter snapshot", () => {
    const native = {
      tokenUsageUnknown: true as const,
      contextUsagePercent: 20,
      totalCredits: 3,
      totalCostUsd: 0.1,
      sessionCacheHitRatePercent: 90,
      sessionCacheUsage: { inputTokens: 100, cachedInputTokens: 90 },
    };
    expect(nativeUsageForPublication(native)).toEqual({
      contextUsagePercent: 20,
      totalCredits: 3,
      totalCostUsd: 0.1,
    });
    expect(native).toHaveProperty("tokenUsageUnknown", true);
    expect(nativeUsageForPublication({ tokenUsageUnknown: true })).toBeNull();
    expect(nativeUsageForPublication({ cacheHitRatePercent: -1 })).toBeNull();
    expect(nativeUsageForPublication(null)).toBeNull();
  });
  it("accepts explicit unknown tokens alongside independent telemetry but rejects contradictory totals", () => {
    const usage = { tokenUsageUnknown: true, cacheHitRatePercent: 25 };
    expect(parseHostUsage(usage)).toEqual(usage);
    expect(parseHostUsage({ tokenUsageUnknown: true })).toEqual({ tokenUsageUnknown: true });
    expect(() => parseHostUsage({ tokenUsageUnknown: false })).toThrow();
    expect(() => parseHostUsage({ tokenUsageUnknown: true, inputTokens: 0 })).toThrow();
  });
  it("accepts complete normalized session cache totals independently of billing", () => {
    const sessionCacheUsage = { inputTokens: 100, cachedInputTokens: 40 };
    expect(parseHostUsage({ sessionCacheUsage })).toEqual({ sessionCacheUsage });
    expect(
      parseHostUsage({ sessionCacheUsage: { inputTokens: 0, cachedInputTokens: 0 } }),
    ).toBeDefined();
    for (const invalid of [
      null,
      {},
      { inputTokens: 100 },
      { inputTokens: 10, cachedInputTokens: 11 },
      { inputTokens: -1, cachedInputTokens: 0 },
      { inputTokens: 1.5, cachedInputTokens: 0 },
      { inputTokens: 100, cachedInputTokens: NaN },
    ]) {
      expect(() => parseHostUsage({ sessionCacheUsage: invalid })).toThrow();
    }
  });
  it.each(["outputTokensPerSecond", "apiOutputTokensPerSecond", "sessionOutputTokensPerSecond"])(
    "accepts fractional %s without relaxing token counts",
    (field) => {
      expect(parseHostUsage({ [field]: 42.7 })).toEqual({ [field]: 42.7 });
      expect(parseHostUsage({ [field]: 0 })).toEqual({ [field]: 0 });
      for (const rate of [-1, NaN, Infinity, "42.7"]) {
        expect(() => parseHostUsage({ [field]: rate })).toThrow();
      }
      expect(() => parseHostUsage({ outputTokens: 42.7 })).toThrow();
    },
  );
  it("accepts native credits and independent context percent without fake tokens", () => {
    expect(parseHostUsage({ totalCredits: 0.125, contextUsagePercent: 102 })).toEqual({
      totalCredits: 0.125,
      contextUsagePercent: 102,
    });
    for (const value of [-1, Infinity, NaN]) {
      expect(() => parseHostUsage({ totalCredits: value })).toThrow();
      expect(() => parseHostUsage({ contextUsagePercent: value })).toThrow();
    }
  });
  it("accepts reliable native aggregate and context fields", () => {
    const input = {
      inputTokens: 10,
      cachedInputTokens: 2,
      cacheWriteInputTokens: 1,
      outputTokens: 5,
      reasoningOutputTokens: 3,
      totalTokens: 21,
      totalCostUsd: 0.125,
      cacheHitRatePercent: 99.9,
      contextUsedTokens: 120,
      contextWindowTokens: 100,
    };

    expect(parseHostUsage(input)).toEqual(input);
  });

  it.each([
    null,
    {},
    { totalTokens: -1 },
    { totalTokens: 1.5 },
    { totalTokens: Number.MAX_SAFE_INTEGER + 1 },
    { totalCostUsd: Number.POSITIVE_INFINITY },
    { totalCostUsd: -0.1 },
    { cacheHitRatePercent: -0.1 },
    { cacheHitRatePercent: 100.1 },
    { cacheHitRatePercent: Number.NaN },
    { contextUsedTokens: 10 },
    { contextWindowTokens: 100 },
    { contextUsedTokens: 0, contextWindowTokens: 0 },
    { totalTokens: 10, nativePayload: {} },
  ])("rejects invalid snapshots %#", (input) => {
    expect(() => parseHostUsage(input)).toThrow();
  });

  it("accepts optional Claude.ai plan windows alongside cache hit rate and cost", () => {
    const input = {
      cacheHitRatePercent: 99,
      totalCostUsd: 1.373,
      planFiveHourUsedPercent: 45,
      planFiveHourResetsAtUnix: 1_756_130_400,
      planSevenDayUsedPercent: 12.5,
    };
    expect(parseHostUsage(input)).toEqual(input);
  });

  it("accepts a plan used percent with no reset", () => {
    expect(parseHostUsage({ planFiveHourUsedPercent: 45 })).toEqual({
      planFiveHourUsedPercent: 45,
    });
  });

  it.each([
    { planFiveHourResetsAtUnix: 1_756_130_400 },
    { planSevenDayResetsAtUnix: 1_756_130_400 },
    { planFiveHourUsedPercent: -0.1 },
    { planFiveHourUsedPercent: 100.1 },
    { planSevenDayUsedPercent: Number.NaN },
    { planFiveHourResetsAtUnix: -1, planFiveHourUsedPercent: 45 },
    { planFiveHourResetsAtUnix: 1.5, planFiveHourUsedPercent: 45 },
  ])("rejects invalid plan-window snapshots %#", (input) => {
    expect(() => parseHostUsage(input)).toThrow();
  });

  it("accepts Host-derived fields and ties costSource to a cost", () => {
    const usage = {
      totalCostUsd: 0.5,
      costSource: "publicPrice",
      sessionCacheHitRatePercent: 80,
      timeToFirstOutputMs: 1200,
    };
    expect(parseHostUsage(usage)).toEqual(usage);
    expect(() => parseHostUsage({ costSource: "native" })).toThrow();
    expect(() => parseHostUsage({ totalCostUsd: 1, costSource: "guess" })).toThrow();
    expect(
      parseHostUsage({ totalCostUsd: 1, costSource: "publicPrice", unpricedModels: ["auto"] }),
    ).toMatchObject({ unpricedModels: ["auto"] });
    expect(() =>
      parseHostUsage({ totalCostUsd: 1, costSource: "native", unpricedModels: ["auto"] }),
    ).toThrow();
    expect(() =>
      parseHostUsage({ totalCostUsd: 1, costSource: "publicPrice", unpricedModels: [] }),
    ).toThrow();
    expect(() => parseHostUsage({ sessionCacheHitRatePercent: 101 })).toThrow();
    expect(() => parseHostUsage({ timeToFirstOutputMs: 1.5 })).toThrow();
  });
});

describe("Harness Usage request", () => {
  const base = { requestId: "msg-1", inputTokens: 100, outputTokens: 20 };

  it("accepts a unified-convention request with explicit zero cache", () => {
    const request = {
      ...base,
      historical: true,
      model: "claude-sonnet-4-5",
      provider: "anthropic",
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      reasoningOutputTokens: 5,
      startedAtMs: 1_000,
      completedAtMs: 2_000,
    };
    expect(parseHostUsageRequest(request)).toEqual(request);
    expect(parseHostUsageRequest(base)).toEqual(base);
  });

  it.each([0, 15, 20])(
    "accepts timed output Tokens within the output total: %i",
    (timedOutputTokens) => {
      const request = { ...base, timedOutputTokens, startedAtMs: 1_000, completedAtMs: 2_000 };
      expect(parseHostUsageRequest(request)).toEqual(request);
    },
  );

  it.each([
    { ...base, timedOutputTokens: 15 },
    { ...base, timedOutputTokens: 15, startedAtMs: 1_000 },
    { ...base, timedOutputTokens: 15, completedAtMs: 2_000 },
    ...[-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "15", 21].map((timedOutputTokens) => ({
      ...base,
      timedOutputTokens,
      startedAtMs: 1_000,
      completedAtMs: 2_000,
    })),
    { ...base, requestId: "" },
    { ...base, inputTokens: undefined },
    { ...base, outputTokens: -1 },
    { ...base, cachedInputTokens: 80, cacheWriteInputTokens: 30 },
    { ...base, reasoningOutputTokens: 21 },
    { ...base, startedAtMs: 1 },
    { ...base, startedAtMs: 2, completedAtMs: 1 },
    { ...base, model: "" },
    { ...base, historical: "yes" },
    { ...base, turnId: "turn-1" },
  ])("rejects invalid requests: %#", (request) => {
    expect(() => parseHostUsageRequest(request)).toThrow();
  });
});
