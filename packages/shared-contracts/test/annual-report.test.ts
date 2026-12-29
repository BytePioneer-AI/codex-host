import { describe, expect, it } from "vitest";

import {
  ANNUAL_REPORT_METHOD,
  annualReportParamsSchema,
  annualReportResultSchema,
  classifyAnnualReport,
  mergeAnnualReports,
  type AnnualReportResult,
} from "../src/index.js";

function makeReport(overrides: Partial<AnnualReportResult> = {}): AnnualReportResult {
  const base: AnnualReportResult = {
    year: 2026,
    from: "2026-01-01",
    to: "2026-12-31",
    timeZone: "Asia/Shanghai",
    availableYears: [2026],
    reading: { complete: true, sources: 10, read: 10 },
    failures: [],
    totals: {
      requests: 1200,
      inputTokens: 800_000,
      cachedInputTokens: 700_000,
      cacheWriteInputTokens: 50_000,
      cacheWrite1hInputTokens: 0,
      cacheKnownInputTokens: 800_000,
      cacheHitCachedInputTokens: 700_000,
      cacheHitInputTokens: 800_000,
      outputTokens: 200_000,
      reasoningOutputTokens: 40_000,
      costUsd: 120,
      cacheSavedUsd: 42,
      pricedRequests: 1100,
      unpricedRequests: 100,
      unmeteredRequests: 0,
      totalSessions: 80,
      totalTurns: 400,
    },
    credits: [],
    daily: [
      { date: "2026-03-01", requests: 10, tokens: 10_000, costUsd: 1 },
      { date: "2026-03-02", requests: 20, tokens: 30_000, costUsd: 3 },
      { date: "2026-03-03", requests: 15, tokens: 20_000, costUsd: 2 },
    ],
    monthly: Array.from({ length: 12 }, (_, idx) => ({
      month: idx + 1,
      byHarness:
        idx === 2
          ? [
              { harness: "codex", requests: 600, tokens: 500_000, costUsd: 60 },
              { harness: "claude-code", requests: 400, tokens: 350_000, costUsd: 45 },
              { harness: "antigravity", requests: 200, tokens: 150_000, costUsd: 15 },
            ]
          : [],
    })),
    hourly: Array.from({ length: 24 }, (_, hour) => ({
      hour,
      requests: hour === 1 ? 400 : 30,
      tokens: hour === 1 ? 300_000 : 20_000,
    })),
    clock: {
      weekdayRequests: 900,
      weekendRequests: 300,
      lateNightRequests: 400,
      earlyMorningRequests: 50,
      peakHour: 1,
      latestNightTime: "02:14",
      latestNightScore: 1574,
    },
    streaks: {
      activeDays: 90,
      longestStreak: 30,
      peakDay: { date: "2026-03-02", tokens: 30_000, requests: 20, costUsd: 3 },
    },
    byHarness: [
      { harness: "codex", requests: 600, tokens: 500_000, costUsd: 60, sessions: 40 },
      { harness: "claude-code", requests: 400, tokens: 350_000, costUsd: 45, sessions: 25 },
      { harness: "antigravity", requests: 200, tokens: 150_000, costUsd: 15, sessions: 15 },
    ],
    byModel: [
      {
        model: "gpt-5.3-codex",
        harness: "codex",
        requests: 600,
        tokens: 500_000,
        reasoningTokens: 20_000,
        costUsd: 60,
        unpricedRequests: 0,
      },
    ],
    totalModels: 3,
    byProject: [
      {
        project: "/Users/dev/codex-host",
        requests: 900,
        tokens: 750_000,
        costUsd: 90,
        topHarness: "codex",
      },
    ],
    totalProjects: 2,
    topSessions: [],
    performance: {
      peakTps: 248,
      avgTps: 180,
      tpsOutputTokensSum: 18_000,
      tpsDurationMsSum: 100_000,
      avgTtftMs: 1200,
      ttftSumMs: 12_000,
      ttftSamples: 10,
      maxContextUsagePercent: 92,
      maxContextUsedTokens: 184_000,
      maxContextWindowTokens: 200_000,
      measuredSessions: 10,
    },
    collaboration: {
      handoffsTotal: 15,
      topHandoffPairs: [{ sourceHarness: "claude-code", targetHarness: "codex", count: 15 }],
      delegationsTotal: 22,
      maxDelegationTreeSize: 6,
      forksTotal: 5,
      sideChatsTotal: 4,
      subagentsTotal: 12,
      groupRoomsActive: 4,
      groupAgentMessages: 60,
      groupMaxHops: 8,
      groupTopSpeaker: { name: "Codex", harness: "codex", messages: 32 },
      scheduleRunsTotal: 25,
      scheduleSucceededRuns: 24,
      scheduleNightRuns: 12,
      topRole: null,
      uiCardsTotal: 6,
      uiCardsSubmitted: 5,
    },
  };
  return { ...base, ...overrides };
}

