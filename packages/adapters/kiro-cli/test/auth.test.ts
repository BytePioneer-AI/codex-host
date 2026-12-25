import { DatabaseSync } from "node:sqlite";
import { EventEmitter } from "node:events";
import { access, mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";
import { harnessAuthStatusSchema } from "@codexhost/shared-contracts";

import {
  buildKiroDeviceLoginArgs,
  clearKiroSqliteAuthCredentials,
  inspectKiroSqliteCredentials,
  kiroSqlitePath,
  parseKiroDeviceOutput,
  parseKiroWhoamiOutput,
  type KiroAuthProcess,
} from "../src/auth.js";
import { KiroAcpTransport } from "../src/acp-transport.js";
import { KiroAdapter, type KiroAcpTransportLike } from "../src/kiro-adapter.js";
import { createHarnessAdapter } from "../src/plugin.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, readFile: vi.fn(fs.readFile) };
});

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

async function waitForDeviceSuccess(adapter: KiroAdapter): Promise<void> {
  await vi.waitFor(
    async () => {
      const status = await adapter.auth.handle({ harnessId: "kiro-cli", action: "status" });
      expect(status.activeLogin?.state).toBe("succeeded");
    },
    { timeout: 2_000 },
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
      "--social",
      "google",
    ]);
    expect(buildKiroDeviceLoginArgs({ accountType: "github" }).args).toEqual([
      "login",
      "--use-device-flow",
      "--social",
      "github",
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

  it("resolves platform-specific Kiro SQLite paths on macOS, Windows, and Linux", () => {
    expect(kiroSqlitePath({ HOME: "/Users/alice", XDG_DATA_HOME: "/ignored/xdg" }, "darwin")).toBe(
      path.join("/Users/alice", "Library", "Application Support", "kiro-cli", "data.sqlite3"),
    );
    expect(kiroSqlitePath({ HOME: "/home/alice", XDG_DATA_HOME: "/custom/data" }, "linux")).toBe(
      path.join("/custom/data", "kiro-cli", "data.sqlite3"),
    );
    expect(kiroSqlitePath({ HOME: "/home/alice" }, "linux")).toBe(
      path.join("/home/alice", ".local", "share", "kiro-cli", "data.sqlite3"),
    );
    expect(
      kiroSqlitePath({ USERPROFILE: "C:\\Users\\alice", LOCALAPPDATA: "C:\\Local" }, "win32"),
    ).toBe(path.join("C:\\Local", "kiro-cli", "data.sqlite3"));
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
      expect(spawnedArgs[0]).toEqual(["login", "--use-device-flow", "--social", "github"]);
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
      await waitForDeviceSuccess(adapter);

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
      await waitForDeviceSuccess(adapter);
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

  it("backs up active SQLite tokens and deduplicates slots by email/active slot on non-add device login", async () => {
    const root = await makeTempDir();
    const slotsDir = path.join(root, "auth-slots");
    const sqliteFile = path.join(root, "xdg", "kiro-cli", "data.sqlite3");
    let proc: FakeProcess | undefined;
    let currentWhoami = "alice@example.com\n";

    const adapter = new KiroAdapter({
      environment: { HOME: root, XDG_DATA_HOME: path.join(root, "xdg"), PATH: "" },
      authSlotsDir: slotsDir,
      authDependencies: {
        platform: "linux",
        initialWaitMs: 20,
        sqlitePath: () => sqliteFile,
        resolveKiroCommand: () => "/usr/local/bin/kiro-cli",
        runCommand: async (_cmd, args) =>
          args[0] === "whoami"
            ? { exitCode: 0, stdout: currentWhoami, stderr: "" }
            : { exitCode: 0, stdout: "", stderr: "" },
        spawnLogin: () => {
          proc = new FakeProcess();
          return proc;
        },
      },
    });

    const waitForLoginDone = async (loginId: string) => {
      for (let i = 0; i < 40; i += 1) {
        const status = await adapter.auth.handle({
          harnessId: "kiro-cli",
          action: "loginStatus",
          loginId,
        });
        if (
          !status.activeLogin ||
          status.activeLogin.state === "succeeded" ||
          status.activeLogin.state === "failed"
        ) {
          return status;
        }
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      return adapter.auth.handle({ harnessId: "kiro-cli", action: "loginStatus", loginId });
    };

    try {
      // 1. Initial login as alice@example.com
      const login1 = await adapter.auth.handle({
        harnessId: "kiro-cli",
        action: "loginStart",
        methodId: "kiro-device",
        options: { accountType: "free" },
      });
      await mkdir(path.dirname(sqliteFile), { recursive: true });
      await writeFile(sqliteFile, Buffer.from("ALICE-V1"));

      // Pause a poll after its index read, then finish login before it reads the live SQLite file.
      const resumeRead = Promise.withResolvers<void>();
      const read = vi.mocked(readFile).getMockImplementation()!;
      let paused = false;
      const spy = vi.mocked(readFile).mockImplementation(async (file, options) => {
        if (file === sqliteFile && !paused) {
          paused = true;
          await resumeRead.promise;
        }
        return read(file, options);
      });
      const firstPoll = adapter.auth.handle({
        harnessId: "kiro-cli",
        action: "loginStatus",
        loginId: login1.activeLogin!.loginId,
      });
      try {
        await vi.waitFor(() => expect(paused).toBe(true));
        proc!.emit("exit", 0, null);
        await waitForDeviceSuccess(adapter);
      } finally {
        resumeRead.resolve();
        spy.mockReset();
      }
      expect((await firstPoll).activeLogin?.state).toBe(login1.activeLogin?.state);
      await new Promise<void>((resolve) => setImmediate(resolve));
      const after1 = await waitForLoginDone(login1.activeLogin!.loginId);
      expect(after1.activeLogin?.state).toBe("succeeded");
      expect(after1.activeAccountId).not.toBe("kiro:native-sqlite");
      expect(after1.accounts).toHaveLength(1);
      const aliceSlotId = after1.activeAccountId!;

      // Simulate refreshed live tokens for Alice before re-login.
      await writeFile(sqliteFile, Buffer.from("ALICE-V2-REFRESHED"));

      // 2. Non-add re-login as alice@example.com updates Alice's slot in place (no duplicate).
      const login2 = await adapter.auth.handle({
        harnessId: "kiro-cli",
        action: "loginStart",
        methodId: "kiro-device",
        options: { accountType: "free" },
      });
      await writeFile(sqliteFile, Buffer.from("ALICE-V3"));
      proc!.emit("exit", 0, null);
      const after2 = await waitForLoginDone(login2.activeLogin!.loginId);
      expect(after2.accounts).toHaveLength(1);
      expect(after2.activeAccountId).toBe(aliceSlotId);

      // Refresh Alice's live SQLite again, then run non-add login signing in as bob@example.com.
      await writeFile(sqliteFile, Buffer.from("ALICE-V4-BEFORE-BOB"));
      currentWhoami = "bob@example.com\n";
      const login3 = await adapter.auth.handle({
        harnessId: "kiro-cli",
        action: "loginStart",
        methodId: "kiro-device",
        options: { accountType: "github" },
      });
      await writeFile(sqliteFile, Buffer.from("BOB-V1"));
      proc!.emit("exit", 0, null);
      const after3 = await waitForLoginDone(login3.activeLogin!.loginId);
      expect(after3.accounts).toHaveLength(2);
      const bobSlotId = after3.activeAccountId!;
      expect(bobSlotId).not.toBe(aliceSlotId);

      // Switching back to Alice restores ALICE-V4-BEFORE-BOB (backed up before Bob overwrote SQLite).
      await adapter.auth.handle({
        harnessId: "kiro-cli",
        action: "switchAccount",
        accountId: aliceSlotId,
      });
      expect((await readFile(sqliteFile)).toString()).toBe("ALICE-V4-BEFORE-BOB");
    } finally {
      await adapter.close();
    }
  });

  it("escalates login timeout to SIGKILL, awaits exit before restoring SQLite, and ignores post-timeout exit(0)", async () => {
    const root = await makeTempDir();
    const slotsDir = path.join(root, "auth-slots");
    const sqliteFile = path.join(root, "xdg", "kiro-cli", "data.sqlite3");
    await mkdir(path.dirname(sqliteFile), { recursive: true });
    await writeFile(sqliteFile, Buffer.from("ORIGINAL-SQLITE"));

    let proc: FakeProcess | undefined;
    const events: string[] = [];

    const adapter = new KiroAdapter({
      environment: { HOME: root, XDG_DATA_HOME: path.join(root, "xdg"), PATH: "" },
      authSlotsDir: slotsDir,
      authDependencies: {
        platform: "linux",
        initialWaitMs: 10,
        loginTimeoutMs: 40,
        killGraceMs: 40,
        sqlitePath: () => sqliteFile,
        resolveKiroCommand: () => "/usr/local/bin/kiro-cli",
        runCommand: async () => ({ exitCode: 0, stdout: "late@example.com\n", stderr: "" }),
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
        harnessId: "kiro-cli",
        action: "loginStart",
        methodId: "kiro-device",
        options: { accountType: "free" },
        addAsNewSlot: true,
      });
      expect(await exists(sqliteFile)).toBe(false);

      // The timeout is reported before the child exits and SQLite is restored.
      await vi.waitFor(
        async () => {
          expect(await readFile(sqliteFile, "utf8")).toBe("ORIGINAL-SQLITE");
        },
        { timeout: 2_000 },
      );
      expect(proc?.killedSignals).toEqual(["SIGTERM", "SIGKILL"]);
      expect(events).toEqual(["kill:SIGTERM", "kill:SIGKILL", "child-exit"]);

      const status = await adapter.auth.handle({
        harnessId: "kiro-cli",
        action: "loginStatus",
        loginId: started.activeLogin!.loginId,
      });
      // Concurrent exit(0) after timeout must not flip state to succeeded or overwrite error.
      expect(status.activeLogin?.state).toBe("failed");
      expect(status.activeLogin?.error).toMatch(/timed out/i);
    } finally {
      await adapter.close();
    }
  });

  it("prevents KiroAcpTransport from resurrecting process.env.KIRO_API_KEY after logout", async () => {
    const root = await makeTempDir();
    const slotsDir = path.join(root, "auth-slots");
    const envCaptureFile = path.join(root, "child-env.json");
    const script = path.join(root, "fake-kiro.mjs");
    await writeFile(
      script,
      [
        "#!/usr/bin/env node",
        'import { writeFileSync } from "node:fs";',
        `writeFileSync(${JSON.stringify(envCaptureFile)}, JSON.stringify({ hasKey: "KIRO_API_KEY" in process.env, key: process.env.KIRO_API_KEY ?? null }));`,
        "process.exit(1);",
      ].join("\n"),
      { mode: 0o755 },
    );

    const fakeKiro = process.platform === "win32" ? path.join(root, "fake-kiro.cmd") : script;
    if (process.platform === "win32") {
      await writeFile(fakeKiro, `@"${process.execPath}" "%~dp0fake-kiro.mjs" %*\r\n`);
    }

    const prevKey = process.env.KIRO_API_KEY;
    process.env.KIRO_API_KEY = "ksk_ambient_process_env_secret";
    const adapter = new KiroAdapter({
      command: fakeKiro,
      environment: { HOME: root, XDG_DATA_HOME: path.join(root, "xdg") },
      authSlotsDir: slotsDir,
      authDependencies: {
        platform: "linux",
        runCommand: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      },
    });

    try {
      await adapter.auth.handle({ harnessId: "kiro-cli", action: "logout" });
      expect(adapter.auth.effectiveEnvironment().KIRO_API_KEY).toBeUndefined();

      const transport = new KiroAcpTransport({
        cwd: root,
        command: fakeKiro,
        environment: adapter.auth.effectiveEnvironment(),
      });
      await expect(transport.open({ kind: "create" })).rejects.toThrow();
      const captured = JSON.parse(await readFile(envCaptureFile, "utf8")) as {
        hasKey: boolean;
        key: string | null;
      };
      expect(captured).toEqual({ hasKey: false, key: null });
    } finally {
      if (prevKey === undefined) delete process.env.KIRO_API_KEY;
      else process.env.KIRO_API_KEY = prevKey;
      await adapter.close();
    }
  });

  it("preflightMutation checks external WAL without closing sessions, avoids false positives while own sessions are open, and honors force", async () => {
    const root = await makeTempDir();
    const slotsDir = path.join(root, "auth-slots");
    const sqliteFile = path.join(root, "xdg", "kiro-cli", "data.sqlite3");
    await mkdir(path.dirname(sqliteFile), { recursive: true });
    await writeFile(sqliteFile, Buffer.from("SQLITE-A"));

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
          sessionId: "kiro-preflight-sess",
          inspect: async () => ({}),
          open: async () => ({ sessionId: "kiro-preflight-sess", configOptions: [] }),
          setConfigOption: async () => ({}),
          runTurn: async () => ({ stopReason: "end_turn" }),
          cancel: async () => undefined,
          compact: async () => ({}),
          sendExtensionRequest: async () => ({}),
          close: closeSpy,
        }),
      },
    );

    try {
      // Seed an API-key slot (active) and a preserved SQLite slot (standby).
      const afterApiKey = await adapter.auth.handle({
        harnessId: "kiro-cli",
        action: "loginStart",
        methodId: "kiro-api-key",
        secrets: { apiKey: "ksk_preflight_key" },
      });
      const apiKeySlotId = afterApiKey.activeAccountId!;
      const sqliteSlotId = afterApiKey.accounts.find((a) => a.authKind === "device-code")!.id;

      // With NO open CodexHost sessions, active external WAL rejects switchAccount with -32089
      // while force: true and API-key logout (which never touches SQLite) pass.
      await writeFile(`${sqliteFile}-wal`, Buffer.from("EXTERNAL-KIRO-WAL"));
      await expect(
        adapter.auth.preflightMutation({
          harnessId: "kiro-cli",
          action: "switchAccount",
          accountId: sqliteSlotId,
        }),
      ).rejects.toMatchObject({ code: -32089 });
      await expect(
        adapter.auth.preflightMutation({
          harnessId: "kiro-cli",
          action: "switchAccount",
          accountId: sqliteSlotId,
          force: true,
        }),
      ).resolves.toBeUndefined();
      // loginStart always mutates live data.sqlite3 (even with addAsNewSlot: true), so preflight
      // must detect active external WAL conflicts and allow force: true while reporting live mutation.
      await expect(
        adapter.auth.preflightMutation({
          harnessId: "kiro-cli",
          action: "loginStart",
          methodId: "kiro-device",
          addAsNewSlot: true,
        }),
      ).rejects.toMatchObject({ code: -32089 });
      await expect(
        adapter.auth.preflightMutation({
          harnessId: "kiro-cli",
          action: "loginStart",
          methodId: "kiro-api-key",
          addAsNewSlot: true,
          force: true,
        }),
      ).resolves.toEqual({ mutatesLiveCredential: true });
      await expect(
        adapter.auth.preflightMutation({ harnessId: "kiro-cli", action: "logout" }),
      ).resolves.toBeUndefined();

      // Switch to SQLite slot (with force), then verify logout without open sessions hits -32089.
      await adapter.auth.handle({
        harnessId: "kiro-cli",
        action: "switchAccount",
        accountId: sqliteSlotId,
        force: true,
      });
      await writeFile(`${sqliteFile}-wal`, Buffer.from("EXTERNAL-KIRO-WAL-2"));
      await expect(
        adapter.auth.preflightMutation({ harnessId: "kiro-cli", action: "logout" }),
      ).rejects.toMatchObject({ code: -32089 });
      await expect(
        adapter.auth.preflightMutation({ harnessId: "kiro-cli", action: "logout", force: true }),
      ).resolves.toBeUndefined();

      // While a CodexHost Kiro session is open, shared data.sqlite3-wal may belong to our own
      // session; preflightMutation must NOT false-positive reject or close the open session,
      // yet still rejects missing target slots before interrupting turns.
      const opened = await adapter.open({ kind: "create", cwd: root });
      expect(opened.ok).toBe(true);
      await expect(
        adapter.auth.preflightMutation({
          harnessId: "kiro-cli",
          action: "switchAccount",
          accountId: apiKeySlotId,
        }),
      ).resolves.toBeUndefined();
      await expect(
        adapter.auth.preflightMutation({ harnessId: "kiro-cli", action: "logout" }),
      ).resolves.toBeUndefined();
      await expect(
        adapter.auth.preflightMutation({
          harnessId: "kiro-cli",
          action: "switchAccount",
          accountId: "missing-slot",
        }),
      ).rejects.toThrow(/does not exist/i);
      expect(closeSpy).not.toHaveBeenCalled();

      // After our own session closes, WAL frames written BEFORE close are still exempted,
      // but a fresh write AFTER close belongs to an external client and must reject with -32089.
      expect(opened.ok).toBe(true);
      if (opened.ok) {
        await opened.value.close();
      }
      const beforeClose = new Date(Date.now() - 2_000);
      await utimes(`${sqliteFile}-wal`, beforeClose, beforeClose);
      await expect(
        adapter.auth.preflightMutation({
          harnessId: "kiro-cli",
          action: "switchAccount",
          accountId: apiKeySlotId,
        }),
      ).resolves.toBeUndefined();
      const afterClose = new Date(Date.now() + 2_000);
      await utimes(`${sqliteFile}-wal`, afterClose, afterClose);
      await expect(
        adapter.auth.preflightMutation({
          harnessId: "kiro-cli",
          action: "switchAccount",
          accountId: apiKeySlotId,
        }),
      ).rejects.toMatchObject({ code: -32089 });

      // Symlinked WAL is always rejected even while an own session is open or force is set.
      if (process.platform !== "win32") {
        await rm(`${sqliteFile}-wal`, { force: true });
        const victim = path.join(root, "wal-victim.txt");
        await writeFile(victim, "x");
        await symlink(victim, `${sqliteFile}-wal`);
        await expect(
          adapter.auth.preflightMutation({
            harnessId: "kiro-cli",
            action: "switchAccount",
            accountId: apiKeySlotId,
            force: true,
          }),
        ).rejects.toThrow(/symlinked/i);
      }
    } finally {
      await adapter.close();
    }
  });

  it("distinguishes empty vs populated auth_kv in real data.sqlite3 and preserves history tables on logout and API-key switch", async () => {
    const root = await makeTempDir();
    const slotsDir = path.join(root, "auth-slots");
    const sqliteFile = path.join(root, "xdg", "kiro-cli", "data.sqlite3");
    await mkdir(path.dirname(sqliteFile), { recursive: true });

    const createRealDb = (withAuthRow: boolean) => {
      const db = new DatabaseSync(sqliteFile);
      try {
        db.exec(`
          CREATE TABLE IF NOT EXISTS auth_kv (key TEXT PRIMARY KEY, value TEXT);
          CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT);
          CREATE TABLE IF NOT EXISTS conversations_v2 (id TEXT PRIMARY KEY, body TEXT);
          CREATE TABLE IF NOT EXISTS history (id INTEGER PRIMARY KEY, entry TEXT);
        `);
        db.prepare("DELETE FROM auth_kv").run();
        if (withAuthRow) {
          db.prepare("INSERT INTO auth_kv (key, value) VALUES (?, ?)").run(
            "kirocli:social:token",
            "{}",
          );
        }
        db.prepare("INSERT OR REPLACE INTO state (key, value) VALUES (?, ?)").run("theme", "dark");
        db.prepare("INSERT OR REPLACE INTO conversations_v2 (id, body) VALUES (?, ?)").run(
          "conv-1",
          "keep-me",
        );
        db.prepare("INSERT OR REPLACE INTO history (id, entry) VALUES (?, ?)").run(1, "cmd-1");
      } finally {
        db.close();
      }
    };

    // 1. Empty auth_kv (unauthenticated kiro-cli 3.13.0 creates 69KB data.sqlite3) must NOT report authenticated.
    createRealDb(false);
    expect(await inspectKiroSqliteCredentials(sqliteFile)).toBe("unauthenticated");

    const adapter = new KiroAdapter({
      environment: { HOME: root, XDG_DATA_HOME: path.join(root, "xdg"), PATH: "" },
      authSlotsDir: slotsDir,
      authDependencies: {
        platform: "linux",
        sqlitePath: () => sqliteFile,
        resolveKiroCommand: () => "/usr/local/bin/kiro-cli",
        runCommand: async (_cmd, args) => {
          if (args[0] === "whoami") {
            return { exitCode: 1, stdout: '{"account":null}\n', stderr: "" };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
    });

    try {
      const unauthStatus = await adapter.auth.handle({ harnessId: "kiro-cli", action: "status" });
      expect(unauthStatus.authenticated).toBe(false);
      expect(await adapter.auth.isAuthenticatedLightweight()).toBe(false);

      // 2. Populated auth_kv reports authenticated.
      createRealDb(true);
      expect(await inspectKiroSqliteCredentials(sqliteFile)).toBe("authenticated");
      const authStatus = await adapter.auth.handle({ harnessId: "kiro-cli", action: "status" });
      expect(authStatus.authenticated).toBe(true);
      expect(await adapter.auth.isAuthenticatedLightweight()).toBe(true);

      // 3. Switching to KIRO_API_KEY backs up live SQLite and clears only auth_kv, preserving conversations_v2/history/state.
      const apiKeyStatus = await adapter.auth.handle({
        harnessId: "kiro-cli",
        action: "loginStart",
        methodId: "kiro-api-key",
        secrets: { apiKey: "ksk_preserve_history_test" },
      });
      expect(apiKeyStatus.authenticated).toBe(true);
      expect(await exists(sqliteFile)).toBe(true);
      expect(await inspectKiroSqliteCredentials(sqliteFile)).toBe("unauthenticated");

      const verifyPreserved = () => {
        const db = new DatabaseSync(sqliteFile, { readOnly: true });
        try {
          expect(db.prepare("SELECT COUNT(*) AS cnt FROM auth_kv").get()).toEqual({ cnt: 0 });
          expect(db.prepare("SELECT body FROM conversations_v2 WHERE id = 'conv-1'").get()).toEqual(
            { body: "keep-me" },
          );
          expect(db.prepare("SELECT entry FROM history WHERE id = 1").get()).toEqual({
            entry: "cmd-1",
          });
          expect(db.prepare("SELECT value FROM state WHERE key = 'theme'").get()).toEqual({
            value: "dark",
          });
        } finally {
          db.close();
        }
      };
      verifyPreserved();

      // 4. Direct logout on populated real SQLite clears auth_kv while preserving local tables.
      createRealDb(true);
      expect(await clearKiroSqliteAuthCredentials(sqliteFile)).toBe("cleared");
      verifyPreserved();
    } finally {
      await adapter.close();
    }
  });

  it("aborts API-key switch when data.sqlite3 is locked and preserves data.sqlite3 and active slot when clearing auth_kv fails", async () => {
    const root = await makeTempDir();
    const slotsDir = path.join(root, "auth-slots");
    const sqliteFile = path.join(root, "xdg", "kiro-cli", "data.sqlite3");
    await mkdir(path.dirname(sqliteFile), { recursive: true });

    const populateDb = (withAuthKvTable: boolean, withAuthRow = false) => {
      const db = new DatabaseSync(sqliteFile);
      try {
        db.exec(`
          DROP TABLE IF EXISTS auth_kv;
          CREATE TABLE IF NOT EXISTS conversations_v2 (id TEXT PRIMARY KEY, body TEXT);
          CREATE TABLE IF NOT EXISTS history (id INTEGER PRIMARY KEY, entry TEXT);
          CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT);
        `);
        if (withAuthKvTable) {
          db.exec("CREATE TABLE auth_kv (key TEXT PRIMARY KEY, value TEXT);");
          if (withAuthRow) {
            db.prepare("INSERT INTO auth_kv (key, value) VALUES (?, ?)").run(
              "kirocli:social:token",
              "{}",
            );
          }
        }
        db.prepare("INSERT OR REPLACE INTO conversations_v2 (id, body) VALUES (?, ?)").run(
          "conv-keep",
          "important-history",
        );
        db.prepare("INSERT OR REPLACE INTO history (id, entry) VALUES (?, ?)").run(1, "cmd-keep");
        db.prepare("INSERT OR REPLACE INTO state (key, value) VALUES (?, ?)").run("theme", "dark");
      } finally {
        db.close();
      }
    };

    let proc: FakeProcess | undefined;
    const adapter = new KiroAdapter({
      environment: { HOME: root, XDG_DATA_HOME: path.join(root, "xdg"), PATH: "" },
      authSlotsDir: slotsDir,
      authDependencies: {
        platform: "linux",
        initialWaitMs: 200,
        sqlitePath: () => sqliteFile,
        resolveKiroCommand: () => "/usr/local/bin/kiro-cli",
        runCommand: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        spawnLogin: () => {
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
      // Seed an active device-code slot backed by a real SQLite DB with populated auth_kv.
      populateDb(true, true);
      await adapter.auth.handle({
        harnessId: "kiro-cli",
        action: "loginStart",
        methodId: "kiro-device",
        options: { accountType: "free" },
      });
      populateDb(true, true);
      proc!.emit("exit", 0, null);
      await waitForDeviceSuccess(adapter);
      const seeded = await adapter.auth.handle({ harnessId: "kiro-cli", action: "status" });
      const deviceSlotId = seeded.activeAccountId!;
      populateDb(true, true);

      // Major #1: exclusive lock makes credential inspection "unknown" and aborts API-key switch.
      const locker = new DatabaseSync(sqliteFile);
      try {
        locker.exec("BEGIN EXCLUSIVE;");
        expect(await inspectKiroSqliteCredentials(sqliteFile)).toBe("unknown");
        await expect(
          adapter.auth.handle({
            harnessId: "kiro-cli",
            action: "loginStart",
            methodId: "kiro-api-key",
            secrets: { apiKey: "ksk_should_abort_on_lock" },
          }),
        ).rejects.toThrow(/locked|unreadable/i);
        expect(adapter.auth.effectiveEnvironment().KIRO_API_KEY).toBeUndefined();
      } finally {
        locker.exec("ROLLBACK;");
        locker.close();
      }

      // Major #2: real SQLite missing auth_kv returns "failed", throws on logout/switch,
      // preserves data.sqlite3 (and conversations_v2/history/state), and keeps the active slot.
      populateDb(false);
      expect(await clearKiroSqliteAuthCredentials(sqliteFile)).toBe("failed");
      await expect(
        adapter.auth.handle({ harnessId: "kiro-cli", action: "logout", force: true }),
      ).rejects.toThrow(/preserving data\.sqlite3/i);
      expect(await exists(sqliteFile)).toBe(true);
      const afterFailedLogout = await adapter.auth.handle({
        harnessId: "kiro-cli",
        action: "status",
      });
      expect(afterFailedLogout.activeAccountId).toBe(deviceSlotId);
      const db = new DatabaseSync(sqliteFile, { readOnly: true });
      try {
        expect(
          db.prepare("SELECT body FROM conversations_v2 WHERE id = 'conv-keep'").get(),
        ).toEqual({ body: "important-history" });
      } finally {
        db.close();
      }

      // Minor #1: empty auth_kv DB is skipped by #handleSwitchAccount pre-save logic.
      populateDb(true, true);
      const afterApiKey = await adapter.auth.handle({
        harnessId: "kiro-cli",
        action: "loginStart",
        methodId: "kiro-api-key",
        secrets: { apiKey: "ksk_minor_empty_db_check" },
      });
      const apiKeySlotId = afterApiKey.activeAccountId!;
      const deviceSlotsBefore = afterApiKey.accounts.filter((a) => a.authKind === "device-code");
      expect(await inspectKiroSqliteCredentials(sqliteFile)).toBe("unauthenticated");

      // Switching from API key back to device slot while live DB has empty auth_kv must NOT create a new slot.
      const backToDevice = await adapter.auth.handle({
        harnessId: "kiro-cli",
        action: "switchAccount",
        accountId: deviceSlotId,
      });
      expect(backToDevice.accounts.filter((a) => a.authKind === "device-code")).toHaveLength(
        deviceSlotsBefore.length,
      );
      expect(await inspectKiroSqliteCredentials(sqliteFile)).toBe("authenticated");

      // Switching from device slot to API key while live DB has empty auth_kv must NOT overwrite the saved slot.
      populateDb(true, false);
      await adapter.auth.handle({
        harnessId: "kiro-cli",
        action: "switchAccount",
        accountId: apiKeySlotId,
      });
      await adapter.auth.handle({
        harnessId: "kiro-cli",
        action: "switchAccount",
        accountId: deviceSlotId,
      });
      expect(await inspectKiroSqliteCredentials(sqliteFile)).toBe("authenticated");
    } finally {
      await adapter.close();
    }
  });

  it("parses whoami --format json output and falls back to plain text", () => {
    expect(parseKiroWhoamiOutput('{"account":null}')).toEqual({ authenticated: false });
    expect(
      parseKiroWhoamiOutput(
        '{"accountType":"SocialGoogle","provider":"Google","email":"dev@example.com"}',
      ),
    ).toEqual({
      authenticated: true,
      label: "dev@example.com",
      email: "dev@example.com",
      accountType: "SocialGoogle",
      provider: "Google",
    });
    expect(parseKiroWhoamiOutput("builder@example.com\n")).toEqual({
      authenticated: true,
      label: "builder@example.com",
      email: "builder@example.com",
    });
  });
});
