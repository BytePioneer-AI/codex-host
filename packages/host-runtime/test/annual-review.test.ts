import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  HarnessUsageEntry,
  HarnessUsageSource,
  HarnessUsageStatisticsCapability,
  HarnessUsageSubagentEdge,
} from "@codexhost/harness-adapter";
import type { StoredDelegationRecordV1, StoredThreadSummaryV1 } from "@codexhost/mapping-store";
import {
  ANNUAL_REVIEW_METHOD,
  annualReviewResultSchema,
  type GroupMessage,
  type GroupRoom,
} from "@codexhost/shared-contracts";

import {
  buildAnnualReview,
  classifyRhythmArchetype,
  extractProjectBasename,
  handleAnnualReviewRequest,
} from "../src/annual-review.js";
import { ModelPriceCatalog } from "../src/model-prices.js";
import { UsageStatistics } from "../src/usage-statistics.js";

class FakeUsageStorage implements HarnessUsageStatisticsCapability {
  constructor(
    private readonly sources: Map<string, { fingerprint: string; entries: HarnessUsageEntry[] }>,
    private readonly options: {
      failList?: Error;
      modelLabels?: Record<string, string>;
      subagentEdges?: HarnessUsageSubagentEdge[];
    } = {},
  ) {}

  async listSources(): Promise<HarnessUsageSource[]> {
    if (this.options.failList) throw this.options.failList;
    return [...this.sources].map(([id, { fingerprint }]) => ({ id, fingerprint }));
  }

  async readSource(id: string): Promise<HarnessUsageEntry[]> {
    const source = this.sources.get(id);
    if (!source) throw new Error(`Missing source ${id}`);
    return source.entries;
  }

  async readModelLabels(): Promise<Readonly<Record<string, string>>> {
    return this.options.modelLabels ?? {};
  }

  async readSubagentEdges(): Promise<readonly HarnessUsageSubagentEdge[]> {
    return this.options.subagentEdges ?? [];
  }
}

function makeEntry(
  id: string,
  occurredAtMs: number,
  overrides: Partial<HarnessUsageEntry> = {},
): HarnessUsageEntry {
  return {
    id,
    occurredAtMs,
    model: "test-pro",
    inputTokens: 1_000_000,
    cachedInputTokens: 600_000,
    cacheWriteInputTokens: 100_000,
    outputTokens: 200_000,
    sessionId: "sess-1",
    cwd: "/Users/alice/workspace/codex-host",
    ...overrides,
  };
}

function makeThreadSummary(
  overrides: Partial<StoredThreadSummaryV1> & { hostThreadId: string; harnessId: string },
): StoredThreadSummaryV1 {
  const { hostThreadId, harnessId, ...rest } = overrides;
  return {
    formatVersion: 1,
    revision: 1,
    hostThreadId: hostThreadId as StoredThreadSummaryV1["hostThreadId"],
    createRequestId: `req-${hostThreadId}`,
    harnessId: harnessId as StoredThreadSummaryV1["harnessId"],
    state: "ready",
    cwd: "/Users/alice/workspace/codex-host",
    title: "Default session",
    archived: false,
    transportModelId: "test-pro",
    ephemeral: false,
    historyMode: "paginated",
    createdAt: "2026-03-01T10:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
    ...rest,
  };
}

