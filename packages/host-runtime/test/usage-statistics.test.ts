import { randomUUID } from "node:crypto";
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  HarnessUsageEntry,
  HarnessUsageSource,
  HarnessUsageStatisticsCapability,
} from "@codexhost/harness-adapter";
import { FakeHarnessAdapter } from "@codexhost/harness-adapter/testing";
import { HarnessUsageSourceChangedError } from "@codexhost/harness-adapter/usage-statistics";
import { createUsageStatisticsAdapter } from "@codexhost/adapter-codex-usage/plugin";
import {
  harnessIdSchema,
  hostThreadIdSchema,
  nativeSessionRefSchema,
  USAGE_STATISTICS_METHOD,
  usageStatisticsResultSchema,
} from "@codexhost/shared-contracts";

import { ModelPriceCatalog } from "../src/model-prices.js";
import { UsageStatistics, usageEntryCostUsd } from "../src/usage-statistics.js";
import {
  forEachDeduplicatedHarnessEntry,
  readPersistedHarnessCache,
} from "../src/usage-statistics-store.js";
import type { UsageSessionTitleRecord } from "../src/usage-session-titles.js";
import { createFixture, stopFixture, writeRequest } from "./app-server-host-fixture.js";

const NOW = new Date(2026, 9, 5, 12).getTime();
const DAY = 24 * 60 * 60 * 1000;
const IDLE = 10 * 60 * 1000;

function persistedEntryIds(filePath: string): string[] {
  const db = new DatabaseSync(filePath, { readOnly: true });
  try {
    const rows = db
      .prepare("SELECT id FROM entries ORDER BY source_ord ASC, entry_ord ASC")
      .all() as Array<{ id: string }>;
    return rows.map((row) => row.id);
  } finally {
    db.close();
  }
}

function persistedCanonicalIds(filePath: string): string[] {
  const db = new DatabaseSync(filePath, { readOnly: true });
  try {
    const rows = db
      .prepare("SELECT id FROM canonical_entries ORDER BY source_ord ASC, entry_ord ASC")
      .all() as Array<{ id: string }>;
    return rows.map((row) => row.id);
  } finally {
    db.close();
  }
}

function entry(
  id: string,
  overrides: { [K in keyof HarnessUsageEntry]?: HarnessUsageEntry[K] | undefined } = {},
): HarnessUsageEntry {
  return {
    id,
    occurredAtMs: NOW,
    model: "priced-model",
    inputTokens: 1_000_000,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 1_000_000,
    ...overrides,
  } as HarnessUsageEntry;
}

/** Sources by ID; each read is counted, and a source may fail. */
class FakeStorage implements HarnessUsageStatisticsCapability {
  readonly reads: string[] = [];
  constructor(
    public sources: Map<string, { fingerprint: string; entries: HarnessUsageEntry[] | Error }>,
  ) {}
  async listSources(): Promise<HarnessUsageSource[]> {
    return [...this.sources].map(([id, { fingerprint }]) => ({ id, fingerprint }));
  }
  async readSource(id: string): Promise<HarnessUsageEntry[]> {
    this.reads.push(id);
    const source = this.sources.get(id);
    if (!source) throw new Error(`no ${id}`);
    if (source.entries instanceof Error) throw source.entries;
    return source.entries;
  }
}

let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "usage-statistics-"));
  await writeFile(
    path.join(directory, "pricing.json"),
    JSON.stringify({
      models: {
        "priced-model": { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.25 },
        "no-cache-price": { input: 1, output: 2 },
      },
    }),
  );
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(directory, { recursive: true, force: true });
});

function statistics(now = NOW): UsageStatistics {
  return new UsageStatistics({
    directory: path.join(directory, "usage-statistics"),
    prices: new ModelPriceCatalog({ directory }),
    now: () => now,
  });
}

async function settledGet(stats: UsageStatistics, range: "today" | "7d" | "all" = "all") {
  await stats.get(range);
  await stats.settled();
  return stats.get(range);
}

