import { expect, it, vi } from "vitest";
import { createCodexUsage } from "../../src/settings/accounts-codex-usage.js";
import type { CodexAccountUsageResult } from "@codexhost/shared-contracts";

it("does not replace a manual read with a later forced group refresh", async () => {
  const gate = Promise.withResolvers<CodexAccountUsageResult>();
  const inspect = vi.fn(() => gate.promise);
  const usage = createCodexUsage({
    signal: new AbortController().signal,
    getInspect: () => inspect,
    paused: new Set(),
    render: vi.fn(),
    persist: vi.fn(),
    setSettledAt: vi.fn(),
  });
  const rows = [{ accountId: "active", label: "Primary" }];
  const manual = usage.load(rows, { target: "active" });
  const group = usage.load(rows, { force: true });
  gate.resolve({
    accountId: "active",
    usage: null,
    freshness: "live",
    observedAt: null,
    accountCredits: { usedPercent: 18, periodType: "five_hour" },
  });
  await group;
  expect(await manual).toBe(true);
  expect(inspect).toHaveBeenCalledOnce();
  expect(usage.usage.get("active")).toMatchObject({
    status: "ready",
    credits: { usedPercent: 18 },
  });
});
