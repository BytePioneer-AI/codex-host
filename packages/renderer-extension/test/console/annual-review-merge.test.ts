import { describe, expect, it } from "vitest";
import { annualReviewResultSchema, type AnnualReviewResult } from "@codexhost/shared-contracts";

import {
  createEmptyAnnualReviewResult,
  mergeAnnualReviews,
} from "../../src/console/usage/annual-review-merge.js";

function makeHostReport(overrides: Partial<AnnualReviewResult> = {}): AnnualReviewResult {
  const base = createEmptyAnnualReviewResult(2026, 1_767_000_000_000);
  return {
    ...base,
    ...overrides,
    coverage: { ...base.coverage, ...overrides.coverage },
    activity: { ...base.activity, ...overrides.activity },
    rhythm: { ...base.rhythm, ...overrides.rhythm },
    usage: { ...base.usage, ...overrides.usage },
    collaboration: { ...base.collaboration, ...overrides.collaboration },
  };
}

function makeMatrix(entries: Array<[weekday: number, hour: number, count: number]>): {
  hourlyByWeekday: number[][];
  hourlyTotals: number[];
  weekdayTotals: number[];
} {
  const hourlyByWeekday = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => 0));
  const hourlyTotals = Array.from({ length: 24 }, () => 0);
  const weekdayTotals = Array.from({ length: 7 }, () => 0);
  for (const [w, h, count] of entries) {
    hourlyByWeekday[w]![h]! += count;
    hourlyTotals[h]! += count;
    weekdayTotals[w]! += count;
  }
  return { hourlyByWeekday, hourlyTotals, weekdayTotals };
}