describe("UsageStatistics", () => {
  it("retries an appended Codex rollout on first load and caches its fresh fingerprint", async () => {
    let now = NOW;
    const home = path.join(directory, "codex");
    const sessions = path.join(home, "sessions");
    await mkdir(sessions, { recursive: true });
    const thread = "00000000-0000-4000-8000-000000000001";
    const rollout = path.join(sessions, `rollout-2026-10-05T00-00-00-${thread}.jsonl`);
    const row = (type: string, payload: unknown) =>
      `${JSON.stringify({ timestamp: new Date(NOW).toISOString(), type, payload })}\n`;
    await writeFile(
      rollout,
      row("session_meta", { id: thread }) +
        row("turn_context", { model: "priced-model" }) +
        row("token_usage_record", {
          response_id: "first",
          usage: { input_tokens: 100, output_tokens: 10 },
        }),
    );
    const adapter = createUsageStatisticsAdapter({
      environment: { CODEX_HOME: home },
      platform: process.platform,
      managedRemoteHost: false,
    });
    const native = adapter.usageStatistics;
    let appended = false;
    const readSource = vi.fn(async (id: string, signal: AbortSignal) => {
      if (!appended) {
        appended = true;
        await appendFile(
          rollout,
          row("token_usage_record", {
            response_id: "second",
            usage: { input_tokens: 150, output_tokens: 20 },
          }),
        );
      }
      return native.readSource(id, signal);
    });
    const stats = new UsageStatistics({
      directory: path.join(directory, "usage-statistics"),
      prices: new ModelPriceCatalog({ directory }),
      now: () => now,
    });
    stats.attach(() => [{ harness: "codex-usage", capability: { ...native, readSource } }]);
    try {
      const result = await settledGet(stats);
      expect(result.failures).toEqual([]);
      expect(result.reading).toEqual({ complete: true, sources: 1, read: 1 });
      expect(result.totals).toMatchObject({ requests: 2, inputTokens: 250, outputTokens: 30 });
      expect(readSource).toHaveBeenCalledTimes(2);
      now += 11_000;
      expect((await settledGet(stats)).failures).toEqual([]);
      expect(readSource).toHaveBeenCalledTimes(2);
    } finally {
      stats.close();
      await adapter.close();
    }
  });

  it("bounds changed-source retries, retains prior entries, and reads stable sources once", async () => {
    let now = NOW;
    const storage = new FakeStorage(
      new Map([
        ["growing", { fingerprint: "1", entries: [entry("old")] }],
        ["stable", { fingerprint: "1", entries: [entry("stable")] }],
      ]),
    );
    const stats = new UsageStatistics({
      directory,
      prices: new ModelPriceCatalog({ directory }),
      now: () => now,
    });
    stats.attach(() => [{ harness: "codex-usage", capability: storage }]);
    await settledGet(stats);
    storage.sources.set("growing", { fingerprint: "2", entries: [] });
    // Installed plugins bundle separate copies of the public error class.
    const changed = Object.assign(new Error("source keeps changing"), {
      code: "HARNESS_USAGE_SOURCE_CHANGED",
    });
    const reads = vi.spyOn(storage, "readSource").mockImplementation(async () => {
      throw changed;
    });
    const lists = vi.spyOn(storage, "listSources");
    now += 11_000;
    try {
      const result = await settledGet(stats);
      expect(reads.mock.calls.map(([id]) => id)).toEqual(["growing", "growing", "growing"]);
      expect(lists).toHaveBeenCalledTimes(3);
      expect(result.failures).toEqual([
        { harness: "codex-usage", message: "source keeps changing" },
      ]);
      expect(result.totals.requests).toBe(2);
      expect(result.reading).toEqual({ complete: true, sources: 2, read: 2 });
    } finally {
      stats.close();
    }
  });

  it("cancels a pending changed-source retry when closed", async () => {
    const storage = new FakeStorage(new Map([["one", { fingerprint: "1", entries: [] }]]));
    const started = Promise.withResolvers<undefined>();
    const read = vi.spyOn(storage, "readSource").mockImplementation(async () => {
      started.resolve(undefined);
      throw new HarnessUsageSourceChangedError("changed");
    });
    const listed = vi.spyOn(storage, "listSources");
    const stats = statistics();
    stats.attach(() => [{ harness: "codex-usage", capability: storage }]);
    await stats.get("all");
    await started.promise;
    stats.close();
    await stats.settled();
    expect(listed).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledOnce();
  });

  it("reports a subsequent scan as incomplete until it settles", async () => {
    let now = NOW;
    const storage = new FakeStorage(new Map());
    const stats = new UsageStatistics({
      directory,
      prices: new ModelPriceCatalog({ directory }),
      now: () => now,
    });
    stats.attach(() => [{ harness: "pi", capability: storage }]);
    expect((await settledGet(stats)).reading.complete).toBe(true);
    const pending = Promise.withResolvers<HarnessUsageSource[]>();
    vi.spyOn(storage, "listSources").mockReturnValueOnce(pending.promise);
    now += 11_000;
    expect((await stats.get("all")).reading.complete).toBe(false);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const progress = stats.get({ range: "all", waitForRefresh: true });
    await vi.advanceTimersByTimeAsync(2_000);
    expect((await progress).reading.complete).toBe(false);
    vi.useRealTimers();
    storage.sources.set("new", { fingerprint: "1", entries: [entry("new")] });
    const followUp = stats.get({ range: "all", waitForRefresh: true });
    pending.resolve(await storage.listSources());
    expect(await followUp).toMatchObject({
      reading: { complete: true, read: 1, sources: 1 },
      totals: { requests: 1 },
    });
    stats.close();
  });

  it("excludes disabled Harness caches after restart, retaining enabled caches on read failure", async () => {
    const storage = new FakeStorage(
      new Map([["one", { fingerprint: "1", entries: [entry("one")] }]]),
    );
    const original = statistics();
    original.attach(() => [
      { harness: "pi", capability: storage },
      { harness: "omp", capability: storage },
    ]);
    expect((await settledGet(original)).totals.requests).toBe(2);
    original.close();
    vi.spyOn(storage, "listSources").mockRejectedValue(new Error("temporarily unavailable"));
    const restarted = statistics(NOW + 60_000);
    restarted.attach(() => [{ harness: "pi", capability: storage }]);
    const result = await settledGet(restarted);
    expect(result.byHarness.map(({ harness }) => harness)).toEqual(["pi"]);
    expect(result.totals.requests).toBe(1);
    restarted.close();
  });
  it("keeps native credits separate per Harness/model, filtered, deduplicated and cached", async () => {
    const a = entry("a", { model: "auto", credits: 1.25, cwd: "/project" });
    const storage = new FakeStorage(
      new Map([
        [
          "one",
          {
            fingerprint: "1",
            entries: [
              a,
              entry("zero", { model: "auto", credits: 0 }),
              entry("unknown", { model: "auto" }),
            ],
          },
        ],
        ["fork", { fingerprint: "1", entries: [a] }],
      ]),
    );
    const sources = () => [
      { harness: "workbuddy", capability: storage },
      {
        harness: "codebuddy",
        capability: new FakeStorage(
          new Map([
            ["two", { fingerprint: "1", entries: [entry("a", { model: "auto", credits: 8 })] }],
          ]),
        ),
      },
    ];
    const stats = statistics();
    stats.attach(sources);
    const result = await settledGet(stats);
    expect(result.credits).toEqual([
      { harness: "codebuddy", model: "auto", credits: 8, reportedRequests: 1, requests: 1 },
      { harness: "workbuddy", model: "auto", credits: 1.25, reportedRequests: 2, requests: 3 },
    ]);
    expect(result.totals).toMatchObject({ requests: 4, costUsd: 0, unpricedRequests: 4 });
    expect(
      (await stats.get({ range: "all", harness: "workbuddy", project: "/project" })).credits,
    ).toEqual([
      { harness: "workbuddy", model: "auto", credits: 1.25, reportedRequests: 1, requests: 1 },
    ]);
    const restarted = statistics(NOW + 60_000);
    restarted.attach(sources);
    expect((await settledGet(restarted)).credits).toEqual(result.credits);
    expect(storage.reads).toEqual(["one", "fork"]);
    stats.close();
    restarted.close();
  });

  it("refreshes display labels independently of requests and prices, scoped by Harness", async () => {
    let now = NOW;
    let label = "priced-model";
    let fail = false;
    const storage = new FakeStorage(
      new Map([
        [
          "one",
          {
            fingerprint: "1",
            entries: [entry("a", { model: "internal-model" })],
          },
        ],
      ]),
    );
    const capability: HarnessUsageStatisticsCapability = {
      listSources: () => storage.listSources(),
      readSource: (id) => storage.readSource(id),
      readModelLabels: async () => {
        if (fail) throw new Error("metadata unavailable");
        return { "internal-model": label };
      },
    };
    const stats = new UsageStatistics({
      directory: path.join(directory, "usage-statistics"),
      prices: new ModelPriceCatalog({ directory }),
      now: () => now,
    });
    stats.attach(() => [
      { harness: "qoder", capability },
      {
        harness: "qoder-cn",
        capability: {
          ...capability,
          readModelLabels: async () => ({ "internal-model": "Different Name" }),
        },
      },
    ]);
    const first = await settledGet(stats);
    expect(first.modelLabels).toEqual([
      { harness: "qoder", model: "internal-model", label: "priced-model" },
      { harness: "qoder-cn", model: "internal-model", label: "Different Name" },
    ]);
    expect(first.byModel).toMatchObject([
      { model: "internal-model", requests: 2, unpricedRequests: 2, costUsd: 0 },
    ]);
    label = "Renamed";
    now += 60_000;
    const next = await settledGet(stats);
    expect(next.modelLabels?.[0]?.label).toBe("Renamed");
    expect(storage.reads).toEqual(["one", "one"]);
    expect(next.totals).toEqual(first.totals);
    fail = true;
    now += 60_000;
    const fallback = await settledGet(stats);
    expect(fallback.modelLabels?.[0]?.label).toBe("internal-model");
    expect(fallback.failures).toEqual([]);
    expect(fallback.totals).toEqual(first.totals);
    stats.close();
  });

  it("keeps session attribution through the on-disk cache", async () => {
    const storage = new FakeStorage(
      new Map([
        [
          "one",
          {
            fingerprint: "1",
            entries: [entry("a", { sessionId: "s1", cwd: "/work/app" })],
          },
        ],
      ]),
    );
    const stats = statistics();
    stats.attach(() => [{ harness: "pi", capability: storage }]);
    await settledGet(stats);
    const restarted = statistics(NOW + 60 * 1000);
    // Nothing changed natively: the restarted Host answers from its cache alone.
    restarted.attach(() => [{ harness: "pi", capability: storage }]);
    const result = await settledGet(restarted);
    expect(storage.reads).toEqual(["one"]);
    expect(result.sessions).toMatchObject([{ sessionId: "s1", project: "/work/app" }]);
    expect(result.byProject).toMatchObject([{ project: "/work/app", requests: 1 }]);
  });

  it("counts a request copied into several sources once and prices it at read time", async () => {
    const parent = [entry("a"), entry("b", { occurredAtMs: NOW - 3 * DAY })];
    const storage = new FakeStorage(
      new Map([
        ["parent", { fingerprint: "1", entries: parent }],
        // A fork repeats its parent's requests with the same IDs and times.
        [
          "fork",
          { fingerprint: "1", entries: [...parent, entry("c", { model: "unknown-model" })] },
        ],
      ]),
    );
    const stats = statistics();
    stats.attach(() => [{ harness: "pi", capability: storage }]);
    const result = await settledGet(stats);
    expect(result.reading).toEqual({ complete: true, sources: 2, read: 2 });
    expect(result.totals).toMatchObject({ requests: 3, costUsd: 6, unpricedRequests: 1 });
    expect(result.daily.map((row) => [row.date, row.requests])).toEqual([
      ["2026-10-02", 1],
      ["2026-10-05", 2],
    ]);
    expect(result.byModel.map((row) => [row.model, row.requests, row.costUsd])).toEqual([
      ["priced-model", 2, 6],
      ["unknown-model", 1, 0],
    ]);
    expect(result.byModel[1]).toMatchObject({ unpricedRequests: 1 });
    const today = await stats.get("today");
    expect(today.from).toBe("2026-10-05");
    expect(today.totals.requests).toBe(2);
  });

  it("asks the price table to fetch early when a request's model has no price", async () => {
    const prices = new ModelPriceCatalog({ directory });
    const missing = vi.spyOn(prices, "missing");
    const stats = new UsageStatistics({
      directory: path.join(directory, "usage-statistics"),
      prices,
      now: () => NOW,
    });
    const entries = [entry("priced"), entry("unpriced", { model: "brand-new-model" })];
    stats.attach(() => [
      {
        harness: "pi",
        capability: new FakeStorage(new Map([["one", { fingerprint: "1", entries }]])),
      },
    ]);
    await settledGet(stats);
    expect(missing).toHaveBeenCalled();
    missing.mockClear();
    await stats.get({ range: "all", model: "priced-model" });
    expect(missing).not.toHaveBeenCalled();
  });

  it("uses the cost a Harness recorded unless the user set a price for the model", async () => {
    const prices = new ModelPriceCatalog({ directory });
    const missing = vi.spyOn(prices, "missing");
    const stats = new UsageStatistics({
      directory: path.join(directory, "usage-statistics"),
      prices,
      now: () => NOW,
    });
    const entries = [
      // Not in any price table: its recorded cost is its cost.
      entry("native", { model: "grok-4.6-build", costUsd: 0.25 }),
      // The user's price for priced-model wins over a recorded cost.
      entry("overridden", { costUsd: 99 }),
    ];
    stats.attach(() => [
      {
        harness: "grok",
        capability: new FakeStorage(new Map([["one", { fingerprint: "1", entries }]])),
      },
    ]);
    const result = await settledGet(stats);
    expect(
      result.byModel.map((row) => [
        row.model,
        row.costUsd,
        row.unpricedRequests,
        row.harnessPricedRequests,
      ]),
    ).toEqual([
      // The user's price applies: not priced by the Harness's record.
      ["priced-model", 3, 0, 0],
      ["grok-4.6-build", 0.25, 0, 1],
    ]);
    // Priced by its own record: no early fetch of the price table.
    expect(missing).not.toHaveBeenCalled();
  });

  it("counts requests without token counts as unmetered: no tokens, no cost, not unpriced", async () => {
    const prices = new ModelPriceCatalog({ directory });
    const missing = vi.spyOn(prices, "missing");
    const stats = new UsageStatistics({
      directory: path.join(directory, "usage-statistics"),
      prices,
      now: () => NOW,
    });
    const entries = [
      entry("credits-only", {
        model: "qfmodel",
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 0,
        tokensUnknown: true,
      }),
      entry("metered"),
    ];
    stats.attach(() => [
      {
        harness: "qoder",
        capability: new FakeStorage(new Map([["one", { fingerprint: "1", entries }]])),
      },
    ]);
    const result = await settledGet(stats);
    expect(result.totals).toMatchObject({ requests: 2, unmeteredRequests: 1, unpricedRequests: 0 });
    expect(result.byModel.find((row) => row.model === "qfmodel")).toMatchObject({
      requests: 1,
      unmeteredRequests: 1,
      unpricedRequests: 0,
      costUsd: 0,
      inputTokens: 0,
    });
    // An unknown model with no tokens is not a reason to fetch prices early.
    expect(missing).not.toHaveBeenCalled();
  });

  it("sums cache reads and prices entries with missing cacheWriteInputTokens as zero cache write", async () => {
    const entries = [
      entry("read-only", {
        inputTokens: 1_000,
        cachedInputTokens: 900,
        cacheWriteInputTokens: undefined,
      }),
      entry("zero-read", {
        inputTokens: 500,
        cachedInputTokens: 0,
        cacheWriteInputTokens: undefined,
      }),
      entry("unknown", {
        inputTokens: 250,
        cachedInputTokens: undefined,
        cacheWriteInputTokens: undefined,
      }),
    ];
    const stats = statistics();
    stats.attach(() => [
      {
        harness: "antigravity",
        capability: new FakeStorage(new Map([["one", { fingerprint: "1", entries }]])),
      },
    ]);

    const result = await settledGet(stats);
    const expectedCostUsd =
      ((1_000 - 900) * 1 + 900 * 0.1 + 1_000_000 * 2 + 500 * 1 + 1_000_000 * 2) / 1_000_000;

    expect(result.totals).toMatchObject({
      inputTokens: 1_750,
      cachedInputTokens: 900,
      cacheWriteInputTokens: 0,
      cacheKnownInputTokens: 1_500,
      cacheHitCachedInputTokens: 900,
      cacheHitInputTokens: 1_500,
      unpricedRequests: 1,
    });
    expect(result.totals.costUsd).toBeCloseTo(expectedCostUsd, 10);
    expect(result.byHarness[0]).toMatchObject({
      cachedInputTokens: 900,
      cacheWriteInputTokens: 0,
      cacheKnownInputTokens: 1_500,
      cacheHitCachedInputTokens: 900,
      cacheHitInputTokens: 1_500,
      unpricedRequests: 1,
    });
    expect(result.byHarness[0]?.costUsd).toBeCloseTo(expectedCostUsd, 10);
  });

  it("prices missing cacheWriteInputTokens as zero while rejecting unknown cache reads or missing cacheRead price", () => {
    const price = { input: 1, output: 2 };
    expect(usageEntryCostUsd(price, entry("x", { cachedInputTokens: undefined }))).toBeNull();
    expect(usageEntryCostUsd(price, entry("x", { cachedInputTokens: 10 }))).toBeNull();
    expect(
      usageEntryCostUsd(
        price,
        entry("x", { cachedInputTokens: 10, cacheWriteInputTokens: undefined }),
      ),
    ).toBeNull();
    expect(usageEntryCostUsd(price, entry("x"))).toBe(3);
    expect(
      usageEntryCostUsd(
        { input: 1, output: 2, cacheRead: 0.1 },
        entry("x", { cachedInputTokens: 800_000, cacheWriteInputTokens: undefined }),
      ),
    ).toBeCloseTo(0.2 + 0.08 + 2, 10);
    expect(
      usageEntryCostUsd(
        { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.25 },
        entry("x", {
          cachedInputTokens: 500_000,
          cacheWriteInputTokens: 500_000,
          cacheWrite1hInputTokens: 100_000,
        }),
      ),
    ).toBeCloseTo(0.05 + 0.5 + 0.2 + 2, 10);
  });

  it("reads a source only once asked and when its fingerprint changes, and survives an idle release and a restart", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let now = NOW;
    const storage = new FakeStorage(
      new Map([
        ["one", { fingerprint: "1", entries: [entry("a")] }],
        ["two", { fingerprint: "1", entries: [entry("b")] }],
      ]),
    );
    const cache = path.join(directory, "usage-statistics", "v9");
    const stats = new UsageStatistics({
      directory: path.join(directory, "usage-statistics"),
      prices: new ModelPriceCatalog({ directory }),
      now: () => now,
    });
    stats.attach(() => [{ harness: "claude-code", capability: storage }]);
    // Attached sources are left alone until statistics are asked for.
    await vi.advanceTimersByTimeAsync(IDLE);
    expect(storage.reads).toEqual([]);
    const first = await settledGet(stats);
    expect(storage.reads).toEqual(["one", "two"]);
    expect(await readdir(cache)).toEqual(["claude-code.sqlite"]);

    // After ten idle minutes the next request answers from the disk cache alone.
    now += IDLE;
    await vi.advanceTimersByTimeAsync(IDLE);
    expect({ ...(await stats.get("all")), reading: first.reading }).toEqual(first);
    await stats.settled();
    expect(storage.reads).toEqual(["one", "two"]);

    // Nothing stays in memory: without the disk cache every source is read again.
    now += IDLE;
    await vi.advanceTimersByTimeAsync(IDLE);
    await rm(cache, { recursive: true });
    expect(await settledGet(stats)).toEqual(first);
    expect(storage.reads).toEqual(["one", "two", "one", "two"]);
    stats.close();

    // A new runtime starts from the cache and reads only what changed.
    storage.sources.set("two", { fingerprint: "2", entries: [entry("b"), entry("c")] });
    storage.sources.delete("one");
    const later = statistics(now + 60 * 1000);
    later.attach(() => [{ harness: "claude-code", capability: storage }]);
    const second = await settledGet(later);
    expect(storage.reads).toEqual(["one", "two", "one", "two", "two"]);
    expect(first.totals.requests).toBe(2);
    expect(second.totals.requests).toBe(2);
    expect(second.byHarness.map((row) => row.harness)).toEqual(["claude-code"]);
  });

  it("flushes incremental staged upserts and deletes on an already-persisted Harness at batch end and preserves backoff on write failure", async () => {
    let now = NOW;
    const diagnose = vi.fn();
    const sourceMap = new Map<string, { fingerprint: string; entries: HarnessUsageEntry[] }>([
      [
        "parent",
        {
          fingerprint: "fp-1",
          entries: [entry("shared-req", { occurredAtMs: NOW - 45 * DAY }), entry("parent-only")],
        },
      ],
      [
        "fork",
        {
          fingerprint: "fp-1",
          entries: [entry("shared-req", { occurredAtMs: NOW - DAY })],
        },
      ],
    ]);
    const storage = new FakeStorage(sourceMap);
    const cacheFile = path.join(directory, "usage-statistics", "v9", "pi.sqlite");
    const stats = new UsageStatistics({
      directory: path.join(directory, "usage-statistics"),
      prices: new ModelPriceCatalog({ directory }),
      now: () => now,
      diagnose,
    });
    stats.attach(() => [{ harness: "pi", capability: storage }]);
    try {
      await settledGet(stats);
      expect(persistedCanonicalIds(cacheFile)).toEqual(["shared-req", "parent-only"]);
      expect((await stats.get("7d")).totals.requests).toBe(1);

      // Incremental upsert within 60s flushes immediately at batch end into canonical_entries,
      // keeping global cross-source fork dedup intact.
      now += 11_000;
      sourceMap.set("fork", {
        fingerprint: "fp-2",
        entries: [
          entry("shared-req", { occurredAtMs: NOW - DAY }),
          entry("fork-new", { occurredAtMs: NOW - DAY }),
        ],
      });
      await settledGet(stats);
      expect(persistedCanonicalIds(cacheFile)).toEqual(["shared-req", "parent-only", "fork-new"]);
      expect((await stats.get("7d")).totals.requests).toBe(2);
      expect((await stats.get("all")).totals.requests).toBe(3);

      // A newly appended earlier copy wins, even when the fork is already canonical.
      now += 11_000;
      sourceMap.set("parent", {
        fingerprint: "fp-2",
        entries: [
          entry("shared-req", { occurredAtMs: NOW - 45 * DAY }),
          entry("parent-only"),
          entry("fork-new", { occurredAtMs: NOW - 45 * DAY }),
        ],
      });
      expect((await settledGet(stats, "7d")).totals.requests).toBe(1);
      expect(persistedCanonicalIds(cacheFile)).toEqual(["shared-req", "parent-only", "fork-new"]);

      // Identical IDs are not enough to reuse a prefix. A rewrite can also truncate the tail.
      now += 11_000;
      sourceMap.set("parent", {
        fingerprint: "fp-3",
        entries: [
          entry("shared-req", { occurredAtMs: NOW - 45 * DAY }),
          entry("parent-only", { credits: 0.5 }),
        ],
      });
      const rewritten = await settledGet(stats, "7d");
      expect(rewritten.totals.requests).toBe(2);
      expect(rewritten.credits).toMatchObject([{ credits: 0.5 }]);

      // Source deletion within 60s also flushes at batch end and re-elects fork's shared-req as canonical.
      now += 11_000;
      sourceMap.delete("parent");
      await settledGet(stats);
      expect(persistedCanonicalIds(cacheFile)).toEqual(["shared-req", "fork-new"]);
      // Fork's copy (NOW - DAY) is now canonical, so 7d includes both requests.
      expect((await stats.get("7d")).totals.requests).toBe(2);

      // Write failure on batch-end flush keeps staged data readable and backs off for 60s.
      const backup = `${cacheFile}.bak`;
      const origReadSource = storage.readSource.bind(storage);
      vi.spyOn(storage, "readSource").mockImplementationOnce(async (id, signal) => {
        const entries = await origReadSource(id, signal);
        await rename(cacheFile, backup);
        await mkdir(path.join(cacheFile, "blocker"), { recursive: true });
        return entries;
      });
      now += 11_000;
      sourceMap.set("fork", {
        fingerprint: "fp-3",
        entries: [
          entry("shared-req", { occurredAtMs: NOW - DAY }),
          entry("fork-new", { occurredAtMs: NOW - DAY }),
          entry("staged-fallback", { occurredAtMs: NOW }),
        ],
      });
      await settledGet(stats);
      expect(diagnose).toHaveBeenCalledTimes(1);
      await rm(cacheFile, { recursive: true, force: true });
      await rename(backup, cacheFile);
      // Still served from staged fallback while not yet persisted on disk.
      expect(persistedEntryIds(cacheFile)).not.toContain("staged-fallback");
      expect((await stats.get("all")).totals.requests).toBe(3);

      // Within 60s backoff window, another incremental change must not retry disk writes.
      now += 15_000;
      sourceMap.set("fork", {
        fingerprint: "fp-4",
        entries: [
          entry("shared-req", { occurredAtMs: NOW - DAY }),
          entry("fork-new", { occurredAtMs: NOW - DAY }),
          entry("staged-fallback", { occurredAtMs: NOW }),
          entry("staged-backoff", { occurredAtMs: NOW }),
        ],
      });
      await settledGet(stats);
      expect(diagnose).toHaveBeenCalledTimes(1);
      expect(persistedEntryIds(cacheFile)).not.toContain("staged-backoff");
      expect((await stats.get("all")).totals.requests).toBe(4);

      // Once 60s pass since the failed attempt, the next refresh flushes cleanly.
      now += 46_000;
      await settledGet(stats);
      expect(persistedEntryIds(cacheFile)).toContain("staged-fallback");
      expect(persistedEntryIds(cacheFile)).toContain("staged-backoff");
      expect((await stats.get("all")).totals.requests).toBe(4);
    } finally {
      stats.close();
    }
  });

  it("checkpoints parsed sources to disk periodically before a long Harness scan finishes", async () => {
    let now = NOW;
    const third = Promise.withResolvers<HarnessUsageEntry[]>();
    const secondDone = Promise.withResolvers<undefined>();
    const sources: HarnessUsageSource[] = [
      { id: "first", fingerprint: "1" },
      { id: "second", fingerprint: "1" },
      { id: "third", fingerprint: "1" },
    ];
    const capability: HarnessUsageStatisticsCapability = {
      listSources: async () => sources,
      readSource: async (id) => {
        if (id === "first") return [entry("e1")];
        if (id === "second") {
          await new Promise((resolve) => setImmediate(resolve));
          now += 61_000;
          return [entry("e2")];
        }
        await new Promise((resolve) => setImmediate(resolve));
        secondDone.resolve(undefined);
        return third.promise;
      },
    };
    const cacheFile = path.join(directory, "usage-statistics", "v9", "codex-usage.sqlite");
    const stats = new UsageStatistics({
      directory: path.join(directory, "usage-statistics"),
      prices: new ModelPriceCatalog({ directory }),
      now: () => now,
    });
    stats.attach(() => [{ harness: "codex-usage", capability }]);
    try {
      await stats.get("all");
      await secondDone.promise;
      await vi.waitFor(
        () => {
          const persisted = persistedEntryIds(cacheFile);
          expect(persisted).toContain("e1");
          expect(persisted).toContain("e2");
        },
        { timeout: 5_000 },
      );
      third.resolve([entry("e3")]);
      await stats.settled();
      expect((await stats.get("all")).totals.requests).toBe(3);
    } finally {
      stats.close();
    }
  });

  it("backs off for the persist interval after a failed checkpoint write and retries while staying dirty", async () => {
    let now = NOW;
    const firstFailed = Promise.withResolvers<undefined>();
    const diagnose = vi.fn(() => {
      firstFailed.resolve(undefined);
    });
    let sources: HarnessUsageSource[] = [{ id: "seed", fingerprint: "1" }];
    const second = Promise.withResolvers<HarnessUsageEntry[]>();
    const third = Promise.withResolvers<HarnessUsageEntry[]>();
    const fourth = Promise.withResolvers<HarnessUsageEntry[]>();
    const fifth = Promise.withResolvers<HarnessUsageEntry[]>();
    const capability: HarnessUsageStatisticsCapability = {
      listSources: async () => sources,
      readSource: async (id) => {
        if (id === "seed") return [entry("seed")];
        if (id === "first") return [entry("e1")];
        if (id === "second") return second.promise;
        if (id === "third") return third.promise;
        if (id === "fourth") return fourth.promise;
        return fifth.promise;
      },
    };
    const cacheFile = path.join(directory, "usage-statistics", "v9", "codex-usage.sqlite");
    const stats = new UsageStatistics({
      directory: path.join(directory, "usage-statistics"),
      prices: new ModelPriceCatalog({ directory }),
      now: () => now,
      diagnose,
    });
    stats.attach(() => [{ harness: "codex-usage", capability }]);
    try {
      await settledGet(stats);
      expect(persistedEntryIds(cacheFile)).toContain("seed");

      // Block rename onto the cache path with a non-empty directory so checkpoint persist fails.
      await rm(cacheFile);
      await mkdir(path.join(cacheFile, "blocker"), { recursive: true });
      sources = [
        { id: "seed", fingerprint: "1" },
        { id: "first", fingerprint: "1" },
        { id: "second", fingerprint: "1" },
        { id: "third", fingerprint: "1" },
        { id: "fourth", fingerprint: "1" },
        { id: "fifth", fingerprint: "1" },
      ];
      now += 61_000;
      await stats.get("all");
      await firstFailed.promise;
      expect(diagnose).toHaveBeenCalledTimes(1);

      // Within the 60s interval after the failed attempt, later sources must not retry persisting.
      now += 30_000;
      second.resolve([entry("e2")]);
      third.resolve([entry("e3")]);
      await vi.waitFor(async () => expect((await stats.get("all")).totals.requests).toBe(4));
      expect(diagnose).toHaveBeenCalledTimes(1);

      // Once 60s have passed since the failed attempt, dirty state triggers a retry that persists.
      await rm(cacheFile, { recursive: true, force: true });
      now += 30_000;
      fourth.resolve([entry("e4")]);
      await vi.waitFor(
        () => {
          const persisted = persistedEntryIds(cacheFile);
          expect(persisted).toContain("seed");
          expect(persisted).toContain("e1");
          expect(persisted).toContain("e2");
          expect(persisted).toContain("e3");
        },
        { timeout: 5_000 },
      );

      fifth.resolve([entry("e5")]);
      await stats.settled();
      expect(diagnose).toHaveBeenCalledTimes(1);
      expect((await stats.get("all")).totals.requests).toBe(6);
    } finally {
      stats.close();
    }
  });

  it("reparses unchanged native sources instead of retaining a v8 cache", async () => {
    const storage = new FakeStorage(
      new Map([["one", { fingerprint: "1", entries: [entry("a")] }]]),
    );
    const first = statistics();
    first.attach(() => [{ harness: "antigravity", capability: storage }]);
    await settledGet(first);
    await rename(
      path.join(directory, "usage-statistics", "v9"),
      path.join(directory, "usage-statistics", "v8"),
    );
    storage.reads.length = 0;
    storage.sources.set("one", { fingerprint: "1", entries: [entry("a"), entry("b")] });
    const next = statistics();
    next.attach(() => [{ harness: "antigravity", capability: storage }]);
    expect((await settledGet(next)).totals.requests).toBe(2);
    expect(storage.reads).toEqual(["one"]);
  });

  it("removes caches older than the current format once ready and keeps current and newer ones", async () => {
    const root = path.join(directory, "usage-statistics");
    for (const name of ["v1", "v7", "v8", "v10"]) {
      await mkdir(path.join(root, name), { recursive: true });
      await writeFile(path.join(root, name, "pi.json"), "{}");
    }
    const storage = new FakeStorage(
      new Map([["one", { fingerprint: "1", entries: [entry("a")] }]]),
    );
    const usage = statistics();
    usage.attach(() => [{ harness: "antigravity", capability: storage }]);
    await settledGet(usage);
    expect((await readdir(root)).sort()).toEqual(["v10", "v9"]);
  });

  it("rebuilds a deleted or broken cache from native storage", async () => {
    const storage = new FakeStorage(
      new Map([["one", { fingerprint: "1", entries: [entry("a")] }]]),
    );
    const stats = statistics();
    stats.attach(() => [{ harness: "pi", capability: storage }]);
    const before = await settledGet(stats);
    await writeFile(path.join(directory, "usage-statistics", "v9", "pi.sqlite"), "{broken");
    const again = statistics();
    again.attach(() => [{ harness: "pi", capability: storage }]);
    expect((await settledGet(again)).totals).toEqual(before.totals);
  });

  it("streams multi-source SQLite history incrementally across updates, forks, and date ranges", async () => {
    const totalSources = 24;
    const perSource = 250;
    const sourceMap = new Map<string, { fingerprint: string; entries: HarnessUsageEntry[] }>();
    for (let s = 0; s < totalSources; s += 1) {
      const items: HarnessUsageEntry[] = [];
      for (let i = 0; i < perSource; i += 1) {
        const ageDays = s < 4 ? 0 : 45;
        items.push(
          entry(`req-${s}-${i}`, {
            occurredAtMs: NOW - ageDays * DAY - i * 1_000,
            sessionId: `sess-${s}`,
            cwd: `/work/proj-${s % 3}`,
          }),
        );
      }
      sourceMap.set(`source-${s}`, { fingerprint: "fp-1", entries: items });
    }
    // Fork source-0 so its 250 entries repeat in fork-0 plus 5 new entries.
    sourceMap.set("fork-0", {
      fingerprint: "fp-1",
      entries: [
        ...sourceMap.get("source-0")!.entries,
        ...Array.from({ length: 5 }, (_, idx) =>
          entry(`fork-extra-${idx}`, { occurredAtMs: NOW - idx * 1_000, sessionId: "sess-fork" }),
        ),
      ],
    });

    const storage = new FakeStorage(sourceMap);
    const stats = statistics();
    stats.attach(() => [{ harness: "pi", capability: storage }]);
    try {
      const all = await settledGet(stats);
      expect(all.totals.requests).toBe(totalSources * perSource + 5);
      const sevenDays = await stats.get("7d");
      expect(sevenDays.totals.requests).toBe(4 * perSource + 5);

      // Restart from SQLite cache: only modified source-1 and removed source-2 touch native storage.
      storage.reads.length = 0;
      sourceMap.delete("source-2");
      sourceMap.set("source-1", {
        fingerprint: "fp-2",
        entries: [
          ...sourceMap.get("source-1")!.entries,
          entry("req-1-extra", { occurredAtMs: NOW }),
        ],
      });
      const restarted = statistics(NOW + 65_000);
      restarted.attach(() => [{ harness: "pi", capability: storage }]);
      try {
        const updated = await settledGet(restarted);
        expect(storage.reads).toEqual(["source-1"]);
        expect(updated.totals.requests).toBe((totalSources - 1) * perSource + 5 + 1);
      } finally {
        restarted.close();
      }
    } finally {
      stats.close();
    }
  });

  it("preserves global source-order deduplication when a fork rewrites timestamps and recovers from warm cache deletion", async () => {
    let now = NOW;
    // Parent recorded request 45 days ago; fork copied the same request ID with yesterday's timestamp.
    const sourceMap = new Map<string, { fingerprint: string; entries: HarnessUsageEntry[] }>([
      [
        "parent",
        {
          fingerprint: "fp-1",
          entries: [entry("shared-prompt", { occurredAtMs: NOW - 45 * DAY })],
        },
      ],
      [
        "fork",
        {
          fingerprint: "fp-1",
          entries: [entry("shared-prompt", { occurredAtMs: NOW - DAY })],
        },
      ],
    ]);
    const storage = new FakeStorage(sourceMap);
    const stats = new UsageStatistics({
      directory: path.join(directory, "usage-statistics"),
      prices: new ModelPriceCatalog({ directory }),
      now: () => now,
    });
    stats.attach(() => [{ harness: "grok", capability: storage }]);
    try {
      // Persisted canonical_entries path: parent (45d ago) wins dedup, so 7d must report 0 requests.
      const allPersisted = await settledGet(stats);
      expect(allPersisted.totals.requests).toBe(1);
      expect((await stats.get("7d")).totals.requests).toBe(0);

      // Dirty in-memory staged path (< 60s persist interval): dedup order must also hold before flush.
      now += 11_000;
      sourceMap.set("fork", {
        fingerprint: "fp-2",
        entries: [
          entry("shared-prompt", { occurredAtMs: NOW - DAY }),
          entry("fork-own", { occurredAtMs: NOW - DAY }),
        ],
      });
      await stats.get("all");
      await stats.settled();
      expect((await stats.get("all")).totals.requests).toBe(2);
      expect((await stats.get("7d")).totals.requests).toBe(1);

      // Delete the SQLite file within the 10s freshness window: next get() must report incomplete and rebuild.
      now += 65_000;
      await settledGet(stats);
      const cacheFile = path.join(directory, "usage-statistics", "v9", "grok.sqlite");
      await rm(cacheFile);
      const rebuildGate = Promise.withResolvers<HarnessUsageEntry[]>();
      vi.spyOn(storage, "readSource").mockImplementationOnce(() => rebuildGate.promise);
      now += 2_000;
      const duringRebuild = await stats.get("all");
      expect(duringRebuild.reading.complete).toBe(false);
      rebuildGate.resolve(sourceMap.get("parent")!.entries);
      await stats.settled();
      const recovered = await stats.get("all");
      expect(recovered.reading.complete).toBe(true);
      expect(recovered.totals.requests).toBe(2);

      // Corrupt SQLite pages past the 16-byte header within the 10s window: mid-query failure marks incomplete and rebuilds.
      now += 65_000;
      await settledGet(stats);
      const rawBytes = await readFile(cacheFile);
      rawBytes.fill(0xff, 32, Math.min(rawBytes.length, 512));
      await writeFile(cacheFile, rawBytes);
      // Make this same-size external edit observable even on coarse filesystem clocks.
      await utimes(cacheFile, new Date(now), new Date(now));
      now += 2_000;
      const duringPageCorrupt = await stats.get("all");
      expect(duringPageCorrupt.reading.complete).toBe(false);
      await stats.settled();
      const recoveredAfterCorrupt = await stats.get("all");
      expect(recoveredAfterCorrupt.reading.complete).toBe(true);
      expect(recoveredAfterCorrupt.totals.requests).toBe(2);

      // Verify canonical_entries ORDER BY (source_ord, entry_ord) uses PK directly with no temp B-tree sort.
      const db = new DatabaseSync(cacheFile, { readOnly: true });
      try {
        const plan = db
          .prepare(
            "EXPLAIN QUERY PLAN SELECT id FROM canonical_entries ORDER BY source_ord ASC, entry_ord ASC",
          )
          .all() as Array<{ detail?: string }>;
        expect(plan.some((row) => String(row.detail).includes("TEMP B-TREE"))).toBe(false);
      } finally {
        db.close();
      }

      // Delete SQLite while fork has an unpersisted dirty update (< 60s): rebuilding must preserve
      // parent's earlier source_ord so parent (45d ago) still wins deduplication over fork (1d ago).
      now += 11_000;
      sourceMap.set("fork", {
        fingerprint: "fp-3",
        entries: [
          entry("shared-prompt", { occurredAtMs: NOW - DAY }),
          entry("fork-own", { occurredAtMs: NOW - DAY }),
          entry("fork-own-2", { occurredAtMs: NOW - DAY }),
        ],
      });
      await settledGet(stats);
      // Now fork is staged in memory while parent is only in SQLite; delete SQLite and rebuild!
      await rm(cacheFile);
      now += 2_000;
      await stats.get("all");
      await stats.settled();
      expect((await stats.get("7d")).totals.requests).toBe(2);
      expect((await stats.get("all")).totals.requests).toBe(3);

      // Mid-refresh cache deletion: if an in-flight scan already skipped unchanged sources before the
      // SQLite file was deleted, invalidation epoch must chain a recovery pass before reporting complete.
      now += 65_000;
      await settledGet(stats);
      const thirdGate = Promise.withResolvers<HarnessUsageEntry[]>();
      sourceMap.set("extra", { fingerprint: "fp-1", entries: [entry("extra-1")] });
      const origRead = storage.readSource.bind(storage);
      vi.spyOn(storage, "readSource").mockImplementationOnce((id, signal) =>
        id === "extra" ? thirdGate.promise : origRead(id, signal),
      );
      now += 15_000;
      // Starts #refresh(epoch N) which skips unchanged "parent" & "fork" and awaits "extra".
      await stats.get("all");
      // Delete SQLite while #refresh is mid-flight, then query get("all") to trigger invalidation!
      await rm(cacheFile);
      const midInvalidated = await stats.get("all");
      expect(midInvalidated.reading.complete).toBe(false);
      thirdGate.resolve([entry("extra-1")]);
      await stats.settled();
      const fullyRecovered = await stats.get("all");
      expect(fullyRecovered.reading.complete).toBe(true);
      expect(fullyRecovered.totals.requests).toBe(4);

      // Intra-source entry reordering ([a, b] -> [b, a]) must persist cleanly without PK collision
      // and survive reopening from disk.
      sourceMap.set("extra", {
        fingerprint: "fp-reordered-1",
        entries: [
          entry("reord-a", { sessionId: "s-reord", sessionTitle: "Title A", occurredAtMs: NOW }),
          entry("reord-b", { sessionId: "s-reord", sessionTitle: "Title B", occurredAtMs: NOW }),
        ],
      });
      now += 65_000;
      await settledGet(stats);
      sourceMap.set("extra", {
        fingerprint: "fp-reordered-2",
        entries: [
          entry("reord-b", { sessionId: "s-reord", sessionTitle: "Title B", occurredAtMs: NOW }),
          entry("reord-a", { sessionId: "s-reord", sessionTitle: "Title A", occurredAtMs: NOW }),
        ],
      });
      now += 65_000;
      await settledGet(stats);
      const reopened = new UsageStatistics({
        directory: path.join(directory, "usage-statistics"),
        prices: new ModelPriceCatalog({ directory }),
        now: () => now,
      });
      storage.reads.length = 0;
      reopened.attach(() => [{ harness: "grok", capability: storage }]);
      try {
        const fromDisk = await settledGet(reopened);
        expect(storage.reads).toEqual([]);
        expect(fromDisk.totals.requests).toBe(5);
        expect(fromDisk.sessions.find((s) => s.sessionId === "s-reord")?.title).toBe("Title A");
      } finally {
        reopened.close();
      }
    } finally {
      stats.close();
    }
  });

  it("keeps other Harnesses when one cannot be read", async () => {
    const good = new FakeStorage(new Map([["one", { fingerprint: "1", entries: [entry("a")] }]]));
    const bad = new FakeStorage(
      new Map([["broken", { fingerprint: "1", entries: new Error("permission denied") }]]),
    );
    const failing: HarnessUsageStatisticsCapability = {
      listSources: () => Promise.reject(new Error("store missing")),
      readSource: () => Promise.reject(new Error("unreachable")),
    };
    const stats = statistics();
    stats.attach(() => [
      { harness: "pi", capability: good },
      { harness: "omp", capability: bad },
      { harness: "codebuddy", capability: failing },
    ]);
    const result = await settledGet(stats);
    expect(result.byHarness.map((row) => row.harness)).toEqual(["pi"]);
    expect(result.failures).toEqual([
      { harness: "codebuddy", message: "store missing" },
      { harness: "omp", message: "permission denied" },
    ]);
  });

  it("skips entries an Adapter returns out of contract", async () => {
    const storage = new FakeStorage(
      new Map([
        [
          "one",
          {
            fingerprint: "1",
            entries: [
              entry("ok"),
              entry("negative", { outputTokens: -1 }),
              entry("cache-over-input", { cachedInputTokens: 2_000_000 }),
              entry("no-time", { occurredAtMs: 0 }),
            ],
          },
        ],
      ]),
    );
    const stats = statistics();
    stats.attach(() => [{ harness: "pi", capability: storage }]);
    expect((await settledGet(stats)).totals.requests).toBe(1);
  });
});

