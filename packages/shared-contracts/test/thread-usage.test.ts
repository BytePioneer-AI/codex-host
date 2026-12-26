import { describe, expect, it } from "vitest";

import {
  accountBalanceSnapshotSchema,
  accountCreditBalanceSchema,
  accountCreditsSnapshotSchema,
  formatAccountBalance,
  formatAccountBalanceAmount,
  formatAccountCreditBalance,
  threadUsageInspectionParamsSchema,
  threadUsageInspectionSchema,
  threadUsageSnapshotSchema,
} from "@codexhost/shared-contracts";

describe("Thread Usage contracts", () => {
  it("keeps session average output speed independent of Turn and API speed", () => {
    const usage = {
      sessionOutputTokensPerSecond: 40,
      outputTokensPerSecond: 25.1,
      apiOutputTokensPerSecond: 10,
    };
    expect(threadUsageSnapshotSchema.parse(usage)).toEqual(usage);
    expect(threadUsageSnapshotSchema.parse({ sessionOutputTokensPerSecond: 0 })).toEqual({
      sessionOutputTokensPerSecond: 0,
    });
    for (const value of [-1, Infinity, NaN, "40"])
      expect(
        threadUsageSnapshotSchema.safeParse({ sessionOutputTokensPerSecond: value }).success,
      ).toBe(false);
  });
  it("accepts only bounded, localized countdown indicators", () => {
    const indicator = {
      kind: "countdown",
      id: "cache",
      expiresAtUnix: 1234,
      label: { en: "Prompt cache", "zh-CN": "提示词缓存" },
      tooltip: { en: "Cache" },
    };
    expect(threadUsageSnapshotSchema.parse({ composerIndicators: [indicator] })).toEqual({
      composerIndicators: [indicator],
    });
    expect(threadUsageSnapshotSchema.parse({ composerIndicators: [] })).toEqual({
      composerIndicators: [],
    });
    for (const invalid of [
      { ...indicator, kind: "button" },
      { ...indicator, expiresAtUnix: -1 },
      { ...indicator, expiresAtUnix: 1.5 },
      { ...indicator, id: "x".repeat(65) },
      { ...indicator, label: { "zh-CN": "缓存" } },
      { ...indicator, label: { en: "x".repeat(257) } },
      { ...indicator, tooltip: { en: "x".repeat(1025) } },
      { ...indicator, onClick: "run" },
    ])
      expect(threadUsageSnapshotSchema.safeParse({ composerIndicators: [invalid] }).success).toBe(
        false,
      );
    expect(
      threadUsageSnapshotSchema.safeParse({ composerIndicators: [indicator, indicator] }).success,
    ).toBe(false);
    expect(
      threadUsageSnapshotSchema.safeParse({
        composerIndicators: [indicator, { ...indicator, id: "two" }, { ...indicator, id: "three" }],
      }).success,
    ).toBe(false);
  });
  it("keeps API average speed separate from generation TPS", () => {
    const usage = {
      apiOutputTokensPerSecond: 82.4,
      totalCostUsd: 0.09920104,
      costSource: "native",
    };
    expect(threadUsageInspectionSchema.parse({ threadId: "grok", usage }).usage).toEqual(usage);
    for (const value of [-1, NaN, Infinity, "82.4"]) {
      expect(threadUsageSnapshotSchema.safeParse({ apiOutputTokensPerSecond: value }).success).toBe(
        false,
      );
    }
  });
  it("carries credits and independent context percent through usage inspection", () => {
    const usage = { totalCredits: 0.125, contextUsagePercent: 102 };
    expect(threadUsageInspectionSchema.parse({ threadId: "kiro", usage }).usage).toEqual(usage);
    for (const value of [-1, Infinity, NaN]) {
      expect(threadUsageSnapshotSchema.safeParse({ totalCredits: value }).success).toBe(false);
      expect(threadUsageSnapshotSchema.safeParse({ contextUsagePercent: value }).success).toBe(
        false,
      );
    }
  });
  it("accepts reliable cache and cost fields", () => {
    const usage = {
      cachedInputTokens: 32_000,
      cacheWriteInputTokens: 1_200,
      cacheHitRatePercent: 99.9,
      totalCostUsd: 0.168,
      contextUsedTokens: 31_200,
      contextWindowTokens: 128_000,
    };
    expect(threadUsageSnapshotSchema.parse(usage)).toEqual(usage);
    expect(threadUsageInspectionSchema.parse({ threadId: "thread-usage", usage })).toEqual({
      threadId: "thread-usage",
      usage,
    });
    expect(
      threadUsageInspectionSchema.parse({
        threadId: "thread-usage",
        usage,
        accountCredits: {
          usedPercent: 33,
          resetsAt: "2026-08-20T03:32:07.498525+00:00",
          periodType: "weekly",
          resetCredits: {
            availableCount: 2,
            nextExpiresAt: "2026-09-12T12:00:00.000Z",
            expiresAt: ["2026-09-12T12:00:00.000Z", "2026-09-18T08:00:00.000Z"],
          },
        },
      }),
    ).toMatchObject({
      accountCredits: {
        usedPercent: 33,
        periodType: "weekly",
        resetCredits: {
          availableCount: 2,
          nextExpiresAt: "2026-09-12T12:00:00.000Z",
          expiresAt: ["2026-09-12T12:00:00.000Z", "2026-09-18T08:00:00.000Z"],
        },
      },
    });
  });

  it.each([
    { cacheHitRatePercent: 100.1 },
    { totalCostUsd: -0.1 },
    { contextUsedTokens: 10 },
    { contextWindowTokens: 100 },
    {},
  ])("rejects invalid or incomplete snapshots: %#", (usage) => {
    expect(threadUsageSnapshotSchema.safeParse(usage).success).toBe(false);
  });

  it("rejects undeclared fields", () => {
    expect(
      threadUsageSnapshotSchema.safeParse({ totalCostUsd: 0.1, nativeCost: 0.2 }).success,
    ).toBe(false);
  });

  it("accepts only the fixed exact refresh mode", () => {
    expect(
      threadUsageInspectionParamsSchema.parse({ threadId: "thread-usage", refresh: "exact" }),
    ).toEqual({ threadId: "thread-usage", refresh: "exact" });
    expect(
      threadUsageInspectionParamsSchema.safeParse({ threadId: "thread-usage", refresh: "newer" })
        .success,
    ).toBe(false);
  });

  it("accepts optional Claude.ai plan windows and passes them through inspection", () => {
    const usage = {
      cacheHitRatePercent: 99,
      totalCostUsd: 1.373,
      planFiveHourUsedPercent: 45,
      planFiveHourResetsAtUnix: 1_756_130_400,
    };
    expect(threadUsageSnapshotSchema.parse(usage)).toEqual(usage);
    expect(threadUsageInspectionSchema.parse({ threadId: "thread-usage", usage })).toEqual({
      threadId: "thread-usage",
      usage,
    });
  });

  it("accepts a seven-day window without a five-hour window", () => {
    const usage = { planSevenDayUsedPercent: 12.5 };
    expect(threadUsageSnapshotSchema.parse(usage)).toEqual(usage);
  });

  it.each([
    { planFiveHourResetsAtUnix: 1_756_130_400 },
    { planSevenDayResetsAtUnix: 1_756_130_400 },
    { planFiveHourUsedPercent: 100.1 },
    { planFiveHourResetsAtUnix: -1, planFiveHourUsedPercent: 45 },
  ])("rejects invalid plan-window snapshots: %#", (usage) => {
    expect(threadUsageSnapshotSchema.safeParse(usage).success).toBe(false);
  });

  it("accepts Host-derived metering fields", () => {
    const usage = {
      totalCostUsd: 1.25,
      costSource: "publicPrice",
      sessionCacheHitRatePercent: 62.5,
      timeToFirstOutputMs: 840,
    };
    expect(threadUsageSnapshotSchema.parse(usage)).toEqual(usage);
    expect(threadUsageSnapshotSchema.safeParse({ costSource: "native" }).success).toBe(false);
    expect(
      threadUsageSnapshotSchema.safeParse({
        totalCostUsd: 1,
        costSource: "publicPrice",
        unpricedModels: ["auto"],
      }).success,
    ).toBe(true);
    expect(
      threadUsageSnapshotSchema.safeParse({
        totalCostUsd: 1,
        costSource: "native",
        unpricedModels: ["auto"],
      }).success,
    ).toBe(false);
  });

  it("supports coexisting and standalone creditBalance on accountCreditsSnapshotSchema", () => {
    const withWindow = accountCreditsSnapshotSchema.parse({
      usedPercent: 0,
      periodType: "monthly",
      resetsAt: "2026-12-23T12:00:00.000Z",
      creditBalance: { balance: 62103.09905 },
    });
    expect(withWindow.creditBalance).toEqual({ balance: 62103.09905 });

    const unlimitedOnly = accountCreditsSnapshotSchema.parse({
      periodType: "unknown",
      creditBalance: { unlimited: true },
    });
    expect(unlimitedOnly.usedPercent).toBeUndefined();
    expect(unlimitedOnly.creditBalance).toEqual({ unlimited: true });

    const sharedPoolOnly = accountCreditsSnapshotSchema.parse({
      periodType: "unknown",
      creditBalance: { balance: null },
    });
    expect(sharedPoolOnly.creditBalance).toEqual({ balance: null });

    // Legacy percentage snapshot without creditBalance stays valid.
    expect(
      accountCreditsSnapshotSchema.parse({
        usedPercent: 25,
        periodType: "five_hour",
      }),
    ).toEqual({ usedPercent: 25, periodType: "five_hour" });

    // Rejects invalid creditBalance or snapshot missing both usedPercent and creditBalance.
    expect(accountCreditBalanceSchema.safeParse({ balance: 0 }).success).toBe(false);
    expect(accountCreditBalanceSchema.safeParse({ balance: -5 }).success).toBe(false);
    expect(accountCreditBalanceSchema.safeParse({}).success).toBe(false);
    expect(accountCreditsSnapshotSchema.safeParse({ periodType: "monthly" }).success).toBe(false);
  });

  it("formats creditBalance consistently for zh-CN and en-US", () => {
    expect(formatAccountCreditBalance({ balance: 62103.09905 }, "zh-CN")).toBe("62,104");
    expect(formatAccountCreditBalance({ balance: 62103.09905 }, "en-US")).toBe("62,104");
    expect(formatAccountCreditBalance({ unlimited: true }, "zh-CN")).toBe("无限额度");
    expect(formatAccountCreditBalance({ unlimited: true }, "en-US")).toBe("Unlimited");
    expect(formatAccountCreditBalance({ balance: null }, "zh-CN")).toBe("可用");
    expect(formatAccountCreditBalance({ balance: null }, "en-US")).toBe("Available");
    expect(formatAccountCreditBalance(null, "en-US")).toBeNull();
  });

  it("parses credit-denominated account balances using the existing currency field", () => {
    const creditsBalance = { amount: 355.14, currency: "credits" };
    expect(accountBalanceSnapshotSchema.parse(creditsBalance)).toEqual(creditsBalance);
    expect(accountBalanceSnapshotSchema.parse({ amount: 0, currency: "credits" })).toEqual({
      amount: 0,
      currency: "credits",
    });
    expect(
      threadUsageInspectionSchema.parse({
        threadId: "workbuddy-thread",
        usage: null,
        accountCreditsSupported: true,
        accountBalance: creditsBalance,
      }).accountBalance,
    ).toEqual(creditsBalance);
    // Fiat balance stays unchanged.
    expect(accountBalanceSnapshotSchema.parse({ amount: 12.34, currency: "CNY" })).toEqual({
      amount: 12.34,
      currency: "CNY",
    });
    for (const invalid of [
      { ...creditsBalance, unit: "credits" },
      { ...creditsBalance, extra: true },
      { amount: -1, currency: "credits" },
    ]) {
      expect(accountBalanceSnapshotSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it("formats credits-denominated balances without a currency symbol and keeps fiat unchanged", () => {
    const balance = { amount: 355.14, currency: "credits" } as const;
    expect(formatAccountBalanceAmount(balance, "zh-CN")).toBe("355.14");
    expect(formatAccountBalanceAmount(balance, "en-US")).toBe("355.14");
    expect(formatAccountBalance(balance, "zh-CN")).toBe("355.14 积分");
    expect(formatAccountBalance(balance, "zh-TW")).toBe("355.14 积分");
    expect(formatAccountBalance(balance, "en")).toBe("355.14 credits");
    expect(formatAccountBalance(balance, "en-US")).toBe("355.14 credits");
    expect(formatAccountBalance({ amount: 0, currency: "credits" }, "zh-CN")).toBe("0 积分");
    expect(formatAccountBalance({ amount: 0, currency: "credits" }, "en-US")).toBe("0 credits");
    expect(formatAccountBalance({ amount: 1234.5, currency: "credits" }, "en-US")).toBe(
      "1,234.5 credits",
    );
    expect(formatAccountBalance({ amount: 166.9, currency: "credits" }, "zh-CN")).toBe(
      "166.9 积分",
    );

    expect(formatAccountBalanceAmount({ amount: 12.34, currency: "CNY" }, "zh-CN")).toBe("¥12.34");
    expect(formatAccountBalanceAmount({ amount: 3, currency: "USD" }, "en")).toBe("$3.00");
    expect(formatAccountBalance({ amount: 3, currency: "USD" }, "en")).toBe("$3.00");
    expect(formatAccountBalanceAmount({ amount: 1.5, currency: "not-a-code" }, "en")).toBe(
      "1.50 not-a-code",
    );
  });
});
