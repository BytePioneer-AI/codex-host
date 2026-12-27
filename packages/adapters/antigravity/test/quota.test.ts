import { describe, expect, it } from "vitest";

import {
  parseAntigravityUsageCommand,
  projectAntigravityQuota,
  readAntigravityUsageCommand,
} from "../src/quota.js";

describe("Antigravity quota parsing", () => {
  const fetchedAt = "2026-12-26T12:00:00.000Z";

  it("skips disabled buckets so exhausted weekly groups do not report a 100%-remaining 5h window", () => {
    const command = {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              {
                id: "gemini-weekly",
                window: "weekly",
                remaining_fraction: 0.45,
                reset_time: "2026-12-27T10:06:00Z",
              },
              {
                id: "gemini-5h",
                window: "5h",
                disabled: false,
                remaining_fraction: 0.86,
                reset_time: "2026-12-26T16:50:00Z",
              },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              {
                id: "3p-weekly",
                window: "weekly",
                remaining_fraction: 0,
                reset_time: "2026-12-28T04:50:11Z",
              },
              {
                id: "3p-5h",
                window: "5h",
                disabled: true,
                remaining_fraction: 1,
              },
            ],
          },
        ],
      },
    };

    const reading = readAntigravityUsageCommand(command, fetchedAt);
    expect(reading?.buckets).toHaveLength(3);
    expect(
      reading?.buckets.some((bucket) => bucket.product.includes("Claude and GPT models · 5-hour")),
    ).toBe(false);

    const accountSnapshot = projectAntigravityQuota(reading!);
    expect(accountSnapshot).toEqual({
      label: "Gemini Models · 5-hour window",
      scope: {
        id: "Gemini Models",
        label: "Gemini Models",
        localizations: { es: { label: "Modelos Gemini" }, "zh-CN": { label: "Gemini 模型" } },
      },
      usedPercent: 14,
      periodType: "five_hour",
      resetsAt: "2026-12-26T16:50:00Z",
      fetchedAt,
      productUsage: [
        {
          product: "Gemini Models · Weekly window",
          periodType: "weekly",
          scope: {
            id: "Gemini Models",
            label: "Gemini Models",
            localizations: { es: { label: "Modelos Gemini" }, "zh-CN": { label: "Gemini 模型" } },
          },
          usagePercent: 55,
          resetsAt: "2026-12-27T10:06:00Z",
        },
        {
          product: "Claude and GPT models · Weekly window",
          periodType: "weekly",
          scope: {
            id: "Claude and GPT models",
            label: "Claude and GPT models",
            localizations: {
              es: { label: "Modelos Claude y GPT" },
              "zh-CN": { label: "Claude 与 GPT 模型" },
            },
          },
          usagePercent: 100,
          resetsAt: "2026-12-28T04:50:11Z",
        },
      ],
    });

    const claudeSnapshot = projectAntigravityQuota(reading!, "claude-opus-4-6");
    expect(claudeSnapshot).toMatchObject({
      label: "Claude and GPT models · Weekly window",
      scope: { id: "Claude and GPT models" },
      usedPercent: 100,
      periodType: "weekly",
      resetsAt: "2026-12-28T04:50:11Z",
    });
    expect(claudeSnapshot?.productUsage?.map((entry) => entry.product)).toEqual([
      "Gemini Models · 5-hour window",
      "Gemini Models · Weekly window",
    ]);
  });

  it("returns null when every bucket in the usage payload is disabled", () => {
    const command = {
      name: "usage",
      data: {
        groups: [
          {
            name: "Claude and GPT models",
            buckets: [{ id: "3p-5h", window: "5h", disabled: true, remaining_fraction: 1 }],
          },
        ],
      },
    };

    expect(parseAntigravityUsageCommand(command, fetchedAt)).toBeNull();
  });
});
