import { describe, expect, it } from "vitest";

import { ModelPriceLookup } from "../src/model-prices.js";
import { bundledModelPrices } from "../src/model-prices.generated.js";
import { UsageMeter } from "@codexhost/session-runtime/usage-metering";

const prices = new ModelPriceLookup({
  fetchedAtMs: 0,
  providers: {
    anthropic: { sonnet: [3, 15, 0.3, 3.75] },
    openai: { "gpt-mini": [1, 4, 0.1] },
  },
});

function request(id: string, overrides: Record<string, unknown> = {}) {
  return {
    requestId: id,
    model: "sonnet",
    inputTokens: 1_000_000,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 100_000,
    ...overrides,
  };
}

function completeMeter(...requests: unknown[]) {
  const meter = new UsageMeter();
  for (const value of requests) meter.recordRequest(value, null);
  meter.recordHistory(true);
  return meter;
}

describe("UsageMeter cost", () => {
  it("sanitizes native fallback when derived cost overflows validation", () => {
    const meter = completeMeter(request("overflow"));
    const native = {
      tokenUsageUnknown: true as const,
      cacheHitRatePercent: 25,
      contextUsedTokens: 5,
      contextWindowTokens: 200,
      sessionCacheUsage: { inputTokens: 100, cachedInputTokens: 25 },
    };
    const result = meter.derive(native, {
      find: () => ({ input: Number.MAX_VALUE, output: 0 }),
    });
    expect(result).toEqual({
      cacheHitRatePercent: 25,
      contextUsedTokens: 5,
      contextWindowTokens: 200,
    });
    expect(native).toHaveProperty("tokenUsageUnknown", true);
  });

  it("derives native session cache average without taking over fees or TPS", () => {
    const meter = new UsageMeter();
    expect(
      meter.derive(
        {
          totalCostUsd: 0.123,
          outputTokensPerSecond: 25,
          cacheHitRatePercent: 80,
          sessionCacheUsage: { inputTokens: 300, cachedInputTokens: 120 },
        },
        prices,
      ),
    ).toEqual({
      totalCostUsd: 0.123,
      costSource: "native",
      outputTokensPerSecond: 25,
      cacheHitRatePercent: 80,
      sessionCacheHitRatePercent: 40,
    });
    expect(meter.metered).toBe(false);
    expect(
      meter.derive({ sessionCacheUsage: { inputTokens: 0, cachedInputTokens: 0 } }, prices),
    ).toBeNull();
    expect(meter.derive({ inputTokens: 300, cachedInputTokens: 120 }, prices)).not.toHaveProperty(
      "sessionCacheHitRatePercent",
    );
    expect(meter.derive({ totalCostUsd: 0.123 }, prices)).not.toHaveProperty(
      "sessionCacheHitRatePercent",
    );
  });

  it("uses the complete request ledger rather than native cache facts in metered mode", () => {
    const meter = completeMeter(request("one", { cachedInputTokens: 250_000 }));
    expect(
      meter.derive({ sessionCacheUsage: { inputTokens: 100, cachedInputTokens: 100 } }, prices)
        ?.sessionCacheHitRatePercent,
    ).toBe(25);
    meter.recordHistory(false);
    expect(
      meter.derive({ sessionCacheUsage: { inputTokens: 100, cachedInputTokens: 100 } }, prices),
    ).toBeNull();
  });
  it("prices every request by its own model and cache category", () => {
    const meter = completeMeter(
      request("a", { cachedInputTokens: 600_000, cacheWriteInputTokens: 200_000 }),
      request("b", { model: "gpt-mini", outputTokens: 0, cachedInputTokens: 500_000 }),
    );
    const usage = meter.derive({ inputTokens: 7 }, prices);
    // a: 0.2M×3 + 0.6M×0.3 + 0.2M×3.75 + 0.1M×15 = 0.6 + 0.18 + 0.75 + 1.5
    // b: 0.5M×1 + 0.5M×0.1
    expect(usage?.totalCostUsd).toBeCloseTo(3.03 + 0.55, 10);
    expect(usage?.costSource).toBe("publicPrice");
    expect(usage?.inputTokens).toBe(7);
  });

  it("estimates the ZCode GLM sample using official prices rather than another provider's plan", () => {
    const meter = completeMeter(
      request("glm-sample", {
        model: "GLM-5.3-Flash",
        inputTokens: 18_761,
        cachedInputTokens: 1_536,
        outputTokens: 67,
      }),
    );
    const usage = meter.derive(null, new ModelPriceLookup(bundledModelPrices));
    expect(usage?.costSource).toBe("publicPrice");
    expect(usage?.totalCostUsd).toBeCloseTo(0.00266333, 10);
    expect(usage?.totalCostUsd?.toFixed(3)).toBe("0.003");
  });

  it("counts a request once across history replay and live delivery", () => {
    const meter = completeMeter(request("a", { historical: true }));
    expect(meter.recordRequest(request("a"), null)).toBe(false);
    expect(meter.derive(null, prices)?.totalCostUsd).toBeCloseTo(4.5, 10);
  });

  it.each([
    ["missing model", request("x", { model: undefined })],
    ["unknown cache", request("x", { cachedInputTokens: undefined })],
  ])("omits the whole cost for %s", (_label, value) => {
    const usage = completeMeter(request("a"), value).derive({ outputTokens: 1 }, prices);
    expect(usage?.totalCostUsd).toBeUndefined();
    expect(usage?.costSource).toBeUndefined();
  });

  it("leaves unpriced Models out of a lower-bound cost and names them", () => {
    const usage = completeMeter(
      request("a"),
      request("x", { model: "auto" }),
      request("y", { model: "gpt-mini", cacheWriteInputTokens: 10 }),
      request("z", { model: "auto" }),
    ).derive({ outputTokens: 1 }, prices);
    expect(usage?.totalCostUsd).toBeCloseTo(4.5, 10);
    expect(usage?.costSource).toBe("publicPrice");
    expect(usage?.unpricedModels).toEqual(["auto", "gpt-mini"]);
  });

  it("publishes no cost when no request has a price", () => {
    const usage = completeMeter(request("x", { model: "auto" })).derive(
      { outputTokens: 1 },
      prices,
    );
    expect(usage?.totalCostUsd).toBeUndefined();
    expect(usage?.unpricedModels).toBeUndefined();
  });

  it("prices one-hour cache writes at twice the input price, as Claude Code does", () => {
    const usage = completeMeter(
      request("a", {
        inputTokens: 1_000_000,
        cacheWriteInputTokens: 1_000_000,
        cacheWrite1hInputTokens: 600_000,
        outputTokens: 0,
      }),
    ).derive(null, prices);
    // 0.4M five-minute writes at 3.75 + 0.6M one-hour writes at 2 × 3.
    expect(usage?.totalCostUsd).toBeCloseTo(1.5 + 3.6, 10);
  });

  it("recomputes cost against the current price table", () => {
    const meter = completeMeter(request("a"));
    const cheaper = new ModelPriceLookup({
      fetchedAtMs: 1,
      providers: { anthropic: { sonnet: [1, 5, 0.1, 1.25] } },
    });
    expect(meter.derive(null, prices)?.totalCostUsd).toBeCloseTo(4.5, 10);
    expect(meter.derive(null, cheaper)?.totalCostUsd).toBeCloseTo(1.5, 10);
  });
});

