import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { harnessAccountSnapshotSchema } from "@codexhost/shared-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CommandCodeAdapter, COMMAND_CODE_API_KEY_METHOD_ID } from "../src/index.js";

const go = {
  success: true,
  data: { planId: "individual-go-v1", currentPeriodEnd: "2027-01-27T00:00:00Z" },
};

afterEach(() => vi.unstubAllGlobals());

describe("Command Code account usage", () => {
  it("reports active Go credits and separate rolling windows", async () => {
    vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
      expect(new URL(url).origin).toBe("https://api.commandcode.ai");
      expect(new Headers(options.headers).get("authorization")).toBe("Bearer fixture-key");
      if (url.endsWith("/subscriptions")) return Response.json(go);
      return Response.json({
        credits: { monthlyCredits: 9.75, purchasedCredits: 2, freeCredits: 0 },
        windowLimits: {
          fiveHour: { used: 0, cap: 2, resetAt: 0 },
          weekly: { used: 1, cap: 4, resetAt: Date.parse("2027-01-03T00:00:00Z") / 1000 },
        },
      });
    });
    const adapter = new CommandCodeAdapter({
      environment: { COMMAND_CODE_API_KEY: "fixture-key" },
    });
    const account = harnessAccountSnapshotSchema.parse(await adapter.inspectAccount());
    expect(account).toMatchObject({
      plan: "Command Code Go",
      balance: { amount: 2, currency: "USD" },
      credits: {
        periodType: "five_hour",
        usedPercent: 0,
        productUsage: [
          { periodType: "weekly", usagePercent: 25, resetsAt: "2027-01-03T00:00:00.000Z" },
          {
            periodType: "monthly",
            used: 0.25,
            limit: 10,
            resetsAt: "2027-01-27T00:00:00.000Z",
          },
        ],
      },
    });
    await adapter.close();
  });

  it.each([401, 503])(
    "does not report limits when the credits request fails with %s",
    async (status) => {
      vi.stubGlobal("fetch", async (url: string) =>
        url.endsWith("/subscriptions") ? Response.json(go) : new Response(null, { status }),
      );
      const adapter = new CommandCodeAdapter({
        environment: { COMMAND_CODE_API_KEY: "fixture-key" },
      });
      await expect(adapter.inspectAccount()).resolves.toBeNull();
      await adapter.close();
    },
  );

  it("keeps a reported balance when subscription metadata is unavailable", async () => {
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.endsWith("/subscriptions")) throw new DOMException("timed out", "TimeoutError");
      return Response.json({ credits: { purchasedCredits: 0, freeCredits: 0 } });
    });
    const adapter = new CommandCodeAdapter({
      environment: { COMMAND_CODE_API_KEY: "fixture-key" },
    });
    await expect(adapter.inspectAccount()).resolves.toEqual({
      balance: { amount: 0, currency: "USD" },
    });
    await adapter.close();
  });

  it("ignores an in-flight result from the previous active account", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ch-command-code-account-"));
    const adapter = new CommandCodeAdapter({
      authSlotsDir: root,
      environment: { COMMAND_CODE_API_KEY: "native-key" },
    });
    const started = Promise.withResolvers<void>();
    const response = Promise.withResolvers<Response>();
    vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
      if (url.endsWith("/subscriptions")) return new Response(null, { status: 503 });
      if (new Headers(options.headers).get("authorization") === "Bearer native-key") {
        started.resolve();
        return response.promise;
      }
      return Response.json({ credits: { purchasedCredits: 4 } });
    });
    try {
      const version = adapter.accountCacheVersion();
      const stale = adapter.inspectAccount();
      await started.promise;
      await adapter.auth.handle({
        harnessId: "command-code",
        action: "loginStart",
        methodId: COMMAND_CODE_API_KEY_METHOD_ID,
        secrets: { apiKey: "slot-key" },
      });
      expect(adapter.accountCacheVersion()).not.toBe(version);
      response.resolve(Response.json({ credits: { purchasedCredits: 99 } }));
      await expect(stale).resolves.toBeNull();
      await expect(adapter.inspectAccount()).resolves.toEqual({
        balance: { amount: 4, currency: "USD" },
      });
    } finally {
      await adapter.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
