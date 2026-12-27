// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { hostThreadIdSchema } from "@codexhost/shared-contracts";

import {
  formatRendererContextSummary,
  formatRendererCacheHitRate,
  formatRendererCost,
  formatRendererCredits,
  formatRendererLatency,
  formatRendererPlanReset,
  formatRendererPlanWindow,
  formatRendererTokenCount,
  formatRendererTokenRate,
  mountRendererUsageControl,
  renderRendererUsageControl,
  rendererUsageHasDisplayData,
  rendererUsageMessages,
  rendererUsageControlWantsSubagents,
  sendRendererThreadUsageInspect,
} from "../src/renderer-usage-control.js";

describe("Renderer Usage localization", () => {
  it("labels API average speed without calling it generation TPS", () => {
    expect(rendererUsageHasDisplayData({ apiOutputTokensPerSecond: 82.4 })).toBe(true);
    expect(rendererUsageMessages("zh-CN")).toMatchObject({
      apiOutputSpeed: "API 平均速度",
      apiOutputSpeedDescription: expect.stringContaining("含首字等待"),
    });
    expect(rendererUsageMessages("en")).toMatchObject({
      apiOutputSpeed: "API average speed",
      apiOutputSpeedDescription: expect.stringContaining("including first-token wait"),
    });
  });
  it("shows credit-only and context-only data without dollar conversion", () => {
    expect(rendererUsageHasDisplayData({ totalCredits: 0.05 })).toBe(true);
    expect(rendererUsageHasDisplayData({ contextUsagePercent: 9.5 })).toBe(true);
    expect(formatRendererCredits(0.058778444510779446)).toBe("0.059 credits");
    expect(formatRendererCredits(0.00001)).toBe("<0.001 credits");
    expect(formatRendererCredits(0)).toBe("0 credits");
    expect(rendererUsageMessages("zh-CN").recordedCredits).toBe("已记录消耗");
  });
  it("uses Chinese copy only for the Chinese settings locale", () => {
    expect(rendererUsageMessages("zh-CN")).toMatchObject({
      usage: "用量",
      context: "上下文",
      latestCacheHit: "最近缓存命中（CH）",
      inputOutput: "输入 / 输出",
      sessionCostEstimate: "费用估算",
    });
    expect(formatRendererTokenRate(42.5, "zh-CN")).toBe("42.5 tok/s");
    expect(rendererUsageMessages("en")).toMatchObject({
      usage: "Usage",
      context: "Context",
      latestCacheHit: "Latest cache hit (CH)",
      inputOutput: "Input / output",
      sessionCostEstimate: "Cost estimate",
    });
    expect(formatRendererTokenRate(42.5, "en")).toBe("42.5 tok/s");
  });
});

describe("Renderer Usage token-count formatting", () => {
  it("switches units at the exact K, M, and B thresholds", () => {
    expect(formatRendererTokenCount(999)).toBe("999");
    expect(formatRendererTokenCount(1_000)).toBe("1K");
    expect(formatRendererTokenCount(999_999)).toBe("1000K");
    expect(formatRendererTokenCount(1_000_000)).toBe("1M");
    expect(formatRendererTokenCount(162_108_400)).toBe("162.1M");
    expect(formatRendererTokenCount(999_999_999)).toBe("1000M");
    expect(formatRendererTokenCount(1_000_000_000)).toBe("1B");
    expect(formatRendererTokenCount(-1_250_000_000)).toBe("-1.3B");
  });
});

describe("Renderer Usage context-summary formatting", () => {
  it("shows the used percentage and the context window", () => {
    expect(formatRendererContextSummary(15_000, 934_500)).toBe("1.6% / 934.5K");
  });
});

describe("Renderer Usage plan-window formatting", () => {
  it("formats a used percent with no reset", () => {
    expect(formatRendererPlanWindow(45)).toBe("45%");
  });

  it("formats a used percent with a localized reset time", () => {
    const formatted = formatRendererPlanWindow(45, 1_756_130_400);
    expect(formatted.startsWith("45%")).toBe(true);
    expect(formatted).toContain("·");
  });

  it("formats an invalid reset timestamp as an empty string", () => {
    expect(formatRendererPlanReset(Number.NaN)).toBe("");
  });
});

describe("Renderer Usage Claude plan windows", () => {
  it("does not show Usage for a plan-only snapshot", () => {
    expect(rendererUsageHasDisplayData({ planFiveHourUsedPercent: 45 })).toBe(false);
    expect(rendererUsageHasDisplayData({ planSevenDayUsedPercent: 12 })).toBe(false);
  });
});

