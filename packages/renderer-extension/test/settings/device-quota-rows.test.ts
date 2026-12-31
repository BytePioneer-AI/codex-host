import { describe, expect, it } from "vitest";
import { deviceQuotaResultSchema } from "@codexhost/shared-contracts";
import { groupDeviceQuotas } from "@codexhost/shared-contracts/constants";

describe("device quotas", () => {
  it("merges only identified subscriptions, keeping the live reading and separate device views", () => {
    const codex = {
      harnessId: "codex",
      harnessName: "Codex",
      subscriptionKey: "a".repeat(64),
      credits: { periodType: "daily", usedPercent: 30 },
    };
    const antigravity = {
      harnessId: "antigravity",
      harnessName: "Antigravity",
      plan: "Pro",
      subscriptionKey: "b".repeat(64),
      credits: codex.credits,
    };
    const otherAntigravity = {
      harnessId: "antigravity",
      harnessName: "Antigravity",
      plan: "Pro",
      subscriptionKey: "c".repeat(64),
      credits: codex.credits,
    };
    const anonymous = {
      harnessId: "pi",
      harnessName: "Pi",
      balance: { amount: 9, currency: "USD" },
    };
    const devices = deviceQuotaResultSchema.parse([
      {
        deviceId: "a",
        name: "Laptop",
        state: "ready",
        rows: [
          {
            ...codex,
            cachedAt: "2026-12-30T00:00:00Z",
            credits: { periodType: "daily", usedPercent: 20 },
          },
          {
            ...antigravity,
            cachedAt: "2026-12-30T00:00:00Z",
            credits: { periodType: "daily", usedPercent: 15 },
          },
          anonymous,
        ],
      },
      {
        deviceId: "b",
        name: "Workstation",
        state: "ready",
        rows: [codex, antigravity, otherAntigravity, anonymous],
      },
    ]);
    const groups = groupDeviceQuotas(devices);
    expect(groups.map((group) => group.sources)).toEqual([
      ["Laptop", "Workstation"],
      ["Laptop", "Workstation"],
      ["Laptop"],
      ["Workstation"],
      ["Workstation"],
    ]);
    expect(groups[0]?.row.credits?.usedPercent).toBe(30);
    expect(groups[1]?.row.credits?.usedPercent).toBe(30);
    expect(groupDeviceQuotas(devices.slice(0, 1))[0]?.row.credits?.usedPercent).toBe(20);
  });
});
