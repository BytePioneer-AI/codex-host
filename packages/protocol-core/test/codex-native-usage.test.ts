import { describe, expect, it } from "vitest";

import {
  observeCodexRateLimitResetCredits,
  observeCodexRateLimitSnapshot,
  observeCodexRateLimits,
  parseCodexResetCreditExpiries,
  projectCodexRateLimitSnapshotToCredits,
  projectCodexRateLimitsToCredits,
} from "../src/codex-native-usage.js";

describe("Codex native Usage observations", () => {
  it("maps account rate-limit windows to the existing five-hour and seven-day fields", () => {
    expect(
      observeCodexRateLimits({
        id: "internal",
        result: {
          rateLimits: {
            primary: { usedPercent: 2, windowDurationMins: 300, resetsAt: 1_800 },
            secondary: { usedPercent: 8, windowDurationMins: 10_080, resetsAt: 2_400 },
          },
          rateLimitsByLimitId: null,
        },
      }),
    ).toEqual({
      planFiveHourUsedPercent: 2,
      planFiveHourResetsAtUnix: 1_800,
      planSevenDayUsedPercent: 8,
      planSevenDayResetsAtUnix: 2_400,
    });
  });

  it("ignores model-specific buckets and keeps only the generic account limit", () => {
    expect(
      observeCodexRateLimits({
        id: "internal",
        result: {
          rateLimits: {
            primary: { usedPercent: 11, windowDurationMins: 10_080, resetsAt: 3_000 },
            secondary: null,
          },
          rateLimitsByLimitId: {
            codex_model: {
              primary: { usedPercent: 4, windowDurationMins: 300, resetsAt: 4_000 },
              secondary: { usedPercent: 12, windowDurationMins: 10_080, resetsAt: 5_000 },
            },
          },
        },
      }),
    ).toEqual({
      planSevenDayUsedPercent: 11,
      planSevenDayResetsAtUnix: 3_000,
    });
  });

  it("ignores model-specific rolling notifications", () => {
    expect(
      observeCodexRateLimits({
        method: "account/rateLimits/updated",
        params: {
          rateLimits: {
            limitId: "codex_spark",
            primary: { usedPercent: 4, windowDurationMins: 300, resetsAt: 4_000 },
            secondary: { usedPercent: 12, windowDurationMins: 10_080, resetsAt: 5_000 },
          },
        },
      }),
    ).toBeNull();
  });

  it("accepts a generic rolling notification with only a weekly window", () => {
    expect(
      observeCodexRateLimits({
        method: "account/rateLimits/updated",
        params: {
          rateLimits: {
            limitId: "codex",
            primary: null,
            secondary: { usedPercent: 12, windowDurationMins: 10_080, resetsAt: 5_000 },
          },
        },
      }),
    ).toEqual({
      planSevenDayUsedPercent: 12,
      planSevenDayResetsAtUnix: 5_000,
    });
  });

  it("projects generic Codex windows into the shared Credits snapshot", () => {
    expect(
      projectCodexRateLimitsToCredits({
        planFiveHourUsedPercent: 15,
        planFiveHourResetsAtUnix: 1_800,
        planSevenDayUsedPercent: 25,
        planSevenDayResetsAtUnix: 2_400,
      }),
    ).toEqual({
      usedPercent: 15,
      periodType: "five_hour",
      resetsAt: new Date(1_800 * 1000).toISOString(),
      productUsage: [
        {
          product: "7-day window",
          periodType: "seven_day",
          usagePercent: 25,
          resetsAt: new Date(2_400 * 1000).toISOString(),
        },
      ],
    });
  });

  it("reads banked reset cards and the soonest available expiry", () => {
    expect(
      observeCodexRateLimitResetCredits({
        id: "internal",
        result: {
          rateLimits: { primary: { usedPercent: 2, windowDurationMins: 300 } },
          rateLimitResetCredits: {
            availableCount: 2,
            credits: [
              {
                id: "later",
                resetType: "codexRateLimits",
                status: "available",
                grantedAt: 1_000,
                expiresAt: 4_000,
                title: "Full reset",
                description: null,
              },
              {
                id: "soon",
                resetType: "codexRateLimits",
                status: "available",
                grantedAt: 1_100,
                expiresAt: 2_400,
                title: "Full reset",
                description: null,
              },
              {
                id: "used",
                resetType: "codexRateLimits",
                status: "redeemed",
                grantedAt: 900,
                expiresAt: 1_200,
                title: "Full reset",
                description: null,
              },
            ],
          },
        },
      }),
    ).toEqual({
      availableCount: 2,
      nextExpiresAtUnix: 2_400,
      expiresAtUnix: [2_400, 4_000],
    });
  });

  it("omits reset cards when none are available", () => {
    expect(
      observeCodexRateLimitResetCredits({
        result: { rateLimitResetCredits: { availableCount: 0, credits: [] } },
      }),
    ).toBeNull();
  });

  it("projects reset-card inventory onto the Credits snapshot", () => {
    expect(
      projectCodexRateLimitsToCredits(
        {
          planFiveHourUsedPercent: 15,
          planFiveHourResetsAtUnix: 1_800,
        },
        { availableCount: 2, nextExpiresAtUnix: 2_400, expiresAtUnix: [2_400, 4_000] },
      ),
    ).toEqual({
      usedPercent: 15,
      periodType: "five_hour",
      resetsAt: new Date(1_800 * 1000).toISOString(),
      resetCredits: {
        availableCount: 2,
        nextExpiresAt: new Date(2_400 * 1000).toISOString(),
        expiresAt: [new Date(2_400 * 1000).toISOString(), new Date(4_000 * 1000).toISOString()],
      },
    });
  });

  it("projects a weekly-only Codex account without inventing a five-hour window", () => {
    expect(
      projectCodexRateLimitsToCredits({
        planSevenDayUsedPercent: 41,
        planSevenDayResetsAtUnix: 2_400,
      }),
    ).toEqual({
      usedPercent: 41,
      periodType: "seven_day",
      resetsAt: new Date(2_400 * 1000).toISOString(),
    });
  });

  it("parses Free 30-day monthly window and Credits balance from app-server camelCase and wham/usage snake_case", () => {
    const nowMs = Date.UTC(2026, 11, 15, 10, 0, 0);
    const whamFree = observeCodexRateLimitSnapshot(
      {
        plan_type: "free",
        rate_limit: {
          primary_window: {
            used_percent: 0,
            limit_window_seconds: 2_592_000,
            reset_after_seconds: 707_582,
          },
          secondary_window: null,
        },
        credits: {
          has_credits: true,
          unlimited: false,
          balance: "62103.0990500000",
        },
      },
      { nowMs },
    );
    expect(whamFree).toEqual({
      planType: "free",
      primary: {
        usedPercent: 0,
        periodType: "monthly",
        windowDurationMins: 43_200,
        resetsAtUnix: Math.floor(nowMs / 1_000) + 707_582,
      },
      secondary: null,
      creditBalance: { balance: 62103.09905 },
    });
    expect(projectCodexRateLimitSnapshotToCredits(whamFree)).toEqual({
      usedPercent: 0,
      periodType: "monthly",
      resetsAt: new Date((Math.floor(nowMs / 1_000) + 707_582) * 1_000).toISOString(),
      creditBalance: { balance: 62103.09905 },
    });

    // app-server camelCase Free account with 43,200 mins monthly window and zero balance ignored.
    const appServerFree = observeCodexRateLimitSnapshot({
      result: {
        rateLimits: {
          planType: "free",
          primary: { usedPercent: 18, windowDurationMins: 43_200, resetsAt: 1_900_000_000 },
          secondary: null,
          credits: { hasCredits: true, unlimited: false, balance: "0" },
        },
      },
    });
    expect(appServerFree?.primary?.periodType).toBe("monthly");
    expect(appServerFree?.creditBalance).toBeNull();
    // HostUsage remains strictly 5h/7d only so legacy session stats are unaffected.
    expect(
      observeCodexRateLimits({
        result: {
          rateLimits: {
            primary: { usedPercent: 18, windowDurationMins: 43_200, resetsAt: 1_900_000_000 },
          },
        },
      }),
    ).toBeNull();
  });

  it("handles credits-only, unlimited, shared pool (balance: null), daily, and spend_control.individual_limit fallback", () => {
    const unlimited = observeCodexRateLimitSnapshot({
      result: {
        rateLimits: {
          primary: null,
          secondary: null,
          credits: { hasCredits: false, unlimited: true, balance: null },
        },
      },
    });
    expect(projectCodexRateLimitSnapshotToCredits(unlimited)).toEqual({
      periodType: "unknown",
      creditBalance: { unlimited: true },
    });

    const sharedPool = observeCodexRateLimitSnapshot({
      rate_limit: null,
      credits: { has_credits: true, unlimited: false, balance: null },
    });
    expect(projectCodexRateLimitSnapshotToCredits(sharedPool)).toEqual({
      periodType: "unknown",
      creditBalance: { balance: null },
    });

    const daily = observeCodexRateLimitSnapshot({
      rate_limit: {
        primary_window: { used_percent: 35, limit_window_seconds: 86_400, reset_at: 2_000 },
      },
      credits: { has_credits: false, unlimited: false, balance: null },
    });
    expect(daily?.primary?.periodType).toBe("daily");

    const spendControl = observeCodexRateLimitSnapshot({
      plan_type: "ent26",
      rate_limit: { primary_window: null, secondary_window: null },
      spend_control: {
        individual_limit: {
          used: 45,
          limit: 100,
          unit: "usd",
          resets_at: 3_600,
        },
      },
      credits: { has_credits: true, unlimited: false, balance: "0.00" },
    });
    expect(projectCodexRateLimitSnapshotToCredits(spendControl)).toEqual({
      usedPercent: 45,
      periodType: "unknown",
      label: "Spending limit",
      localizations: { "zh-CN": { label: "消费限额" } },
      used: 45,
      limit: 100,
      unit: "USD",
      resetsAt: new Date(3_600 * 1_000).toISOString(),
    });
  });

  it("parses snake_case rate_limit_reset_credits and second-stage expiry arrays", () => {
    expect(
      observeCodexRateLimitResetCredits({
        rate_limit_reset_credits: { available_count: 2 },
      }),
    ).toEqual({ availableCount: 2 });

    expect(
      parseCodexResetCreditExpiries([
        { id: "c2", status: "available", expires_at: "2026-12-20T00:00:00.000Z" },
        { id: "c1", status: "available", expires_at: 1_797_000_000 },
        { id: "c3", status: "redeemed", expires_at: 1_796_000_000 },
      ]),
    ).toEqual([1_797_000_000, Math.floor(Date.parse("2026-12-20T00:00:00.000Z") / 1_000)]);
  });
});