it("uses persisted Desktop titles by Harness/native identity and reflects renames without reparsing", async () => {
  const storage = new FakeStorage(
    new Map([
      [
        "one",
        {
          fingerprint: "1",
          entries: [
            entry("mapped", {
              sessionId: "native-session",
              sessionTitle: "Raw first prompt",
              cwd: "/project",
            }),
            entry("outside", {
              sessionId: "unmapped-session",
              sessionTitle: "Native title",
              cwd: "/project",
            }),
          ],
        },
      ],
    ]),
  );
  const adapter = Object.assign(new FakeHarnessAdapter(harnessIdSchema.parse("pi")), {
    usageStatistics: storage,
  });
  const other = Object.assign(new FakeHarnessAdapter(harnessIdSchema.parse("omp")), {
    usageStatistics: new FakeStorage(
      new Map([
        [
          "one",
          {
            fingerprint: "1",
            entries: [
              entry("mapped", { sessionId: "native-session", sessionTitle: "Other Harness title" }),
            ],
          },
        ],
      ]),
    ),
  });
  const usageStatistics = statistics();
  const fixture = createFixture({
    externalAdapters: new Map([
      ["pi", adapter],
      ["omp", other],
    ]),
    usageStatistics,
  });
  try {
    await fixture.ready;
    const record = await fixture.mappingStore.createProvisional({
      hostThreadId: hostThreadIdSchema.parse(randomUUID()),
      createRequestId: "usage-title-test",
      harnessId: harnessIdSchema.parse("pi"),
      cwd: "/project",
      title: "理解项目背景",
      transportModelId: "codexhost/pi-native",
      ephemeral: false,
      historyMode: "paginated",
    });
    await fixture.mappingStore.commitReady({
      hostThreadId: record.hostThreadId,
      nativeSessionRef: nativeSessionRefSchema.parse({
        harnessId: "pi",
        nativeSessionId: "native-session",
        formatVersion: 1,
      }),
    });
    await fixture.host.handleConsoleRequest(USAGE_STATISTICS_METHOD, { range: "all" });
    await usageStatistics.settled();
    const initial = await usageStatistics.get("all");
    const expected = expect.arrayContaining([
      expect.objectContaining({
        harness: "pi",
        sessionId: "native-session",
        title: "理解项目背景",
      }),
      expect.objectContaining({
        harness: "pi",
        sessionId: "unmapped-session",
        title: "Native title",
      }),
      expect.objectContaining({
        harness: "omp",
        sessionId: "native-session",
        title: "Other Harness title",
      }),
    ]);
    expect(initial.sessions).toEqual(expected);
    expect(initial.recentSessions).toEqual(expected);
    const reads = [...storage.reads];
    // Exercise the real Desktop write path, not a statistics-only title mock.
    writeRequest(fixture.desktopInput, {
      id: 91,
      method: "thread/name/set",
      params: { threadId: record.hostThreadId, name: "新的会话标题" },
    });
    await fixture.collector.waitFor((message) => message.id === 91);
    const renamed = await usageStatistics.get("all");
    expect(renamed.sessions).toContainEqual(
      expect.objectContaining({
        harness: "pi",
        sessionId: "native-session",
        title: "新的会话标题",
      }),
    );
    expect(renamed.recentSessions).toContainEqual(
      expect.objectContaining({
        harness: "pi",
        sessionId: "native-session",
        title: "新的会话标题",
      }),
    );
    expect(renamed.totals).toEqual(initial.totals);
    expect(storage.reads).toEqual(reads);
    const fullThreadsSpy = vi.spyOn(fixture.mappingStore, "listThreads");
    await fixture.mappingStore.setTitle(record.hostThreadId, "");
    expect((await usageStatistics.get("all")).sessions).toContainEqual(
      expect.objectContaining({
        harness: "pi",
        sessionId: "native-session",
        title: "Raw first prompt",
      }),
    );
    expect(fullThreadsSpy).not.toHaveBeenCalled();
    vi.spyOn(fixture.mappingStore, "listThreadSummaries").mockRejectedValueOnce(
      new Error("unavailable"),
    );
    expect((await usageStatistics.get("all")).sessions).toContainEqual(
      expect.objectContaining({
        harness: "pi",
        sessionId: "native-session",
        title: "Raw first prompt",
      }),
    );
  } finally {
    usageStatistics.close();
    await stopFixture(fixture);
  }
});