describe("host-runtime annual review", () => {
  const cleanupDirs: string[] = [];
  const closables: Array<{ close(): void }> = [];

  afterEach(async () => {
    while (closables.length > 0) {
      closables.pop()!.close();
    }
    while (cleanupDirs.length > 0) {
      await rm(cleanupDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function createHarnessEnv(options: {
    nowMs: number;
    prices?: Record<
      string,
      { input: number; output: number; cacheRead?: number; cacheWrite?: number }
    >;
  }) {
    const root = await mkdtemp(path.join(os.tmpdir(), "ch-annual-review-"));
    cleanupDirs.push(root);
    if (options.prices) {
      await writeFile(path.join(root, "pricing.json"), JSON.stringify({ models: options.prices }));
    }
    const priceCatalog = new ModelPriceCatalog({ directory: root, now: () => options.nowMs });
    closables.push(priceCatalog);
    const usageStats = new UsageStatistics({
      directory: path.join(root, "usage-cache"),
      prices: priceCatalog,
      now: () => options.nowMs,
    });
    closables.push(usageStats);
    return { root, priceCatalog, usageStats };
  }

  it("handles cross-year timezone boundaries, late-night attribution, streaks, and cache savings", async () => {
    const nowMs = Date.UTC(2026, 11, 20, 12, 0, 0);
    const { usageStats } = await createHarnessEnv({
      nowMs,
      prices: {
        // $10/M input, $1/M cacheRead, $12.5/M cacheWrite, $30/M output
        // Cache read savings = (10 - 1) = $9 per 1M cached tokens
        "test-pro": { input: 10, output: 30, cacheRead: 1, cacheWrite: 12.5 },
      },
    });

    // 2025-12-31T20:00:00Z => 2026-01-01 04:00:00 UTC+8 (Thursday, late-night hour 4)
    //                      => 2025-12-31 15:00:00 UTC-5 (belongs to 2025!)
    const boundaryMs = Date.UTC(2025, 11, 31, 20, 0, 0);
    const entries: HarnessUsageEntry[] = [
      // Definitely 2025 in UTC+8 (2025-11-10 12:00 UTC+8)
      makeEntry("e-2025", Date.UTC(2025, 10, 10, 4, 0, 0), {
        inputTokens: 500_000,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 0,
        outputTokens: 100_000,
      }),
      // Boundary: 2026-01-01 04:00 UTC+8
      makeEntry("e-boundary", boundaryMs, {
        inputTokens: 1_000_000,
        cachedInputTokens: 500_000,
        cacheWriteInputTokens: 0,
        outputTokens: 200_000,
      }),
      // 4-day streak in March 2026 (2026-03-10..2026-03-13) at 02:00 UTC+8
      makeEntry("e-s1", Date.UTC(2026, 2, 9, 18, 0, 0), {
        inputTokens: 1_000_000,
        cachedInputTokens: 800_000,
        cacheWriteInputTokens: 0,
        outputTokens: 100_000,
      }),
      makeEntry("e-s2", Date.UTC(2026, 2, 10, 18, 0, 0), {
        inputTokens: 2_000_000,
        cachedInputTokens: 1_000_000,
        cacheWriteInputTokens: 0,
        outputTokens: 500_000,
      }),
      makeEntry("e-s3", Date.UTC(2026, 2, 11, 18, 0, 0), {
        inputTokens: 500_000,
        cachedInputTokens: 200_000,
        cacheWriteInputTokens: 0,
        outputTokens: 100_000,
      }),
      makeEntry("e-s4", Date.UTC(2026, 2, 12, 18, 0, 0), {
        inputTokens: 500_000,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 0,
        outputTokens: 100_000,
      }),
    ];

    usageStats.attach(() => [
      {
        harness: "claude-code",
        capability: new FakeUsageStorage(new Map([["src-1", { fingerprint: "v1", entries }]]), {
          modelLabels: { "test-pro": "Test Pro 4.5" },
        }),
      },
    ]);

    const snapshot = await usageStats.annualReviewSnapshot(true);

    // UTC+8 (timezoneOffsetMinutes = -480)
    const report2026Utc8 = await buildAnnualReview({
      params: { year: 2026, timezoneOffsetMinutes: -480 },
      usage: snapshot,
      pluginDescriptors: [{ id: "claude-code", name: "Claude Code" }],
    });

    expect(annualReviewResultSchema.parse(report2026Utc8)).toEqual(report2026Utc8);
    expect(report2026Utc8.availableYears).toEqual([2026, 2025]);
    expect(report2026Utc8.usage.requests).toBe(5);
    expect(report2026Utc8.activity.yearFirstActiveDate).toBe("2026-01-01");
    expect(report2026Utc8.activity.yearLastActiveDate).toBe("2026-03-13");
    expect(report2026Utc8.activity.activeDays).toBe(5);
    expect(report2026Utc8.activity.longestStreakDays).toBe(4);
    expect(report2026Utc8.activity.longestStreakRange).toEqual({
      start: "2026-03-10",
      end: "2026-03-13",
    });
    expect(report2026Utc8.activity.busiestDay?.date).toBe("2026-03-11");
    expect(report2026Utc8.activity.busiestDay?.totalTokens).toBe(2_500_000);
    // All 5 entries in 2026 UTC+8 occurred between 02:00 and 04:00 -> 100% late-night -> night_owl
    expect(report2026Utc8.rhythm.lateNightRequests).toBe(5);
    expect(report2026Utc8.rhythm.lateNightShare).toBe(1);
    expect(report2026Utc8.rhythm.peakHour).toBe(2);
    expect(report2026Utc8.rhythm.archetype).toBe("night_owl");
    // 2026-01-01 is Thursday (weekday 4), hour 4
    expect(report2026Utc8.rhythm.hourlyByWeekday[4]![4]).toBe(1);
    // Total cached tokens in 2026 UTC+8 = 500k + 800k + 1M + 200k + 0 = 2.5M
    // Savings = 2.5M * (10 - 1) / 1M = $22.50
    expect(report2026Utc8.usage.cacheReadTokens).toBe(2_500_000);
    expect(report2026Utc8.usage.estimatedCacheSavingsUsd).toBeCloseTo(22.5, 6);
    expect(report2026Utc8.usage.cacheHitRate).toBeCloseTo(2_500_000 / 5_000_000, 6);
    expect(report2026Utc8.usage.byModel[0]?.label).toBe("Test Pro 4.5");

    // Same snapshot viewed in UTC-5 (timezoneOffsetMinutes = +300):
    // boundaryMs shifts back to 2025-12-31 15:00, leaving only 4 requests in 2026
    const report2026UtcMinus5 = await buildAnnualReview({
      params: { year: 2026, timezoneOffsetMinutes: 300 },
      usage: snapshot,
    });
    expect(report2026UtcMinus5.usage.requests).toBe(4);
    expect(report2026UtcMinus5.activity.yearFirstActiveDate).toBe("2026-03-09");
    // 18:00 UTC in UTC-5 is 13:00 local -> daytime
    expect(report2026UtcMinus5.rhythm.peakHour).toBe(13);
    expect(report2026UtcMinus5.rhythm.lateNightRequests).toBe(0);
    expect(report2026UtcMinus5.rhythm.archetype).toBe("daytime");
  });

  it("aggregates multi-agent usage, collaboration metadata, subagent share, and strips project paths", async () => {
    const nowMs = Date.UTC(2026, 11, 28, 12, 0, 0);
    const { usageStats } = await createHarnessEnv({
      nowMs,
      prices: {
        "model-a": { input: 5, output: 15, cacheRead: 0.5 },
        "model-b": { input: 2, output: 8, cacheRead: 0.2 },
      },
    });

    const claudeEntries: HarnessUsageEntry[] = [
      makeEntry("c1", Date.UTC(2026, 0, 15, 10, 0, 0), {
        model: "model-a",
        inputTokens: 2_000_000,
        cachedInputTokens: 1_000_000,
        cacheWriteInputTokens: 0,
        outputTokens: 500_000,
        sessionId: "claude-root",
        cwd: "/Users/alice/private/secret-repo",
      }),
      makeEntry("c2", Date.UTC(2026, 4, 20, 11, 0, 0), {
        model: "model-a",
        inputTokens: 1_000_000,
        cachedInputTokens: 500_000,
        cacheWriteInputTokens: 0,
        outputTokens: 500_000,
        sessionId: "claude-child",
        cwd: "/Users/alice/private/secret-repo/",
      }),
    ];
    const codexEntries: HarnessUsageEntry[] = [
      makeEntry("x1", Date.UTC(2026, 2, 10, 14, 0, 0), {
        model: "model-b",
        inputTokens: 1_000_000,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 0,
        outputTokens: 500_000,
        sessionId: "codex-main",
        cwd: "C:\\Users\\bob\\repos\\win-service\\",
      }),
    ];

    usageStats.attach(() => [
      {
        harness: "claude-code",
        capability: new FakeUsageStorage(
          new Map([["c-src", { fingerprint: "1", entries: claudeEntries }]]),
          {
            subagentEdges: [{ parentSessionId: "claude-root", childSessionId: "claude-child" }],
          },
        ),
      },
      {
        harness: "codex-usage",
        capability: new FakeUsageStorage(
          new Map([["x-src", { fingerprint: "1", entries: codexEntries }]]),
        ),
      },
      {
        harness: "broken-agent",
        capability: new FakeUsageStorage(new Map(), {
          failList: new Error("Permission denied"),
        }),
      },
    ]);

    const snapshot = await usageStats.annualReviewSnapshot(true);

    const threadSummaries: StoredThreadSummaryV1[] = [
      makeThreadSummary({
        hostThreadId: "th-1",
        harnessId: "claude-code",
        title: "Refactor runtime architecture",
        cwd: "/Users/alice/private/secret-repo",
        createdAt: "2026-01-15T10:00:00.000Z",
        updatedAt: "2026-01-15T13:30:00.000Z",
        roleSnapshot: {
          slug: "architect",
          name: "Architect",
          avatar: "builtin:pm-otter",
          accentColor: "mist",
        },
        turnTimes: {
          ["turn-1" as never]: {
            startedAtMs: Date.UTC(2026, 0, 15, 10, 0, 0),
            completedAtMs: Date.UTC(2026, 0, 15, 10, 20, 0),
          },
          ["turn-2" as never]: {
            startedAtMs: Date.UTC(2026, 0, 15, 11, 0, 0),
            completedAtMs: Date.UTC(2026, 0, 15, 11, 30, 0),
          },
          ["turn-3" as never]: {
            startedAtMs: Date.UTC(2026, 0, 15, 12, 0, 0),
            completedAtMs: Date.UTC(2026, 0, 15, 12, 30, 0),
          },
        },
      }),
      makeThreadSummary({
        hostThreadId: "th-2",
        harnessId: "codex",
        title: "Quick fix",
        cwd: "C:\\Users\\bob\\repos\\win-service\\",
        createdAt: "2026-03-10T14:00:00.000Z",
        updatedAt: "2026-03-10T14:15:00.000Z",
        roleSnapshot: {
          slug: "architect",
          name: "Architect",
          avatar: "builtin:pm-otter",
          accentColor: "mist",
        },
        usageSnapshot: {
          nativeSessionRef: {
            version: 1,
            harnessId: "codex" as never,
            nativeSessionId: "codex-main",
          },
          turnCount: 2,
          values: {},
        },
      }),
      // Out-of-year thread (2025) must be excluded from 2026 collaboration stats
      makeThreadSummary({
        hostThreadId: "th-2025",
        harnessId: "claude-code",
        title: "Old 2025 session",
        cwd: "/Users/alice/private/old-repo",
        createdAt: "2025-06-01T10:00:00.000Z",
        updatedAt: "2025-06-01T11:00:00.000Z",
      }),
    ];

    const delegations: StoredDelegationRecordV1[] = [
      {
        formatVersion: 1,
        revision: 1,
        delegationId: "del-1" as StoredDelegationRecordV1["delegationId"],
        parentHostThreadId: "th-2" as StoredDelegationRecordV1["parentHostThreadId"],
        childHostThreadId: "th-1" as StoredDelegationRecordV1["childHostThreadId"],
        sourceHarnessId: "codex" as StoredDelegationRecordV1["sourceHarnessId"],
        targetHarnessId: "claude-code" as StoredDelegationRecordV1["targetHarnessId"],
        status: "completed",
        taskDigest: "a".repeat(64),
        createdAt: "2026-03-10T14:05:00.000Z",
        updatedAt: "2026-03-10T14:10:00.000Z",
      },
      {
        formatVersion: 1,
        revision: 2,
        delegationId: "del-detached" as StoredDelegationRecordV1["delegationId"],
        parentHostThreadId: "th-2" as StoredDelegationRecordV1["parentHostThreadId"],
        childHostThreadId: "th-1" as StoredDelegationRecordV1["childHostThreadId"],
        sourceHarnessId: "codex" as StoredDelegationRecordV1["sourceHarnessId"],
        targetHarnessId: "gemini" as StoredDelegationRecordV1["targetHarnessId"],
        status: "completed",
        detached: true,
        taskDigest: "b".repeat(64),
        createdAt: "2026-03-10T14:05:00.000Z",
        updatedAt: "2026-03-10T14:10:00.000Z",
      },
    ];

    const groupRooms: GroupRoom[] = [
      {
        roomId: "room-1",
        title: "Design War Room",
        defaultCwd: "/Users/alice/private/secret-repo",
        unmentionedPolicy: "none",
        allowAgentMentions: true,
        maxAgentHops: 3,
        lastSeq: 3,
        rosterVersion: 1,
        memoryVersion: 0,
        humanEpoch: 1,
        relayPaused: false,
        pinned: false,
        createdAt: "2026-02-01T08:00:00.000Z",
        updatedAt: "2026-02-01T09:00:00.000Z",
        members: [],
      },
    ];

    const roomMessages: Record<string, GroupMessage[]> = {
      "room-1": [
        {
          roomId: "room-1",
          seq: 1,
          messageId: "m-1",
          senderType: "user",
          content: "hi",
          mentionedMemberIds: [],
          hopCount: 0,
          createdAt: "2026-02-01T08:05:00.000Z",
        },
        {
          roomId: "room-1",
          seq: 2,
          messageId: "m-2",
          senderType: "agent",
          content: "working",
          mentionedMemberIds: [],
          hopCount: 1,
          createdAt: "2026-02-01T08:06:00.000Z",
        },
        {
          roomId: "room-1",
          seq: 3,
          messageId: "m-3",
          senderType: "system",
          content: "notice",
          mentionedMemberIds: [],
          hopCount: 0,
          createdAt: "2026-02-01T08:07:00.000Z",
        },
      ],
    };

    const result = await buildAnnualReview({
      params: { year: 2026, timezoneOffsetMinutes: 0 },
      usage: snapshot,
      pluginDescriptors: [
        { id: "claude-code", name: "Claude Code" },
        { id: "codex-usage", name: "Codex" },
        { id: "broken-agent", name: "Broken Agent" },
      ],
      threadSummaries,
      delegations,
      groupRooms,
      readGroupMessages: async (roomId) => ({ messages: roomMessages[roomId] ?? [] }),
      installedExtensionsCount: 3,
      customRolesCount: 2,
    });

    expect(annualReviewResultSchema.parse(result)).toEqual(result);

    // Coverage & failure notice
    expect(result.coverage.failures).toEqual([
      { harness: "broken-agent", message: "Permission denied" },
    ]);
    expect(result.coverage.partialDataNotice).toBe(true);
    expect(result.coverage.coveredHarnesses.map((h) => [h.id, h.hasData])).toEqual([
      ["claude-code", true],
      ["codex-usage", true],
      ["broken-agent", false],
    ]);

    // Multi-agent ranking: claude-code (4M total tokens) > codex-usage (1.5M total tokens)
    expect(result.usage.totalTokens).toBe(5_500_000);
    expect(result.usage.byHarness.map((h) => h.harness)).toEqual(["claude-code", "codex-usage"]);
    expect(result.usage.byHarness[0]!.shareOfTokens).toBeCloseTo(4_000_000 / 5_500_000, 6);
    expect(result.usage.byHarness[0]!.firstActiveMonth).toBe(1);
    expect(result.usage.byHarness[1]!.firstActiveMonth).toBe(3);

    // Subagent token share: claude-child (1.5M) / 5.5M
    expect(result.collaboration.subagentTokenShare).toBeCloseTo(1_500_000 / 5_500_000, 6);

    // Collaboration counts & sanitization
    expect(result.collaboration.externalThreads).toBe(2);
    expect(result.collaboration.totalTurns).toBe(5);
    expect(result.collaboration.delegatedSubsessions).toBe(1);
    expect(result.collaboration.topDelegationPairs).toEqual([
      { fromHarness: "codex", toHarness: "claude-code", count: 1 },
    ]);
    expect(result.collaboration.groupRooms).toBe(1);
    expect(result.collaboration.groupTurns).toBe(2); // excludes system message
    expect(result.collaboration.topRoles).toEqual([
      { slug: "architect", name: "Architect", avatar: "builtin:pm-otter", count: 2 },
    ]);
    expect(result.collaboration.longestSession).toEqual({
      title: "Refactor runtime architecture",
      harness: "claude-code",
      turns: 3,
      durationMs: 2.5 * 3_600_000,
      date: "2026-01-15",
    });
    expect(result.collaboration.installedExtensionsCount).toBe(3);
    expect(result.collaboration.customRolesCount).toBe(2);

    // Project names must be basenames only — zero absolute paths!
    expect(result.collaboration.topProjects.map((p) => p.name)).toEqual([
      "secret-repo",
      "win-service",
    ]);
    for (const project of result.collaboration.topProjects) {
      expect(project.name).not.toContain("/");
      expect(project.name).not.toContain("\\");
    }
  });

  it("returns safe empty results and validates RPC requests", async () => {
    const nowMs = Date.UTC(2026, 5, 1, 12, 0, 0);
    const { usageStats } = await createHarnessEnv({ nowMs });
    usageStats.attach(() => []);

    const replies: unknown[] = [];
    const host = {
      usageStatistics: usageStats,
      pluginDescriptors: () => [],
      waitForPlugins: async () => undefined,
      attachUsageStatistics: () => undefined,
      diagnose: () => undefined,
      writeJson: async (value: unknown) => {
        replies.push(value);
      },
    };

    // Valid empty request
    await handleAnnualReviewRequest(host, {
      id: 1,
      method: ANNUAL_REVIEW_METHOD,
      params: { year: 2026, timezoneOffsetMinutes: 0 },
    });
    const okReply = replies[0] as { id: number; result: unknown };
    const parsed = annualReviewResultSchema.parse(okReply.result);
    expect(parsed.year).toBe(2026);
    expect(parsed.availableYears).toEqual([]);
    expect(parsed.activity.activeDays).toBe(0);
    expect(parsed.activity.busiestDay).toBeNull();
    expect(parsed.activity.longestStreakRange).toBeNull();
    expect(parsed.activity.monthly).toHaveLength(12);
    expect(parsed.rhythm.archetype).toBe("quiet");
    expect(parsed.rhythm.peakHour).toBeNull();
    expect(parsed.usage.costUsd).toBeNull();
    expect(parsed.usage.cacheHitRate).toBeNull();
    expect(parsed.usage.estimatedCacheSavingsUsd).toBeNull();
    expect(parsed.collaboration.longestSession).toBeNull();

    // Invalid params -> -32602
    await handleAnnualReviewRequest(host, {
      id: 2,
      method: ANNUAL_REVIEW_METHOD,
      params: { year: 1990 },
    });
    expect((replies[1] as { error?: { code?: number } }).error?.code).toBe(-32602);
  });

  it("extracts project basenames and classifies archetypes cleanly", () => {
    expect(extractProjectBasename("/Users/dev/code/my-app/")).toBe("my-app");
    expect(extractProjectBasename("C:\\work\\alpha\\beta\\")).toBe("beta");
    expect(extractProjectBasename("/")).toBeNull();
    expect(extractProjectBasename("C:\\")).toBeNull();
    expect(extractProjectBasename("   ")).toBeNull();

    const earlyHours = Array.from({ length: 24 }, (_, h) => (h === 6 ? 10 : 0));
    expect(classifyRhythmArchetype(earlyHours, 10, 6)).toBe("early_bird");

    const spreadHours = Array.from({ length: 24 }, (_, h) =>
      h === 8 || h === 13 || h === 19 || h === 21 ? 5 : 0,
    );
    expect(classifyRhythmArchetype(spreadHours, 20, 8)).toBe("all_day");
  });
});
