import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeHarnessAdapter } from "@codexhost/harness-adapter/testing";
import {
  HARNESS_AUTH_EXTERNAL_CLIENT_CONFLICT_CODE,
  harnessIdSchema,
  type HarnessAccountSnapshot,
  type HarnessAuthParams,
  type HarnessAuthStatus,
} from "@codexhost/shared-contracts";

import {
  BrokeredHarnessAdapter,
  startHarnessBrokerServer,
  type HarnessBrokerServer,
} from "../src/index.js";
import { harnessErrorSchema } from "../src/validation.js";

const roots: string[] = [];
const servers: HarnessBrokerServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixturePaths(): Promise<{ descriptorPath: string; socketPath: string }> {
  const root = await mkdtemp(path.join(os.tmpdir(), "cx-broker-auth-"));
  roots.push(root);
  return {
    descriptorPath: path.join(root, "broker.json"),
    socketPath:
      process.platform === "win32"
        ? `\\\\.\\pipe\\cx-broker-auth-${randomUUID()}`
        : path.join(root, "b.sock"),
  };
}

function waitingStatus(loginId = "login-1"): HarnessAuthStatus {
  return {
    harnessId: harnessIdSchema.parse("claude-code"),
    mode: "single-slot",
    authenticated: false,
    accounts: [],
    methods: [
      { id: "oauth", label: "Claude OAuth", primitive: "browser-oauth", remoteSupported: true },
    ],
    activeLogin: {
      loginId,
      methodId: "oauth",
      primitive: "browser-oauth",
      state: "waiting",
      verificationUri: "https://claude.ai/oauth/authorize",
      canSubmitCallback: true,
    },
  };
}