describe("Renderer Usage native Codex snapshots", () => {
  it("keeps token-only native snapshots eligible for the left Usage popover", () => {
    expect(
      rendererUsageHasDisplayData({
        totalTokens: 12_345,
        inputTokens: 10_000,
        outputTokens: 2_345,
      }),
    ).toBe(true);
    expect(rendererUsageHasDisplayData(null)).toBe(false);
  });
});

describe("Renderer Usage Host metering", () => {
  it("shows session cache rate and time to first output on their own", () => {
    expect(rendererUsageHasDisplayData({ sessionCacheHitRatePercent: 40 })).toBe(true);
    expect(rendererUsageHasDisplayData({ sessionOutputTokensPerSecond: 40 })).toBe(true);
    expect(rendererUsageHasDisplayData({ sessionOutputTokensPerSecond: 0 })).toBe(true);
    expect(rendererUsageHasDisplayData({ timeToFirstOutputMs: 900 })).toBe(true);
  });
  it("formats latency in ms below one second and seconds above", () => {
    expect(formatRendererLatency(840)).toBe("840ms");
    expect(formatRendererLatency(1_250)).toBe("1.3s");
    expect(formatRendererLatency(2_000, "zh-CN")).toBe("2 秒");
    expect(formatRendererLatency(840, "zh-CN")).toBe("840 毫秒");
  });
  it("labels the Host-metered rows in Chinese", () => {
    expect(rendererUsageMessages("zh-CN")).toMatchObject({
      sessionCacheHit: "平均缓存命中",
      timeToFirstOutput: "首 token（TTFT）",
      outputSpeed: "输出速度（TPS）",
      averageOutputSpeed: "平均输出速度（TPS）",
    });
  });
});

describe("Renderer Usage compact formats", () => {
  it("rounds fast rates and keeps cents above one dollar", () => {
    expect(formatRendererTokenRate(232.4)).toBe("232 tok/s");
    expect(formatRendererTokenRate(9.14)).toBe("9.1 tok/s");
    expect(formatRendererCost(12.232)).toBe("$12.23");
    expect(formatRendererCost(0.217)).toBe("$0.217");
    expect(formatRendererCacheHitRate(96.54)).toBe("96.5%");
  });
});

