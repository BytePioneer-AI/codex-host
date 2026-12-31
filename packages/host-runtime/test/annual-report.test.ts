import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type {
  HarnessUsageEntry,
  HarnessUsageSource,
  HarnessUsageStatisticsCapability,
} from "@codexhost/harness-adapter";
import { FakeHarnessAdapter } from "@codexhost/harness-adapter/testing";
import { MappingStore, SchedulesStore, UiCardsStore } from "@codexhost/mapping-store";
import {
  ANNUAL_REPORT_METHOD,
  ANNUAL_REPORT_PROMPT_ACKNOWLEDGE_METHOD,
  ANNUAL_REPORT_PROMPT_GET_METHOD,
  annualReportResultSchema,
  classifyAnnualReport,
  groupMemberIdSchema,
  groupRoomIdSchema,
  harnessIdSchema,
  hostThreadIdSchema,
  hostTurnIdSchema,
  nativeSessionRefSchema,
  nativeTurnRefSchema,
  roleSlugSchema,
  uiCardIdSchema,
} from "@codexhost/shared-contracts";

import { AnnualReportService } from "../src/annual-report.js";
import { isExternalOnlyDesktopMethod } from "../src/external-only-desktop-methods.js";
import { ModelPriceCatalog } from "../src/model-prices.js";
import { UsageMeasurementsStore } from "../src/usage-measurements-store.js";
import { UsageStatistics } from "../src/usage-statistics.js";
import { createFixture, stopFixture, writeRequest } from "./app-server-host-fixture.js";

class FakeUsageStorage implements HarnessUsageStatisticsCapability {
  constructor(
    public sources: Map<string, { fingerprint: string; entries: HarnessUsageEntry[] }>,
    public modelLabels?: Readonly<Record<string, string>>,
  ) {}
  async listSources(): Promise<HarnessUsageSource[]> {
    return [...this.sources].map(([id, { fingerprint }]) => ({ id, fingerprint }));
  }
  async readSource(id: string): Promise<HarnessUsageEntry[]> {
    return this.sources.get(id)?.entries ?? [];
  }
  async readModelLabels(): Promise<Readonly<Record<string, string>> | undefined> {
    return this.modelLabels;
  }
}

function makeEntry(
  id: string,
  overrides: Partial<HarnessUsageEntry> & { occurredAtMs: number },
): HarnessUsageEntry {
  return {
    id,
    model: "priced-model",
    inputTokens: 1_000_000,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 100_000,
    ...overrides,
  } as HarnessUsageEntry;
}

let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "annual-report-"));
  await writeFile(
    path.join(directory, "pricing.json"),
    JSON.stringify({
      models: {
        "priced-model": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
        "no-cache-price": { input: 2, output: 8 },
      },
    }),
  );
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

function createHarnessStats(
  harnesses: Record<string, FakeUsageStorage>,
  nowMs = Date.UTC(2026, 11, 20, 12, 0, 0),
): { stats: UsageStatistics; service: AnnualReportService } {
  const stats = new UsageStatistics({
    directory: path.join(directory, "usage-statistics"),
    prices: new ModelPriceCatalog({ directory }),
    now: () => nowMs,
  });
  stats.attach(() =>
    Object.entries(harnesses).map(([harness, capability]) => ({ harness, capability })),
  );
  const service = new AnnualReportService({
    usageStatistics: stats,
    dataDirectory: directory,
  });
  return { stats, service };
}

async function settledReport(
  stats: UsageStatistics,
  service: AnnualReportService,
  params: Parameters<AnnualReportService["get"]>[0],
) {
  await service.get(params);
  await stats.settled();
  return annualReportResultSchema.parse(await service.get(params));
}

