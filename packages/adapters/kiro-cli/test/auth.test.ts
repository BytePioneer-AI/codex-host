import { EventEmitter } from "node:events";
import { access, mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";
import { harnessAuthStatusSchema } from "@codexhost/shared-contracts";

import {
  buildKiroDeviceLoginArgs,
  parseKiroDeviceOutput,
  type KiroAuthProcess,
} from "../src/auth.js";
import { KiroAdapter, type KiroAcpTransportLike } from "../src/kiro-adapter.js";
import { createHarnessAdapter } from "../src/plugin.js";

class FakeProcess extends EventEmitter implements KiroAuthProcess {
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
  const dir = await mkdtemp(path.join(os.tmpdir(), "ch-kiro-auth-"));
  tempDirs.push(dir);
  return dir;
}

async function exists(filePath: string): Promise<boolean> {
  return access(filePath).then(
    () => true,
    () => false,
  );
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Kiro auth argument builder & parser", () => {
  it("builds non-interactive device flow args for free, google, github, and pro", () => {
    expect(buildKiroDeviceLoginArgs({ accountType: "free" }).args).toEqual([
      "login",
      "--use-device-flow",
      "--license",
      "free",
    ]);
    expect(buildKiroDeviceLoginArgs({ accountType: "google" }).args).toEqual([
      "login",
      "--use-device-flow",
      "--license",
      "free",
      "--identity-provider",
      "Google",
    ]);
    expect(buildKiroDeviceLoginArgs({ accountType: "github" }).args).toEqual([
      "login",
      "--use-device-flow",
      "--license",
      "free",
      "--identity-provider",
      "Github",
    ]);
    expect(
      buildKiroDeviceLoginArgs({
        accountType: "pro",
        startUrl: "https://d-1234567890.awsapps.com/start",
        region: "us-east-1",
      }).args,
    ).toEqual([
      "login",
      "--use-device-flow",
      "--license",
      "pro",
      "--identity-provider",
      "https://d-1234567890.awsapps.com/start",
      "--region",
      "us-east-1",
    ]);
    expect(() => buildKiroDeviceLoginArgs({ accountType: "pro" })).toThrow(/Start URL/i);
  });

  it("enforces strict P0-3 validation on Kiro Pro startUrl and region and strips query/hash", () => {
    const built = buildKiroDeviceLoginArgs({
      accountType: "pro",
      startUrl: "https://d-1234567890.awsapps.com/start?token=secret#frag",
      region: "us-gov-west-1",
    });
    expect(built.startUrl).toBe("https://d-1234567890.awsapps.com/start");
    expect(built.args).toContain("https://d-1234567890.awsapps.com/start");
    expect(built.region).toBe("us-gov-west-1");

    // Rejects invalid regions (leading dash, uppercase, too long, malformed)
    for (const badRegion of [
      "-us-east-1",
      "--evil",
      "US-EAST-1",
      "us",
      "us-east",
      `us-${"a".repeat(70)}-1`,
      "us-east-1\n--flag",
    ]) {
      expect(() =>
        buildKiroDeviceLoginArgs({
          accountType: "pro",
          startUrl: "https://d-1234567890.awsapps.com/start",
          region: badRegion,
        }),
      ).toThrow();
    }

    // Rejects non-https, embedded credentials, loopback, link-local, RFC1918, IPv6 local, control chars
    for (const badUrl of [
      "http://d-1234567890.awsapps.com/start",
      "https://user:pass@d-1234567890.awsapps.com/start",
      "https://user@d-1234567890.awsapps.com/start",
      "https://localhost/start",
      "https://foo.localhost/start",
      "https://127.0.0.1/start",
      "https://127.12.34.56/start",
      "https://0.0.0.0/start",
      "https://[::1]/start",
      "https://[::]/start",
      "https://169.254.169.254/latest/meta-data",
      "https://10.0.0.1/start",
      "https://172.16.0.1/start",
      "https://172.31.255.254/start",
      "https://192.168.1.10/start",
      "https://[fc00::1]/start",
      "https://[fd12:3456::1]/start",
      "https://[fe80::1]/start",
      "https://[::ffff:127.0.0.1]/start",
      "https://[::ffff:10.0.0.1]/start",
      "https://d-1234567890.awsapps.com/start\r\n--evil",
      "https://d-1234567890.awsapps.com/\u0000start",
    ]) {
      expect(() =>
        buildKiroDeviceLoginArgs({
          accountType: "pro",
          startUrl: badUrl,
          region: "us-east-1",
        }),
      ).toThrow();
    }
  });

  it("parses verification URL and device code from ANSI output", () => {
    expect(
      parseKiroDeviceOutput(
        "\u001b[1mOpen https://device.sso.us-east-1.amazonaws.com/ and enter code QWER-7890\u001b[0m",
      ),
    ).toEqual({
      verificationUri: "https://device.sso.us-east-1.amazonaws.com/",
      userCode: "QWER-7890",
    });
  });
});

