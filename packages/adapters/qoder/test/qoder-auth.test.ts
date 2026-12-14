import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";
import { harnessIdSchema } from "@codexhost/shared-contracts";

import {
  QODER_CN_PAT_METHOD_ID,
  QODER_OAUTH_METHOD_ID,
  QODER_PAT_METHOD_ID,
  QoderAdapter,
  resolveQoderCommandInvocation,
  type QoderLoginProcess,
  type QoderOptions,
  type QoderQuery,
} from "../src/index.js";
import { createQoderAuth } from "../src/qoder-auth.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class FakeLoginProcess extends EventEmitter implements QoderLoginProcess {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly signals: Array<NodeJS.Signals | number | undefined> = [];
  killed = false;

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = true;
    this.signals.push(signal);
    return true;
  }
}

function fakeQuery(): QoderQuery {
  return {
    getAvailableModels: async () => [{ value: "auto", displayName: "Auto" }],
    close: async () => {},
  } as unknown as QoderQuery;
}

describe("QoderAdapter auth (global & cn)", () => {
  it("adds/switches PAT slots, injects QODER_PERSONAL_ACCESS_TOKEN, updates qoderAuthForEnvironment, and clears cache", async () => {
    const root = await makeTempDir("cx-qoder-auth-");
    const slotsDir = path.join(root, "auth-slots");
    const harnessId = harnessIdSchema.parse("qoder");
    const capturedOptions: QoderOptions[] = [];

    const adapter = new QoderAdapter({
      variant: "global",
      authSlotsDir: slotsDir,
      environment: {},
      resolveExecutable: () => "/fake/qodercli",
      queryFactory: ({ options }) => {
        capturedOptions.push(options ?? {});
        return fakeQuery();
      },
    });

    const slot1 = await adapter.auth.handle({
      harnessId,
      action: "loginStart",
      methodId: QODER_PAT_METHOD_ID,
      options: { label: "PAT One" },
      secrets: { token: "qoder-pat-secret-one" },
    });
    expect(slot1.authenticated).toBe(true);
    const id1 = slot1.activeAccountId!;

    const indexRaw = await readFile(path.join(slotsDir, "qoder", "index.json"), "utf8");
    expect(indexRaw).not.toContain("qoder-pat-secret-one");

    await adapter.inspect({ cwd: root });
    expect(capturedOptions).toHaveLength(1);
    expect(capturedOptions[0]?.env?.QODER_PERSONAL_ACCESS_TOKEN).toBe("qoder-pat-secret-one");
    expect(capturedOptions[0]?.auth?.type).toBe("accessToken");

    // Add second slot
    const slot2 = await adapter.auth.handle({
      harnessId,
      action: "loginStart",
      methodId: QODER_PAT_METHOD_ID,
      addAsNewSlot: true,
      options: { label: "PAT Two" },
      secrets: { token: "qoder-pat-secret-two" },
    });
    const id2 = slot2.activeAccountId!;
    expect(id2).not.toBe(id1);
    expect(slot2.accounts).toHaveLength(2);

    // Cache cleared -> inspect uses second PAT
    await adapter.inspect({ cwd: root });
    expect(capturedOptions).toHaveLength(2);
    expect(capturedOptions[1]?.env?.QODER_PERSONAL_ACCESS_TOKEN).toBe("qoder-pat-secret-two");

    // Switch back to Slot 1 -> cache cleared, env restored
    await adapter.auth.handle({ harnessId, action: "switchAccount", accountId: id1 });
    await adapter.inspect({ cwd: root });
    expect(capturedOptions).toHaveLength(3);
    expect(capturedOptions[2]?.env?.QODER_PERSONAL_ACCESS_TOKEN).toBe("qoder-pat-secret-one");

    // Logout removes active slot
    const afterLogout = await adapter.auth.handle({ harnessId, action: "logout" });
    expect(afterLogout.authenticated).toBe(false);
    expect(afterLogout.accounts).toHaveLength(1);
    expect(afterLogout.accounts[0]?.id).toBe(id2);

    await adapter.close();
  });

  it("runs non-blocking browser-oauth with NO_BROWSER=1, extracts URL, handles completion and cancellation, and isolates qoder-cn", async () => {
    const root = await makeTempDir("cx-qoder-cn-oauth-");
    const slotsDir = path.join(root, "auth-slots");
    const harnessId = harnessIdSchema.parse("qoder-cn");
    const spawned: Array<{ executable: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
    const processes: FakeLoginProcess[] = [];
    const capturedOptions: QoderOptions[] = [];

    const adapter = new QoderAdapter({
      variant: "cn",
      authSlotsDir: slotsDir,
      environment: { QODERCN_PERSONAL_ACCESS_TOKEN: "ambient-pat-cn" },
      resolveExecutable: () => "/fake/qoderclicn",
      queryFactory: ({ options }) => {
        capturedOptions.push(options ?? {});
        return fakeQuery();
      },
      spawnLogin: vi.fn((executable, args, opts) => {
        spawned.push({ executable, args, env: opts.env });
        const proc = new FakeLoginProcess();
        processes.push(proc);
        queueMicrotask(() => {
          proc.stdout.write(
            "\u001b[32mOpen https://auth.qoder.com.cn/oauth?code=abc to sign in\u001b[0m\n",
          );
        });
        return proc;
      }),
    });

    // Add CN PAT first
    const patStatus = await adapter.auth.handle({
      harnessId,
      action: "loginStart",
      methodId: QODER_CN_PAT_METHOD_ID,
      options: { label: "CN PAT" },
      secrets: { token: "cn-pat-9999" },
    });
    expect(patStatus.authenticated).toBe(true);

    // Start OAuth login (non-blocking)
    const started = await adapter.auth.handle({
      harnessId,
      action: "loginStart",
      methodId: QODER_OAUTH_METHOD_ID,
    });
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.executable).toBe("/fake/qoderclicn");
    expect(spawned[0]?.args).toEqual(["login"]);
    expect(spawned[0]?.env.NO_BROWSER).toBe("1");
    expect(spawned[0]?.env.QODERCN_PERSONAL_ACCESS_TOKEN).toBeUndefined();
    expect(started.activeLogin?.state).toBe("waiting");
    expect(started.activeLogin?.verificationUri).toBe("https://auth.qoder.com.cn/oauth?code=abc");

    // Simulate login success
    processes[0]!.emit("exit", 0, null);
    await vi.waitFor(async () => {
      const completed = await adapter.auth.handle({
        harnessId,
        action: "loginStatus",
        loginId: started.activeLogin!.loginId,
      });
      expect(completed.activeLogin?.state).toBe("succeeded");
      expect(completed.activeAccountId).toBe("native-oauth");
    });

    // Active OAuth slot suppresses PAT env so SDK uses qodercliAuth().
    await adapter.inspect({ cwd: root });
    expect(capturedOptions[0]?.env?.QODERCN_PERSONAL_ACCESS_TOKEN).toBeUndefined();
    expect(capturedOptions[0]?.auth?.type).toBe("qodercli");

    // Start another OAuth login and verify loginCancel kills child process.
    const second = await adapter.auth.handle({
      harnessId,
      action: "loginStart",
      methodId: QODER_OAUTH_METHOD_ID,
    });
    await adapter.auth.handle({
      harnessId,
      action: "loginCancel",
      loginId: second.activeLogin!.loginId,
    });
    expect(processes[1]?.killed).toBe(true);

    await adapter.close();
  });

  it("wraps .js entrypoints, clears native OAuth on logout, clamps long labels, and escalates timeout to SIGKILL with exit guard", async () => {
    expect(resolveQoderCommandInvocation("C:\\npm\\qodercli.js", ["login"])).toEqual({
      command: process.execPath,
      args: ["C:\\npm\\qodercli.js", "login"],
    });
    expect(resolveQoderCommandInvocation("/usr/local/bin/qodercli", ["login"])).toEqual({
      command: "/usr/local/bin/qodercli",
      args: ["login"],
    });

    const root = await makeTempDir("cx-qoder-hardening-");
    const slotsDir = path.join(root, "auth-slots");
    const harnessId = harnessIdSchema.parse("qoder");
    const logoutCalls: Array<{ executable: string; args: string[] }> = [];
    const processes: FakeLoginProcess[] = [];

    const auth = createQoderAuth({
      variant: "global",
      authSlotsDir: slotsDir,
      environment: {},
      resolveExecutable: () => "/fake/qodercli",
      loginTimeoutMs: 25,
      killGraceMs: 25,
      spawnLogin: () => {
        const proc = new FakeLoginProcess();
        processes.push(proc);
        queueMicrotask(() => {
          proc.stdout.write("Open https://auth.qoder.com/oauth\n");
        });
        return proc;
      },
      runLogout: async (executable, args) => {
        logoutCalls.push({ executable, args });
      },
    });

    // Long label (>320 chars) must be clamped so status never throws ZodError.
    const longLabel = "Q".repeat(600);
    const patStatus = await auth.handle({
      harnessId,
      action: "loginStart",
      methodId: QODER_PAT_METHOD_ID,
      options: { label: longLabel },
      secrets: { token: "qoder-pat-long-label" },
    });
    expect(patStatus.accounts[0]?.label.length).toBe(320);

    // Complete OAuth login, then logout -> must invoke native `qodercli logout`.
    const oauthStart = await auth.handle({
      harnessId,
      action: "loginStart",
      methodId: QODER_OAUTH_METHOD_ID,
    });
    processes[0]!.emit("exit", 0, null);
    await vi.waitFor(async () => {
      const oauthDone = await auth.handle({
        harnessId,
        action: "loginStatus",
        loginId: oauthStart.activeLogin!.loginId,
      });
      expect(oauthDone.activeAccountId).toBe("native-oauth");
    });

    const afterLogout = await auth.handle({ harnessId, action: "logout" });
    expect(logoutCalls).toEqual([{ executable: "/fake/qodercli", args: ["logout"] }]);
    expect(afterLogout.accounts.some((a) => a.id === "native-oauth")).toBe(false);

    // Timeout sends SIGTERM -> SIGKILL and ignores late exit(0).
    const hanging = await auth.handle({
      harnessId,
      action: "loginStart",
      methodId: QODER_OAUTH_METHOD_ID,
    });
    const hangingProc = processes[1]!;
    await vi.waitFor(() => {
      expect(hangingProc.signals).toEqual(["SIGTERM", "SIGKILL"]);
    });

    const polled = await auth.handle({
      harnessId,
      action: "loginStatus",
      loginId: hanging.activeLogin!.loginId,
    });
    expect(polled.activeLogin?.state).toBe("failed");
    expect(polled.activeLogin?.error).toContain("timed out");

    hangingProc.emit("exit", 0, null);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const afterLateExit = await auth.handle({ harnessId, action: "status" });
    expect(afterLateExit.accounts.some((a) => a.id === "native-oauth")).toBe(false);

    await auth.dispose?.();
  });

  it.each([
    {
      variant: "global" as const,
      harnessId: "qoder",
      displayName: "Qoder",
      executable: "/fake/qodercli",
      envVar: "QODER_PERSONAL_ACCESS_TOKEN",
    },
    {
      variant: "cn" as const,
      harnessId: "qoder-cn",
      displayName: "Qoder CN",
      executable: "/fake/qoderclicn",
      envVar: "QODERCN_PERSONAL_ACCESS_TOKEN",
    },
  ])(
    "detects native $harnessId CLI auth via inspectAccount/probe, deduplicates & caches status, and handles logged-out state",
    async ({ variant, harnessId: rawHarnessId, displayName, executable }) => {
      const root = await makeTempDir(`cx-${rawHarnessId}-native-`);
      const slotsDir = path.join(root, "auth-slots");
      const harnessId = harnessIdSchema.parse(rawHarnessId);

      let releaseProbe!: () => void;
      const probeGate = new Promise<void>((resolve) => {
        releaseProbe = resolve;
      });
      const queryFactory = vi.fn((input): QoderQuery => {
        const expectedExposeVar =
          variant === "cn" ? "QODERCN_EXPOSE_TOKEN_USAGE" : "QODER_EXPOSE_TOKEN_USAGE";
        const unexpectedExposeVar =
          variant === "cn" ? "QODER_EXPOSE_TOKEN_USAGE" : "QODERCN_EXPOSE_TOKEN_USAGE";
        expect(input.options?.env?.[expectedExposeVar]).toBe("1");
        expect(input.options?.env?.[unexpectedExposeVar]).toBeUndefined();
        return {
          getUsageInfo: async () => {
            await probeGate;
            return {
              userType: "teams",
              userQuota: { used: 10, total: 100, percentage: 10, unit: "credits" },
            };
          },
          accountInfo: async () => ({ email: `${rawHarnessId}@example.com` }),
          close: async () => undefined,
        } as unknown as QoderQuery;
      });

      const adapter = new QoderAdapter({
        variant,
        authSlotsDir: slotsDir,
        environment: {},
        resolveExecutable: () => executable,
        queryFactory,
      });

      // Concurrent status calls share a single in-flight probe.
      const pendingA = adapter.auth.handle({ harnessId, action: "status" });
      const pendingB = adapter.auth.handle({ harnessId, action: "status" });
      releaseProbe();
      const [statusA, statusB] = await Promise.all([pendingA, pendingB]);

      expect(queryFactory).toHaveBeenCalledTimes(1);
      for (const status of [statusA, statusB]) {
        expect(status).toMatchObject({
          harnessId,
          authenticated: true,
          activeAccountId: "native",
          accounts: [
            {
              id: "native",
              label: `${rawHarnessId}@example.com`,
              email: `${rawHarnessId}@example.com`,
              plan: "teams",
              provider: displayName,
              authKind: "oauth",
              active: true,
              removable: false,
              switchable: false,
            },
          ],
        });
      }

      // Subsequent status within TTL reuses the cache without probing again.
      const cachedStatus = await adapter.auth.handle({ harnessId, action: "status" });
      expect(cachedStatus.authenticated).toBe(true);
      expect(cachedStatus.activeAccountId).toBe("native");
      expect(queryFactory).toHaveBeenCalledTimes(1);
      await adapter.close();

      // Reuses native identity collected by inspectAccount() without spawning a second probe.
      const inspectQueryFactory = vi.fn((input): QoderQuery => {
        const expectedExposeVar =
          variant === "cn" ? "QODERCN_EXPOSE_TOKEN_USAGE" : "QODER_EXPOSE_TOKEN_USAGE";
        const unexpectedExposeVar =
          variant === "cn" ? "QODER_EXPOSE_TOKEN_USAGE" : "QODERCN_EXPOSE_TOKEN_USAGE";
        expect(input.options?.env?.[expectedExposeVar]).toBe("1");
        expect(input.options?.env?.[unexpectedExposeVar]).toBeUndefined();
        return {
          getUsageInfo: async () => ({
            userType: "pro",
            userQuota: { used: 5, total: 50, percentage: 10 },
          }),
          accountInfo: async () => ({ email: `cached-${rawHarnessId}@example.com` }),
          close: async () => undefined,
        } as unknown as QoderQuery;
      });
      const cachedAdapter = new QoderAdapter({
        variant,
        authSlotsDir: slotsDir,
        environment: {},
        resolveExecutable: () => executable,
        queryFactory: inspectQueryFactory,
      });

      const snapshot = await cachedAdapter.inspectAccount();
      expect(snapshot).toMatchObject({ email: `cached-${rawHarnessId}@example.com`, plan: "pro" });
      const fromInspect = await cachedAdapter.auth.handle({ harnessId, action: "status" });
      expect(inspectQueryFactory).toHaveBeenCalledTimes(1);
      expect(fromInspect).toMatchObject({
        authenticated: true,
        activeAccountId: "native",
        accounts: [
          {
            id: "native",
            email: `cached-${rawHarnessId}@example.com`,
            plan: "pro",
            provider: displayName,
            authKind: "oauth",
            active: true,
            removable: false,
            switchable: false,
          },
        ],
      });
      await cachedAdapter.close();

      // Returns authenticated: false when native CLI is not logged in.
      const loggedOutAdapter = new QoderAdapter({
        variant,
        authSlotsDir: slotsDir,
        environment: {},
        resolveExecutable: () => executable,
        queryFactory: () =>
          ({
            getUsageInfo: async () => {
              throw new Error("Not logged in");
            },
            accountInfo: async () => {
              throw new Error("Not logged in");
            },
            close: async () => undefined,
          }) as unknown as QoderQuery,
      });
      const loggedOut = await loggedOutAdapter.auth.handle({ harnessId, action: "status" });
      expect(loggedOut.authenticated).toBe(false);
      expect(loggedOut.activeAccountId).toBeUndefined();
      expect(loggedOut.accounts).toEqual([]);
      await loggedOutAdapter.close();
    },
  );

  it("prioritizes managed PAT slots and env PAT over native auth without leaking PAT identity into native cache", async () => {
    const root = await makeTempDir("cx-qoder-precedence-");
    const slotsDir = path.join(root, "auth-slots");
    const harnessId = harnessIdSchema.parse("qoder");

    // 1) Env PAT takes precedence and inspectAccount() under env PAT does not seed native cache.
    const envProbe = vi.fn(async () => ({ email: "native@example.com", plan: "teams" }));
    const envAdapter = new QoderAdapter({
      variant: "global",
      authSlotsDir: slotsDir,
      environment: { QODER_PERSONAL_ACCESS_TOKEN: "ambient-pat-token" },
      resolveExecutable: () => "/fake/qodercli",
      probeNativeAuth: envProbe,
      queryFactory: () =>
        ({
          getUsageInfo: async () => ({
            userType: "enterprise",
            userQuota: { used: 1, total: 100, percentage: 1 },
          }),
          accountInfo: async () => ({ email: "pat-env@example.com" }),
          close: async () => undefined,
        }) as unknown as QoderQuery,
    });

    await envAdapter.inspectAccount();
    const envStatus = await envAdapter.auth.handle({ harnessId, action: "status" });
    expect(envStatus.authenticated).toBe(true);
    expect(envStatus.activeAccountId).toBe("env");
    expect(envProbe).not.toHaveBeenCalled();
    await envAdapter.close();

    // 2) Active managed PAT slot takes precedence; inspecting under PAT slot must not poison native cache after logout.
    let nativeLoggedIn = false;
    const queryFactory = vi.fn(({ options }: { options?: QoderOptions }): QoderQuery => {
      const hasPat = Boolean(options?.env?.QODER_PERSONAL_ACCESS_TOKEN);
      return {
        getUsageInfo: async () =>
          hasPat
            ? { userType: "enterprise", userQuota: { used: 1, total: 100, percentage: 1 } }
            : nativeLoggedIn
              ? { userType: "teams", userQuota: { used: 2, total: 100, percentage: 2 } }
              : null,
        accountInfo: async () =>
          hasPat
            ? { email: "managed-pat@example.com" }
            : nativeLoggedIn
              ? { email: "native-real@example.com" }
              : {},
        close: async () => undefined,
      } as unknown as QoderQuery;
    });

    const adapter = new QoderAdapter({
      variant: "global",
      authSlotsDir: slotsDir,
      environment: {},
      resolveExecutable: () => "/fake/qodercli",
      queryFactory,
    });

    const added1 = await adapter.auth.handle({
      harnessId,
      action: "loginStart",
      methodId: QODER_PAT_METHOD_ID,
      options: { label: "PAT A" },
      secrets: { token: "pat-secret-a" },
    });
    const added2 = await adapter.auth.handle({
      harnessId,
      action: "loginStart",
      methodId: QODER_PAT_METHOD_ID,
      addAsNewSlot: true,
      options: { label: "PAT B" },
      secrets: { token: "pat-secret-b" },
    });
    expect(added2.activeAccountId).not.toBe(added1.activeAccountId);

    // inspectAccount runs with active PAT B -> must NOT seed native cache with managed-pat@example.com.
    const patSnapshot = await adapter.inspectAccount();
    expect(patSnapshot?.email).toBe("managed-pat@example.com");

    // Removing active PAT B leaves no active slot; native is logged out -> must report unauthenticated, not managed-pat!
    const afterRemovingPatB = await adapter.auth.handle({ harnessId, action: "logout" });
    expect(afterRemovingPatB.authenticated).toBe(false);
    expect(afterRemovingPatB.accounts).toHaveLength(1);
    expect(afterRemovingPatB.accounts[0]?.id).toBe(added1.activeAccountId);

    // When native CLI becomes logged in and refreshed, native account is listed alongside inactive saved PAT A.
    nativeLoggedIn = true;
    const withNativeAndSavedSlot = await adapter.auth.handle({
      harnessId,
      action: "status",
      refresh: true,
    });
    expect(withNativeAndSavedSlot.authenticated).toBe(true);
    expect(withNativeAndSavedSlot.activeAccountId).toBe("native");
    expect(withNativeAndSavedSlot.accounts.map((account) => account.id)).toEqual([
      "native",
      added1.activeAccountId,
    ]);
    expect(withNativeAndSavedSlot.accounts[0]).toMatchObject({
      id: "native",
      email: "native-real@example.com",
      plan: "teams",
      active: true,
      removable: false,
      switchable: false,
    });
    expect(withNativeAndSavedSlot.accounts[1]).toMatchObject({
      id: added1.activeAccountId,
      active: false,
      switchable: true,
    });

    await adapter.close();
  });

  it("invalidates native auth cache on refresh: true, TTL expiry, and native logout (default and explicit accountId: 'native')", async () => {
    const root = await makeTempDir("cx-qoder-native-refresh-");
    const slotsDir = path.join(root, "auth-slots");
    const harnessId = harnessIdSchema.parse("qoder");
    let nowMs = 1_000_000;
    let nativeState: { email?: string; plan?: string } | null = {
      email: "initial@example.com",
      plan: "pro",
    };
    const probeNativeAuth = vi.fn(async () => nativeState);
    const logoutCalls: Array<{ executable: string; args: string[] }> = [];

    const auth = createQoderAuth({
      variant: "global",
      authSlotsDir: slotsDir,
      environment: {},
      resolveExecutable: () => "/fake/qodercli",
      now: () => new Date(nowMs),
      nativeAuthCacheTtlMs: 30_000,
      probeNativeAuth,
      runLogout: async (executable, args) => {
        logoutCalls.push({ executable, args });
        nativeState = null;
      },
    });

    const initial = await auth.handle({ harnessId, action: "status" });
    expect(initial).toMatchObject({
      authenticated: true,
      activeAccountId: "native",
      accounts: [{ id: "native", email: "initial@example.com", plan: "pro" }],
    });
    expect(probeNativeAuth).toHaveBeenCalledTimes(1);

    // Mutate underlying native state; cached status stays unchanged until refresh or TTL expiry.
    nativeState = { email: "updated@example.com", plan: "teams" };
    const cached = await auth.handle({ harnessId, action: "status" });
    expect(cached.accounts[0]?.email).toBe("initial@example.com");
    expect(probeNativeAuth).toHaveBeenCalledTimes(1);

    // refresh: true bypasses and refreshes the cache immediately.
    const refreshed = await auth.handle({ harnessId, action: "status", refresh: true });
    expect(refreshed.accounts[0]).toMatchObject({
      id: "native",
      email: "updated@example.com",
      plan: "teams",
    });
    expect(probeNativeAuth).toHaveBeenCalledTimes(2);
    expect(probeNativeAuth).toHaveBeenLastCalledWith({ refresh: true });

    // Advancing clock past TTL refreshes on next status call.
    nativeState = { email: "ttl-refreshed@example.com", plan: "teams" };
    nowMs += 31_000;
    const afterTtl = await auth.handle({ harnessId, action: "status" });
    expect(afterTtl.accounts[0]?.email).toBe("ttl-refreshed@example.com");
    expect(probeNativeAuth).toHaveBeenCalledTimes(3);

    // Default logout from native auth runs native `qodercli logout`, invalidates cache, and returns unauthenticated.
    const afterLogout = await auth.handle({ harnessId, action: "logout" });
    expect(logoutCalls).toEqual([{ executable: "/fake/qodercli", args: ["logout"] }]);
    expect(afterLogout.authenticated).toBe(false);
    expect(afterLogout.activeAccountId).toBeUndefined();
    expect(afterLogout.accounts).toEqual([]);

    // Explicit logout with accountId: "native" also clears native OAuth and invalidates cache.
    nativeState = { email: "relogged@example.com", plan: "teams" };
    const relogged = await auth.handle({ harnessId, action: "status", refresh: true });
    expect(relogged.authenticated).toBe(true);

    const afterExplicitLogout = await auth.handle({
      harnessId,
      action: "logout",
      accountId: "native",
    });
    expect(logoutCalls).toHaveLength(2);
    expect(afterExplicitLogout.authenticated).toBe(false);
    expect(afterExplicitLogout.accounts).toEqual([]);

    await auth.dispose?.();
  });
});
