import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type {
  HarnessUsageEntry,
  HarnessUsageStatisticsCapability,
  HarnessUsageSubagentEdge,
  HostUsageRequest,
} from "@codexhost/harness-adapter";
import type { StoredDelegationRecordV1, StoredThreadSummaryV1 } from "@codexhost/mapping-store";
import type { UsagePriceLookup } from "@codexhost/session-runtime/usage-metering";
import {
  harnessIdSchema,
  hostThreadIdSchema,
  type UsageStatisticsTotals,
} from "@codexhost/shared-contracts";

import { ModelPriceCatalog } from "../src/model-prices.js";
import { UsageStatistics } from "../src/usage-statistics.js";
import { createHarnessUsageCache, listCachedSessionIds } from "../src/usage-statistics-store.js";
import {
  buildCanonicalSubagentForest,
  buildThreadUsageSubagentRollup,
  collectUsageNotificationTargets,
  collectUnifiedSubagentEdges,
  createHostRollupInspector,
  inspectAnyThreadSubagentRollup,
  rollupUsageStatisticsSessions,
  sessionCompositeKey,
  type SubagentRelationEdge,
  type UsageStatisticsSessionGroupInput,
} from "../src/usage-subagent-rollup.js";

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

function makeTotals(
  costUsd: number,
  inputTokens = 1_000,
  outputTokens = 200,
  extra: Partial<UsageStatisticsTotals> = {},
): UsageStatisticsTotals {
  return {
    requests: 1,
    inputTokens,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    cacheKnownInputTokens: inputTokens,
    cacheHitCachedInputTokens: 0,
    cacheHitInputTokens: inputTokens,
    outputTokens,
    reasoningOutputTokens: 0,
    costUsd,
    unpricedRequests: 0,
    unmeteredRequests: 0,
    ...extra,
  };
}

function makeGroup(
  sessionId: string,
  costUsd: number,
  options: {
    harness?: string;
    project?: string | null;
    title?: string;
    model?: string;
    firstAtMs?: number;
    lastAtMs?: number;
    totals?: Partial<UsageStatisticsTotals>;
  } = {},
): UsageStatisticsSessionGroupInput {
  return {
    harness: options.harness ?? "codex-usage",
    sessionId,
    project: options.project ?? "/workspace/demo",
    ...(options.title ? { title: options.title } : {}),
    models: new Map([[options.model ?? "gpt-5", 1]]),
    firstAtMs: options.firstAtMs ?? 1_700_000_000_000,
    lastAtMs: options.lastAtMs ?? 1_700_000_001_000,
    totals: makeTotals(costUsd, 1_000, 200, options.totals),
  };
}

const FIXED_PRICES: UsagePriceLookup = {
  find(model) {
    if (model === "model-10") return { input: 10, output: 10, cacheRead: 1, cacheWrite: 10 };
    if (model === "model-5") return { input: 5, output: 5, cacheRead: 0.5, cacheWrite: 5 };
    return null;
  },
};

