import { describe, expect, it, vi } from "vitest";

import { projectQoderAccount } from "../src/qoder-account.js";
import { QoderAdapter } from "../src/qoder-adapter.js";
import type { QoderQuery } from "../src/qoder-sdk-types.js";

describe("Qoder account quota", () => {
  it("queries native quota and identity, closes the probe, and isolates failures", async () => {
    const getUsageInfo = vi.fn(async (): Promise<unknown> => ({
      userQuota: { used: 20, total: 100, percentage: 20 },
    }));
    const accountInfo = vi.fn(async () => ({ email: "dev@example.com" }));
    const close = vi.fn(async () => undefined);
    const iterator = vi.fn(() => ({
      next: async () => ({ done: true as const, value: undefined }),
    }));
    const probe: QoderQuery = {
      getUsageInfo,
      accountInfo,
      close,
      interrupt: async () => undefined,
      [Symbol.asyncIterator]: iterator,
    };
    const queryFactory = vi.fn(() => probe);
    const adapter = new QoderAdapter({
      environment: {},
      queryFactory,
      resolveExecutable: () => "/test/qodercli",
    });
    await expect(adapter.inspectAccount()).resolves.toMatchObject({
      email: "dev@example.com",
      credits: { usedPercent: 20 },
    });
    expect(getUsageInfo).toHaveBeenCalledOnce();
    expect(accountInfo).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(iterator).not.toHaveBeenCalled();
    getUsageInfo.mockRejectedValueOnce(new Error("native quota unavailable"));
    await expect(adapter.inspectAccount()).resolves.toBeNull();
    expect(close).toHaveBeenCalledTimes(2);
  });

  it("projects plan credits and a shared package without inventing a percent", () => {
    expect(
      projectQoderAccount(
        {
          userQuota: { used: 20, total: 100, percentage: 20, unit: "credits" },
          orgResourcePackage: { available: true, used: 1, cap: 4, percentage: 25 },
          userType: "pro",
        },
        { email: "dev@example.com" },
      ),
    ).toMatchObject({
      email: "dev@example.com",
      plan: "pro",
      credits: {
        used: 20,
        limit: 100,
        unit: "credits",
        label: "Plan credits",
        productUsage: [{ product: "Shared resource credits", used: 1, limit: 4, unit: "credits" }],
      },
    });
    expect(projectQoderAccount({}, {})).toBeNull();
  });

  it("keeps a zero plan cap instead of dropping the quantity", () => {
    expect(
      projectQoderAccount(
        {
          userType: "teams",
          userQuota: { used: 0, total: 0, percentage: 0, unit: "credits" },
          orgResourcePackage: {
            available: true,
            used: 3,
            cap: 26000,
            percentage: 1,
            unit: "credits",
          },
        },
        { email: "dev@example.com" },
      ),
    ).toMatchObject({
      plan: "teams",
      credits: {
        used: 0,
        limit: 0,
        unit: "credits",
        label: "Plan credits",
        usedPercent: 0,
        productUsage: [
          {
            product: "Shared resource credits",
            used: 3,
            limit: 26000,
            unit: "credits",
            usagePercent: 1,
          },
        ],
      },
    });
  });

  it("projects expiresAt into resetsAt across timestamp formats and drops sentinel far-future dates", () => {
    const msReset = projectQoderAccount(
      {
        expiresAt: 1799552308000,
        userQuota: { used: 228, total: 2610, percentage: 9, unit: "credits" },
      },
      {},
    );
    expect(msReset?.credits?.resetsAt).toBe(new Date(1799552308000).toISOString());

    const secReset = projectQoderAccount(
      {
        expiresAt: 1799552308,
        userQuota: { used: 10, total: 100, percentage: 10, unit: "credits" },
      },
      {},
    );
    expect(secReset?.credits?.resetsAt).toBe(new Date(1799552308 * 1000).toISOString());

    const isoReset = projectQoderAccount(
      {
        expiresAt: "2027-01-10T03:38:28.000Z",
        userQuota: { used: 10, total: 100, percentage: 10, unit: "credits" },
      },
      {},
    );
    expect(isoReset?.credits?.resetsAt).toBe("2027-01-10T03:38:28.000Z");

    // 9999-12-31 sentinel reported by non-expiring personal_standard tiers must not surface.
    const sentinel = projectQoderAccount(
      {
        expiresAt: 253402214400000,
        userQuota: { used: 0, total: 0, percentage: 0, unit: "credits" },
      },
      {},
    );
    expect(sentinel?.credits?.resetsAt).toBeUndefined();
  });

  it("projects addOnQuota and dedicatedResourcePackages into productUsage without empty placeholders", () => {
    const snapshot = projectQoderAccount(
      {
        userType: "pro",
        expiresAt: 1799552308000,
        userQuota: { used: 50, total: 500, percentage: 10, unit: "credits" },
        addOnQuota: { used: 25, total: 200, percentage: 12.5, unit: "credits" },
        orgResourcePackage: { available: false, used: 0, cap: -1, percentage: 0, unit: "credits" },
        dedicatedResourcePackages: [
          {
            id: "pkg-coding",
            name: "Coding Plan Boost",
            used: 30,
            total: 100,
            percentage: 30,
            unit: "credits",
            expiresAt: 1799552308000,
            available: true,
          },
          {
            id: "pkg-disabled",
            name: "Expired Pack",
            used: 10,
            total: 100,
            percentage: 10,
            available: false,
          },
          {
            id: "pkg-empty",
            name: "Empty Pack",
            used: 0,
            total: 0,
            percentage: 0,
            available: true,
          },
        ],
      },
      { email: "dev@example.com" },
    );

    expect(snapshot?.credits?.resetsAt).toBe(new Date(1799552308000).toISOString());
    expect(snapshot?.credits?.productUsage).toEqual([
      {
        product: "Add-on credits",
        usagePercent: 12.5,
        used: 25,
        limit: 200,
        unit: "credits",
      },
      {
        product: "Coding Plan Boost",
        usagePercent: 30,
        used: 30,
        limit: 100,
        unit: "credits",
        resetsAt: new Date(1799552308000).toISOString(),
      },
    ]);

    const emptyAddOn = projectQoderAccount(
      {
        userQuota: { used: 10, total: 100, percentage: 10, unit: "credits" },
        addOnQuota: { used: 0, total: 0, percentage: 0, unit: "credits" },
        dedicatedResourcePackages: [],
      },
      {},
    );
    expect(emptyAddOn?.credits?.productUsage).toBeUndefined();
  });
});