describe("UsageMeter completeness", () => {
  it("publishes session metrics only after complete history", () => {
    const meter = new UsageMeter();
    meter.recordRequest(request("a", { cachedInputTokens: 250_000 }), null);
    expect(meter.derive({ totalCostUsd: 9 }, prices)).toEqual({
      totalCostUsd: 9,
      costSource: "native",
    });
    meter.recordHistory(true);
    expect(meter.derive({ totalCostUsd: 9 }, prices)).toMatchObject({
      costSource: "publicPrice",
      sessionCacheHitRatePercent: 25,
    });
    meter.recordHistory(false);
    expect(meter.derive({ totalCostUsd: 9, outputTokens: 3 }, prices)).toEqual({
      outputTokens: 3,
    });
  });

  it("suppresses native cost once integrated, even with incomplete history", () => {
    const meter = new UsageMeter();
    meter.recordHistory(false);
    expect(meter.derive({ totalCostUsd: 2 }, prices)).toBeNull();
  });

  it("treats an invalid record as a gap", () => {
    const meter = completeMeter(request("a"));
    meter.recordRequest({ requestId: "bad", inputTokens: -1, outputTokens: 0 }, null);
    expect(meter.derive({ outputTokens: 1 }, prices)).toEqual({ outputTokens: 1 });
  });

  it("omits the session cache rate when any record has unknown cache reads", () => {
    const usage = completeMeter(
      request("a", { cachedInputTokens: 10 }),
      request("b", { cachedInputTokens: undefined }),
    ).derive({ outputTokens: 1 }, prices);
    expect(usage?.sessionCacheHitRatePercent).toBeUndefined();
  });

  it("strips Host-only fields an Adapter tried to publish", () => {
    const usage = new UsageMeter().derive(
      {
        outputTokens: 1,
        sessionCacheHitRatePercent: 50,
        timeToFirstOutputMs: 3,
        latestRequestTimeToFirstOutputMs: 2,
      },
      prices,
    );
    expect(usage).toEqual({ outputTokens: 1 });
  });
});