describe("AnnualReportService", () => {
  it("aggregates calendar year with timezone boundaries, exact cacheSavedUsd, 12-month split, and streaks", async () => {
    // 2025-12-31T20:30:00Z is 2026-01-01 04:30 in Asia/Shanghai, and 2025-12-31 in UTC.
    const crossYearBoundary = Date.UTC(2025, 11, 31, 20, 30, 0);
    const jan2 = Date.UTC(2026, 0, 2, 10, 0, 0);
    const jan3 = Date.UTC(2026, 0, 3, 10, 0, 0);
    const mar10 = Date.UTC(2026, 2, 10, 14, 0, 0);
    const mar11 = Date.UTC(2026, 2, 11, 14, 0, 0);
    const y2027 = Date.UTC(2027, 0, 5, 12, 0, 0);

    const codexStorage = new FakeUsageStorage(
      new Map([
        [
          "src-codex",
          {
            fingerprint: "1",
            entries: [
              // 1M cached input at input=$3, cacheRead=$0.3 => cacheSavedUsd = $2.70
              makeEntry("c-1", {
                occurredAtMs: crossYearBoundary,
                model: "priced-model",
                inputTokens: 1_500_000,
                cachedInputTokens: 1_000_000,
                cacheWriteInputTokens: 0,
                outputTokens: 100_000,
                reasoningOutputTokens: 25_000,
                sessionId: "sess-1",
                cwd: "/work/alpha",
              }),
              // Native costUsd override on a model without user price => NO cacheSavedUsd fabricated
              makeEntry("c-2", {
                occurredAtMs: jan2,
                model: "native-only-model",
                inputTokens: 1_000_000,
                cachedInputTokens: 800_000,
                outputTokens: 200_000,
                costUsd: 4.5,
                sessionId: "sess-1",
                cwd: "/work/alpha",
              }),
              // Missing cacheRead price => unpriced, 0 cacheSavedUsd
              makeEntry("c-3", {
                occurredAtMs: jan3,
                model: "no-cache-price",
                inputTokens: 500_000,
                cachedInputTokens: 200_000,
                outputTokens: 50_000,
                sessionId: "sess-2",
                cwd: "/work/beta",
              }),
              // 2027 entry for availableYears
              makeEntry("c-2027", {
                occurredAtMs: y2027,
                sessionId: "sess-2027",
              }),
            ],
          },
        ],
      ]),
      { "priced-model": "Priced Model Pro" },
    );

    const claudeStorage = new FakeUsageStorage(
      new Map([
        [
          "src-claude",
          {
            fingerprint: "1",
            entries: [
              // Peak day: 3M input + 500k output = 3.5M tokens; 2M cached => cacheSavedUsd = $5.40
              makeEntry("cl-1", {
                occurredAtMs: mar10,
                model: "priced-model",
                inputTokens: 3_000_000,
                cachedInputTokens: 2_000_000,
                cacheWriteInputTokens: 0,
                outputTokens: 500_000,
                sessionId: "cl-sess-1",
                cwd: "/work/alpha",
                sessionTitle: "Epic March Sprint",
              }),
              makeEntry("cl-2", {
                occurredAtMs: mar11,
                model: "priced-model",
                inputTokens: 500_000,
                cachedInputTokens: 0,
                outputTokens: 100_000,
                sessionId: "cl-sess-2",
                cwd: "/work/gamma",
              }),
            ],
          },
        ],
      ]),
    );

    const { stats, service } = createHarnessStats({
      codex: codexStorage,
      "claude-code": claudeStorage,
    });
    try {
      const shanghai = await settledReport(stats, service, {
        year: 2026,
        timeZone: "Asia/Shanghai",
      });
      expect(shanghai.year).toBe(2026);
      expect(shanghai.from).toBe("2026-01-01");
      expect(shanghai.to).toBe("2026-12-31");
      expect(shanghai.timeZone).toBe("Asia/Shanghai");
      expect(shanghai.availableYears).toEqual([2027, 2026]);
      expect(shanghai.reading.complete).toBe(true);
      expect(shanghai.totals.requests).toBe(5);
      expect(shanghai.totals.pricedRequests).toBe(4);
      expect(shanghai.totals.unpricedRequests).toBe(1);
      expect(shanghai.totals.unmeteredRequests).toBe(0);
      expect(shanghai.totals.totalSessions).toBe(4);
      // 2.70 (c-1) + 0 (c-2 native cost) + 0 (c-3 unpriced) + 5.40 (cl-1) + 0 (cl-2) = 8.10
      expect(shanghai.totals.cacheSavedUsd).toBeCloseTo(8.1, 6);
      expect(shanghai.streaks.activeDays).toBe(5);
      expect(shanghai.streaks.longestStreak).toBe(3); // Jan 1, Jan 2, Jan 3
      expect(shanghai.streaks.peakDay?.date).toBe("2026-03-10");
      expect(shanghai.streaks.peakDay?.tokens).toBe(3_500_000);
      expect(shanghai.monthly).toHaveLength(12);
      expect(shanghai.monthly[0]!.byHarness).toEqual([
        expect.objectContaining({ harness: "codex", requests: 3 }),
      ]);
      expect(shanghai.monthly[2]!.byHarness).toEqual([
        expect.objectContaining({ harness: "claude-code", requests: 2 }),
      ]);
      expect(shanghai.hourly).toHaveLength(24);
      expect(shanghai.modelLabels).toContainEqual({
        harness: "codex",
        model: "priced-model",
        label: "Priced Model Pro",
      });

      // Same data queried in UTC puts crossYearBoundary in 2025 instead of 2026!
      const utc2026 = annualReportResultSchema.parse(
        await service.get({ year: 2026, timeZone: "UTC" }),
      );
      expect(utc2026.availableYears).toEqual([2027, 2026, 2025]);
      expect(utc2026.totals.requests).toBe(4);
      expect(utc2026.totals.cacheSavedUsd).toBeCloseTo(5.4, 6);
      expect(utc2026.streaks.longestStreak).toBe(2);
    } finally {
      stats.close();
    }
  });

  it("excludes hermes session-aggregated timestamps from latestNightTime while ranking 00:00-04:59 above 23:00-23:59", async () => {
    const hermesOnlyStorage = new FakeUsageStorage(
      new Map([
        [
          "src-hermes",
          {
            fingerprint: "1",
            entries: [
              // 04:45 UTC (score 1725) — must NOT pollute latestNightTime
              makeEntry("h-1", { occurredAtMs: Date.UTC(2026, 4, 10, 4, 45, 0), sessionId: "hs1" }),
            ],
          },
        ],
      ]),
    );
    const piStorage = new FakeUsageStorage(
      new Map([
        [
          "src-pi",
          {
            fingerprint: "1",
            entries: [
              // 23:40 UTC (score 1420)
              makeEntry("p-1", {
                occurredAtMs: Date.UTC(2026, 4, 10, 23, 40, 0),
                sessionId: "ps1",
              }),
              // 01:15 UTC (score 1515) — beats 23:40
              makeEntry("p-2", { occurredAtMs: Date.UTC(2026, 4, 11, 1, 15, 0), sessionId: "ps1" }),
              // 06:30 UTC — early morning, not late night
              makeEntry("p-3", { occurredAtMs: Date.UTC(2026, 4, 11, 6, 30, 0), sessionId: "ps1" }),
            ],
          },
        ],
      ]),
    );

    const { stats, service } = createHarnessStats({ hermes: hermesOnlyStorage, pi: piStorage });
    try {
      const combined = await settledReport(stats, service, { year: 2026, timeZone: "UTC" });
      expect(combined.clock.lateNightRequests).toBe(3); // h-1, p-1, p-2
      expect(combined.clock.earlyMorningRequests).toBe(1); // p-3
      expect(combined.clock.latestNightTime).toBe("01:15");
      expect(combined.clock.latestNightScore).toBe(1440 + 75);
    } finally {
      stats.close();
    }

    // Hermes alone produces null latestNightTime/Score
    const isolated = createHarnessStats({ hermes: hermesOnlyStorage });
    try {
      const hermesOnly = await settledReport(isolated.stats, isolated.service, {
        year: 2026,
        timeZone: "UTC",
      });
      expect(hermesOnly.clock.lateNightRequests).toBe(1);
      expect(hermesOnly.clock.latestNightTime).toBeNull();
      expect(hermesOnly.clock.latestNightScore).toBeNull();
    } finally {
      isolated.stats.close();
    }
  });

  it("keeps pure-credits qoder entries free of fabricated USD or token counts", async () => {
    const qoderStorage = new FakeUsageStorage(
      new Map([
        [
          "src-qoder",
          {
            fingerprint: "1",
            entries: [
              {
                id: "q-1",
                occurredAtMs: Date.UTC(2026, 6, 1, 12, 0, 0),
                model: "qfmodel",
                inputTokens: 0,
                outputTokens: 0,
                tokensUnknown: true,
                credits: 12.5,
                sessionId: "q-s1",
                cwd: "/work/qoder",
              },
              {
                id: "q-2",
                occurredAtMs: Date.UTC(2026, 6, 2, 12, 0, 0),
                model: "qfmodel",
                inputTokens: 0,
                outputTokens: 0,
                tokensUnknown: true,
                credits: 7.5,
                sessionId: "q-s2",
                cwd: "/work/qoder",
              },
            ],
          },
        ],
      ]),
    );

    const { stats, service } = createHarnessStats({ qoder: qoderStorage });
    try {
      const report = await settledReport(stats, service, { year: 2026, timeZone: "UTC" });
      expect(report.totals.requests).toBe(2);
      expect(report.totals.unmeteredRequests).toBe(2);
      expect(report.totals.pricedRequests).toBe(0);
      expect(report.totals.unpricedRequests).toBe(0);
      expect(report.totals.inputTokens).toBe(0);
      expect(report.totals.outputTokens).toBe(0);
      expect(report.totals.costUsd).toBe(0);
      expect(report.totals.cacheSavedUsd).toBe(0);
      expect(report.credits).toEqual([
        {
          harness: "qoder",
          model: "qfmodel",
          credits: 20,
          reportedRequests: 2,
          requests: 2,
        },
      ]);
      expect(report.byHarness).toEqual([
        { harness: "qoder", requests: 2, tokens: 0, costUsd: 0, sessions: 2 },
      ]);
      const classified = classifyAnnualReport(report);
      expect(classified.currencyMode).toBe("credits");
      expect(classified.visibility.showUsd).toBe(false);
      expect(classified.visibility.showCredits).toBe(true);
    } finally {
      stats.close();
    }
  });

  it("aggregates local mapping-store orchestration, v4 usage measurements, fromMappingOnly harnesses, and survives corrupt files", async () => {
    const mappingDir = path.join(directory, "mapping-store");
    const store = new MappingStore({
      directory: mappingDir,
      now: () => new Date("2026-06-15T10:00:00Z"),
    });
    const measurements = new UsageMeasurementsStore(directory, () => undefined);
    const piStorage = new FakeUsageStorage(
      new Map([
        [
          "src-pi",
          {
            fingerprint: "1",
            entries: [
              makeEntry("pi-req-1", {
                occurredAtMs: Date.UTC(2026, 5, 15, 10, 0, 0),
                sessionId: "native-pi-1",
                cwd: "/work/repo",
                sessionTitle: "Raw prompt fallback",
              }),
            ],
          },
        ],
      ]),
    );
    const { stats, service } = createHarnessStats({ pi: piStorage });
    try {
      await store.initialize();

      const architectRole = {
        slug: roleSlugSchema.parse("architect"),
        name: "System Architect",
        avatar: "builtin:architect-otter" as const,
        accentColor: "mist" as const,
      };
      const reviewerRole = {
        slug: roleSlugSchema.parse("reviewer"),
        name: "Code Reviewer",
        avatar: "builtin:reviewer-otter" as const,
        accentColor: "sage" as const,
      };

      // 1. Primary pi thread with turns, usageSnapshot, title, and roleSnapshot
      const piThreadId = hostThreadIdSchema.parse(randomUUID());
      await store.createProvisional({
        hostThreadId: piThreadId,
        createRequestId: "req-pi-1",
        harnessId: harnessIdSchema.parse("pi"),
        cwd: "/work/repo",
        title: "史诗级年度重构",
        transportModelId: "codexhost/pi-native",
        ephemeral: false,
        historyMode: "paginated",
        roleSnapshot: architectRole,
      });
      const piRef = nativeSessionRefSchema.parse({
        harnessId: "pi",
        nativeSessionId: "native-pi-1",
        formatVersion: 1,
      });
      await store.commitReady({
        hostThreadId: piThreadId,
        nativeSessionRef: piRef,
        turnMappings: [1, 2, 3].map((n) => ({
          hostTurnId: hostTurnIdSchema.parse(`pi-turn-${n}`),
          nativeTurnRef: nativeTurnRefSchema.parse({
            harnessId: "pi",
            nativeSessionId: "native-pi-1",
            nativeTurnKey: `nt-${n}`,
            formatVersion: 1,
          }),
        })),
      });
      await store.saveUsageSnapshot(piThreadId, piRef, {
        contextUsedTokens: 180_000,
        contextWindowTokens: 200_000,
      });

      // 2. Fork, side-chat, subagent, and a mapping-only harness (opencode)
      const forkId = hostThreadIdSchema.parse(randomUUID());
      await store.createProvisional({
        hostThreadId: forkId,
        createRequestId: "req-fork",
        harnessId: harnessIdSchema.parse("claude-code"),
        cwd: "/work/repo",
        title: "Forked branch",
        transportModelId: "codexhost/claude-code",
        ephemeral: false,
        historyMode: "paginated",
        forkSource: { hostThreadId: piThreadId, hostTurnId: hostTurnIdSchema.parse("pi-turn-1") },
        roleSnapshot: architectRole,
      });
      const sideChatId = hostThreadIdSchema.parse(randomUUID());
      await store.createProvisional({
        hostThreadId: sideChatId,
        createRequestId: "req-side",
        harnessId: harnessIdSchema.parse("claude-code"),
        cwd: "/work/repo",
        title: "Side chat",
        transportModelId: "codexhost/claude-code",
        ephemeral: false,
        historyMode: "paginated",
        attachedToThreadId: piThreadId,
        roleSnapshot: reviewerRole,
      });
      const subagentId = hostThreadIdSchema.parse(randomUUID());
      await store.createProvisional({
        hostThreadId: subagentId,
        createRequestId: "req-sub",
        harnessId: harnessIdSchema.parse("opencode"),
        cwd: "/work/repo",
        title: "Subagent worker",
        transportModelId: "codexhost/opencode",
        ephemeral: false,
        historyMode: "paginated",
        subagent: { parentHostThreadId: piThreadId, nativeSubagentId: "sub-1" },
      });

      // Official role snapshot with mtime in 2026
      const officialThreadId = hostThreadIdSchema.parse(randomUUID());
      await store.saveOfficialRoleSnapshot(officialThreadId, architectRole);
      const officialSnapFile = path.join(
        mappingDir,
        "official-role-snapshots",
        `${encodeURIComponent(officialThreadId)}.json`,
      );
      const snapTime = new Date("2026-07-01T00:00:00Z");
      await utimes(officialSnapFile, snapTime, snapTime);

      // 3. Handoffs (2 in 2026 + 1 in 2025 excluded)
      const hTarget1 = hostThreadIdSchema.parse(randomUUID());
      const hTarget2 = hostThreadIdSchema.parse(randomUUID());
      const hTarget3 = hostThreadIdSchema.parse(randomUUID());
      const baseHandoff = {
        sourceThreadId: piThreadId,
        totalTurns: 3,
        boundaryTurnNumber: 3,
        includedTurnNumbers: [1, 2, 3],
        omittedTurns: 0,
        preview: "handoff summary",
      };
      await store.saveThreadHandoff(hTarget1, {
        ...baseHandoff,
        sourceHarnessId: harnessIdSchema.parse("claude-code"),
        targetHarnessId: harnessIdSchema.parse("codex"),
        createdAtMs: Date.UTC(2026, 6, 1, 10, 0, 0),
      });
      await store.saveThreadHandoff(hTarget2, {
        ...baseHandoff,
        sourceHarnessId: harnessIdSchema.parse("claude-code"),
        targetHarnessId: harnessIdSchema.parse("codex"),
        createdAtMs: Date.UTC(2026, 6, 2, 10, 0, 0),
      });
      await store.saveThreadHandoff(hTarget3, {
        ...baseHandoff,
        sourceHarnessId: harnessIdSchema.parse("codex"),
        targetHarnessId: harnessIdSchema.parse("pi"),
        createdAtMs: Date.UTC(2025, 11, 20, 10, 0, 0),
      });

      // 4. Delegations: tree root -> (child1 -> grandchild1, child2) => size 4; plus separate tree of size 2
      const digest = createHash("sha256").update("task").digest("hex");
      const rootT = hostThreadIdSchema.parse(randomUUID());
      const child1T = hostThreadIdSchema.parse(randomUUID());
      const child2T = hostThreadIdSchema.parse(randomUUID());
      const grandT = hostThreadIdSchema.parse(randomUUID());
      const otherRootT = hostThreadIdSchema.parse(randomUUID());
      const otherChildT = hostThreadIdSchema.parse(randomUUID());
      for (const [parent, child] of [
        [rootT, child1T],
        [rootT, child2T],
        [child1T, grandT],
        [otherRootT, otherChildT],
      ] as const) {
        await store.createDelegation({
          delegationId: hostThreadIdSchema.parse(randomUUID()),
          parentHostThreadId: parent,
          childHostThreadId: child,
          sourceHarnessId: harnessIdSchema.parse("codex"),
          targetHarnessId: harnessIdSchema.parse("pi"),
          taskDigest: digest,
        });
      }

      // 5. Group room with agent messages & hops
      const roomId = groupRoomIdSchema.parse(randomUUID());
      const mCodex = groupMemberIdSchema.parse(randomUUID());
      const mClaude = groupMemberIdSchema.parse(randomUUID());
      await store.saveGroupRoom({
        formatVersion: 1,
        roomId,
        title: "Architecture Room",
        defaultCwd: "/work/repo",
        maxAgentHops: 8,
        unmentionedPolicy: "none",
        lastSeq: 0,
        rosterVersion: 1,
        humanEpoch: 0,
        relayPaused: false,
        pinned: false,
        createdAt: "2026-06-01T00:00:00Z",
        updatedAt: "2026-06-01T00:00:00Z",
        members: [
          {
            memberId: mCodex,
            handle: "codex",
            displayName: "Codex",
            harnessId: harnessIdSchema.parse("codex"),
            threadId: piThreadId,
            cwd: "/work/repo",
            status: "active",
            joinedAtSeq: 0,
            lastDeliveredSeq: 0,
            lastRosterVersion: 1,
            createdAt: "2026-06-01T00:00:00Z",
          },
          {
            memberId: mClaude,
            handle: "claude",
            displayName: "Claude",
            harnessId: harnessIdSchema.parse("claude-code"),
            threadId: forkId,
            cwd: "/work/repo",
            status: "active",
            joinedAtSeq: 0,
            lastDeliveredSeq: 0,
            lastRosterVersion: 1,
            createdAt: "2026-06-01T00:00:00Z",
          },
        ],
      });
      await store.appendGroupMessage({
        roomId,
        seq: 1,
        messageId: "gm-1",
        senderType: "user",
        content: "Please design this",
        mentionedMemberIds: [mCodex],
        hopCount: 0,
        createdAt: "2026-06-01T08:00:00Z",
      });
      await store.appendGroupMessage({
        roomId,
        seq: 2,
        messageId: "gm-2",
        senderType: "agent",
        senderMemberId: mCodex,
        senderName: "Codex",
        content: "Draft ready",
        mentionedMemberIds: [mClaude],
        hopCount: 1,
        createdAt: "2026-06-01T08:01:00Z",
      });
      await store.appendGroupMessage({
        roomId,
        seq: 3,
        messageId: "gm-3",
        senderType: "agent",
        senderMemberId: mClaude,
        senderName: "Claude",
        content: "Reviewing",
        mentionedMemberIds: [mCodex],
        hopCount: 2,
        createdAt: "2026-06-01T08:02:00Z",
      });
      await store.appendGroupMessage({
        roomId,
        seq: 4,
        messageId: "gm-4",
        senderType: "agent",
        senderMemberId: mCodex,
        senderName: "Codex",
        content: "Finalized",
        mentionedMemberIds: [],
        hopCount: 5,
        createdAt: "2026-06-01T08:03:00Z",
      });

      // 6. Schedule runs (completed night, completed_silent night, failed day, skipped_missed night)
      const schedulesStore = new SchedulesStore(path.join(mappingDir, "schedules"));
      const scheduleId = randomUUID();
      await schedulesStore.appendRun({
        runId: "r-1",
        runNumber: 1,
        scheduleId,
        triggerKind: "scheduled",
        scheduledFor: Date.UTC(2026, 6, 1, 2, 30, 0),
        startedAt: Date.UTC(2026, 6, 1, 2, 30, 0),
        finishedAt: Date.UTC(2026, 6, 1, 2, 32, 0),
        status: "completed",
      });
      await schedulesStore.appendRun({
        runId: "r-2",
        runNumber: 2,
        scheduleId,
        triggerKind: "scheduled",
        scheduledFor: Date.UTC(2026, 6, 2, 5, 15, 0),
        startedAt: Date.UTC(2026, 6, 2, 5, 15, 0),
        finishedAt: Date.UTC(2026, 6, 2, 5, 16, 0),
        status: "completed_silent",
      });
      await schedulesStore.appendRun({
        runId: "r-3",
        runNumber: 3,
        scheduleId,
        triggerKind: "manual",
        scheduledFor: Date.UTC(2026, 6, 2, 14, 0, 0),
        startedAt: Date.UTC(2026, 6, 2, 14, 0, 0),
        finishedAt: Date.UTC(2026, 6, 2, 14, 1, 0),
        status: "failed",
      });
      await schedulesStore.appendRun({
        runId: "r-4",
        runNumber: 4,
        scheduleId,
        triggerKind: "scheduled",
        scheduledFor: Date.UTC(2026, 6, 3, 3, 0, 0),
        startedAt: Date.UTC(2026, 6, 3, 3, 0, 0),
        status: "skipped_missed",
      });

      // 7. UI Cards (1 submitted, 1 dismissed in 2026; 1 in 2025 excluded)
      const uiCardsStore = new UiCardsStore(path.join(mappingDir, "ui-cards"), {
        now: () => new Date("2026-06-15T10:00:00Z"),
      });
      const card1 = uiCardIdSchema.parse("card-1");
      const card2 = uiCardIdSchema.parse("card-2");
      const cardOld = uiCardIdSchema.parse("card-old");
      const decidePayload = {
        kind: "decide" as const,
        title: "Choose approach",
        options: [
          {
            id: "a",
            label: "Option A",
            summary: "Summary A",
            preview: { kind: "html" as const, html: "<p>A</p>" },
          },
          {
            id: "b",
            label: "Option B",
            summary: "Summary B",
            preview: { kind: "html" as const, html: "<p>B</p>" },
          },
        ],
      };
      await uiCardsStore.createCard({
        cardId: card1,
        scope: { kind: "thread", threadId: piThreadId },
        kind: "decide",
        interactionMode: "blocking",
        status: "pending",
        payload: decidePayload,
        createdAt: "2026-06-15T10:00:00Z",
        updatedAt: "2026-06-15T10:00:00Z",
      });
      await uiCardsStore.submitCard(card1, { kind: "decide", selectedOptionId: "a" });
      await uiCardsStore.createCard({
        cardId: card2,
        scope: { kind: "thread", threadId: piThreadId },
        kind: "decide",
        interactionMode: "blocking",
        status: "pending",
        payload: decidePayload,
        createdAt: "2026-06-15T11:00:00Z",
        updatedAt: "2026-06-15T11:00:00Z",
      });
      await uiCardsStore.dismissCard(card2);
      await uiCardsStore.createCard({
        cardId: cardOld,
        scope: { kind: "thread", threadId: piThreadId },
        kind: "decide",
        interactionMode: "blocking",
        status: "pending",
        payload: decidePayload,
        createdAt: "2025-10-01T10:00:00Z",
        updatedAt: "2025-10-01T10:00:00Z",
      });

      // 8. Usage measurements (v4 timings + TTFT; v3 must be filtered out by schema)
      measurements.record(
        "codex-usage:/home",
        "sess-m1",
        "turn-m1",
        Date.UTC(2026, 5, 1, 10, 0, 0),
        {
          timeToFirstOutputMs: 1000,
          outputTimings: [
            {
              version: 4,
              requestId: "req-v4-1",
              turnId: "turn-m1",
              outputTokens: 1000,
              startedAtMs: Date.UTC(2026, 5, 1, 10, 0, 0),
              completedAtMs: Date.UTC(2026, 5, 1, 10, 0, 5), // 5000ms => 200 TPS
            },
            {
              version: 3,
              requestId: "req-v3-ignored",
              turnId: "turn-m1",
              outputTokens: 99_999,
              startedAtMs: Date.UTC(2026, 5, 1, 10, 1, 0),
              completedAtMs: Date.UTC(2026, 5, 1, 10, 1, 1),
            },
          ],
        },
      );
      await measurements.flush("codex-usage:/home", "sess-m1");
      measurements.record(
        "codex-usage:/home",
        "sess-m2",
        "turn-m2",
        Date.UTC(2026, 5, 2, 10, 0, 0),
        {
          timeToFirstOutputMs: 2000,
          outputTimings: [
            {
              version: 4,
              requestId: "req-v4-2",
              turnId: "turn-m2",
              outputTokens: 3000,
              startedAtMs: Date.UTC(2026, 5, 2, 10, 0, 0),
              completedAtMs: Date.UTC(2026, 5, 2, 10, 0, 10), // 10000ms => 300 TPS
            },
          ],
        },
      );
      await measurements.flush("codex-usage:/home", "sess-m2");

      // Plant corrupt files to verify graceful skip
      await writeFile(path.join(mappingDir, "threads", "corrupt.json"), "{broken json");
      await writeFile(path.join(directory, "usage-measurements-v1", "corrupt.json"), "not-json");
      await writeFile(path.join(mappingDir, "delegations", "corrupt.json"), "{}");
      await mkdir(path.join(mappingDir, "ui-cards", "cards"), { recursive: true });
      await writeFile(path.join(mappingDir, "ui-cards", "cards", "corrupt.json"), "[]");

      const report = await settledReport(stats, service, { year: 2026, timeZone: "UTC" });

      // Mapping-only harnesses merged into byHarness
      expect(report.byHarness).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ harness: "pi", requests: 1, sessions: 1 }),
          expect.objectContaining({
            harness: "claude-code",
            requests: 0,
            tokens: 0,
            sessions: 2,
            fromMappingOnly: true,
          }),
          expect.objectContaining({
            harness: "opencode",
            requests: 0,
            tokens: 0,
            sessions: 1,
            fromMappingOnly: true,
          }),
        ]),
      );
      expect(report.totals.totalSessions).toBe(4);
      expect(report.totals.totalTurns).toBe(3);

      // Top session enriched with persisted title, turns, and contextUsagePercent
      expect(report.topSessions[0]).toMatchObject({
        harness: "pi",
        sessionId: "native-pi-1",
        title: "史诗级年度重构",
        turns: 3,
        contextUsagePercent: 90,
      });

      // Performance
      expect(report.performance.peakTps).toBeCloseTo(300, 6);
      expect(report.performance.tpsOutputTokensSum).toBe(4000);
      expect(report.performance.tpsDurationMsSum).toBe(15_000);
      expect(report.performance.avgTps).toBeCloseTo((4000 * 1000) / 15_000, 6);
      expect(report.performance.avgTtftMs).toBe(1500);
      expect(report.performance.ttftSumMs).toBe(3000);
      expect(report.performance.ttftSamples).toBe(2);
      expect(report.performance.maxContextUsagePercent).toBe(90);
      expect(report.performance.maxContextUsedTokens).toBe(180_000);
      expect(report.performance.maxContextWindowTokens).toBe(200_000);
      expect(report.performance.measuredSessions).toBe(3);

      // Collaboration
      expect(report.collaboration).toEqual({
        handoffsTotal: 2,
        topHandoffPairs: [{ sourceHarness: "claude-code", targetHarness: "codex", count: 2 }],
        delegationsTotal: 4,
        maxDelegationTreeSize: 4,
        forksTotal: 1,
        sideChatsTotal: 1,
        subagentsTotal: 1,
        groupRoomsActive: 1,
        groupAgentMessages: 3,
        groupMaxHops: 5,
        groupTopSpeaker: { name: "Codex", harness: "codex", messages: 2 },
        scheduleRunsTotal: 4,
        scheduleSucceededRuns: 2,
        scheduleNightRuns: 2,
        topRole: {
          slug: "architect",
          name: "System Architect",
          avatar: "builtin:architect-otter",
          accentColor: "mist",
          count: 3,
        },
        uiCardsTotal: 2,
        uiCardsSubmitted: 1,
      });
    } finally {
      await measurements.close();
      await store.close();
      stats.close();
    }
  });

  it("returns a clean schema-valid empty report when directories are missing and serves ANNUAL_REPORT_METHOD over Host RPC", async () => {
    expect(isExternalOnlyDesktopMethod(ANNUAL_REPORT_METHOD)).toBe(true);

    const emptyStats = new UsageStatistics({
      directory: path.join(directory, "empty-usage"),
      prices: new ModelPriceCatalog({ directory }),
      now: () => Date.UTC(2026, 5, 1),
    });
    const emptyService = new AnnualReportService({
      usageStatistics: emptyStats,
      dataDirectory: path.join(directory, "nonexistent-data"),
    });
    try {
      const emptyReport = await settledReport(emptyStats, emptyService, {
        year: 2024,
        timeZone: "UTC",
      });
      expect(emptyReport.year).toBe(2024);
      expect(emptyReport.availableYears).toEqual([2024]);
      expect(emptyReport.totals.requests).toBe(0);
      expect(emptyReport.streaks).toEqual({ activeDays: 0, longestStreak: 0, peakDay: null });
      expect(emptyReport.clock.peakHour).toBeNull();
      expect(emptyReport.clock.latestNightTime).toBeNull();
      expect(emptyReport.performance.peakTps).toBeNull();
      expect(emptyReport.collaboration.handoffsTotal).toBe(0);
      expect(classifyAnnualReport(emptyReport).profile).toBe("U0_empty");
    } finally {
      emptyStats.close();
    }

    // Host RPC wiring test (Console + Desktop JSON-RPC + invalid params)
    const storage = new FakeUsageStorage(
      new Map([
        [
          "one",
          {
            fingerprint: "1",
            entries: [
              makeEntry("rpc-1", {
                occurredAtMs: Date.UTC(2026, 7, 15, 10, 0, 0),
                sessionId: "rpc-s1",
              }),
            ],
          },
        ],
      ]),
    );
    const adapter = Object.assign(new FakeHarnessAdapter(harnessIdSchema.parse("pi")), {
      usageStatistics: storage,
    });
    const hostStats = new UsageStatistics({
      directory: path.join(directory, "rpc-usage"),
      prices: new ModelPriceCatalog({ directory }),
      now: () => Date.UTC(2026, 7, 15, 12, 0, 0),
    });
    const hostAnnualReport = new AnnualReportService({
      usageStatistics: hostStats,
      dataDirectory: directory,
    });
    const fixture = createFixture({
      externalAdapters: new Map([["pi", adapter]]) as never,
      usageStatistics: hostStats,
      annualReport: hostAnnualReport,
    });
    try {
      await fixture.host.handleConsoleRequest(ANNUAL_REPORT_METHOD, { year: 2026 });
      await hostStats.settled();
      const consoleReply = await fixture.host.handleConsoleRequest(ANNUAL_REPORT_METHOD, {
        year: 2026,
        timeZone: "UTC",
      });
      expect(consoleReply).toMatchObject({
        result: {
          year: 2026,
          totals: { requests: 1 },
          byHarness: [{ harness: "pi", requests: 1, sessions: 1 }],
        },
      });
      expect(annualReportResultSchema.safeParse(consoleReply.result).success).toBe(true);

      // Invalid params return JSON-RPC -32602
      expect(
        await fixture.host.handleConsoleRequest(ANNUAL_REPORT_METHOD, { year: 1999 }),
      ).toMatchObject({ error: { code: -32602 } });
      expect(
        await fixture.host.handleConsoleRequest(ANNUAL_REPORT_METHOD, {
          year: 2026,
          timeZone: "Not/A_Zone",
        }),
      ).toMatchObject({ error: { code: -32602 } });

      // Desktop JSON-RPC path
      await fixture.ready;
      writeRequest(fixture.desktopInput, {
        id: 108,
        method: ANNUAL_REPORT_METHOD,
        params: { year: 2026, timeZone: "Asia/Shanghai" },
      });
      const desktopReply = await fixture.collector.waitFor((message) => message.id === 108);
      expect(annualReportResultSchema.safeParse(desktopReply.result).success).toBe(true);
      expect(desktopReply).toMatchObject({
        result: { year: 2026, timeZone: "Asia/Shanghai", totals: { requests: 1 } },
      });

      // Prompt state: unread year with data should prompt once, then stay quiet after acknowledge
      const beforeAck = await fixture.host.handleConsoleRequest(ANNUAL_REPORT_PROMPT_GET_METHOD, {
        year: 2026,
        timeZone: "UTC",
      });
      expect(beforeAck).toMatchObject({
        result: { year: 2026, shouldPrompt: true, acknowledged: false, hasData: true },
      });
      const emptyYear = await fixture.host.handleConsoleRequest(ANNUAL_REPORT_PROMPT_GET_METHOD, {
        year: 2025,
        timeZone: "UTC",
      });
      expect(emptyYear).toMatchObject({
        result: { year: 2025, shouldPrompt: false, acknowledged: false, hasData: false },
      });
      const ackReply = await fixture.host.handleConsoleRequest(
        ANNUAL_REPORT_PROMPT_ACKNOWLEDGE_METHOD,
        { year: 2026 },
      );
      expect(ackReply).toMatchObject({ result: { acknowledged: true } });
      const afterAck = await fixture.host.handleConsoleRequest(ANNUAL_REPORT_PROMPT_GET_METHOD, {
        year: 2026,
        timeZone: "UTC",
      });
      expect(afterAck).toMatchObject({
        result: { year: 2026, shouldPrompt: false, acknowledged: true, hasData: true },
      });
    } finally {
      hostStats.close();
      await stopFixture(fixture);
    }
  });

  it("does not trigger the invitation prompt for 1-2 mapping-only sessions without usage entries", async () => {
    const mappingDir = path.join(directory, "sparse-mapping");
    const store = new MappingStore({
      directory: mappingDir,
      now: () => new Date("2026-06-15T10:00:00Z"),
    });
    const sparseStats = new UsageStatistics({
      directory: path.join(directory, "sparse-usage"),
      prices: new ModelPriceCatalog({ directory }),
      now: () => Date.UTC(2026, 6, 15, 12, 0, 0),
    });
    const sparseService = new AnnualReportService({
      usageStatistics: sparseStats,
      dataDirectory: directory,
      mappingStoreDirectory: mappingDir,
    });
    try {
      await store.initialize();
      const createSession = async (index: number) => {
        await store.createProvisional({
          hostThreadId: hostThreadIdSchema.parse(randomUUID()),
          createRequestId: `req-sparse-${index}`,
          harnessId: harnessIdSchema.parse("fake-smoke"),
          cwd: "/work/smoke",
          title: `Smoke ${index}`,
          transportModelId: "codexhost/fake-smoke",
          ephemeral: false,
          historyMode: "paginated",
        });
      };

      await createSession(1);
      await sparseStats.prepareSnapshot({ waitForRefresh: true });
      await sparseStats.settled();
      expect(await sparseService.hasDataForYear(2026, "UTC")).toEqual({
        hasData: false,
        pending: false,
      });

      await createSession(2);
      expect(await sparseService.hasDataForYear(2026, "UTC")).toEqual({
        hasData: false,
        pending: false,
      });

      await createSession(3);
      expect(await sparseService.hasDataForYear(2026, "UTC")).toEqual({
        hasData: true,
        pending: false,
      });
    } finally {
      await store.close();
      sparseStats.close();
    }
  });
});