describe("usage subagent rollup pure algorithms", () => {
  it("recursively rolls up root + child + grandchild ($10 + $5 + $3 = $18) without changing global totals", () => {
    const sessions = [
      makeGroup("root", 10, { title: "Main Task", lastAtMs: 1_700_000_001_000 }),
      makeGroup("sub-a", 5, { title: "Subagent A", lastAtMs: 1_700_000_002_000 }),
      makeGroup("sub-b", 3, { title: "Subagent B", lastAtMs: 1_700_000_003_000 }),
      makeGroup("fork-f", 4, { title: "Ordinary Fork" }),
    ];
    const edges: SubagentRelationEdge[] = [
      {
        parentHarness: "codex-usage",
        parentSessionId: "root",
        childHarness: "codex-usage",
        childSessionId: "sub-a",
      },
      {
        parentHarness: "codex-usage",
        parentSessionId: "sub-a",
        childHarness: "codex-usage",
        childSessionId: "sub-b",
      },
    ];

    const rolled = rollupUsageStatisticsSessions({
      sessions,
      edges,
      harnessFilter: null,
      knownSessionKeys: new Set(sessions.map((s) => sessionCompositeKey(s.harness, s.sessionId))),
    });

    expect(rolled).toHaveLength(2);
    const rootRow = rolled.find((s) => s.sessionId === "root");
    const forkRow = rolled.find((s) => s.sessionId === "fork-f");
    expect(rootRow).toBeDefined();
    expect(forkRow).toBeDefined();
    expect(rootRow!.costUsd).toBe(18);
    expect(rootRow!.requests).toBe(3);
    expect(rootRow!.lastAtMs).toBe(1_700_000_003_000);
    expect(rootRow!.selfTotals?.costUsd).toBe(10);
    expect(rootRow!.subagentCount).toBe(2);
    expect(rootRow!.subagentIncomplete).toBeUndefined();
    expect(
      rootRow!.subagents?.map((s) => [s.sessionId, s.parentSessionId, s.depth, s.costUsd]),
    ).toEqual([
      ["sub-a", "root", 1, 5],
      ["sub-b", "sub-a", 2, 3],
    ]);
    // Ordinary fork remains independent with no subagents attached.
    expect(forkRow!.costUsd).toBe(4);
    expect(forkRow!.subagents).toBeUndefined();

    // Global totals invariant: sum across rolled-up sessions strictly equals raw session sum.
    const rawTotal = sessions.reduce((sum, s) => sum + s.totals.costUsd, 0);
    const rolledTotal = rolled.reduce((sum, s) => sum + s.costUsd, 0);
    expect(rolledTotal).toBe(rawTotal);
  });

  it("deterministically breaks cycles and ignores self-loops without losing or double-counting usage", () => {
    const edges: SubagentRelationEdge[] = [
      {
        parentHarness: "codex-usage",
        parentSessionId: "a",
        childHarness: "codex-usage",
        childSessionId: "b",
      },
      {
        parentHarness: "codex-usage",
        parentSessionId: "b",
        childHarness: "codex-usage",
        childSessionId: "c",
      },
      {
        parentHarness: "codex-usage",
        parentSessionId: "c",
        childHarness: "codex-usage",
        childSessionId: "a",
      },
      {
        parentHarness: "codex-usage",
        parentSessionId: "a",
        childHarness: "codex-usage",
        childSessionId: "a",
      },
    ];
    const forest = buildCanonicalSubagentForest(edges);
    const keyA = sessionCompositeKey("codex-usage", "a");
    const keyB = sessionCompositeKey("codex-usage", "b");
    const keyC = sessionCompositeKey("codex-usage", "c");
    expect(forest.rootOf(keyA)).toBe(keyA);
    expect(forest.rootOf(keyB)).toBe(keyA);
    expect(forest.rootOf(keyC)).toBe(keyA);

    const sessions = [makeGroup("a", 10), makeGroup("b", 5), makeGroup("c", 3)];
    const rolled = rollupUsageStatisticsSessions({
      sessions,
      edges,
      harnessFilter: null,
    });
    expect(rolled).toHaveLength(1);
    expect(rolled[0]!.sessionId).toBe("a");
    expect(rolled[0]!.costUsd).toBe(18);
    expect(rolled[0]!.requests).toBe(3);
  });

  it("excludes ordinary forks, attached Side Chats, and detached delegations when building unified edges", () => {
    const hostRecords = [
      {
        hostThreadId: "ext-parent",
        harnessId: "claude-code",
        state: "ready",
        title: "External Root",
        cwd: "/workspace/demo",
        nativeSessionRef: { harnessId: "claude-code", nativeSessionId: "native-root" },
      },
      {
        hostThreadId: "ext-fork",
        harnessId: "claude-code",
        state: "ready",
        title: "Forked Thread",
        forkSource: { hostThreadId: "ext-parent", hostTurnId: "t1" },
        nativeSessionRef: { harnessId: "claude-code", nativeSessionId: "native-fork" },
      },
      {
        hostThreadId: "ext-sidechat",
        harnessId: "claude-code",
        state: "ready",
        title: "Side Chat",
        attachedToThreadId: "ext-parent",
        nativeSessionRef: { harnessId: "claude-code", nativeSessionId: "native-sidechat" },
      },
      {
        hostThreadId: "ext-sub",
        harnessId: "claude-code",
        state: "ready",
        title: "External Subagent",
        subagent: { parentHostThreadId: "ext-parent", nativeSubagentId: "s1" },
        nativeSessionRef: { harnessId: "claude-code", nativeSessionId: "native-sub" },
      },
      {
        hostThreadId: "ext-delegated",
        harnessId: "claude-code",
        state: "ready",
        title: "Delegated Child",
        nativeSessionRef: { harnessId: "claude-code", nativeSessionId: "native-delegated" },
      },
      {
        hostThreadId: "ext-detached",
        harnessId: "claude-code",
        state: "ready",
        title: "Detached Child",
        nativeSessionRef: { harnessId: "claude-code", nativeSessionId: "native-detached" },
      },
    ] as unknown as StoredThreadSummaryV1[];

    const hostDelegations = [
      {
        formatVersion: 1,
        revision: 1,
        delegationId: "del-1",
        parentHostThreadId: "codex-root",
        childHostThreadId: "ext-delegated",
        sourceHarnessId: "codex",
        targetHarnessId: "claude-code",
        status: "completed",
        taskDigest: "a".repeat(64),
        createdAt: "2026-12-20T00:00:00Z",
        updatedAt: "2026-12-20T00:01:00Z",
      },
      {
        formatVersion: 1,
        revision: 1,
        delegationId: "del-2",
        parentHostThreadId: "codex-root",
        childHostThreadId: "ext-detached",
        sourceHarnessId: "codex",
        targetHarnessId: "claude-code",
        status: "completed",
        detached: true,
        taskDigest: "b".repeat(64),
        createdAt: "2026-12-20T00:00:00Z",
        updatedAt: "2026-12-20T00:01:00Z",
      },
    ] as unknown as StoredDelegationRecordV1[];

    const edges = collectUnifiedSubagentEdges({
      pluginEdgesByHarness: new Map(),
      hostRecords,
      hostDelegations,
    });
    expect(
      edges.map(
        (e) => `${e.parentHarness}:${e.parentSessionId}->${e.childHarness}:${e.childSessionId}`,
      ),
    ).toEqual([
      "claude-code:native-root->claude-code:native-sub",
      "codex-usage:codex-root->claude-code:native-delegated",
    ]);
  });

  it("distinguishes filtered-out subagents from genuinely missing local subagent data", () => {
    const sessions = [makeGroup("root", 10)];
    const edges: SubagentRelationEdge[] = [
      {
        parentHarness: "codex-usage",
        parentSessionId: "root",
        childHarness: "codex-usage",
        childSessionId: "filtered-out-sub",
        childUpdatedAtMs: 1_700_000_000_000,
      },
      {
        parentHarness: "codex-usage",
        parentSessionId: "root",
        childHarness: "codex-usage",
        childSessionId: "missing-sub",
        childUpdatedAtMs: 1_700_000_000_500,
      },
    ];
    // `filtered-out-sub` exists in the local cache (just outside current filter), while `missing-sub` does not.
    const rolled = rollupUsageStatisticsSessions({
      sessions,
      edges,
      harnessFilter: null,
      knownSessionKeys: new Set([
        sessionCompositeKey("codex-usage", "root"),
        sessionCompositeKey("codex-usage", "filtered-out-sub"),
      ]),
      rangeUtcBounds: { minMs: 1_700_000_000_000, maxMs: 1_700_000_010_000 },
      hasNarrowingFilter: true,
    });
    expect(rolled).toHaveLength(1);
    expect(rolled[0]!.missingSubagentCount).toBe(1);
    expect(rolled[0]!.subagentIncomplete).toBe(true);
  });

  it("deduplicates request IDs across self and descendants and flags missing or unpriced subagents in popover rollup", () => {
    const sharedReq: HostUsageRequest = {
      requestId: "req-shared",
      model: "model-10",
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      outputTokens: 0,
    };
    const subAReq: HostUsageRequest = {
      requestId: "req-a",
      model: "model-5",
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      outputTokens: 0,
    };
    const unpricedReq: HostUsageRequest = {
      requestId: "req-b",
      model: "unknown-model",
      inputTokens: 500_000,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      outputTokens: 100_000,
    };

    const rollup = buildThreadUsageSubagentRollup({
      selfRequests: [sharedReq],
      selfComplete: true,
      selfUsage: null,
      descendants: [
        // Replayed parent request `req-shared` must NOT be counted twice!
        {
          threadId: "sub-a",
          parentThreadId: "root",
          depth: 1,
          title: "Subagent A",
          requests: [sharedReq, subAReq],
          complete: true,
        },
        {
          threadId: "sub-b",
          parentThreadId: "sub-a",
          depth: 2,
          title: "Subagent B",
          requests: [unpricedReq],
          complete: true,
        },
        {
          threadId: "sub-c",
          parentThreadId: "root",
          depth: 1,
          title: "Missing Subagent",
          requests: [],
          complete: false,
        },
      ],
      prices: FIXED_PRICES,
    });

    expect(rollup).toBeDefined();
    expect(rollup!.subagentCount).toBe(3);
    // $10 (self) + $5 (sub-a own only) = $15; sharedReq counted strictly once.
    expect(rollup!.totalCostUsd).toBeCloseTo(15, 6);
    expect(rollup!.inputTokens).toBe(2_500_000);
    expect(rollup!.outputTokens).toBe(100_000);
    expect(rollup!.totalTokens).toBe(2_600_000);
    expect(rollup!.incomplete).toBe(true);
    expect(rollup!.incompleteSubagentCount).toBe(2);
    expect(rollup!.unpricedModels).toEqual(["unknown-model"]);
    expect(rollup!.self.totalCostUsd).toBeCloseTo(10, 6);
    expect(rollup!.subagents.map((s) => [s.threadId, s.totalCostUsd, s.incomplete])).toEqual([
      ["sub-a", 5, undefined],
      ["sub-b", undefined, true],
      ["sub-c", undefined, true],
    ]);
  });

  it("does not fall back to fallbackUsage when all descendant requests were deduplicated away", () => {
    const sharedReq: HostUsageRequest = {
      requestId: "req-only-shared",
      model: "model-10",
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      outputTokens: 0,
    };
    const rollup = buildThreadUsageSubagentRollup({
      selfRequests: [sharedReq],
      selfComplete: true,
      selfUsage: null,
      descendants: [
        {
          threadId: "sub-dup-only",
          parentThreadId: "root",
          depth: 1,
          title: "   ",
          requests: [sharedReq],
          complete: true,
          fallbackUsage: {
            inputTokens: 1_000_000,
            outputTokens: 0,
            totalTokens: 1_000_000,
            totalCostUsd: 10,
            costSource: "publicPrice",
          },
        },
      ],
      prices: FIXED_PRICES,
    });
    expect(rollup).toBeDefined();
    expect(rollup!.totalCostUsd).toBeCloseTo(10, 6);
    expect(rollup!.totalTokens).toBe(1_000_000);
    expect(rollup!.subagents[0]!.totalCostUsd).toBe(0);
    expect(rollup!.subagents[0]!.title).toBeUndefined();
  });

  it("rolls up official fallbackUsage and traverses mixed native-Codex <-> Host delegation boundaries", async () => {
    const reqSelf: HostUsageRequest = {
      requestId: "req-self",
      model: "model-10",
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      outputTokens: 0,
    };
    const reqNativeF: HostUsageRequest = {
      requestId: "req-native-f",
      model: "model-5",
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      outputTokens: 0,
    };
    const reqExtC: HostUsageRequest = {
      requestId: "req-ext-c",
      model: "model-5",
      inputTokens: 600_000,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      outputTokens: 0,
    };
    const delegations: StoredDelegationRecordV1[] = [
      {
        formatVersion: 1,
        revision: 1,
        delegationId: hostThreadIdSchema.parse("del-e-d"),
        parentHostThreadId: hostThreadIdSchema.parse("ext-e"),
        childHostThreadId: hostThreadIdSchema.parse("official-d"),
        sourceHarnessId: harnessIdSchema.parse("claude-code"),
        targetHarnessId: harnessIdSchema.parse("codex"),
        status: "completed",
        taskDigest: "a".repeat(64),
        createdAt: "2026-12-24T00:00:00Z",
        updatedAt: "2026-12-24T00:01:00Z",
      },
      {
        formatVersion: 1,
        revision: 1,
        delegationId: hostThreadIdSchema.parse("del-b-c"),
        parentHostThreadId: hostThreadIdSchema.parse("official-b"),
        childHostThreadId: hostThreadIdSchema.parse("ext-c"),
        sourceHarnessId: harnessIdSchema.parse("codex"),
        targetHarnessId: harnessIdSchema.parse("claude-code"),
        status: "completed",
        taskDigest: "b".repeat(64),
        createdAt: "2026-12-24T00:00:00Z",
        updatedAt: "2026-12-24T00:02:00Z",
      },
    ];

    const inspector = createHostRollupInspector({
      observed: {
        readWithSubagents: async (id, include, readExtra) => {
          const native =
            id === "official-a"
              ? [
                  {
                    threadId: "official-b",
                    parentThreadId: "official-a",
                    depth: 1,
                    title: "Native B",
                    requests: [reqNativeF],
                    complete: true,
                  },
                ]
              : [];
          const seen = new Set([id, ...native.map((n) => n.threadId)]);
          const extra = include && readExtra ? await readExtra(seen, native) : [];
          const rollup = buildThreadUsageSubagentRollup({
            selfRequests: [reqSelf],
            selfComplete: true,
            selfUsage: null,
            descendants: [...native, ...extra],
            prices: FIXED_PRICES,
          });
          return {
            usage: {
              inputTokens: 1_000_000,
              outputTokens: 0,
              totalTokens: 1_000_000,
              totalCostUsd: 10,
            },
            ...(rollup ? { subagentRollup: rollup } : {}),
          };
        },
        readSnapshot: async (id) =>
          id === "official-d"
            ? {
                usage: {
                  inputTokens: 400_000,
                  outputTokens: 0,
                  totalTokens: 400_000,
                  totalCostUsd: 4,
                  costSource: "publicPrice",
                },
                requests: [],
                complete: true,
              }
            : { usage: null, requests: [], complete: false },
        readNativeSubagents: async (id) =>
          id === "official-d"
            ? [
                {
                  threadId: "official-f",
                  parentThreadId: "official-d",
                  depth: 1,
                  title: "Native F",
                  requests: [reqNativeF],
                  complete: true,
                },
              ]
            : [],
      },
      repository: {
        listSummaries: async () => [],
        listDelegations: async () => delegations,
      },
      prices: {
        lookup: async () => FIXED_PRICES,
        missing: () => {},
      },
      locateChild: async (id) => {
        if (id === "official-d") return { kind: "official" };
        if (id === "ext-c") {
          return {
            kind: "external",
            requests: [reqExtC],
            metered: true,
            complete: true,
            fallbackUsage: null,
          };
        }
        return { kind: "error" };
      },
    });

    // Scenario 1: External E ($10) -> Host delegation -> Official D (fallbackUsage $4) -> Native F ($5) = $19
    const extResult = await inspectAnyThreadSubagentRollup({
      threadId: "ext-e",
      includeSubagents: true,
      kind: "external",
      self: { requests: [reqSelf], metered: true, complete: true, usage: null },
      inspector,
    });
    expect(extResult.subagentRollup?.totalCostUsd).toBeCloseTo(19, 6);
    expect(extResult.subagentRollup?.subagents.map((s) => [s.threadId, s.depth])).toEqual([
      ["official-d", 1],
      ["official-f", 2],
    ]);

    // Scenario 2: Official A ($10) -> Native B ($5) -> Host delegation -> External C ($3) = $18
    const officialResult = await inspectAnyThreadSubagentRollup({
      threadId: "official-a",
      includeSubagents: true,
      kind: "official",
      inspector,
    });
    expect(officialResult.subagentRollup?.totalCostUsd).toBeCloseTo(18, 6);
    expect(officialResult.subagentRollup?.subagents.map((s) => [s.threadId, s.depth])).toEqual([
      ["official-b", 1],
      ["ext-c", 2],
    ]);
  });
});

