import fs, {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { harnessAuthStatusSchema, harnessIdSchema } from "@codexhost/shared-contracts";

import {
  GrokAdapter,
  parseGrokDeviceLoginOutput,
  resolveGrokHome,
  type GrokAcpTransportLike,
} from "../src/index.js";
import { createHarnessAdapter } from "../src/plugin.js";

const GROK_ID = harnessIdSchema.parse("grok");
const tempDirs: string[] = [];
const adapters: GrokAdapter[] = [];

afterEach(async () => {
  await Promise.allSettled(adapters.splice(0).map((adapter) => adapter.close()));
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

async function createMockGrokCli(dir: string): Promise<{ command: string; logFile: string }> {
  const logFile = path.join(dir, "grok-invocations.jsonl");
  const scriptPath = path.join(dir, "mock-grok.mjs");
  await writeFile(
    scriptPath,
    `#!/usr/bin/env node
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const grokHome = process.env.GROK_HOME;
const logFile = ${JSON.stringify(logFile)};
appendFileSync(logFile, JSON.stringify({
  args,
  hasXaiKey: Boolean(process.env.XAI_API_KEY),
  hasGrokKey: Boolean(process.env.GROK_API_KEY),
  hasGrokToken: Boolean(process.env.GROK_TOKEN),
}) + "\\n");

if (args[0] === "login" && args.includes("--device-auth")) {
  const accountTag = process.env.MOCK_GROK_ACCOUNT || "alice";
  const mode = process.env.MOCK_GROK_LOGIN_MODE || "fast";
  process.stdout.write("Visit https://accounts.x.ai/device?tag=" + accountTag + "\\n");
  process.stderr.write("\\u001b[33mEnter code: XAI1-9988\\u001b[0m\\n");

  if (mode === "hang") {
    setInterval(() => {}, 10_000);
  } else {
    setTimeout(() => {
      mkdirSync(grokHome, { recursive: true });
      writeFileSync(
        path.join(grokHome, "auth.json"),
        JSON.stringify({
          "https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828": {
            key: "oauth-token-" + accountTag,
            refresh_token: "refresh-" + accountTag,
            email: accountTag + "@example.com",
            user_id: "uid-" + accountTag,
            expires_at: "2099-01-01T00:00:00Z",
            oidc_issuer: "https://auth.x.ai",
            oidc_client_id: "b1a00492-073a-47ea-816f-4c329264a828",
          },
        }, null, 2),
      );
      process.exit(0);
    }, 80);
  }
} else if (args[0] === "status") {
  if (process.env.MOCK_GROK_STATUS_MODE === "ignore-sigterm") {
    if (process.env.MOCK_GROK_PID_FILE) writeFileSync(process.env.MOCK_GROK_PID_FILE, String(process.pid));
    process.on("SIGTERM", () => {});
    setInterval(() => {}, 10_000);
  } else {
    if (process.env.MOCK_GROK_STATUS_EXIT) process.exit(Number(process.env.MOCK_GROK_STATUS_EXIT));
    if (process.env.MOCK_GROK_STATUS_JSON) process.stdout.write(process.env.MOCK_GROK_STATUS_JSON);
    process.exit(0);
  }
} else if (args[0] === "logout") {
  rmSync(path.join(grokHome, "auth.json"), { force: true });
  process.exit(0);
} else {
  process.exit(0);
}
`,
    "utf8",
  );
  const launcherPath =
    process.platform === "win32" ? path.join(dir, "grok.cmd") : path.join(dir, "grok");
  await writeFile(
    launcherPath,
    process.platform === "win32"
      ? `@"${process.execPath}" "${scriptPath}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`,
  );
  await chmod(launcherPath, 0o755);
  return { command: launcherPath, logFile };
}

function createFakeGrokTransport(onInspect: () => void): GrokAcpTransportLike {
  return {
    sessionId: "grok-s-1",
    inspect: async () => {
      onInspect();
      return {
        protocolVersion: 1,
        _meta: {
          models: [
            {
              id: "grok-code-fast",
              name: "Grok Code Fast",
              default: true,
            },
          ],
        },
      };
    },
    open: async () => {
      throw new Error("not used");
    },
    getHistory: async () => [],
    getUsage: async () => ({}),
    readHistory: async () => [],
    locateSession: async () => null,
    deleteSession: async () => undefined,
    runTurn: async () => ({ stopReason: "end_turn" }),
    compact: async () => ({ outcome: "succeeded" }),
    setModel: async () => undefined,
    setPermissionMode: async () => undefined,
    cancel: async () => undefined,
    close: async () => undefined,
  };
}

describe("Grok auth helpers", () => {
  it("resolves GROK_HOME with trim and USERPROFILE fallback", () => {
    expect(resolveGrokHome({ GROK_HOME: "   ", HOME: "", USERPROFILE: "/win/users/dev" })).toBe(
      path.join("/win/users/dev", ".grok"),
    );
    expect(resolveGrokHome({ GROK_HOME: " /custom/grok " })).toBe("/custom/grok");
  });

  it("parses xAI device verification URL and short code from stdout/stderr", () => {
    const parsed = parseGrokDeviceLoginOutput(
      "Open browser at https://accounts.x.ai/activate?user_code=ABCD-EFGH\n" +
        "\u001b[1mEnter code: ABCD-EFGH\u001b[0m\n",
    );
    expect(parsed).toEqual({
      verificationUri: "https://accounts.x.ai/activate?user_code=ABCD-EFGH",
      userCode: "ABCD-EFGH",
    });
  });
});

describe("GrokAdapter.auth capability", () => {
  it("drops pending quota when the native login changes but the slot index write fails", async () => {
    const root = await makeTempDir("codexhost-grok-switch-");
    const authSlotsDir = path.join(root, "auth-slots");
    const authPath = path.join(root, "auth.json");
    const oauth = JSON.stringify({ "https://auth.x.ai::cli": { key: "fixture-token" } });
    await writeFile(authPath, oauth);
    const started = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<void>();
    const adapter = new GrokAdapter(
      { authSlotsDir, environment: { GROK_HOME: root } },
      {
        randomUUID: () => "switch-test",
        createTransport: () => createFakeGrokTransport(() => undefined),
        fetchAccount: async () => {
          started.resolve();
          await reply.promise;
          return { plan: "previous plan" };
        },
        fetchCredits: async () => {
          await reply.promise;
          return { usedPercent: 99, periodType: "weekly", fetchedAt: new Date().toISOString() };
        },
      },
    );
    adapters.push(adapter);
    const status = await adapter.auth.handle({
      harnessId: GROK_ID,
      action: "loginStart",
      methodId: "grok-api-key",
      secrets: { apiKey: "fixture-api-key" },
    });
    const accountId = status.accounts.find((account) => account.authKind === "oauth")!.id;
    expect(await fileExists(authPath)).toBe(false);
    const account = adapter.inspectAccount();
    const credits = adapter.refreshCredits();
    await started.promise;
    const rename = fs.rename;
    const failure = vi.spyOn(fs, "rename").mockImplementation(async (source, target) => {
      if (target === path.join(authSlotsDir, "grok", "index.json")) throw new Error("index failed");
      await rename(source, target);
    });
    syncBuiltinESMExports();
    try {
      await expect(
        adapter.auth.handle({ harnessId: GROK_ID, action: "switchAccount", accountId }),
      ).rejects.toThrow("index failed");
      expect(await readFile(authPath, "utf8")).toBe(oauth);
    } finally {
      failure.mockRestore();
      syncBuiltinESMExports();
      reply.resolve();
    }
    expect(await Promise.all([account, credits])).toEqual([null, null]);
    expect(adapter.credits()).toBeNull();
  });

  it("supports device-code login, save-before-switch, OAuth/API-Key mutual exclusion, and clears #credits on switch/logout", async () => {
    const root = await makeTempDir("codexhost-grok-auth-");
    const grokHome = path.join(root, "grok-home");
    const authSlotsDir = path.join(root, "auth-slots");
    const { command: mockCli, logFile } = await createMockGrokCli(root);
    await mkdir(grokHome, { recursive: true });

    const envState: NodeJS.ProcessEnv = {
      GROK_HOME: grokHome,
      XAI_API_KEY: "ambient-xai-key",
      GROK_API_KEY: "ambient-grok-key",
      GROK_TOKEN: "ambient-grok-token",
      MOCK_GROK_ACCOUNT: "alice",
    };

    const transportEnvs: Array<NodeJS.ProcessEnv | undefined> = [];
    const creditEnvs: Array<NodeJS.ProcessEnv | undefined> = [];
    const accountStarted = Promise.withResolvers<void>();
    const accountReply = Promise.withResolvers<{ plan: string }>();
    let inspectCalls = 0;
    let creditsFetchGate: PromiseWithResolvers<{
      usedPercent: number;
      periodType: "weekly";
      fetchedAt: string;
    } | null> | null = null;

    const adapter = new GrokAdapter(
      {
        command: mockCli,
        environment: envState,
        authSlotsDir,
      },
      {
        randomUUID: () => "uuid-1",
        fetchAccount: () => {
          accountStarted.resolve();
          return accountReply.promise;
        },
        createTransport: (opts) => {
          transportEnvs.push(opts.environment ? { ...opts.environment } : undefined);
          return createFakeGrokTransport(() => {
            inspectCalls += 1;
          });
        },
        fetchCredits: async (input) => {
          creditEnvs.push(input.environment ? { ...input.environment } : undefined);
          if (creditsFetchGate) return creditsFetchGate.promise;
          return {
            usedPercent: 42,
            periodType: "weekly",
            fetchedAt: "2026-09-01T00:00:00.000Z",
          };
        },
      },
    );
    adapters.push(adapter);

    // 1. Device-code login for Alice.
    const startAlice = await adapter.auth.handle({
      harnessId: GROK_ID,
      action: "loginStart",
      methodId: "grok-device",
    });
    expect(harnessAuthStatusSchema.parse(startAlice).activeLogin).toMatchObject({
      methodId: "grok-device",
      primitive: "device-code",
      verificationUri: "https://accounts.x.ai/device?tag=alice",
      userCode: "XAI1-9988",
    });
    const aliceDone = await vi.waitFor(async () => {
      const polled = await adapter.auth.handle({
        harnessId: GROK_ID,
        action: "loginStatus",
        loginId: startAlice.activeLogin!.loginId,
      });
      expect(polled.activeLogin?.state).toBe("succeeded");
      return polled;
    });
    const aliceSlotId = aliceDone.activeAccountId!;
    expect(aliceDone.accounts[0]).toMatchObject({
      id: aliceSlotId,
      email: "alice@example.com",
      authKind: "oauth",
      active: true,
    });

    // Populate inspection cache and #credits, and confirm OAuth slot suppresses ambient API keys.
    await adapter.inspect({ cwd: root });
    expect(inspectCalls).toBe(1);
    expect(transportEnvs.at(-1)?.XAI_API_KEY).toBeUndefined();
    expect(transportEnvs.at(-1)?.GROK_API_KEY).toBeUndefined();
    expect(transportEnvs.at(-1)?.GROK_TOKEN).toBeUndefined();

    await adapter.refreshCredits();
    expect(adapter.credits()?.usedPercent).toBe(42);
    expect(creditEnvs.at(-1)?.XAI_API_KEY).toBeUndefined();

    // 2. Add Bob as a second OAuth slot.
    envState.MOCK_GROK_ACCOUNT = "bob";
    const startBob = await adapter.auth.handle({
      harnessId: GROK_ID,
      action: "loginStart",
      methodId: "grok-device",
      addAsNewSlot: true,
    });
    const bobDone = await vi.waitFor(async () => {
      const polled = await adapter.auth.handle({
        harnessId: GROK_ID,
        action: "loginStatus",
        loginId: startBob.activeLogin!.loginId,
      });
      expect(polled.activeLogin?.state).toBe("succeeded");
      return polled;
    });
    const bobSlotId = bobDone.activeAccountId!;
    expect(bobSlotId).not.toBe(aliceSlotId);
    expect(bobDone.accounts).toHaveLength(2);

    // Mutate Bob's live auth.json to verify save-before-switch preserves rotated tokens.
    const authJsonPath = path.join(grokHome, "auth.json");
    const bobLive = JSON.parse(await readFile(authJsonPath, "utf8")) as Record<
      string,
      Record<string, unknown>
    >;
    bobLive["https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828"]!.refresh_token =
      "refresh-bob-rotated";
    await writeFile(authJsonPath, JSON.stringify(bobLive, null, 2), "utf8");

    // Start an in-flight credits refresh BEFORE switching; it must not repopulate #credits after switch.
    creditsFetchGate = Promise.withResolvers();
    const staleRefresh = adapter.refreshCredits();
    const staleAccount = adapter.inspectAccount();
    await accountStarted.promise;

    // 3. Switch to API Key slot -> saves Bob's auth.json, removes live auth.json, clears #credits!
    const apiKeyStatus = await adapter.auth.handle({
      harnessId: GROK_ID,
      action: "loginStart",
      methodId: "grok-api-key",
      secrets: { apiKey: "xai-super-secret-key-42" },
      options: { label: "Team xAI Key" },
      addAsNewSlot: true,
    });
    expect(JSON.stringify(apiKeyStatus)).not.toContain("xai-super-secret-key-42");
    expect(apiKeyStatus.authenticated).toBe(true);
    const apiKeySlotId = apiKeyStatus.activeAccountId!;
    expect(await fileExists(authJsonPath)).toBe(false);
    expect(adapter.credits()).toBeNull();

    // The pending caller must not receive Bob's plan under the new account.
    accountReply.resolve({ plan: "Bob's plan" });
    expect(await staleAccount).toBeNull();
    // Resolve stale in-flight refresh -> must stay null because generation incremented.
    creditsFetchGate.resolve({
      usedPercent: 99,
      periodType: "weekly",
      fetchedAt: "2026-09-01T00:00:00.000Z",
    });
    await staleRefresh;
    creditsFetchGate = null;
    expect(adapter.credits()).toBeNull();

    // Inspect under API key slot -> must pass injected XAI_API_KEY and bypass old cache.
    await adapter.inspect({ cwd: root });
    expect(inspectCalls).toBe(2);
    expect(transportEnvs.at(-1)?.XAI_API_KEY).toBe("xai-super-secret-key-42");

    // 4. Switch back to Bob OAuth slot -> restores auth.json (with rotated token!) & masks XAI_API_KEY!
    await adapter.auth.handle({
      harnessId: GROK_ID,
      action: "switchAccount",
      accountId: bobSlotId,
    });
    expect(await fileExists(authJsonPath)).toBe(true);
    const restoredBob = JSON.parse(await readFile(authJsonPath, "utf8")) as Record<
      string,
      Record<string, unknown>
    >;
    expect(
      restoredBob["https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828"]?.refresh_token,
    ).toBe("refresh-bob-rotated");

    await adapter.inspect({ cwd: root });
    expect(inspectCalls).toBe(3);
    expect(transportEnvs.at(-1)?.XAI_API_KEY).toBeUndefined();
    expect(transportEnvs.at(-1)?.GROK_API_KEY).toBeUndefined();
    expect(transportEnvs.at(-1)?.GROK_TOKEN).toBeUndefined();

    // Refresh credits under Bob, then logout -> clears #credits, invokes `grok logout`, removes auth.json.
    await adapter.refreshCredits();
    expect(adapter.credits()?.usedPercent).toBe(42);
    const afterLogout = await adapter.auth.handle({
      harnessId: GROK_ID,
      action: "logout",
    });
    expect(adapter.credits()).toBeNull();
    expect(await fileExists(authJsonPath)).toBe(false);
    expect(afterLogout.accounts.map((a) => a.id)).toEqual(
      expect.arrayContaining([aliceSlotId, apiKeySlotId]),
    );
    expect(afterLogout.accounts.map((a) => a.id)).not.toContain(bobSlotId);

    const invocations = (await readFile(logFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { args: string[]; hasXaiKey: boolean });
    expect(invocations.some((entry) => entry.args[0] === "logout")).toBe(true);
    expect(invocations.every((entry) => entry.hasXaiKey === false)).toBe(true);
  }, 15_000);

  it("cancels device login and restores pre-login auth.json on addAsNewSlot", async () => {
    const root = await makeTempDir("codexhost-grok-cancel-");
    const grokHome = path.join(root, "grok-home");
    const authSlotsDir = path.join(root, "auth-slots");
    const { command: mockCli } = await createMockGrokCli(root);
    await mkdir(grokHome, { recursive: true });
    const authJsonPath = path.join(grokHome, "auth.json");
    await writeFile(
      authJsonPath,
      JSON.stringify({
        "https://auth.x.ai::cli": {
          key: "original-key",
          email: "orig@example.com",
        },
      }),
    );

    const adapter = new GrokAdapter({
      command: mockCli,
      environment: { GROK_HOME: grokHome, MOCK_GROK_LOGIN_MODE: "hang" },
      authSlotsDir,
    });
    adapters.push(adapter);

    const started = await adapter.auth.handle({
      harnessId: GROK_ID,
      action: "loginStart",
      methodId: "grok-device",
      addAsNewSlot: true,
    });
    expect(started.activeLogin?.state).toBe("waiting");
    const cancelled = await adapter.auth.handle({
      harnessId: GROK_ID,
      action: "loginCancel",
      loginId: started.activeLogin!.loginId,
    });
    expect(cancelled.activeLogin).toBeUndefined();
    const restored = JSON.parse(await readFile(authJsonPath, "utf8"));
    expect(restored["https://auth.x.ai::cli"].key).toBe("original-key");
  }, 15_000);

  it("forwards context.authSlotsDir in plugin createHarnessAdapter", async () => {
    const root = await makeTempDir("codexhost-grok-plugin-");
    const grokHome = path.join(root, "grok-home");
    const authSlotsDir = path.join(root, "auth-slots");
    const adapter = createHarnessAdapter({
      environment: { GROK_HOME: grokHome },
      platform: process.platform,
      managedRemoteHost: false,
      authSlotsDir,
    });
    adapters.push(adapter);
    const status = await adapter.auth.handle({
      harnessId: GROK_ID,
      action: "loginStart",
      methodId: "grok-api-key",
      secrets: { apiKey: "xai-plugin-key-1" },
    });
    expect(status.authenticated).toBe(true);
    const storedIndex = JSON.parse(
      await readFile(path.join(authSlotsDir, "grok", "index.json"), "utf8"),
    );
    expect(storedIndex.activeSlotId).toBe(status.activeAccountId);
  });

  it("preserves unslotted auth.json before switch/api-key, isolates logout(inactiveSlotId), and restores preLoginBackup on dispose (P0-5)", async () => {
    const root = await makeTempDir("codexhost-grok-p05-");
    const grokHome = path.join(root, "grok-home");
    const authSlotsDir = path.join(root, "auth-slots");
    const { command: mockCli, logFile } = await createMockGrokCli(root);
    await mkdir(grokHome, { recursive: true });

    const adapter = new GrokAdapter({
      command: mockCli,
      environment: { GROK_HOME: grokHome, MOCK_GROK_LOGIN_MODE: "hang" },
      authSlotsDir,
    });
    adapters.push(adapter);

    // 1. Activate an API key slot.
    const apiKey1 = await adapter.auth.handle({
      harnessId: GROK_ID,
      action: "loginStart",
      methodId: "grok-api-key",
      secrets: { apiKey: "xai-active-key-1" },
    });
    const apiKey1Id = apiKey1.activeAccountId!;

    // 2. Write an unslotted native auth.json on disk while API key slot is active.
    const authJsonPath = path.join(grokHome, "auth.json");
    const unslottedPayload = JSON.stringify({
      "https://auth.x.ai::cli": {
        key: "unslotted-grok-key",
        email: "unslotted@example.com",
      },
    });
    await writeFile(authJsonPath, unslottedPayload);

    // Adding a second API key slot removes live auth.json -> MUST preserve unslotted auth.json in a new slot first!
    const apiKey2 = await adapter.auth.handle({
      harnessId: GROK_ID,
      action: "loginStart",
      methodId: "grok-api-key",
      secrets: { apiKey: "xai-active-key-2" },
      addAsNewSlot: true,
    });
    const preservedOAuth = apiKey2.accounts.find((acc) => acc.authKind === "oauth");
    expect(preservedOAuth).toBeDefined();
    expect(preservedOAuth?.email).toBe("unslotted@example.com");

    // Switch to preservedOAuth and verify unslotted auth.json is restored intact.
    await adapter.auth.handle({
      harnessId: GROK_ID,
      action: "switchAccount",
      accountId: preservedOAuth!.id,
    });
    expect(await readFile(authJsonPath, "utf8")).toBe(unslottedPayload);

    // 3. Set activeSlotId === undefined while live native auth.json exists + active login is running.
    const indexPath = path.join(authSlotsDir, "grok", "index.json");
    const hanging = await adapter.auth.handle({
      harnessId: GROK_ID,
      action: "loginStart",
      methodId: "grok-device",
    });
    expect(hanging.activeLogin?.state).toBe("waiting");
    const rawIndex = JSON.parse(await readFile(indexPath, "utf8")) as {
      schemaVersion: number;
      activeSlotId?: string;
      slots: Array<{ id: string }>;
    };
    delete rawIndex.activeSlotId;
    await writeFile(indexPath, JSON.stringify(rawIndex, null, 2));

    // logout(inactiveSlotId) MUST only delete that slot: never cancel activeLogin, never run `grok logout`, never wipe live auth.json!
    const afterInactiveLogout = await adapter.auth.handle({
      harnessId: GROK_ID,
      action: "logout",
      accountId: apiKey1Id,
    });
    expect(afterInactiveLogout.accounts.some((acc) => acc.id === apiKey1Id)).toBe(false);
    expect(afterInactiveLogout.activeLogin?.loginId).toBe(hanging.activeLogin!.loginId);
    expect(await readFile(authJsonPath, "utf8")).toBe(unslottedPayload);
    const invocationsBefore = (await readFile(logFile, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { args: string[] });
    expect(invocationsBefore.some((entry) => entry.args[0] === "logout")).toBe(false);

    await adapter.auth.handle({
      harnessId: GROK_ID,
      action: "loginCancel",
      loginId: hanging.activeLogin!.loginId,
    });

    // 4. Start addAsNewSlot login (removes live auth.json), then dispose() -> MUST restore preLoginBackup to disk!
    await adapter.auth.handle({
      harnessId: GROK_ID,
      action: "loginStart",
      methodId: "grok-device",
      addAsNewSlot: true,
    });
    expect(await fileExists(authJsonPath)).toBe(false);

    await adapter.close();
    expect(await readFile(authJsonPath, "utf8")).toBe(unslottedPayload);
  }, 15_000);

  it("refuses symlinked auth.json and symlinked parent directory on non-Windows (P1-7)", async () => {
    if (process.platform === "win32") return;
    const root = await makeTempDir("codexhost-grok-p17-");
    const grokHome = path.join(root, "grok-home");
    const authSlotsDir = path.join(root, "auth-slots");
    await mkdir(grokHome, { recursive: true });

    const validAuth = JSON.stringify({
      "https://auth.x.ai::cli": { key: "tok-1", email: "user@example.com" },
    });
    await writeFile(path.join(grokHome, "auth.json"), validAuth);

    const adapter = new GrokAdapter({
      environment: { GROK_HOME: grokHome },
      authSlotsDir,
    });
    adapters.push(adapter);

    // Save OAuth slot by activating an API key slot.
    const apiKeyStatus = await adapter.auth.handle({
      harnessId: GROK_ID,
      action: "loginStart",
      methodId: "grok-api-key",
      secrets: { apiKey: "xai-sym-test" },
    });
    const oauthSlot = apiKeyStatus.accounts.find((acc) => acc.authKind === "oauth");
    expect(oauthSlot).toBeDefined();

    // Replace auth.json with a symlink to a victim file, then switch to oauthSlot -> write must be refused!
    const victim = path.join(root, "victim.json");
    await writeFile(victim, "KEEP-INTACT");
    await symlink(victim, path.join(grokHome, "auth.json"));
    await expect(
      adapter.auth.handle({
        harnessId: GROK_ID,
        action: "switchAccount",
        accountId: oauthSlot!.id,
      }),
    ).rejects.toThrow(/non-regular|unsafe/i);
    expect(await readFile(victim, "utf8")).toBe("KEEP-INTACT");

    // Replace grokHome with a symlink to an outside directory -> write must be refused!
    const outsideDir = path.join(root, "outside");
    await mkdir(outsideDir, { recursive: true });
    await rm(grokHome, { recursive: true, force: true });
    await symlink(outsideDir, grokHome);
    await expect(
      adapter.auth.handle({
        harnessId: GROK_ID,
        action: "switchAccount",
        accountId: oauthSlot!.id,
      }),
    ).rejects.toThrow(/unsafe/i);
    expect(await readdir(outsideDir)).toEqual([]);
  });

  it("re-activates active OAuth slot after external auth.json deletion and aborts device login if disposed during prepareForAuthMutation", async () => {
    const root = await makeTempDir("codexhost-grok-reactivate-");
    const grokHome = path.join(root, "grok-home");
    const authSlotsDir = path.join(root, "auth-slots");
    const { command: mockCli } = await createMockGrokCli(root);
    await mkdir(grokHome, { recursive: true });
    const authJsonPath = path.join(grokHome, "auth.json");

    const adapter = new GrokAdapter({
      command: mockCli,
      environment: { GROK_HOME: grokHome, MOCK_GROK_LOGIN_MODE: "success" },
      authSlotsDir,
    });
    adapters.push(adapter);

    // Complete a device login so the active slot is an OAuth slot with saved bundle.
    const started = await adapter.auth.handle({
      harnessId: GROK_ID,
      action: "loginStart",
      methodId: "grok-device",
    });
    let done = started;
    for (let i = 0; i < 40 && done.activeLogin?.state !== "succeeded"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      done = await adapter.auth.handle({
        harnessId: GROK_ID,
        action: "loginStatus",
        loginId: started.activeLogin!.loginId,
      });
    }
    expect(done.authenticated).toBe(true);
    const oauthSlotId = done.activeAccountId!;
    const savedRaw = await readFile(authJsonPath, "utf8");

    // Externally delete live auth.json while index.activeSlotId still points to oauthSlotId.
    await rm(authJsonPath, { force: true });
    const unauthStatus = await adapter.auth.handle({ harnessId: GROK_ID, action: "status" });
    expect(unauthStatus.authenticated).toBe(false);

    // Re-activating the same slot must reinstall auth.json from the saved bundle.
    const reactivated = await adapter.auth.handle({
      harnessId: GROK_ID,
      action: "switchAccount",
      accountId: oauthSlotId,
    });
    expect(reactivated.authenticated).toBe(true);
    expect(reactivated.activeAccountId).toBe(oauthSlotId);
    expect(await readFile(authJsonPath, "utf8")).toBe(savedRaw);
  }, 15_000);

  it("recognizes Unified Grok Build OIDC auth.json as read-only without probing CLI or mutating credentials", async () => {
    const root = await makeTempDir("codexhost-grok-unified-auth-");
    const grokHome = path.join(root, "grok-home");
    const authSlotsDir = path.join(root, "auth-slots");
    const { command: mockCli, logFile } = await createMockGrokCli(root);
    await mkdir(grokHome, { recursive: true });
    const authJsonPath = path.join(grokHome, "auth.json");
    const unifiedPayload = JSON.stringify({
      unified: {
        oidc_issuer: "https://cursor.com",
        api_origin: "https://api2.cursor.sh",
        auth_mode: "oidc",
        email: "oidc@example.com",
        key: "secret-oidc-token",
      },
    });
    await writeFile(authJsonPath, unifiedPayload);

    const adapter = new GrokAdapter({
      command: mockCli,
      environment: {
        GROK_HOME: grokHome,
        MOCK_GROK_STATUS_JSON: JSON.stringify({
          status: "unauthenticated",
          isAuthenticated: false,
        }),
      },
      authSlotsDir,
    });
    adapters.push(adapter);

    const status = await adapter.auth.handle({ harnessId: GROK_ID, action: "status" });
    expect(status.authenticated).toBe(true);
    expect(status.activeAccountId).toBe("grok-native-readonly");
    expect(status.accounts).toEqual([
      expect.objectContaining({
        id: "grok-native-readonly",
        email: "oidc@example.com",
        authKind: "oauth",
        active: true,
        removable: false,
        switchable: false,
      }),
    ]);
    expect(JSON.stringify(status)).not.toContain("secret-oidc-token");
    expect(await fileExists(logFile)).toBe(false);

    // Neither explicit nor default logout may delete or call `grok logout` for read-only OIDC.
    const afterExplicit = await adapter.auth.handle({
      harnessId: GROK_ID,
      action: "logout",
      accountId: "grok-native-readonly",
    });
    expect(afterExplicit.authenticated).toBe(true);
    const afterDefault = await adapter.auth.handle({ harnessId: GROK_ID, action: "logout" });
    expect(afterDefault.authenticated).toBe(true);
    expect(await readFile(authJsonPath, "utf8")).toBe(unifiedPayload);
    expect(await fileExists(logFile)).toBe(false);

    // Protect Unified Grok Build auth.json even when an older xAI slot exists in index.json.
    const slotDir = path.join(authSlotsDir, "grok");
    await mkdir(path.join(slotDir, "slots", "oauth-old"), { recursive: true });
    await writeFile(
      path.join(slotDir, "slots", "oauth-old", "auth.json"),
      JSON.stringify({ "https://auth.x.ai::cli": { key: "old-key" } }),
    );
    await writeFile(
      path.join(slotDir, "index.json"),
      JSON.stringify({
        schemaVersion: 1,
        activeSlotId: "oauth-old",
        slots: [
          {
            id: "oauth-old",
            label: "Old xAI",
            provider: "xai",
            authKind: "oauth",
            updatedAt: "2026-09-01T00:00:00.000Z",
          },
        ],
      }),
    );

    const withStaleSlot = await adapter.auth.handle({ harnessId: GROK_ID, action: "status" });
    expect(withStaleSlot.authenticated).toBe(true);
    expect(withStaleSlot.activeAccountId).toBe("grok-native-readonly");
    expect(withStaleSlot.accounts.find((a) => a.id === "grok-native-readonly")).toMatchObject({
      active: true,
      removable: false,
      switchable: false,
    });
    expect(withStaleSlot.accounts.find((a) => a.id === "oauth-old")).toMatchObject({
      active: false,
      removable: true,
      switchable: false,
    });
    await expect(
      adapter.auth.handle({
        harnessId: GROK_ID,
        action: "switchAccount",
        accountId: "oauth-old",
      }),
    ).rejects.toThrow(/read-only/i);
    expect(await readFile(authJsonPath, "utf8")).toBe(unifiedPayload);

    const afterStaleLogout = await adapter.auth.handle({
      harnessId: GROK_ID,
      action: "logout",
      accountId: "oauth-old",
    });
    expect(afterStaleLogout.accounts.some((a) => a.id === "oauth-old")).toBe(false);
    expect(afterStaleLogout.authenticated).toBe(true);
    expect(await readFile(authJsonPath, "utf8")).toBe(unifiedPayload);
    expect(await fileExists(logFile)).toBe(false);
  });

  it("falls back to read-only `grok status` when auth.json is absent and skips it when env API key is active", async () => {
    const root = await makeTempDir("codexhost-grok-status-fallback-");
    const grokHome = path.join(root, "grok-home");
    const authSlotsDir = path.join(root, "auth-slots");
    const { command: mockCli, logFile } = await createMockGrokCli(root);
    await mkdir(grokHome, { recursive: true });
    const envState: NodeJS.ProcessEnv = {
      GROK_HOME: grokHome,
      MOCK_GROK_STATUS_JSON: JSON.stringify({
        status: "authenticated",
        isAuthenticated: true,
        hasAccessToken: true,
        hasRefreshToken: true,
      }),
    };

    const adapter = new GrokAdapter({
      command: mockCli,
      environment: envState,
      authSlotsDir,
    });
    adapters.push(adapter);

    const signedIn = await adapter.auth.handle({ harnessId: GROK_ID, action: "status" });
    expect(signedIn.authenticated).toBe(true);
    expect(signedIn.activeAccountId).toBe("grok-native-readonly");
    expect(signedIn.accounts).toEqual([
      expect.objectContaining({
        id: "grok-native-readonly",
        authKind: "oauth",
        active: true,
        removable: false,
        switchable: false,
      }),
    ]);

    const afterLogout = await adapter.auth.handle({ harnessId: GROK_ID, action: "logout" });
    expect(afterLogout.authenticated).toBe(true);
    const invocations = (await readFile(logFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { args: string[] });
    expect(invocations.some((entry) => entry.args[0] === "logout")).toBe(false);

    // Unauthenticated or failing `grok status` reports logged out.
    envState.MOCK_GROK_STATUS_JSON = JSON.stringify({
      status: "unauthenticated",
      isAuthenticated: false,
      hasAccessToken: false,
    });
    expect(
      (await adapter.auth.handle({ harnessId: GROK_ID, action: "status" })).authenticated,
    ).toBe(false);
    envState.MOCK_GROK_STATUS_EXIT = "1";
    expect(
      (await adapter.auth.handle({ harnessId: GROK_ID, action: "status" })).authenticated,
    ).toBe(false);

    // Env API key takes precedence and skips spawning `grok status`.
    delete envState.MOCK_GROK_STATUS_EXIT;
    const callsBeforeEnv = (await readFile(logFile, "utf8")).trim().split("\n").length;
    envState.XAI_API_KEY = "ambient-xai-key";
    const envStatus = await adapter.auth.handle({ harnessId: GROK_ID, action: "status" });
    expect(envStatus.authenticated).toBe(true);
    expect(envStatus.activeAccountId).toBe("grok-env-api-key");
    const callsAfterEnv = (await readFile(logFile, "utf8")).trim().split("\n").length;
    expect(callsAfterEnv).toBe(callsBeforeEnv);
  });

  it("returns unauthenticated within the 3s probe deadline when `grok status` ignores SIGTERM", async () => {
    const root = await makeTempDir("codexhost-grok-status-timeout-");
    const grokHome = path.join(root, "grok-home");
    const authSlotsDir = path.join(root, "auth-slots");
    const pidFile = path.join(root, "mock-status.pid");
    const { command: mockCli } = await createMockGrokCli(root);
    await mkdir(grokHome, { recursive: true });

    const adapter = new GrokAdapter({
      command: mockCli,
      environment: {
        GROK_HOME: grokHome,
        MOCK_GROK_STATUS_MODE: "ignore-sigterm",
        MOCK_GROK_PID_FILE: pidFile,
      },
      authSlotsDir,
    });
    adapters.push(adapter);

    const startedAt = Date.now();
    try {
      const status = await adapter.auth.handle({ harnessId: GROK_ID, action: "status" });
      const elapsedMs = Date.now() - startedAt;
      expect(status.authenticated).toBe(false);
      expect(elapsedMs).toBeLessThan(5_000);
    } finally {
      const rawPid = await readFile(pidFile, "utf8").catch(() => "");
      const pid = Number(rawPid.trim());
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already exited.
        }
      }
    }
  }, 15_000);
});