describe("UsageMeter timing", () => {
  it.each([undefined, 0, 40])(
    "uses timed output Tokens for live, stored and historical speed without changing cost: %s",
    (timedOutputTokens) => {
      const facts = {
        outputTokens: 100,
        ...(timedOutputTokens === undefined ? {} : { timedOutputTokens }),
        startedAtMs: 1_000,
        completedAtMs: 3_000,
      };
      const meter = completeMeter();
      meter.replaceHistory([request("history", facts)], true);
      const tokens = timedOutputTokens ?? 100;
      expect(meter.derive(null, prices)?.sessionOutputTokensPerSecond).toBe(tokens / 2);
      expect(meter.derive(null, prices)?.outputTokensPerSecond).toBeUndefined();
      meter.turnStarted("turn", 0);
      meter.recordRequest(request("live", facts), "turn");
      meter.recordRequest(
        request("other", { outputTokens: 20, startedAtMs: 4_000, completedAtMs: 5_000 }),
        "turn",
      );
      const usage = meter.derive({ outputTokens: 220 }, prices);
      expect(usage?.outputTokensPerSecond).toBe((tokens + 20) / 3);
      expect(usage?.sessionOutputTokensPerSecond).toBe((tokens * 2 + 20) / 5);
      expect(usage?.totalCostUsd).toBeCloseTo(9 + (220 * 15) / 1_000_000, 10);
      expect(usage?.outputTokens).toBe(220);
      const saved = meter.measurementSnapshot();
      expect(saved.outputTimings).toEqual([
        {
          version: 4,
          requestId: "live",
          turnId: "turn",
          outputTokens: tokens,
          startedAtMs: 1_000,
          completedAtMs: 3_000,
        },
        {
          version: 4,
          requestId: "other",
          turnId: "turn",
          outputTokens: 20,
          startedAtMs: 4_000,
          completedAtMs: 5_000,
        },
      ]);
      const restored = new UsageMeter();
      restored.restoreOutputTimings(saved.outputTimings ?? []);
      expect(restored.derive(null, prices)?.sessionOutputTokensPerSecond).toBe((tokens + 20) / 3);
      expect(restored.derive(null, prices)?.totalCostUsd).toBeUndefined();
    },
  );

  it("measures time to first output and per-request output speed", () => {
    const meter = completeMeter();
    meter.turnStarted("turn-1", 1_000);
    expect(meter.outputObserved("turn-1", 1_800)).toBe(true);
    expect(meter.outputObserved("turn-1", 2_000)).toBe(false);
    meter.recordRequest(
      request("a", { outputTokens: 100, startedAtMs: 10_000, completedAtMs: 12_000 }),
      "turn-1",
    );
    meter.recordRequest(
      request("b", { outputTokens: 50, startedAtMs: 20_000, completedAtMs: 21_000 }),
      "turn-1",
    );
    meter.recordRequestTiming(
      { requestId: "a", requestStartedAtMs: 9_000, timeToFirstOutputMs: 1_000 },
      "turn-1",
    );
    expect(meter.derive(null, prices)?.latestRequestTimeToFirstOutputMs).toBe(1_000);
    meter.recordRequestTiming(
      { requestId: "b", requestStartedAtMs: 19_500, timeToFirstOutputMs: 500 },
      "turn-1",
    );
    expect(meter.derive(null, prices)?.latestRequestTimeToFirstOutputMs).toBe(500);
    // Excluded from speed: no timing, zero duration, historical.
    meter.recordRequest(request("c", { outputTokens: 999 }), "turn-1");
    meter.recordRequest(
      request("d", { outputTokens: 999, startedAtMs: 5, completedAtMs: 5 }),
      "turn-1",
    );
    meter.recordRequest(
      request("e", { historical: true, outputTokens: 999, startedAtMs: 1, completedAtMs: 2 }),
      "turn-1",
    );
    for (const [requestId, requestStartedAtMs] of [
      ["a", 25_000],
      ["d", 8_000],
      ["e", 30_000],
    ] as const)
      meter.recordRequestTiming(
        { requestId, requestStartedAtMs, timeToFirstOutputMs: 9_999 },
        "turn-1",
      );
    const before = meter.derive(null, prices);
    expect(before?.latestRequestTimeToFirstOutputMs).toBe(500);
    expect(before?.outputTokensPerSecond).toBe(50);
    meter.turnCompleted("turn-1");
    meter.recordRequestTiming(
      {
        requestId: "c",
        requestStartedAtMs: 9_000,
        timeToFirstOutputMs: 9_999,
        output: { outputTokens: 100, startedAtMs: 22_000, completedAtMs: 23_000 },
      },
      "turn-1",
    );
    const late = meter.derive(null, prices);
    expect(late?.latestRequestTimeToFirstOutputMs).toBe(500);
    expect(late?.outputTokensPerSecond).toBe(62.5);
    expect(late?.totalCostUsd).toBe(before?.totalCostUsd);
    expect(meter.measurementSnapshot().outputTimings?.at(-1)).toMatchObject({
      requestId: "c",
      turnId: "turn-1",
    });
    // Arrives after the Turn ended.
    meter.recordRequest(
      request("f", { outputTokens: 999, startedAtMs: 1, completedAtMs: 2 }),
      null,
    );
    const usage = meter.derive(null, prices);
    expect(usage?.timeToFirstOutputMs).toBe(800);
    expect(usage?.latestRequestTimeToFirstOutputMs).toBe(500);
    expect(usage?.outputTokensPerSecond).toBe(62.5);
  });

  it("updates speed after every timed request while the Turn runs", () => {
    const meter = completeMeter();
    meter.turnStarted("turn-1", 0);
    meter.recordRequest(
      request("a", { outputTokens: 100, startedAtMs: 0, completedAtMs: 1_000 }),
      "turn-1",
    );
    meter.recordRequest(request("late-turn-1", { outputTokens: 80 }), "turn-1");
    meter.turnCompleted("turn-1");
    meter.turnStarted("turn-2", 0);
    // Until the new Turn has a timed request, the previous Turn's speed stays.
    expect(meter.derive(null, prices)?.outputTokensPerSecond).toBe(100);
    meter.recordRequest(
      request("b", { outputTokens: 30, startedAtMs: 0, completedAtMs: 1_000 }),
      "turn-2",
    );
    expect(meter.derive(null, prices)?.outputTokensPerSecond).toBe(30);
    meter.recordRequest(
      request("c", { outputTokens: 90, startedAtMs: 0, completedAtMs: 1_000 }),
      "turn-2",
    );
    expect(meter.derive(null, prices)?.outputTokensPerSecond).toBe(60);
    meter.recordRequestTiming(
      { requestId: "c", requestStartedAtMs: 800, timeToFirstOutputMs: 200 },
      "turn-2",
    );
    const before = meter.derive(null, prices);
    const late = {
      requestId: "late-turn-1",
      requestStartedAtMs: 900,
      timeToFirstOutputMs: 100,
      output: { outputTokens: 80, startedAtMs: 1_000, completedAtMs: 2_000 },
    };
    meter.recordRequestTiming(late, "turn-1");
    meter.recordRequestTiming(late, "turn-1");
    meter.turnCompleted("turn-2");
    expect(meter.derive(null, prices)).toMatchObject({
      outputTokensPerSecond: 60,
      latestRequestTimeToFirstOutputMs: 200,
      sessionOutputTokensPerSecond: 75,
      totalCostUsd: before?.totalCostUsd,
    });
    expect(
      meter.measurementSnapshot().outputTimings?.find((t) => t.requestId === "late-turn-1"),
    ).toMatchObject({ turnId: "turn-1", outputTokens: 80 });
  });

  it("keeps the last speed for a Turn without timed requests", () => {
    const meter = completeMeter();
    meter.turnStarted("turn-1", 0);
    meter.recordRequest(
      request("a", { outputTokens: 10, startedAtMs: 0, completedAtMs: 1_000 }),
      "turn-1",
    );
    meter.turnCompleted("turn-1");
    meter.turnStarted("turn-2", 0);
    meter.recordRequest(request("b"), "turn-2");
    meter.turnCompleted("turn-2");
    expect(meter.derive(null, prices)?.outputTokensPerSecond).toBe(10);
  });

  it("retains the last valid speed through invalidation and reset, without sharing it across sessions", () => {
    const meter = completeMeter();
    expect(meter.derive(null, prices)?.outputTokensPerSecond).toBeUndefined();
    meter.turnStarted("one", 0);
    meter.recordOutputTiming(
      { requestId: "r", outputTokens: 80, startedAtMs: 0, completedAtMs: 1000 },
      "one",
    );
    // Retention must not depend on whether the UI already read the value.
    meter.invalidateOutputTiming("one");
    expect(meter.derive(null, prices)?.outputTokensPerSecond).toBe(80);
    meter.resetTurnTiming();
    expect(meter.derive(null, prices)?.outputTokensPerSecond).toBe(80);
    meter.turnStarted("two", 2000);
    meter.recordOutputTiming(
      { requestId: "next", outputTokens: 0, startedAtMs: 2000, completedAtMs: 3000 },
      "two",
    );
    expect(meter.derive(null, prices)?.outputTokensPerSecond).toBe(0);
    expect(completeMeter().derive(null, prices)?.outputTokensPerSecond).toBeUndefined();
  });
});

