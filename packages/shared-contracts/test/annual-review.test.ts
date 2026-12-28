import { describe, expect, it } from "vitest";

import {
  ANNUAL_REVIEW_METHOD,
  annualReviewParamsSchema,
  annualReviewResultSchema,
  type AnnualReviewResult,
} from "../src/annual-review.js";

function makeValidResult(): AnnualReviewResult {
  return {
    year: 2026,
    availableYears: [2026, 2025],
    generatedAtMs: 1_767_225_600_000,
    coverage: {
      coveredHarnesses: [
        { id: "claude-code", name: "Claude Code", hasData: true },
        { id: "codex-usage", name: "Codex", hasData: false },
      ],
      earliestRecordedAtMs: 1_735_689_600_000,
      latestRecordedAtMs: 1_767_225_500_000,
      partialDataNotice: false,
      failures: [],
    },
    activity: {
      firstSeenAtMs: 1_735_689_600_000,
      yearFirstActiveDate: "2026-01-02",
      yearLastActiveDate: "2026-12-28",
      activeDays: 42,
      longestStreakDays: 7,
      longestStreakRange: { start: "2026-03-01", end: "2026-03-07" },
      busiestDay: {
        date: "2026-03-05",
        requests: 120,
        totalTokens: 2_500_000,
        costUsd: 12.34,
      },
      monthly: Array.from({ length: 12 }, (_, index) => ({
        month: index + 1,
        requests: index === 2 ? 120 : 0,
        inputTokens: index === 2 ? 2_000_000 : 0,
        outputTokens: index === 2 ? 500_000 : 0,
        cacheReadTokens: index === 2 ? 1_200_000 : 0,
        cacheWriteTokens: index === 2 ? 100_000 : 0,
        totalTokens: index === 2 ? 2_500_000 : 0,
        costUsd: index === 2 ? 12.34 : null,
        topHarness: index === 2 ? "claude-code" : null,
        topModel: index === 2 ? "claude-sonnet-4-5" : null,
      })),
    },
    rhythm: {
      hourlyByWeekday: Array.from({ length: 7 }, (_, w) =>
        Array.from({ length: 24 }, (_, h) => (w === 1 && h === 14 ? 120 : 0)),
      ),
      hourlyTotals: Array.from({ length: 24 }, (_, h) => (h === 14 ? 120 : 0)),
      weekdayTotals: Array.from({ length: 7 }, (_, w) => (w === 1 ? 120 : 0)),
      peakHour: 14,
      peakWeekday: 1,
      lateNightRequests: 0,
      lateNightShare: 0,
      archetype: "daytime",
    },
    usage: {
      requests: 120,
      inputTokens: 2_000_000,
      outputTokens: 500_000,
      cacheReadTokens: 1_200_000,
      cacheWriteTokens: 100_000,
      totalTokens: 2_500_000,
      costUsd: 12.34,
      cacheHitRate: 0.6,
      estimatedCacheSavingsUsd: 3.24,
      byHarness: [
        {
          harness: "claude-code",
          requests: 120,
          inputTokens: 2_000_000,
          outputTokens: 500_000,
          cacheReadTokens: 1_200_000,
          cacheWriteTokens: 100_000,
          totalTokens: 2_500_000,
          costUsd: 12.34,
          activeDays: 42,
          topModel: "claude-sonnet-4-5",
          firstActiveMonth: 3,
          shareOfTokens: 1,
          shareOfRequests: 1,
        },
      ],
      byModel: [
        {
          model: "claude-sonnet-4-5",
          label: "Claude Sonnet 4.5",
          harness: "claude-code",
          requests: 120,
          totalTokens: 2_500_000,
          costUsd: 12.34,
          shareOfTokens: 1,
        },
      ],
    },
    collaboration: {
      externalThreads: 10,
      totalTurns: 85,
      delegatedSubsessions: 4,
      topDelegationPairs: [{ fromHarness: "codex", toHarness: "claude-code", count: 4 }],
      subagentTokenShare: 0.15,
      groupRooms: 2,
      groupTurns: 18,
      topRoles: [
        { slug: "reviewer", name: "Reviewer", avatar: "builtin:reviewer-otter", count: 5 },
      ],
      topProjects: [
        {
          name: "codex-host",
          activeDays: 20,
          sessions: 12,
          totalTokens: 2_500_000,
          costUsd: 12.34,
        },
      ],
      longestSession: {
        title: "Annual review backend",
        harness: "claude-code",
        turns: 24,
        durationMs: 3_600_000,
        date: "2026-03-05",
      },
      installedExtensionsCount: 2,
      customRolesCount: 3,
    },
  };
}

