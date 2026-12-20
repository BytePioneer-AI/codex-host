// @vitest-environment jsdom
import type { UsageStatisticsParams, UsageStatisticsResult } from "@codexhost/shared-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { consoleMessages } from "../../src/console/messages.js";
import {
  createUsageStatisticsPage,
  type RendererUsageStatisticsRequest,
} from "../../src/console/pages/usage-statistics.js";
import { emptyTotals } from "../../src/console/usage/format.js";
import { ALL_USAGE_HOSTS } from "../../src/console/usage/usage-hosts.js";
import { RendererSettingsPageScope } from "../../src/settings/core.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function totals(requests: number, costUsd: number, outputTokens = 100) {
  return {
    ...emptyTotals(),
    requests,
    inputTokens: 200 * requests,
    outputTokens,
    costUsd,
  };
}

function makeResult(overrides: Partial<UsageStatisticsResult> = {}): UsageStatisticsResult {
  const baseTotals = overrides.totals ?? totals(2, 1.5, 300);
  return {
    range: "30d",
    from: "2026-11-16",
    to: "2026-12-15",
    filters: {
      harness: null,
      model: null,
      unknownModel: false,
      project: null,
      unknownProject: false,
      date: null,
    },
    reading: { complete: true, sources: 2, read: 2 },
    failures: [],
    options: {
      harnesses: ["claude-code", "codex"],
      models: ["claude-sonnet-4"],
      projects: ["/workspace/alpha", "/workspace/beta"],
    },
    totals: baseTotals,
    daily: [
      { date: "2026-12-14", harness: "claude-code", ...totals(1, 0.5, 100) },
      { date: "2026-12-15", harness: "claude-code", ...totals(1, 1.0, 200) },
    ],
    hourly: [{ weekday: 1, hour: 10, ...baseTotals }],
    byHarness: [
      { harness: "claude-code", ...totals(1, 1.0, 200) },
      { harness: "codex", ...totals(1, 0.5, 100) },
    ],
    byModel: [{ model: "claude-sonnet-4", harnessPricedRequests: 0, ...baseTotals }],
    byProject: [
      { project: "/workspace/alpha", ...totals(1, 1.0, 200) },
      { project: "/workspace/beta", ...totals(1, 0.5, 100) },
    ],
    sessions: [
      {
        harness: "claude-code",
        sessionId: "sess-1",
        project: "/workspace/alpha",
        title: "First Session",
        models: ["claude-sonnet-4"],
        firstAtMs: 1_700_000_000_000,
        lastAtMs: 1_700_000_001_000,
        ...totals(1, 1.0, 200),
      },
      {
        harness: "codex",
        sessionId: "sess-2",
        project: "/workspace/beta",
        title: "Second Session",
        models: ["claude-sonnet-4"],
        firstAtMs: 1_700_000_000_000,
        lastAtMs: 1_700_000_002_000,
        ...totals(1, 0.5, 100),
      },
    ],
    recentSessions: [
      {
        harness: "codex",
        sessionId: "sess-2",
        project: "/workspace/beta",
        title: "Second Session",
        models: ["claude-sonnet-4"],
        firstAtMs: 1_700_000_000_000,
        lastAtMs: 1_700_000_002_000,
        ...totals(1, 0.5, 100),
      },
    ],
    ...overrides,
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

function mountPage(
  request: RendererUsageStatisticsRequest,
  hosts?: () => Promise<readonly { hostId: string; label?: string }[]>,
) {
  const scope = new RendererSettingsPageScope();
  const content = document.createElement("div");
  document.body.append(content);
  const page = createUsageStatisticsPage(consoleMessages("en"), request, "en", hosts);
  const cleanup = page.mount({
    content,
    signal: scope.signal,
    runLatest: (op, handlers) => scope.runLatest(op, handlers),
  });
  return {
    content,
    cleanupOnly() {
      cleanup?.();
    },
    dispose() {
      cleanup?.();
      scope.dispose();
    },
  };
}

describe("usage statistics page performance & lifecycle", () => {
  beforeEach(() => {
    window.localStorage.clear();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });
    if (typeof HTMLDialogElement !== "undefined" && !HTMLDialogElement.prototype.close) {
      HTMLDialogElement.prototype.close = vi.fn();
    }
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.innerHTML = "";
    window.localStorage.clear();
  });

  it("renders local host immediately in multi-host mode without waiting for slow or failing peers, and avoids duplicate plugin reads", async () => {
    window.localStorage.setItem(
      "codexhost.console.usageStatistics.view.v2",
      JSON.stringify({ hostId: ALL_USAGE_HOSTS, range: "30d" }),
    );
    const localReply = deferred<UsageStatisticsResult>();
    const slowPeerReply = deferred<UsageStatisticsResult>();
    const pluginCalls: string[] = [];

    const request = vi.fn<RendererUsageStatisticsRequest>((method, _params, hostId) => {
      if (method === "codexhost/harness/plugins/list") {
        pluginCalls.push(hostId);
        return Promise.resolve({
          plugins: [{ id: "claude-code", name: "Claude Code", version: "1.0.0" }],
        });
      }
      if (hostId === "local") return localReply.promise;
      if (hostId === "remote-peer:slow") return slowPeerReply.promise;
      return Promise.reject(new Error("Offline"));
    });

    const hosts = vi.fn(async () => [
      { hostId: "remote-peer:slow", label: "Slow Box" },
      { hostId: "remote-peer:offline", label: "Offline Box" },
    ]);

    const { content, dispose } = mountPage(request, hosts);
    try {
      await flushMicrotasks();
      // Local plugin list is reused when offered hosts expand from [local] to [local, peers].
      expect(pluginCalls.filter((id) => id === "local")).toHaveLength(1);

      // Local machine answers first -> dashboard renders immediately while Slow Box is pending.
      localReply.resolve(makeResult({ totals: totals(3, 4.0, 500) }));
      await flushMicrotasks();

      expect(content.querySelector('[data-tile="cost"] strong')?.textContent).toBe("$4.00");
      expect(content.querySelector(".console-usage-notices")?.textContent).toContain(
        "Loading Slow Box",
      );
      expect(content.querySelector(".console-usage-notices")?.textContent).toContain("Offline Box");

      // When Slow Box eventually responds, figures merge cleanly in fixed host order.
      slowPeerReply.resolve(makeResult({ totals: totals(2, 6.0, 400) }));
      await flushMicrotasks();

      expect(content.querySelector('[data-tile="cost"] strong')?.textContent).toBe("$10.00");
      expect(content.querySelector(".console-usage-notices")?.textContent).not.toContain(
        "Loading Slow Box",
      );
      expect(content.querySelector(".console-usage-notices")?.textContent).toContain("Offline Box");
    } finally {
      dispose();
    }
  });

  it("aborts superseded requests across 10 rapid filter switches, keeps previous view dimmed, and discards stale generations", async () => {
    const calls: {
      params: UsageStatisticsParams;
      signal: AbortSignal | undefined;
      reply: ReturnType<typeof deferred<UsageStatisticsResult>>;
    }[] = [];

    const request = vi.fn<RendererUsageStatisticsRequest>((method, params, _hostId, signal) => {
      if (method === "codexhost/harness/plugins/list") {
        return Promise.resolve({ plugins: [] });
      }
      const entry = {
        params: params as UsageStatisticsParams,
        signal,
        reply: deferred<UsageStatisticsResult>(),
      };
      calls.push(entry);
      return entry.reply.promise;
    });

    const { content, dispose } = mountPage(request);
    try {
      await flushMicrotasks();
      // Initial 30d load completes.
      calls[0]!.reply.resolve(makeResult({ range: "30d", totals: totals(1, 2.5, 100) }));
      await flushMicrotasks();
      expect(content.querySelector('[data-tile="cost"] strong')?.textContent).toBe("$2.50");

      const rangeButtons = () =>
        [...content.querySelectorAll<HTMLButtonElement>(".console-usage-segment")].filter((btn) =>
          btn.dataset.focusKey?.startsWith("range:"),
        );
      const clickRange = (value: string) => {
        const button = rangeButtons().find((btn) => btn.dataset.focusKey === `range:${value}`)!;
        button.click();
      };

      // Rapidly switch ranges 10 times.
      const sequence = ["7d", "90d", "all", "today", "7d", "30d", "90d", "all", "7d", "90d"];
      for (const range of sequence) clickRange(range);
      await flushMicrotasks();

      // 1 initial + 10 rapid switches = 11 requests; previous 9 switch signals must be aborted.
      expect(calls).toHaveLength(11);
      for (let i = 1; i < 10; i++) {
        expect(calls[i]!.signal?.aborted).toBe(true);
      }
      expect(calls[10]!.signal?.aborted).toBe(false);

      // While awaiting the 10th switch, previous data stays visible and dimmed (no flash to blank).
      const body = content.querySelector<HTMLElement>(".console-usage")!;
      expect(body.classList.contains("is-pending")).toBe(true);
      expect(content.querySelector('[data-tile="cost"] strong')?.textContent).toBe("$2.50");

      // Resolve the latest (10th) generation first.
      calls[10]!.reply.resolve(makeResult({ range: "90d", totals: totals(5, 99.0, 500) }));
      await flushMicrotasks();
      expect(body.classList.contains("is-pending")).toBe(false);
      expect(content.querySelector('[data-tile="cost"] strong')?.textContent).toBe("$99.00");

      // Late responses from stale generations must be ignored and never overwrite or mix in.
      calls[2]!.reply.resolve(makeResult({ range: "90d", totals: totals(1, 777.0, 50) }));
      calls[5]!.reply.reject(new Error("Stale failure"));
      await flushMicrotasks();
      expect(content.querySelector('[data-tile="cost"] strong')?.textContent).toBe("$99.00");
      expect(content.querySelector('[role="alert"]')).toBeNull();
    } finally {
      dispose();
    }
  });

  it("polls only incomplete hosts and skips DOM rebuild when polled payload is unchanged", async () => {
    vi.useFakeTimers();
    window.localStorage.setItem(
      "codexhost.console.usageStatistics.view.v2",
      JSON.stringify({ hostId: ALL_USAGE_HOSTS, range: "30d" }),
    );
    const usageCounts = new Map<string, number>();
    let peerCall = 0;

    const request = vi.fn<RendererUsageStatisticsRequest>((method, _params, hostId) => {
      if (method === "codexhost/harness/plugins/list") {
        return Promise.resolve({ plugins: [] });
      }
      usageCounts.set(hostId, (usageCounts.get(hostId) ?? 0) + 1);
      if (hostId === "local") {
        return Promise.resolve(
          makeResult({
            reading: { complete: true, sources: 2, read: 2 },
            totals: totals(1, 1.0, 100),
          }),
        );
      }
      peerCall += 1;
      // Call 1: incomplete (1/4), Call 2: unchanged figures still incomplete (2/4), Call 3: complete (4/4)
      return Promise.resolve(
        makeResult({
          reading: {
            complete: peerCall >= 3,
            sources: 4,
            read: peerCall >= 3 ? 4 : peerCall,
          },
          totals: totals(1, 2.0, 200),
        }),
      );
    });

    const hosts = vi.fn(async () => [{ hostId: "remote-peer:studio", label: "Studio" }]);
    const { content, dispose } = mountPage(request, hosts);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(usageCounts.get("local")).toBe(1);
      expect(usageCounts.get("remote-peer:studio")).toBe(1);

      const initialSvg = content.querySelector("svg.console-usage-chart");
      const initialTiles = content.querySelector(".console-usage-tiles");
      expect(initialSvg).not.toBeNull();

      // Poll tick 1: ONLY incomplete Studio is polled; complete local host is NOT queried again.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(usageCounts.get("local")).toBe(1);
      expect(usageCounts.get("remote-peer:studio")).toBe(2);
      // Data did not change -> DOM nodes in body were NOT rebuilt!
      expect(content.querySelector("svg.console-usage-chart")).toBe(initialSvg);
      expect(content.querySelector(".console-usage-tiles")).toBe(initialTiles);
      expect(content.querySelector(".console-usage-notices")?.textContent).toContain("4/6");

      // Poll tick 2: Studio completes -> polling stops afterwards.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(usageCounts.get("local")).toBe(1);
      expect(usageCounts.get("remote-peer:studio")).toBe(3);
      expect(content.querySelector("svg.console-usage-chart")).toBe(initialSvg);

      await vi.advanceTimersByTimeAsync(6_000);
      expect(usageCounts.get("local")).toBe(1);
      expect(usageCounts.get("remote-peer:studio")).toBe(3);
    } finally {
      dispose();
    }
  });

  it("performs localized DOM updates on sort, copy ID, measure switch, and batched project table expansion", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const manyProjects = Array.from({ length: 125 }, (_, i) => ({
      project: `/workspace/proj-${String(i).padStart(3, "0")}`,
      ...totals(1, 125 - i, 100),
    }));
    const data = makeResult({
      options: {
        harnesses: ["claude-code", "codex"],
        models: ["claude-sonnet-4"],
        projects: manyProjects.map((row) => row.project),
      },
      byProject: manyProjects,
    });
    const request = vi.fn<RendererUsageStatisticsRequest>((method) => {
      if (method === "codexhost/harness/plugins/list") return Promise.resolve({ plugins: [] });
      return Promise.resolve(data);
    });

    const { content, dispose } = mountPage(request);
    try {
      await flushMicrotasks();

      const summaryNode = content.querySelector(".console-usage-tiles")!;
      const trendSvgNode = content.querySelector("svg.console-usage-chart")!;
      const modelTableNode = content
        .querySelector('[data-focus-key="model:sort:name"]')!
        .closest("table")!;
      const sessionsTableNode = content
        .querySelector('[data-focus-key="sessions:copy:claude-code:sess-1"]')!
        .closest("table")!;

      // 1. Sorting By Harness updates ONLY the harness table; trend SVG & model table stay untouched.
      const harnessSortBtn = content.querySelector<HTMLButtonElement>(
        '[data-focus-key="harness:sort:name"]',
      )!;
      harnessSortBtn.click();
      expect(content.querySelector(".console-usage-tiles")).toBe(summaryNode);
      expect(content.querySelector("svg.console-usage-chart")).toBe(trendSvgNode);
      expect(content.querySelector('[data-focus-key="model:sort:name"]')?.closest("table")).toBe(
        modelTableNode,
      );

      // 2. Copy session ID updates ONLY the button text without rebuilding the sessions table.
      const copyBtn = content.querySelector<HTMLButtonElement>(
        '[data-focus-key="sessions:copy:claude-code:sess-1"]',
      )!;
      copyBtn.click();
      await flushMicrotasks();
      expect(writeText).toHaveBeenCalledWith("sess-1");
      expect(copyBtn.textContent).toBe("Copied");
      expect(
        content
          .querySelector('[data-focus-key="sessions:copy:claude-code:sess-1"]')
          ?.closest("table"),
      ).toBe(sessionsTableNode);

      // 3. Project table initially renders 10 rows and expands incrementally by 50 without rebuilding trend SVG.
      const projectRows = () =>
        content
          .querySelector('[data-focus-key="project:sort:name"]')!
          .closest("table")!
          .querySelectorAll("tbody tr");
      expect(projectRows()).toHaveLength(10);

      const loadMoreBtn = content.querySelector<HTMLButtonElement>(
        '[data-focus-key="project:more"]',
      )!;
      expect(loadMoreBtn.textContent).toContain("50");
      expect(loadMoreBtn.textContent).toContain("115");
      loadMoreBtn.click();
      expect(projectRows()).toHaveLength(60);
      expect(content.querySelector("svg.console-usage-chart")).toBe(trendSvgNode);
      expect(content.querySelector(".console-usage-tiles")).toBe(summaryNode);

      content.querySelector<HTMLButtonElement>('[data-focus-key="project:more"]')!.click();
      expect(projectRows()).toHaveLength(110);

      content.querySelector<HTMLButtonElement>('[data-focus-key="project:more"]')!.click();
      expect(projectRows()).toHaveLength(125);
      expect(content.querySelector('[data-focus-key="project:more"]')).toBeNull();

      content.querySelector<HTMLButtonElement>('[data-focus-key="project:less"]')!.click();
      expect(projectRows()).toHaveLength(10);

      // 4. Measure switch updates trend/tables without rebuilding summary tiles.
      const tokensMeasureBtn = content.querySelector<HTMLButtonElement>(
        '[data-focus-key="measure:tokens"]',
      )!;
      tokensMeasureBtn.click();
      expect(content.querySelector(".console-usage-tiles")).toBe(summaryNode);
      expect(content.querySelector("svg.console-usage-chart")).not.toBe(trendSvgNode);

      // 5. Changing range resets project table batch expansion back to 10 rows.
      content.querySelector<HTMLButtonElement>('[data-focus-key="project:more"]')!.click();
      expect(projectRows()).toHaveLength(60);
      content.querySelector<HTMLButtonElement>('[data-focus-key="range:7d"]')!.click();
      await flushMicrotasks();
      expect(projectRows()).toHaveLength(10);
    } finally {
      dispose();
    }
  });

  it("times out a hanging peer without blocking local figures or auto-refresh recovery, and surfaces transport AbortError", async () => {
    vi.useFakeTimers();
    window.localStorage.setItem(
      "codexhost.console.usageStatistics.view.v2",
      JSON.stringify({ hostId: ALL_USAGE_HOSTS, range: "30d", autoRefreshMs: 30_000 }),
    );
    const lateHungReply = deferred<UsageStatisticsResult>();
    let hungAttempt = 0;

    const request = vi.fn<RendererUsageStatisticsRequest>((method, _params, hostId) => {
      if (method === "codexhost/harness/plugins/list") return Promise.resolve({ plugins: [] });
      if (hostId === "local") return Promise.resolve(makeResult({ totals: totals(2, 4.0, 200) }));
      if (hostId === "remote-peer:flaky") {
        const transportAbort = new Error("Transport cancelled");
        transportAbort.name = "AbortError";
        return Promise.reject(transportAbort);
      }
      hungAttempt += 1;
      // First attempt ignores signal and never resolves (like Desktop); second attempt recovers.
      if (hungAttempt === 1) return lateHungReply.promise;
      return Promise.resolve(makeResult({ totals: totals(3, 6.0, 300) }));
    });

    const hosts = vi.fn(async () => [
      { hostId: "remote-peer:hung", label: "Hung Box" },
      { hostId: "remote-peer:flaky", label: "Flaky Box" },
    ]);

    const { content, dispose } = mountPage(request, hosts);
    try {
      await vi.advanceTimersByTimeAsync(0);
      const exportBtn = content.querySelector<HTMLButtonElement>(
        ".console-usage-toolbar .settings-command-button",
      )!;
      // Local renders immediately, flaky transport AbortError enters error notice immediately (not stuck pending).
      expect(content.querySelector('[data-tile="cost"] strong')?.textContent).toBe("$4.00");
      expect(content.querySelector(".console-usage-notices")?.textContent).toContain("Flaky Box");
      expect(content.querySelector(".console-usage-notices")?.textContent).toContain(
        "Loading Hung Box",
      );
      expect(exportBtn.disabled).toBe(true);

      // Advance past 20s per-host read timeout: Hung Box transitions to timeout error, export unlocks.
      await vi.advanceTimersByTimeAsync(20_000);
      expect(content.querySelector('[data-tile="cost"] strong')?.textContent).toBe("$4.00");
      expect(content.querySelector(".console-usage-notices")?.textContent).toContain("Hung Box");
      expect(content.querySelector(".console-usage-notices")?.textContent).toContain("20s");
      expect(exportBtn.disabled).toBe(false);

      // Late resolution from the timed-out attempt must be ignored.
      lateHungReply.resolve(makeResult({ totals: totals(9, 999.0, 900) }));
      await vi.advanceTimersByTimeAsync(0);
      expect(content.querySelector('[data-tile="cost"] strong')?.textContent).toBe("$4.00");

      // Auto-refresh (30s) was not blocked by the hung peer and recovers when Hung Box answers.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(hungAttempt).toBe(2);
      expect(content.querySelector('[data-tile="cost"] strong')?.textContent).toBe("$10.00");
    } finally {
      dispose();
    }
  });

  it("restarts the query when the host set changes during continuous polling and discards removed host replies", async () => {
    vi.useFakeTimers();
    window.localStorage.setItem(
      "codexhost.console.usageStatistics.view.v2",
      JSON.stringify({ hostId: ALL_USAGE_HOSTS, range: "30d" }),
    );
    let currentPeers = [{ hostId: "remote-peer:a", label: "Host A" }];
    let hostACalls = 0;
    const lateHostAReply = deferred<UsageStatisticsResult>();

    const request = vi.fn<RendererUsageStatisticsRequest>((method, _params, hostId) => {
      if (method === "codexhost/harness/plugins/list") return Promise.resolve({ plugins: [] });
      if (hostId === "local") {
        return Promise.resolve(
          makeResult({ reading: { complete: true, sources: 1, read: 1 }, totals: totals(1, 1.0) }),
        );
      }
      if (hostId === "remote-peer:a") {
        hostACalls += 1;
        if (hostACalls === 1) {
          return Promise.resolve(
            makeResult({
              reading: { complete: false, sources: 3, read: 1 },
              totals: totals(1, 5.0),
            }),
          );
        }
        return lateHostAReply.promise;
      }
      return Promise.resolve(
        makeResult({ reading: { complete: true, sources: 2, read: 2 }, totals: totals(2, 7.0) }),
      );
    });

    const hosts = vi.fn(async () => currentPeers);
    const { content, dispose } = mountPage(request, hosts);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(content.querySelector('[data-tile="cost"] strong')?.textContent).toBe("$6.00");
      expect(hostACalls).toBe(1);

      // First poll tick: host set is still [local, A], so A's second request starts and stays in-flight.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(hostACalls).toBe(2);

      // Now host set changes [local, A] -> [local, B] while A's second request is actively in-flight.
      currentPeers = [{ hostId: "remote-peer:b", label: "Host B" }];
      await vi.advanceTimersByTimeAsync(2_000);

      // A's $5.00 is dropped and B's $7.00 is merged with local's $1.00 -> $8.00.
      expect(content.querySelector('[data-tile="cost"] strong')?.textContent).toBe("$8.00");

      // Late reply from removed Host A's in-flight second request must never write back.
      lateHostAReply.resolve(makeResult({ totals: totals(5, 500.0) }));
      await vi.advanceTimersByTimeAsync(0);
      expect(content.querySelector('[data-tile="cost"] strong')?.textContent).toBe("$8.00");
    } finally {
      dispose();
    }
  });

  it("does not let a hanging hosts() poll check block peer timeout completion or auto-refresh recovery", async () => {
    vi.useFakeTimers();
    window.localStorage.setItem(
      "codexhost.console.usageStatistics.view.v2",
      JSON.stringify({ hostId: ALL_USAGE_HOSTS, range: "30d", autoRefreshMs: 30_000 }),
    );
    let hostsCall = 0;
    let hungPeerAttempt = 0;
    const hungHostsReply = deferred<readonly { hostId: string; label?: string }[]>();
    const hungPeerReply = deferred<UsageStatisticsResult>();

    const hosts = vi.fn(() => {
      hostsCall += 1;
      if (hostsCall === 1) {
        return Promise.resolve([{ hostId: "remote-peer:hung", label: "Hung Box" }]);
      }
      if (hostsCall === 2) {
        // Polling host-discovery check hangs forever and ignores AbortSignal.
        return hungHostsReply.promise;
      }
      return Promise.resolve([{ hostId: "remote-peer:hung", label: "Hung Box" }]);
    });

    const request = vi.fn<RendererUsageStatisticsRequest>((method, _params, hostId) => {
      if (method === "codexhost/harness/plugins/list") return Promise.resolve({ plugins: [] });
      if (hostId === "local") return Promise.resolve(makeResult({ totals: totals(1, 3.0) }));
      hungPeerAttempt += 1;
      if (hungPeerAttempt === 1) return hungPeerReply.promise;
      return Promise.resolve(makeResult({ totals: totals(2, 7.0) }));
    });

    const { content, dispose } = mountPage(request, hosts);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(content.querySelector('[data-tile="cost"] strong')?.textContent).toBe("$3.00");

      // At 2s, watchHostsDuringPolling starts the hanging hosts() call; at 20s, Hung Box times out.
      // Because watchHostsDuringPolling races against pollWatchController abort, runSession settles immediately.
      await vi.advanceTimersByTimeAsync(20_000);
      expect(hostsCall).toBeGreaterThanOrEqual(2);
      expect(content.querySelector(".console-usage-notices")?.textContent).toContain("Hung Box");

      // Auto-refresh (30s later) must fire and recover without being blocked by the hung hosts() promise.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(hungPeerAttempt).toBe(2);
      expect(content.querySelector('[data-tile="cost"] strong')?.textContent).toBe("$10.00");
    } finally {
      dispose();
    }
  });

  it("keeps watching for host-set changes after a transient hosts() failure during polling", async () => {
    vi.useFakeTimers();
    window.localStorage.setItem(
      "codexhost.console.usageStatistics.view.v2",
      JSON.stringify({ hostId: ALL_USAGE_HOSTS, range: "30d" }),
    );
    let hostsCall = 0;

    const hosts = vi.fn(() => {
      hostsCall += 1;
      if (hostsCall === 1) return Promise.resolve([{ hostId: "remote-peer:a", label: "Host A" }]);
      if (hostsCall === 2) return Promise.reject(new Error("Temporary network blip"));
      return Promise.resolve([{ hostId: "remote-peer:b", label: "Host B" }]);
    });

    const request = vi.fn<RendererUsageStatisticsRequest>((method, _params, hostId) => {
      if (method === "codexhost/harness/plugins/list") return Promise.resolve({ plugins: [] });
      if (hostId === "local") return Promise.resolve(makeResult({ totals: totals(1, 1.0) }));
      if (hostId === "remote-peer:a") {
        return Promise.resolve(
          makeResult({
            reading: { complete: false, sources: 4, read: 1 },
            totals: totals(1, 4.0),
          }),
        );
      }
      return Promise.resolve(makeResult({ totals: totals(1, 9.0) }));
    });

    const { content, dispose } = mountPage(request, hosts);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(content.querySelector('[data-tile="cost"] strong')?.textContent).toBe("$5.00");

      // Poll tick 1: hosts() transiently fails -> watcher keeps current set and continues.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(hostsCall).toBe(2);
      expect(content.querySelector('[data-tile="cost"] strong')?.textContent).toBe("$5.00");

      // Poll tick 2: hosts() recovers with [B] -> restarts query and merges [local, B] = $10.00.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(hostsCall).toBe(3);
      expect(content.querySelector('[data-tile="cost"] strong')?.textContent).toBe("$10.00");
    } finally {
      dispose();
    }
  });

  it("blocks CSV export while reading.complete is false and unlocks once reading completes", async () => {
    vi.useFakeTimers();
    const createObjectUrl = vi.fn(() => "blob:mock");
    const revokeObjectUrl = vi.fn();
    vi.stubGlobal("URL", {
      ...URL,
      createObjectURL: createObjectUrl,
      revokeObjectURL: revokeObjectUrl,
    });
    const request: RendererUsageStatisticsRequest = async (method, params) => {
      if (method === "codexhost/harness/plugins/list") return { plugins: [] };
      const complete = (params as UsageStatisticsParams).waitForRefresh === true;
      return makeResult({
        reading: { complete, sources: 4, read: complete ? 4 : 1 },
        totals: complete ? totals(2, 4) : totals(1, 2),
      });
    };

    const { content, dispose } = mountPage(request);
    try {
      await vi.advanceTimersByTimeAsync(0);
      const exportBtn = content.querySelector<HTMLButtonElement>(
        ".console-usage-toolbar .settings-command-button",
      )!;
      expect(exportBtn.disabled).toBe(true);
      exportBtn.disabled = false;
      exportBtn.click();
      expect(createObjectUrl).not.toHaveBeenCalled();

      // A completed refresh should unlock export without waiting for the next two-second tick.
      await vi.advanceTimersByTimeAsync(150);
      expect(exportBtn.disabled).toBe(false);
      exportBtn.click();
      expect(createObjectUrl).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
      dispose();
    }
  });

  it("keeps the query and progress when an older Host rejects waiting for a refresh", async () => {
    vi.useFakeTimers();
    let initial: UsageStatisticsParams | undefined;
    const request: RendererUsageStatisticsRequest = async (method, params) => {
      if (method === "codexhost/harness/plugins/list") return { plugins: [] };
      const query = params as UsageStatisticsParams;
      if (!initial) {
        initial = query;
        return makeResult({
          reading: { complete: false, sources: 4, read: 1 },
          totals: totals(1, 2),
        });
      }
      if (query.waitForRefresh) throw new Error("Invalid usage statistics request");
      expect(query).toEqual(initial);
      return makeResult({ totals: totals(2, 3) });
    };
    const { content, dispose } = mountPage(request);
    try {
      await vi.advanceTimersByTimeAsync(150);
      expect(content.querySelector('[data-tile="cost"] strong')?.textContent).toBe("$2.00");
      await vi.advanceTimersByTimeAsync(2_000);
      expect(content.querySelector('[data-tile="cost"] strong')?.textContent).toBe("$3.00");
    } finally {
      dispose();
    }
  });

  it("blocks CSV export while a new filter query has not published its current generation", async () => {
    const createObjectUrl = vi.fn(() => "blob:mock");
    const revokeObjectUrl = vi.fn();
    vi.stubGlobal("URL", {
      ...URL,
      createObjectURL: createObjectUrl,
      revokeObjectURL: revokeObjectUrl,
    });
    const replies: ReturnType<typeof deferred<UsageStatisticsResult>>[] = [];
    const request = vi.fn<RendererUsageStatisticsRequest>((method) => {
      if (method === "codexhost/harness/plugins/list") return Promise.resolve({ plugins: [] });
      const d = deferred<UsageStatisticsResult>();
      replies.push(d);
      return d.promise;
    });

    const { content, dispose } = mountPage(request);
    try {
      await flushMicrotasks();
      const exportBtn = content.querySelector<HTMLButtonElement>(
        ".console-usage-toolbar .settings-command-button",
      )!;
      expect(exportBtn.disabled).toBe(true);

      replies[0]!.resolve(makeResult({ range: "30d", totals: totals(1, 2.0) }));
      await flushMicrotasks();
      expect(exportBtn.disabled).toBe(false);

      // Switch to 7d: previous 30d data stays dimmed, but CSV export is disabled & blocked.
      content.querySelector<HTMLButtonElement>('[data-focus-key="range:7d"]')!.click();
      await flushMicrotasks();
      expect(exportBtn.disabled).toBe(true);
      exportBtn.disabled = false; // Even bypassing DOM disabled attribute must be blocked in exportCsv().
      exportBtn.click();
      expect(createObjectUrl).not.toHaveBeenCalled();

      // Once 7d resolves, export is re-enabled and downloads the current generation.
      replies[1]!.resolve(makeResult({ range: "7d", totals: totals(1, 9.0) }));
      await flushMicrotasks();
      expect(exportBtn.disabled).toBe(false);
      exportBtn.click();
      expect(createObjectUrl).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
      dispose();
    }
  });

  it("prevents an older plugin-name read from overwriting a newer forced refresh cache", async () => {
    const pluginReplies: ReturnType<
      typeof deferred<{ plugins: { id: string; name: string; version: string }[] }>
    >[] = [];
    const request = vi.fn<RendererUsageStatisticsRequest>((method, _params, hostId) => {
      if (method === "codexhost/harness/plugins/list") {
        if (hostId !== "local") {
          return Promise.resolve({
            plugins: [{ id: "claude-code", name: "Remote Claude", version: "1.0.0" }],
          });
        }
        const d = deferred<{ plugins: { id: string; name: string; version: string }[] }>();
        pluginReplies.push(d);
        return d.promise;
      }
      return Promise.resolve(makeResult());
    });
    const hosts = vi.fn(async () => [{ hostId: "remote-peer:studio", label: "Studio" }]);

    const { content, dispose } = mountPage(request, hosts);
    try {
      await flushMicrotasks();
      expect(pluginReplies).toHaveLength(1);

      // Trigger manual refresh (force=true) while initial plugin read is still in flight.
      content.querySelector<HTMLButtonElement>(".console-usage-icon-button")!.click();
      await flushMicrotasks();
      expect(pluginReplies).toHaveLength(2);

      // Newer forced read resolves first with "Claude Fresh", older initial read resolves later with "Claude Stale".
      pluginReplies[1]!.resolve({
        plugins: [{ id: "claude-code", name: "Claude Fresh", version: "1.0.0" }],
      });
      await flushMicrotasks();
      expect(content.querySelector('[data-focus-key="harness:claude-code"]')?.textContent).toBe(
        "Claude Fresh",
      );

      pluginReplies[0]!.resolve({
        plugins: [{ id: "claude-code", name: "Claude Stale", version: "1.0.0" }],
      });
      await flushMicrotasks();
      expect(content.querySelector('[data-focus-key="harness:claude-code"]')?.textContent).toBe(
        "Claude Fresh",
      );

      // Switch host away and back: cached local name must still be "Claude Fresh" (never overwritten).
      const hostBtn = content.querySelector<HTMLButtonElement>(
        ".console-usage-toolbar .console-usage-combo__button",
      )!;
      hostBtn.click();
      const options = [
        ...content.querySelectorAll<HTMLLIElement>('.console-usage-toolbar li[role="option"]'),
      ];
      options.find((item) => item.textContent?.includes("Studio"))!.click();
      await flushMicrotasks();
      expect(content.querySelector('[data-focus-key="harness:claude-code"]')?.textContent).toBe(
        "Remote Claude",
      );

      hostBtn.click();
      const backOptions = [
        ...content.querySelectorAll<HTMLLIElement>('.console-usage-toolbar li[role="option"]'),
      ];
      backOptions.find((item) => item.textContent?.includes("This machine"))!.click();
      await flushMicrotasks();
      expect(content.querySelector('[data-focus-key="harness:claude-code"]')?.textContent).toBe(
        "Claude Fresh",
      );
      // Returning to local reused the cache without issuing a 3rd plugin read.
      expect(pluginReplies).toHaveLength(2);
    } finally {
      dispose();
    }
  });

  it("cleans up in-flight requests, poll timers, animation frames, and ResizeObservers on unmount", async () => {
    vi.useFakeTimers();
    const disconnects: number[] = [];
    class FakeResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {
        disconnects.push(1);
      }
    }
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);

    let inFlightSignal: AbortSignal | undefined;
    let usageCalls = 0;
    const secondPollReply = deferred<UsageStatisticsResult>();
    const request = vi.fn<RendererUsageStatisticsRequest>((method, _params, _hostId, signal) => {
      if (method === "codexhost/harness/plugins/list") return Promise.resolve({ plugins: [] });
      usageCalls += 1;
      if (usageCalls === 1) {
        return Promise.resolve(
          makeResult({ reading: { complete: false, sources: 5, read: 1 }, totals: totals(1, 1.0) }),
        );
      }
      inFlightSignal = signal;
      return secondPollReply.promise;
    });

    const { content, dispose } = mountPage(request);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(usageCalls).toBe(1);

      const chartWrap = content.querySelector<HTMLElement>(".console-usage-chart-wrap")!;
      chartWrap.dispatchEvent(new MouseEvent("pointermove", { clientX: 80 }));

      // Advance to the 2s poll tick so a request is actively in-flight when unmounting.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(usageCalls).toBe(2);
      expect(inFlightSignal?.aborted).toBe(false);

      dispose();
      expect(inFlightSignal?.aborted).toBe(true);
      expect(disconnects.length).toBeGreaterThan(0);

      // Late resolution and advancing timers after unmount must not issue requests or update DOM.
      secondPollReply.resolve(makeResult({ totals: totals(9, 99.0) }));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(usageCalls).toBe(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("aborts mount-scoped signal, prevents auto-refresh resurrection, and detaches document listeners on cleanup() alone", async () => {
    vi.useFakeTimers();
    window.localStorage.setItem(
      "codexhost.console.usageStatistics.view.v2",
      JSON.stringify({ hostId: "local", range: "30d", autoRefreshMs: 30_000 }),
    );
    let usageCalls = 0;
    const signals: (AbortSignal | undefined)[] = [];
    const inFlightReply = deferred<UsageStatisticsResult>();
    const request = vi.fn<RendererUsageStatisticsRequest>((method, _params, _hostId, signal) => {
      if (method === "codexhost/harness/plugins/list") return Promise.resolve({ plugins: [] });
      usageCalls += 1;
      signals.push(signal);
      return inFlightReply.promise;
    });

    const { content, cleanupOnly, dispose } = mountPage(request);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(usageCalls).toBe(1);
      expect(signals[0]?.aborted).toBe(false);

      const autoBtn = content.querySelector<HTMLButtonElement>(
        `button[aria-label="${consoleMessages("en").usageStatistics.autoRefresh}"]`,
      )!;
      autoBtn.click();
      expect(autoBtn.getAttribute("aria-expanded")).toBe("true");

      // Unmount via cleanup() only (simulating hostPage hostAvailable -> false without scope.dispose()).
      cleanupOnly();
      expect(signals[0]?.aborted).toBe(true);

      // ComboBox document pointerdown listener must be detached so document events no longer toggle it.
      document.dispatchEvent(new Event("pointerdown"));
      expect(autoBtn.getAttribute("aria-expanded")).toBe("true");

      // Late resolution of the in-flight read must not resurrect autoRefreshTimer.
      inFlightReply.resolve(makeResult({ totals: totals(1, 5.0) }));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(usageCalls).toBe(1);
    } finally {
      dispose();
    }
  });

  it("re-renders filters when trailing host completion clears selected date even if usage data is unchanged", async () => {
    window.localStorage.setItem(
      "codexhost.console.usageStatistics.view.v2",
      JSON.stringify({ hostId: ALL_USAGE_HOSTS, range: "30d" }),
    );
    let queryCount = 0;
    const peerSecondReply = deferred<UsageStatisticsResult>();
    const hosts = vi.fn(async () => [{ hostId: "remote-peer:studio", label: "Studio" }]);
    const request = vi.fn<RendererUsageStatisticsRequest>((method, params, hostId) => {
      if (method === "codexhost/harness/plugins/list") return Promise.resolve({ plugins: [] });
      const typed = params as UsageStatisticsParams;
      if (!typed.date) {
        return Promise.resolve(makeResult({ totals: totals(1, 2.0) }));
      }
      queryCount += 1;
      if (hostId === "local") {
        return Promise.resolve(
          makeResult({
            totals: totals(1, 2.0),
            filters: {
              harness: null,
              model: null,
              unknownModel: false,
              project: null,
              unknownProject: false,
              date: null,
            },
          }),
        );
      }
      return peerSecondReply.promise;
    });

    const { content, dispose } = mountPage(request, hosts);
    try {
      await flushMicrotasks();
      const chartWrap = content.querySelector<HTMLElement>('[data-focus-key="trend:chart"]')!;
      chartWrap.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await flushMicrotasks();

      // Local answered with date: null while peer is still pending, so the date chip stays shown.
      expect(queryCount).toBe(2);
      expect(content.querySelector('[data-focus-key="chip:date"]')).not.toBeNull();

      // When peer settles with an error and merged data equals prevResult, date becomes null and chip clears.
      peerSecondReply.reject(new Error("Peer offline"));
      await flushMicrotasks();
      expect(content.querySelector('[data-focus-key="chip:date"]')).toBeNull();
    } finally {
      dispose();
    }
  });

  it("increments hostsGeneration when polling restarts load() so stale in-flight offerHosts cannot revert hosts", async () => {
    vi.useFakeTimers();
    window.localStorage.setItem(
      "codexhost.console.usageStatistics.view.v2",
      JSON.stringify({ hostId: ALL_USAGE_HOSTS, range: "30d" }),
    );
    let hostsCall = 0;
    const staleOfferReply = deferred<readonly { hostId: string; label?: string }[]>();
    const hosts = vi.fn(() => {
      hostsCall += 1;
      if (hostsCall === 1) return Promise.resolve([{ hostId: "remote-peer:a", label: "Host A" }]);
      if (hostsCall === 2) return staleOfferReply.promise;
      return Promise.resolve([{ hostId: "remote-peer:b", label: "Host B" }]);
    });
    const request = vi.fn<RendererUsageStatisticsRequest>((method, _params, hostId) => {
      if (method === "codexhost/harness/plugins/list") return Promise.resolve({ plugins: [] });
      if (hostId === "local") {
        return Promise.resolve(
          makeResult({ reading: { complete: true, sources: 1, read: 1 }, totals: totals(1, 1.0) }),
        );
      }
      if (hostId === "remote-peer:a") {
        return Promise.resolve(
          makeResult({ reading: { complete: false, sources: 3, read: 1 }, totals: totals(1, 5.0) }),
        );
      }
      return Promise.resolve(
        makeResult({ reading: { complete: true, sources: 1, read: 1 }, totals: totals(1, 9.0) }),
      );
    });

    const { content, dispose } = mountPage(request, hosts);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(content.querySelector('[data-tile="cost"] strong')?.textContent).toBe("$6.00");

      // Manual refresh triggers offerHosts() (call #2) which stays in flight.
      content.querySelector<HTMLButtonElement>(".console-usage-icon-button")!.click();
      await vi.advanceTimersByTimeAsync(0);
      expect(hostsCall).toBe(2);

      // Polling watcher sees Host B (call #3), restarts load() with [local, B], and bumps hostsGeneration.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(hostsCall).toBe(3);
      expect(content.querySelector('[data-tile="cost"] strong')?.textContent).toBe("$10.00");

      // Stale offerHosts() resolving with [Host A] must not overwrite Host B.
      staleOfferReply.resolve([{ hostId: "remote-peer:a", label: "Host A" }]);
      await vi.advanceTimersByTimeAsync(0);
      expect(content.querySelector('[data-tile="cost"] strong')?.textContent).toBe("$10.00");
    } finally {
      dispose();
    }
  });

  it("preserves cached harness display names when a forced plugin refresh fails", async () => {
    let pluginCalls = 0;
    const request = vi.fn<RendererUsageStatisticsRequest>((method) => {
      if (method === "codexhost/harness/plugins/list") {
        pluginCalls += 1;
        if (pluginCalls === 1) {
          return Promise.resolve({
            plugins: [{ id: "claude-code", name: "Claude Code", version: "1.0.0" }],
          });
        }
        return Promise.reject(new Error("Temporary plugin read error"));
      }
      return Promise.resolve(makeResult());
    });

    const { content, dispose } = mountPage(request);
    try {
      await flushMicrotasks();
      expect(content.querySelector('[data-focus-key="harness:claude-code"]')?.textContent).toBe(
        "Claude Code",
      );

      // Manual refresh forces readHostPlugins(hostId, true); failure must keep cached "Claude Code".
      content.querySelector<HTMLButtonElement>(".console-usage-icon-button")!.click();
      await flushMicrotasks();
      expect(pluginCalls).toBe(2);
      expect(content.querySelector('[data-focus-key="harness:claude-code"]')?.textContent).toBe(
        "Claude Code",
      );
    } finally {
      dispose();
    }
  });

  it("renders cold indexing card with in-place progress updates and switches to a warm sync bar once data arrives", async () => {
    vi.useFakeTimers();
    let call = 0;
    const firstReply = deferred<UsageStatisticsResult>();
    const request = vi.fn<RendererUsageStatisticsRequest>((method) => {
      if (method === "codexhost/harness/plugins/list") {
        return Promise.resolve({ plugins: [] });
      }
      call += 1;
      if (call === 1) return firstReply.promise;
      if (call === 2) {
        return Promise.resolve(
          makeResult({
            reading: { complete: false, sources: 20, read: 14 },
            totals: emptyTotals(),
            daily: [],
            hourly: [],
            byHarness: [],
            byModel: [],
            byProject: [],
            sessions: [],
            recentSessions: [],
          }),
        );
      }
      if (call === 3) {
        return Promise.resolve(
          makeResult({
            reading: { complete: false, sources: 200, read: 199 },
            totals: totals(3, 4.5, 600),
          }),
        );
      }
      return Promise.resolve(
        makeResult({
          reading: { complete: true, sources: 20, read: 20 },
          totals: totals(4, 6.0, 800),
        }),
      );
    });

    const { content, dispose } = mountPage(request);
    try {
      // Pre-response cold load: delayed skeleton + indeterminate indexing card.
      const initialLoading = content.querySelector(".console-usage-loading");
      const initialCard = content.querySelector(".console-usage-index-card");
      expect(initialLoading?.classList.contains("is-delayed")).toBe(true);
      expect(initialLoading?.hasAttribute("aria-busy")).toBe(false);
      expect(initialCard).not.toBeNull();
      expect(content.querySelector(".console-usage-index-card__pct")?.hasAttribute("hidden")).toBe(
        true,
      );

      // Call 1 returns empty totals with 25% indexing progress -> updates in-place without delay.
      firstReply.resolve(
        makeResult({
          reading: { complete: false, sources: 20, read: 5 },
          totals: emptyTotals(),
          daily: [],
          hourly: [],
          byHarness: [],
          byModel: [],
          byProject: [],
          sessions: [],
          recentSessions: [],
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(content.querySelector(".console-usage-index-card")).toBe(initialCard);
      expect(initialLoading?.classList.contains("is-delayed")).toBe(false);
      expect(content.querySelector(".console-usage-index-card__pct-value")?.textContent).toBe("25");
      expect(content.querySelector(".console-usage-index-card__meta")?.textContent).toContain(
        "5 / 20",
      );
      expect(content.querySelector(".console-usage-notices .console-usage-sync")).toBeNull();

      // Call 2 advances cold indexing to 70% with unchanged empty totals -> updates in-place.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(content.querySelector(".console-usage-index-card")).toBe(initialCard);
      expect(content.querySelector(".console-usage-index-card__pct-value")?.textContent).toBe("70");
      expect(
        content.querySelectorAll('.console-usage-matrix__dot[data-state="done"]').length,
      ).toBeGreaterThan(0);

      // Call 3 returns real totals while still syncing (199/200 = 99.5% -> clamped to 99%).
      await vi.advanceTimersByTimeAsync(2_000);
      expect(content.querySelector(".console-usage-index-card")).toBeNull();
      expect(content.querySelector('[data-tile="cost"] strong')?.textContent).toBe("$4.50");
      const syncBar = content.querySelector(".console-usage-notices .console-usage-sync");
      expect(syncBar).not.toBeNull();
      expect(syncBar?.textContent).toContain("199/200");
      expect(syncBar?.textContent).toContain("99%");
      expect(syncBar?.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe(
        "99",
      );

      // Call 4 completes reading -> sync bar disappears and dashboard remains intact.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(content.querySelector(".console-usage-notices .console-usage-sync")).toBeNull();
      expect(content.querySelector('[data-tile="cost"] strong')?.textContent).toBe("$6.00");
    } finally {
      dispose();
    }
  });

  it("switches the cold indexing card to indeterminate when local finishes empty while a remote host is still pending", async () => {
    vi.useFakeTimers();
    window.localStorage.setItem(
      "codexhost.console.usageStatistics.view.v2",
      JSON.stringify({ hostId: ALL_USAGE_HOSTS, range: "30d" }),
    );
    let localCall = 0;
    const remoteReply = deferred<UsageStatisticsResult>();
    const request = vi.fn<RendererUsageStatisticsRequest>((method, _params, hostId) => {
      if (method === "codexhost/harness/plugins/list") {
        return Promise.resolve({ plugins: [] });
      }
      if (hostId === "remote-peer:slow") return remoteReply.promise;
      localCall += 1;
      const complete = localCall >= 2;
      return Promise.resolve(
        makeResult({
          reading: { complete, sources: 10, read: complete ? 10 : 7 },
          totals: emptyTotals(),
          daily: [],
          hourly: [],
          byHarness: [],
          byModel: [],
          byProject: [],
          sessions: [],
          recentSessions: [],
        }),
      );
    });
    const hosts = vi.fn(async () => [{ hostId: "remote-peer:slow", label: "Slow Box" }]);

    const { content, dispose } = mountPage(request, hosts);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(content.querySelector(".console-usage-index-card__pct-value")?.textContent).toBe("70");

      // Local poll finishes empty while Slow Box is still pending -> clear stale 70%.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(content.querySelector(".console-usage-index-card")).not.toBeNull();
      expect(content.querySelector(".console-usage-index-card__pct")?.hasAttribute("hidden")).toBe(
        true,
      );
      expect(
        content
          .querySelector(".console-usage-index-card .console-usage-progress")
          ?.classList.contains("is-indeterminate"),
      ).toBe(true);

      // Slow Box finishes empty -> switch to empty state.
      remoteReply.resolve(
        makeResult({
          reading: { complete: true, sources: 5, read: 5 },
          totals: emptyTotals(),
          daily: [],
          hourly: [],
          byHarness: [],
          byModel: [],
          byProject: [],
          sessions: [],
          recentSessions: [],
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(content.querySelector(".console-usage-index-card")).toBeNull();
      expect(content.querySelector(".console-muted")).not.toBeNull();
    } finally {
      dispose();
    }
  });
});