describe("harness-broker auth forwarding", () => {
  it("accepts configurationRequired and credentialAccessRequired in harnessErrorSchema", () => {
    expect(
      harnessErrorSchema.safeParse({
        code: "configurationRequired",
        message: "Missing provider config",
        retryable: false,
      }).success,
    ).toBe(true);
    expect(
      harnessErrorSchema.safeParse({
        code: "credentialAccessRequired",
        message: "Keychain unlock required",
        retryable: true,
      }).success,
    ).toBe(true);
  });

  it("forwards auth RPCs without blocking state.queue, clears credits on switch, and cancels active logins on disconnect", async () => {
    const paths = await fixturePaths();
    const slowLogin = Promise.withResolvers<HarnessAuthStatus>();
    const cancelledLoginIds: string[] = [];
    const base = new FakeHarnessAdapter(harnessIdSchema.parse("claude-code"));

    let activeLoginId: string | undefined;
    const authHandle = vi.fn(async (params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
      if (params.action === "loginStart") {
        if (params.methodId === "slow") {
          return slowLogin.promise;
        }
        activeLoginId = "login-live";
        return waitingStatus(activeLoginId);
      }
      if (params.action === "loginCancel") {
        cancelledLoginIds.push(params.loginId);
        activeLoginId = undefined;
        return {
          harnessId: harnessIdSchema.parse("claude-code"),
          mode: "single-slot",
          authenticated: false,
          accounts: [],
          methods: [],
        };
      }
      if (params.action === "switchAccount") {
        return {
          harnessId: harnessIdSchema.parse("claude-code"),
          mode: "single-slot",
          authenticated: true,
          activeAccountId: params.accountId,
          accounts: [
            {
              id: params.accountId,
              label: "Work",
              authKind: "oauth",
              active: true,
            },
          ],
          methods: [],
        };
      }
      return {
        harnessId: harnessIdSchema.parse("claude-code"),
        mode: "single-slot",
        authenticated: true,
        accounts: [],
        methods: [],
        ...(activeLoginId ? { activeLogin: waitingStatus(activeLoginId).activeLogin } : {}),
      };
    });

    const accounts: HarnessAccountSnapshot[] = [
      {
        label: "Work",
        plan: "Max",
        credits: {
          usedPercent: 20,
          periodType: "five_hour",
        },
      },
    ];
    Object.assign(base, {
      auth: { handle: authHandle },
      credits: () => ({ usedPercent: 20, periodType: "five_hour" }),
      inspectAccounts: vi.fn(async () => accounts),
    });

    const retired = vi.fn();
    const server = await startHarnessBrokerServer({
      ...paths,
      adapter: base,
      idle: { timeoutMs: 80, onRetire: retired },
    });
    servers.push(server);

    const client = new BrokeredHarnessAdapter({
      harnessId: "claude-code",
      descriptorPath: paths.descriptorPath,
      startBroker: false,
      auth: true,
    });

    try {
      expect(client.auth).toBeDefined();
      expect(await client.inspectAccounts()).toEqual(accounts);

      // Populate credit cache then verify switchAccount clears it.
      await client.refreshCredits?.();
      expect(client.credits?.()).toEqual({ usedPercent: 20, periodType: "five_hour" });
      await client.auth!.handle({
        harnessId: harnessIdSchema.parse("claude-code"),
        action: "switchAccount",
        accountId: "slot-2",
      });
      expect(client.credits?.()).toBeNull();

      // Verify slow auth RPC does not block state.queue for adapter.inspect.
      const pendingSlow = client.auth!.handle({
        harnessId: harnessIdSchema.parse("claude-code"),
        action: "loginStart",
        methodId: "slow",
      });
      const inspection = await client.inspect();
      expect(inspection.status).toBe("ready");
      slowLogin.resolve(waitingStatus("login-slow"));
      await pendingSlow;
      await client.auth!.handle({
        harnessId: harnessIdSchema.parse("claude-code"),
        action: "loginCancel",
        loginId: "login-slow",
      });

      // Start an active login and verify broker stays busy (does not retire while waiting).
      const started = await client.auth!.handle({
        harnessId: harnessIdSchema.parse("claude-code"),
        action: "loginStart",
        methodId: "oauth",
      });
      expect(started.activeLogin?.loginId).toBe("login-live");
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(retired).not.toHaveBeenCalled();
    } finally {
      // Closing client disconnects socket; server must cancel the orphaned login-live.
      await client.close();
    }

    await vi.waitFor(() => {
      expect(cancelledLoginIds).toContain("login-live");
    });
  });

  it("cancels active auth logins when broker server closes", async () => {
    const paths = await fixturePaths();
    const cancelled: string[] = [];
    const base = new FakeHarnessAdapter(harnessIdSchema.parse("claude-code"));
    Object.assign(base, {
      auth: {
        handle: async (params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
          if (params.action === "loginStart") return waitingStatus("login-close");
          if (params.action === "loginCancel") cancelled.push(params.loginId);
          return {
            harnessId: harnessIdSchema.parse("claude-code"),
            mode: "single-slot",
            authenticated: false,
            accounts: [],
            methods: [],
          };
        },
      },
    });

    const server = await startHarnessBrokerServer({ ...paths, adapter: base });
    servers.push(server);

    const client = new BrokeredHarnessAdapter({
      harnessId: "claude-code",
      descriptorPath: paths.descriptorPath,
      startBroker: false,
      auth: true,
    });
    try {
      await client.auth!.handle({
        harnessId: harnessIdSchema.parse("claude-code"),
        action: "loginStart",
        methodId: "oauth",
      });
      await server.close();
      expect(cancelled).toContain("login-close");
    } finally {
      await client.close();
    }
  });

  it("preserves conflict codes and redacted network causes across auth handle and preflightMutation", async () => {
    const paths = await fixturePaths();
    const base = new FakeHarnessAdapter(harnessIdSchema.parse("antigravity"));
    const preflightMutation = vi.fn(async (params: HarnessAuthParams) => {
      if (params.action === "switchAccount" && !params.force) {
        throw Object.assign(new Error("External Antigravity client is active"), {
          code: HARNESS_AUTH_EXTERNAL_CLIENT_CONFLICT_CODE,
        });
      }
      if (params.action === "loginStart" && params.addAsNewSlot) {
        return { mutatesLiveCredential: false };
      }
    });
    const authHandle = vi.fn(async (params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
      if (params.action === "loginStart") {
        throw new TypeError("fetch failed", {
          cause: new Error(`ETIMEDOUT ${params.secrets?.key}`),
        });
      }
      if (params.action === "logout" && !params.force) {
        throw Object.assign(new Error("External Antigravity writer active during logout"), {
          code: HARNESS_AUTH_EXTERNAL_CLIENT_CONFLICT_CODE,
        });
      }
      return {
        harnessId: harnessIdSchema.parse("antigravity"),
        mode: "single-slot",
        authenticated: true,
        accounts: [],
        methods: [],
      };
    });
    Object.assign(base, {
      auth: { handle: authHandle, preflightMutation },
    });

    const server = await startHarnessBrokerServer({ ...paths, adapter: base });
    servers.push(server);

    const client = new BrokeredHarnessAdapter({
      harnessId: "antigravity",
      descriptorPath: paths.descriptorPath,
      startBroker: false,
      auth: true,
    });
    try {
      const failed = client.auth!.handle({
        harnessId: harnessIdSchema.parse("antigravity"),
        action: "loginStart",
        methodId: "key",
        secrets: { key: "sentinel" },
      });
      await expect(failed).rejects.toThrow(/ETIMEDOUT.*Network Proxy/u);
      await expect(failed).rejects.not.toThrow(/sentinel/u);
      await expect(failed).rejects.toMatchObject({
        authDiagnostic: { chain: ["fetch failed", "ETIMEDOUT [redacted]"] },
      });

      await expect(
        client.auth!.preflightMutation?.({
          harnessId: harnessIdSchema.parse("antigravity"),
          action: "switchAccount",
          accountId: "slot-2",
        }),
      ).rejects.toMatchObject({
        code: HARNESS_AUTH_EXTERNAL_CLIENT_CONFLICT_CODE,
        message: "External Antigravity client is active",
      });

      await expect(
        client.auth!.preflightMutation?.({
          harnessId: harnessIdSchema.parse("antigravity"),
          action: "switchAccount",
          accountId: "slot-2",
          force: true,
        }),
      ).resolves.toBeUndefined();

      await expect(
        client.auth!.preflightMutation?.({
          harnessId: harnessIdSchema.parse("antigravity"),
          action: "loginStart",
          methodId: "agy-oauth",
          addAsNewSlot: true,
        }),
      ).resolves.toEqual({ mutatesLiveCredential: false });

      await expect(
        client.auth!.handle({
          harnessId: harnessIdSchema.parse("antigravity"),
          action: "logout",
        }),
      ).rejects.toMatchObject({
        code: HARNESS_AUTH_EXTERNAL_CLIENT_CONFLICT_CODE,
        message: "External Antigravity writer active during logout",
      });
    } finally {
      await client.close();
    }
  });

  it("does not let read-only status polls from another client hijack activeAuthLogins ownership", async () => {
    const paths = await fixturePaths();
    const cancelled: string[] = [];
    let activeLoginId: string | undefined;
    const base = new FakeHarnessAdapter(harnessIdSchema.parse("claude-code"));
    Object.assign(base, {
      auth: {
        handle: async (params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
          if (params.action === "loginStart") {
            activeLoginId = "login-owned-by-client-a";
            return waitingStatus(activeLoginId);
          }
          if (params.action === "loginCancel") {
            cancelled.push(params.loginId);
            activeLoginId = undefined;
            return {
              harnessId: harnessIdSchema.parse("claude-code"),
              mode: "single-slot",
              authenticated: false,
              accounts: [],
              methods: [],
            };
          }
          return {
            harnessId: harnessIdSchema.parse("claude-code"),
            mode: "single-slot",
            authenticated: false,
            accounts: [],
            methods: [],
            ...(activeLoginId ? { activeLogin: waitingStatus(activeLoginId).activeLogin } : {}),
          };
        },
      },
    });

    const server = await startHarnessBrokerServer({ ...paths, adapter: base });
    servers.push(server);

    const clientA = new BrokeredHarnessAdapter({
      harnessId: "claude-code",
      descriptorPath: paths.descriptorPath,
      startBroker: false,
      auth: true,
    });
    const clientB = new BrokeredHarnessAdapter({
      harnessId: "claude-code",
      descriptorPath: paths.descriptorPath,
      startBroker: false,
      auth: true,
    });
    try {
      const started = await clientA.auth!.handle({
        harnessId: harnessIdSchema.parse("claude-code"),
        action: "loginStart",
        methodId: "oauth",
      });
      expect(started.activeLogin?.loginId).toBe("login-owned-by-client-a");

      // Second client reads status while login is active, then disconnects.
      const polled = await clientB.auth!.handle({
        harnessId: harnessIdSchema.parse("claude-code"),
        action: "status",
      });
      expect(polled.activeLogin?.loginId).toBe("login-owned-by-client-a");
      await clientB.close();
      await new Promise((resolve) => setTimeout(resolve, 40));

      // Closing the read-only client must NOT cancel clientA's active login.
      expect(cancelled).toEqual([]);
    } finally {
      await clientB.close();
      await clientA.close();
    }

    // Closing the owning client cancels the active login.
    await vi.waitFor(() => {
      expect(cancelled).toContain("login-owned-by-client-a");
    });
  });

  it("uses the extended mutation timeout budget for status({ refresh: true })", async () => {
    const paths = await fixturePaths();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const base = new FakeHarnessAdapter(harnessIdSchema.parse("antigravity"));
    Object.assign(base, {
      auth: {
        handle: async (): Promise<HarnessAuthStatus> => {
          entered.resolve();
          await release.promise;
          return {
            harnessId: harnessIdSchema.parse("antigravity"),
            mode: "single-slot",
            authenticated: true,
            accounts: [],
            methods: [],
          };
        },
      },
    });

    const server = await startHarnessBrokerServer({ ...paths, adapter: base });
    servers.push(server);

    const client = new BrokeredHarnessAdapter({
      harnessId: "antigravity",
      descriptorPath: paths.descriptorPath,
      startBroker: false,
      auth: true,
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const settled = vi.fn();
      const rejected = vi.fn();
      const pending = client.auth!.handle({
        harnessId: harnessIdSchema.parse("antigravity"),
        action: "status",
        refresh: true,
      });
      const observed = pending.then(settled, rejected);
      await entered.promise;

      // Must survive beyond the default 15s request timeout (e.g. 20s standby quota probe).
      await vi.advanceTimersByTimeAsync(25_000);
      expect(settled).not.toHaveBeenCalled();
      expect(rejected).not.toHaveBeenCalled();

      release.resolve();
      await observed;
      expect(settled).toHaveBeenCalledTimes(1);
      expect(rejected).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      vi.useRealTimers();
      await client.close();
    }
  });
});
