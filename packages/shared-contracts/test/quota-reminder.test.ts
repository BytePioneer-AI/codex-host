import { describe, expect, it } from "vitest";
import {
  DEFAULT_QUOTA_REMINDER_THRESHOLD,
  buildQuotaReminderDismissKey,
  evaluateLowQuotaWindows,
  normalizeQuotaReminderThreshold,
} from "../src/quota-reminder.js";

const periodLabel = (period: string | undefined): string => {
  if (period === "five_hour") return "5 小时";
  if (period === "weekly" || period === "seven_day") return "每周";
  return "配额";
};

describe("quota-reminder", () => {
  it("normalizes threshold presets with safe default", () => {
    expect(normalizeQuotaReminderThreshold(undefined)).toBe(DEFAULT_QUOTA_REMINDER_THRESHOLD);
    expect(normalizeQuotaReminderThreshold("0")).toBe(0);
    expect(normalizeQuotaReminderThreshold(10)).toBe(10);
    expect(normalizeQuotaReminderThreshold("20")).toBe(20);
    expect(normalizeQuotaReminderThreshold("30")).toBe(30);
    expect(normalizeQuotaReminderThreshold("99")).toBe(20);
    expect(normalizeQuotaReminderThreshold("bad")).toBe(20);
  });

  it("evaluates low-quota model groups strictly from existing snapshots and sorts tightest first", () => {
    const credits = {
      productUsage: [
        {
          product: "gemini-pro",
          scope: { id: "gemini", label: "Gemini Pro" },
          periodType: "five_hour" as const,
          usagePercent: 30,
          resetsAt: "2026-12-18T00:00:00Z",
        },
        {
          product: "claude",
          scope: { id: "claude", label: "Claude" },
          periodType: "five_hour" as const,
          usagePercent: 86,
          resetsAt: "2026-12-18T00:00:00Z",
        },
        {
          product: "claude-weekly",
          scope: { id: "claude", label: "Claude" },
          periodType: "weekly" as const,
          usagePercent: 95,
          resetsAt: "2026-12-24T00:00:00Z",
        },
        {
          product: "empty-pool",
          scope: { id: "empty", label: "Empty" },
          periodType: "five_hour" as const,
          usagePercent: 100,
          used: 0,
          limit: 0,
        },
        {
          product: "zero-limit-no-used",
          scope: { id: "zero-limit", label: "Zero Limit" },
          periodType: "five_hour" as const,
          usagePercent: 100,
          limit: 0,
        },
      ],
    };

    const hits = evaluateLowQuotaWindows(credits, 20, "zh-CN", periodLabel);
    expect(hits.map((item) => ({ label: item.label, remaining: item.remainingPercent }))).toEqual([
      { label: "Claude · 每周", remaining: 5 },
      { label: "Claude · 5 小时", remaining: 14 },
    ]);

    expect(evaluateLowQuotaWindows(credits, 0, "zh-CN", periodLabel)).toEqual([]);
    expect(evaluateLowQuotaWindows(undefined, 20, "zh-CN", periodLabel)).toEqual([]);
  });

  it("scopes dismissal keys to harness, account, window, and reset timestamp", () => {
    const k1 = buildQuotaReminderDismissKey({
      harnessId: "antigravity",
      accountKey: "acct-1",
      windowKey: "claude::five_hour::5 小时",
      resetsAt: "2026-12-18T00:00:00Z",
    });
    const k2 = buildQuotaReminderDismissKey({
      harnessId: "antigravity",
      accountKey: "acct-1",
      windowKey: "claude::five_hour::5 小时",
      resetsAt: "2026-12-18T05:00:00Z",
    });
    const k3 = buildQuotaReminderDismissKey({
      harnessId: "antigravity",
      accountKey: "acct-1",
      windowKey: "claude::five_hour::5 小时",
    });
    expect(k1).not.toBe(k2);
    expect(k3).toContain("|no-reset");
  });
});
