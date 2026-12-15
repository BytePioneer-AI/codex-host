import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";

import { afterEach, describe, expect, it, vi } from "vitest";
import { harnessIdSchema } from "@codexhost/shared-contracts";

import {
  createHermesAuthCapability,
  extractHermesOAuthHints,
  readSanitizedHermesAuthAccounts,
} from "../src/auth.js";
import { GatewayTransportPool } from "../src/gateway-transport-pool.js";
import type { HermesGatewayTransport } from "../src/gateway-transport.js";
import { HermesAdapter } from "../src/hermes-adapter.js";
import type { HermesSolsticeStatus } from "../src/solstice.js";

const harnessId = harnessIdSchema.parse("hermes");
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  vi.restoreAllMocks();
});

async function createTempHermesHome(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hermes-auth-test-"));
  tempDirs.push(dir);
  return dir;
}

function makeFakeChild() {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdin = new PassThrough();
  let killed = false;
  let exitCode: number | null = null;

  const child = Object.assign(emitter, {
    stdout,
    stderr,
    stdin,
    get killed() {
      return killed;
    },
    get exitCode() {
      return exitCode;
    },
    kill: vi.fn(() => {
      killed = true;
      return true;
    }),
  }) as unknown as ChildProcess & {
    stdout: PassThrough;
    stderr: PassThrough;
    emitExit: (code: number) => void;
  };

  child.emitExit = (code: number) => {
    exitCode = code;
    emitter.emit("close", code);
  };
  return child;
}

const readySolstice: HermesSolsticeStatus = {
  phase: "login-required",
  hermesVersion: "1.0.0",
  pluginInstalled: true,
  authenticated: false,
  models: [],
};

