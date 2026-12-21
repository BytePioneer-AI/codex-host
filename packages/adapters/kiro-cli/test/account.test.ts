import { describe, expect, it, vi } from "vitest";

import { KiroTransportError } from "../src/acp-transport.js";
import { KiroAccountQuota, projectKiroAccountUsage } from "../src/account.js";

describe("projectKiroAccountUsage", () => {
  it("projects kiro-cli 3.13.0 _kiro/account/getUsage payload into HarnessAccountSnapshot", () => {
    const snapshot = projectKiroAccountUsage(
      {
        success: true,
        message: "Plan: KIRO FREE | 1 usage breakdowns",
        data: {
          planName: "KIRO FREE",
          billingCycleReset: "2027-01-01",
          overagesEnabled: false,
          isEnterprise: false,
          usageBreakdowns: [
            {
              resourceType: "CREDIT",
              displayName: "Credits",
              used: 0.15,
              limit: 50,
              percentage: 0,
              hasLimit: true,
            },
          ],
        },
      },
      { email: "dev@example.com" },
    );

    expect(snapshot).toEqual({
      email: "dev@example.com",
      plan: "KIRO FREE",
      credits: {
        used: 0.15,
        limit: 50,
        unit: "credits",
        label: "Credits",
        localizations: { "zh-CN": { label: "积分" } },
        usedPercent: 0,
        periodType: "monthly",
        resetsAt: "2027-01-01T00:00:00.000Z",
      },
    });
  });

  it("includes secondary limited breakdowns in productUsage and computes percent when omitted", () => {
    const snapshot = projectKiroAccountUsage({
      success: true,
      data: {
        planName: "KIRO PRO",
        billingCycleReset: "2027-02-01T00:00:00Z",
        usageBreakdowns: [
          {
            resourceType: "SPEC",
            displayName: "Spec Tasks",
            used: 3,
            limit: 10,
            hasLimit: true,
          },
          {
            resourceType: "CREDIT",
            displayName: "Credits",
            used: 250,
            limit: 1000,
            percentage: 25,
            hasLimit: true,
          },
          {
            resourceType: "UNLIMITED",
            displayName: "Unlimited",
            used: 99,
            hasLimit: false,
          },
        ],
      },
    });

    expect(snapshot).toEqual({
      plan: "KIRO PRO",
      credits: {
        used: 250,
        limit: 1000,
        unit: "credits",
        label: "Credits",
        localizations: { "zh-CN": { label: "积分" } },
        usedPercent: 25,
        periodType: "monthly",
        resetsAt: "2027-02-01T00:00:00Z",
        productUsage: [
          {
            product: "Spec Tasks",
            periodType: "monthly",
            used: 3,
            limit: 10,
            unit: "spec tasks",
            usagePercent: 30,
            resetsAt: "2027-02-01T00:00:00Z",
          },
        ],
      },
    });
  });

  it("returns null on failure or empty/unbounded breakdowns", () => {
    expect(projectKiroAccountUsage({ success: false })).toBeNull();
    expect(projectKiroAccountUsage({ success: true, data: { usageBreakdowns: [] } })).toBeNull();
    expect(
      projectKiroAccountUsage({
        success: true,
        data: { usageBreakdowns: [{ resourceType: "CREDIT", hasLimit: false, used: 1 }] },
      }),
    ).toBeNull();
  });
});

describe("KiroAccountQuota", () => {
  const sampleUsage = (used: number, percentage: number) => ({
    success: true,
    data: {
      planName: "KIRO FREE",
      billingCycleReset: "2027-01-01",
      usageBreakdowns: [
        {
          resourceType: "CREDIT",
          displayName: "Credits",
          used,
          limit: 50,
          percentage,
          hasLimit: true,
        },
      ],
    },
  });

  it("caches within cooldown, forces fresh reads on refresh:true, and clears on invalidate()", async () => {
    let nowMs = 1_000;
    let callCount = 0;
    const queryUsage = vi.fn(async () => {
      callCount += 1;
      return sampleUsage(callCount * 5, callCount * 10);
    });
    const quota = new KiroAccountQuota({
      queryUsage,
      readProfile: async () => ({ email: "user@example.com" }),
      now: () => nowMs,
      cooldownMs: 60_000,
    });

    expect(quota.credits()).toBeNull();

    const first = await quota.inspect();
    expect(first?.credits?.usedPercent).toBe(10);
    expect(quota.credits()?.usedPercent).toBe(10);
    expect(queryUsage).toHaveBeenCalledTimes(1);

    // Within cooldown, cached value is returned without re-querying.
    nowMs += 30_000;
    const cached = await quota.inspect();
    expect(cached?.credits?.usedPercent).toBe(10);
    expect(queryUsage).toHaveBeenCalledTimes(1);

    // Explicit refresh bypasses cooldown.
    const refreshed = await quota.inspect({ refresh: true });
    expect(refreshed?.credits?.usedPercent).toBe(20);
    expect(quota.credits()?.usedPercent).toBe(20);
    expect(queryUsage).toHaveBeenCalledTimes(2);

    // Invalidation clears cache immediately (e.g. on auth account switch).
    quota.invalidate();
    expect(quota.credits()).toBeNull();
    const afterSwitch = await quota.refreshCredits();
    expect(afterSwitch?.usedPercent).toBe(30);
    expect(queryUsage).toHaveBeenCalledTimes(3);

    await quota.close();
    expect(quota.credits()).toBeNull();
    expect(await quota.inspect()).toBeNull();
  });

  it("degrades safely without throwing on auth failure or transient error", async () => {
    let error: Error | undefined;
    const quota = new KiroAccountQuota({
      queryUsage: async () => {
        if (error) throw error;
        return sampleUsage(5, 10);
      },
      cooldownMs: 0,
    });

    expect((await quota.inspect())?.credits?.usedPercent).toBe(10);

    // Transient error during non-forced refresh preserves cached credits safely.
    error = new KiroTransportError("unavailable", "Timeout");
    expect((await quota.refreshCredits())?.usedPercent).toBe(10);

    // Auth failure drops stale credits and returns null.
    error = new KiroTransportError("authenticationRequired", "Not logged in");
    expect(await quota.refreshCredits()).toBeNull();
    expect(quota.credits()).toBeNull();

    await quota.close();
  });
});