it("serves statistics through the Host from Adapters that expose local usage", async () => {
  const storage = new FakeStorage(new Map([["one", { fingerprint: "1", entries: [entry("a")] }]]));
  const adapter = Object.assign(new FakeHarnessAdapter(harnessIdSchema.parse("pi")), {
    usageStatistics: storage,
  });
  const usageStatistics = statistics();
  const fixture = createFixture({
    externalAdapters: new Map([["pi", adapter]]) as never,
    usageStatistics,
  });
  try {
    await fixture.host.handleConsoleRequest(USAGE_STATISTICS_METHOD, { range: "all" });
    await usageStatistics.settled();
    expect(
      await fixture.host.handleConsoleRequest(USAGE_STATISTICS_METHOD, { range: "all" }),
    ).toMatchObject({ result: { byHarness: [{ harness: "pi", requests: 1, costUsd: 3 }] } });
    expect(
      await fixture.host.handleConsoleRequest(USAGE_STATISTICS_METHOD, {
        range: "all",
        harness: "pi",
        model: null,
      }),
    ).toMatchObject({ result: { filters: { unknownModel: true }, totals: { requests: 0 } } });
    expect(
      await fixture.host.handleConsoleRequest(USAGE_STATISTICS_METHOD, { range: "1y" }),
    ).toMatchObject({ error: { code: -32602 } });
    expect(
      await fixture.host.handleConsoleRequest(USAGE_STATISTICS_METHOD, {
        range: "today",
        timeZone: "invalid/zone",
      }),
    ).toMatchObject({ error: { code: -32602 } });
    await fixture.ready;
    const params = { range: "today" as const, timeZone: "Asia/Shanghai" };
    writeRequest(fixture.desktopInput, { id: 92, method: USAGE_STATISTICS_METHOD, params });
    expect(await fixture.collector.waitFor((message) => message.id === 92)).toMatchObject({
      result: await usageStatistics.get(params),
    });
  } finally {
    usageStatistics.close();
    await stopFixture(fixture);
  }
});

