import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeHarnessAdapter } from "@codexhost/harness-adapter/testing";
import {
  HARNESS_AUTH_EXTERNAL_CLIENT_CONFLICT_CODE,
  HARNESS_AUTH_METHOD,
  HARNESS_INSPECTION_CHANGED_METHOD,
  HERMES_SOLSTICE_METHOD,
  harnessIdSchema,
  type HarnessAuthParams,
  type HarnessAuthStatus,
  type HarnessInspection,
} from "@codexhost/shared-contracts";

import { HarnessAvailabilityCache } from "../src/availability-cache.js";
import { HarnessAccountInspectionCache } from "../src/harness-accounts.js";
import { installedHarnessPluginOptions } from "../src/installed-harness-plugins.js";
import {
  createFixture,
  startPiThread,
  startPiTurn,
  stopFixture,
  turnEvent,
} from "./app-server-host-fixture.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("Harness auth cache invalidation and plugin context", () => {
  it("exposes authSlotsDir under dataDir in installedHarnessPluginOptions", () => {
    const dataDir = path.resolve("fixture-data");
    const { pluginContext } = installedHarnessPluginOptions({ CODEXHOST_DATA_DIR: dataDir });
    expect(pluginContext.authSlotsDir).toBe(path.join(dataDir, "auth-slots"));
  });

  it("invalidates cached and in-flight entries in HarnessAvailabilityCache", async () => {
    const dir = await makeTempDir("cx-avail-inv-");
    const cache = new HarnessAvailabilityCache(path.join(dir, "availability.json"), {
      flushDelayMs: 0,
    });
    const authRequired: HarnessInspection = {
      status: "unavailable",
      error: { code: "authenticationRequired", message: "Sign in", retryable: false },
    };
    const ready: HarnessInspection = {
      status: "ready",
      catalog: { models: [{ id: "m1", label: "Model 1" }], defaultModelId: "m1" },
    };

    const probe = vi.fn(async () => authRequired);
    expect(await cache.inspect({ harnessId: "pi" }, probe)).toEqual(authRequired);
    expect(await cache.get("pi")).toBeDefined();

    await cache.invalidate("pi");
    expect(await cache.get("pi")).toBeUndefined();

    // Stale in-flight probe must be fenced and must not repopulate cache after invalidate().
    const staleProbe = Promise.withResolvers<HarnessInspection>();
    const inFlight = cache.inspect({ harnessId: "pi" }, () => staleProbe.promise);
    await cache.invalidate("pi");
    staleProbe.resolve(authRequired);
    await expect(inFlight).rejects.toThrow("Harness availability check was invalidated");
    expect(await cache.get("pi")).toBeUndefined();

    expect(await cache.inspect({ harnessId: "pi" }, async () => ready)).toEqual(ready);
    await cache.flush();
  });

  it("invalidates cached and in-flight entries in HarnessAccountInspectionCache", async () => {
    const cache = new HarnessAccountInspectionCache();
    const adapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    let label = "Account A";
    const inspectAccount = vi.fn(async () => ({
      label,
      credits: { usedPercent: 10, periodType: "five_hour" as const },
    }));
    Object.assign(adapter, { inspectAccount });

    const first = await cache.inspect(adapter, []);
    expect(first.account?.label).toBe("Account A");
    expect(inspectAccount).toHaveBeenCalledTimes(1);

    label = "Account B";
    // Still cached before invalidate.
    expect((await cache.inspect(adapter, [])).account?.label).toBe("Account A");
    expect(inspectAccount).toHaveBeenCalledTimes(1);

    cache.invalidate("pi");
    expect((await cache.inspect(adapter, [])).account?.label).toBe("Account B");
    expect(inspectAccount).toHaveBeenCalledTimes(2);
  });
});

