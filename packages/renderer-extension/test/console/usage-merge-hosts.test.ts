import type { UsageStatisticsResult } from "@codexhost/shared-contracts";
import { describe, expect, it } from "vitest";

import { emptyTotals } from "../../src/console/usage/format.js";
import { mergeUsageStatistics } from "../../src/console/usage/merge-hosts.js";

function totals(requests: number, costUsd: number, outputTokens = 0) {
  return { ...emptyTotals(), requests, costUsd, outputTokens };
}

function machine(overrides: Partial<UsageStatisticsResult>): UsageStatisticsResult {
  return {
    range: "7d",
    from: "2026-12-02",
    to: "2026-12-08",
    filters: {
      harness: null,
      model: null,
      unknownModel: false,
      project: null,
      unknownProject: false,
      date: null,
    },
    reading: { complete: true, sources: 1, read: 1 },
    failures: [],
    options: { harnesses: [], models: [], projects: [] },
    totals: emptyTotals(),
    daily: [],
    hourly: [],
    byHarness: [],
    byModel: [],
    byProject: [],
    sessions: [],
    ...overrides,
  };
}

const session = (sessionId: string, costUsd: number, lastAtMs: number) => ({
  harness: "claude-code",
  sessionId,
  project: null,
  models: [],
  firstAtMs: 0,
  lastAtMs,
  ...totals(1, costUsd),
});

describe("usage statistics across machines", () => {
  it("adds every machine's figures by key and keeps each machine's distinct rows", () => {
    const local = machine({
      reading: { complete: true, sources: 3, read: 3 },
      options: { harnesses: ["claude-code"], models: ["sonnet", null], projects: ["/a"] },
      totals: totals(3, 1.5, 30),
      daily: [{ date: "2026-12-07", harness: "claude-code", ...totals(3, 1.5) }],
      hourly: [{ weekday: 1, hour: 9, ...totals(3, 1.5) }],
      byHarness: [{ harness: "claude-code", ...totals(3, 1.5) }],
      byModel: [{ model: "sonnet", harnessPricedRequests: 0, ...totals(3, 1.5) }],
      byProject: [{ project: "/a", ...totals(3, 1.5) }],
      credits: [{ harness: "qoder", model: null, credits: 2, reportedRequests: 1, requests: 1 }],
      sessions: [session("s1", 1.5, 10)],
      recentSessions: [session("s1", 1.5, 10)],
    });
    const peer = machine({
      reading: { complete: false, sources: 4, read: 1 },
      failures: [{ harness: "pi", message: "unreadable" }],
      options: { harnesses: ["pi", "claude-code"], models: ["sonnet"], projects: ["/b"] },
      totals: totals(2, 0.5, 20),
      daily: [
        { date: "2026-12-07", harness: "claude-code", ...totals(1, 0.25) },
        { date: "2026-12-03", harness: "pi", ...totals(1, 0.25) },
      ],
      hourly: [{ weekday: 1, hour: 9, ...totals(2, 0.5) }],
      byHarness: [
        { harness: "claude-code", ...totals(1, 0.25) },
        { harness: "pi", ...totals(1, 0.25) },
      ],
      byModel: [{ model: "sonnet", harnessPricedRequests: 1, ...totals(2, 0.5) }],
      byProject: [{ project: "/b", ...totals(2, 0.5) }],
      credits: [{ harness: "qoder", model: null, credits: 3, reportedRequests: 2, requests: 2 }],
      sessions: [session("s2", 0.5, 20)],
      recentSessions: [session("s2", 0.5, 20)],
    });

    const merged = mergeUsageStatistics([local, peer]);

    expect(merged?.totals).toEqual(totals(5, 2, 50));
    // Still reading while any machine is; failures keep naming their Harness.
    expect(merged?.reading).toEqual({ complete: false, sources: 7, read: 4 });
    expect(merged?.failures).toEqual([{ harness: "pi", message: "unreadable" }]);
    expect(merged?.options).toEqual({
      harnesses: ["claude-code", "pi"],
      models: ["sonnet", null],
      projects: ["/a", "/b"],
    });
    expect(merged?.daily).toEqual([
      { date: "2026-12-03", harness: "pi", ...totals(1, 0.25) },
      { date: "2026-12-07", harness: "claude-code", ...totals(4, 1.75) },
    ]);
    expect(merged?.hourly).toEqual([{ weekday: 1, hour: 9, ...totals(5, 2) }]);
    expect(merged?.byModel).toEqual([
      { model: "sonnet", harnessPricedRequests: 1, ...totals(5, 2) },
    ]);
    expect(merged?.byProject.map((row) => row.project)).toEqual(["/a", "/b"]);
    expect(merged?.credits).toEqual([
      { harness: "qoder", model: null, credits: 5, reportedRequests: 3, requests: 3 },
    ]);
    expect(merged?.sessions.map((row) => row.sessionId)).toEqual(["s1", "s2"]);
    expect(merged?.recentSessions?.map((row) => row.sessionId)).toEqual(["s2", "s1"]);
    // Merging reads its inputs without changing them.
    expect(local.totals).toEqual(totals(3, 1.5, 30));
    expect(local.daily[0]).toEqual({
      date: "2026-12-07",
      harness: "claude-code",
      ...totals(3, 1.5),
    });
  });

  it("keeps same-id sessions on different machines and preserves unknown recency", () => {
    const local = machine({ sessions: [session("same", 3, 10)], recentSessions: [] });
    const peer = machine({ sessions: [session("same", 2, 20)] });
    const merged = mergeUsageStatistics([local, peer]);
    expect(merged?.sessions.map((row) => row.costUsd)).toEqual([3, 2]);
    expect(merged?.recentSessions).toBeUndefined();
  });

  it("has no result without machines and returns a single machine unchanged", () => {
    const only = machine({ totals: totals(1, 1) });
    expect(mergeUsageStatistics([])).toBeNull();
    expect(mergeUsageStatistics([only])).toBe(only);
  });
});