it.each(["native", "Desktop"])(
  "returns schema-valid statistics for a long %s emoji title",
  async (source) => {
    const title = `${"a".repeat(199)}😀`;
    const storage = new FakeStorage(
      new Map([
        [
          "one",
          {
            fingerprint: "1",
            entries: [
              entry("r", {
                sessionId: "s",
                sessionTitle: source === "native" ? title : "Native title",
              }),
            ],
          },
        ],
      ]),
    );
    const records: UsageSessionTitleRecord[] =
      source === "Desktop"
        ? [
            {
              harnessId: harnessIdSchema.parse("pi"),
              nativeSessionRef: nativeSessionRefSchema.parse({
                harnessId: "pi",
                nativeSessionId: "s",
                formatVersion: 1,
              }),
              state: "ready",
              title,
              updatedAt: new Date(NOW).toISOString(),
            },
          ]
        : [];
    const stats = statistics();
    stats.attach(
      () => [{ harness: "pi", capability: storage }],
      async () => records,
    );
    try {
      const result = await settledGet(stats);
      expect(usageStatisticsResultSchema.safeParse(result).success).toBe(true);
      expect(result.sessions[0]?.title).toBe(`${"a".repeat(199)}…`);
      expect(result.recentSessions?.[0]?.title).toBe(`${"a".repeat(199)}…`);
      expect(result.totals.requests).toBe(1);
      if (source === "Desktop") expect(records[0]?.title).toBe(title);
    } finally {
      stats.close();
    }
  },
);

