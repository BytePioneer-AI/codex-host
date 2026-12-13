import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";
import { harnessAuthStatusSchema } from "@codexhost/shared-contracts";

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
  it("streams loginDeepControl URL, snapshots auth.json on exit, and preserves rotated tokens on switch", async () => {
    const root = await makeTempDir();
    const slotsDir = path.join(root, "auth-slots");
    const fakeAuthFile = path.join(root, "home", ".cursor", "auth.json");
    const fakeBin = path.join(root, "cursor-agent");
    await writeFile(fakeBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    const spawnEnvs: NodeJS.ProcessEnv[] = [];
    let currentProc: FakeProcess | undefined;
    let logoutCalled = 0;

    const adapter = new CursorAdapter({
      environment: { HOME: path.join(root, "home"), PATH: "" },
      command: fakeBin,
      authSlotsDir: slotsDir,
      authDependencies: {
        platform: "darwin",
        initialWaitMs: 200,
        authFilePath: () => fakeAuthFile,
        fetchAccount: async (env) => {
          if (env.CURSOR_API_KEY) return null;
          const raw = await readFile(fakeAuthFile, "utf8").catch(() => "");
          if (!raw) return null;
          const parsed = JSON.parse(raw) as { email?: string };
          return parsed.email
            ? {
                email: parsed.email,
                plan: "Pro",
                credits: { usedPercent: 10, periodType: "monthly" },
              }
            : null;
        },
        runLogout: async () => {
          logoutCalled += 1;
        },
        spawnLogin: (_command, _args, env) => {
          spawnEnvs.push({ ...env });
          currentProc = new FakeProcess();
          setImmediate(() => {
            currentProc?.stdout.write(
              "Opening browser: https://cursor.com/loginDeepControl?uuid=session-1&challenge=xyz\n",
            );
          });
          return currentProc;
        },
      },
    });

    try {
      const started = harnessAuthStatusSchema.parse(
        await adapter.auth.handle({
          harnessId: "cursor-cli",
          action: "loginStart",
          methodId: "cursor-login",
        }),
      );
      expect(spawnEnvs[0]?.NO_OPEN_BROWSER).toBe("1");
      expect(spawnEnvs[0]?.AGENT_CLI_CREDENTIAL_STORE).toBe("file");
      expect(started.activeLogin).toMatchObject({
        methodId: "cursor-login",
        primitive: "browser-oauth",
        state: "waiting",
        verificationUri: "https://cursor.com/loginDeepControl?uuid=session-1&challenge=xyz",
        canSubmitCallback: false,
      });

      // Simulate Cursor CLI writing auth.json upon cloud approval and exiting 0.
      await mkdir(path.dirname(fakeAuthFile), { recursive: true });
      await writeFile(
        fakeAuthFile,
        JSON.stringify({
          accessToken: "tok-a-v1",
          refreshToken: "ref-a-v1",
          email: "a@example.com",
        }),
      );
      currentProc!.emit("exit", 0, null);
      await new Promise((resolve) => setTimeout(resolve, 30));

      const afterLogin = harnessAuthStatusSchema.parse(
        await adapter.auth.handle({
          harnessId: "cursor-cli",
          action: "loginStatus",
          loginId: started.activeLogin!.loginId,
        }),
      );
      expect(afterLogin.authenticated).toBe(true);
      expect(afterLogin.activeLogin?.state).toBe("succeeded");
      const oauthSlotA = afterLogin.activeAccountId!;
      expect(afterLogin.accounts.find((a) => a.id === oauthSlotA)?.email).toBe("a@example.com");

      // Simulate Cursor CLI rotating refresh token in live auth.json before switching to API key slot.
      await writeFile(
        fakeAuthFile,
        JSON.stringify({
          accessToken: "tok-a-v2",
          refreshToken: "ref-a-v2",
          email: "a@example.com",
        }),
      );

      const apiKeySecret = "key_cursor_secret_987654";
      const withKey = harnessAuthStatusSchema.parse(
        await adapter.auth.handle({
          harnessId: "cursor-cli",
          action: "loginStart",
          methodId: "cursor-api-key",
          options: { label: "Cursor Team Key" },
          secrets: { apiKey: apiKeySecret },
        }),
      );
      expect(withKey.authenticated).toBe(true);
      expect(JSON.stringify(withKey)).not.toContain(apiKeySecret);
      expect(adapter.auth.effectiveEnvironment().CURSOR_API_KEY).toBe(apiKeySecret);
      const apiKeySlotId = withKey.activeAccountId!;

      // Corrupt/overwrite live auth.json then switch back to oauthSlotA: rotated tok-a-v2 must be restored!
      await writeFile(fakeAuthFile, JSON.stringify({ accessToken: "stale" }));
      const switchedBack = harnessAuthStatusSchema.parse(
        await adapter.auth.handle({
          harnessId: "cursor-cli",
          action: "switchAccount",
          accountId: oauthSlotA,
        }),
      );
      expect(switchedBack.activeAccountId).toBe(oauthSlotA);
      expect(adapter.auth.effectiveEnvironment().CURSOR_API_KEY).toBeUndefined();
      expect(adapter.auth.effectiveEnvironment().AGENT_CLI_CREDENTIAL_STORE).toBe("file");
      const restored = JSON.parse(await readFile(fakeAuthFile, "utf8")) as {
        accessToken: string;
        refreshToken: string;
      };
      expect(restored.accessToken).toBe("tok-a-v2");
      expect(restored.refreshToken).toBe("ref-a-v2");

      // Switch to API key slot and verify logout of non-active oauth slot + active logout.
      await adapter.auth.handle({
        harnessId: "cursor-cli",
        action: "switchAccount",
        accountId: apiKeySlotId,
      });
      expect(adapter.auth.effectiveEnvironment().CURSOR_API_KEY).toBe(apiKeySecret);

      const afterDeleteOAuth = await adapter.auth.handle({
        harnessId: "cursor-cli",
        action: "logout",
        accountId: oauthSlotA,
      });
      expect(afterDeleteOAuth.accounts.some((a) => a.id === oauthSlotA)).toBe(false);

      const afterLogout = await adapter.auth.handle({
        harnessId: "cursor-cli",
        action: "logout",
      });
      expect(adapter.auth.effectiveEnvironment().CURSOR_API_KEY).toBeUndefined();
      // Live auth.json was removed when activating the API-key slot, so deleted OAuth slot A
      // MUST NOT resurrect as cursor:native after logging out of the API-key slot.
      expect(afterLogout.authenticated).toBe(false);
      expect(
        afterLogout.accounts.some((a) => a.id === "cursor:native" || a.id === oauthSlotA),
      ).toBe(false);
      await expect(readFile(fakeAuthFile, "utf8")).rejects.toThrow();
      // Direct native logout when no slots remain.
      await adapter.auth.handle({ harnessId: "cursor-cli", action: "logout" });
      expect(logoutCalled).toBeGreaterThanOrEqual(1);
    } finally {
      await adapter.close();
    }
  });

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

  it("escalates login timeout to SIGKILL, awaits exit before restoring auth.json, and ignores post-timeout exit(0)", async () => {
    const root = await makeTempDir();
    const slotsDir = path.join(root, "auth-slots");
    const fakeAuthFile = path.join(root, "home", ".cursor", "auth.json");
    const fakeBin = path.join(root, "cursor-agent");
    await writeFile(fakeBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await mkdir(path.dirname(fakeAuthFile), { recursive: true });
    const originalAuth = JSON.stringify({
      accessToken: "orig-cursor-tok",
      refreshToken: "orig-cursor-ref",
    });
    await writeFile(fakeAuthFile, originalAuth);

    let proc: FakeProcess | undefined;
    const events: string[] = [];

    const adapter = new CursorAdapter({
      environment: { HOME: path.join(root, "home"), PATH: "" },
      command: fakeBin,
      authSlotsDir: slotsDir,
      authDependencies: {
        platform: "darwin",
        initialWaitMs: 10,
        loginTimeoutMs: 40,
        killGraceMs: 40,
        authFilePath: () => fakeAuthFile,
        fetchAccount: async () => null,
        spawnLogin: () => {
          const next = new FakeProcess();
          const origKill = next.kill.bind(next);
          next.kill = (signal?: NodeJS.Signals | number) => {
            events.push(`kill:${String(signal)}`);
            origKill(signal);
            if (signal === "SIGKILL") {
              setTimeout(() => {
                events.push("child-exit");
                next.emit("exit", 0, null);
              }, 10);
            }
            return true;
          };
          proc = next;
          return next;
        },
      },
    });

    try {
      const started = await adapter.auth.handle({
        harnessId: "cursor-cli",
        action: "loginStart",
        methodId: "cursor-login",
        addAsNewSlot: true,
      });
      await expect(readFile(fakeAuthFile, "utf8")).rejects.toThrow();

      await new Promise((resolve) => setTimeout(resolve, 160));
      expect(proc?.killedSignals).toEqual(["SIGTERM", "SIGKILL"]);
      expect(events).toEqual(["kill:SIGTERM", "kill:SIGKILL", "child-exit"]);
      expect(await readFile(fakeAuthFile, "utf8")).toBe(originalAuth);

      const status = await adapter.auth.handle({
        harnessId: "cursor-cli",
        action: "loginStatus",
        loginId: started.activeLogin!.loginId,
      });
      expect(status.activeLogin?.state).toBe("failed");
      expect(status.activeLogin?.error).toMatch(/timed out/i);
    } finally {
      await adapter.close();
    }
  });

  it("removes live auth.json when switching to an API-key slot so deleted OAuth cannot resurrect on logout", async () => {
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
        initialWaitMs: 20,
        authFilePath: () => fakeAuthFile,
        fetchAccount: async () => null,
        runLogout: async () => undefined,
        spawnLogin: () => {
          proc = new FakeProcess();
          return proc;
        },
      },
    });

    try {
      // 1. Create OAuth slot A
      const started = await adapter.auth.handle({
        harnessId: "cursor-cli",
        action: "loginStart",
        methodId: "cursor-login",
      });
      await mkdir(path.dirname(fakeAuthFile), { recursive: true });
      await writeFile(
        fakeAuthFile,
        JSON.stringify({ accessToken: "oauth-a", refreshToken: "r-a" }),
      );
      proc!.emit("exit", 0, null);
      await new Promise((resolve) => setTimeout(resolve, 30));
      const afterOAuth = await adapter.auth.handle({
        harnessId: "cursor-cli",
        action: "loginStatus",
        loginId: started.activeLogin!.loginId,
      });
      const slotA = afterOAuth.activeAccountId!;

      // 2. Add API-key slot K (must back up slot A and remove live auth.json)
      const afterKey = await adapter.auth.handle({
        harnessId: "cursor-cli",
        action: "loginStart",
        methodId: "cursor-api-key",
        secrets: { apiKey: "key_cursor_k" },
      });
      const slotK = afterKey.activeAccountId!;
      await expect(readFile(fakeAuthFile, "utf8")).rejects.toThrow();

      // 3. Switch back to slot A (restores auth.json), then switch to slot K (must remove auth.json again)
      await adapter.auth.handle({
        harnessId: "cursor-cli",
        action: "switchAccount",
        accountId: slotA,
      });
      expect(await readFile(fakeAuthFile, "utf8")).toContain("oauth-a");
      await adapter.auth.handle({
        harnessId: "cursor-cli",
        action: "switchAccount",
        accountId: slotK,
      });
      await expect(readFile(fakeAuthFile, "utf8")).rejects.toThrow();

      // 4. Delete slot A, then logout of slot K -> must stay unauthenticated with zero resurrected accounts!
      await adapter.auth.handle({ harnessId: "cursor-cli", action: "logout", accountId: slotA });
      const finalStatus = await adapter.auth.handle({ harnessId: "cursor-cli", action: "logout" });
      expect(finalStatus.authenticated).toBe(false);
      expect(finalStatus.accounts).toEqual([]);
      await expect(readFile(fakeAuthFile, "utf8")).rejects.toThrow();
    } finally {
      await adapter.close();
    }
  });
});
