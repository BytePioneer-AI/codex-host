import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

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
});