it("selects the latest named ready mapping and never borrows titles for a fork", async () => {
  const storage = new FakeStorage(
    new Map([
      [
        "one",
        {
          fingerprint: "1",
          entries: [
            entry("parent", { sessionId: "parent-session", sessionTitle: "Native parent" }),
            entry("fork", { sessionId: "fork-session", sessionTitle: "Native fork" }),
          ],
        },
      ],
    ]),
  );
  const mapped = (title: string, updatedAt: string): UsageSessionTitleRecord => ({
    harnessId: harnessIdSchema.parse("pi"),
    nativeSessionRef: nativeSessionRefSchema.parse({
      harnessId: "pi",
      nativeSessionId: "parent-session",
      formatVersion: 1,
    }),
    state: "ready",
    title,
    updatedAt,
  });
  let records = [
    mapped("  最新\n标题  ", "2026-10-05T12:00:00Z"),
    mapped("旧标题", "2026-10-04T12:00:00Z"),
    mapped("   ", "2026-10-06T12:00:00Z"),
    { ...mapped("未完成的标题", "2026-10-07T12:00:00Z"), state: "creating" as const },
    { ...mapped("错配的标题", "2026-10-08T12:00:00Z"), harnessId: harnessIdSchema.parse("omp") },
  ];
  const stats = statistics();
  stats.attach(
    () => [{ harness: "pi", capability: storage }],
    async () => records,
  );
  try {
    const result = await settledGet(stats);
    expect(result.sessions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sessionId: "parent-session", title: "最新 标题" }),
        expect.objectContaining({ sessionId: "fork-session", title: "Native fork" }),
      ]),
    );
    // Mapping deletion takes effect even when the native parse fingerprint has not changed.
    records = [];
    expect((await stats.get("all")).sessions).toContainEqual(
      expect.objectContaining({
        sessionId: "parent-session",
        title: "Native parent",
      }),
    );
    expect(storage.reads).toEqual(["one"]);
  } finally {
    stats.close();
  }
});