describe("annual review shared contracts", () => {
  it("exports the expected RPC method name", () => {
    expect(ANNUAL_REVIEW_METHOD).toBe("codexhost/annualReview/get");
  });

  it("validates request params and enforces strict boundaries", () => {
    expect(annualReviewParamsSchema.parse({})).toEqual({});
    expect(
      annualReviewParamsSchema.parse({ year: 2026, timezoneOffsetMinutes: -480, refresh: true }),
    ).toEqual({ year: 2026, timezoneOffsetMinutes: -480, refresh: true });
    expect(annualReviewParamsSchema.parse({ year: 2000, timezoneOffsetMinutes: 840 })).toEqual({
      year: 2000,
      timezoneOffsetMinutes: 840,
    });
    expect(annualReviewParamsSchema.parse({ year: 2100, timezoneOffsetMinutes: -840 })).toEqual({
      year: 2100,
      timezoneOffsetMinutes: -840,
    });

    for (const invalid of [
      { year: 1999 },
      { year: 2101 },
      { year: 2026.5 },
      { timezoneOffsetMinutes: -841 },
      { timezoneOffsetMinutes: 841 },
      { timezoneOffsetMinutes: 30.5 },
      { refresh: "true" },
      { unexpected: true },
    ]) {
      expect(annualReviewParamsSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it("validates well-formed results and rejects privacy or shape violations", () => {
    const valid = makeValidResult();
    expect(annualReviewResultSchema.parse(valid)).toEqual(valid);

    // Reject path separators in topProjects.name to prevent leaking local absolute paths
    const withPosixPath = structuredClone(valid);
    withPosixPath.collaboration.topProjects[0]!.name = "/Users/alice/codex-host";
    expect(annualReviewResultSchema.safeParse(withPosixPath).success).toBe(false);

    const withWindowsPath = structuredClone(valid);
    withWindowsPath.collaboration.topProjects[0]!.name = "C:\\Users\\alice\\codex-host";
    expect(annualReviewResultSchema.safeParse(withWindowsPath).success).toBe(false);

    // Reject non-7x24 rhythm matrices
    const badMatrix = structuredClone(valid);
    badMatrix.rhythm.hourlyByWeekday = badMatrix.rhythm.hourlyByWeekday.slice(0, 6);
    expect(annualReviewResultSchema.safeParse(badMatrix).success).toBe(false);

    const badHours = structuredClone(valid);
    badHours.rhythm.hourlyByWeekday[0] = badHours.rhythm.hourlyByWeekday[0]!.slice(0, 23);
    expect(annualReviewResultSchema.safeParse(badHours).success).toBe(false);

    // Reject non-12 monthly arrays
    const badMonthly = structuredClone(valid);
    badMonthly.activity.monthly = badMonthly.activity.monthly.slice(0, 11);
    expect(annualReviewResultSchema.safeParse(badMonthly).success).toBe(false);

    // Reject ratio > 1
    const badShare = structuredClone(valid);
    badShare.usage.byHarness[0]!.shareOfTokens = 1.2;
    expect(annualReviewResultSchema.safeParse(badShare).success).toBe(false);

    // Reject unknown archetype
    const badArchetype = structuredClone(valid) as unknown as Record<string, unknown>;
    (badArchetype.rhythm as Record<string, unknown>).archetype = "vampire";
    expect(annualReviewResultSchema.safeParse(badArchetype).success).toBe(false);
  });
});