describe("UsageStatistics integration with includeSubagents", () => {
  it("ranks roots by merged cost, keeps global totals identical, and respects active filters", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "usage-subagent-stats-"));
    tempDirs.push(dir);
    await writeFile(
      path.join(dir, "pricing.json"),
      JSON.stringify({
        models: {
          "model-10": { input: 10, output: 10, cacheRead: 1, cacheWrite: 10 },
          "model-5": { input: 5, output: 5, cacheRead: 0.5, cacheWrite: 5 },
        },
      }),
    );
    const prices = new ModelPriceCatalog({ directory: dir });
    const now = Date.UTC(2026, 11, 24, 12, 0, 0);
    const entries: HarnessUsageEntry[] = [
      {
        id: "r-root",
        occurredAtMs: now - 30_000,
        model: "model-10",
        inputTokens: 1_000_000,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 0,
        outputTokens: 0,
        sessionId: "root",
        sessionTitle: "Main Task",
        cwd: "/workspace/demo",
      },
      {
        id: "r-sub-a",
        occurredAtMs: now - 20_000,
        model: "model-5",
        inputTokens: 1_000_000,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 0,
        outputTokens: 0,
        sessionId: "sub-a",
        sessionTitle: "Subagent A",
        cwd: "/workspace/demo",
      },
      {
        id: "r-sub-b",
        occurredAtMs: now - 5_000,
        model: "model-5",
        inputTokens: 600_000,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 0,
        outputTokens: 0,
        sessionId: "sub-b",
        sessionTitle: "Subagent B",
        cwd: "/workspace/demo",
      },
      {
        id: "r-other",
        occurredAtMs: now - 10_000,
        model: "model-10",
        inputTokens: 1_200_000,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 0,
        outputTokens: 0,
        sessionId: "other-root",
        sessionTitle: "Other Task",
        cwd: "/workspace/demo",
      },
    ];
    const edges: HarnessUsageSubagentEdge[] = [
      { parentSessionId: "root", childSessionId: "sub-a", childTitle: "Subagent A" },
      { parentSessionId: "sub-a", childSessionId: "sub-b", childTitle: "Subagent B" },
    ];
    const capability: HarnessUsageStatisticsCapability = {
      readSubagentEdges: async () => edges,
      listSources: async () => [{ id: "src-1", fingerprint: "fp-1" }],
      readSource: async () => entries,
    };

    const stats = new UsageStatistics({ directory: dir, prices, now: () => now });
    stats.attach(() => [{ harness: "codex-usage", capability }]);
    try {
      await stats.get({ range: "30d", timeZone: "UTC" });
      await stats.settled();

      const separate = await stats.get({ range: "30d", timeZone: "UTC" });
      const merged = await stats.get({
        range: "30d",
        timeZone: "UTC",
        includeSubagents: true,
      });

      // Global totals are strictly identical before and after toggling.
      expect(merged.totals).toEqual(separate.totals);
      expect(separate.totals.costUsd).toBeCloseTo(30, 6);
      expect(separate.filters.includeSubagents).toBeUndefined();
      expect(merged.filters.includeSubagents).toBe(true);

      // Separate: other-root ($12) > root ($10) > sub-a ($5) > sub-b ($3).
      expect(separate.sessions.map((s) => s.sessionId)).toEqual([
        "other-root",
        "root",
        "sub-a",
        "sub-b",
      ]);
      // Merged: root ($18) jumps ahead of other-root ($12), only 2 rows total!
      expect(merged.sessions.map((s) => [s.sessionId, Math.round(s.costUsd)])).toEqual([
        ["root", 18],
        ["other-root", 12],
      ]);
      expect(merged.sessions[0]!.selfTotals?.costUsd).toBeCloseTo(10, 6);
      expect(
        merged.sessions[0]!.subagents?.map((s) => [s.sessionId, s.depth, Math.round(s.costUsd)]),
      ).toEqual([
        ["sub-a", 1, 5],
        ["sub-b", 2, 3],
      ]);
      // Recent sessions reflects sub-b's latest activity timestamp on root.
      expect(merged.recentSessions?.map((s) => s.sessionId)).toEqual(["root", "other-root"]);
      expect(merged.recentSessions?.[0]!.lastAtMs).toBe(now - 5_000);

      // Model filter ("model-5") keeps ONLY sub-a ($5) + sub-b ($3) = $8 under root (self = 0).
      const filteredMerged = await stats.get({
        range: "30d",
        timeZone: "UTC",
        model: "model-5",
        includeSubagents: true,
      });
      expect(filteredMerged.totals.costUsd).toBeCloseTo(8, 6);
      expect(filteredMerged.sessions).toHaveLength(1);
      expect(filteredMerged.sessions[0]!.sessionId).toBe("root");
      expect(filteredMerged.sessions[0]!.costUsd).toBeCloseTo(8, 6);
      expect(filteredMerged.sessions[0]!.selfTotals?.requests).toBe(0);
      expect(filteredMerged.sessions[0]!.subagents?.map((s) => s.sessionId)).toEqual([
        "sub-a",
        "sub-b",
      ]);
    } finally {
      stats.close();
    }
  });

  it("picks up rollout-discovered subagent edges populated during readSource within the same refresh", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "usage-subagent-post-read-"));
    tempDirs.push(dir);
    await writeFile(
      path.join(dir, "pricing.json"),
      JSON.stringify({
        models: {
          "model-10": { input: 10, output: 10, cacheRead: 1, cacheWrite: 10 },
          "model-5": { input: 5, output: 5, cacheRead: 0.5, cacheWrite: 5 },
        },
      }),
    );
    const prices = new ModelPriceCatalog({ directory: dir });
    const now = Date.UTC(2026, 11, 24, 12, 0, 0);
    const observedEdges: HarnessUsageSubagentEdge[] = [];
    const stats = new UsageStatistics({
      directory: path.join(dir, "stats"),
      prices,
      now: () => now,
    });
    try {
      stats.attach(() => [
        {
          harness: "codex-usage",
          capability: {
            listSources: async () => [{ id: "src-rollouts", fingerprint: "fp-post-read" }],
            readSource: async () => {
              // Simulates a rollout whose spawn edge is absent from state_*.sqlite and only
              // discovered when readSource parses the rollout file.
              observedEdges.push({
                parentSessionId: "root",
                childSessionId: "sub-a",
                childTitle: "Subagent A",
              });
              return [
                {
                  id: "r-root",
                  occurredAtMs: now - 20_000,
                  model: "model-10",
                  inputTokens: 1_000_000,
                  cachedInputTokens: 0,
                  cacheWriteInputTokens: 0,
                  outputTokens: 0,
                  sessionId: "root",
                  sessionTitle: "Main",
                },
                {
                  id: "r-sub-a",
                  occurredAtMs: now - 10_000,
                  model: "model-5",
                  inputTokens: 1_000_000,
                  cachedInputTokens: 0,
                  cacheWriteInputTokens: 0,
                  outputTokens: 0,
                  sessionId: "sub-a",
                  sessionTitle: "Subagent A",
                },
              ];
            },
            readSubagentEdges: async () => [...observedEdges],
          },
        },
      ]);

      await stats.get({ range: "30d", timeZone: "UTC" });
      await stats.settled();

      const merged = await stats.get({
        range: "30d",
        timeZone: "UTC",
        includeSubagents: true,
      });
      expect(merged.sessions).toHaveLength(1);
      expect(merged.sessions[0]!.sessionId).toBe("root");
      expect(merged.sessions[0]!.costUsd).toBeCloseTo(15, 6);
      expect(merged.sessions[0]!.subagentCount).toBe(1);
    } finally {
      stats.close();
    }
  });

  it("propagates record.subagent updatedAt, merges duplicate edge metadata, marks unpriced fallbackUsage incomplete, and preserves edges on transient refresh errors", async () => {
    const updatedAtIso = "2026-12-24T11:30:00Z";
    const expectedUpdatedAtMs = Date.parse(updatedAtIso);
    const hostRecords = [
      {
        hostThreadId: "ext-root",
        harnessId: "claude-code",
        state: "ready",
        title: "External Root",
        cwd: "/workspace/demo",
        updatedAt: "2026-12-24T11:00:00Z",
        nativeSessionRef: { harnessId: "claude-code", nativeSessionId: "native-root" },
      },
      {
        hostThreadId: "ext-sub",
        harnessId: "claude-code",
        state: "ready",
        title: "External Sub",
        cwd: "/workspace/demo",
        updatedAt: updatedAtIso,
        subagent: { parentHostThreadId: "ext-root", nativeSubagentId: "s-1" },
        nativeSessionRef: { harnessId: "claude-code", nativeSessionId: "native-sub" },
      },
    ] as unknown as StoredThreadSummaryV1[];

    // F-01: record.subagent carries childUpdatedAtMs, and duplicate child edges fill missing metadata.
    const unified = collectUnifiedSubagentEdges({
      pluginEdgesByHarness: new Map(),
      hostRecords,
    });
    expect(unified).toHaveLength(1);
    expect(unified[0]!.childUpdatedAtMs).toBe(expectedUpdatedAtMs);

    const mergedForest = buildCanonicalSubagentForest([
      {
        parentHarness: "claude-code",
        parentSessionId: "native-root",
        childHarness: "claude-code",
        childSessionId: "native-sub",
      },
      {
        parentHarness: "claude-code",
        parentSessionId: "native-root",
        childHarness: "claude-code",
        childSessionId: "native-sub",
        childTitle: "Filled Title",
        childUpdatedAtMs: expectedUpdatedAtMs,
      },
    ]);
    const mergedEdge = mergedForest.edgeByChild.get(
      sessionCompositeKey("claude-code", "native-sub"),
    );
    expect(mergedEdge?.childTitle).toBe("Filled Title");
    expect(mergedEdge?.childUpdatedAtMs).toBe(expectedUpdatedAtMs);

    // F-05: fallbackUsage with non-zero tokens and undefined totalCostUsd marks rollup incomplete.
    const fallbackRollup = buildThreadUsageSubagentRollup({
      selfRequests: [
        {
          requestId: "r-self",
          model: "model-10",
          inputTokens: 100_000,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          outputTokens: 0,
        },
      ],
      selfComplete: true,
      selfUsage: null,
      descendants: [
        {
          threadId: "sub-no-cost",
          parentThreadId: "root",
          depth: 1,
          title: "Unpriced Fallback",
          complete: true,
          fallbackUsage: {
            inputTokens: 50_000,
            outputTokens: 10_000,
            totalTokens: 60_000,
          },
        },
      ],
      prices: FIXED_PRICES,
    });
    expect(fallbackRollup?.incomplete).toBe(true);
    expect(fallbackRollup?.incompleteSubagentCount).toBe(1);
    expect(fallbackRollup?.subagents[0]?.incomplete).toBe(true);

    // F-03: listCachedSessionIds reports complete: false when the persisted SQLite cannot be read.
    const dir = await mkdtemp(path.join(os.tmpdir(), "usage-subagent-p2-"));
    tempDirs.push(dir);
    const fakeCache = createHarnessUsageCache();
    fakeCache.persistedOnDisk = true;
    const failedList = listCachedSessionIds(path.join(dir, "missing.sqlite"), fakeCache);
    expect(failedList.complete).toBe(false);

    // F-04: transient readSubagentEdges failure on refresh preserves previously loaded edges.
    await writeFile(
      path.join(dir, "pricing.json"),
      JSON.stringify({
        models: {
          "model-10": { input: 10, output: 10, cacheRead: 1, cacheWrite: 10 },
          "model-5": { input: 5, output: 5, cacheRead: 0.5, cacheWrite: 5 },
        },
      }),
    );
    const prices = new ModelPriceCatalog({ directory: dir });
    let now = Date.UTC(2026, 11, 24, 12, 0, 0);
    let throwEdges = false;
    const stats = new UsageStatistics({
      directory: path.join(dir, "stats"),
      prices,
      now: () => now,
    });
    try {
      stats.attach(() => [
        {
          harness: "codex-usage",
          capability: {
            listSources: async () => [{ id: "src-1", fingerprint: "fp-stable" }],
            readSource: async () => [
              {
                id: "r1",
                occurredAtMs: now - 20_000,
                model: "model-10",
                inputTokens: 1_000_000,
                cachedInputTokens: 0,
                cacheWriteInputTokens: 0,
                outputTokens: 0,
                sessionId: "root",
              },
              {
                id: "r2",
                occurredAtMs: now - 10_000,
                model: "model-5",
                inputTokens: 1_000_000,
                cachedInputTokens: 0,
                cacheWriteInputTokens: 0,
                outputTokens: 0,
                sessionId: "sub-a",
              },
            ],
            readSubagentEdges: async () => {
              if (throwEdges) throw new Error("SQLITE_BUSY");
              return [{ parentSessionId: "root", childSessionId: "sub-a", childTitle: "Sub A" }];
            },
          },
        },
      ]);

      await stats.get({ range: "30d", timeZone: "UTC" });
      await stats.settled();

      // Advance clock past STALE_AFTER_MS so next get triggers a refresh where readSubagentEdges throws.
      throwEdges = true;
      now += 60_000;
      await stats.get({ range: "30d", timeZone: "UTC", includeSubagents: true });
      await stats.settled();

      const afterTransientError = await stats.get({
        range: "30d",
        timeZone: "UTC",
        includeSubagents: true,
      });
      expect(afterTransientError.sessions).toHaveLength(1);
      expect(afterTransientError.sessions[0]!.sessionId).toBe("root");
      expect(afterTransientError.sessions[0]!.costUsd).toBeCloseTo(15, 6);
      expect(afterTransientError.sessions[0]!.subagentCount).toBe(1);
    } finally {
      stats.close();
    }
  });

  it("keeps session-local request IDs separate across subagents, flags context-only snapshots and truncation, and notifies Host delegation ancestors", async () => {
    const stepOneA: HostUsageRequest = {
      requestId: "step:1",
      model: "model-10",
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      outputTokens: 0,
    };
    const stepOneB: HostUsageRequest = {
      requestId: "step:1",
      model: "model-5",
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      outputTokens: 0,
    };
    const rollup = buildThreadUsageSubagentRollup({
      selfRequests: [stepOneA],
      selfComplete: true,
      selfUsage: null,
      descendants: [
        {
          threadId: "ag-sub-1",
          parentThreadId: "root",
          depth: 1,
          requests: [stepOneB],
          complete: true,
        },
        {
          threadId: "ag-sub-2",
          parentThreadId: "root",
          depth: 1,
          requests: [stepOneB],
          complete: true,
        },
        {
          threadId: "copilot-context-only",
          parentThreadId: "root",
          depth: 1,
          complete: true,
          fallbackUsage: { contextUsedTokens: 4_000, contextWindowTokens: 128_000 },
        },
      ],
      prices: FIXED_PRICES,
    });
    expect(rollup).toBeDefined();
    // Root ($10) + ag-sub-1 ($5) + ag-sub-2 ($5) = $20; context-only subagent marks incomplete.
    expect(rollup!.totalCostUsd).toBeCloseTo(20, 6);
    expect(rollup!.incomplete).toBe(true);
    expect(rollup!.incompleteSubagentCount).toBe(1);
    expect(rollup!.subagents.find((s) => s.threadId === "copilot-context-only")?.incomplete).toBe(
      true,
    );

    const truncatedRollup = buildThreadUsageSubagentRollup({
      selfRequests: [stepOneA],
      selfComplete: true,
      selfUsage: null,
      descendants: [
        {
          threadId: "sub-1",
          parentThreadId: "root",
          depth: 1,
          requests: [stepOneB],
          complete: true,
          truncated: true,
        },
      ],
      prices: FIXED_PRICES,
    });
    expect(truncatedRollup?.incomplete).toBe(true);

    const targets = await collectUsageNotificationTargets(["codex-child"], {
      nativeAncestors: (id) => (id === "codex-child" ? ["codex-native-parent"] : []),
      listSummaries: async () => [
        {
          version: 1,
          hostThreadId: hostThreadIdSchema.parse("ext-mid"),
          harnessId: harnessIdSchema.parse("claude-code"),
          subagent: {
            parentHostThreadId: hostThreadIdSchema.parse("ext-root"),
            nativeSubagentId: "s1",
          },
        } as unknown as StoredThreadSummaryV1,
      ],
      listDelegations: async () => [
        {
          version: 1,
          delegationId: "d1",
          parentHostThreadId: hostThreadIdSchema.parse("ext-mid"),
          childHostThreadId: hostThreadIdSchema.parse("codex-child"),
          detached: false,
        } as unknown as StoredDelegationRecordV1,
      ],
    });
    expect(targets).toEqual(["codex-child", "codex-native-parent", "ext-mid", "ext-root"]);
  });
});
