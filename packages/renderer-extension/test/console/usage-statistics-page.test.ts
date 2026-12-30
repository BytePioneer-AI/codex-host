// @vitest-environment jsdom
import type { UsageStatisticsParams, UsageStatisticsResult } from "@codexhost/shared-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { consoleMessages } from "../../src/console/messages.js";
import {
  createUsageStatisticsPage,
  type RendererUsageStatisticsRequest,
} from "../../src/console/pages/usage-statistics.js";
import { buildPeriodRunReceipt } from "../../src/console/receipt.js";
import {
  buildReceiptBarcode,
  receiptFileName,
  renderRunReceiptToCanvas,
} from "../../src/console/receipt-image.js";
import { indexUsageCredits } from "../../src/console/usage/credits.js";
import { emptyTotals } from "../../src/console/usage/format.js";
import {
  clearUsageStatisticsSwrCache,
  usageViewStorageKey,
} from "../../src/console/usage/swr-cache.js";
import {
  publishCodexHomeScope,
  syncCodexHomeScopeFromClient,
} from "../../src/renderer-codex-isolation-client.js";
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
    vi.stubGlobal("__CODEXHOST_CODEX_HOME_SCOPE__", "shared");
    window.localStorage.clear();
    clearUsageStatisticsSwrCache(document);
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
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.innerHTML = "";
    window.localStorage.clear();
    clearUsageStatisticsSwrCache(document);
  });

  it("suspends writes across Desktop replacements and ignores late replies", async () => {
    vi.stubGlobal("__CODEXHOST_CODEX_HOME_SCOPE__", "unknown");
    const shared = { getCodexIsolationSettings: async () => ({ scopeKey: "shared" }) };
    const pending = Promise.withResolvers<{ scopeKey: string }>();
    syncCodexHomeScopeFromClient(shared);
    await flushMicrotasks();
    expect(usageViewStorageKey()).toBe(usageViewStorageKey("shared"));
    syncCodexHomeScopeFromClient({ getCodexIsolationSettings: () => pending.promise });
    expect(usageViewStorageKey()).toBeNull();
    const sharedKey = usageViewStorageKey("shared")!;
    const saved = JSON.stringify({ range: "90d" });
    window.localStorage.setItem(sharedKey, saved);
    const page = mountPage(async (method) =>
      method === "codexhost/harness/plugins/list" ? { plugins: [] } : makeResult(),
    );
    try {
      page.content.querySelector<HTMLButtonElement>('[data-focus-key="range:7d"]')!.click();
      syncCodexHomeScopeFromClient(shared);
      pending.resolve({ scopeKey: "b".repeat(32) });
      await flushMicrotasks();
      expect(usageViewStorageKey()).toBe(sharedKey);
      expect(window.localStorage.getItem(sharedKey)).toBe(saved);
    } finally {
      page.dispose();
      syncCodexHomeScopeFromClient(null);
    }
    expect(usageViewStorageKey()).toBeNull();
  });

  it("keeps early usage filters across navigation and saves them even while away", async () => {
    vi.stubGlobal("__CODEXHOST_CODEX_HOME_SCOPE__", "unknown");
    const queries: unknown[] = [];
    const request: RendererUsageStatisticsRequest = async (method, params) => {
      if (method === "codexhost/harness/plugins/list") return { plugins: [] };
      queries.push(params);
      return makeResult();
    };
    let page = mountPage(request);
    page.content.querySelector<HTMLButtonElement>('[data-focus-key="range:7d"]')!.click();
    page.dispose();
    page = mountPage(request);
    try {
      await flushMicrotasks();
      expect(queries.at(-1)).toMatchObject({ range: "7d" });
      page.content.querySelector<HTMLButtonElement>('[data-focus-key="range:90d"]')!.click();
    } finally {
      page.dispose();
    }
    const isolated = "b".repeat(32);
    const key = usageViewStorageKey(isolated)!;
    expect(window.localStorage.getItem(key)).toBeNull();
    const saved = { range: "today", project: "/isolated", measure: "tokens" };
    window.localStorage.setItem(key, JSON.stringify(saved));
    publishCodexHomeScope(isolated);
    expect(JSON.parse(window.localStorage.getItem(key)!)).toMatchObject({ ...saved, range: "90d" });
    expect(window.localStorage.getItem(usageViewStorageKey("shared")!)).toBeNull();
  });

  it("keeps local filters out of a restored remote view while applying early range edits", async () => {
    vi.stubGlobal("__CODEXHOST_CODEX_HOME_SCOPE__", "unknown");
    const isolated = "a".repeat(32);
    const key = usageViewStorageKey(isolated)!;
    const saved = {
      hostId: "remote-peer:studio",
      harness: "codex",
      model: "m",
      project: "/studio",
    };
    window.localStorage.setItem(key, JSON.stringify(saved));
    const queries: unknown[] = [];
    const page = mountPage(
      async (method, params, hostId) => {
        if (method === "codexhost/harness/plugins/list") return { plugins: [] };
        queries.push({ hostId, ...(params as UsageStatisticsParams) });
        return makeResult();
      },
      async () => [{ hostId: saved.hostId, label: "Studio" }],
    );
    try {
      await flushMicrotasks();
      page.content.querySelector<HTMLButtonElement>('[data-focus-key="range:7d"]')!.click();
      await flushMicrotasks();
      page.content
        .querySelector<HTMLElement>('[data-focus-key="project:row:/workspace/alpha"]')!
        .click();
      await flushMicrotasks();
      expect(queries.at(-1)).toMatchObject({ hostId: "local", project: "/workspace/alpha" });
      publishCodexHomeScope(isolated);
      await flushMicrotasks();
      expect(queries.at(-1)).toMatchObject({ ...saved, range: "7d" });
      expect(JSON.parse(window.localStorage.getItem(key)!)).toMatchObject({
        ...saved,
        range: "7d",
      });
    } finally {
      page.dispose();
    }
  });

  it.each([false, true])(
    "waits for scope before restoring filters and respects early edits (%s)",
    async (edited) => {
      const isolated = "0123456789abcdef0123456789abcdef";
      const sharedKey = usageViewStorageKey("shared")!;
      const isolatedKey = usageViewStorageKey(isolated)!;
      const shared = JSON.stringify({ range: "today", project: "/shared" });
      window.localStorage.setItem(sharedKey, shared);
      window.localStorage.setItem(
        isolatedKey,
        JSON.stringify({ range: "90d", project: "/isolated" }),
      );
      vi.stubGlobal("__CODEXHOST_CODEX_HOME_SCOPE__", "unknown");
      const queries: unknown[] = [];
      const page = mountPage(async (method, params) => {
        if (method === "codexhost/harness/plugins/list") return { plugins: [] };
        queries.push(params);
        return makeResult();
      });
      try {
        await flushMicrotasks();
        expect(queries[0]).toMatchObject({ range: "30d" });
        expect(queries[0]).not.toHaveProperty("project");
        if (edited)
          page.content.querySelector<HTMLButtonElement>('[data-focus-key="range:7d"]')!.click();
        expect(window.localStorage.getItem(sharedKey)).toBe(shared);
        publishCodexHomeScope(isolated);
        await flushMicrotasks();
        expect(queries.at(-1)).toMatchObject({
          range: edited ? "7d" : "90d",
          project: "/isolated",
        });
        expect(JSON.parse(window.localStorage.getItem(isolatedKey)!)).toMatchObject({
          range: edited ? "7d" : "90d",
          project: "/isolated",
        });
        expect(window.localStorage.getItem(sharedKey)).toBe(shared);
      } finally {
        page.dispose();
      }
    },
  );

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
      const sessionsTableNode = content
        .querySelector('[data-focus-key="sessions:copy:claude-code:sess-1"]')!
        .closest("table")!;

      // 1. Switching breakdown tab to Harness and sorting updates ONLY the breakdown ledger;
      // summary tiles, trend SVG & sessions table stay untouched.
      content.querySelector<HTMLButtonElement>('[data-breakdown-tab="harness"]')!.click();
      const harnessSortBtn = content.querySelector<HTMLButtonElement>(
        '[data-focus-key="harness:sort:name"]',
      )!;
      harnessSortBtn.click();
      expect(content.querySelector(".console-usage-tiles")).toBe(summaryNode);
      expect(content.querySelector("svg.console-usage-chart")).toBe(trendSvgNode);
      expect(
        content
          .querySelector('[data-focus-key="sessions:copy:claude-code:sess-1"]')
          ?.closest("table"),
      ).toBe(sessionsTableNode);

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

      // 3. Project tab initially renders 10 rows and expands incrementally by 50 without rebuilding trend SVG.
      content.querySelector<HTMLButtonElement>('[data-breakdown-tab="project"]')!.click();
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
      const receiptBtn = content.querySelector<HTMLButtonElement>(
        '[data-usage-receipt-trigger="period"]',
      )!;
      // Local renders immediately, flaky transport AbortError enters error notice immediately (not stuck pending).
      expect(content.querySelector('[data-tile="cost"] strong')?.textContent).toBe("$4.00");
      expect(content.querySelector(".console-usage-notices")?.textContent).toContain("Flaky Box");
      expect(content.querySelector(".console-usage-notices")?.textContent).toContain(
        "Loading Hung Box",
      );
      expect(receiptBtn.disabled).toBe(true);

      // Advance past 20s per-host read timeout: Hung Box transitions to timeout error, receipt unlocks.
      await vi.advanceTimersByTimeAsync(20_000);
      expect(content.querySelector('[data-tile="cost"] strong')?.textContent).toBe("$4.00");
      expect(content.querySelector(".console-usage-notices")?.textContent).toContain("Hung Box");
      expect(content.querySelector(".console-usage-notices")?.textContent).toContain("20s");
      expect(receiptBtn.disabled).toBe(false);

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

  it("blocks period receipt while reading.complete is false and unlocks once reading completes", async () => {
    vi.useFakeTimers();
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
      const receiptBtn = content.querySelector<HTMLButtonElement>(
        '[data-usage-receipt-trigger="period"]',
      )!;
      const dialog = content.querySelector<HTMLDialogElement>("dialog.console-receipt-dialog")!;
      expect(receiptBtn.disabled).toBe(true);
      receiptBtn.disabled = false;
      receiptBtn.click();
      expect(dialog.hasAttribute("open")).toBe(false);

      // A completed refresh should unlock the receipt without waiting for the next two-second tick.
      await vi.advanceTimersByTimeAsync(150);
      expect(receiptBtn.disabled).toBe(false);
      receiptBtn.click();
      expect(dialog.hasAttribute("open")).toBe(true);
    } finally {
      dispose();
    }
  });

  it("blocks period receipt while a new filter query has not published its current generation", async () => {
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
      const receiptBtn = content.querySelector<HTMLButtonElement>(
        '[data-usage-receipt-trigger="period"]',
      )!;
      const dialog = content.querySelector<HTMLDialogElement>("dialog.console-receipt-dialog")!;
      expect(receiptBtn.disabled).toBe(true);

      replies[0]!.resolve(makeResult({ range: "30d", totals: totals(1, 2.0) }));
      await flushMicrotasks();
      expect(receiptBtn.disabled).toBe(false);

      // Switch to 7d: previous 30d data stays dimmed, but period receipt is disabled & blocked.
      content.querySelector<HTMLButtonElement>('[data-focus-key="range:7d"]')!.click();
      await flushMicrotasks();
      expect(receiptBtn.disabled).toBe(true);
      receiptBtn.disabled = false;
      receiptBtn.click();
      expect(dialog.hasAttribute("open")).toBe(false);

      // Once 7d resolves, period receipt unlocks and opens the current generation.
      replies[1]!.resolve(makeResult({ range: "7d", totals: totals(1, 9.0) }));
      await flushMicrotasks();
      expect(receiptBtn.disabled).toBe(false);
      receiptBtn.click();
      expect(dialog.hasAttribute("open")).toBe(true);
    } finally {
      dispose();
    }
  });

  it("closes only the receipt dialog on Escape without closing an outer settings modal listener", async () => {
    const outerEscape = vi.fn();
    // Simulate Web SettingsRoot/useModalLayer, which registers a bubble listener before the page mounts.
    document.addEventListener("keydown", outerEscape);
    const request: RendererUsageStatisticsRequest = async (method) => {
      if (method === "codexhost/harness/plugins/list") return { plugins: [] };
      return makeResult({ totals: totals(2, 4) });
    };

    const { content, dispose } = mountPage(request);
    try {
      await flushMicrotasks();
      const receiptBtn = content.querySelector<HTMLButtonElement>(
        '[data-usage-receipt-trigger="period"]',
      )!;
      const dialog = content.querySelector<HTMLDialogElement>("dialog.console-receipt-dialog")!;
      receiptBtn.click();
      expect(dialog.hasAttribute("open")).toBe(true);

      const firstEscape = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
        composed: true,
      });
      dialog.dispatchEvent(firstEscape);
      expect(firstEscape.defaultPrevented).toBe(true);
      expect(dialog.hasAttribute("open")).toBe(false);
      expect(outerEscape).not.toHaveBeenCalled();

      // Once the receipt is closed, a subsequent Escape reaches the outer settings modal.
      const secondEscape = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
        composed: true,
      });
      dialog.dispatchEvent(secondEscape);
      expect(outerEscape).toHaveBeenCalledTimes(1);
    } finally {
      document.removeEventListener("keydown", outerEscape);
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

      const readHarnessOptionLabels = () =>
        [
          ...content.querySelectorAll<HTMLButtonElement>(
            '[data-segmented-key="harness"] .console-usage-segment',
          ),
        ].map((item) => item.textContent?.trim() ?? "");

      // Newer forced read resolves first with "Claude Fresh", older initial read resolves later with "Claude Stale".
      pluginReplies[1]!.resolve({
        plugins: [{ id: "claude-code", name: "Claude Fresh", version: "1.0.0" }],
      });
      await flushMicrotasks();
      expect(readHarnessOptionLabels()).toContain("Claude Fresh");

      pluginReplies[0]!.resolve({
        plugins: [{ id: "claude-code", name: "Claude Stale", version: "1.0.0" }],
      });
      await flushMicrotasks();
      expect(readHarnessOptionLabels()).toContain("Claude Fresh");
      expect(readHarnessOptionLabels()).not.toContain("Claude Stale");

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
      expect(readHarnessOptionLabels()).toContain("Remote Claude");

      hostBtn.click();
      const backOptions = [
        ...content.querySelectorAll<HTMLLIElement>('.console-usage-toolbar li[role="option"]'),
      ];
      backOptions.find((item) => item.textContent?.includes("This machine"))!.click();
      await flushMicrotasks();
      expect(readHarnessOptionLabels()).toContain("Claude Fresh");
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
      const readHarnessOptionLabels = () =>
        [
          ...content.querySelectorAll<HTMLButtonElement>(
            '[data-segmented-key="harness"] .console-usage-segment',
          ),
        ].map((item) => item.textContent?.trim() ?? "");
      await flushMicrotasks();
      expect(readHarnessOptionLabels()).toContain("Claude Code");

      // Manual refresh forces readHostPlugins(hostId, true); failure must keep cached "Claude Code".
      content.querySelector<HTMLButtonElement>(".console-usage-icon-button")!.click();
      await flushMicrotasks();
      expect(pluginCalls).toBe(2);
      expect(readHarnessOptionLabels()).toContain("Claude Code");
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

describe("usage statistics run receipt", () => {
  beforeEach(() => {
    window.localStorage.clear();
    clearUsageStatisticsSwrCache(document);
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });
    if (typeof HTMLDialogElement !== "undefined" && !HTMLDialogElement.prototype.close) {
      HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
        this.removeAttribute("open");
      });
    }
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.innerHTML = "";
    window.localStorage.clear();
    clearUsageStatisticsSwrCache(document);
  });

  it("opens the TUFFUI thermal period receipt without CSV/timezone/filler subtitle, caps default rows at 6, renders barcode & GitHub link, and exports/copies PNG", async () => {
    const clipboardWrite = vi.fn(async (items: FakeClipboardItem[]) => {
      const png = items[0]?.items["image/png"];
      if (png) await png;
    });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { write: clipboardWrite },
    });
    class FakeClipboardItem {
      constructor(readonly items: Record<string, Blob | Promise<Blob>>) {}
    }
    vi.stubGlobal("ClipboardItem", FakeClipboardItem);

    const createObjectUrl = vi.fn(() => "blob:receipt-png");
    const revokeObjectUrl = vi.fn();
    vi.stubGlobal("URL", {
      ...URL,
      createObjectURL: createObjectUrl,
      revokeObjectURL: revokeObjectUrl,
    });
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((callback) => {
      callback(new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" }));
    });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);

    const richTotals = {
      ...emptyTotals(),
      requests: 12,
      inputTokens: 120_000,
      cachedInputTokens: 80_000,
      cacheWriteInputTokens: 10_000,
      cacheKnownInputTokens: 120_000,
      cacheHitCachedInputTokens: 80_000,
      cacheHitInputTokens: 120_000,
      outputTokens: 15_000,
      reasoningOutputTokens: 4_000,
      costUsd: 2.34,
      unpricedRequests: 2,
      unmeteredRequests: 0,
    };

    const extraModels = Array.from({ length: 8 }, (_, idx) => ({
      model: `model-${idx + 1}`,
      harnessPricedRequests: 0,
      ...emptyTotals(),
      requests: idx + 1,
      inputTokens: 40_000,
      cachedInputTokens: 20_000,
      cacheKnownInputTokens: 40_000,
      cacheHitCachedInputTokens: 20_000,
      cacheHitInputTokens: 40_000,
      outputTokens: 5_000,
      costUsd: Number((1.0 - idx * 0.1).toFixed(2)),
      unpricedRequests: idx === 7 ? 2 : 0,
    }));

    const request = vi.fn<RendererUsageStatisticsRequest>((method) => {
      if (method === "codexhost/harness/plugins/list") {
        return Promise.resolve({
          plugins: [
            { id: "claude-code", name: "Claude Code", version: "1.0.0" },
            { id: "codex-usage", name: "Codex", version: "1.0.0" },
          ],
        });
      }
      return Promise.resolve(
        makeResult({
          totals: richTotals,
          credits: [
            {
              harness: "codex-usage",
              model: "model-8",
              credits: 303.821164,
              reportedRequests: 2,
              requests: 2,
            },
          ],
          byHarness: [
            {
              harness: "claude-code",
              ...richTotals,
              requests: 8,
              costUsd: 1.84,
              unpricedRequests: 0,
            },
            {
              harness: "codex-usage",
              ...emptyTotals(),
              requests: 4,
              inputTokens: 20_000,
              outputTokens: 5_000,
              costUsd: 0.5,
              unpricedRequests: 2,
            },
          ],
          byModel: extraModels,
        }),
      );
    });

    const { content, dispose } = mountPage(request);
    try {
      await flushMicrotasks();

      // Export CSV button & timezone pill are removed.
      expect(content.querySelector(".console-usage-toolbar")?.textContent).not.toContain(
        "Export CSV",
      );
      expect(content.querySelector(".console-usage-zone")).toBeNull();

      const trigger = content.querySelector<HTMLButtonElement>(
        '[data-usage-receipt-trigger="period"]',
      );
      expect(trigger).not.toBeNull();
      expect(trigger?.disabled).toBe(false);

      trigger?.click();
      const dialog = content.querySelector<HTMLDialogElement>("dialog.console-receipt-dialog");
      expect(dialog?.hasAttribute("open")).toBe(true);
      expect(dialog?.querySelector('[data-receipt-kind="period"]')).not.toBeNull();

      // Unfiltered receipt omits filler subtitle & timezone; renders zigzag tear, TOTAL pill, barcode, GitHub link.
      expect(dialog?.querySelector(".console-receipt__subtitle")).toBeNull();
      expect(dialog?.querySelector(".console-receipt__timestamp")?.textContent).toBe(
        "2026-11-16 – 2026-12-15",
      );
      expect(dialog?.querySelector("svg.console-receipt__tear")).not.toBeNull();
      expect(dialog?.querySelector(".console-receipt__total-pill")).not.toBeNull();
      expect(dialog?.querySelector("svg.console-receipt__barcode-svg")).not.toBeNull();
      expect(dialog?.querySelector(".console-receipt__barcode-code")?.textContent).toBe(
        "ch-20261116-20261215",
      );
      const ghLink = dialog?.querySelector<HTMLAnchorElement>("a.console-receipt__github");
      expect(ghLink?.href).toBe("https://github.com/BytePioneer-AI/codex-host");
      expect(ghLink?.textContent).toContain("github.com/BytePioneer-AI/codex-host");

      // Default caps at 5 items + 1 "Other 3 items" row; two-column name/amount without ×count.
      const items = dialog?.querySelectorAll(".console-receipt__item") ?? [];
      expect(items).toHaveLength(6);
      expect(items[5]?.textContent).toContain("Other 3 items");
      expect(dialog?.querySelector(".console-receipt__item-qty")).toBeNull();
      expect(items[0]?.querySelector(".console-receipt__item-main")?.textContent).not.toContain(
        "×",
      );
      const firstDetail = items[0]?.querySelector(".console-receipt__item-detail")?.textContent;
      expect(firstDetail).toBe("20K in · 5K out");
      expect(firstDetail).not.toContain("cache");
      expect(firstDetail).not.toContain("unpriced");
      expect(firstDetail).not.toContain("credits");

      // Summary stays restrained and bottom footnotes are completely omitted.
      expect(dialog?.querySelector(".console-receipt__footnote")).toBeNull();
      const text = dialog?.textContent ?? "";
      expect(text).toContain("TOKEN USAGE RECEIPT");
      expect(text).toContain("$2.34");
      expect(text).toContain("30,000");
      expect(text).toContain("80,000");
      expect(text).toContain("66.7%");
      expect(text).not.toContain("Excludes 2 unpriced requests.");
      expect(text).not.toContain("Native credits");

      // Expanding shows all 8 items inside .console-receipt__items without removing barcode or tear.
      dialog?.querySelector<HTMLButtonElement>('[data-receipt-expand="true"]')?.click();
      expect(dialog?.querySelectorAll(".console-receipt__item")).toHaveLength(8);
      expect(dialog?.querySelector("svg.console-receipt__tear")).not.toBeNull();
      expect(dialog?.querySelector("svg.console-receipt__barcode-svg")).not.toBeNull();

      // Switching to By Harness shows resolved plugin names.
      dialog?.querySelector<HTMLButtonElement>('[data-receipt-mode="harness"]')?.click();
      expect(dialog?.textContent).toContain("Claude Code");
      expect(dialog?.textContent).toContain("Codex");

      // Save image triggers PNG download; Copy image writes image/png to clipboard; Copy text is gone.
      expect(dialog?.querySelector('[data-receipt-copy="true"]')).toBeNull();
      dialog?.querySelector<HTMLButtonElement>('[data-receipt-save="true"]')?.click();
      await flushMicrotasks();
      expect(createObjectUrl).toHaveBeenCalledTimes(1);

      dialog?.querySelector<HTMLButtonElement>('[data-receipt-copy-image="true"]')?.click();
      // Clipboard write must start synchronously inside the click gesture with a PNG Blob Promise.
      expect(clipboardWrite).toHaveBeenCalledTimes(1);
      const writtenItem = clipboardWrite.mock.calls[0]?.[0]?.[0];
      expect(writtenItem?.items["image/png"]).toBeInstanceOf(Promise);
      await flushMicrotasks();

      // Escape closes the dialog.
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(dialog?.hasAttribute("open")).toBe(false);

      // Reopen and close by clicking the backdrop (dialog itself).
      trigger?.click();
      expect(dialog?.hasAttribute("open")).toBe(true);
      dialog?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      expect(dialog?.hasAttribute("open")).toBe(false);
    } finally {
      vi.unstubAllGlobals();
      dispose();
    }
  });

  it("renders filtered receipt subtitle when scoped, builds deterministic barcode, and draws 2x canvas in light and dark themes", () => {
    const data = makeResult({
      filters: {
        harness: "claude-code",
        model: null,
        unknownModel: false,
        project: "/workspace/alpha",
        unknownProject: false,
        date: null,
      },
    });
    const receipt = buildPeriodRunReceipt({
      result: data,
      messages: consoleMessages("zh-CN").usageStatistics,
      locale: "zh-CN",
      timeZone: "Asia/Shanghai",
      harnessName: () => "Claude Code",
      modelName: (key) => key,
      projectName: () => "alpha",
      creditsIndex: indexUsageCredits(data.credits),
    });

    expect(receipt.subtitle).toBe("Claude Code · alpha");
    expect(receipt.timestamp).toBe("2026-11-16 – 2026-12-15");
    expect(receipt.timestamp).not.toContain("Asia/Shanghai");
    expect(receiptFileName(receipt)).toBe("codexhost-usage-receipt-2026-12-15.png");
    expect(buildReceiptBarcode(receipt.barcodeValue)).toEqual(
      buildReceiptBarcode(receipt.barcodeValue),
    );

    const lightCanvas = renderRunReceiptToCanvas({ receipt, theme: "light", scale: 2, document });
    const darkCanvas = renderRunReceiptToCanvas({ receipt, theme: "dark", scale: 2, document });
    expect(lightCanvas.width).toBe((360 + 28 * 2) * 2);
    expect(lightCanvas.height).toBeGreaterThan(0);
    expect(darkCanvas.width).toBe(lightCanvas.width);
  });

  it("keeps all Harness credit lines and source labels for a shared unpriced model", () => {
    const sharedTotals = {
      ...emptyTotals(),
      requests: 3,
      inputTokens: 10_000,
      outputTokens: 1_000,
      unpricedRequests: 3,
    };
    const multiData = makeResult({
      totals: sharedTotals,
      byModel: [
        { model: "shared-auto", harnessPricedRequests: 0, ...sharedTotals },
        { model: "solo-auto", harnessPricedRequests: 0, ...sharedTotals },
      ],
      credits: [
        {
          harness: "workbuddy",
          model: "shared-auto",
          credits: 14.81,
          reportedRequests: 2,
          requests: 2,
        },
        {
          harness: "codebuddy",
          model: "shared-auto",
          credits: 2,
          reportedRequests: 1,
          requests: 1,
        },
        {
          harness: "workbuddy",
          model: "solo-auto",
          credits: 5.5,
          reportedRequests: 1,
          requests: 1,
        },
      ],
    });
    const receipt = buildPeriodRunReceipt({
      result: multiData,
      messages: consoleMessages("en").usageStatistics,
      locale: "en",
      timeZone: "UTC",
      harnessName: (id) => (id === "workbuddy" ? "WorkBuddy" : "CodeBuddy"),
      modelName: (key) => key,
      projectName: (key) => key,
      creditsIndex: indexUsageCredits(multiData.credits),
    });

    expect(receipt.items[0]).toMatchObject({
      label: "shared-auto",
      amount: "WorkBuddy 14.81 credits",
      extraAmounts: ["CodeBuddy 2 credits"],
      muted: false,
    });
    expect(receipt.items[1]).toMatchObject({
      label: "solo-auto",
      amount: "WorkBuddy 5.5 credits",
      muted: false,
    });
    expect(receipt.items[1]?.extraAmounts).toBeUndefined();
  });

  it("opens single-session receipts with real token breakdown and honest unpriced state", async () => {
    const request = vi.fn<RendererUsageStatisticsRequest>((method) => {
      if (method === "codexhost/harness/plugins/list") {
        return Promise.resolve({
          plugins: [
            { id: "claude-code", name: "Claude Code", version: "1.0.0" },
            { id: "codex-usage", name: "Codex", version: "1.0.0" },
          ],
        });
      }
      return Promise.resolve(
        makeResult({
          sessions: [
            {
              harness: "claude-code",
              sessionId: "sess-priced-1",
              project: "/workspace/alpha",
              title: "Refactor receipt modal",
              models: ["claude-sonnet-4"],
              firstAtMs: 1_700_000_000_000,
              lastAtMs: 1_700_000_252_000,
              requests: 6,
              inputTokens: 50_000,
              cachedInputTokens: 32_000,
              cacheWriteInputTokens: 6_000,
              cacheKnownInputTokens: 50_000,
              cacheHitCachedInputTokens: 32_000,
              cacheHitInputTokens: 50_000,
              outputTokens: 4_200,
              reasoningOutputTokens: 1_100,
              costUsd: 0.412,
              unpricedRequests: 0,
              unmeteredRequests: 0,
            },
            {
              harness: "codex-usage",
              sessionId: "sess-unpriced-2",
              project: "/workspace/beta",
              title: "Custom model run",
              models: ["local-custom-llm"],
              firstAtMs: 1_700_000_000_000,
              lastAtMs: 1_700_000_060_000,
              requests: 3,
              inputTokens: 9_000,
              cachedInputTokens: 0,
              cacheWriteInputTokens: 0,
              cacheKnownInputTokens: 0,
              cacheHitCachedInputTokens: 0,
              cacheHitInputTokens: 0,
              outputTokens: 1_500,
              reasoningOutputTokens: 0,
              costUsd: 0,
              unpricedRequests: 3,
              unmeteredRequests: 0,
            },
          ],
          recentSessions: [],
        }),
      );
    });

    const { content, dispose } = mountPage(request);
    try {
      await flushMicrotasks();
      const pricedTrigger = content.querySelector<HTMLButtonElement>(
        '[data-session-receipt="claude-code:sess-priced-1"]',
      );
      expect(pricedTrigger).not.toBeNull();
      pricedTrigger?.click();

      const dialog = content.querySelector<HTMLDialogElement>("dialog.console-receipt-dialog");
      expect(dialog?.hasAttribute("open")).toBe(true);
      expect(dialog?.querySelector('[data-receipt-kind="session"]')).not.toBeNull();

      const pricedText = dialog?.textContent ?? "";
      expect(pricedText).toContain("AGENT RUN RECEIPT");
      expect(pricedText).toContain("Refactor receipt modal");
      expect(pricedText).toContain("Claude Code");
      expect(pricedText).toContain("12,000"); // 50,000 - 32,000 - 6,000 non-cached input
      expect(pricedText).toContain("32,000"); // cache read
      expect(pricedText).toContain("6,000"); // cache write
      expect(pricedText).toContain("4,200"); // output
      expect(pricedText).toContain("1,100"); // thinking inside output
      expect(pricedText).toContain("64%"); // cache hit
      expect(pricedText).toContain("$0.412");
      expect(pricedText).toContain("sess-priced-1");

      // Close and open the unpriced session: must show "—" instead of $0.00 and omit redundant footnotes.
      dialog?.querySelector<HTMLButtonElement>('[data-receipt-close="true"]')?.click();
      expect(dialog?.hasAttribute("open")).toBe(false);

      const unpricedTrigger = content.querySelector<HTMLButtonElement>(
        '[data-session-receipt="codex-usage:sess-unpriced-2"]',
      );
      unpricedTrigger?.click();

      const totalVal = dialog?.querySelector(".console-receipt__total-value")?.textContent;
      expect(totalVal).toBe("—");
      expect(dialog?.querySelector(".console-receipt__footnote")).toBeNull();
      expect(dialog?.textContent).not.toContain("$0.00");
    } finally {
      dispose();
    }
  });
});

