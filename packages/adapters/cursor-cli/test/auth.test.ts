import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { createAuthSlotStore } from "@codexhost/harness-adapter";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CursorAdapter } from "../src/adapter.js";
import { parseCursorLoginUrl, type CursorAuthProcess } from "../src/auth.js";
import { createHarnessAdapter } from "../src/plugin.js";

class FakeProcess extends EventEmitter implements CursorAuthProcess {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly killedSignals: Array<NodeJS.Signals | number | undefined> = [];

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killedSignals.push(signal);
    return true;
  }
}

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ch-cursor-auth-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Cursor auth URL extraction", () => {
  it("extracts cursor.com loginDeepControl URL with ANSI stripped", () => {
    const url = parseCursorLoginUrl(
      "\u001b[36mVisit https://cursor.com/loginDeepControl?challenge=abc123&uuid=def456 to sign in.\u001b[0m",
    );
    expect(url).toBe("https://cursor.com/loginDeepControl?challenge=abc123&uuid=def456");
  });
});

describe("CursorAdapter auth capability", () => {
  it("enables brokered auth on macOS managedRemoteHost and forwards authSlotsDir locally", async () => {
    const slotsDir = await makeTempDir();
    const brokered = createHarnessAdapter({
      environment: {},
      platform: "darwin",
      managedRemoteHost: true,
    });
    const local = createHarnessAdapter({
      environment: {},
      platform: "darwin",
      managedRemoteHost: false,
      authSlotsDir: slotsDir,
    });
    try {
      expect(brokered.constructor.name).toBe("BrokeredHarnessAdapter");
      expect(brokered.auth).toBeDefined();
      expect(local.auth).toBeDefined();
    } finally {
      await brokered.close();
      await local.close();
    }
  });

  it("preserves unslotted auth.json before switch/api-key and restores stashed auth.json on dispose (P0-5)", async () => {
    const root = await makeTempDir();
    const slotsDir = path.join(root, "auth-slots");
    const fakeAuthFile = path.join(root, "home", ".cursor", "auth.json");
    const fakeBin = path.join(root, "cursor-agent");
    await writeFile(fakeBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    let proc: FakeProcess | undefined;
    const adapter = new CursorAdapter({
      environment: { HOME: path.join(root, "home"), PATH: "" },
      command: fakeBin,
      authSlotsDir: slotsDir,
      authDependencies: {
        platform: "darwin",
        initialWaitMs: 30,
        authFilePath: () => fakeAuthFile,
        fetchAccount: async () => null,
        spawnLogin: () => {
          proc = new FakeProcess();
          return proc;
        },
      },
    });

    try {
      // Create an active API key slot first.
      const apiKeyStatus = await adapter.auth.handle({
        harnessId: "cursor-cli",
        action: "loginStart",
        methodId: "cursor-api-key",
        secrets: { apiKey: "key_cursor_active_1" },
      });
      const apiKeySlotId = apiKeyStatus.activeAccountId!;

      // Simulate an unslotted native auth.json appearing on disk while api-key slot is active.
      await mkdir(path.dirname(fakeAuthFile), { recursive: true });
      const nativeContent = JSON.stringify({
        accessToken: "unslotted-cursor-tok",
        refreshToken: "unslotted-cursor-ref",
      });
      await writeFile(fakeAuthFile, nativeContent);

      // Adding another API key slot must preserve the unslotted auth.json into its own slot!
      const secondKey = await adapter.auth.handle({
        harnessId: "cursor-cli",
        action: "loginStart",
        methodId: "cursor-api-key",
        secrets: { apiKey: "key_cursor_active_2" },
        addAsNewSlot: true,
      });
      const preservedSlot = secondKey.accounts.find((acc) => acc.authKind === "browser-oauth");
      expect(preservedSlot).toBeDefined();

      // Switch to apiKeySlotId, overwrite disk auth.json with a second unslotted token, then switch to preservedSlot.
      const unslotted2 = JSON.stringify({
        accessToken: "unslotted-cursor-tok-2",
        refreshToken: "unslotted-cursor-ref-2",
      });
      await writeFile(fakeAuthFile, unslotted2);
      const afterSwitch = await adapter.auth.handle({
        harnessId: "cursor-cli",
        action: "switchAccount",
        accountId: preservedSlot!.id,
      });
      expect(await readFile(fakeAuthFile, "utf8")).toBe(nativeContent);
      const preservedSlot2 = afterSwitch.accounts.find(
        (acc) => acc.authKind === "browser-oauth" && acc.id !== preservedSlot!.id,
      );
      expect(preservedSlot2).toBeDefined();

      // Start addAsNewSlot browser login (deletes live auth.json), then dispose() -> must restore live auth.json!
      await adapter.auth.handle({
        harnessId: "cursor-cli",
        action: "loginStart",
        methodId: "cursor-login",
        addAsNewSlot: true,
      });
      expect(proc).toBeDefined();
      await expect(readFile(fakeAuthFile, "utf8")).rejects.toThrow();
      expect(apiKeySlotId).toBeTruthy();
    } finally {
      await adapter.close();
    }

    expect(await readFile(fakeAuthFile, "utf8")).toBe(
      JSON.stringify({
        accessToken: "unslotted-cursor-tok",
        refreshToken: "unslotted-cursor-ref",
      }),
    );
  });

  it("prevents stale post-exit finalization races and shares #envLoadPromise across cold-start callers (P1-6)", async () => {
    const root = await makeTempDir();
    const slotsDir = path.join(root, "auth-slots");
    const fakeAuthFile = path.join(root, "home", ".cursor", "auth.json");
    const fakeBin = path.join(root, "cursor-agent");
    await writeFile(fakeBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    let proc: FakeProcess | undefined;
    let pauseFetch = false;
    const fetchGate = Promise.withResolvers<{ email: string; plan: string } | null>();

    const adapter = new CursorAdapter({
      environment: { HOME: path.join(root, "home"), PATH: "" },
      command: fakeBin,
      authSlotsDir: slotsDir,
      authDependencies: {
        platform: "darwin",
        initialWaitMs: 20,
        authFilePath: () => fakeAuthFile,
        fetchAccount: () => (pauseFetch ? fetchGate.promise : Promise.resolve(null)),
        spawnLogin: () => {
          proc = new FakeProcess();
          return proc;
        },
      },
    });

    try {
      const started = await adapter.auth.handle({
        harnessId: "cursor-cli",
        action: "loginStart",
        methodId: "cursor-login",
      });
      await mkdir(path.dirname(fakeAuthFile), { recursive: true });
      await writeFile(fakeAuthFile, JSON.stringify({ accessToken: "stale-tok" }));
      pauseFetch = true;
      proc!.emit("exit", 0, null);
      await new Promise((resolve) => setTimeout(resolve, 15));

      // Cancel stale login and switch to API key before fetchAccount settles.
      await adapter.auth.handle({
        harnessId: "cursor-cli",
        action: "loginCancel",
        loginId: started.activeLogin!.loginId,
      });
      const apiKeyStatus = await adapter.auth.handle({
        harnessId: "cursor-cli",
        action: "loginStart",
        methodId: "cursor-api-key",
        secrets: { apiKey: "key_cursor_stay_active" },
      });

      fetchGate.resolve({ email: "stale@example.com", plan: "Pro" });
      await new Promise((resolve) => setTimeout(resolve, 30));

      expect(adapter.auth.effectiveEnvironment().CURSOR_API_KEY).toBe("key_cursor_stay_active");
      const status = await adapter.auth.handle({ harnessId: "cursor-cli", action: "status" });
      expect(status.activeAccountId).toBe(apiKeyStatus.activeAccountId);
    } finally {
      await adapter.close();
    }

    // Concurrent cold-start ensureEnvironmentLoaded() calls must both see persisted CURSOR_API_KEY.
    const coldAdapter = new CursorAdapter({
      environment: { HOME: path.join(root, "home"), PATH: "" },
      command: fakeBin,
      authSlotsDir: slotsDir,
    });
    try {
      const ensureSpy = vi.spyOn(coldAdapter.auth, "ensureEnvironmentLoaded");
      const [env1, env2] = await Promise.all([
        coldAdapter.auth.ensureEnvironmentLoaded(),
        coldAdapter.auth.ensureEnvironmentLoaded(),
      ]);
      expect(env1.CURSOR_API_KEY).toBe("key_cursor_stay_active");
      expect(env2.CURSOR_API_KEY).toBe("key_cursor_stay_active");

      // subagents.readSnapshot also triggers ensureEnvironmentLoaded before using transportOptions.
      await coldAdapter.subagents.readSnapshot({
        parent: { harnessId: "cursor-cli", nativeSessionId: "missing-session", formatVersion: 1 },
        nativeSubagentId: "task.v1.0.0.000000000000000000000000",
        cwd: root,
      });
      expect(ensureSpy.mock.calls.length).toBeGreaterThanOrEqual(3);
    } finally {
      await coldAdapter.close();
    }
  });

  it("refuses symlinked auth.json and symlinked parent directory on non-Windows (P1-7)", async () => {
    if (process.platform === "win32") return;
    const root = await makeTempDir();
    const slotsDir = path.join(root, "auth-slots");
    const victimFile = path.join(root, "victim.json");
    await writeFile(victimFile, JSON.stringify({ accessToken: "secret-victim" }));

    const cursorDir = path.join(root, "home", ".cursor");
    await mkdir(cursorDir, { recursive: true });
    const symlinkAuth = path.join(cursorDir, "auth.json");
    await symlink(victimFile, symlinkAuth);

    const adapter = new CursorAdapter({
      environment: { HOME: path.join(root, "home"), PATH: "" },
      authSlotsDir: slotsDir,
      authDependencies: {
        platform: "darwin",
        authFilePath: () => symlinkAuth,
      },
    });
    try {
      await expect(
        adapter.auth.handle({
          harnessId: "cursor-cli",
          action: "loginStart",
          methodId: "cursor-api-key",
          secrets: { apiKey: "key_sym_check" },
        }),
      ).rejects.toThrow(/non-regular/i);
    } finally {
      await adapter.close();
    }
  });

  it("reports unauthenticated when active browser-oauth slot has missing, empty, invalid, or signedOut auth.json", async () => {
    const cases: Array<{ name: string; content: string | null }> = [
      { name: "missing", content: null },
      { name: "empty", content: "" },
      { name: "missing-token", content: JSON.stringify({}) },
      { name: "signed-out", content: JSON.stringify({ signedOut: true }) },
      {
        name: "signed-out-with-stale-token",
        content: JSON.stringify({ accessToken: "stale-tok", signedOut: true }),
      },
    ];

    for (const testCase of cases) {
      const root = await makeTempDir();
      const slotsDir = path.join(root, "auth-slots");
      const fakeAuthFile = path.join(root, "home", ".cursor", "auth.json");
      const store = createAuthSlotStore({ harnessId: "cursor-cli", authSlotsDir: slotsDir });
      await store.upsertSlot(
        {
          id: "oauth-stale",
          label: "user@example.com",
          email: "user@example.com",
          plan: "Premium",
          authKind: "browser-oauth",
          updatedAt: new Date().toISOString(),
        },
        { setActive: true },
      );
      if (testCase.content !== null) {
        await mkdir(path.dirname(fakeAuthFile), { recursive: true });
        await writeFile(fakeAuthFile, testCase.content);
      }
      const fetchAccount = vi.fn(async () => ({
        email: "user@example.com",
        plan: "Premium",
      }));
      const checkNativeLogin = vi.fn(async () => ({ email: "user@example.com" }));
      const adapter = new CursorAdapter({
        environment: { HOME: path.join(root, "home"), PATH: "" },
        authSlotsDir: slotsDir,
        authDependencies: {
          platform: "darwin",
          authFilePath: () => fakeAuthFile,
          fetchAccount,
          checkNativeLogin,
        },
      });
      try {
        const status = await adapter.auth.handle({ harnessId: "cursor-cli", action: "status" });
        expect(status.authenticated, testCase.name).toBe(false);
        expect(status.activeAccountId, testCase.name).toBeUndefined();
        expect(status.accounts, testCase.name).toHaveLength(1);
        expect(status.accounts[0], testCase.name).toMatchObject({
          id: "oauth-stale",
          authKind: "browser-oauth",
          active: false,
        });
        expect(fetchAccount, testCase.name).not.toHaveBeenCalled();
        expect(checkNativeLogin, testCase.name).not.toHaveBeenCalled();
      } finally {
        await adapter.close();
      }
    }
  });

  it("keeps active api-key slot authenticated without auth.json and valid browser-oauth without probing CLI", async () => {
    const root = await makeTempDir();
    const slotsDir = path.join(root, "auth-slots");
    const fakeAuthFile = path.join(root, "home", ".cursor", "auth.json");
    const checkNativeLogin = vi.fn(async () => null);
    const adapter = new CursorAdapter({
      environment: { HOME: path.join(root, "home"), PATH: "" },
      authSlotsDir: slotsDir,
      authDependencies: {
        platform: "darwin",
        authFilePath: () => fakeAuthFile,
        fetchAccount: async () => null,
        checkNativeLogin,
      },
    });
    try {
      const apiKeyStatus = await adapter.auth.handle({
        harnessId: "cursor-cli",
        action: "loginStart",
        methodId: "cursor-api-key",
        secrets: { apiKey: "key_cursor_valid" },
      });
      expect(apiKeyStatus.authenticated).toBe(true);
      expect(apiKeyStatus.activeAccountId).toBeTruthy();

      const status = await adapter.auth.handle({ harnessId: "cursor-cli", action: "status" });
      expect(status.authenticated).toBe(true);
      expect(status.activeAccountId).toBe(apiKeyStatus.activeAccountId);
      expect(checkNativeLogin).not.toHaveBeenCalled();

      // Valid browser-oauth auth.json must report authenticated with zero CLI probes.
      const store = createAuthSlotStore({ harnessId: "cursor-cli", authSlotsDir: slotsDir });
      await store.upsertSlot(
        {
          id: "oauth-valid",
          label: "user@example.com",
          email: "user@example.com",
          authKind: "browser-oauth",
          updatedAt: new Date().toISOString(),
        },
        { setActive: true },
      );
      await mkdir(path.dirname(fakeAuthFile), { recursive: true });
      await writeFile(fakeAuthFile, JSON.stringify({ accessToken: "live-tok" }));
      const oauthStatus = await adapter.auth.handle({ harnessId: "cursor-cli", action: "status" });
      expect(oauthStatus.authenticated).toBe(true);
      expect(oauthStatus.activeAccountId).toBe("oauth-valid");
      expect(checkNativeLogin).not.toHaveBeenCalled();
    } finally {
      await adapter.close();
    }
  });

  it("verifies os-secret-store browser-oauth slots via cached checkNativeLogin matching slot email", async () => {
    const cases: Array<{
      name: string;
      marker: Record<string, unknown>;
      storeEnv?: string;
      loginResult: { email: string | undefined } | null;
      expectedAuthenticated: boolean;
      expectedCalls: number;
    }> = [
      {
        name: "signed-out native login",
        marker: { storedIn: "os-secret-store" },
        loginResult: null,
        expectedAuthenticated: false,
        expectedCalls: 1,
      },
      {
        name: "mismatched email",
        marker: { storedIn: "os-secret-store" },
        loginResult: { email: "other@example.com" },
        expectedAuthenticated: false,
        expectedCalls: 1,
      },
      {
        name: "matching email (case-insensitive, cached across polls)",
        marker: { storedIn: "os-secret-store" },
        loginResult: { email: "user@example.com" },
        expectedAuthenticated: true,
        expectedCalls: 1,
      },
      {
        name: "signedOut marker bypasses native probe",
        marker: { storedIn: "os-secret-store", signedOut: true },
        loginResult: { email: "user@example.com" },
        expectedAuthenticated: false,
        expectedCalls: 0,
      },
      {
        name: "explicit file store bypasses native probe",
        marker: { storedIn: "os-secret-store" },
        storeEnv: "file",
        loginResult: { email: "user@example.com" },
        expectedAuthenticated: false,
        expectedCalls: 0,
      },
    ];

    for (const testCase of cases) {
      const root = await makeTempDir();
      const slotsDir = path.join(root, "auth-slots");
      const fakeAuthFile = path.join(root, "home", "auth.json");
      const store = createAuthSlotStore({ harnessId: "cursor-cli", authSlotsDir: slotsDir });
      await store.upsertSlot(
        {
          id: "oauth-os-store",
          label: "User@example.com",
          email: "User@example.com",
          authKind: "browser-oauth",
          updatedAt: new Date().toISOString(),
        },
        { setActive: true },
      );
      await mkdir(path.dirname(fakeAuthFile), { recursive: true });
      await writeFile(fakeAuthFile, JSON.stringify(testCase.marker));

      const checkNativeLogin = vi.fn(async () => testCase.loginResult);
      const adapter = new CursorAdapter({
        environment: {
          HOME: path.join(root, "home"),
          PATH: "",
          ...(testCase.storeEnv ? { AGENT_CLI_CREDENTIAL_STORE: testCase.storeEnv } : {}),
        },
        authSlotsDir: slotsDir,
        authDependencies: {
          platform: "win32",
          authFilePath: () => fakeAuthFile,
          fetchAccount: async () => null,
          checkNativeLogin,
        },
      });
      try {
        const [first, second] = await Promise.all([
          adapter.auth.handle({ harnessId: "cursor-cli", action: "status" }),
          adapter.auth.handle({ harnessId: "cursor-cli", action: "status" }),
        ]);
        const third = await adapter.auth.handle({ harnessId: "cursor-cli", action: "status" });

        for (const status of [first, second, third]) {
          expect(status.authenticated, testCase.name).toBe(testCase.expectedAuthenticated);
          expect(status.activeAccountId, testCase.name).toBe(
            testCase.expectedAuthenticated ? "oauth-os-store" : undefined,
          );
          expect(status.accounts[0], testCase.name).toMatchObject({
            id: "oauth-os-store",
            active: testCase.expectedAuthenticated,
          });
        }
        expect(checkNativeLogin, testCase.name).toHaveBeenCalledTimes(testCase.expectedCalls);
      } finally {
        await adapter.close();
      }
    }
  });
});