describe("Hermes unified auth capability", () => {
  it("reads sanitized accounts from auth.json without leaking secrets and merges Google AI Ultra", async () => {
    const home = await createTempHermesHome();
    await writeFile(
      path.join(home, "auth.json"),
      JSON.stringify({
        credential_pool: {
          anthropic: [
            {
              id: "a1b2c3",
              label: "Work Key",
              auth_type: "api_key",
              priority: 1,
              access_token: "sk-ant-super-secret-2",
            },
            {
              id: "d4e5f6",
              label: "Primary OAuth",
              auth_type: "oauth",
              priority: 0,
              email: "alice@example.com",
              access_token: "oauth-access-secret-1",
              refresh_token: "oauth-refresh-secret-1",
            },
          ],
          nous: [
            {
              id: "guest1",
              label: "Free Tier",
              auth_type: "oauth",
              priority: 0,
              source: "guest",
              free_tier: true,
              access_token: "guest-token",
            },
          ],
        },
        providers: {
          openrouter: {
            label: "OR Singleton",
            api_key: "sk-or-secret-value",
          },
        },
      }),
      "utf8",
    );

    const diskAccounts = await readSanitizedHermesAuthAccounts({ HERMES_HOME: home });
    expect(diskAccounts).toEqual([
      expect.objectContaining({
        id: "pool:anthropic:d4e5f6",
        label: "Primary OAuth",
        email: "alice@example.com",
        provider: "anthropic",
        authKind: "oauth",
        active: true,
        removable: true,
        switchable: true,
      }),
      expect.objectContaining({
        id: "pool:anthropic:a1b2c3",
        label: "Work Key",
        provider: "anthropic",
        authKind: "api_key",
        active: false,
        removable: true,
        switchable: true,
      }),
      expect.objectContaining({
        id: "provider:openrouter",
        label: "OR Singleton",
        provider: "openrouter",
        authKind: "api_key",
        active: true,
        removable: true,
        switchable: false,
      }),
    ]);
    const serialized = JSON.stringify(diskAccounts);
    expect(serialized).not.toContain("secret");
    expect(serialized).not.toContain("guest-token");

    const auth = createHermesAuthCapability({
      environment: { HERMES_HOME: home },
      inspectSolstice: async () => ({
        ...readySolstice,
        phase: "ready",
        authenticated: true,
        accountLabel: "ultra@example.com",
      }),
    });
    const status = await auth.handle({ harnessId, action: "status" });
    expect(status.mode).toBe("coexistence");
    expect(status.authenticated).toBe(true);
    expect(
      status.accounts.some(
        (a) => a.provider === "google-ai-ultra" && a.email === "ultra@example.com",
      ),
    ).toBe(true);
    expect(status.methods.map((m) => m.id)).toEqual([
      "google-ai-ultra",
      "nous",
      "openai-codex",
      "xai-oauth",
      "anthropic",
      "openrouter",
      "api-key",
    ]);
  });

  it("extracts device codes, verification URIs, and loopback redirect/callback URLs", () => {
    const deviceOut = [
      "1. Open https://portal.nousresearch.com/device",
      "2. If prompted, enter code: WXYZ-9876",
    ].join("\n");
    expect(extractHermesOAuthHints(deviceOut)).toEqual({
      verificationUri: "https://portal.nousresearch.com/device",
      userCode: "WXYZ-9876",
    });

    const openRouterOut =
      "Visit https://openrouter.ai/auth?callback_url=http%3A%2F%2F127.0.0.1%3A43210%2Fcallback";
    expect(extractHermesOAuthHints(openRouterOut)).toEqual({
      verificationUri:
        "https://openrouter.ai/auth?callback_url=http%3A%2F%2F127.0.0.1%3A43210%2Fcallback",
      redirectUri: "http://127.0.0.1:43210/callback",
    });
  });

  it("enforces Hermes >= 0.23.6 for Google AI Ultra, auto-installs missing plugin, and relays validated loopback callbacks", async () => {
    const home = await createTempHermesHome();

    // Old Hermes version is rejected cleanly.
    const oldAuth = createHermesAuthCapability({
      environment: { HERMES_HOME: home },
      inspectSolstice: async () => ({
        phase: "hermes-upgrade-required",
        hermesVersion: "0.23.5",
        pluginInstalled: false,
        authenticated: false,
        models: [],
      }),
    });
    const rejected = await oldAuth.handle({
      harnessId,
      action: "loginStart",
      methodId: "google-ai-ultra",
    });
    expect(rejected.error).toContain("0.23.6");
    expect(rejected.activeLogin).toBeUndefined();

    // Missing plugin on supported version auto-installs then spawns OAuth and relays callback.
    const runCli = vi.fn(async () => ({ stdout: "", stderr: "" }));
    const child = makeFakeChild();
    const spawnCli = vi.fn(() => {
      queueMicrotask(() => {
        child.stdout.write(
          "Open https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=http%3A%2F%2F127.0.0.1%3A51234%2Fcallback\n",
        );
      });
      return child;
    });
    const relayCallback = vi.fn(async () => {
      child.emitExit(0);
    });
    const onMutated = vi.fn();

    const auth = createHermesAuthCapability({
      environment: { HERMES_HOME: home },
      inspectSolstice: async () => ({
        phase: "plugin-not-installed",
        hermesVersion: "1.0.0",
        pluginInstalled: false,
        authenticated: false,
        models: [],
      }),
      runCli,
      spawnCli,
      relayCallback,
      onMutated,
      loginReadyWaitMs: 500,
      callbackSettleWaitMs: 10,
    });

    const started = await auth.handle({
      harnessId,
      action: "loginStart",
      methodId: "google-ai-ultra",
      options: { label: "My Ultra" },
    });
    expect(runCli).toHaveBeenCalledWith(
      ["plugins", "install", "--force", "--yes-deps", "--enable", "google"],
      expect.any(Number),
    );
    expect(spawnCli).toHaveBeenCalledWith(
      ["auth", "add", "google-ai-ultra", "--label", "My Ultra"],
      expect.objectContaining({ PYTHONUNBUFFERED: "1" }),
    );
    expect(started.activeLogin).toMatchObject({
      methodId: "google-ai-ultra",
      primitive: "browser-oauth",
      state: "waiting",
      canSubmitCallback: true,
    });

    // Reject non-matching host/port callback (SSRF guard).
    const badSubmit = await auth.handle({
      harnessId,
      action: "loginSubmit",
      loginId: started.activeLogin!.loginId,
      input: "https://evil.example/callback?code=123",
    });
    expect(badSubmit.error).toBeTruthy();
    expect(relayCallback).not.toHaveBeenCalled();

    // Valid localhost callback is normalized to 127.0.0.1 and relayed.
    const goodSubmit = await auth.handle({
      harnessId,
      action: "loginSubmit",
      loginId: started.activeLogin!.loginId,
      input: "http://localhost:51234/callback?code=ok&state=xyz",
    });
    expect(relayCallback).toHaveBeenCalledWith("http://127.0.0.1:51234/callback?code=ok&state=xyz");
    expect(goodSubmit.activeLogin?.state).toBe("succeeded");
    expect(onMutated).toHaveBeenCalledTimes(2); // 1 plugin install + 1 login exit
  });

  it("handles generic OAuth, API key stdin write (never argv), pool remove/logout without --sub, and priority switch", async () => {
    const home = await createTempHermesHome();
    const runCli = vi.fn(async () => ({ stdout: "", stderr: "" }));
    const addApiKeyViaPython = vi.fn(async () => undefined);
    const onMutated = vi.fn();
    const child = makeFakeChild();
    const spawnCli = vi.fn(() => {
      queueMicrotask(() => {
        child.stdout.write("Visit https://auth.openai.com/device\nEnter code: CODX-1234\n");
      });
      return child;
    });

    const auth = createHermesAuthCapability({
      environment: { HERMES_HOME: home },
      inspectSolstice: async () => readySolstice,
      runCli,
      spawnCli,
      addApiKeyViaPython,
      onMutated,
      loginReadyWaitMs: 500,
    });

    // Generic OAuth provider
    const started = await auth.handle({
      harnessId,
      action: "loginStart",
      methodId: "openai-codex",
      options: { label: "Codex Main" },
    });
    expect(spawnCli).toHaveBeenCalledWith(
      ["auth", "add", "openai-codex", "--type", "oauth", "--no-browser", "--label", "Codex Main"],
      expect.any(Object),
    );
    expect(started.activeLogin).toMatchObject({
      primitive: "device-code",
      verificationUri: "https://auth.openai.com/device",
      userCode: "CODX-1234",
      state: "waiting",
    });

    child.emitExit(0);
    const polled = await auth.handle({
      harnessId,
      action: "loginStatus",
      loginId: started.activeLogin!.loginId,
    });
    expect(polled.activeLogin?.state).toBe("succeeded");
    expect(onMutated).toHaveBeenCalledTimes(1);

    // API Key secret form — never calls CLI with --api-key
    await auth.handle({
      harnessId,
      action: "loginStart",
      methodId: "api-key",
      options: { provider: "openrouter", label: "OR Key" },
      secrets: { apiKey: "sk-or-never-in-argv" },
    });
    expect(addApiKeyViaPython).toHaveBeenCalledWith({
      provider: "openrouter",
      apiKey: "sk-or-never-in-argv",
      label: "OR Key",
    });
    expect(runCli).not.toHaveBeenCalled();
    expect(onMutated).toHaveBeenCalledTimes(2);

    // Switch priority for pooled account
    await auth.handle({
      harnessId,
      action: "switchAccount",
      accountId: "pool:anthropic:a1b2c3",
    });
    expect(runCli).toHaveBeenLastCalledWith(
      ["auth", "priority", "anthropic", "a1b2c3", "0"],
      expect.any(Number),
    );

    // Logout single pool row: `auth remove <provider> <target>` with no --sub
    await auth.handle({
      harnessId,
      action: "logout",
      accountId: "pool:anthropic:a1b2c3",
    });
    expect(runCli).toHaveBeenLastCalledWith(
      ["auth", "remove", "anthropic", "a1b2c3"],
      expect.any(Number),
    );
    expect(runCli.mock.calls.flat(2)).not.toContain("--sub");

    // Logout whole provider
    await auth.handle({
      harnessId,
      action: "logout",
      accountId: "provider:openrouter",
    });
    expect(runCli).toHaveBeenLastCalledWith(["auth", "logout", "openrouter"], expect.any(Number));
  });

  it("drains idle gateway transports without permanently closing the pool and exposes unified auth without solstice", async () => {
    const pool = new GatewayTransportPool(2);
    const makeTransport = (cwd: string) =>
      ({
        runtime: "/usr/bin/python3",
        cwd,
        environment: { HERMES_HOME: "/tmp/h" },
        closed: false,
        started: true,
        close: vi.fn(async () => undefined),
      }) as unknown as HermesGatewayTransport;

    const first = makeTransport("/w1");
    pool.release(first);
    await pool.drain();
    expect(first.close).toHaveBeenCalledTimes(1);
    expect(pool.acquire("/usr/bin/python3", "/w1", { HERMES_HOME: "/tmp/h" })).toBeNull();

    // Pool remains usable after drain()
    const second = makeTransport("/w1");
    pool.release(second);
    expect(pool.acquire("/usr/bin/python3", "/w1", { HERMES_HOME: "/tmp/h" })).toBe(second);
    await pool.close();

    const adapter = new HermesAdapter();
    expect(adapter.auth).toBeDefined();
    expect("solstice" in adapter).toBe(false);
    await adapter.close();
  });

  it("guards async OAuth startup against dispose and overlapping loginStart, and passes AbortSignal timeout to loopback relay", async () => {
    const home = await createTempHermesHome();

    // 1. Disposing while inspectSolstice() is awaiting must NOT spawn a child process.
    let resolveProbe!: (status: HermesSolsticeStatus) => void;
    const spawnOnDispose = vi.fn(() => makeFakeChild());
    const auth1 = createHermesAuthCapability({
      environment: { HERMES_HOME: home },
      inspectSolstice: () =>
        new Promise<HermesSolsticeStatus>((resolve) => {
          resolveProbe = resolve;
        }),
      spawnCli: spawnOnDispose,
    });
    const pendingStart = auth1.handle({
      harnessId,
      action: "loginStart",
      methodId: "google-ai-ultra",
    });
    await auth1.dispose?.();
    resolveProbe(readySolstice);
    await pendingStart;
    expect(spawnOnDispose).not.toHaveBeenCalled();

    // 2. Overlapping loginStart during plugin install must not spawn orphaned child or kill the newer login.
    let resolveInstall!: () => void;
    const newerChild = makeFakeChild();
    const spawnCli = vi.fn(() => {
      queueMicrotask(() => {
        newerChild.stdout.write("Visit https://auth.openai.com/device\nEnter code: NEW1-2345\n");
      });
      return newerChild;
    });
    const auth2 = createHermesAuthCapability({
      environment: { HERMES_HOME: home },
      inspectSolstice: async () => ({
        phase: "plugin-not-installed",
        hermesVersion: "1.0.0",
        pluginInstalled: false,
        authenticated: false,
        models: [],
      }),
      runCli: () =>
        new Promise<{ stdout: string; stderr: string }>((resolve) => {
          resolveInstall = () => resolve({ stdout: "", stderr: "" });
        }),
      spawnCli,
      loginReadyWaitMs: 300,
    });
    const slowGoogle = auth2.handle({
      harnessId,
      action: "loginStart",
      methodId: "google-ai-ultra",
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const fastCodex = await auth2.handle({
      harnessId,
      action: "loginStart",
      methodId: "openai-codex",
    });
    expect(fastCodex.activeLogin?.methodId).toBe("openai-codex");
    resolveInstall();
    await slowGoogle;
    // Only openai-codex was spawned and it remains alive (not killed by the superseded google-ai-ultra flow).
    expect(spawnCli).toHaveBeenCalledTimes(1);
    expect(newerChild.kill).not.toHaveBeenCalled();
    await auth2.dispose?.();

    // 3. Default loopback relay passes an AbortSignal timeout to fetch().
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("ok", { status: 200 }));
    const cbChild = makeFakeChild();
    const auth3 = createHermesAuthCapability({
      environment: { HERMES_HOME: home },
      inspectSolstice: async () => readySolstice,
      spawnCli: () => {
        queueMicrotask(() => {
          cbChild.stdout.write(
            "Open https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=http%3A%2F%2F127.0.0.1%3A51299%2Fcb\n",
          );
        });
        return cbChild;
      },
      loginReadyWaitMs: 300,
      callbackSettleWaitMs: 5,
    });
    const started = await auth3.handle({
      harnessId,
      action: "loginStart",
      methodId: "google-ai-ultra",
    });
    await auth3.handle({
      harnessId,
      action: "loginSubmit",
      loginId: started.activeLogin!.loginId,
      input: "http://127.0.0.1:51299/cb?code=abc",
    });
    expect(fetchSpy).toHaveBeenCalledWith(
      "http://127.0.0.1:51299/cb?code=abc",
      expect.objectContaining({
        method: "GET",
        redirect: "manual",
        signal: expect.any(AbortSignal),
      }),
    );
    await auth3.dispose?.();
  });
});