describe("KiroAdapter auth capability", () => {
  it("enforces SQLite vs KIRO_API_KEY mutual exclusion and restores snapshots cleanly", async () => {
    const root = await makeTempDir();
    const slotsDir = path.join(root, "auth-slots");
    const sqliteFile = path.join(root, "xdg", "kiro-cli", "data.sqlite3");
    const spawnedArgs: string[][] = [];
    const commandsRun: string[][] = [];
    let proc: FakeProcess | undefined;

    const adapter = new KiroAdapter({
      environment: { HOME: root, XDG_DATA_HOME: path.join(root, "xdg"), PATH: "" },
      authSlotsDir: slotsDir,
      authDependencies: {
        platform: "linux",
        initialWaitMs: 200,
        sqlitePath: () => sqliteFile,
        resolveKiroCommand: () => "/usr/local/bin/kiro-cli",
        runCommand: async (_command, args) => {
          commandsRun.push(args);
          if (args[0] === "whoami") {
            return { exitCode: 0, stdout: "builder@example.com\n", stderr: "" };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        },
        spawnLogin: (_command, args) => {
          spawnedArgs.push(args);
          proc = new FakeProcess();
          setImmediate(() => {
            proc?.stdout.write(
              "Visit https://device.sso.us-east-1.amazonaws.com/ and enter ABCD-5678\n",
            );
          });
          return proc;
        },
      },
    });

    try {
      const started = harnessAuthStatusSchema.parse(
        await adapter.auth.handle({
          harnessId: "kiro-cli",
          action: "loginStart",
          methodId: "kiro-device",
          options: { accountType: "github" },
        }),
      );
      expect(spawnedArgs[0]).toEqual([
        "login",
        "--use-device-flow",
        "--license",
        "free",
        "--identity-provider",
        "Github",
      ]);
      expect(started.activeLogin).toMatchObject({
        primitive: "device-code",
        state: "waiting",
        verificationUri: "https://device.sso.us-east-1.amazonaws.com/",
        userCode: "ABCD-5678",
      });

      // Simulate kiro-cli writing data.sqlite3 + stale idle WAL on successful login.
      await mkdir(path.dirname(sqliteFile), { recursive: true });
      await writeFile(sqliteFile, Buffer.from("SQLITE-V1"));
      await writeFile(`${sqliteFile}-wal`, Buffer.from("WAL-V1"));
      const staleTime = new Date(Date.now() - 120_000);
      await utimes(`${sqliteFile}-wal`, staleTime, staleTime);
      proc!.emit("exit", 0, null);
      await new Promise((resolve) => setTimeout(resolve, 30));

      const afterDevice = harnessAuthStatusSchema.parse(
        await adapter.auth.handle({
          harnessId: "kiro-cli",
          action: "loginStatus",
          loginId: started.activeLogin!.loginId,
        }),
      );
      expect(afterDevice.authenticated).toBe(true);
      expect(afterDevice.activeLogin?.state).toBe("succeeded");
      const sqliteSlotId = afterDevice.activeAccountId!;
      expect(afterDevice.accounts.find((a) => a.id === sqliteSlotId)?.email).toBe(
        "builder@example.com",
      );

      // Update live SQLite to simulate token refresh before activating KIRO_API_KEY.
      await writeFile(sqliteFile, Buffer.from("SQLITE-V2-REFRESHED"));

      // Activating KIRO_API_KEY must back up live SQLite AND remove live data.sqlite3 (+ wal)!
      const apiKeySecret = "ksk_test_secret_kiro_key_42";
      const afterApiKey = harnessAuthStatusSchema.parse(
        await adapter.auth.handle({
          harnessId: "kiro-cli",
          action: "loginStart",
          methodId: "kiro-api-key",
          options: { label: "Kiro CI Key" },
          secrets: { apiKey: apiKeySecret },
        }),
      );
      expect(afterApiKey.authenticated).toBe(true);
      expect(JSON.stringify(afterApiKey)).not.toContain(apiKeySecret);
      expect(await exists(sqliteFile)).toBe(false);
      expect(await exists(`${sqliteFile}-wal`)).toBe(false);
      expect(adapter.auth.effectiveEnvironment().KIRO_API_KEY).toBe(apiKeySecret);

      // Switching back to SQLite slot restores SQLITE-V2-REFRESHED and clears KIRO_API_KEY!
      const restored = harnessAuthStatusSchema.parse(
        await adapter.auth.handle({
          harnessId: "kiro-cli",
          action: "switchAccount",
          accountId: sqliteSlotId,
        }),
      );
      expect(restored.activeAccountId).toBe(sqliteSlotId);
      expect(adapter.auth.effectiveEnvironment().KIRO_API_KEY).toBeUndefined();
      expect((await readFile(sqliteFile)).toString()).toBe("SQLITE-V2-REFRESHED");

      // Logout invokes `kiro-cli logout` and clears live SQLite.
      const loggedOut = harnessAuthStatusSchema.parse(
        await adapter.auth.handle({
          harnessId: "kiro-cli",
          action: "logout",
        }),
      );
      expect(commandsRun).toContainEqual(["logout"]);
      expect(await exists(sqliteFile)).toBe(false);
      expect(loggedOut.authenticated).toBe(false);
    } finally {
      await adapter.close();
    }
  });

  it("forwards authSlotsDir in plugin factory", async () => {
    const slotsDir = await makeTempDir();
    const adapter = createHarnessAdapter({
      environment: {},
      platform: "darwin",
      managedRemoteHost: false,
      authSlotsDir: slotsDir,
    });
    try {
      expect(adapter.auth).toBeDefined();
      const status = await adapter.auth.handle({ harnessId: "kiro-cli", action: "status" });
      expect(status.mode).toBe("single-slot");
    } finally {
      await adapter.close();
    }
  });

  it("strips search/hash from extra.startUrl, preserves unslotted SQLite, and restores stashed SQLite on dispose", async () => {
    const root = await makeTempDir();
    const slotsDir = path.join(root, "auth-slots");
    const sqliteFile = path.join(root, "xdg", "kiro-cli", "data.sqlite3");
    let proc: FakeProcess | undefined;

    const adapter = new KiroAdapter({
      environment: { HOME: root, XDG_DATA_HOME: path.join(root, "xdg"), PATH: "" },
      authSlotsDir: slotsDir,
      authDependencies: {
        platform: "linux",
        initialWaitMs: 50,
        sqlitePath: () => sqliteFile,
        resolveKiroCommand: () => "/usr/local/bin/kiro-cli",
        runCommand: async (_cmd, args) =>
          args[0] === "whoami"
            ? { exitCode: 0, stdout: "pro@example.com\n", stderr: "" }
            : { exitCode: 0, stdout: "", stderr: "" },
        spawnLogin: () => {
          proc = new FakeProcess();
          return proc;
        },
      },
    });

    try {
      // 1. Pro login persists startUrl without query/hash in index.json.
      const started = await adapter.auth.handle({
        harnessId: "kiro-cli",
        action: "loginStart",
        methodId: "kiro-device",
        options: {
          accountType: "pro",
          startUrl: "https://d-1234567890.awsapps.com/start?secret=1#frag",
          region: "us-east-1",
        },
      });
      await mkdir(path.dirname(sqliteFile), { recursive: true });
      await writeFile(sqliteFile, Buffer.from("SQLITE-PRO"));
      proc!.emit("exit", 0, null);
      await new Promise((resolve) => setTimeout(resolve, 30));
      await adapter.auth.handle({
        harnessId: "kiro-cli",
        action: "loginStatus",
        loginId: started.activeLogin!.loginId,
      });

      const storedIndex = JSON.parse(
        await readFile(path.join(slotsDir, "kiro-cli", "index.json"), "utf8"),
      ) as { slots: Array<{ id: string; extra?: Record<string, string> }> };
      expect(storedIndex.slots[0]?.extra?.startUrl).toBe("https://d-1234567890.awsapps.com/start");
      const proSlotId = storedIndex.slots[0]!.id;

      // 2. Switch to an API key slot, then simulate an unslotted native login appearing on disk.
      const withKey = await adapter.auth.handle({
        harnessId: "kiro-cli",
        action: "loginStart",
        methodId: "kiro-api-key",
        secrets: { apiKey: "ksk_unslotted_test_1" },
      });
      expect(withKey.activeAccountId).toMatch(/^apikey-/);
      await writeFile(sqliteFile, Buffer.from("SQLITE-UNSLOTTED-NATIVE"));

      // Switching back to proSlotId while active slot is api-key must preserve SQLITE-UNSLOTTED-NATIVE in a new slot!
      const afterSwitch = await adapter.auth.handle({
        harnessId: "kiro-cli",
        action: "switchAccount",
        accountId: proSlotId,
      });
      expect((await readFile(sqliteFile)).toString()).toBe("SQLITE-PRO");
      const preservedSlot = afterSwitch.accounts.find(
        (acc) => acc.authKind === "device-code" && acc.id !== proSlotId,
      );
      expect(preservedSlot).toBeDefined();

      // Switch to the auto-preserved slot and verify SQLITE-UNSLOTTED-NATIVE was saved intact.
      await adapter.auth.handle({
        harnessId: "kiro-cli",
        action: "switchAccount",
        accountId: preservedSlot!.id,
      });
      expect((await readFile(sqliteFile)).toString()).toBe("SQLITE-UNSLOTTED-NATIVE");

      // 3. Start addAsNewSlot login (which removes live SQLite), then dispose() -> must restore live SQLite!
      await adapter.auth.handle({
        harnessId: "kiro-cli",
        action: "loginStart",
        methodId: "kiro-device",
        options: { accountType: "free" },
        addAsNewSlot: true,
      });
      expect(await exists(sqliteFile)).toBe(false);
    } finally {
      await adapter.close();
    }

    expect(await exists(sqliteFile)).toBe(true);
    expect((await readFile(sqliteFile)).toString()).toBe("SQLITE-UNSLOTTED-NATIVE");
  });

  it("enforces P1-2 active Turn guard, active WAL guard, and closes idle sessions before SQLite switch", async () => {
    const root = await makeTempDir();
    const slotsDir = path.join(root, "auth-slots");
    const sqliteFile = path.join(root, "xdg", "kiro-cli", "data.sqlite3");
    await mkdir(path.dirname(sqliteFile), { recursive: true });
    await writeFile(sqliteFile, Buffer.from("SQLITE-LIVE"));

    let turnGate: PromiseWithResolvers<unknown> | null = null;
    const closeSpy = vi.fn(async () => undefined);

    const adapter = new KiroAdapter(
      {
        environment: { HOME: root, XDG_DATA_HOME: path.join(root, "xdg"), PATH: "" },
        authSlotsDir: slotsDir,
        authDependencies: {
          platform: "linux",
          sqlitePath: () => sqliteFile,
          resolveKiroCommand: () => "/usr/local/bin/kiro-cli",
          runCommand: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        },
      },
      {
        createTransport: (): KiroAcpTransportLike => ({
          sessionId: "kiro-sess-1",
          inspect: async () => ({}),
          open: async () => ({
            sessionId: "kiro-sess-1",
            configOptions: [],
          }),
          setConfigOption: async () => ({}),
          runTurn: async () => {
            turnGate = Promise.withResolvers();
            return turnGate.promise;
          },
          cancel: async () => undefined,
          compact: async () => ({}),
          sendExtensionRequest: async () => ({}),
          close: closeSpy,
        }),
      },
    );

    try {
      const opened = await adapter.open({ kind: "create", cwd: root });
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;

      // 1. Active Turn blocks SQLite mutation without closing sessions.
      const started = await opened.value.execute({
        type: "turn.start",
        turnId: "turn-1" as never,
        input: [{ type: "text", text: "hello" }],
      });
      expect(started.ok).toBe(true);
      await expect(
        adapter.auth.handle({
          harnessId: "kiro-cli",
          action: "loginStart",
          methodId: "kiro-api-key",
          secrets: { apiKey: "ksk_blocked_by_turn" },
        }),
      ).rejects.toThrow(/Turn is running/i);
      expect(closeSpy).not.toHaveBeenCalled();

      // Finish active turn so session becomes idle.
      turnGate!.resolve({ stopReason: "end_turn" });
      await new Promise((resolve) => setTimeout(resolve, 30));

      // 2. Fresh non-empty WAL blocks SQLite mutation without closing sessions.
      await writeFile(`${sqliteFile}-wal`, Buffer.from("ACTIVE-WAL-FRAME"));
      await expect(
        adapter.auth.handle({
          harnessId: "kiro-cli",
          action: "loginStart",
          methodId: "kiro-api-key",
          secrets: { apiKey: "ksk_blocked_by_wal" },
        }),
      ).rejects.toThrow(/actively writing/i);
      expect(closeSpy).not.toHaveBeenCalled();

      // 3. Zero-byte WAL is allowed and closes idle sessions before replacing SQLite.
      await writeFile(`${sqliteFile}-wal`, Buffer.alloc(0));
      const activated = await adapter.auth.handle({
        harnessId: "kiro-cli",
        action: "loginStart",
        methodId: "kiro-api-key",
        secrets: { apiKey: "ksk_allowed_after_idle" },
      });
      expect(activated.authenticated).toBe(true);
      expect(closeSpy).toHaveBeenCalledTimes(1);
    } finally {
      await adapter.close();
    }
  });

  it("prevents stale post-exit finalization races and shares #envLoadPromise across cold-start callers", async () => {
    const root = await makeTempDir();
    const slotsDir = path.join(root, "auth-slots");
    const sqliteFile = path.join(root, "xdg", "kiro-cli", "data.sqlite3");
    let proc: FakeProcess | undefined;
    const whoamiGate = Promise.withResolvers<{
      exitCode: number;
      stdout: string;
      stderr: string;
    }>();

    const adapter = new KiroAdapter({
      environment: { HOME: root, XDG_DATA_HOME: path.join(root, "xdg"), PATH: "" },
      authSlotsDir: slotsDir,
      authDependencies: {
        platform: "linux",
        initialWaitMs: 20,
        sqlitePath: () => sqliteFile,
        resolveKiroCommand: () => "/usr/local/bin/kiro-cli",
        runCommand: async (_cmd, args) => {
          if (args[0] === "whoami") return whoamiGate.promise;
          return { exitCode: 0, stdout: "", stderr: "" };
        },
        spawnLogin: () => {
          proc = new FakeProcess();
          return proc;
        },
      },
    });

    try {
      const started = await adapter.auth.handle({
        harnessId: "kiro-cli",
        action: "loginStart",
        methodId: "kiro-device",
        options: { accountType: "free" },
      });
      await mkdir(path.dirname(sqliteFile), { recursive: true });
      await writeFile(sqliteFile, Buffer.from("SQLITE-STALE-LOGIN"));
      // Child exits 0, entering #finalizeDeviceLogin and pausing at whoamiGate.
      proc!.emit("exit", 0, null);
      await new Promise((resolve) => setTimeout(resolve, 15));

      // Cancel stale login and activate an API key slot while whoami is still in-flight.
      await adapter.auth.handle({
        harnessId: "kiro-cli",
        action: "loginCancel",
        loginId: started.activeLogin!.loginId,
      });
      const apiKeyStatus = await adapter.auth.handle({
        harnessId: "kiro-cli",
        action: "loginStart",
        methodId: "kiro-api-key",
        secrets: { apiKey: "ksk_must_stay_active" },
      });
      const apiKeySlotId = apiKeyStatus.activeAccountId!;

      // Now resolve stale whoami -> must NOT overwrite activeSlotId or KIRO_API_KEY!
      whoamiGate.resolve({ exitCode: 0, stdout: "stale@example.com\n", stderr: "" });
      await new Promise((resolve) => setTimeout(resolve, 30));

      expect(adapter.auth.effectiveEnvironment().KIRO_API_KEY).toBe("ksk_must_stay_active");
      const status = await adapter.auth.handle({ harnessId: "kiro-cli", action: "status" });
      expect(status.activeAccountId).toBe(apiKeySlotId);
    } finally {
      await adapter.close();
    }

    // Cold-start concurrent ensureEnvironmentLoaded() calls must both see persisted KIRO_API_KEY.
    const coldAdapter = new KiroAdapter({
      environment: { HOME: root, XDG_DATA_HOME: path.join(root, "xdg"), PATH: "" },
      authSlotsDir: slotsDir,
    });
    try {
      const [env1, env2] = await Promise.all([
        coldAdapter.auth.ensureEnvironmentLoaded(),
        coldAdapter.auth.ensureEnvironmentLoaded(),
      ]);
      expect(env1.KIRO_API_KEY).toBe("ksk_must_stay_active");
      expect(env2.KIRO_API_KEY).toBe("ksk_must_stay_active");
    } finally {
      await coldAdapter.close();
    }
  });

  it("refuses symlinked SQLite file and symlinked parent directory on non-Windows (P1-7)", async () => {
    if (process.platform === "win32") return;
    const root = await makeTempDir();
    const slotsDir = path.join(root, "auth-slots");
    const victimFile = path.join(root, "victim.txt");
    await writeFile(victimFile, "DO-NOT-READ-OR-OVERWRITE");

    const kiroDir = path.join(root, "xdg", "kiro-cli");
    await mkdir(kiroDir, { recursive: true });
    const symlinkSqlite = path.join(kiroDir, "data.sqlite3");
    await symlink(victimFile, symlinkSqlite);

    const adapter = new KiroAdapter({
      environment: { HOME: root, XDG_DATA_HOME: path.join(root, "xdg"), PATH: "" },
      authSlotsDir: slotsDir,
      authDependencies: {
        platform: "linux",
        sqlitePath: () => symlinkSqlite,
      },
    });
    try {
      await expect(
        adapter.auth.handle({
          harnessId: "kiro-cli",
          action: "loginStart",
          methodId: "kiro-api-key",
          secrets: { apiKey: "ksk_sym_test" },
        }),
      ).rejects.toThrow(/non-regular/i);
      expect(await readFile(victimFile, "utf8")).toBe("DO-NOT-READ-OR-OVERWRITE");
    } finally {
      await adapter.close();
    }
  });
});
