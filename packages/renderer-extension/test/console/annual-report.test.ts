// @vitest-environment jsdom
import {
  ANNUAL_REPORT_METHOD,
  classifyAnnualReport,
  type AnnualReportResult,
} from "@codexhost/shared-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import annualReportCss from "../../src/console/annual-report/annual-report.css?raw";
import promptDialogCss from "../../src/console/annual-report/prompt-dialog.css?raw";
import shareDialogCss from "../../src/console/annual-report/share-dialog.css?raw";
import {
  createAnnualReportDialog,
  type AnnualReportShareTransport,
} from "../../src/console/annual-report/dialog.js";
import { buildAnnualReportShareHtml } from "../../src/console/annual-report/export-share-html.js";
import {
  ANNUAL_REPORT_PROMPT_DIALOG_ATTRIBUTE,
  openAnnualReportPromptDialog,
} from "../../src/console/annual-report/prompt-dialog.js";
import {
  annualReportFileName,
  renderAnnualReportPngBlob,
  renderAnnualReportToCanvas,
} from "../../src/console/annual-report/export-image.js";
import { buildAnnualPageExportCss } from "../../src/console/annual-report/export-page-image.js";
import {
  buildAnnualPagePlan,
  maskMiddleName,
  truncateDisplayText,
  type AnnualReportFormatContext,
} from "../../src/console/annual-report/model.js";
import { consoleMessages } from "../../src/console/messages.js";
import {
  createUsageStatisticsPage,
  type RendererUsageStatisticsRequest,
} from "../../src/console/pages/usage-statistics.js";
import { RendererSettingsPageScope } from "../../src/settings/core.js";

function makeBaseReport(overrides: Partial<AnnualReportResult> = {}): AnnualReportResult {
  const daily = Array.from({ length: 120 }, (_, i) => {
    const month = String((i % 12) + 1).padStart(2, "0");
    const day = String(((i * 3) % 28) + 1).padStart(2, "0");
    return {
      date: `2026-${month}-${day}`,
      requests: 120 + (i % 40),
      tokens: 4_500_000 + i * 100_000,
      costUsd: 12.5,
    };
  });
  return {
    year: 2026,
    from: "2026-01-01",
    to: "2026-12-31",
    timeZone: "Asia/Shanghai",
    availableYears: [2026, 2025],
    reading: { complete: true, sources: 4, read: 4 },
    failures: [],
    totals: {
      requests: 34_289,
      inputTokens: 1_280_000_000,
      cachedInputTokens: 1_060_000_000,
      cacheWriteInputTokens: 130_000_000,
      cacheWrite1hInputTokens: 20_000_000,
      cacheKnownInputTokens: 1_280_000_000,
      cacheHitCachedInputTokens: 1_060_000_000,
      cacheHitInputTokens: 1_186_000_000,
      outputTokens: 200_000_000,
      reasoningOutputTokens: 90_000_000,
      costUsd: 1842,
      cacheSavedUsd: 642,
      pricedRequests: 34_000,
      unpricedRequests: 289,
      unmeteredRequests: 0,
      totalSessions: 412,
      totalTurns: 9_820,
    },
    credits: [],
    daily,
    monthly: Array.from({ length: 12 }, (_, idx) => ({
      month: idx + 1,
      byHarness: [
        { harness: "codex", requests: 1200, tokens: 50_000_000, costUsd: 65 },
        { harness: "claude-code", requests: 950, tokens: 42_000_000, costUsd: 55 },
        { harness: "antigravity", requests: 450, tokens: 20_000_000, costUsd: 24 },
      ],
    })),
    hourly: Array.from({ length: 24 }, (_, hour) => ({
      hour,
      requests: hour >= 23 || hour < 3 ? 2200 : 800,
      tokens: 10_000_000,
    })),
    clock: {
      weekdayRequests: 24_000,
      weekendRequests: 10_289,
      lateNightRequests: 9_600,
      earlyMorningRequests: 1_200,
      peakHour: 23,
      latestNightTime: "02:14",
      latestNightScore: 1574,
    },
    streaks: {
      activeDays: 312,
      longestStreak: 142,
      peakDay: {
        date: "2026-11-14",
        tokens: 64_200_000,
        requests: 412,
        costUsd: 78.5,
      },
    },
    byHarness: [
      { harness: "codex", requests: 14_000, tokens: 600_000_000, costUsd: 780, sessions: 170 },
      {
        harness: "claude-code",
        requests: 12_000,
        tokens: 520_000_000,
        costUsd: 640,
        sessions: 140,
      },
      { harness: "antigravity", requests: 5_400, tokens: 240_000_000, costUsd: 290, sessions: 70 },
      { harness: "pi", requests: 2_889, tokens: 120_000_000, costUsd: 132, sessions: 32 },
    ],
    byModel: [
      {
        model: "claude-sonnet-4.5",
        harness: "claude-code",
        requests: 13_000,
        tokens: 560_000_000,
        reasoningTokens: 42_000_000,
        costUsd: 720,
        unpricedRequests: 0,
      },
      {
        model: "gpt-5.3-codex",
        harness: "codex",
        requests: 11_000,
        tokens: 460_000_000,
        reasoningTokens: 32_000_000,
        costUsd: 590,
        unpricedRequests: 0,
      },
      {
        model: "gemini-3-pro",
        harness: "antigravity",
        requests: 5_000,
        tokens: 240_000_000,
        reasoningTokens: 16_000_000,
        costUsd: 310,
        unpricedRequests: 0,
      },
    ],
    totalModels: 14,
    byProject: [
      {
        project: "/work/secret-alpha-repo",
        requests: 12_000,
        tokens: 560_000_000,
        costUsd: 612,
        topHarness: "codex",
      },
      {
        project: "/work/billing-core",
        requests: 9_000,
        tokens: 390_000_000,
        costUsd: 418,
        topHarness: "claude-code",
      },
      {
        project: "/work/relay-edge",
        requests: 6_200,
        tokens: 280_000_000,
        costUsd: 305,
        topHarness: "antigravity",
      },
    ],
    totalProjects: 12,
    topSessions: [
      {
        harness: "codex",
        sessionId: "epic-1",
        title: "Confidential Gateway Rewrite",
        project: "/work/secret-alpha-repo",
        models: ["gpt-5.3-codex", "claude-sonnet-4.5", "o3-pro"],
        firstAtMs: 1_760_000_000_000,
        lastAtMs: 1_760_023_400_000,
        durationMs: 23_400_000,
        requests: 148,
        turns: 92,
        tokens: 42_000_000,
        costUsd: 95,
        contextUsagePercent: 98,
      },
    ],
    performance: {
      peakTps: 248,
      avgTps: 112,
      tpsOutputTokensSum: 1_000_000,
      tpsDurationMsSum: 9_000_000,
      avgTtftMs: 1200,
      ttftSumMs: 120_000,
      ttftSamples: 100,
      maxContextUsagePercent: 98,
      maxContextUsedTokens: 196_000,
      maxContextWindowTokens: 200_000,
      measuredSessions: 80,
    },
    collaboration: {
      handoffsTotal: 48,
      topHandoffPairs: [
        { sourceHarness: "claude-code", targetHarness: "codex", count: 23 },
        { sourceHarness: "codex", targetHarness: "antigravity", count: 15 },
      ],
      delegationsTotal: 64,
      maxDelegationTreeSize: 12,
      forksTotal: 22,
      sideChatsTotal: 12,
      subagentsTotal: 32,
      groupRoomsActive: 19,
      groupAgentMessages: 642,
      groupMaxHops: 14,
      groupTopSpeaker: { name: "Codex", harness: "codex", messages: 280 },
      scheduleRunsTotal: 128,
      scheduleSucceededRuns: 123,
      scheduleNightRuns: 54,
      topRole: { slug: "code-reviewer", name: "代码审查官", count: 37 },
      uiCardsTotal: 32,
      uiCardsSubmitted: 28,
    },
    ...overrides,
  };
}