describe("Renderer Usage subagent rollup toggle and breakdown", () => {
  it("toggles rolled-up tokens and cost while keeping context, CH, TPS, and TTFT on the current session", () => {
    window.localStorage.removeItem("codexhost.usagePopover.includeSubagents");
    const control = mountRendererUsageControl("composer-subagent-test", "en");
    document.body.append(control.root);
    try {
      const usage = {
        inputTokens: 100_000,
        cachedInputTokens: 80_000,
        outputTokens: 20_000,
        totalTokens: 120_000,
        totalCostUsd: 10,
        costSource: "publicPrice" as const,
        cacheHitRatePercent: 95,
        outputTokensPerSecond: 120,
        timeToFirstOutputMs: 420,
        contextUsedTokens: 40_000,
        contextWindowTokens: 100_000,
      };
      const rollup = {
        subagentCount: 2,
        inputTokens: 180_000,
        cachedInputTokens: 120_000,
        outputTokens: 40_000,
        totalTokens: 220_000,
        totalCostUsd: 18,
        costSource: "publicPrice" as const,
        incomplete: false,
        self: {
          inputTokens: 100_000,
          outputTokens: 20_000,
          totalTokens: 120_000,
          totalCostUsd: 10,
          costSource: "publicPrice" as const,
        },
        subagents: [
          {
            threadId: "sub-a",
            parentThreadId: "root",
            depth: 1,
            title: "Subagent A",
            inputTokens: 50_000,
            outputTokens: 12_000,
            totalTokens: 62_000,
            totalCostUsd: 5,
            costSource: "publicPrice" as const,
          },
          {
            threadId: "sub-b",
            parentThreadId: "sub-a",
            depth: 2,
            title: "Subagent B",
            inputTokens: 30_000,
            outputTokens: 8_000,
            totalTokens: 38_000,
            totalCostUsd: 3,
            costSource: "publicPrice" as const,
          },
        ],
      };

      renderRendererUsageControl(control, usage, "en", rollup);
      expect(rendererUsageControlWantsSubagents(control)).toBe(false);
      control.trigger.click();
      expect(rendererUsageControlWantsSubagents(control)).toBe(true);
      // jsdom does not implement `:popover-open`, so simulate an open popover's visibility for focus tests.
      control.popover.style.display = "block";
      expect(control.label.textContent).toBe("CH 95% · 120 tok/s · $10.00");
      const toggle = control.popover.querySelector<HTMLButtonElement>(
        "[data-codexhost-usage-subagents-toggle]",
      );
      expect(toggle?.getAttribute("aria-pressed")).toBe("false");

      toggle!.focus();
      toggle!.click();
      expect(document.activeElement).toBe(
        control.popover.querySelector("[data-codexhost-usage-subagents-toggle]"),
      );
      expect(control.label.textContent).toBe("CH 95% · 120 tok/s · $18.00");
      expect(control.popover.textContent).toContain("40% / 100K");
      expect(control.popover.textContent).toContain("120 tok/s");
      expect(control.popover.textContent).toContain("420ms");
      expect(control.popover.textContent).toContain("220K");

      const breakdownToggle = control.popover.querySelector<HTMLButtonElement>(
        "[data-codexhost-usage-breakdown-toggle]",
      );
      expect(breakdownToggle?.getAttribute("aria-expanded")).toBe("false");
      breakdownToggle!.focus();
      breakdownToggle!.click();
      expect(document.activeElement).toBe(
        control.popover.querySelector("[data-codexhost-usage-breakdown-toggle]"),
      );
      const breakdown = control.popover.querySelector<HTMLElement>(
        "[data-codexhost-usage-breakdown]",
      );
      expect(breakdown?.textContent).toContain("This session");
      expect(breakdown?.textContent).toContain("$10.00");
      expect(breakdown?.textContent).toContain("Subagent A");
      expect(breakdown?.textContent).toContain("$5.00");
      expect(breakdown?.textContent).toContain("Subagent B");
      expect(breakdown?.textContent).toContain("$3.00");
      breakdown!.scrollTop = 42;

      renderRendererUsageControl(control, usage, "en", {
        ...rollup,
        totalCostUsd: 15,
        incomplete: true,
        incompleteSubagentCount: 1,
        unpricedModels: ["mystery-model"],
        subagents: [
          ...rollup.subagents,
          {
            threadId: "sub-unpriced",
            parentThreadId: "root",
            depth: 1,
            title: "Unpriced Sub",
            totalTokens: 20_000,
            incomplete: true,
          },
        ],
      });
      expect(
        control.popover.querySelector<HTMLElement>("[data-codexhost-usage-breakdown]")?.scrollTop,
      ).toBe(42);
      expect(document.activeElement).toBe(
        control.popover.querySelector("[data-codexhost-usage-breakdown-toggle]"),
      );
      expect(control.label.textContent).toBe("CH 95% · 120 tok/s · ≥$15.00");
      expect(control.popover.textContent).toContain("Incomplete: 1 subagent(s) missing or partial");
      expect(control.popover.textContent).toContain("Not priced: mystery-model");
      // Unpriced contribution with known tokens still displays the Incomplete badge on its row.
      expect(control.popover.textContent).toContain("20K · Incomplete");
    } finally {
      window.localStorage.removeItem("codexhost.usagePopover.includeSubagents");
      control.dispose();
    }
  });

  it("only caches legacy Host fallback after the retry without includeSubagents succeeds", async () => {
    const calls: unknown[] = [];
    const modernManager = {
      async sendRequest(_method: string, params: unknown) {
        calls.push(params);
        const record = params as { threadId: string; refresh?: string };
        if (record.refresh === "exact") {
          throw Object.assign(
            new Error("Exact Usage refresh is only available for External Threads"),
            {
              code: -32602,
            },
          );
        }
        return { threadId: record.threadId, usage: null };
      },
    };
    const threadId = hostThreadIdSchema.parse("official-thread");
    await expect(
      sendRendererThreadUsageInspect(modernManager, "codexhost/thread/usage/inspect", {
        threadId,
        refresh: "exact",
        includeSubagents: true,
      }),
    ).rejects.toThrow(/Exact Usage refresh/);

    await sendRendererThreadUsageInspect(modernManager, "codexhost/thread/usage/inspect", {
      threadId,
      includeSubagents: true,
    });
    expect(calls).toEqual([
      { threadId: "official-thread", refresh: "exact", includeSubagents: true },
      { threadId: "official-thread", refresh: "exact" },
      { threadId: "official-thread", includeSubagents: true },
    ]);
  });
});