describe("Host HARNESS_AUTH_METHOD routing", () => {
  it("validates params, handles unsupported adapters, sanitizes errors, and invalidates caches on state changes", async () => {
    const fixture = createFixture();
    let authenticated = false;
    let accountLabel = "Initial";
    const inspectAccount = vi.fn(async () => ({
      label: accountLabel,
      credits: { usedPercent: 15, periodType: "five_hour" as const },
    }));
    const authHandle = vi.fn(async (params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
      if (params.action === "loginStart" && params.methodId === "secret-fail") {
        throw new Error(
          `Auth rejected for key ${params.secrets?.apiKey} and Bearer eyJhbGciOiJIUzI1NiJ9.payload1234.sig12345678`,
        );
      }
      if (params.action === "loginStart" && params.methodId === "instant") {
        authenticated = true;
        accountLabel = "Signed In";
        return {
          harnessId: harnessIdSchema.parse("pi"),
          mode: "single-slot",
          authenticated: true,
          activeAccountId: "slot-1",
          accounts: [
            {
              id: "slot-1",
              label: "Signed In",
              authKind: "api-key",
              active: true,
            },
          ],
          methods: [],
        };
      }
      if (params.action === "loginStatus") {
        authenticated = true;
        return {
          harnessId: harnessIdSchema.parse("pi"),
          mode: "single-slot",
          authenticated: true,
          accounts: [],
          methods: [],
          activeLogin: {
            loginId: params.loginId,
            methodId: "oauth",
            primitive: "browser-oauth",
            state: "succeeded",
          },
        };
      }
      if (params.action === "switchAccount") {
        accountLabel = "Switched Account";
        return {
          harnessId: harnessIdSchema.parse("pi"),
          mode: "single-slot",
          authenticated: true,
          activeAccountId: params.accountId,
          accounts: [
            {
              id: params.accountId,
              label: "Switched Account",
              authKind: "oauth",
              active: true,
            },
          ],
          methods: [],
        };
      }
      if (params.action === "logout") {
        authenticated = false;
        accountLabel = "Logged Out";
        return {
          harnessId: harnessIdSchema.parse("pi"),
          mode: "single-slot",
          authenticated: false,
          accounts: [],
          methods: [],
        };
      }
      return {
        harnessId: harnessIdSchema.parse("pi"),
        mode: "single-slot",
        authenticated,
        accounts: [],
        methods: [],
      };
    });

    try {
      await fixture.ready;

      // Invalid params -> -32602.
      expect(
        await fixture.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
          harnessId: "pi",
          action: "status",
          extra: true,
        }),
      ).toMatchObject({ error: { code: -32602 } });

      // Adapter without auth capability -> -32078.
      expect(
        await fixture.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
          harnessId: "pi",
          action: "status",
        }),
      ).toMatchObject({ error: { code: -32078 } });

      // Attach auth capability and inspectAccount.
      Object.assign(fixture.adapter, {
        auth: { handle: authHandle },
        inspectAccount,
      });

      // Populate account cache first.
      const beforeAccount = await fixture.host.handleConsoleRequest(
        "codexhost/harness/accounts/inspect",
        { harnessId: "pi" },
      );
      expect(beforeAccount).toMatchObject({ result: { account: { label: "Initial" } } });

      // Read-only status must not emit inspection changed notification.
      const statusResponse = await fixture.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
        harnessId: "pi",
        action: "status",
      });
      expect(statusResponse).toMatchObject({
        result: { harnessId: "pi", mode: "single-slot", authenticated: false },
      });
      expect(
        fixture.collector.messages.filter((m) => m.method === HARNESS_INSPECTION_CHANGED_METHOD),
      ).toHaveLength(0);

      // Secret leakage in error messages must be redacted.
      const failedSecret = await fixture.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
        harnessId: "pi",
        action: "loginStart",
        methodId: "secret-fail",
        secrets: { apiKey: "sk-live-top-secret-9999" },
      });
      expect(failedSecret).toMatchObject({ error: { code: -32077 } });
      const errorMessage = (failedSecret as { error: { message: string } }).error.message;
      expect(errorMessage).not.toContain("sk-live-top-secret-9999");
      expect(errorMessage).not.toContain("eyJhbGci");
      expect(errorMessage).toContain("[redacted]");

      // Immediate loginStart completion notifies clients and invalidates account cache.
      await fixture.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
        harnessId: "pi",
        action: "loginStart",
        methodId: "instant",
      });
      await fixture.collector.waitFor(
        (m) =>
          m.method === HARNESS_INSPECTION_CHANGED_METHOD &&
          (m.params as { harnessId?: string } | undefined)?.harnessId === "pi",
      );
      const afterLoginAccount = await fixture.host.handleConsoleRequest(
        "codexhost/harness/accounts/inspect",
        { harnessId: "pi" },
      );
      expect(afterLoginAccount).toMatchObject({
        result: { account: { label: "Signed In" } },
      });

      // switchAccount invalidates account cache again so fresh account label is read without refresh=true.
      await fixture.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
        harnessId: "pi",
        action: "switchAccount",
        accountId: "slot-2",
      });
      const afterSwitchAccount = await fixture.host.handleConsoleRequest(
        "codexhost/harness/accounts/inspect",
        { harnessId: "pi" },
      );
      expect(afterSwitchAccount).toMatchObject({
        result: { account: { label: "Switched Account" } },
      });

      // External client conflict code (-32089) is preserved verbatim for the UI force-switch prompt.
      authHandle.mockRejectedValueOnce(
        Object.assign(new Error("External client active"), {
          code: HARNESS_AUTH_EXTERNAL_CLIENT_CONFLICT_CODE,
        }),
      );
      expect(
        await fixture.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
          harnessId: "pi",
          action: "switchAccount",
          accountId: "slot-2",
        }),
      ).toMatchObject({ error: { code: HARNESS_AUTH_EXTERNAL_CLIENT_CONFLICT_CODE } });

      // Legacy HERMES_SOLSTICE_METHOD remains untouched.
      expect(
        await fixture.host.handleConsoleRequest(HERMES_SOLSTICE_METHOD, { action: "status" }),
      ).toMatchObject({
        result: { phase: "unavailable", pluginInstalled: false, authenticated: false },
      });
    } finally {
      await stopFixture(fixture);
    }
  });

  it("interrupts active turns and releases sessions before switchAccount while keeping persisted threads", async () => {
    const fixture = createFixture();
    const authHandle = vi.fn(async (params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
      if (params.action === "switchAccount") {
        return {
          harnessId: harnessIdSchema.parse("pi"),
          mode: "single-slot",
          authenticated: true,
          activeAccountId: params.accountId,
          accounts: [
            {
              id: params.accountId,
              label: "Account B",
              authKind: "oauth",
              active: true,
            },
          ],
          methods: [],
        };
      }
      return {
        harnessId: harnessIdSchema.parse("pi"),
        mode: "single-slot",
        authenticated: true,
        accounts: [],
        methods: [],
      };
    });
    Object.assign(fixture.adapter, { auth: { handle: authHandle } });

    try {
      const threadId = await startPiThread(fixture);
      const turnId = await startPiTurn(fixture, threadId, 2);
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/started", turnId));
      const session = fixture.adapter.sessions[0];
      expect(session).toBeDefined();

      const switched = await fixture.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
        harnessId: "pi",
        action: "switchAccount",
        accountId: "slot-b",
      });

      expect(switched).toMatchObject({
        result: {
          harnessId: "pi",
          activeAccountId: "slot-b",
          interruptedTurnCount: 1,
        },
      });
      expect(authHandle).toHaveBeenCalledWith(
        expect.objectContaining({ action: "switchAccount", accountId: "slot-b" }),
      );
      expect(await session!.readSnapshot()).toMatchObject({
        ok: false,
        error: { code: "invalidState" },
      });
      expect(await fixture.mappingStore.getThread(threadId)).toBeDefined();
    } finally {
      await stopFixture(fixture);
    }
  });
});