function makeCreditsU3Report(): AnnualReportResult {
  const base = makeBaseReport();
  return {
    ...base,
    totals: {
      ...base.totals,
      requests: 18_420,
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      cacheWrite1hInputTokens: 0,
      cacheKnownInputTokens: 0,
      cacheHitCachedInputTokens: 0,
      cacheHitInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
      costUsd: 0,
      cacheSavedUsd: 0,
      pricedRequests: 0,
      unpricedRequests: 0,
      unmeteredRequests: 18_420,
      totalSessions: 412,
    },
    credits: [
      {
        harness: "qoder",
        model: "Qwen3.8-Flash",
        credits: 12_840,
        reportedRequests: 11_000,
        requests: 11_000,
      },
      {
        harness: "workbuddy",
        model: "default-model",
        credits: 4_320,
        reportedRequests: 7_420,
        requests: 7_420,
      },
    ],
    byHarness: [
      { harness: "qoder", requests: 11_000, tokens: 0, costUsd: 0, sessions: 260 },
      { harness: "workbuddy", requests: 7_420, tokens: 0, costUsd: 0, sessions: 152 },
    ],
    byModel: [
      {
        model: "Qwen3.8-Flash",
        harness: "qoder",
        requests: 11_000,
        tokens: 0,
        reasoningTokens: 0,
        costUsd: 0,
        unpricedRequests: 0,
      },
      {
        model: "default-model",
        harness: "workbuddy",
        requests: 7_420,
        tokens: 0,
        reasoningTokens: 0,
        costUsd: 0,
        unpricedRequests: 0,
      },
    ],
    byProject: [
      {
        project: "/work/internal-erp",
        requests: 9_500,
        tokens: 0,
        costUsd: 0,
        topHarness: "qoder",
      },
    ],
    daily: base.daily.map((d) => ({ ...d, tokens: 0, costUsd: 0 })),
    streaks: {
      activeDays: 245,
      longestStreak: 68,
      peakDay: { date: "2026-08-19", tokens: 0, requests: 310, costUsd: 0 },
    },
    topSessions: [],
    performance: {
      ...base.performance,
      peakTps: null,
      avgTps: null,
      avgTtftMs: null,
      maxContextUsagePercent: null,
    },
    collaboration: {
      handoffsTotal: 0,
      topHandoffPairs: [],
      delegationsTotal: 0,
      maxDelegationTreeSize: 0,
      forksTotal: 0,
      sideChatsTotal: 0,
      subagentsTotal: 0,
      groupRoomsActive: 0,
      groupAgentMessages: 0,
      groupMaxHops: 0,
      groupTopSpeaker: null,
      scheduleRunsTotal: 0,
      scheduleSucceededRuns: 0,
      scheduleNightRuns: 0,
      topRole: null,
      uiCardsTotal: 0,
      uiCardsSubmitted: 0,
    },
  };
}

function makeLightU6Report(): AnnualReportResult {
  const base = makeBaseReport();
  return {
    ...base,
    totals: {
      ...base.totals,
      requests: 42,
      inputTokens: 1_200_000,
      cachedInputTokens: 700_000,
      cacheWriteInputTokens: 80_000,
      cacheHitCachedInputTokens: 700_000,
      cacheHitInputTokens: 1_100_000,
      outputTokens: 180_000,
      reasoningOutputTokens: 10_000,
      costUsd: 12.4,
      cacheSavedUsd: 4.2,
      pricedRequests: 42,
      unpricedRequests: 0,
      totalSessions: 6,
      totalTurns: 42,
    },
    daily: base.daily.slice(0, 5),
    streaks: {
      activeDays: 5,
      longestStreak: 3,
      peakDay: { date: "2026-12-20", tokens: 400_000, requests: 12, costUsd: 3.1 },
    },
    byHarness: [
      { harness: "claude-code", requests: 42, tokens: 1_380_000, costUsd: 12.4, sessions: 6 },
    ],
    byModel: [
      {
        model: "claude-sonnet-4.5",
        harness: "claude-code",
        requests: 42,
        tokens: 1_380_000,
        reasoningTokens: 10_000,
        costUsd: 12.4,
        unpricedRequests: 0,
      },
    ],
    totalModels: 1,
    byProject: [
      { project: "/work/my-side-project", requests: 42, tokens: 1_380_000, costUsd: 12.4 },
    ],
    totalProjects: 1,
    topSessions: [],
    collaboration: {
      handoffsTotal: 0,
      topHandoffPairs: [],
      delegationsTotal: 0,
      maxDelegationTreeSize: 0,
      forksTotal: 0,
      sideChatsTotal: 0,
      subagentsTotal: 0,
      groupRoomsActive: 0,
      groupAgentMessages: 0,
      groupMaxHops: 0,
      groupTopSpeaker: null,
      scheduleRunsTotal: 0,
      scheduleSucceededRuns: 0,
      scheduleNightRuns: 0,
      topRole: null,
      uiCardsTotal: 0,
      uiCardsSubmitted: 0,
    },
  };
}

