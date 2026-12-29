import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeHarnessAdapter } from "@codexhost/harness-adapter/testing";
import {
  HARNESS_ACCOUNTS_CHANGED_METHOD,
  HARNESS_AUTH_EXTERNAL_CLIENT_CONFLICT_CODE,
  HARNESS_AUTH_METHOD,
  HARNESS_INSPECTION_CHANGED_METHOD,
  LOADED_SESSIONS_METHOD,
  harnessIdSchema,
  type ClientChannelEvent,
  type CodexAccountListResult,
  type HarnessAuthParams,
  type HarnessAuthStatus,
  type HarnessInspection,
} from "@codexhost/shared-contracts";
import type { JsonObject } from "@codexhost/protocol-core";

import { SingleNativeCodexAccount } from "../src/account/codex-account-control.js";
import {
  CODEX_API_KEY_METHOD_ID,
  CodexAuthController,
  type CodexAuthScope,
} from "../src/account/codex-auth.js";

import { HarnessAvailabilityCache } from "../src/availability-cache.js";
import { HarnessAccountInspectionCache } from "../src/harness-accounts.js";
import { installedHarnessPluginOptions } from "../src/installed-harness-plugins.js";
import {
  createFixture,
  requestId,
  startPiThread,
  startPiTurn,
  stopFixture,
  turnEvent,
  writeRequest,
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
    } finally {
      await stopFixture(fixture);
    }
  });

  it("interrupts active turns and releases sessions before switchAccount while keeping persisted threads", async () => {
    const fixture = createFixture();
    const order: string[] = [];
    const preflightMutation = vi.fn(async () => {
      order.push("preflight");
    });
    const authHandle = vi.fn(async (params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
      if (params.action === "switchAccount") {
        order.push("switchAccount");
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
        activeAccountId: "slot-a",
        accounts: [
          {
            id: "slot-a",
            label: "Account A",
            authKind: "oauth",
            active: true,
            switchable: false,
          },
          {
            id: "slot-b",
            label: "Account B",
            authKind: "oauth",
            active: false,
            switchable: true,
          },
        ],
        methods: [],
      };
    });
    Object.assign(fixture.adapter, {
      auth: { handle: authHandle, preflightMutation },
    });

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
      expect(preflightMutation).toHaveBeenCalledWith(
        expect.objectContaining({ action: "switchAccount", accountId: "slot-b" }),
      );
      expect(order).toEqual(["preflight", "switchAccount"]);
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

  it("does not interrupt active turns when preflight rejects or mutation is gated out by status", async () => {
    const fixture = createFixture();
    let currentStatus: HarnessAuthStatus = {
      harnessId: harnessIdSchema.parse("pi"),
      mode: "single-slot",
      authenticated: true,
      activeAccountId: "slot-a",
      accounts: [
        { id: "slot-a", label: "Account A", authKind: "oauth", active: true, switchable: false },
        { id: "slot-b", label: "Account B", authKind: "oauth", active: false, switchable: true },
        { id: "slot-c", label: "Account C", authKind: "oauth", active: false, switchable: false },
      ],
      methods: [],
    };
    const preflightMutation = vi.fn(async () => {
      throw Object.assign(new Error("External client writer is active"), {
        code: HARNESS_AUTH_EXTERNAL_CLIENT_CONFLICT_CODE,
      });
    });
    const authHandle = vi.fn(async (params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
      if (params.action === "status") return currentStatus;
      return currentStatus;
    });
    Object.assign(fixture.adapter, {
      auth: { handle: authHandle, preflightMutation },
    });

    try {
      const threadId = await startPiThread(fixture);
      const turnId = await startPiTurn(fixture, threadId, 2);
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/started", turnId));
      const session = fixture.adapter.sessions[0]!;

      // 1. preflightMutation rejects with -32089 -> turn remains running (sessionBusy), session stays open.
      expect(
        await fixture.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
          harnessId: "pi",
          action: "switchAccount",
          accountId: "slot-b",
        }),
      ).toMatchObject({ error: { code: HARNESS_AUTH_EXTERNAL_CLIENT_CONFLICT_CODE } });
      expect(await session.readSnapshot()).toMatchObject({
        ok: false,
        error: { code: "sessionBusy" },
      });

      // 2. Target account missing / already active / not switchable -> skips preflight & session interrupt.
      preflightMutation.mockClear();
      for (const accountId of ["missing-slot", "slot-a", "slot-c"]) {
        expect(
          await fixture.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
            harnessId: "pi",
            action: "switchAccount",
            accountId,
          }),
        ).toMatchObject({ result: { harnessId: "pi" } });
        expect(preflightMutation).not.toHaveBeenCalled();
        expect(await session.readSnapshot()).toMatchObject({
          ok: false,
          error: { code: "sessionBusy" },
        });
      }

      // 3. Coexistence mode -> skips session interrupt.
      currentStatus = {
        ...currentStatus,
        mode: "coexistence",
      };
      expect(
        await fixture.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
          harnessId: "pi",
          action: "switchAccount",
          accountId: "slot-b",
        }),
      ).toMatchObject({ result: { mode: "coexistence" } });
      expect(preflightMutation).not.toHaveBeenCalled();
      expect(await session.readSnapshot()).toMatchObject({
        ok: false,
        error: { code: "sessionBusy" },
      });

      // 4. Logout without accountId when !authenticated -> skips session interrupt.
      currentStatus = {
        ...currentStatus,
        mode: "single-slot",
        authenticated: false,
      };
      expect(
        await fixture.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
          harnessId: "pi",
          action: "logout",
        }),
      ).toMatchObject({ result: { authenticated: false } });
      expect(preflightMutation).not.toHaveBeenCalled();
      expect(await session.readSnapshot()).toMatchObject({
        ok: false,
        error: { code: "sessionBusy" },
      });
    } finally {
      await stopFixture(fixture);
    }
  });

  it("aborts credential swap when session release fails with ExternalSessionReleaseError", async () => {
    const fixture = createFixture();
    const authHandle = vi.fn(async (params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
      if (params.action === "status") {
        return {
          harnessId: harnessIdSchema.parse("pi"),
          mode: "single-slot",
          authenticated: true,
          activeAccountId: "slot-a",
          accounts: [
            { id: "slot-a", label: "A", authKind: "oauth", active: true, switchable: false },
            { id: "slot-b", label: "B", authKind: "oauth", active: false, switchable: true },
          ],
          methods: [],
        };
      }
      return {
        harnessId: harnessIdSchema.parse("pi"),
        mode: "single-slot",
        authenticated: true,
        activeAccountId: "slot-b",
        accounts: [{ id: "slot-b", label: "B", authKind: "oauth", active: true }],
        methods: [],
      };
    });
    Object.assign(fixture.adapter, { auth: { handle: authHandle } });

    let failClose = true;
    try {
      const threadId = await startPiThread(fixture);
      const turnId = await startPiTurn(fixture, threadId, 2);
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/started", turnId));
      const session = fixture.adapter.sessions[0]!;
      session.succeedTurn();
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));
      const originalClose = session.close.bind(session);
      session.close = async () => {
        if (failClose) throw new Error("CLI refused to exit");
        return originalClose();
      };

      const response = await fixture.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
        harnessId: "pi",
        action: "switchAccount",
        accountId: "slot-b",
      });

      expect(response).toMatchObject({
        error: {
          code: -32077,
          message: expect.stringContaining("External Session shutdown could not be confirmed"),
        },
      });
      // adapter.auth.handle must NOT have been called with switchAccount after release failure.
      expect(authHandle).not.toHaveBeenCalledWith(
        expect.objectContaining({ action: "switchAccount" }),
      );
      // Session remains loaded (not detached) while release is unconfirmed.
      writeRequest(fixture.desktopInput, { id: 3, method: LOADED_SESSIONS_METHOD, params: {} });
      const loaded = await fixture.collector.waitFor((message) => requestId(message, 3));
      expect(loaded).toMatchObject({
        result: [expect.objectContaining({ threadId })],
      });
    } finally {
      failClose = false;
      await stopFixture(fixture);
    }
  });

  it("interrupts active turns for active-slot logout and overwrite loginStart, but keeps turns alive for standby add and standby removal", async () => {
    const fixture = createFixture();
    let activeAccountId: string | undefined = "slot-a";
    const statusFor = (): HarnessAuthStatus => ({
      harnessId: harnessIdSchema.parse("pi"),
      mode: "single-slot",
      authenticated: Boolean(activeAccountId),
      ...(activeAccountId ? { activeAccountId } : {}),
      accounts: [
        ...(activeAccountId === "slot-a"
          ? [{ id: "slot-a", label: "A", authKind: "oauth" as const, active: true }]
          : []),
        { id: "slot-b", label: "B", authKind: "oauth", active: activeAccountId === "slot-b" },
      ],
      methods: [{ id: "oauth", label: "OAuth", primitive: "browser-oauth", supportsAddSlot: true }],
    });
    const authHandle = vi.fn(async (params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
      if (
        params.action === "logout" &&
        (!params.accountId || params.accountId === activeAccountId)
      ) {
        activeAccountId = undefined;
      }
      if (params.action === "loginStart" && params.addAsNewSlot !== true) {
        activeAccountId = "slot-c";
      }
      return statusFor();
    });
    Object.assign(fixture.adapter, { auth: { handle: authHandle } });

    try {
      // 1. Standby loginStart (addAsNewSlot: true) & standby slot logout must NOT interrupt active turn.
      const thread1 = await startPiThread(fixture);
      const turn1 = await startPiTurn(fixture, thread1, 2);
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/started", turn1));
      const session1 = fixture.adapter.sessions[0]!;

      const standbyAdd = await fixture.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
        harnessId: "pi",
        action: "loginStart",
        methodId: "oauth",
        addAsNewSlot: true,
      });
      expect(standbyAdd).toMatchObject({ result: { activeAccountId: "slot-a" } });
      expect(
        (standbyAdd as { result: HarnessAuthStatus }).result.interruptedTurnCount,
      ).toBeUndefined();
      expect(await session1.readSnapshot()).toMatchObject({
        ok: false,
        error: { code: "sessionBusy" },
      });

      const standbyRemove = await fixture.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
        harnessId: "pi",
        action: "logout",
        accountId: "slot-b",
      });
      expect(
        (standbyRemove as { result: HarnessAuthStatus }).result.interruptedTurnCount,
      ).toBeUndefined();
      expect(await session1.readSnapshot()).toMatchObject({
        ok: false,
        error: { code: "sessionBusy" },
      });

      // 2. Overwrite loginStart (addAsNewSlot omitted / false) interrupts the active turn.
      const overwriteLogin = await fixture.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
        harnessId: "pi",
        action: "loginStart",
        methodId: "oauth",
      });
      expect(overwriteLogin).toMatchObject({ result: { interruptedTurnCount: 1 } });
      expect(await session1.readSnapshot()).toMatchObject({
        ok: false,
        error: { code: "invalidState" },
      });
    } finally {
      await stopFixture(fixture);
    }

    // 3. Logout targeting the active account's explicit accountId also interrupts active turns.
    const fixture2 = createFixture();
    activeAccountId = "slot-a";
    Object.assign(fixture2.adapter, { auth: { handle: authHandle } });
    try {
      const thread2 = await startPiThread(fixture2);
      const turn2 = await startPiTurn(fixture2, thread2, 2);
      await fixture2.collector.waitFor((message) => turnEvent(message, "turn/started", turn2));
      const session2 = fixture2.adapter.sessions[0]!;

      const activeLogout = await fixture2.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
        harnessId: "pi",
        action: "logout",
        accountId: "slot-a",
      });
      expect(activeLogout).toMatchObject({
        result: { authenticated: false, interruptedTurnCount: 1 },
      });
      expect(await session2.readSnapshot()).toMatchObject({
        ok: false,
        error: { code: "invalidState" },
      });
    } finally {
      await stopFixture(fixture2);
    }
  });

  it("uses preflightMutation decision for loginStart(addAsNewSlot: true) to interrupt live-mutating adapters without disturbing isolated standby logins", async () => {
    const fixture = createFixture();
    let preflightMode: "isolated" | "conflict" | "mutates-live" = "isolated";
    const order: string[] = [];
    const preflightMutation = vi.fn(async (params: HarnessAuthParams) => {
      order.push(`preflight:${params.action}`);
      if (preflightMode === "conflict") {
        throw Object.assign(new Error("External client WAL active"), {
          code: HARNESS_AUTH_EXTERNAL_CLIENT_CONFLICT_CODE,
        });
      }
      return { mutatesLiveCredential: preflightMode === "mutates-live" };
    });
    const authHandle = vi.fn(async (params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
      if (params.action === "loginStart") {
        order.push("handle:loginStart");
      }
      return {
        harnessId: harnessIdSchema.parse("pi"),
        mode: "single-slot",
        authenticated: true,
        activeAccountId:
          preflightMode === "mutates-live" && params.action === "loginStart" ? "slot-b" : "slot-a",
        accounts: [
          { id: "slot-a", label: "A", authKind: "oauth", active: true },
          ...(preflightMode === "mutates-live" && params.action === "loginStart"
            ? [{ id: "slot-b", label: "B", authKind: "api-key" as const, active: true }]
            : []),
        ],
        methods: [
          { id: "oauth", label: "OAuth", primitive: "browser-oauth", supportsAddSlot: true },
        ],
      };
    });
    Object.assign(fixture.adapter, {
      auth: { handle: authHandle, preflightMutation },
    });

    try {
      const threadId = await startPiThread(fixture);
      const turnId = await startPiTurn(fixture, threadId, 2);
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/started", turnId));
      const session = fixture.adapter.sessions[0]!;

      // 1. Isolated standby login (`mutatesLiveCredential: false`): preflight runs, active turn stays alive.
      const isolated = await fixture.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
        harnessId: "pi",
        action: "loginStart",
        methodId: "oauth",
        addAsNewSlot: true,
      });
      expect(isolated).toMatchObject({ result: { activeAccountId: "slot-a" } });
      expect(
        (isolated as { result: HarnessAuthStatus }).result.interruptedTurnCount,
      ).toBeUndefined();
      expect(await session.readSnapshot()).toMatchObject({
        ok: false,
        error: { code: "sessionBusy" },
      });

      // 2. External conflict (-32089) during preflight aborts before interrupting the active turn.
      preflightMode = "conflict";
      const conflicted = await fixture.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
        harnessId: "pi",
        action: "loginStart",
        methodId: "oauth",
        addAsNewSlot: true,
      });
      expect(conflicted).toMatchObject({
        error: { code: HARNESS_AUTH_EXTERNAL_CLIENT_CONFLICT_CODE },
      });
      expect(await session.readSnapshot()).toMatchObject({
        ok: false,
        error: { code: "sessionBusy" },
      });

      // 3. Live-mutating addAsNewSlot (`mutatesLiveCredential: true`): preflight runs first, then Host
      // cleanly interrupts the active turn and releases the session before calling auth.handle().
      order.length = 0;
      preflightMode = "mutates-live";
      const mutated = await fixture.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
        harnessId: "pi",
        action: "loginStart",
        methodId: "oauth",
        addAsNewSlot: true,
      });
      expect(mutated).toMatchObject({
        result: { activeAccountId: "slot-b", interruptedTurnCount: 1 },
      });
      expect(order).toEqual(["preflight:loginStart", "handle:loginStart"]);
      expect(await session.readSnapshot()).toMatchObject({
        ok: false,
        error: { code: "invalidState" },
      });
    } finally {
      await stopFixture(fixture);
    }
  });

  it("routes HARNESS_AUTH_METHOD for codex to codexAuth without registering codex in externalAdapters and broadcasts Desktop + Web updates", async () => {
    const codexId = harnessIdSchema.parse("codex");

    // 1. Without codexAuth configured (e.g. SSH remote), returns -32078.
    const unavailableFixture = createFixture();
    try {
      await unavailableFixture.ready;
      expect(
        await unavailableFixture.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
          harnessId: "codex",
          action: "status",
        }),
      ).toMatchObject({ error: { code: -32078 } });
    } finally {
      await stopFixture(unavailableFixture);
    }

    // 2. With codexAuth configured, routes directly to codexAuth, preserves -32089, and broadcasts notifications.
    let currentAccountId: string | null = "slot-a";
    const accountRefresh = vi.fn(async (): Promise<CodexAccountListResult> => ({
      version: 2,
      currentAccountId,
      phase: "ready",
      revision: 2,
      accounts: currentAccountId
        ? [{ accountId: currentAccountId, label: `${currentAccountId}@example.com` }]
        : [],
    }));
    const accountControl = new SingleNativeCodexAccount(
      () => ({
        version: 2,
        currentAccountId,
        phase: "ready",
        revision: 1,
        accounts: currentAccountId
          ? [{ accountId: currentAccountId, label: `${currentAccountId}@example.com` }]
          : [],
      }),
      accountRefresh,
    );

    const codexAuthHandle = vi.fn(async (params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
      if (params.action === "switchAccount") {
        currentAccountId = params.accountId;
        return {
          harnessId: codexId,
          mode: "single-slot",
          authenticated: true,
          activeAccountId: params.accountId,
          accounts: [
            { id: "slot-a", label: "a@example.com", authKind: "chatgpt", active: false },
            { id: params.accountId, label: "b@example.com", authKind: "chatgpt", active: true },
          ],
          methods: [],
        };
      }
      if (params.action === "loginStart" && params.addAsNewSlot === true) {
        return {
          harnessId: codexId,
          mode: "single-slot",
          authenticated: true,
          activeAccountId: currentAccountId ?? "slot-a",
          accounts: [
            { id: "slot-a", label: "a@example.com", authKind: "chatgpt", active: true },
            { id: "slot-standby", label: "API Key (…9999)", authKind: "api-key", active: false },
          ],
          methods: [],
        };
      }
      return {
        harnessId: codexId,
        mode: "single-slot",
        authenticated: Boolean(currentAccountId),
        ...(currentAccountId ? { activeAccountId: currentAccountId } : {}),
        accounts: [
          {
            id: currentAccountId ?? "slot-a",
            label: "a@example.com",
            authKind: "chatgpt",
            active: Boolean(currentAccountId),
          },
        ],
        methods: [],
      };
    });

    const fixture = createFixture({
      accountControl,
      codexAuth: { handle: codexAuthHandle },
    });
    const clientChannelEvents: ClientChannelEvent[] = [];
    const unsubscribeClient = fixture.host.clientEvents.subscribe((event) => {
      clientChannelEvents.push(event);
    });

    // Respond to official account/rateLimits/read on the fake official app-server.
    let officialBuffer = "";
    fixture.official.stdin.on("data", (chunk: Buffer) => {
      officialBuffer += chunk.toString("utf8");
      let idx: number;
      while ((idx = officialBuffer.indexOf("\n")) >= 0) {
        const line = officialBuffer.slice(0, idx);
        officialBuffer = officialBuffer.slice(idx + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as JsonObject;
        if (msg.method === "account/rateLimits/read") {
          fixture.official.stdout.write(
            `${JSON.stringify({
              id: msg.id,
              result: {
                rateLimits: {
                  primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1_900_000_000 },
                },
              },
            })}\n`,
          );
        }
      }
    });

    try {
      await fixture.ready;
      // Confirm "codex" is never registered as an external adapter.
      expect(fixture.adapter.harnessId).toBe("pi");

      // Seed active state via status (must not emit account-changed notifications).
      const status = await fixture.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
        harnessId: "codex",
        action: "status",
      });
      expect(status).toMatchObject({
        result: { harnessId: "codex", authenticated: true, activeAccountId: "slot-a" },
      });
      expect(accountRefresh).not.toHaveBeenCalled();

      // Standby loginStart emits harness-accounts-changed to Web without refreshing live account/rateLimits.
      await fixture.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
        harnessId: "codex",
        action: "loginStart",
        methodId: "api-key",
        secrets: { apiKey: "sk-standby-9999" },
        addAsNewSlot: true,
      });
      expect(
        clientChannelEvents.some(
          (e) => e.type === "harness-accounts-changed" && e.harnessId === "codex",
        ),
      ).toBe(true);
      expect(accountRefresh).not.toHaveBeenCalled();

      // Switch account broadcasts codexhost/account/changed, account/rateLimits/updated, and Web clientEvents.
      clientChannelEvents.length = 0;
      const switched = await fixture.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
        harnessId: "codex",
        action: "switchAccount",
        accountId: "slot-b",
      });
      expect(switched).toMatchObject({
        result: { harnessId: "codex", activeAccountId: "slot-b" },
      });

      await fixture.collector.waitFor(
        (m) =>
          m.method === "codexhost/account/changed" &&
          (m.params as { currentAccountId?: string } | undefined)?.currentAccountId === "slot-b",
      );
      await fixture.collector.waitFor((m) => m.method === "account/rateLimits/updated");
      await fixture.collector.waitFor(
        (m) =>
          m.method === HARNESS_ACCOUNTS_CHANGED_METHOD &&
          (m.params as { harnessId?: string } | undefined)?.harnessId === "codex",
      );
      expect(accountRefresh).toHaveBeenCalledTimes(1);
      expect(
        clientChannelEvents.some(
          (e) => e.type === "harness-accounts-changed" && e.harnessId === "codex",
        ),
      ).toBe(true);
      expect(
        clientChannelEvents.some(
          (e) => e.type === "harness-inspection-changed" && e.harnessId === "codex",
        ),
      ).toBe(true);

      // -32089 conflict code is preserved verbatim for codex too.
      codexAuthHandle.mockRejectedValueOnce(
        Object.assign(new Error("External codex WAL conflict"), {
          code: HARNESS_AUTH_EXTERNAL_CLIENT_CONFLICT_CODE,
        }),
      );
      expect(
        await fixture.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
          harnessId: "codex",
          action: "switchAccount",
          accountId: "slot-a",
        }),
      ).toMatchObject({ error: { code: HARNESS_AUTH_EXTERNAL_CLIENT_CONFLICT_CODE } });
    } finally {
      unsubscribeClient();
      await stopFixture(fixture);
    }
  });

  it("broadcasts authChanged for loginSubmit only when activeLogin succeeds or clears, not while waiting", async () => {
    const fixture = createFixture();
    let accountLabel = "Before Submit";
    const inspectAccount = vi.fn(async () => ({
      label: accountLabel,
      credits: { usedPercent: 10, periodType: "five_hour" as const },
    }));
    const authHandle = vi.fn(async (params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
      if (params.action === "loginSubmit" && params.input === "waiting-code") {
        accountLabel = "Should Stay Cached";
        return {
          harnessId: harnessIdSchema.parse("pi"),
          mode: "single-slot",
          authenticated: false,
          accounts: [],
          methods: [],
          activeLogin: {
            loginId: params.loginId,
            methodId: "oauth",
            primitive: "browser-oauth",
            state: "waiting",
          },
        };
      }
      if (params.action === "loginSubmit" && params.input === "succeeded-code") {
        accountLabel = "After Succeeded Submit";
        return {
          harnessId: harnessIdSchema.parse("pi"),
          mode: "single-slot",
          authenticated: true,
          activeAccountId: "slot-1",
          accounts: [
            { id: "slot-1", label: "After Succeeded Submit", authKind: "oauth", active: true },
          ],
          methods: [],
          activeLogin: {
            loginId: params.loginId,
            methodId: "oauth",
            primitive: "browser-oauth",
            state: "succeeded",
          },
        };
      }
      if (params.action === "loginSubmit" && params.input === "cleared-code") {
        accountLabel = "After Cleared Submit";
        return {
          harnessId: harnessIdSchema.parse("pi"),
          mode: "single-slot",
          authenticated: true,
          activeAccountId: "slot-2",
          accounts: [
            { id: "slot-2", label: "After Cleared Submit", authKind: "oauth", active: true },
          ],
          methods: [],
        };
      }
      return {
        harnessId: harnessIdSchema.parse("pi"),
        mode: "single-slot",
        authenticated: false,
        accounts: [],
        methods: [],
      };
    });

    Object.assign(fixture.adapter, {
      auth: { handle: authHandle },
      inspectAccount,
    });

    try {
      await fixture.ready;

      // Prime account inspection cache.
      expect(
        await fixture.host.handleConsoleRequest("codexhost/harness/accounts/inspect", {
          harnessId: "pi",
        }),
      ).toMatchObject({ result: { account: { label: "Before Submit" } } });

      // 1. loginSubmit returning waiting must NOT emit authChanged or invalidate account cache.
      await fixture.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
        harnessId: "pi",
        action: "loginSubmit",
        loginId: "login-1",
        input: "waiting-code",
      });
      expect(
        fixture.collector.messages.filter((m) => m.method === HARNESS_INSPECTION_CHANGED_METHOD),
      ).toHaveLength(0);
      expect(
        await fixture.host.handleConsoleRequest("codexhost/harness/accounts/inspect", {
          harnessId: "pi",
        }),
      ).toMatchObject({ result: { account: { label: "Before Submit" } } });

      // 2. loginSubmit returning succeeded emits authChanged and invalidates account cache.
      await fixture.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
        harnessId: "pi",
        action: "loginSubmit",
        loginId: "login-1",
        input: "succeeded-code",
      });
      await fixture.collector.waitFor(
        (m) =>
          m.method === HARNESS_INSPECTION_CHANGED_METHOD &&
          (m.params as { harnessId?: string } | undefined)?.harnessId === "pi",
      );
      expect(
        await fixture.host.handleConsoleRequest("codexhost/harness/accounts/inspect", {
          harnessId: "pi",
        }),
      ).toMatchObject({ result: { account: { label: "After Succeeded Submit" } } });

      // 3. loginSubmit returning no activeLogin also emits authChanged and invalidates account cache.
      const beforeClearedCount = fixture.collector.messages.filter(
        (m) => m.method === HARNESS_INSPECTION_CHANGED_METHOD,
      ).length;
      await fixture.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
        harnessId: "pi",
        action: "loginSubmit",
        loginId: "login-2",
        input: "cleared-code",
      });
      await fixture.collector.waitFor(
        () =>
          fixture.collector.messages.filter((m) => m.method === HARNESS_INSPECTION_CHANGED_METHOD)
            .length > beforeClearedCount,
      );
      expect(
        await fixture.host.handleConsoleRequest("codexhost/harness/accounts/inspect", {
          harnessId: "pi",
        }),
      ).toMatchObject({ result: { account: { label: "After Cleared Submit" } } });
    } finally {
      await stopFixture(fixture);
    }
  });

  it("clears caches and broadcasts when re-logging in the same active Codex account with addAsNewSlot: false", async () => {
    const dir = await makeTempDir("cx-codex-relogin-same-");
    const codexHome = path.join(dir, "codex-home");
    const authSlotsDir = path.join(dir, "auth-slots");
    await mkdir(codexHome, { recursive: true });
    const apiKey = "sk-active-relogin-1234";
    await writeFile(
      path.join(codexHome, "auth.json"),
      `${JSON.stringify({ OPENAI_API_KEY: apiKey }, null, 2)}\n`,
      { mode: 0o600 },
    );

    let running = true;
    const scope: CodexAuthScope = {
      get closed() {
        return false;
      },
      owner: {
        get running() {
          return running;
        },
        get activeThreadIds() {
          return [];
        },
        activeTurnId: () => undefined,
        controlRequest: async (method) => {
          if (method === "account/read") {
            return { result: { account: { type: "apiKey" }, requiresOpenaiAuth: true } };
          }
          return { result: {} };
        },
        onTurnCompleted: () => () => undefined,
      },
      start: async () => {
        running = true;
      },
      stop: async () => {
        running = false;
      },
    };
    const codexAuth = new CodexAuthController({
      codexHome,
      authSlotsDir,
      scope,
      environment: () => ({}),
      resolveCodexExecutable: () => "/usr/local/bin/codex",
    });

    const accountRefresh = vi.fn(async (): Promise<CodexAccountListResult> => ({
      version: 2,
      currentAccountId: "apikey-active",
      phase: "ready",
      revision: 2,
      accounts: [{ accountId: "apikey-active", label: "API Key (…1234)" }],
    }));
    const accountControl = new SingleNativeCodexAccount(
      () => ({
        version: 2,
        currentAccountId: "apikey-active",
        phase: "ready",
        revision: 1,
        accounts: [{ accountId: "apikey-active", label: "API Key (…1234)" }],
      }),
      accountRefresh,
    );

    const fixture = createFixture({ accountControl, codexAuth });
    const clientChannelEvents: ClientChannelEvent[] = [];
    const unsubscribeClient = fixture.host.clientEvents.subscribe((event) => {
      clientChannelEvents.push(event);
    });
    let officialBuffer = "";
    fixture.official.stdin.on("data", (chunk: Buffer) => {
      officialBuffer += chunk.toString("utf8");
      let idx: number;
      while ((idx = officialBuffer.indexOf("\n")) >= 0) {
        const line = officialBuffer.slice(0, idx);
        officialBuffer = officialBuffer.slice(idx + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as JsonObject;
        if (msg.method === "account/rateLimits/read") {
          fixture.official.stdout.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`);
        }
      }
    });

    try {
      await fixture.ready;

      const before = await fixture.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
        harnessId: "codex",
        action: "status",
      });
      const activeSlotId = (before as { result: HarnessAuthStatus }).result.activeAccountId;
      expect(activeSlotId).toBeDefined();
      expect(accountRefresh).not.toHaveBeenCalled();

      // Re-login the exact same active account with addAsNewSlot: false.
      const relogged = await fixture.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
        harnessId: "codex",
        action: "loginStart",
        methodId: CODEX_API_KEY_METHOD_ID,
        secrets: { apiKey },
        addAsNewSlot: false,
      });
      expect((relogged as { result: HarnessAuthStatus }).result.activeAccountId).toBe(activeSlotId);

      await fixture.collector.waitFor((m) => m.method === "codexhost/account/changed");
      await fixture.collector.waitFor(
        (m) =>
          m.method === HARNESS_ACCOUNTS_CHANGED_METHOD &&
          (m.params as { harnessId?: string } | undefined)?.harnessId === "codex",
      );
      expect(accountRefresh).toHaveBeenCalledTimes(1);
      expect(
        clientChannelEvents.some(
          (e) => e.type === "harness-inspection-changed" && e.harnessId === "codex",
        ),
      ).toBe(true);
    } finally {
      unsubscribeClient();
      await codexAuth.dispose();
      await stopFixture(fixture);
    }
  });

  it("does not misjudge alternating Codex account switches across two connections as no-op", async () => {
    const dir = await makeTempDir("cx-codex-dual-conn-");
    const codexHome = path.join(dir, "codex-home");
    const authSlotsDir = path.join(dir, "auth-slots");
    await mkdir(codexHome, { recursive: true });

    const authA = `${JSON.stringify({ OPENAI_API_KEY: "sk-account-a-1111" }, null, 2)}\n`;
    const authB = `${JSON.stringify({ OPENAI_API_KEY: "sk-account-b-2222" }, null, 2)}\n`;

    let running = true;
    const scope: CodexAuthScope = {
      get closed() {
        return false;
      },
      owner: {
        get running() {
          return running;
        },
        get activeThreadIds() {
          return [];
        },
        activeTurnId: () => undefined,
        controlRequest: async (method) => {
          if (method === "account/read") {
            return { result: { account: { type: "apiKey" }, requiresOpenaiAuth: true } };
          }
          return { result: {} };
        },
        onTurnCompleted: () => () => undefined,
      },
      start: async () => {
        running = true;
      },
      stop: async () => {
        running = false;
      },
    };
    const sharedCodexAuth = new CodexAuthController({
      codexHome,
      authSlotsDir,
      scope,
      environment: () => ({}),
      resolveCodexExecutable: () => "/usr/local/bin/codex",
    });

    await writeFile(path.join(codexHome, "auth.json"), authB, { mode: 0o600 });
    const slotBId = (
      await sharedCodexAuth.handle({ harnessId: harnessIdSchema.parse("codex"), action: "status" })
    ).activeAccountId!;
    await writeFile(path.join(codexHome, "auth.json"), authA, { mode: 0o600 });
    const slotAId = (
      await sharedCodexAuth.handle({ harnessId: harnessIdSchema.parse("codex"), action: "status" })
    ).activeAccountId!;

    const refresh1 = vi.fn(async (): Promise<CodexAccountListResult> => ({
      version: 2,
      currentAccountId: "acct-1",
      phase: "ready",
      revision: 2,
      accounts: [{ accountId: "acct-1", label: "acct-1" }],
    }));
    const refresh2 = vi.fn(async (): Promise<CodexAccountListResult> => ({
      version: 2,
      currentAccountId: "acct-2",
      phase: "ready",
      revision: 2,
      accounts: [{ accountId: "acct-2", label: "acct-2" }],
    }));

    const fixture1 = createFixture({
      accountControl: new SingleNativeCodexAccount(
        () => ({
          version: 2,
          currentAccountId: "acct-1",
          phase: "ready",
          revision: 1,
          accounts: [{ accountId: "acct-1", label: "acct-1" }],
        }),
        refresh1,
      ),
      codexAuth: sharedCodexAuth,
    });
    const fixture2 = createFixture({
      accountControl: new SingleNativeCodexAccount(
        () => ({
          version: 2,
          currentAccountId: "acct-2",
          phase: "ready",
          revision: 1,
          accounts: [{ accountId: "acct-2", label: "acct-2" }],
        }),
        refresh2,
      ),
      codexAuth: sharedCodexAuth,
    });

    try {
      await Promise.all([fixture1.ready, fixture2.ready]);

      // Connection 1 observes slotA active.
      const status1 = await fixture1.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
        harnessId: "codex",
        action: "status",
      });
      expect((status1 as { result: HarnessAuthStatus }).result.activeAccountId).toBe(slotAId);

      // Connection 2 switches active slot from A -> B.
      const switchOn2 = await fixture2.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
        harnessId: "codex",
        action: "switchAccount",
        accountId: slotBId,
      });
      expect((switchOn2 as { result: HarnessAuthStatus }).result.activeAccountId).toBe(slotBId);
      await fixture2.collector.waitFor((m) => m.method === "codexhost/account/changed");
      expect(refresh2).toHaveBeenCalledTimes(1);

      // Connection 1 now switches B -> A. Even though Connection 1 last observed slotA,
      // the shared controller performed a real switch so Connection 1 must refresh and broadcast.
      const switchBackOn1 = await fixture1.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
        harnessId: "codex",
        action: "switchAccount",
        accountId: slotAId,
      });
      expect((switchBackOn1 as { result: HarnessAuthStatus }).result.activeAccountId).toBe(slotAId);
      await fixture1.collector.waitFor((m) => m.method === "codexhost/account/changed");
      await fixture1.collector.waitFor(
        (m) =>
          m.method === HARNESS_ACCOUNTS_CHANGED_METHOD &&
          (m.params as { harnessId?: string } | undefined)?.harnessId === "codex",
      );
      expect(refresh1).toHaveBeenCalledTimes(1);

      // Switching Connection 1 to slotA again is a true no-op and must not re-trigger refresh.
      const noopOn1 = await fixture1.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
        harnessId: "codex",
        action: "switchAccount",
        accountId: slotAId,
      });
      expect((noopOn1 as { result: HarnessAuthStatus }).result.activeAccountId).toBe(slotAId);
      expect(refresh1).toHaveBeenCalledTimes(1);
    } finally {
      await sharedCodexAuth.dispose();
      await Promise.all([stopFixture(fixture1), stopFixture(fixture2)]);
    }
  });

  it("refreshes accountControl and broadcasts restored Codex account when switchAccount fails", async () => {
    const accountRefresh = vi.fn(async (): Promise<CodexAccountListResult> => ({
      version: 2,
      currentAccountId: "slot-a",
      phase: "ready",
      revision: 3,
      accounts: [{ accountId: "slot-a", label: "alice@example.com", email: "alice@example.com" }],
    }));
    const accountControl = new SingleNativeCodexAccount(
      () => ({
        version: 2,
        currentAccountId: null,
        phase: "ready",
        revision: 1,
        accounts: [],
      }),
      accountRefresh,
    );

    const codexAuthHandle = vi.fn(async (): Promise<HarnessAuthStatus> => {
      throw new Error(
        "Official Codex account verification failed at account/read (RPC -32001: Bearer secret-xyz-999)",
      );
    });

    const fixture = createFixture({
      accountControl,
      codexAuth: { handle: codexAuthHandle },
    });

    try {
      await fixture.ready;

      const failed = await fixture.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
        harnessId: "codex",
        action: "switchAccount",
        accountId: "slot-b",
      });
      expect(failed).toMatchObject({ error: { code: -32077 } });
      const msg = (failed as { error: { message: string } }).error.message;
      expect(msg).toContain("RPC -32001");
      expect(msg).not.toContain("secret-xyz-999");

      await fixture.collector.waitFor(
        (m) =>
          m.method === "codexhost/account/changed" &&
          (m.params as { currentAccountId?: string } | undefined)?.currentAccountId === "slot-a",
      );
      await fixture.collector.waitFor(
        (m) =>
          m.method === HARNESS_ACCOUNTS_CHANGED_METHOD &&
          (m.params as { harnessId?: string } | undefined)?.harnessId === "codex",
      );
      expect(accountRefresh).toHaveBeenCalledTimes(1);
    } finally {
      await stopFixture(fixture);
    }
  });
});