describe("annual report contracts and classification", () => {
  it("validates params and round-trips a full annual report", () => {
    expect(ANNUAL_REPORT_METHOD).toBe("codexhost/usage/annual-report/get");
    expect(annualReportParamsSchema.parse({ year: 2026, timeZone: "Asia/Shanghai" })).toEqual({
      year: 2026,
      timeZone: "Asia/Shanghai",
    });
    expect(() => annualReportParamsSchema.parse({ year: 2026, timeZone: "Bad/Zone" })).toThrow();
    const parsed = annualReportResultSchema.parse(makeReport());
    expect(parsed.totals.cacheSavedUsd).toBe(42);
  });

  it("classifies multi-agent power user with deterministic badges", () => {
    const c = classifyAnnualReport(makeReport());
    expect(c.profile).toBe("U1_multi_agent");
    expect(c.currencyMode).toBe("usd");
    expect(c.primaryArchetype).toBe("multi_agent_orchestrator");
    expect(c.secondaryArchetypes).toEqual(["group_director", "cross_harness_relay"]);
    expect(c.visibility.showUsd).toBe(true);
    expect(c.visibility.showCacheSavedUsd).toBe(true);
    expect(c.visibility.showCollaborationPage).toBe(true);
  });

  it("switches to credits mode and hides USD for credits-only/unpriced users (U3)", () => {
    const report = makeReport({
      totals: {
        ...makeReport().totals,
        requests: 500,
        inputTokens: 0,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 0,
        cacheWrite1hInputTokens: 0,
        cacheKnownInputTokens: 0,
        cacheHitCachedInputTokens: 0,
        cacheHitInputTokens: 0,
        outputTokens: 0,
        reasoningOutputTokens: 0,
        costUsd: 0,
        cacheSavedUsd: 0,
        pricedRequests: 0,
        unpricedRequests: 0,
        unmeteredRequests: 500,
      },
      credits: [
        {
          harness: "qoder",
          model: "qfmodel",
          credits: 12840,
          reportedRequests: 500,
          requests: 500,
        },
      ],
      byHarness: [{ harness: "qoder", requests: 500, tokens: 0, costUsd: 0, sessions: 50 }],
      collaboration: {
        ...makeReport().collaboration,
        handoffsTotal: 0,
        topHandoffPairs: [],
        delegationsTotal: 0,
        maxDelegationTreeSize: 0,
        forksTotal: 0,
        sideChatsTotal: 0,
        subagentsTotal: 0,
        groupRoomsActive: 0,
        groupAgentMessages: 0,
        groupMaxHops: 0,
        groupTopSpeaker: null,
        scheduleRunsTotal: 0,
        scheduleSucceededRuns: 0,
        scheduleNightRuns: 0,
        uiCardsTotal: 0,
        uiCardsSubmitted: 0,
      },
    });
    const c = classifyAnnualReport(report);
    expect(c.profile).toBe("U3_credits_unpriced");
    expect(c.currencyMode).toBe("credits");
    expect(c.visibility.showUsd).toBe(false);
    expect(c.visibility.showCacheSavedUsd).toBe(false);
    expect(c.visibility.showCredits).toBe(true);
    expect(c.visibility.showCollaborationPage).toBe(false);
  });

  it("classifies light newcomers (U6) and empty accounts (U0) cleanly", () => {
    const light = makeReport({
      totals: { ...makeReport().totals, requests: 40, totalSessions: 5 },
      streaks: { activeDays: 5, longestStreak: 3, peakDay: null },
    });
    expect(classifyAnnualReport(light).profile).toBe("U6_light_newcomer");
    expect(classifyAnnualReport(light).primaryArchetype).toBe("new_voyager");

    const empty = makeReport({
      totals: {
        ...makeReport().totals,
        requests: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalSessions: 0,
        costUsd: 0,
        cacheSavedUsd: 0,
      },
      credits: [],
      daily: [],
      byHarness: [],
      byModel: [],
      byProject: [],
      streaks: { activeDays: 0, longestStreak: 0, peakDay: null },
    });
    expect(classifyAnnualReport(empty).profile).toBe("U0_empty");
  });

  it("merges multiple Peer Hub hosts accurately including weighted TPS, streaks, and machine shares", () => {
    const hostA = makeReport({
      daily: [
        { date: "2026-05-01", requests: 10, tokens: 100_000, costUsd: 10 },
        { date: "2026-05-02", requests: 10, tokens: 100_000, costUsd: 10 },
      ],
      clock: { ...makeReport().clock, latestNightTime: "01:10", latestNightScore: 1510 },
      performance: {
        ...makeReport().performance,
        peakTps: 200,
        tpsOutputTokensSum: 10_000,
        tpsDurationMsSum: 50_000,
        ttftSumMs: 1_000,
        ttftSamples: 1,
      },
    });
    const hostB = makeReport({
      daily: [
        { date: "2026-05-03", requests: 30, tokens: 300_000, costUsd: 30 },
        { date: "2026-05-04", requests: 20, tokens: 200_000, costUsd: 20 },
      ],
      clock: { ...makeReport().clock, latestNightTime: "03:05", latestNightScore: 1625 },
      performance: {
        ...makeReport().performance,
        peakTps: 310,
        tpsOutputTokensSum: 30_000,
        tpsDurationMsSum: 150_000,
        ttftSumMs: 3_000,
        ttftSamples: 1,
      },
    });

    const merged = mergeAnnualReports([
      { hostId: "local", label: "MacBook Pro", result: hostA },
      { hostId: "remote-peer:studio", label: "Mac Studio", result: hostB },
    ]);

    expect(merged.streaks.activeDays).toBe(4);
    expect(merged.streaks.longestStreak).toBe(4);
    expect(merged.streaks.peakDay?.date).toBe("2026-05-03");
    expect(merged.clock.latestNightTime).toBe("03:05");
    expect(merged.performance.peakTps).toBe(310);
    expect(merged.performance.avgTps).toBe(200);
    expect(merged.performance.avgTtftMs).toBe(2000);
    expect(merged.machines).toHaveLength(2);
    expect(classifyAnnualReport(merged).visibility.showMachines).toBe(true);
  });
});