it("preserves the latest native speed after taking a boundary snapshot without replacing native fees", () => {
  const meter = new UsageMeter();
  meter.restoreMeasurements({ outputTokensPerSecond: 100 }, "old", 1);
  const native = { outputTokensPerSecond: 55, totalCostUsd: 0.25 };
  expect(meter.derive(native, prices)).toMatchObject(native);
  expect(meter.measurementSnapshot(native, "next").outputTokensPerSecond).toMatchObject({
    value: 55,
    turnId: "next",
  });
  expect(meter.derive(null, prices)?.outputTokensPerSecond).toBe(55);
});

it("preserves full-session average across >256 live timings and avoids NaN on evicted supplements", () => {
  const meter = new UsageMeter();
  // First request is fast (1000 tokens in 1s) and will be evicted from the 256-entry snapshot.
  meter.turnStarted("turn-0", 0);
  meter.recordOutputTiming(
    { requestId: "r-0", outputTokens: 1_000, startedAtMs: 0, completedAtMs: 1_000 },
    "turn-0",
  );
  meter.turnCompleted("turn-0");

  // Emit 260 newer requests (100 tokens in 1s each) without writing #requests (ObservedSessionUsage.observe).
  for (let i = 1; i <= 260; i += 1) {
    const turnId = `turn-${i}`;
    const start = i * 1_000;
    meter.turnStarted(turnId, start);
    meter.recordOutputTiming(
      { requestId: `r-${i}`, outputTokens: 100, startedAtMs: start, completedAtMs: start + 1_000 },
      turnId,
    );
    meter.turnCompleted(turnId);
  }

  expect(meter.measurementSnapshot().outputTimings).toHaveLength(256);
  // Total: 1000 + 260*100 = 27000 tokens over 261s.
  expect(meter.derive(null, prices)?.sessionOutputTokensPerSecond).toBeCloseTo(27_000 / 261, 10);

  // Repeatedly restoring an already-evicted snapshot window must not double-count overflow.
  const saved = meter.measurementSnapshot().outputTimings ?? [];
  meter.restoreOutputTimings(saved);
  meter.restoreOutputTimings([
    {
      version: 4,
      requestId: "r-0",
      turnId: "turn-0",
      outputTokens: 1_000,
      startedAtMs: 0,
      completedAtMs: 1_000,
    },
  ]);
  expect(meter.derive(null, prices)?.sessionOutputTokensPerSecond).toBeCloseTo(27_000 / 261, 10);

  // A non-current supplement for a newer turn whose timestamp is older than the retained 256-entry
  // window is immediately evicted: it must not produce NaN for outputTokensPerSecond.
  meter.turnStarted("turn-late", 300_000);
  meter.turnCompleted("turn-late");
  meter.turnStarted("turn-after", 301_000);
  meter.recordOutputTiming(
    { requestId: "r-late", outputTokens: 500, startedAtMs: 500, completedAtMs: 1_000 },
    "turn-late",
    true,
  );
  const after = meter.derive(null, prices);
  expect(Number.isFinite(after?.outputTokensPerSecond)).toBe(true);
  expect(after?.outputTokensPerSecond).toBe(100);
  // Total: 27000 + 500 = 27500 tokens over 261.5s.
  expect(after?.sessionOutputTokensPerSecond).toBeCloseTo(27_500 / 261.5, 10);
});
