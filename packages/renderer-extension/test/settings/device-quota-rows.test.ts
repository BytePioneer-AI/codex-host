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
    const other = {
      harnessId: "antigravity",
      harnessName: "Antigravity",
      plan: "Pro",
      credits: codex.credits,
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
          other,
        ],
      },
      { deviceId: "b", name: "Workstation", state: "ready", rows: [codex, other] },
    ]);
    const groups = groupDeviceQuotas(devices);
    expect(groups.map((group) => group.sources)).toEqual([
      ["Laptop", "Workstation"],
      ["Laptop"],
      ["Workstation"],
    ]);
    expect(groups[0]?.row.credits?.usedPercent).toBe(30);
    expect(groupDeviceQuotas(devices.slice(0, 1))[0]?.row.credits?.usedPercent).toBe(20);
  });
});