function makeEmptyU0Report(): AnnualReportResult {
  const light = makeLightU6Report();
  return {
    ...light,
    totals: {
      ...light.totals,
      requests: 0,
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      cacheWrite1hInputTokens: 0,
      cacheKnownInputTokens: 0,
      cacheHitCachedInputTokens: 0,
      cacheHitInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
      costUsd: 0,
      cacheSavedUsd: 0,
      pricedRequests: 0,
      unpricedRequests: 0,
      unmeteredRequests: 0,
      totalSessions: 0,
      totalTurns: 0,
    },
    credits: [],
    daily: [],
    monthly: Array.from({ length: 12 }, (_, idx) => ({ month: idx + 1, byHarness: [] })),
    hourly: Array.from({ length: 24 }, (_, hour) => ({ hour, requests: 0, tokens: 0 })),
    clock: {
      weekdayRequests: 0,
      weekendRequests: 0,
      lateNightRequests: 0,
      earlyMorningRequests: 0,
      peakHour: null,
      latestNightTime: null,
      latestNightScore: null,
    },
    streaks: { activeDays: 0, longestStreak: 0, peakDay: null },
    byHarness: [],
    byModel: [],
    totalModels: 0,
    byProject: [],
    totalProjects: 0,
    topSessions: [],
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

describe("Annual Report Journal UI & Canvas 2D Export", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    if (typeof HTMLDialogElement !== "undefined") {
      if (typeof HTMLDialogElement.prototype.showModal !== "function") {
        HTMLDialogElement.prototype.showModal = function showModal() {
          this.setAttribute("open", "");
        };
      }
      if (typeof HTMLDialogElement.prototype.close !== "function") {
        HTMLDialogElement.prototype.close = function close() {
          this.removeAttribute("open");
        };
      }
    }
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("plans dynamic pages per user profile (U1, U3, U6, U0)", () => {
    const u1 = makeBaseReport();
    const u1Class = classifyAnnualReport(u1);
    expect(u1Class.profile).toBe("U1_multi_agent");
    expect(buildAnnualPagePlan(u1, u1Class)).toEqual([
      "ticket",
      "partners",
      "compute",
      "calendar",
      "migration",
      "reasoning",
      "group-chat",
      "collaboration",
      "poster",
    ]);

    const u3 = makeCreditsU3Report();
    const u3Class = classifyAnnualReport(u3);
    expect(u3Class.profile).toBe("U3_credits_unpriced");
    expect(buildAnnualPagePlan(u3, u3Class)).not.toContain("group-chat");
    expect(buildAnnualPagePlan(u3, u3Class)).not.toContain("collaboration");
    expect(buildAnnualPagePlan(u3, u3Class)).toContain("compute");

    const u6 = makeLightU6Report();
    const u6Class = classifyAnnualReport(u6);
    expect(u6Class.profile).toBe("U6_light_newcomer");
    expect(buildAnnualPagePlan(u6, u6Class)).toEqual(["ticket", "light-partner", "poster"]);

    const u0 = makeEmptyU0Report();
    const u0Class = classifyAnnualReport(u0);
    expect(u0Class.profile).toBe("U0_empty");
    expect(buildAnnualPagePlan(u0, u0Class)).toEqual(["empty"]);
  });

  it("never renders $ amounts for U3 pure credits users and separates credits per Harness", async () => {
    const controller = new AbortController();
    const u3 = makeCreditsU3Report();
    const dialog = createAnnualReportDialog({
      document,
      messages: consoleMessages("zh-CN").usageStatistics,
      locale: "zh-CN",
      timeZone: "Asia/Shanghai",
      signal: controller.signal,
      request: async () => u3,
      getTargets: () => [{ hostId: "local", label: "本机" }],
      harnessName: (id) => (id === "qoder" ? "Qoder" : id === "workbuddy" ? "WorkBuddy" : id),
    });
    document.body.append(dialog.element);
    dialog.open(2026);
    await flushMicrotasks();

    // Walk every story page and verify zero '$' appears anywhere
    const dots = [...dialog.element.querySelectorAll<HTMLButtonElement>("[data-annual-dot]")];
    expect(dots.length).toBeGreaterThanOrEqual(4);
    let sawCredits = false;
    for (const dot of dots) {
      dot.click();
      const text = dialog.element.textContent ?? "";
      expect(text).not.toContain("$");
      if (text.includes("12,840 credits") && text.includes("4,320 credits")) {
        sawCredits = true;
      }
    }
    expect(sawCredits).toBe(true);

    // Confirm 16:9 spread controls are completely removed
    expect(dialog.element.querySelector('[data-annual-view-btn="spread"]')).toBeNull();
    expect(dialog.element.querySelector('[data-annual-export="spread"]')).toBeNull();
    controller.abort();
  });

  it("redacts all $ amounts and real project/session/machine names when Privacy Shield is enabled", async () => {
    const controller = new AbortController();
    const reportA = makeBaseReport();
    const reportB = makeBaseReport({
      totals: { ...reportA.totals, requests: 4000, costUsd: 210 },
    });
    const dialog = createAnnualReportDialog({
      document,
      messages: consoleMessages("zh-CN").usageStatistics,
      locale: "zh-CN",
      timeZone: "Asia/Shanghai",
      signal: controller.signal,
      request: async (_method, _params, hostId) => (hostId === "local" ? reportA : reportB),
      getTargets: () => [
        { hostId: "local", label: "Alice-MacBook-Pro" },
        { hostId: "peer-1", label: "Studio-Vault" },
      ],
      harnessName: (id) => id,
    });
    document.body.append(dialog.element);
    try {
      dialog.open(2026);
      await flushMicrotasks();

      // Switch to combined All Machines scope via compact dropdown: totals merge cleanly without per-machine breakdown chips
      dialog.element.querySelector<HTMLButtonElement>('[data-annual-host-trigger="true"]')?.click();
      expect(
        dialog.element
          .querySelector<HTMLButtonElement>('[data-annual-host-trigger="true"]')
          ?.getAttribute("aria-expanded"),
      ).toBe("true");
      dialog.element.querySelector<HTMLButtonElement>('[data-annual-host="all"]')?.click();

      // Top toolbar keeps only the concise "脱敏" button (no "隐藏金额" toggle)
      expect(dialog.element.querySelector('[data-annual-privacy="hideCost"]')).toBeNull();
      const maskBtn = dialog.element.querySelector<HTMLButtonElement>(
        '[data-annual-privacy="maskNames"]',
      );
      expect(maskBtn?.textContent?.trim()).toBe("脱敏");
      maskBtn?.click();

      const dots = [...dialog.element.querySelectorAll<HTMLButtonElement>("[data-annual-dot]")];
      expect(dots.length).toBe(9);

      let sawMaskedProject = false;
      let sawMaskedSession = false;
      let sawMaskedRemoteBar = false;
      for (const dot of dots) {
        dot.click();
        const text = dialog.element.textContent ?? "";
        expect(text).not.toContain("secret-alpha-repo");
        expect(text).not.toContain("billing-core");
        expect(text).not.toContain("Confidential Gateway Rewrite");
        expect(text).not.toContain("Alice-MacBook-Pro");
        expect(text).not.toContain("Studio-Vault");
        expect(text).not.toContain("核心项目 A");
        expect(text).not.toContain("远端主机 A");
        expect(text).not.toContain("Peer Hub");
        expect(dialog.element.querySelector(".ar-relay-chip.is-machine")).toBeNull();
        if (text.includes("se***po")) sawMaskedProject = true;
        if (text.includes("Co***te")) sawMaskedSession = true;
        if (text.includes("St***lt")) sawMaskedRemoteBar = true;
      }
      expect(sawMaskedProject).toBe(true);
      expect(sawMaskedSession).toBe(true);
      expect(sawMaskedRemoteBar).toBe(true);

      // Poster page omits internal privacy badges/footers while keeping masked names clean
      dialog.element.querySelector<HTMLButtonElement>('[data-annual-dot="poster"]')?.click();
      expect(dialog.element.querySelector('[data-privacy-shield="active"]')).toBeNull();
      expect(dialog.element.querySelector(".ar-privacy-footer")).toBeNull();
      expect(dialog.element.textContent).not.toContain("隐私脱敏已开启");
      expect(dialog.element.querySelectorAll(".ar-stub-triple .ar-mini-stub").length).toBe(3);
    } finally {
      controller.abort();
    }
  });

  it("handles U6 light newcomer and U0 empty states gracefully", async () => {
    const controller = new AbortController();
    const u6 = makeLightU6Report();
    const dialog = createAnnualReportDialog({
      document,
      messages: consoleMessages("zh-CN").usageStatistics,
      locale: "zh-CN",
      timeZone: "Asia/Shanghai",
      signal: controller.signal,
      request: async () => u6,
      getTargets: () => [{ hostId: "local", label: "本机" }],
      harnessName: (id) => (id === "claude-code" ? "Claude Code" : id),
    });
    document.body.append(dialog.element);
    dialog.open(2026);
    await flushMicrotasks();

    const dots = dialog.element.querySelectorAll("[data-annual-dot]");
    expect(dots.length).toBe(3);
    expect(dialog.element.querySelector('[data-annual-page="ticket"]')).not.toBeNull();
    dialog.element.querySelector<HTMLButtonElement>('[data-annual-dot="light-partner"]')?.click();
    expect(dialog.element.textContent).toContain("Claude Code");
    expect(dialog.element.textContent).toContain("my-side-project");
    controller.abort();

    // U0 empty state
    const emptyCtrl = new AbortController();
    const emptyDialog = createAnnualReportDialog({
      document,
      messages: consoleMessages("en").usageStatistics,
      locale: "en",
      timeZone: "UTC",
      signal: emptyCtrl.signal,
      request: async () => makeEmptyU0Report(),
      getTargets: () => [{ hostId: "local", label: "Local" }],
      harnessName: (id) => id,
    });
    document.body.append(emptyDialog.element);
    emptyDialog.open(2026);
    await flushMicrotasks();
    expect(emptyDialog.element.querySelector('[data-annual-page="empty"]')).not.toBeNull();
    expect(emptyDialog.element.querySelector("[data-annual-export]")).toBeNull();
    emptyCtrl.abort();
  });

  it("supports Day/Night skin toggle, keyboard Arrow/Esc navigation, and incomplete polling", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    let callCount = 0;
    const dialog = createAnnualReportDialog({
      document,
      messages: consoleMessages("zh-CN").usageStatistics,
      locale: "zh-CN",
      timeZone: "Asia/Shanghai",
      signal: controller.signal,
      request: async () => {
        callCount += 1;
        return makeBaseReport({
          reading: { complete: callCount >= 2, sources: 4, read: callCount >= 2 ? 4 : 2 },
        });
      },
      getTargets: () => [{ hostId: "local", label: "本机" }],
      harnessName: (id) => id,
    });
    document.body.append(dialog.element);
    dialog.open(2026);
    await flushMicrotasks();

    expect(callCount).toBe(1);
    expect(dialog.element.querySelector(".ar-scanning")).not.toBeNull();

    // Advance timer for automatic follow-up poll
    await vi.advanceTimersByTimeAsync(1_600);
    await flushMicrotasks();
    expect(callCount).toBe(2);
    expect(dialog.element.querySelector(".ar-scanning")).toBeNull();

    // Toggle Night skin
    dialog.element.querySelector<HTMLButtonElement>('[data-annual-theme-btn="night"]')?.click();
    expect(dialog.element.dataset.arTheme).toBe("night");

    // Keyboard ArrowRight / ArrowLeft
    expect(dialog.element.querySelector('[data-annual-page="ticket"]')).not.toBeNull();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    expect(dialog.element.querySelector('[data-annual-page="partners"]')).not.toBeNull();
    expect(dialog.element.querySelectorAll(".ar-robot-card").length).toBe(4);
    expect(dialog.element.querySelectorAll(".ar-month-chevron").length).toBe(12);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    expect(dialog.element.querySelector('[data-annual-page="ticket"]')).not.toBeNull();

    // Keyboard Escape closes dialog
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(dialog.element.hasAttribute("open")).toBe(false);
    controller.abort();
  });

  it("renders 2x PNG vertical poster canvas while honoring privacy redaction and midnight visuals", async () => {
    const drawnTexts: string[] = [];
    const fakeCtx = {
      scale: vi.fn(),
      fillRect: vi.fn(),
      strokeRect: vi.fn(),
      beginPath: vi.fn(),
      closePath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      arcTo: vi.fn(),
      arc: vi.fn(),
      ellipse: vi.fn(),
      quadraticCurveTo: vi.fn(),
      bezierCurveTo: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
      clip: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      translate: vi.fn(),
      rotate: vi.fn(),
      setLineDash: vi.fn(),
      createLinearGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
      measureText: vi.fn((text: string) => ({ width: text.length * 8 })),
      fillText: vi.fn((text: string) => {
        drawnTexts.push(String(text));
      }),
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      font: "",
      textAlign: "left",
      textBaseline: "top",
      shadowColor: "",
      shadowBlur: 0,
      shadowOffsetY: 0,
    };

    const origCreate = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation(((tag: string) => {
      const el = origCreate(tag);
      if (tag === "canvas") {
        Object.defineProperty(el, "getContext", {
          value: () => fakeCtx,
        });
        Object.defineProperty(el, "toBlob", {
          value: (cb: (b: Blob | null) => void) =>
            cb(new Blob(["png-bytes"], { type: "image/png" })),
        });
      }
      return el;
    }) as typeof document.createElement);

    const report = makeBaseReport();
    const classification = classifyAnnualReport(report);
    const ctx: AnnualReportFormatContext = {
      locale: "zh-CN",
      timeZone: "Asia/Shanghai",
      messages: consoleMessages("zh-CN").usageStatistics.annualReport,
      harnessName: (id) => id,
      modelName: (m) => m,
      projectName: (p) => p.split("/").at(-1) ?? p,
    };

    const privacyCanvas = renderAnnualReportToCanvas({
      report,
      classification,
      ctx,
      theme: "day",
      privacy: { hideCost: true, maskNames: true },
      scale: 2,
      document,
    });
    expect(privacyCanvas.width).toBe(1080);
    expect(privacyCanvas.height).toBe(1920);

    // Assert zero cost or real project leakage in Canvas 2D draw calls, and no internal privacy banner
    const privacyText = drawnTexts.join("\n");
    expect(privacyText).not.toContain("$");
    expect(privacyText).not.toContain("secret-alpha-repo");
    expect(privacyText).not.toContain("billing-core");
    expect(privacyText).not.toContain("核心项目 A");
    expect(privacyText).not.toContain("隐私脱敏已开启");
    expect(privacyText).not.toContain("可放心分享");
    expect(privacyText).toContain("se***po");
    expect(privacyText).toContain("多核调度官");

    drawnTexts.length = 0;
    renderAnnualReportToCanvas({
      report,
      classification,
      ctx,
      theme: "day",
      privacy: { hideCost: true, maskNames: false },
      scale: 2,
      document,
    });
    expect(drawnTexts.join("\n")).not.toContain("$");
    expect(drawnTexts.join("\n")).not.toContain("可放心分享");

    drawnTexts.length = 0;
    renderAnnualReportToCanvas({
      report,
      classification,
      ctx,
      theme: "day",
      privacy: { hideCost: false, maskNames: true },
      scale: 2,
      document,
    });
    expect(drawnTexts.join("\n")).toContain("se***po");
    expect(drawnTexts.join("\n")).not.toContain("可放心分享");

    // Also render Midnight non-privacy poster
    const midnightCanvas = renderAnnualReportToCanvas({
      report,
      classification,
      ctx,
      theme: "night",
      privacy: { hideCost: false, maskNames: false },
      scale: 2,
      document,
    });
    expect(midnightCanvas.width).toBe(1080);
    expect(midnightCanvas.height).toBe(1920);

    const blob = await renderAnnualReportPngBlob({
      report,
      classification,
      ctx,
      theme: "day",
      privacy: { hideCost: false, maskNames: false },
      scale: 2,
      document,
    });
    expect(blob.type).toBe("image/png");
    expect(annualReportFileName(2026, "night")).toBe("codexhost-annual-journal-2026-night.png");
  });

  it("mounts Annual Journal trigger button on the Usage Statistics page", async () => {
    const seenMethods: string[] = [];
    const request: RendererUsageStatisticsRequest = async (method) => {
      seenMethods.push(method);
      if (method === ANNUAL_REPORT_METHOD) return makeBaseReport();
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
        reading: { complete: true, sources: 1, read: 1 },
        failures: [],
        options: { harnesses: [], models: [], projects: [] },
        totals: {
          requests: 0,
          inputTokens: 0,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          cacheKnownInputTokens: 0,
          cacheHitCachedInputTokens: 0,
          cacheHitInputTokens: 0,
          outputTokens: 0,
          reasoningOutputTokens: 0,
          costUsd: 0,
          unpricedRequests: 0,
          unmeteredRequests: 0,
        },
        daily: [],
        hourly: [],
        byHarness: [],
        byModel: [],
        byProject: [],
        sessions: [],
        recentSessions: [],
      };
    };

    const scope = new RendererSettingsPageScope();
    const content = document.createElement("div");
    document.body.append(content);
    const page = createUsageStatisticsPage(consoleMessages("zh-CN"), request, "zh-CN");
    const cleanup = page.mount({
      content,
      signal: scope.signal,
      runLatest: (op, handlers) => scope.runLatest(op, handlers),
    });

    const trigger = content.querySelector<HTMLButtonElement>('[data-usage-annual-trigger="true"]');
    expect(trigger).not.toBeNull();
    expect(trigger?.textContent).toContain("年度手账");
    trigger?.click();
    await flushMicrotasks();
    expect(seenMethods).toContain(ANNUAL_REPORT_METHOD);

    cleanup?.();
    scope.dispose();
  });

  it("renders the first-entry boarding ticket invitation and fires onOpen / onDismiss once", () => {
    let opened = 0;
    let dismissed = 0;
    const prompt = openAnnualReportPromptDialog({
      year: 2026,
      locale: "zh-CN",
      ownerDocument: document,
      colorScheme: "light",
      revisitHint: "之后可随时在头像旁「年终总结」或「设置 → 用量统计」重看",
      onOpen: () => {
        opened += 1;
      },
      onDismiss: () => {
        dismissed += 1;
      },
    });
    expect(prompt).not.toBeNull();
    const host = document.querySelector(`[${ANNUAL_REPORT_PROMPT_DIALOG_ATTRIBUTE}]`);
    expect(host?.shadowRoot?.textContent).toContain("你的 2026 年度手账已生成");
    expect(host?.shadowRoot?.textContent).toContain("头像旁「年终总结」");
    const openBtn = host?.shadowRoot?.querySelector<HTMLButtonElement>(
      '[data-annual-invite-open="true"]',
    );
    openBtn?.click();
    expect(opened).toBe(1);
    expect(dismissed).toBe(0);
    expect(document.querySelector(`[${ANNUAL_REPORT_PROMPT_DIALOG_ATTRIBUTE}]`)).toBeNull();

    let dismissed2 = 0;
    const prompt2 = openAnnualReportPromptDialog({
      year: 2026,
      locale: "en",
      ownerDocument: document,
      colorScheme: "dark",
      onDismiss: () => {
        dismissed2 += 1;
      },
    });
    const host2 = document.querySelector(`[${ANNUAL_REPORT_PROMPT_DIALOG_ATTRIBUTE}]`);
    const dialog2 = host2?.shadowRoot?.querySelector("dialog");
    expect(dialog2?.dataset.arTheme).toBe("night");
    // Clicking the backdrop dismisses the invitation modal cleanly
    dialog2?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(dismissed2).toBe(1);
    expect(document.querySelector(`[${ANNUAL_REPORT_PROMPT_DIALOG_ATTRIBUTE}]`)).toBeNull();
    prompt2?.dispose();
    expect(prompt2).not.toBeNull();
    expect(dismissed2).toBe(1);
  });

  it("renders the dedicated Group Chat spotlight page with MVP speaker and max auto-relay", async () => {
    const controller = new AbortController();
    const u1 = makeBaseReport();
    const dialog = createAnnualReportDialog({
      document,
      messages: consoleMessages("zh-CN").usageStatistics,
      locale: "zh-CN",
      timeZone: "Asia/Shanghai",
      signal: controller.signal,
      request: async () => u1,
      getTargets: () => [{ hostId: "local", label: "本机" }],
      harnessName: (id) => (id === "codex" ? "Codex" : id),
    });
    document.body.append(dialog.element);
    dialog.open(2026);
    await flushMicrotasks();

    // Index 6 is the dedicated group-chat spotlight page in U1 (9 pages total)
    const dots = [...dialog.element.querySelectorAll<HTMLButtonElement>("[data-annual-dot]")];
    expect(dots).toHaveLength(9);
    dots[6]?.click();
    const pageEl = dialog.element.querySelector('[data-annual-page="group-chat"]');
    expect(pageEl).not.toBeNull();
    const text = pageEl?.textContent ?? "";
    expect(text).toContain("多模型群聊名场面");
    expect(text).toContain("Codex");
    expect(text).toContain("全年发言 280 次");
    expect(text).toContain("群聊总导演");
    const roundtableImg = pageEl?.querySelector<HTMLImageElement>(".ar-otto-roundtable");
    expect(roundtableImg).not.toBeNull();
    expect(roundtableImg?.src.startsWith("data:image/webp;base64,")).toBe(true);
    expect(pageEl?.querySelector(".ar-page-brand svg")).not.toBeNull();
    expect(pageEl?.querySelector(".ar-page-brand")?.textContent).toContain(
      "github.com/BytePioneer-AI/codex-host",
    );

    // Desktop SVG export must neutralize the mobile 560px media query so multi-column rows never stack/clip.
    const desktopCss = buildAnnualPageExportCss(
      "@media (max-width: 560px) { .ar-relay-ribbons { grid-template-columns: 1fr; } }",
      452,
      false,
    );
    expect(desktopCss).not.toContain("@media (max-width: 560px)");
    expect(desktopCss).toContain("@media (max-width: 0px)");

    const mobileCss = buildAnnualPageExportCss(
      "@media (max-width: 560px) { .ar-relay-ribbons { grid-template-columns: 1fr; } }",
      366,
      true,
    );
    expect(mobileCss).toContain("@media (max-width: 560px)");

    controller.abort();
    dialog.close();
  });

  it("displays local immediately, scans SSH/remote peers in background, shows running state if clicked early, and renders automatically on completion", async () => {
    const controller = new AbortController();
    const localReport = makeBaseReport({
      totals: {
        ...makeBaseReport().totals,
        requests: 1200,
        inputTokens: 100_000_000,
        outputTokens: 20_000_000,
      },
    });
    const sshReport = makeBaseReport({
      totals: {
        ...makeBaseReport().totals,
        requests: 3456,
        inputTokens: 300_000_000,
        outputTokens: 50_000_000,
      },
    });
    const relayReport = makeBaseReport({
      totals: {
        ...makeBaseReport().totals,
        requests: 789,
        inputTokens: 80_000_000,
        outputTokens: 10_000_000,
      },
    });

    const sshDeferred = Promise.withResolvers<AnnualReportResult>();
    const relayDeferred = Promise.withResolvers<AnnualReportResult>();
    const callsByHost = new Map<string, number>();

    const dialog = createAnnualReportDialog({
      document,
      messages: consoleMessages("zh-CN").usageStatistics,
      locale: "zh-CN",
      timeZone: "Asia/Shanghai",
      signal: controller.signal,
      request: async (_method, _params, hostId) => {
        callsByHost.set(hostId, (callsByHost.get(hostId) ?? 0) + 1);
        if (hostId === "local") return localReport;
        if (hostId === "peer:ssh-gpu") return sshDeferred.promise;
        if (hostId === "peer:relay-mac") return relayDeferred.promise;
        throw new Error(`Unexpected host ${hostId}`);
      },
      getTargets: () => [{ hostId: "local", label: "本机" }],
      discoverTargets: async () => [
        { hostId: "peer:ssh-gpu", label: "GPU-SSH" },
        { hostId: "peer:relay-mac", label: "Mac-Relay" },
      ],
      harnessName: (id) => id,
    });

    document.body.append(dialog.element);
    dialog.open(2026);
    await flushMicrotasks();

    // 1. Local renders immediately without waiting for slow SSH / Relay peers.
    expect(dialog.element.querySelector('[data-annual-page="ticket"]')).not.toBeNull();
    expect(dialog.element.textContent).toContain("1,200");
    // Machine switcher appears with local selected and both remote peers scanning in background.
    expect(dialog.element.querySelector('[data-annual-machine-bar="true"]')).not.toBeNull();
    expect(
      dialog.element
        .querySelector('[data-annual-host="peer:ssh-gpu"] [data-annual-host-status]')
        ?.getAttribute("data-annual-host-status"),
    ).toBe("scanning");
    expect(callsByHost.get("peer:ssh-gpu")).toBe(1);
    expect(callsByHost.get("peer:relay-mac")).toBe(1);

    // 2. Relay finishes in background while user is still viewing Local -> ready dot lights up.
    relayDeferred.resolve(relayReport);
    await flushMicrotasks();
    expect(
      dialog.element
        .querySelector('[data-annual-host="peer:relay-mac"] [data-annual-host-status]')
        ?.getAttribute("data-annual-host-status"),
    ).toBe("ready");

    // 3. Clicking already-ready Relay machine renders INSTANTLY with zero extra RPC!
    dialog.element.querySelector<HTMLButtonElement>('[data-annual-host="peer:relay-mac"]')?.click();
    expect(dialog.element.textContent).toContain("789");
    expect(callsByHost.get("peer:relay-mac")).toBe(1);

    // 4. Clicking still-scanning SSH machine does NOT restart its scan; shows background running state.
    dialog.element.querySelector<HTMLButtonElement>('[data-annual-host="peer:ssh-gpu"]')?.click();
    expect(callsByHost.get("peer:ssh-gpu")).toBe(1);
    expect(dialog.element.querySelector('[data-annual-state="remote-scanning"]')).not.toBeNull();
    expect(dialog.element.textContent).toContain("GPU-SSH");

    // 5. The moment the SSH background scan finishes, it automatically renders SSH's real report!
    sshDeferred.resolve(sshReport);
    await flushMicrotasks();
    expect(dialog.element.querySelector('[data-annual-state="remote-scanning"]')).toBeNull();
    expect(dialog.element.textContent).toContain("3,456");

    // 6. Clicking "全部机器" merges all 3 ready machines (1200 + 3456 + 789 = 5445 requests).
    dialog.element.querySelector<HTMLButtonElement>('[data-annual-host="all"]')?.click();
    expect(dialog.element.textContent).toContain("5,445");

    controller.abort();
    dialog.close();
  });

  it("generates self-contained interactive share HTML and claims personal subdomain with fixed /2026 path and 30d TTL", async () => {
    const controller = new AbortController();
    const report = makeBaseReport();
    const classification = classifyAnnualReport(report);
    const messages = consoleMessages("zh-CN").usageStatistics.annualReport;
    const html = buildAnnualReportShareHtml({
      document,
      report,
      classification,
      ctx: {
        locale: "zh-CN",
        timeZone: "Asia/Shanghai",
        messages,
        harnessName: (id) => id,
        modelName: (m) => m,
        projectName: (p) => p,
      },
      theme: "day",
      // Default public share privacy: show $ spend, mask private repo names
      privacy: { hideCost: false, maskNames: true },
    });

    expect(html).toContain("<!doctype html>");
    expect(html).toContain("ars-curtain");
    expect(html).toContain("ars-ticket-upper");
    expect(html).toContain("ars-tear-seam");
    expect(html).toContain("ars-ticket-lower");
    expect(html).toContain("is-tearing");
    expect(html).not.toContain("全程由 CodexHost 在本地生成");
    expect(html).not.toContain("隐私脱敏已开启");
    expect(html).toContain('data-ars-mode="scroll"');
    expect(html).toContain("github.com/BytePioneer-AI/codex-host");
    // Shows $ spend flex while masking private repo names with middle asterisks
    expect(html).toContain("$1,842");
    expect(html).not.toContain("secret-alpha-repo");
    expect(html).not.toContain("核心项目 A");
    expect(html).toContain("w**k/se***po");
    expect(maskMiddleName("study/codex-host")).toBe("s***y/co***st");
    expect(maskMiddleName("protocol_device")).toBe("pr***ce");
    expect(maskMiddleName("codex+")).toBe("c***+");
    expect(maskMiddleName("美VPS")).toBe("美**S");
    expect(maskMiddleName("home")).toBe("h**e");
    expect(maskMiddleName("主机")).toBe("主*");
    expect(maskMiddleName("a")).toBe("*");
    expect(
      truncateDisplayText(
        "理解我们当前 codexhost 实现的多账户，以及 /Users/alice/work/study/codex-host/reference/opencodex 实现的多账户切换",
        34,
      ),
    ).toBe("理解我们当前 codexhost 实现的多...");
    expect(
      truncateDisplayText(
        "## Referenced chats with Codex: These are live references to Codex tasks, not task contents.",
        34,
      ),
    ).toBe("## Referenced chats with Codex:...");

    const claimedSubdomains: string[] = [];
    const publishedPayloads: unknown[] = [];
    let currentAccessMode: "public" | "code" = "public";
    let revokedCount = 0;

    const shareTransport: AnnualReportShareTransport = {
      getShareStatus: async () => ({
        authAvailable: true,
        officialLoggedIn: true,
        officialAccountEmail: "alice@example.com",
        officialProfile: {
          subdomains: claimedSubdomains,
          maxSubdomains: 1,
          activeShares: 0,
          maxShares: 50,
          usedBytes: 0,
          quotaBytes: 100 * 1024 * 1024,
          baseDomain: "chost.page",
        },
        cloudflareConfigured: false,
        cloudflareConfig: { configured: false, accountIdMasked: null, subdomain: null },
        shares: [],
      }),
      claimSubdomain: async (sub) => {
        claimedSubdomains.push(sub);
        return {
          subdomains: [...claimedSubdomains],
          maxSubdomains: 1,
          activeShares: 0,
          maxShares: 50,
          usedBytes: 0,
          quotaBytes: 100 * 1024 * 1024,
          baseDomain: "chost.page",
        };
      },
      createWebArtifact: async ({ title }) => ({
        artifact: {
          id: "art_01JANNUALSHARE000000000001",
          kind: "web",
          title,
          excerpt: "",
          entryPath: "index.html",
          headVersion: 1,
          fileCount: 1,
          totalBytes: 120_000,
          projectPath: null,
          originThreadId: null,
          originRoomId: null,
          sourceUiCardId: null,
          workspaceSyncPath: null,
          deletedAt: null,
          createdAt: "2026-12-29T12:00:00.000Z",
          updatedAt: "2026-12-29T12:00:00.000Z",
        },
        version: {
          version: 1,
          authorKind: "user",
          note: null,
          fileCount: 1,
          totalBytes: 120_000,
          createdAt: "2026-12-29T12:00:00.000Z",
        },
        files: [
          {
            path: "index.html",
            mediaType: "text/html",
            sha256: "a".repeat(64),
            byteLength: 120_000,
          },
        ],
      }),
      updateWebArtifact: async ({ artifactId, baseVersion }) => ({
        artifact: {
          id: artifactId,
          kind: "web",
          title: "2026 CodexHost 年度手账",
          excerpt: "",
          entryPath: "index.html",
          headVersion: baseVersion + 1,
          fileCount: 1,
          totalBytes: 120_000,
          projectPath: null,
          originThreadId: null,
          originRoomId: null,
          sourceUiCardId: null,
          workspaceSyncPath: null,
          deletedAt: null,
          createdAt: "2026-12-29T12:00:00.000Z",
          updatedAt: "2026-12-29T12:05:00.000Z",
        },
        version: {
          version: baseVersion + 1,
          authorKind: "user",
          note: null,
          fileCount: 1,
          totalBytes: 120_000,
          createdAt: "2026-12-29T12:05:00.000Z",
        },
        files: [
          {
            path: "index.html",
            mediaType: "text/html",
            sha256: "b".repeat(64),
            byteLength: 120_000,
          },
        ],
      }),
      getArtifact: async () => null,
      publishShare: async (params) => {
        publishedPayloads.push(params);
        return {
          share: {
            artifactId: params.artifactId,
            provider: "official",
            remoteRef: "ref_annual_2026",
            shareUrl: `https://${params.customSubdomain}.chost.page/${params.customPath}/`,
            accountId: "acc_1",
            titleSnapshot: "2026 CodexHost 年度手账",
            accessMode: params.accessMode,
            publishedVersion: params.version,
            revision: 1,
            expiresAt: "2027-01-28T12:00:00.000Z",
            publishedAt: "2026-12-29T12:00:00.000Z",
            updatedAt: "2026-12-29T12:00:00.000Z",
          },
        };
      },
      updateShare: async (params) => {
        currentAccessMode = params.accessMode ?? currentAccessMode;
        return {
          share: {
            artifactId: params.artifactId,
            provider: "official",
            remoteRef: params.remoteRef,
            shareUrl: `https://${params.customSubdomain}.chost.page/${params.customPath}/`,
            accountId: "acc_1",
            titleSnapshot: "2026 CodexHost 年度手账",
            accessMode: currentAccessMode,
            publishedVersion: params.version,
            revision: 2,
            expiresAt: "2027-01-28T12:00:00.000Z",
            publishedAt: "2026-12-29T12:00:00.000Z",
            updatedAt: "2026-12-29T12:06:00.000Z",
          },
          ...(currentAccessMode === "code" ? { accessCode: "k7m4" } : {}),
        };
      },
      revokeShare: async () => {
        revokedCount += 1;
        return { revoked: true };
      },
    };

    const dialog = createAnnualReportDialog({
      document,
      messages: consoleMessages("zh-CN").usageStatistics,
      locale: "zh-CN",
      timeZone: "Asia/Shanghai",
      signal: controller.signal,
      request: async () => report,
      getTargets: () => [{ hostId: "local", label: "本机" }],
      shareTransport,
      harnessName: (id) => id,
    });

    document.body.append(dialog.element);
    try {
      dialog.open(2026);
      await flushMicrotasks();

      const shareTrigger = dialog.element.querySelector<HTMLButtonElement>(
        '[data-annual-share-trigger="true"]',
      );
      expect(shareTrigger).not.toBeNull();
      shareTrigger?.click();
      await flushMicrotasks();

      // Prefilled email prefix "alice", lightweight single mask switch (no hideCost switch, no "永久存入产物库")
      expect(dialog.element.textContent).not.toContain("永久存入产物库");
      const input = dialog.element.querySelector<HTMLInputElement>(
        '[data-annual-share-subdomain-input="true"]',
      );
      expect(input?.value).toBe("alice");
      expect(
        dialog.element
          .querySelector('[data-annual-share-switch="maskNames"]')
          ?.getAttribute("aria-checked"),
      ).toBe("true");
      expect(dialog.element.querySelector('[data-annual-share-switch="hideCost"]')).toBeNull();

      // 1-click claim + create web artifact + publish on /2026/ for 30 days
      dialog.element
        .querySelector<HTMLButtonElement>('[data-annual-share-publish="true"]')
        ?.click();
      await flushMicrotasks();

      expect(claimedSubdomains).toEqual(["alice"]);
      expect(publishedPayloads).toEqual([
        expect.objectContaining({
          provider: "official",
          accessMode: "public",
          ttlDays: 30,
          customSubdomain: "alice",
          customPath: "2026",
        }),
      ]);
      expect(dialog.element.textContent).toContain("https://alice.chost.page/2026/");
      const milestone = dialog.element.querySelector(
        '[data-annual-share-milestone="first-domain"]',
      );
      expect(milestone).not.toBeNull();
      expect(milestone?.textContent).toContain("alice.chost.page");
      expect(milestone?.textContent).toContain("产物");

      // Toggle 4-char access code post-publish
      dialog.element
        .querySelector<HTMLButtonElement>('[data-annual-share-toggle-code="true"]')
        ?.click();
      await flushMicrotasks();
      expect(dialog.element.textContent).toContain("k7m4");

      // Revoke share cleanly
      dialog.element.querySelector<HTMLButtonElement>('[data-annual-share-revoke="true"]')?.click();
      await flushMicrotasks();
      expect(revokedCount).toBe(1);

      // Close share modal and verify saving PNG shows a crisp top-layer toast inside the dialog
      dialog.element.querySelector<HTMLButtonElement>('[data-annual-share-close="true"]')?.click();
      const origCreateObjectURL = URL.createObjectURL;
      const origRevokeObjectURL = URL.revokeObjectURL;
      URL.createObjectURL = vi.fn(() => "blob:mock-annual-png");
      URL.revokeObjectURL = vi.fn();
      const origGetContext = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = vi.fn(
        () =>
          new Proxy(
            {
              measureText: (t: string) => ({ width: t.length * 8 }),
              createLinearGradient: () => ({ addColorStop: vi.fn() }),
              createRadialGradient: () => ({ addColorStop: vi.fn() }),
            },
            {
              get(target, prop) {
                if (prop in target) return target[prop as keyof typeof target];
                return vi.fn();
              },
            },
          ),
      ) as unknown as typeof HTMLCanvasElement.prototype.getContext;
      const origToBlob = HTMLCanvasElement.prototype.toBlob;
      HTMLCanvasElement.prototype.toBlob = function (cb) {
        cb(new Blob(["png"], { type: "image/png" }));
      };
      try {
        dialog.element.querySelector<HTMLButtonElement>('[data-annual-dot="poster"]')?.click();
        dialog.element.querySelector<HTMLButtonElement>("[data-annual-export]")?.click();
        await flushMicrotasks();
        const toast = dialog.element.querySelector('[data-annual-toast="success"]');
        expect(toast).not.toBeNull();
        expect(toast?.textContent).toContain("已保存到「下载」文件夹");
        expect(toast?.textContent).toContain("codexhost-annual-journal-2026-day.png");
      } finally {
        URL.createObjectURL = origCreateObjectURL;
        URL.revokeObjectURL = origRevokeObjectURL;
        HTMLCanvasElement.prototype.getContext = origGetContext;
        HTMLCanvasElement.prototype.toBlob = origToBlob;
      }
    } finally {
      controller.abort();
      dialog.close();
    }
  });

  it("keeps share modal open with keyboard isolation across background remote refresh, guards transient getArtifact failures, uses publishedVersion on access toggle, and supports Cloudflare BYO shares", async () => {
    const controller = new AbortController();
    const report = makeBaseReport();
    const remoteDeferred = Promise.withResolvers<AnnualReportResult>();
    const savedStorage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => savedStorage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        savedStorage.set(k, v);
      },
      removeItem: (k: string) => {
        savedStorage.delete(k);
      },
    });
    savedStorage.set(
      "codexhost.annualReport.artifactShare.v1",
      JSON.stringify({ "2026": { artifactId: "art_existing", version: 2 } }),
    );

    let createdCount = 0;
    const updateSharePayloads: Array<Record<string, unknown>> = [];
    const publishPayloads: Array<Record<string, unknown>> = [];
    let getArtifactError: Error | null = new Error("Network timeout");
    let updateShareShouldFail = false;

    const existingDetail = {
      artifact: {
        id: "art_existing",
        kind: "web" as const,
        title: "2026 CodexHost 年度手账",
        excerpt: "",
        entryPath: "index.html",
        headVersion: 1,
        fileCount: 1,
        totalBytes: 1000,
        projectPath: null,
        originThreadId: null,
        originRoomId: null,
        sourceUiCardId: null,
        workspaceSyncPath: null,
        deletedAt: null,
        createdAt: "2026-12-29T12:00:00.000Z",
        updatedAt: "2026-12-29T12:00:00.000Z",
      },
      version: {
        version: 1,
        authorKind: "user" as const,
        note: null,
        fileCount: 1,
        totalBytes: 1000,
        createdAt: "2026-12-29T12:00:00.000Z",
      },
      files: [],
    };

    const shareTransport: AnnualReportShareTransport = {
      getShareStatus: async () => ({
        authAvailable: true,
        officialLoggedIn: true,
        officialAccountEmail: "alice@example.com",
        officialProfile: {
          subdomains: ["alice"],
          maxSubdomains: 1,
          activeShares: 1,
          maxShares: 50,
          usedBytes: 0,
          quotaBytes: 100 * 1024 * 1024,
          baseDomain: "chost.page",
        },
        cloudflareConfigured: false,
        cloudflareConfig: { configured: false, accountIdMasked: null, subdomain: null },
        shares: [
          {
            artifactId: "art_existing",
            provider: "official",
            remoteRef: "ref_existing",
            shareUrl: "https://alice.chost.page/2026/",
            accountId: "acc_1",
            titleSnapshot: "2026 CodexHost 年度手账",
            accessMode: "public",
            publishedVersion: 1,
            revision: 1,
            expiresAt: "2027-01-28T12:00:00.000Z",
            publishedAt: "2026-12-29T12:00:00.000Z",
            updatedAt: "2026-12-29T12:00:00.000Z",
          },
        ],
      }),
      claimSubdomain: async () => null,
      createWebArtifact: async () => {
        createdCount += 1;
        return existingDetail;
      },
      updateWebArtifact: async ({ baseVersion }) => ({
        ...existingDetail,
        artifact: { ...existingDetail.artifact, headVersion: baseVersion + 1 },
      }),
      getArtifact: async () => {
        if (getArtifactError) throw getArtifactError;
        return existingDetail;
      },
      publishShare: async (params) => {
        publishPayloads.push(params as unknown as Record<string, unknown>);
        return {
          share: {
            artifactId: params.artifactId,
            provider: params.provider,
            remoteRef: "ref_cf",
            shareUrl: "https://cf.example.workers.dev/",
            accountId: "cf_1",
            titleSnapshot: "2026 CodexHost 年度手账",
            accessMode: "public",
            publishedVersion: params.version,
            revision: 1,
            expiresAt: null,
            publishedAt: "2026-12-29T12:00:00.000Z",
            updatedAt: "2026-12-29T12:00:00.000Z",
          },
        };
      },
      updateShare: async (params) => {
        updateSharePayloads.push(params as unknown as Record<string, unknown>);
        if (updateShareShouldFail) throw new Error("Remote update failed");
        return {
          share: {
            artifactId: params.artifactId,
            provider: "official",
            remoteRef: params.remoteRef,
            shareUrl: "https://alice.chost.page/2026/",
            accountId: "acc_1",
            titleSnapshot: "2026 CodexHost 年度手账",
            accessMode: params.accessMode ?? "public",
            publishedVersion: params.version,
            revision: 2,
            expiresAt: "2027-01-28T12:00:00.000Z",
            publishedAt: "2026-12-29T12:00:00.000Z",
            updatedAt: "2026-12-29T12:05:00.000Z",
          },
          ...(params.accessMode === "code" ? { accessCode: "a1b2" } : {}),
        };
      },
      revokeShare: async () => ({ revoked: true }),
    };

    const dialog = createAnnualReportDialog({
      document,
      messages: consoleMessages("zh-CN").usageStatistics,
      locale: "zh-CN",
      timeZone: "Asia/Shanghai",
      signal: controller.signal,
      request: async (_method, _params, hostId) =>
        hostId === "local" ? report : remoteDeferred.promise,
      getTargets: () => [
        { hostId: "local", label: "本机" },
        { hostId: "peer:slow", label: "SlowPeer" },
      ],
      shareTransport,
      harnessName: (id) => id,
    });

    document.body.append(dialog.element);
    try {
      dialog.open(2026);
      await flushMicrotasks();

      // Open share modal while remote scan is still pending
      dialog.element
        .querySelector<HTMLButtonElement>('[data-annual-share-trigger="true"]')
        ?.click();
      await flushMicrotasks();
      expect(dialog.element.querySelector('[data-annual-share-modal="true"]')).not.toBeNull();

      // Background remote scan completes -> share modal must stay mounted
      remoteDeferred.resolve(report);
      await flushMicrotasks();
      expect(dialog.element.querySelector('[data-annual-share-modal="true"]')).not.toBeNull();

      // ArrowRight while share modal is open must NOT flip parent report page
      expect(dialog.element.querySelector('[data-annual-page="ticket"]')).not.toBeNull();
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      expect(dialog.element.querySelector('[data-annual-page="ticket"]')).not.toBeNull();

      // Transient getArtifact failure must NOT create a new artifact
      dialog.element.querySelector<HTMLButtonElement>('[data-annual-share-update="true"]')?.click();
      await flushMicrotasks();
      expect(createdCount).toBe(0);
      expect(dialog.element.textContent).toContain("Network timeout");

      // Sync bumps local version to 2, then remote update fails; toggle code must still send publishedVersion=1
      getArtifactError = null;
      updateShareShouldFail = true;
      dialog.element.querySelector<HTMLButtonElement>('[data-annual-share-update="true"]')?.click();
      await flushMicrotasks();
      updateShareShouldFail = false;
      dialog.element
        .querySelector<HTMLButtonElement>('[data-annual-share-toggle-code="true"]')
        ?.click();
      await flushMicrotasks();
      expect(updateSharePayloads.at(-1)?.version).toBe(1);

      // Escape closes ONLY the share modal, keeping parent annual report dialog open
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(dialog.element.querySelector('[data-annual-share-modal="true"]')).toBeNull();
      expect(dialog.element.hasAttribute("open")).toBe(true);

      // Cloudflare BYO: restores existing cloudflare_byo share and omits ttlDays on publish
      const cfTransport: AnnualReportShareTransport = {
        ...shareTransport,
        getShareStatus: async () => ({
          authAvailable: true,
          officialLoggedIn: false,
          officialAccountEmail: null,
          officialProfile: null,
          cloudflareConfigured: true,
          cloudflareConfig: { configured: true, accountIdMasked: "cf***1", subdomain: "me" },
          shares: [
            {
              artifactId: "art_existing",
              provider: "cloudflare_byo",
              remoteRef: "ref_cf_existing",
              shareUrl: "https://cf.example.workers.dev/",
              accountId: "cf_1",
              titleSnapshot: "2026 CodexHost 年度手账",
              accessMode: "public",
              publishedVersion: 1,
              revision: 1,
              expiresAt: null,
              publishedAt: "2026-12-29T12:00:00.000Z",
              updatedAt: "2026-12-29T12:00:00.000Z",
            },
          ],
        }),
      };
      const cfDialog = createAnnualReportDialog({
        document,
        messages: consoleMessages("zh-CN").usageStatistics,
        locale: "zh-CN",
        timeZone: "Asia/Shanghai",
        signal: controller.signal,
        request: async () => report,
        getTargets: () => [{ hostId: "local", label: "本机" }],
        shareTransport: cfTransport,
        harnessName: (id) => id,
      });
      document.body.append(cfDialog.element);
      cfDialog.open(2026);
      await flushMicrotasks();
      cfDialog.element
        .querySelector<HTMLButtonElement>('[data-annual-share-trigger="true"]')
        ?.click();
      await flushMicrotasks();
      expect(cfDialog.element.textContent).toContain("https://cf.example.workers.dev/");
      expect(cfDialog.element.textContent).toContain("托管于你的 Cloudflare");
      expect(cfDialog.element.textContent).not.toContain("30 天有效");
      cfDialog.element
        .querySelector<HTMLButtonElement>('[data-annual-share-update="true"]')
        ?.click();
      await flushMicrotasks();
      expect(publishPayloads.at(-1)?.provider).toBe("cloudflare_byo");
      expect("ttlDays" in (publishPayloads.at(-1) ?? {})).toBe(false);
      cfDialog.close();
    } finally {
      vi.unstubAllGlobals();
      controller.abort();
      dialog.close();
    }
  });

  it("exposes error status and retry on partial remote poll failure and enforces controller-wide remote concurrency", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const partialReport = makeBaseReport({ reading: { complete: false, sources: 4, read: 1 } });
    let inFlightRemote = 0;
    let maxInFlightRemote = 0;
    let failPollForR1 = true;
    const deferreds: Array<ReturnType<typeof Promise.withResolvers<AnnualReportResult>>> = [];

    const dialog = createAnnualReportDialog({
      document,
      messages: consoleMessages("zh-CN").usageStatistics,
      locale: "zh-CN",
      timeZone: "Asia/Shanghai",
      signal: controller.signal,
      request: async (_method, params, hostId) => {
        if (hostId === "local") return makeBaseReport();
        const year = (params as { year: number }).year;
        if (hostId === "peer:r1" && year === 2026) {
          if (failPollForR1) {
            failPollForR1 = false;
            return partialReport;
          }
          throw new Error("Poll dropped");
        }
        inFlightRemote += 1;
        maxInFlightRemote = Math.max(maxInFlightRemote, inFlightRemote);
        const d = Promise.withResolvers<AnnualReportResult>();
        deferreds.push(d);
        try {
          return await d.promise;
        } finally {
          inFlightRemote -= 1;
        }
      },
      getTargets: () => [
        { hostId: "local", label: "本机" },
        { hostId: "peer:r1", label: "R1" },
        { hostId: "peer:r2", label: "R2" },
        { hostId: "peer:r3", label: "R3" },
        { hostId: "peer:r4", label: "R4" },
      ],
      harnessName: (id) => id,
    });

    document.body.append(dialog.element);
    try {
      dialog.open(2026);
      await flushMicrotasks();

      // Advance poll timer so r1 fails after returning partial data
      await vi.advanceTimersByTimeAsync(1_600);
      await flushMicrotasks();
      expect(
        dialog.element
          .querySelector('[data-annual-host="peer:r1"] [data-annual-host-status]')
          ?.getAttribute("data-annual-host-status"),
      ).toBe("error");

      // Viewing r1 preserves partial data AND shows retry banner
      dialog.element.querySelector<HTMLButtonElement>('[data-annual-host="peer:r1"]')?.click();
      expect(dialog.element.querySelector('[data-annual-banner="partial-error"]')).not.toBeNull();
      expect(dialog.element.querySelector('[data-annual-retry-partial="true"]')).not.toBeNull();

      // Viewing all + switching to 2025 must never exceed MAX_REMOTE_CONCURRENCY (3)
      dialog.element.querySelector<HTMLButtonElement>('[data-annual-host="all"]')?.click();
      dialog.element.querySelector<HTMLButtonElement>('[data-annual-year="2025"]')?.click();
      await flushMicrotasks();
      expect(maxInFlightRemote).toBeLessThanOrEqual(3);
      for (const d of deferreds) d.resolve(makeBaseReport());
      await flushMicrotasks();
    } finally {
      vi.useRealTimers();
      controller.abort();
      dialog.close();
    }
  });

  it("declares -webkit-app-region: no-drag on top-layer annual report dialogs and share overlay", () => {
    const extractRule = (css: string, selector: string): string => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
      return match?.[1] ?? "";
    };

    expect(extractRule(annualReportCss, "dialog.console-annual-dialog")).toMatch(
      /-webkit-app-region:\s*no-drag\b/,
    );
    expect(extractRule(promptDialogCss, "dialog.ar-invite-dialog")).toMatch(
      /-webkit-app-region:\s*no-drag\b/,
    );
    expect(extractRule(shareDialogCss, ".ar-share-backdrop")).toMatch(
      /-webkit-app-region:\s*no-drag\b/,
    );
  });
});