describe("usage statistics 4-zone ledger overhaul", () => {
  beforeEach(() => {
    window.localStorage.clear();
    clearUsageStatisticsSwrCache(document);
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });
    if (typeof HTMLDialogElement !== "undefined" && !HTMLDialogElement.prototype.close) {
      HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
        this.removeAttribute("open");
      });
    }
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.innerHTML = "";
    window.localStorage.clear();
    clearUsageStatisticsSwrCache(document);
  });

  it("renders AffectUI Clean unified Hero Card, 1-row filter bar with removable chips, tabbed Breakdown with tfoot totals, DeliveryHeatmap, and merged Sessions tabs", async () => {
    const today = new Date();
    const todayIso = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
    const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
    const yesterdayIso = `${yesterday.getFullYear()}-${String(yesterday.getMonth() + 1).padStart(2, "0")}-${String(yesterday.getDate()).padStart(2, "0")}`;

    const richTotals = {
      ...emptyTotals(),
      requests: 10,
      inputTokens: 100_000,
      cachedInputTokens: 60_000,
      cacheWriteInputTokens: 10_000,
      cacheKnownInputTokens: 100_000,
      cacheHitCachedInputTokens: 60_000,
      cacheHitInputTokens: 100_000,
      outputTokens: 20_000,
      costUsd: 5.25,
    };

    const request = vi.fn<RendererUsageStatisticsRequest>((method, params) => {
      if (method === "codexhost/harness/plugins/list") {
        return Promise.resolve({
          plugins: [
            { id: "claude-code", name: "Claude Code", version: "1.0.0" },
            { id: "codex-usage", name: "Codex", version: "1.0.0" },
          ],
        });
      }
      const typed = params as UsageStatisticsParams;
      if (typed.range === "today") {
        return Promise.resolve(
          makeResult({
            range: "today",
            from: todayIso,
            to: todayIso,
            totals: totals(2, 1.25, 200),
            daily: [{ date: todayIso, harness: "claude-code", ...totals(2, 1.25, 200) }],
            hourly: [{ weekday: today.getDay(), hour: 14, ...totals(2, 1.25, 200) }],
          }),
        );
      }
      return Promise.resolve(
        makeResult({
          range: "7d",
          from: yesterdayIso,
          to: todayIso,
          filters: {
            harness: typed.harness ?? null,
            model: typed.model ?? null,
            unknownModel: typed.model === null,
            project: typed.project ?? null,
            unknownProject: typed.project === null,
            date: typed.date ?? null,
          },
          totals: richTotals,
          daily: [
            { date: yesterdayIso, harness: "claude-code", ...totals(4, 2.0, 8_000) },
            { date: todayIso, harness: "claude-code", ...totals(4, 2.25, 8_000) },
            { date: todayIso, harness: "codex-usage", ...totals(2, 1.0, 4_000) },
          ],
          hourly: [
            { weekday: 1, hour: 10, ...totals(4, 2.0, 8_000) },
            { weekday: 3, hour: 15, ...totals(6, 3.25, 12_000) },
          ],
          byModel: [
            { model: "claude-sonnet-4", harnessPricedRequests: 0, ...totals(6, 4.25, 16_000) },
            {
              model: "custom-unpriced",
              harnessPricedRequests: 0,
              ...totals(4, 0, 4_000),
              unpricedRequests: 4,
            },
          ],
          byHarness: [
            { harness: "claude-code", ...totals(8, 4.25, 16_000) },
            { harness: "codex-usage", ...totals(2, 1.0, 4_000) },
          ],
          byProject: [
            { project: "/workspace/alpha", ...totals(7, 3.75, 14_000) },
            { project: "/workspace/beta", ...totals(3, 1.5, 6_000) },
          ],
        }),
      );
    });

    const { content, dispose } = mountPage(request);
    try {
      await flushMicrotasks();

      // Filter bar: range segmented control + Model/Project ComboBoxes + expanded Harness segmented row; chips hidden when idle.
      expect(content.querySelector('[data-filter-combo="harness"]')).toBeNull();
      expect(
        content.querySelector('[data-segmented-key="range"] .console-usage-segmented__thumb'),
      ).not.toBeNull();
      expect(
        content.querySelector('[data-segmented-key="harness"] .console-usage-segmented__thumb'),
      ).not.toBeNull();
      expect(content.querySelector('[data-filter-combo="model"]')).not.toBeNull();
      expect(content.querySelector('[data-filter-combo="project"]')).not.toBeNull();
      expect(content.querySelector<HTMLElement>(".console-usage-chips")?.hidden).toBe(true);

      // Unified Hero Card: 3-column hairline KPI strip + embedded trend chart; no sparkline / RGB bar / green meter.
      const hero = content.querySelector('[data-usage-zone="hero"]')!;
      expect(hero).not.toBeNull();
      expect(hero.querySelector('[data-tile="cost"] svg.console-usage-sparkline')).toBeNull();
      expect(hero.querySelector('[data-tile="cost"]')?.textContent).toContain("10 requests");
      expect(hero.querySelectorAll('[data-tile="tokens"] .console-usage-segbar__seg')).toHaveLength(
        0,
      );
      const tokensValue = hero.querySelector<HTMLElement>('[data-tile="tokens"] strong')!;
      expect(tokensValue.textContent).toBe("120K");
      expect(tokensValue.title).toBe("120,000");
      expect(hero.querySelector('[data-tile="cache"] strong')?.textContent).toBe("60%");
      expect(hero.querySelector('[data-tile="cache"] .console-usage-meter__fill')).toBeNull();

      // Embedded trend chart: Today's bar renders solid (no diagonal hatch) & bottom Harness legend displays totals.
      expect(hero.querySelector('[data-usage-zone="trend"] g[data-today="true"]')).not.toBeNull();
      expect(hero.querySelector('[data-usage-zone="trend"] defs pattern')).toBeNull();
      const legendItems = hero.querySelectorAll(
        '[data-usage-zone="trend"] .console-usage-legend__item',
      );
      expect(legendItems.length).toBe(2);
      expect(legendItems[0]?.textContent).toContain("Claude Code");
      expect(legendItems[0]?.textContent).toContain("$4.25");

      // Selecting Harness from the expanded segmented row reveals removable filter chips and clears cleanly.
      const claudeHarnessBtn = content.querySelector<HTMLButtonElement>(
        '[data-focus-key="harness:claude-code"]',
      )!;
      expect(claudeHarnessBtn).not.toBeNull();
      claudeHarnessBtn.click();
      await flushMicrotasks();
      expect(content.querySelector<HTMLElement>(".console-usage-chips")?.hidden).toBe(false);
      expect(content.querySelector('[data-active-chip="harness"]')?.textContent).toContain(
        "Claude Code",
      );
      content.querySelector<HTMLButtonElement>('[data-active-chip="harness"]')!.click();
      await flushMicrotasks();
      expect(content.querySelector<HTMLElement>(".console-usage-chips")?.hidden).toBe(true);

      // Breakdown single-layer card: underline tabs with counts + clean tfoot totals row.
      const breakdown = () => content.querySelector('[data-usage-zone="breakdown"]')!;
      expect(
        breakdown().querySelector('[data-breakdown-tab="model"]')?.getAttribute("aria-selected"),
      ).toBe("true");
      expect(
        breakdown().querySelector('[data-breakdown-tab="model"] .console-usage-tab__count')
          ?.textContent,
      ).toBe("2");
      expect(breakdown().querySelector('[data-focus-key="model:unpriced"]')).not.toBeNull();
      const tfoot = breakdown().querySelector("table tfoot")!;
      expect(tfoot).not.toBeNull();
      expect(tfoot.textContent).toContain("Total");
      expect(tfoot.textContent).toContain("10");
      expect(tfoot.textContent).toContain("60%");
      expect(tfoot.textContent).toContain("$5.25");

      // Switching tabs keeps single Breakdown card and switches dimensions cleanly.
      breakdown().querySelector<HTMLButtonElement>('[data-breakdown-tab="harness"]')!.click();
      expect(
        breakdown().querySelector('[data-breakdown-tab="harness"]')?.getAttribute("aria-selected"),
      ).toBe("true");
      expect(breakdown().querySelector('[data-focus-key="harness:sort:name"]')).not.toBeNull();
      expect(breakdown().querySelector("table tfoot")?.textContent).toContain("$5.25");

      breakdown().querySelector<HTMLButtonElement>('[data-breakdown-tab="project"]')!.click();
      expect(breakdown().querySelector('[data-focus-key="project:sort:name"]')).not.toBeNull();
      expect(breakdown().querySelector("table tfoot")?.textContent).toContain("$5.25");

      // DeliveryHeatmap renders 24 dot-matrix summary cols, 7x24 slot cells, and 7 weekday rails.
      const hourly = content.querySelector('[data-usage-zone="hourly"]')!;
      expect(hourly.querySelectorAll(".console-usage-heatmap__dotcol")).toHaveLength(24);
      expect(hourly.querySelectorAll(".console-usage-heatmap__cell")).toHaveLength(7 * 24);
      expect(hourly.querySelectorAll(".console-usage-heatmap__rail")).toHaveLength(7);

      // Keyboard navigation highlights the vertical guide column and reveals the tooltip.
      const heatmapGrid = hourly.querySelector<HTMLElement>(".console-usage-heatmap")!;
      heatmapGrid.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      expect(hourly.querySelectorAll(".is-col-active").length).toBeGreaterThan(0);
      expect(hourly.querySelector<HTMLElement>(".console-usage-tooltip")?.hidden).toBe(false);
      heatmapGrid.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(hourly.querySelectorAll(".is-col-active")).toHaveLength(0);

      // Merged Sessions card switches between Top and Latest tabs preserving Receipt trigger.
      const sessions = () => content.querySelector('[data-usage-zone="sessions"]')!;
      expect(
        sessions().querySelector('[data-sessions-tab="sessions"]')?.getAttribute("aria-selected"),
      ).toBe("true");
      expect(
        sessions().querySelector('[data-session-receipt="claude-code:sess-1"]'),
      ).not.toBeNull();

      sessions().querySelector<HTMLButtonElement>('[data-sessions-tab="recent"]')!.click();
      expect(
        sessions().querySelector('[data-sessions-tab="recent"]')?.getAttribute("aria-selected"),
      ).toBe("true");
      expect(sessions().querySelector('[data-session-receipt="codex:sess-2"]')).not.toBeNull();
      expect(sessions().querySelector('[data-session-receipt="claude-code:sess-1"]')).toBeNull();

      // Single-day range hides trend inside Hero Card and switches DeliveryHeatmap to 24h bars.
      content.querySelector<HTMLButtonElement>('[data-focus-key="range:today"]')!.click();
      await flushMicrotasks();
      expect(content.querySelector('[data-usage-zone="trend"]')).toBeNull();
      expect(content.querySelectorAll(".console-usage-hours__column")).toHaveLength(24);
    } finally {
      dispose();
    }
  });

  it("disconnects previous ResizeObservers when sliding tab panels re-render or harnessSlot is replaced or cleared", async () => {
    const observers: Array<{
      elements: Element[];
      disconnect: ReturnType<typeof vi.fn>;
    }> = [];
    const OriginalResizeObserver = window.ResizeObserver;
    class TrackingResizeObserver {
      elements: Element[] = [];
      disconnect = vi.fn();
      observe(el: Element) {
        this.elements.push(el);
      }
      unobserve() {}
    }
    window.ResizeObserver = class {
      private inner = new TrackingResizeObserver();
      constructor() {
        observers.push(this.inner);
      }
      observe(el: Element) {
        this.inner.observe(el);
      }
      unobserve() {
        this.inner.unobserve();
      }
      disconnect() {
        this.inner.disconnect();
      }
    } as unknown as typeof ResizeObserver;

    const isBreakdownTabs = (el: Element) =>
      el.matches(".console-usage-tabs") && el.closest('[data-usage-zone="breakdown"]') !== null;
    const isSessionsTabs = (el: Element) =>
      el.matches(".console-usage-tabs") && el.closest('[data-usage-zone="sessions"]') !== null;
    const isHarnessSegmented = (el: Element) => el.matches('[data-segmented-key="harness"]');

    const findActiveObservers = (match: (el: Element) => boolean) =>
      observers.filter((obs) => obs.elements.some(match));

    let harnesses = ["claude-code", "codex"];
    let failNext = false;
    const request = vi.fn<RendererUsageStatisticsRequest>((method) => {
      if (method === "codexhost/harness/plugins/list") return Promise.resolve({ plugins: [] });
      if (failNext) return Promise.reject(new Error("boom"));
      return Promise.resolve(
        makeResult({
          options: {
            harnesses,
            models: ["claude-sonnet-4"],
            projects: ["/workspace/alpha"],
          },
        }),
      );
    });

    const { content, dispose } = mountPage(request);
    try {
      await flushMicrotasks();

      const breakdownObs1 = findActiveObservers(isBreakdownTabs);
      const sessionsObs1 = findActiveObservers(isSessionsTabs);
      const harnessObs1 = findActiveObservers(isHarnessSegmented);
      expect(breakdownObs1).toHaveLength(1);
      expect(sessionsObs1).toHaveLength(1);
      expect(harnessObs1).toHaveLength(1);

      // Re-rendering breakdown tabs disconnects the previous breakdown ResizeObserver only.
      content.querySelector<HTMLButtonElement>('[data-breakdown-tab="harness"]')!.click();
      expect(breakdownObs1[0]!.disconnect).toHaveBeenCalledTimes(1);
      expect(sessionsObs1[0]!.disconnect).toHaveBeenCalledTimes(0);
      expect(harnessObs1[0]!.disconnect).toHaveBeenCalledTimes(0);
      const breakdownObs2 = findActiveObservers(isBreakdownTabs).at(-1)!;
      expect(breakdownObs2.disconnect).toHaveBeenCalledTimes(0);

      // Re-rendering sessions tabs disconnects the previous sessions ResizeObserver only.
      content.querySelector<HTMLButtonElement>('[data-sessions-tab="recent"]')!.click();
      expect(sessionsObs1[0]!.disconnect).toHaveBeenCalledTimes(1);
      expect(breakdownObs2.disconnect).toHaveBeenCalledTimes(0);
      expect(harnessObs1[0]!.disconnect).toHaveBeenCalledTimes(0);
      const sessionsObs2 = findActiveObservers(isSessionsTabs).at(-1)!;

      // Replacing harnessSlot options disconnects the previous harness ResizeObserver and attaches a new one.
      harnesses = ["claude-code", "codex", "gemini"];
      content.querySelector<HTMLButtonElement>('[data-focus-key="range:7d"]')!.click();
      await flushMicrotasks();
      expect(harnessObs1[0]!.disconnect).toHaveBeenCalledTimes(1);
      const harnessObs2 = findActiveObservers(isHarnessSegmented).at(-1)!;
      expect(harnessObs2).not.toBe(harnessObs1[0]);
      expect(harnessObs2.disconnect).toHaveBeenCalledTimes(0);

      // Clearing result (result === null) disconnects the active harness and tab ResizeObservers.
      const latestBreakdown = findActiveObservers(isBreakdownTabs).at(-1)!;
      const latestSessions = findActiveObservers(isSessionsTabs).at(-1)!;
      failNext = true;
      content.querySelector<HTMLButtonElement>('[data-focus-key="range:90d"]')!.click();
      await flushMicrotasks();
      expect(harnessObs2.disconnect).toHaveBeenCalledTimes(1);
      expect(latestBreakdown.disconnect).toHaveBeenCalledTimes(1);
      expect(latestSessions.disconnect).toHaveBeenCalledTimes(1);
      expect(sessionsObs2.disconnect).toHaveBeenCalledTimes(1);
    } finally {
      dispose();
      window.ResizeObserver = OriginalResizeObserver;
    }
  });

  it("toggles Include subagents in sessions ranking, expands root breakdown, and falls back on older Hosts", async () => {
    const calls: UsageStatisticsParams[] = [];
    const request = vi.fn<RendererUsageStatisticsRequest>((method, params) => {
      if (method === "codexhost/harness/plugins/list") return Promise.resolve({ plugins: [] });
      const typed = params as UsageStatisticsParams;
      calls.push(typed);
      if (typed.includeSubagents) {
        return Promise.resolve(
          makeResult({
            filters: {
              harness: null,
              model: null,
              unknownModel: false,
              project: null,
              unknownProject: false,
              date: null,
              includeSubagents: true,
            },
            totals: totals(3, 18, 600),
            sessions: [
              {
                harness: "codex-usage",
                sessionId: "root-1",
                project: "/workspace/alpha",
                title: "Main Task",
                models: ["gpt-5"],
                firstAtMs: 1_700_000_000_000,
                lastAtMs: 1_700_000_003_000,
                ...totals(3, 18, 600),
                selfTotals: totals(1, 10, 200),
                subagentCount: 3,
                subagentIncomplete: true,
                missingSubagentCount: 1,
                subagents: [
                  {
                    harness: "codex-usage",
                    sessionId: "sub-a",
                    parentSessionId: "root-1",
                    depth: 1,
                    project: "/workspace/alpha",
                    title: "Subagent A",
                    models: ["gpt-5"],
                    firstAtMs: 1_700_000_001_000,
                    lastAtMs: 1_700_000_002_000,
                    ...totals(1, 5, 200),
                  },
                  {
                    harness: "codex-usage",
                    sessionId: "sub-b",
                    parentSessionId: "sub-a",
                    depth: 2,
                    project: "/workspace/alpha",
                    title: "Subagent B",
                    models: ["gpt-5"],
                    firstAtMs: 1_700_000_002_000,
                    lastAtMs: 1_700_000_003_000,
                    ...totals(1, 3, 200),
                  },
                ],
              },
            ],
            recentSessions: [],
          }),
        );
      }
      return Promise.resolve(makeResult({ totals: totals(3, 18, 600) }));
    });

    const { content, dispose } = mountPage(request);
    try {
      await flushMicrotasks();
      expect(calls[0]?.includeSubagents).toBeUndefined();

      const includeToggle = content.querySelector<HTMLButtonElement>("[data-include-subagents]");
      expect(includeToggle?.getAttribute("aria-pressed")).toBe("false");
      includeToggle!.click();
      await flushMicrotasks();

      expect(calls.at(-1)?.includeSubagents).toBe(true);
      expect(content.querySelector("[data-subagent-count]")?.textContent).toBe("+3");
      expect(content.querySelector("[data-subagent-incomplete]")?.textContent).toBe("Incomplete");

      const expandBtn = content.querySelector<HTMLButtonElement>(
        '[data-expand-session="codex-usage:root-1"]',
      );
      expect(expandBtn?.getAttribute("aria-expanded")).toBe("false");
      expandBtn!.click();

      const subrows = content.querySelectorAll("tr.console-usage-subrow");
      expect(subrows).toHaveLength(4); // Self + Subagent A + Subagent B + 1 missing notice
      expect(subrows[0]!.textContent).toContain("This session");
      expect(subrows[0]!.textContent).toContain("$10.00");
      expect(subrows[1]!.textContent).toContain("Subagent A");
      expect(subrows[1]!.textContent).toContain("$5.00");
      expect(subrows[2]!.textContent).toContain("Subagent B");
      expect(subrows[2]!.textContent).toContain("$3.00");
      expect(subrows[3]!.textContent).toContain("1 subagent(s) missing usage data");

      // Collapse again.
      content
        .querySelector<HTMLButtonElement>('[data-expand-session="codex-usage:root-1"]')!
        .click();
      expect(content.querySelectorAll("tr.console-usage-subrow")).toHaveLength(0);
    } finally {
      dispose();
    }

    // Older Host fallback: rejecting `includeSubagents` with -32602 retries cleanly without it.
    let sawFallback = false;
    const legacyRequest = vi.fn<RendererUsageStatisticsRequest>((method, params) => {
      if (method === "codexhost/harness/plugins/list") return Promise.resolve({ plugins: [] });
      const typed = params as UsageStatisticsParams;
      if (typed.includeSubagents) {
        return Promise.reject(
          Object.assign(new Error("Invalid usage statistics request"), { code: -32602 }),
        );
      }
      sawFallback = true;
      return Promise.resolve(makeResult());
    });
    const mountedLegacy = mountPage(legacyRequest);
    try {
      await flushMicrotasks();
      await flushMicrotasks();
      expect(sawFallback).toBe(true);
      expect(mountedLegacy.content.querySelector('[data-usage-zone="sessions"]')).not.toBeNull();
    } finally {
      mountedLegacy.dispose();
    }
  });

  it("renders SWR cached snapshot immediately on remount without blanking or duplicate requests and updates live when background refresh settles", async () => {
    clearUsageStatisticsSwrCache(document);
    let usageCalls = 0;
    const firstMountRequest = vi.fn<RendererUsageStatisticsRequest>((method) => {
      if (method === "codexhost/harness/plugins/list") {
        return Promise.resolve({
          plugins: [{ id: "claude-code", name: "Claude Code", version: "1.0.0" }],
        });
      }
      usageCalls += 1;
      return Promise.resolve(makeResult({ totals: totals(4, 12.34, 400) }));
    });

    const first = mountPage(firstMountRequest);
    try {
      await flushMicrotasks();
      expect(first.content.querySelector('[data-tile="cost"] strong')?.textContent).toBe("$12.34");
      // Initial response had reading.complete = true -> no redundant waitForRefresh follow-up call.
      expect(usageCalls).toBe(1);
    } finally {
      first.dispose();
    }

    // Remount a brand-new page instance (as Web Settings does on tab switch) with a deferred RPC.
    const refreshReply = deferred<UsageStatisticsResult>();
    let secondUsageCalls = 0;
    let secondPluginCalls = 0;
    const secondMountRequest = vi.fn<RendererUsageStatisticsRequest>((method) => {
      if (method === "codexhost/harness/plugins/list") {
        secondPluginCalls += 1;
        return Promise.resolve({ plugins: [] });
      }
      secondUsageCalls += 1;
      return refreshReply.promise;
    });

    const second = mountPage(secondMountRequest);
    try {
      // 0ms synchronous render from SWR snapshot before the background RPC resolves.
      expect(second.content.querySelector('[data-tile="cost"] strong')?.textContent).toBe("$12.34");
      expect(
        second.content
          .querySelector<HTMLElement>(".console-usage")
          ?.classList.contains("is-pending"),
      ).toBe(false);
      await flushMicrotasks();
      // Cached harness plugin names avoid redundant plugin fetches on remount, and 1 background usage fetch fires.
      expect(secondPluginCalls).toBe(0);
      expect(secondUsageCalls).toBe(1);
      expect(second.content.querySelector('[data-tile="cost"] strong')?.textContent).toBe("$12.34");
      expect(
        second.content
          .querySelector<HTMLElement>(".console-usage")
          ?.classList.contains("is-pending"),
      ).toBe(false);

      // Background refresh settles with updated totals -> live in-place update, no follow-up call.
      refreshReply.resolve(makeResult({ totals: totals(6, 25.0, 600) }));
      await flushMicrotasks();
      expect(second.content.querySelector('[data-tile="cost"] strong')?.textContent).toBe("$25.00");
      expect(secondUsageCalls).toBe(1);
    } finally {
      second.dispose();
    }

    // Explicit Refresh button still fetches fresh data and updates the rendered totals.
    const manualReply = deferred<UsageStatisticsResult>();
    let thirdCalls = 0;
    const thirdRequest = vi.fn<RendererUsageStatisticsRequest>((method) => {
      if (method === "codexhost/harness/plugins/list") return Promise.resolve({ plugins: [] });
      thirdCalls += 1;
      if (thirdCalls === 1) return Promise.resolve(makeResult({ totals: totals(6, 25.0, 600) }));
      return manualReply.promise;
    });
    const third = mountPage(thirdRequest);
    try {
      await flushMicrotasks();
      const refreshBtn = third.content.querySelector<HTMLButtonElement>(
        'button[aria-label="Refresh"]',
      )!;
      refreshBtn.click();
      expect(
        third.content
          .querySelector<HTMLElement>(".console-usage")
          ?.classList.contains("is-pending"),
      ).toBe(true);
      manualReply.resolve(makeResult({ totals: totals(8, 40.0, 800) }));
      await flushMicrotasks();
      expect(third.content.querySelector('[data-tile="cost"] strong')?.textContent).toBe("$40.00");
    } finally {
      third.dispose();
    }
  });

  it("hydrates lightweight localStorage snapshot across reload and keeps waitForRefresh follow-up non-blocking", async () => {
    vi.useFakeTimers();
    (globalThis as { __CODEXHOST_CODEX_HOME_SCOPE__?: unknown }).__CODEXHOST_CODEX_HOME_SCOPE__ =
      "shared";
    clearUsageStatisticsSwrCache(document);
    // Seed persisted localStorage snapshot through a completed default-range mount.
    const seedRequest = vi.fn<RendererUsageStatisticsRequest>((method) => {
      if (method === "codexhost/harness/plugins/list") return Promise.resolve({ plugins: [] });
      return Promise.resolve(makeResult({ totals: totals(3, 9.5, 300) }));
    });
    const seeded = mountPage(seedRequest);
    await vi.advanceTimersByTimeAsync(0);
    seeded.dispose();

    // Verify snapshot was persisted in localStorage, then drop only in-memory cache via a fresh document-less clear check.
    const persisted = window.localStorage.getItem("codexhost.console.usageStatistics.snapshot.v1");
    expect(persisted).not.toBeNull();
    clearUsageStatisticsSwrCache(document);
    window.localStorage.setItem("codexhost.console.usageStatistics.snapshot.v1", persisted!);

    const calls: UsageStatisticsParams[] = [];
    const followUpReply = deferred<UsageStatisticsResult>();
    const reloadRequest = vi.fn<RendererUsageStatisticsRequest>((method, params) => {
      if (method === "codexhost/harness/plugins/list") return Promise.resolve({ plugins: [] });
      const typed = params as UsageStatisticsParams;
      calls.push(typed);
      if (!typed.waitForRefresh) {
        return Promise.resolve(
          makeResult({
            reading: { complete: false, sources: 4, read: 2 },
            totals: totals(3, 9.5, 300),
          }),
        );
      }
      return followUpReply.promise;
    });

    const reloaded = mountPage(reloadRequest);
    try {
      // Immediately hydrated from localStorage snapshot at 0ms without blanking.
      expect(reloaded.content.querySelector('[data-tile="cost"] strong')?.textContent).toBe(
        "$9.50",
      );
      await vi.advanceTimersByTimeAsync(0);
      // First RPC returned reading.complete = false; view stays live (not blanked/dimmed) while follow-up runs.
      expect(calls).toHaveLength(1);
      expect(
        reloaded.content
          .querySelector<HTMLElement>(".console-usage")
          ?.classList.contains("is-pending"),
      ).toBe(false);

      await vi.advanceTimersByTimeAsync(50);
      expect(calls).toHaveLength(2);
      expect(calls[1]!.waitForRefresh).toBe(true);
      expect(reloaded.content.querySelector('[data-tile="cost"] strong')?.textContent).toBe(
        "$9.50",
      );

      followUpReply.resolve(
        makeResult({
          reading: { complete: true, sources: 4, read: 4 },
          totals: totals(5, 14.25, 500),
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(reloaded.content.querySelector('[data-tile="cost"] strong')?.textContent).toBe(
        "$14.25",
      );
      // Once complete, no further follow-up requests fire.
      await vi.advanceTimersByTimeAsync(5_000);
      expect(calls).toHaveLength(2);
    } finally {
      reloaded.dispose();
      delete (globalThis as { __CODEXHOST_CODEX_HOME_SCOPE__?: unknown })
        .__CODEXHOST_CODEX_HOME_SCOPE__;
    }
  });

  it("clears persisted localStorage snapshot when the default local view receives a complete empty result", async () => {
    vi.useFakeTimers();
    (globalThis as { __CODEXHOST_CODEX_HOME_SCOPE__?: unknown }).__CODEXHOST_CODEX_HOME_SCOPE__ =
      "shared";
    clearUsageStatisticsSwrCache(document);
    const seed = mountPage(
      vi.fn<RendererUsageStatisticsRequest>((method) => {
        if (method === "codexhost/harness/plugins/list") return Promise.resolve({ plugins: [] });
        return Promise.resolve(makeResult({ totals: totals(3, 9.5, 300) }));
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    seed.dispose();
    expect(
      window.localStorage.getItem("codexhost.console.usageStatistics.snapshot.v1"),
    ).not.toBeNull();

    const followUp = deferred<UsageStatisticsResult>();
    const refreshed = mountPage(
      vi.fn<RendererUsageStatisticsRequest>((method, params) => {
        if (method === "codexhost/harness/plugins/list") return Promise.resolve({ plugins: [] });
        const typed = params as UsageStatisticsParams;
        if (!typed.waitForRefresh) {
          return Promise.resolve(
            makeResult({
              reading: { complete: false, sources: 4, read: 2 },
              totals: totals(0, 0, 0),
            }),
          );
        }
        return followUp.promise;
      }),
    );
    try {
      await vi.advanceTimersByTimeAsync(0);
      // Incomplete empty result must not evict the previously persisted snapshot.
      expect(
        window.localStorage.getItem("codexhost.console.usageStatistics.snapshot.v1"),
      ).not.toBeNull();

      await vi.advanceTimersByTimeAsync(50);
      followUp.resolve(
        makeResult({
          reading: { complete: true, sources: 4, read: 4 },
          totals: totals(0, 0, 0),
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      // Complete empty result removes the stale persisted snapshot so reloads will not flash it.
      expect(
        window.localStorage.getItem("codexhost.console.usageStatistics.snapshot.v1"),
      ).toBeNull();
      expect(refreshed.content.querySelector('[data-tile="cost"]')).toBeNull();
    } finally {
      refreshed.dispose();
      delete (globalThis as { __CODEXHOST_CODEX_HOME_SCOPE__?: unknown })
        .__CODEXHOST_CODEX_HOME_SCOPE__;
    }
  });
});
