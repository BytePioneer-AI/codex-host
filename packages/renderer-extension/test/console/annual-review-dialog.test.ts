// @vitest-environment jsdom
import {
  ANNUAL_REVIEW_METHOD,
  type AnnualReviewParams,
  type AnnualReviewResult,
} from "@codexhost/shared-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createAnnualReviewDialog,
  type AnnualReviewScope,
} from "../../src/console/annual-review-dialog.js";
import { buildAnnualReviewPosterModel } from "../../src/console/annual-review-format.js";
import { annualReviewMessages } from "../../src/console/annual-review-messages.js";
import { renderAnnualReviewPosterToCanvas } from "../../src/console/annual-review-poster.js";
import { createEmptyAnnualReviewResult } from "../../src/console/usage/annual-review-merge.js";

function makeRichReview(overrides: Partial<AnnualReviewResult> = {}): AnnualReviewResult {
  const base = createEmptyAnnualReviewResult(overrides.year ?? 2026, 1_798_000_000_000);
  const hourlyByWeekday = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => 0));
  // Sunday (index 0) at 02:00 -> 14 requests; Monday (index 1) at 22:00 -> 48 requests
  hourlyByWeekday[0]![2] = 14;
  hourlyByWeekday[1]![22] = 48;
  hourlyByWeekday[3]![14] = 26;

  const hourlyTotals = Array.from({ length: 24 }, (_, h) =>
    hourlyByWeekday.reduce((sum, row) => sum + (row[h] ?? 0), 0),
  );
  const weekdayTotals = hourlyByWeekday.map((row) => row.reduce((sum, val) => sum + val, 0));

  const monthly = base.activity.monthly.map((m, idx) => ({
    ...m,
    requests: (idx + 1) * 15,
    inputTokens: (idx + 1) * 1_000_000,
    outputTokens: (idx + 1) * 200_000,
    cacheReadTokens: (idx + 1) * 700_000,
    cacheWriteTokens: (idx + 1) * 50_000,
    totalTokens: (idx + 1) * 1_200_000,
    costUsd: (idx + 1) * 18.5,
    topHarness: idx % 2 === 0 ? "claude-code" : "codex",
    topModel: idx % 2 === 0 ? "claude-sonnet-4" : "gpt-5.2",
  }));

  return {
    ...base,
    year: overrides.year ?? 2026,
    availableYears: [2026, 2025],
    coverage: {
      coveredHarnesses: [
        { id: "claude-code", name: "Claude Code", hasData: true },
        { id: "codex", name: "Codex", hasData: true },
        { id: "pi", name: "Pi", hasData: false },
      ],
      earliestRecordedAtMs: Date.UTC(2026, 0, 5),
      latestRecordedAtMs: Date.UTC(2026, 11, 20),
      partialDataNotice: false,
      failures: [],
    },
    activity: {
      firstSeenAtMs: Date.UTC(2025, 8, 12),
      yearFirstActiveDate: "2026-01-05",
      yearLastActiveDate: "2026-12-20",
      activeDays: 214,
      longestStreakDays: 19,
      longestStreakRange: { start: "2026-06-01", end: "2026-06-19" },
      busiestDay: {
        date: "2026-11-11",
        requests: 95,
        totalTokens: 14_200_000,
        costUsd: 42.5,
      },
      monthly,
    },
    rhythm: {
      hourlyByWeekday,
      hourlyTotals,
      weekdayTotals,
      peakHour: 22,
      peakWeekday: 1,
      lateNightRequests: 14,
      lateNightShare: 14 / 88,
      archetype: "night_owl",
    },
    usage: {
      requests: 1_240,
      inputTokens: 82_000_000,
      outputTokens: 11_600_000,
      cacheReadTokens: 58_000_000,
      cacheWriteTokens: 4_000_000,
      totalTokens: 93_600_000,
      costUsd: 1_234.5,
      cacheHitRate: 0.707,
      estimatedCacheSavingsUsd: 320.0,
      byHarness: [
        {
          harness: "claude-code",
          requests: 780,
          inputTokens: 54_000_000,
          outputTokens: 7_000_000,
          cacheReadTokens: 40_000_000,
          cacheWriteTokens: 3_000_000,
          totalTokens: 61_000_000,
          costUsd: 820.25,
          activeDays: 180,
          topModel: "claude-sonnet-4",
          firstActiveMonth: 1,
          shareOfTokens: 61_000_000 / 93_600_000,
          shareOfRequests: 780 / 1_240,
        },
        {
          harness: "codex",
          requests: 460,
          inputTokens: 28_000_000,
          outputTokens: 4_600_000,
          cacheReadTokens: 18_000_000,
          cacheWriteTokens: 1_000_000,
          totalTokens: 32_600_000,
          costUsd: 414.25,
          activeDays: 142,
          topModel: "gpt-5.2",
          firstActiveMonth: 2,
          shareOfTokens: 32_600_000 / 93_600_000,
          shareOfRequests: 460 / 1_240,
        },
      ],
      byModel: [
        {
          model: "claude-sonnet-4",
          label: "Claude Sonnet 4",
          harness: "claude-code",
          requests: 780,
          totalTokens: 61_000_000,
          costUsd: 820.25,
          shareOfTokens: 61_000_000 / 93_600_000,
        },
        {
          model: "gpt-5.2",
          label: "GPT-5.2",
          harness: "codex",
          requests: 460,
          totalTokens: 32_600_000,
          costUsd: 414.25,
          shareOfTokens: 32_600_000 / 93_600_000,
        },
      ],
    },
    collaboration: {
      externalThreads: 168,
      totalTurns: 1_890,
      delegatedSubsessions: 42,
      topDelegationPairs: [
        { fromHarness: "codex", toHarness: "claude-code", count: 29 },
        { fromHarness: "claude-code", toHarness: "codex", count: 13 },
      ],
      subagentTokenShare: 0.24,
      groupRooms: 8,
      groupTurns: 112,
      topRoles: [
        { slug: "architect", name: "System Architect", avatar: null, count: 19 },
        { slug: "reviewer", name: "Code Reviewer", avatar: null, count: 14 },
      ],
      topProjects: [
        {
          name: "secret-repo",
          activeDays: 110,
          sessions: 88,
          totalTokens: 54_000_000,
          costUsd: 710.0,
        },
      ],
      longestSession: {
        title: "Confidential Launch Plan",
        harness: "claude-code",
        turns: 74,
        durationMs: 11_400_000,
        date: "2026-10-18",
      },
      installedExtensionsCount: 5,
      customRolesCount: 3,
    },
    ...overrides,
  };
}