describe("UsageStatistics queries", () => {
  const HOUR = 60 * 60 * 1000;

  async function seeded(entries: HarnessUsageEntry[], others: HarnessUsageEntry[] = []) {
    const stats = statistics();
    stats.attach(() => [
      {
        harness: "pi",
        capability: new FakeStorage(new Map([["one", { fingerprint: "1", entries }]])),
      },
      {
        harness: "codex",
        capability: new FakeStorage(new Map([["two", { fingerprint: "1", entries: others }]])),
      },
    ]);
    await settledGet(stats);
    return stats;
  }

  it("narrows every figure by Harness, Model and project, offering all values of the range", async () => {
    const stats = await seeded(
      [
        entry("a", { cwd: "/work/app", sessionId: "s1" }),
        entry("b", { model: undefined, sessionId: "s1", cwd: "/work/app" }),
        entry("c", { cwd: "/work/lib", sessionId: "s2" }),
      ],
      [entry("d")],
    );
    const all = await stats.get({ range: "7d" });
    expect(all.options).toEqual({
      harnesses: ["codex", "pi"],
      models: ["priced-model", null],
      projects: ["/work/app", "/work/lib", null],
    });
    const unknownModel = await stats.get({ range: "7d", model: null });
    expect(unknownModel.totals.requests).toBe(1);
    expect(unknownModel.filters).toMatchObject({ model: null, unknownModel: true });
    const project = await stats.get({ range: "7d", harness: "pi", project: "/work/app" });
    expect(project.totals.requests).toBe(2);
    expect(project.byHarness.map((row) => row.harness)).toEqual(["pi"]);
    // Options still list everything the range holds.
    expect(project.options.harnesses).toEqual(["codex", "pi"]);
    const noProject = await stats.get({ range: "7d", project: null });
    expect(noProject.byHarness.map((row) => row.harness)).toEqual(["codex"]);
  });

  it("narrows to one day while the daily series keeps the whole range", async () => {
    const stats = await seeded([
      entry("today", { occurredAtMs: NOW }),
      entry("yesterday", { occurredAtMs: NOW - DAY, model: "older-model", cwd: "/older" }),
      entry("before", { occurredAtMs: NOW - 2 * DAY }),
    ]);
    const week = await stats.get("7d");
    const today = await stats.get("today");
    const current = await stats.get({ range: "7d", date: "2026-10-05" });
    expect(current).toEqual({
      ...today,
      range: "7d",
      from: week.from,
      filters: { ...week.filters, date: week.to },
      daily: week.daily,
      options: week.options,
      modelLabels: week.modelLabels,
    });
    const result = await stats.get({ range: "7d", date: "2026-10-04" });
    expect(result.filters.date).toBe("2026-10-04");
    expect(result.totals.requests).toBe(1);
    expect(result.byModel.map((row) => row.model)).toEqual(["older-model"]);
    expect(result.options).toEqual(week.options);
    expect(result.daily.map((row) => row.date)).toEqual(["2026-10-03", "2026-10-04", "2026-10-05"]);
    // A date outside the range is ignored rather than returning nothing.
    expect((await stats.get({ range: "today", date: "2026-10-01" })).filters.date).toBeNull();
  });

  it("buckets by local weekday and hour", async () => {
    const stats = await seeded([
      entry("noon", { occurredAtMs: NOW }),
      entry("noon-again", { occurredAtMs: NOW + 60_000 }),
      entry("morning", { occurredAtMs: NOW - 3 * HOUR }),
    ]);
    const weekday = new Date(NOW).getDay();
    expect(
      (await stats.get({ range: "today" })).hourly.map((row) => [
        row.weekday,
        row.hour,
        row.requests,
      ]),
    ).toEqual([
      [weekday, 9, 1],
      [weekday, 12, 2],
    ]);
  });

  it("lists the top sessions by cost and by tokens without cache", async () => {
    const stats = await seeded([
      entry("a1", { sessionId: "pricey", cwd: "/work/app" }),
      entry("a2", { sessionId: "pricey", model: "other-model", occurredAtMs: NOW - HOUR }),
      // Unpriced, so no cost, but the most tokens: listed for its tokens.
      entry("b1", {
        sessionId: "big",
        model: "unknown-model",
        inputTokens: 9_000_000,
        outputTokens: 9_000_000,
      }),
      entry("orphan"),
    ]);
    const result = await stats.get({ range: "today" });
    expect(result.sessions.map((session) => session.sessionId)).toEqual(["pricey", "big"]);
    expect(result.sessions[0]).toMatchObject({
      harness: "pi",
      project: "/work/app",
      models: ["priced-model", "other-model"],
      firstAtMs: NOW - HOUR,
      lastAtMs: NOW,
      requests: 2,
    });
    // Requests without a session still count everywhere else.
    expect(result.totals.requests).toBe(4);
  });

  it("lists the latest sessions by last activity", async () => {
    const stats = await seeded([
      entry("old", { sessionId: "old", occurredAtMs: NOW - 5 * HOUR }),
      entry("mid", { sessionId: "mid", occurredAtMs: NOW - HOUR }),
      entry("new", { sessionId: "new", occurredAtMs: NOW }),
      entry("orphan"),
    ]);
    const result = await stats.get({ range: "today" });
    expect(result.recentSessions?.map((session) => session.sessionId)).toEqual([
      "new",
      "mid",
      "old",
    ]);
    expect(result.recentSessions?.[0]).toMatchObject({
      harness: "pi",
      lastAtMs: NOW,
      firstAtMs: NOW,
      requests: 1,
    });
  });

  it("keeps the native session title on listed sessions", async () => {
    const stats = await seeded([
      entry("a", { sessionId: "s1", sessionTitle: "Fix the login page" }),
      entry("b", { sessionId: "s1", sessionTitle: "Login rewrite", occurredAtMs: NOW - HOUR }),
    ]);
    const result = await stats.get({ range: "today" });
    expect(result.sessions[0]).toMatchObject({ sessionId: "s1", title: "Fix the login page" });
    expect(result.recentSessions?.[0]).toMatchObject({
      sessionId: "s1",
      title: "Fix the login page",
    });
  });

  it("isolates cache keys across null/undefined filters, pricing.json updates, midnight rollovers, timeZones, and single-harness options pruning", async () => {
    let now = NOW;
    const stats = new UsageStatistics({
      directory: path.join(directory, "usage-statistics"),
      prices: new ModelPriceCatalog({ directory, now: () => now }),
      now: () => now,
    });
    stats.attach(() => [
      {
        harness: "pi",
        capability: Object.assign(
          new FakeStorage(
            new Map([
              [
                "pi-1",
                {
                  fingerprint: "1",
                  entries: [
                    entry("pi-priced", { cwd: "/work/a", sessionId: "s-pi" }),
                    entry("pi-nomodel", {
                      model: undefined,
                      cwd: "/work/a",
                      sessionId: "s-pi",
                    }),
                    entry("pi-yesterday", {
                      occurredAtMs: NOW - DAY,
                      cwd: "/work/a",
                      sessionId: "s-pi",
                    }),
                  ],
                },
              ],
            ]),
          ),
          { readModelLabels: async () => ({ "priced-model": "Pi Priced" }) },
        ),
      },
      {
        harness: "codex",
        capability: Object.assign(
          new FakeStorage(
            new Map([
              [
                "codex-1",
                {
                  fingerprint: "1",
                  entries: [entry("codex-noproj", { model: "other-model", cwd: undefined })],
                },
              ],
            ]),
          ),
          { readModelLabels: async () => ({ "other-model": "Codex Other" }) },
        ),
      },
    ]);
    try {
      await settledGet(stats);

      // Warm range options with full 7d query, then verify single-harness pruning keeps full options & modelLabels.
      const full7d = await stats.get({ range: "7d", timeZone: "Asia/Shanghai" });
      expect(full7d.options).toEqual({
        harnesses: ["codex", "pi"],
        models: ["other-model", "priced-model", null],
        projects: ["/work/a", null],
      });
      const onlyPi = await stats.get({ range: "7d", harness: "pi", timeZone: "Asia/Shanghai" });
      expect(onlyPi.totals.requests).toBe(3);
      expect(onlyPi.options).toEqual(full7d.options);
      expect(onlyPi.modelLabels).toEqual(full7d.modelLabels);

      // Strict null vs undefined separation in cache keys.
      const allModels = await stats.get({ range: "7d", timeZone: "Asia/Shanghai" });
      const nullModel = await stats.get({ range: "7d", model: null, timeZone: "Asia/Shanghai" });
      const allProjects = await stats.get({ range: "7d", timeZone: "Asia/Shanghai" });
      const nullProject = await stats.get({
        range: "7d",
        project: null,
        timeZone: "Asia/Shanghai",
      });
      expect(allModels.totals.requests).toBe(4);
      expect(nullModel.totals.requests).toBe(1);
      expect(nullModel.filters).toMatchObject({ model: null, unknownModel: true });
      expect(allProjects.totals.requests).toBe(4);
      expect(nullProject.totals.requests).toBe(1);
      expect(nullProject.filters).toMatchObject({ project: null, unknownProject: true });

      // Single-day date filter keeps full-range daily series and does not collide with unfiltered 7d.
      const singleDay = await stats.get({
        range: "7d",
        date: "2026-10-04",
        timeZone: "Asia/Shanghai",
      });
      expect(singleDay.totals.requests).toBe(1);
      expect(singleDay.daily.map((row) => row.date)).toEqual([
        "2026-10-04",
        "2026-10-05",
        "2026-10-05",
      ]);

      // Concurrent identical queries coalesce cleanly via single-flight and return identical results.
      const [c1, c2] = await Promise.all([
        stats.get({ range: "7d", harness: "codex", timeZone: "Asia/Shanghai" }),
        stats.get({ range: "7d", harness: "codex", timeZone: "Asia/Shanghai" }),
      ]);
      expect(c1).toEqual(c2);
      expect(c1.totals.requests).toBe(1);
      expect(c1.options).toEqual(full7d.options);

      // Updating pricing.json immediately invalidates cached cost results even inside the 10s stale window.
      const beforePricing = await stats.get({
        range: "today",
        harness: "pi",
        timeZone: "Asia/Shanghai",
      });
      expect(beforePricing.totals.costUsd).toBe(3);
      await writeFile(
        path.join(directory, "pricing.json"),
        JSON.stringify({
          models: {
            "priced-model": { input: 10, output: 20, cacheRead: 0, cacheWrite: 0 },
          },
        }),
      );
      const afterPricing = await stats.get({
        range: "today",
        harness: "pi",
        timeZone: "Asia/Shanghai",
      });
      expect(afterPricing.totals.costUsd).toBe(30);

      // Crossing midnight or switching timezone invalidates cached date bounds.
      const shanghaiToday = await stats.get({ range: "today", timeZone: "Asia/Shanghai" });
      expect(shanghaiToday.to).toBe("2026-10-05");
      const nyToday = await stats.get({ range: "today", timeZone: "America/New_York" });
      expect(nyToday.to).toBe("2026-10-05");
      now += DAY;
      const nextDay = await stats.get({ range: "today", timeZone: "Asia/Shanghai" });
      expect(nextDay.to).toBe("2026-10-06");
      expect(nextDay.totals.requests).toBe(0);
    } finally {
      stats.close();
    }
  });

  it("skips corrupted SQLite columns (including Infinity, invalid tokens_unknown, oversized model, and out-of-range timestamps) without caching stale data or throwing", async () => {
    const stats = await seeded([entry("valid-1", { cwd: "/work/ok", sessionId: "s1" })]);
    const cacheFile = path.join(directory, "usage-statistics", "v9", "pi.sqlite");
    try {
      // Warm #resultCache on the live stats instance first.
      expect((await stats.get("all")).totals.requests).toBe(1);

      const db = new DatabaseSync(cacheFile);
      try {
        const insert = db.prepare(`
          INSERT INTO canonical_entries (
            source_ord, entry_ord, id, occurred_at_ms, model,
            input_tokens, cached_input_tokens, cache_write_input_tokens, cache_write_1h_input_tokens,
            output_tokens, reasoning_output_tokens, session_id, cwd,
            cost_usd, credits, tokens_unknown, session_title
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        // Negative tokens
        insert.run(
          99,
          1,
          "bad-neg",
          NOW,
          "priced-model",
          -5,
          0,
          0,
          null,
          10,
          null,
          "s1",
          "/work/ok",
          null,
          null,
          0,
          null,
        );
        // Non-numeric text in token column
        insert.run(
          99,
          2,
          "bad-text",
          NOW,
          "priced-model",
          "oops",
          0,
          0,
          null,
          10,
          null,
          "s1",
          "/work/ok",
          null,
          null,
          0,
          null,
        );
        // Negative cost
        insert.run(
          99,
          3,
          "bad-cost-neg",
          NOW,
          "priced-model",
          10,
          0,
          0,
          null,
          10,
          null,
          "s1",
          "/work/ok",
          -1,
          null,
          0,
          null,
        );
        // Cache overflow > input
        insert.run(
          99,
          4,
          "bad-cache",
          NOW,
          "priced-model",
          10,
          8,
          5,
          null,
          10,
          null,
          "s1",
          "/work/ok",
          null,
          null,
          0,
          null,
        );
        // Relative cwd
        insert.run(
          99,
          5,
          "bad-cwd",
          NOW,
          "priced-model",
          10,
          0,
          0,
          null,
          10,
          null,
          "s1",
          "relative/path",
          null,
          null,
          0,
          null,
        );
        // Zero and out-of-JS-Date-range timestamps
        insert.run(
          99,
          6,
          "bad-time-zero",
          0,
          "priced-model",
          10,
          0,
          0,
          null,
          10,
          null,
          "s1",
          "/work/ok",
          null,
          null,
          0,
          null,
        );
        insert.run(
          99,
          7,
          "bad-time-overflow",
          9_000_000_000_000_000,
          "priced-model",
          10,
          0,
          0,
          null,
          10,
          null,
          "s1",
          "/work/ok",
          null,
          null,
          0,
          null,
        );
        // Blank title
        insert.run(
          99,
          8,
          "bad-title",
          NOW,
          "priced-model",
          10,
          0,
          0,
          null,
          10,
          null,
          "s1",
          "/work/ok",
          null,
          null,
          0,
          "   ",
        );
        // Negative credits
        insert.run(
          99,
          9,
          "bad-credits-neg",
          NOW,
          "priced-model",
          10,
          0,
          0,
          null,
          10,
          null,
          "s1",
          "/work/ok",
          null,
          -2,
          0,
          null,
        );
        // Invalid tokens_unknown (neither 0 nor 1)
        insert.run(
          99,
          10,
          "bad-unknown-int",
          NOW,
          "priced-model",
          10,
          0,
          0,
          null,
          10,
          null,
          "s1",
          "/work/ok",
          null,
          null,
          2,
          null,
        );
        insert.run(
          99,
          11,
          "bad-unknown-str",
          NOW,
          "priced-model",
          10,
          0,
          0,
          null,
          10,
          null,
          "s1",
          "/work/ok",
          null,
          null,
          "yes",
          null,
        );
        // Oversized model (> 512 chars)
        insert.run(
          99,
          12,
          "bad-model-len",
          NOW,
          "m".repeat(513),
          10,
          0,
          0,
          null,
          10,
          null,
          "s1",
          "/work/ok",
          null,
          null,
          0,
          null,
        );
        // Real SQLite +Infinity / -Infinity in cost_usd and credits
        db.exec(`
          INSERT INTO canonical_entries (
            source_ord, entry_ord, id, occurred_at_ms, model,
            input_tokens, cached_input_tokens, cache_write_input_tokens, cache_write_1h_input_tokens,
            output_tokens, reasoning_output_tokens, session_id, cwd,
            cost_usd, credits, tokens_unknown, session_title
          ) VALUES
            (99, 13, 'bad-cost-inf', ${NOW}, 'priced-model', 10, 0, 0, NULL, 10, NULL, 's1', '/work/ok', 9e999, NULL, 0, NULL),
            (99, 14, 'bad-credits-inf', ${NOW}, 'priced-model', 10, 0, 0, NULL, 10, NULL, 's1', '/work/ok', NULL, 9e999, 0, NULL),
            (99, 15, 'bad-cost-nan-text', ${NOW}, 'priced-model', 10, 0, 0, NULL, 10, NULL, 's1', '/work/ok', 'NaN', NULL, 0, NULL)
        `);
        // Also insert a valid external row so we prove the SAME live stats instance invalidates its cache.
        insert.run(
          99,
          16,
          "external-valid-2",
          NOW,
          "priced-model",
          1_000_000,
          0,
          0,
          null,
          1_000_000,
          null,
          "s1",
          "/work/ok",
          null,
          null,
          0,
          null,
        );
      } finally {
        db.close();
      }

      // Querying the SAME warm instance immediately sees the external SQLite modification and skips all corrupt rows.
      const sameInstanceResult = await stats.get("all");
      expect(sameInstanceResult.totals.requests).toBe(2);
      expect(Number.isFinite(sameInstanceResult.totals.costUsd)).toBe(true);
      expect(sameInstanceResult.totals.costUsd).toBe(6);
      expect(usageStatisticsResultSchema.safeParse(sameInstanceResult).success).toBe(true);

      // Caller exceptions inside visit() must propagate directly without marking a healthy cache as corrupt.
      const loaded = readPersistedHarnessCache(cacheFile, NOW)!;
      expect(loaded).not.toBeNull();
      expect(() =>
        forEachDeduplicatedHarnessEntry(cacheFile, loaded, null, () => {
          throw new Error("caller aggregation error");
        }),
      ).toThrow("caller aggregation error");
      expect(loaded.persistedOnDisk).toBe(true);
    } finally {
      stats.close();
    }
  });

  it("does not cache incomplete results or options when a Harness SQLite file is temporarily busy", async () => {
    const stats = await seeded(
      [entry("pi-1", { cwd: "/work/pi", sessionId: "s-pi" })],
      [entry("codex-1", { model: "other-model", cwd: "/work/codex", sessionId: "s-codex" })],
    );
    const piFile = path.join(directory, "usage-statistics", "v9", "pi.sqlite");
    const reopened = statistics();
    let lockDb: DatabaseSync | null = null;
    try {
      // Load metadata first while unlocked, before warming any aggregation cache.
      await reopened.get("today");
      // Recreate a cold instance so neither #resultCache nor #optionsCache has 7d entries yet.
      reopened.close();

      const cold = statistics();
      try {
        // Trigger initial #load() with both files unlocked, using a different range ("today") so "7d" is cold.
        await cold.get("today");
        await cold.settled();

        // Hold an exclusive SQLite lock on pi.sqlite; release via ROLLBACK with zero disk changes.
        lockDb = new DatabaseSync(piFile);
        lockDb.exec("BEGIN EXCLUSIVE");
        const duringBusy = await cold.get("7d");
        expect(duringBusy.reading.complete).toBe(false);
        expect(duringBusy.totals.requests).toBe(1);
        expect(duringBusy.options.harnesses).toEqual(["codex"]);
        expect(duringBusy.daily.map((row) => row.harness)).toEqual(["codex"]);

        lockDb.exec("ROLLBACK");
        lockDb.close();
        lockDb = null;

        // Immediately re-query with identical disk signature & fingerprints: full totals, options, and daily must recover.
        const recovered = await cold.get("7d");
        expect(recovered.reading.complete).toBe(true);
        expect(recovered.totals.requests).toBe(2);
        expect(recovered.options.harnesses).toEqual(["codex", "pi"]);
        expect(recovered.daily.map((row) => row.harness).sort()).toEqual(["codex", "pi"]);

        // Now #optionsCache is warm for 7d; verify narrow single-harness query under busy lock does NOT cache truncated daily.
        lockDb = new DatabaseSync(piFile);
        lockDb.exec("BEGIN EXCLUSIVE");
        const narrowBusy = await cold.get({ range: "7d", harness: "pi" });
        expect(narrowBusy.totals.requests).toBe(0);
        expect(narrowBusy.daily).toEqual([]);

        lockDb.exec("ROLLBACK");
        lockDb.close();
        lockDb = null;

        const narrowRecovered = await cold.get({ range: "7d", harness: "pi" });
        expect(narrowRecovered.totals.requests).toBe(1);
        expect(narrowRecovered.daily.map((row) => row.harness)).toEqual(["pi"]);
        expect(narrowRecovered.options.harnesses).toEqual(["codex", "pi"]);
      } finally {
        cold.close();
      }
    } finally {
      try {
        lockDb?.exec("ROLLBACK");
      } catch {
        // ignore
      }
      try {
        lockDb?.close();
      } catch {
        // ignore
      }
      stats.close();
    }
  }, 30_000);

  it("reloads persisted source metadata on external SQLite file replacement (new inode) on the same live instance", async () => {
    let now = NOW;
    const sourceMap = new Map<string, { fingerprint: string; entries: HarnessUsageEntry[] }>([
      ["orig-src", { fingerprint: "fp-orig", entries: [entry("orig-1")] }],
    ]);
    const storage = new FakeStorage(sourceMap);
    const stats = new UsageStatistics({
      directory: path.join(directory, "usage-statistics"),
      prices: new ModelPriceCatalog({ directory }),
      now: () => now,
    });
    stats.attach(() => [{ harness: "pi", capability: storage }]);

    // Build a second valid SQLite cache in a separate directory representing another Host writing a new file.
    const otherDir = await mkdtemp(path.join(os.tmpdir(), "usage-replace-"));
    const replacementSourceMap = new Map<
      string,
      { fingerprint: string; entries: HarnessUsageEntry[] }
    >([
      [
        "replaced-src",
        {
          fingerprint: "fp-replaced",
          entries: [entry("rep-1"), entry("rep-2")],
        },
      ],
    ]);
    const otherStats = new UsageStatistics({
      directory: path.join(otherDir, "usage-statistics"),
      prices: new ModelPriceCatalog({ directory: otherDir }),
      now: () => now,
    });
    otherStats.attach(() => [{ harness: "pi", capability: new FakeStorage(replacementSourceMap) }]);
    try {
      await settledGet(stats);
      expect((await stats.get("all")).totals.requests).toBe(1);

      await settledGet(otherStats);
      otherStats.close();

      // Atomically replace pi.sqlite with the other Host's SQLite file (new inode).
      const targetFile = path.join(directory, "usage-statistics", "v9", "pi.sqlite");
      const replacementFile = path.join(otherDir, "usage-statistics", "v9", "pi.sqlite");
      await rename(replacementFile, targetFile);

      // Same live stats instance immediately reads the replaced DB and invalidates its cached result.
      expect((await stats.get("all")).totals.requests).toBe(2);

      // On the next refresh, the reloaded fingerprint for "replaced-src" prevents unnecessary reparsing.
      storage.reads.length = 0;
      sourceMap.clear();
      sourceMap.set("replaced-src", {
        fingerprint: "fp-replaced",
        entries: [entry("rep-1"), entry("rep-2")],
      });
      now += 15_000;
      await settledGet(stats);
      expect(storage.reads).toEqual([]);
      expect((await stats.get("all")).totals.requests).toBe(2);
    } finally {
      otherStats.close();
      stats.close();
      await rm(otherDir, { recursive: true, force: true });
    }
  });

  it("serves warm reads from #resultCache within staleAfterMs, revalidates stale reads asynchronously, and invalidates on price or filter changes", async () => {
    let now = NOW;
    const sourceMap = new Map<string, { fingerprint: string; entries: HarnessUsageEntry[] }>([
      ["s1", { fingerprint: "fp-1", entries: [entry("e1", { occurredAtMs: NOW })] }],
    ]);
    const storage = new FakeStorage(sourceMap);
    const stats = new UsageStatistics({
      directory: path.join(directory, "usage-statistics"),
      prices: new ModelPriceCatalog({ directory }),
      staleAfterMs: 20_000,
      now: () => now,
    });
    stats.attach(() => [{ harness: "pi", capability: storage }]);
    try {
      const initial = await settledGet(stats, "all");
      expect(initial.totals.requests).toBe(1);
      expect(initial.totals.costUsd).toBe(3);

      const listSpy = vi.spyOn(storage, "listSources");
      const readSpy = vi.spyOn(storage, "readSource");

      // Warm read 15s later (inside 20s freshness window): returns cached snapshot with zero disk rescan.
      now += 15_000;
      const startedMs = performance.now();
      const warm = await stats.get("all");
      const elapsedMs = performance.now() - startedMs;
      expect(warm.reading.complete).toBe(true);
      expect(warm.totals.requests).toBe(1);
      expect(warm.totals.costUsd).toBe(3);
      expect(listSpy).not.toHaveBeenCalled();
      expect(readSpy).not.toHaveBeenCalled();
      expect(elapsedMs).toBeLessThan(50);

      // Filter change within freshness window computes filtered result without triggering a refresh.
      const filtered = await stats.get({ range: "all", harness: "other" });
      expect(filtered.reading.complete).toBe(true);
      expect(filtered.totals.requests).toBe(0);
      expect(listSpy).not.toHaveBeenCalled();

      // Editing pricing.json within freshness window immediately invalidates #resultCache and reprices.
      await writeFile(
        path.join(directory, "pricing.json"),
        JSON.stringify({
          models: {
            "priced-model": { input: 4, output: 6, cacheRead: 0.1, cacheWrite: 1.25 },
          },
        }),
      );
      const repriced = await stats.get("all");
      expect(repriced.reading.complete).toBe(true);
      expect(repriced.totals.costUsd).toBe(10);
      expect(listSpy).not.toHaveBeenCalled();

      // Past staleAfterMs: returns stale cached snapshot immediately while refreshing in background.
      const gate = Promise.withResolvers<HarnessUsageSource[]>();
      sourceMap.set("s1", {
        fingerprint: "fp-2",
        entries: [entry("e1", { occurredAtMs: NOW }), entry("e2", { occurredAtMs: NOW })],
      });
      listSpy.mockReturnValueOnce(gate.promise);
      now += 6_000; // 21s total since last refresh (> 20s staleAfterMs)
      const stale = await stats.get("all");
      expect(stale.reading.complete).toBe(false);
      expect(stale.totals.requests).toBe(1);
      expect(stale.totals.costUsd).toBe(10);

      gate.resolve([...sourceMap].map(([id, { fingerprint }]) => ({ id, fingerprint })));
      await stats.settled();
      const refreshed = await stats.get("all");
      expect(refreshed.reading.complete).toBe(true);
      expect(refreshed.totals.requests).toBe(2);
      expect(refreshed.totals.costUsd).toBe(20);
    } finally {
      stats.close();
    }
  });

  it("prewarms default usage statistics in the background and aborts cleanly on close()", async () => {
    let now = NOW;
    const sourceMap = new Map<string, { fingerprint: string; entries: HarnessUsageEntry[] }>([
      ["s1", { fingerprint: "fp-1", entries: [entry("e1", { occurredAtMs: NOW })] }],
    ]);
    const storage = new FakeStorage(sourceMap);
    // Seed persisted SQLite cache first.
    const seeder = new UsageStatistics({
      directory: path.join(directory, "usage-statistics"),
      prices: new ModelPriceCatalog({ directory }),
      now: () => now,
    });
    seeder.attach(() => [{ harness: "pi", capability: storage }]);
    await settledGet(seeder, "all");
    seeder.close();

    // Fresh cold instance with idle warm-up scheduled before attach(): first user get("30d") is already warm.
    const warmStorage = new FakeStorage(sourceMap);
    const listSpy = vi.spyOn(warmStorage, "listSources");
    const warmed = new UsageStatistics({
      directory: path.join(directory, "usage-statistics"),
      prices: new ModelPriceCatalog({ directory }),
      staleAfterMs: 20_000,
      now: () => now,
    });
    try {
      warmed.scheduleWarmup(5);
      await new Promise((resolve) => setTimeout(resolve, 25));
      warmed.attach(() => [{ harness: "pi", capability: warmStorage }]);
      await warmed.settled();
      expect(listSpy).toHaveBeenCalledTimes(1);

      const firstClick = await warmed.get({ range: "30d" });
      expect(firstClick.reading.complete).toBe(true);
      expect(firstClick.totals.requests).toBe(1);
      expect(listSpy).toHaveBeenCalledTimes(1);
    } finally {
      warmed.close();
    }

    // Closing before warmup timer fires cancels cleanly without calling sources or hanging.
    const cancelledStorage = new FakeStorage(sourceMap);
    const cancelledListSpy = vi.spyOn(cancelledStorage, "listSources");
    const cancelled = new UsageStatistics({
      directory: path.join(directory, "usage-statistics"),
      prices: new ModelPriceCatalog({ directory }),
      now: () => now,
    });
    cancelled.attach(() => [{ harness: "pi", capability: cancelledStorage }]);
    cancelled.scheduleWarmup(5_000);
    cancelled.close();
    await cancelled.settled();
    expect(cancelledListSpy).not.toHaveBeenCalled();
  });
});