describe("mergeAnnualReviews", () => {
  it("returns a schema-valid empty report for an empty list", () => {
    const empty = mergeAnnualReviews([]);
    expect(annualReviewResultSchema.parse(empty)).toEqual(empty);
    expect(empty.usage.requests).toBe(0);
    expect(empty.usage.costUsd).toBeNull();
    expect(empty.rhythm.archetype).toBe("quiet");
    expect(empty.activity.monthly).toHaveLength(12);
  });

  it("returns the single report directly when only one host is provided", () => {
    const single = makeHostReport({
      availableYears: [2026],
      usage: { ...createEmptyAnnualReviewResult(2026).usage, requests: 10 },
    });
    expect(mergeAnnualReviews([single])).toBe(single);
  });

  it("merges multi-host usage, heatmaps, rankings, and collaboration metrics accurately", () => {
    const matrixA = makeMatrix([[1, 14, 20]]); // daytime (20 requests at Mon 14:00)
    const matrixB = makeMatrix([[2, 2, 30]]); // late night (30 requests at Tue 02:00)

    const monthlyA = createEmptyAnnualReviewResult(2026).activity.monthly;
    monthlyA[0] = {
      month: 1,
      requests: 20,
      inputTokens: 1_000_000,
      outputTokens: 200_000,
      cacheReadTokens: 800_000,
      cacheWriteTokens: 0,
      totalTokens: 1_200_000,
      costUsd: 5.5,
      topHarness: "claude-code",
      topModel: "claude-sonnet-4-5",
    };
    const monthlyB = createEmptyAnnualReviewResult(2026).activity.monthly;
    monthlyB[0] = {
      month: 1,
      requests: 30,
      inputTokens: 2_000_000,
      outputTokens: 800_000,
      cacheReadTokens: 400_000,
      cacheWriteTokens: 100_000,
      totalTokens: 2_800_000,
      costUsd: 12.5,
      topHarness: "codex-usage",
      topModel: "gpt-5",
    };

    const hostA = makeHostReport({
      year: 2026,
      availableYears: [2026, 2024],
      generatedAtMs: 1_767_000_001_000,
      coverage: {
        coveredHarnesses: [
          { id: "claude-code", name: "Claude Code", hasData: true },
          { id: "codex-usage", name: "Codex", hasData: false },
        ],
        earliestRecordedAtMs: 1_704_067_200_000,
        latestRecordedAtMs: 1_767_000_000_000,
        partialDataNotice: false,
        failures: [],
      },
      activity: {
        firstSeenAtMs: 1_704_067_200_000,
        yearFirstActiveDate: "2026-01-02",
        yearLastActiveDate: "2026-01-10",
        activeDays: 5,
        longestStreakDays: 3,
        longestStreakRange: { start: "2026-01-02", end: "2026-01-04" },
        busiestDay: { date: "2026-01-05", requests: 10, totalTokens: 700_000, costUsd: 3.5 },
        monthly: monthlyA,
      },
      rhythm: {
        ...matrixA,
        peakHour: 14,
        peakWeekday: 1,
        lateNightRequests: 0,
        lateNightShare: 0,
        archetype: "daytime",
      },
      usage: {
        requests: 20,
        inputTokens: 1_000_000,
        outputTokens: 200_000,
        cacheReadTokens: 800_000,
        cacheWriteTokens: 0,
        totalTokens: 1_200_000,
        costUsd: 5.5,
        cacheHitRate: 0.8,
        estimatedCacheSavingsUsd: 2.0,
        byHarness: [
          {
            harness: "claude-code",
            requests: 20,
            inputTokens: 1_000_000,
            outputTokens: 200_000,
            cacheReadTokens: 800_000,
            cacheWriteTokens: 0,
            totalTokens: 1_200_000,
            costUsd: 5.5,
            activeDays: 5,
            topModel: "claude-sonnet-4-5",
            firstActiveMonth: 1,
            shareOfTokens: 1,
            shareOfRequests: 1,
          },
        ],
        byModel: [
          {
            model: "claude-sonnet-4-5",
            label: "Claude Sonnet 4.5",
            harness: "claude-code",
            requests: 20,
            totalTokens: 1_200_000,
            costUsd: 5.5,
            shareOfTokens: 1,
          },
        ],
      },
      collaboration: {
        externalThreads: 6,
        totalTurns: 30,
        delegatedSubsessions: 2,
        topDelegationPairs: [{ fromHarness: "codex", toHarness: "claude-code", count: 2 }],
        subagentTokenShare: 0.25, // 300k subagent tokens
        groupRooms: 1,
        groupTurns: 10,
        topRoles: [{ slug: "lead", name: "Lead", avatar: "builtin:pm-otter", count: 4 }],
        topProjects: [
          { name: "codex-host", activeDays: 4, sessions: 5, totalTokens: 1_200_000, costUsd: 5.5 },
        ],
        longestSession: {
          title: "Host A marathon",
          harness: "claude-code",
          turns: 12,
          durationMs: 1_000_000,
          date: "2026-01-05",
        },
        installedExtensionsCount: 2,
        customRolesCount: 1,
      },
    });

    const hostB = makeHostReport({
      year: 2026,
      availableYears: [2026, 2025],
      generatedAtMs: 1_767_000_009_000,
      coverage: {
        coveredHarnesses: [{ id: "codex-usage", name: "Codex", hasData: true }],
        earliestRecordedAtMs: 1_735_689_600_000,
        latestRecordedAtMs: 1_767_000_005_000,
        partialDataNotice: true,
        failures: [{ harness: "pi", message: "timeout" }],
      },
      activity: {
        firstSeenAtMs: 1_735_689_600_000,
        yearFirstActiveDate: "2026-01-05",
        yearLastActiveDate: "2026-02-01",
        activeDays: 8,
        longestStreakDays: 6,
        longestStreakRange: { start: "2026-01-12", end: "2026-01-17" },
        // Same busiest day date as Host A -> should sum!
        busiestDay: { date: "2026-01-05", requests: 15, totalTokens: 900_000, costUsd: 4.0 },
        monthly: monthlyB,
      },
      rhythm: {
        ...matrixB,
        peakHour: 2,
        peakWeekday: 2,
        lateNightRequests: 30,
        lateNightShare: 1,
        archetype: "night_owl",
      },
      usage: {
        requests: 30,
        inputTokens: 2_000_000,
        outputTokens: 800_000,
        cacheReadTokens: 400_000,
        cacheWriteTokens: 100_000,
        totalTokens: 2_800_000,
        costUsd: 12.5,
        cacheHitRate: 0.2,
        estimatedCacheSavingsUsd: null,
        byHarness: [
          {
            harness: "codex-usage",
            requests: 30,
            inputTokens: 2_000_000,
            outputTokens: 800_000,
            cacheReadTokens: 400_000,
            cacheWriteTokens: 100_000,
            totalTokens: 2_800_000,
            costUsd: 12.5,
            activeDays: 8,
            topModel: "gpt-5",
            firstActiveMonth: 1,
            shareOfTokens: 1,
            shareOfRequests: 1,
          },
        ],
        byModel: [
          {
            model: "gpt-5",
            label: "GPT-5",
            harness: "codex-usage",
            requests: 30,
            totalTokens: 2_800_000,
            costUsd: 12.5,
            shareOfTokens: 1,
          },
        ],
      },
      collaboration: {
        externalThreads: 4,
        totalTurns: 25,
        delegatedSubsessions: 3,
        topDelegationPairs: [{ fromHarness: "codex", toHarness: "claude-code", count: 3 }],
        subagentTokenShare: 0.5, // 1.4M subagent tokens
        groupRooms: 2,
        groupTurns: 14,
        topRoles: [{ slug: "lead", name: "Lead", avatar: null, count: 3 }],
        topProjects: [
          { name: "codex-host", activeDays: 6, sessions: 7, totalTokens: 2_800_000, costUsd: 12.5 },
        ],
        longestSession: {
          title: "Host B mega session",
          harness: "codex",
          turns: 22,
          durationMs: 2_500_000,
          date: "2026-01-15",
        },
        installedExtensionsCount: 1,
        customRolesCount: 2,
      },
    });

    const merged = mergeAnnualReviews([hostA, hostB]);
    expect(annualReviewResultSchema.parse(merged)).toEqual(merged);

    expect(merged.availableYears).toEqual([2026, 2025, 2024]);
    expect(merged.generatedAtMs).toBe(1_767_000_009_000);
    expect(merged.coverage.partialDataNotice).toBe(true);
    expect(merged.coverage.failures).toEqual([{ harness: "pi", message: "timeout" }]);
    expect(merged.coverage.coveredHarnesses.every((h) => h.hasData)).toBe(true);

    // Activity
    expect(merged.activity.yearFirstActiveDate).toBe("2026-01-02");
    expect(merged.activity.yearLastActiveDate).toBe("2026-02-01");
    expect(merged.activity.activeDays).toBe(13);
    expect(merged.activity.longestStreakDays).toBe(6);
    expect(merged.activity.busiestDay).toEqual({
      date: "2026-01-05",
      requests: 25,
      totalTokens: 1_600_000,
      costUsd: 7.5,
    });
    expect(merged.activity.monthly[0]!.totalTokens).toBe(4_000_000);
    expect(merged.activity.monthly[0]!.topHarness).toBe("codex-usage");

    // Rhythm (30 late-night / 50 total = 0.6 -> night_owl)
    expect(merged.rhythm.lateNightRequests).toBe(30);
    expect(merged.rhythm.lateNightShare).toBeCloseTo(0.6, 6);
    expect(merged.rhythm.peakHour).toBe(2);
    expect(merged.rhythm.peakWeekday).toBe(2);
    expect(merged.rhythm.archetype).toBe("night_owl");

    // Usage totals & recomputed shares
    expect(merged.usage.requests).toBe(50);
    expect(merged.usage.totalTokens).toBe(4_000_000);
    expect(merged.usage.costUsd).toBeCloseTo(18.0, 6);
    expect(merged.usage.estimatedCacheSavingsUsd).toBeCloseTo(2.0, 6);
    // (800k + 400k) / (1M + 2M) = 0.4
    expect(merged.usage.cacheHitRate).toBeCloseTo(0.4, 6);
    expect(merged.usage.byHarness.map((h) => h.harness)).toEqual(["codex-usage", "claude-code"]);
    expect(merged.usage.byHarness[0]!.shareOfTokens).toBeCloseTo(0.7, 6);
    expect(merged.usage.byHarness[1]!.shareOfTokens).toBeCloseTo(0.3, 6);
    expect(merged.usage.byModel.map((m) => m.model)).toEqual(["gpt-5", "claude-sonnet-4-5"]);

    // Collaboration
    expect(merged.collaboration.externalThreads).toBe(10);
    expect(merged.collaboration.totalTurns).toBe(55);
    expect(merged.collaboration.delegatedSubsessions).toBe(5);
    expect(merged.collaboration.topDelegationPairs).toEqual([
      { fromHarness: "codex", toHarness: "claude-code", count: 5 },
    ]);
    // (0.25 * 1.2M + 0.5 * 2.8M) / 4.0M = 1.7M / 4.0M = 0.425
    expect(merged.collaboration.subagentTokenShare).toBeCloseTo(0.425, 6);
    expect(merged.collaboration.groupRooms).toBe(3);
    expect(merged.collaboration.groupTurns).toBe(24);
    expect(merged.collaboration.topRoles).toEqual([
      { slug: "lead", name: "Lead", avatar: "builtin:pm-otter", count: 7 },
    ]);
    expect(merged.collaboration.topProjects[0]).toEqual({
      name: "codex-host",
      activeDays: 10,
      sessions: 12,
      totalTokens: 4_000_000,
      costUsd: 18.0,
    });
    expect(merged.collaboration.longestSession?.title).toBe("Host B mega session");
    expect(merged.collaboration.installedExtensionsCount).toBe(3);
    expect(merged.collaboration.customRolesCount).toBe(3);
  });
});