function makeScope(overrides: Partial<AnnualReviewScope> = {}): AnnualReviewScope {
  return {
    hostIds: ["local"],
    scopeLabel: "This machine",
    isAllHosts: false,
    hostLabel: (id) => (id === "local" ? "This machine" : `Host ${id}`),
    harnessNames: new Map([
      ["claude-code", "Claude Code"],
      ["codex", "Codex"],
    ]),
    ...overrides,
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("annual-review-dialog", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  it("merges multiple online hosts in parallel and surfaces partial host failures", async () => {
    const calls: { method: string; params: AnnualReviewParams; hostId: string }[] = [];
    const request = vi.fn(async (method: string, params: unknown, hostId: string) => {
      calls.push({ method, params: params as AnnualReviewParams, hostId });
      if (hostId === "remote-down") throw new Error("timeout");
      return makeRichReview({ year: 2026 });
    });

    const controller = new AbortController();
    const dialog = createAnnualReviewDialog(
      document,
      annualReviewMessages("en"),
      request,
      "en-US",
      controller.signal,
    );
    document.body.append(dialog.element);

    dialog.open(
      makeScope({
        hostIds: ["local", "remote-b", "remote-down"],
        scopeLabel: "All machines",
        isAllHosts: true,
      }),
      2026,
    );
    await flushMicrotasks();

    expect(calls).toHaveLength(3);
    expect(calls.every((c) => c.method === ANNUAL_REVIEW_METHOD)).toBe(true);
    expect(calls.every((c) => c.params.year === 2026)).toBe(true);
    expect(
      calls.every((c) => c.params.timezoneOffsetMinutes === new Date().getTimezoneOffset()),
    ).toBe(true);

    // Merged requests from 2 successful hosts: 1240 * 2 = 2,480
    expect(dialog.element.textContent).toContain("2,480");
    // Partial failure warning names the failed machine without blocking the review
    expect(dialog.element.querySelector(".console-annual-warning")?.textContent).toContain(
      "Host remote-down",
    );
    controller.abort();
  });

  it("navigates across all 6 chapters via buttons, progress steps, and keyboard, and switches year", async () => {
    const request = vi.fn(async (_method: string, params: unknown) => {
      const p = params as AnnualReviewParams;
      return makeRichReview({ year: p.year ?? 2026 });
    });

    const controller = new AbortController();
    const dialog = createAnnualReviewDialog(
      document,
      annualReviewMessages("zh-CN"),
      request,
      "zh-CN",
      controller.signal,
    );
    document.body.append(dialog.element);

    dialog.open(makeScope({ scopeLabel: "本机" }), 2026);
    await flushMicrotasks();

    expect(dialog.element.querySelector("[data-annual-slide='0']")).not.toBeNull();

    // Start CTA moves to Chapter 1 (Arsenal)
    dialog.element.querySelector<HTMLButtonElement>("[data-annual-start]")?.click();
    expect(dialog.element.querySelector("[data-annual-slide='1']")).not.toBeNull();
    expect(dialog.element.textContent).toContain("Claude Code");

    // Keyboard ArrowRight moves to Chapter 2 (Compute)
    dialog.element.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
    );
    expect(dialog.element.querySelector("[data-annual-slide='2']")).not.toBeNull();

    // Jump directly to Chapter 3 (Circadian Clock 7x24 heatmap) via progress rail
    dialog.element.querySelector<HTMLButtonElement>("[data-annual-step='3']")?.click();
    const slide3 = dialog.element.querySelector("[data-annual-slide='3']");
    expect(slide3).not.toBeNull();
    // Monday-first row order: first heatmap cell is weekday=1 (Monday), last row starts with weekday=0 (Sunday)
    const cells = slide3?.querySelectorAll<HTMLButtonElement>(".console-annual-heatmap__cell");
    expect(cells?.length).toBe(7 * 24);
    expect(cells?.[0]?.dataset.weekday).toBe("1");
    expect(cells?.[6 * 24]?.dataset.weekday).toBe("0");

    // Year switch to 2025 triggers new request
    dialog.element.querySelector<HTMLButtonElement>("[data-annual-year-option='2025']")?.click();
    await flushMicrotasks();
    expect(request).toHaveBeenCalledTimes(2);
    expect((request.mock.calls[1]?.[1] as AnnualReviewParams).year).toBe(2025);

    // Escape closes the dialog
    dialog.element.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(dialog.element.hasAttribute("open")).toBe(false);
    controller.abort();
  });

  it("renders empty state cleanly when the selected year has no recorded activity", async () => {
    const request = vi.fn(async () => createEmptyAnnualReviewResult(2024));
    const controller = new AbortController();
    const dialog = createAnnualReviewDialog(
      document,
      annualReviewMessages("en"),
      request,
      "en-US",
      controller.signal,
    );
    document.body.append(dialog.element);

    dialog.open(makeScope(), 2024);
    await flushMicrotasks();

    expect(dialog.element.querySelector("[data-annual-state='empty']")).not.toBeNull();
    expect(dialog.element.textContent).toContain("No recorded activity in 2024");
    controller.abort();
  });

  it("filters project names, exact costs, and session titles from both poster DOM and Canvas draw calls", async () => {
    const review = makeRichReview({ year: 2026 });
    const request = vi.fn(async () => review);
    const controller = new AbortController();
    const dialog = createAnnualReviewDialog(
      document,
      annualReviewMessages("en"),
      request,
      "en-US",
      controller.signal,
    );
    document.body.append(dialog.element);

    dialog.open(makeScope(), 2026);
    await flushMicrotasks();

    // Jump to Chapter 5 (Poster)
    dialog.element.querySelector<HTMLButtonElement>("[data-annual-step='5']")?.click();
    const posterBefore = dialog.element.querySelector("[data-annual-poster]")?.textContent ?? "";
    expect(posterBefore).toContain("secret-repo");
    expect(posterBefore).toContain("$1,234.50");
    expect(posterBefore).toContain("$320.00");
    expect(posterBefore).toContain("Confidential Launch Plan");

    // Toggle all 3 privacy switches ON
    dialog.element
      .querySelector<HTMLButtonElement>("[data-annual-privacy='hideProjectNames']")
      ?.click();
    dialog.element.querySelector<HTMLButtonElement>("[data-annual-privacy='hideCost']")?.click();
    dialog.element
      .querySelector<HTMLButtonElement>("[data-annual-privacy='hideSessionTitles']")
      ?.click();

    const posterAfter = dialog.element.querySelector("[data-annual-poster]")?.textContent ?? "";
    expect(posterAfter).not.toContain("secret-repo");
    expect(posterAfter).not.toContain("$1,234.50");
    expect(posterAfter).not.toContain("$320.00");
    expect(posterAfter).not.toContain("Confidential Launch Plan");
    expect(posterAfter).not.toContain("$");

    // Also verify the offline 2x Canvas renderer receives zero redacted strings in fillText()
    const drawnTexts: string[] = [];
    const fakeCtx = {
      scale: vi.fn(),
      fillRect: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      beginPath: vi.fn(),
      closePath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      arcTo: vi.fn(),
      arc: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
      clip: vi.fn(),
      translate: vi.fn(),
      createRadialGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
      measureText: vi.fn((text: string) => ({ width: text.length * 7 })),
      fillText: vi.fn((text: string) => {
        drawnTexts.push(text);
      }),
      font: "",
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      lineCap: "butt",
      textAlign: "left",
      textBaseline: "top",
      shadowColor: "",
      shadowBlur: 0,
      shadowOffsetX: 0,
      shadowOffsetY: 0,
    };
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (
      this: HTMLCanvasElement,
      type: string,
    ) {
      if (type === "2d") return fakeCtx as unknown as CanvasRenderingContext2D;
      return origGetContext.call(this, type as "2d");
    });

    const sanitizedModel = buildAnnualReviewPosterModel({
      data: review,
      messages: annualReviewMessages("en"),
      locale: "en-US",
      privacy: {
        hideProjectNames: true,
        hideCost: true,
        hideSessionTitles: true,
      },
      scopeLabel: "This machine",
      harnessName: (id) => id,
    });
    const canvas = renderAnnualReviewPosterToCanvas({
      model: sanitizedModel,
      theme: "dark",
      scale: 2,
      document,
    });

    expect(canvas.width).toBeGreaterThan(800);
    expect(canvas.height).toBeGreaterThan(1000);
    const joinedCanvasText = drawnTexts.join("\n");
    expect(joinedCanvasText).toContain("2026");
    expect(joinedCanvasText).not.toContain("secret-repo");
    expect(joinedCanvasText).not.toContain("$1,234.50");
    expect(joinedCanvasText).not.toContain("$320.00");
    expect(joinedCanvasText).not.toContain("Confidential Launch Plan");
    expect(joinedCanvasText).not.toContain("$");

    controller.abort();
  });
});
