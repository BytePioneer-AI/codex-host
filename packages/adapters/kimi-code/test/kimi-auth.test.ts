import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { harnessAuthStatusSchema, harnessIdSchema } from "@codexhost/shared-contracts";

import { fetchKimiAccount } from "../src/account-identity.js";
import { installLiveKimiOAuthBundle } from "../src/auth.js";
import {
  KimiAdapter,
  extractManagedKimiProviderBlocks,
  mergeManagedKimiProviderConfig,
  parseKimiDeviceLoginOutput,
  stripManagedKimiProviderConfig,
} from "../src/index.js";
import { getKimiCodeHome } from "../src/history.js";
import type { KimiAcpTransportLike } from "../src/kimi-adapter.js";
import { createHarnessAdapter } from "../src/plugin.js";

const KIMI_ID = harnessIdSchema.parse("kimi-code");
const tempDirs: string[] = [];
const adapters: KimiAdapter[] = [];

afterEach(async () => {
  await Promise.allSettled(adapters.splice(0).map((adapter) => adapter.close()));
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createMockKimiCli(dir: string): Promise<string> {
  const scriptPath = path.join(dir, "mock-kimi.mjs");
  await writeFile(
    scriptPath,
    `#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const kimiHome = process.env.KIMI_CODE_HOME;

if (args[0] === "login") {
  const regionIdx = args.indexOf("--region");
  const region = regionIdx >= 0 ? args[regionIdx + 1] : "mainland-cn";
  const mode = process.env.MOCK_KIMI_LOGIN_MODE || "fast";

  process.stderr.write("\\u001b[36mOpening browser for Kimi device login: https://auth.kimi.com/device?region=" + region + "\\u001b[0m\\n");
  process.stderr.write("Please enter code: KIMI-" + (region === "global" ? "GLB2" : "CN01") + "\\n");

  if (mode === "hang") {
    setInterval(() => {}, 10_000);
  } else if (mode === "fail") {
    setTimeout(() => {
      process.stderr.write("Device login denied\\n");
      process.exit(1);
    }, 60);
  } else {
    setTimeout(() => {
      mkdirSync(path.join(kimiHome, "credentials"), { recursive: true });
      if (region === "global") {
        writeFileSync(
          path.join(kimiHome, "credentials", "kimi-code-env-global.json"),
          JSON.stringify({ access_token: "global-token-1", refresh_token: "global-refresh-1" }),
        );
        writeFileSync(path.join(kimiHome, "region.json"), JSON.stringify({ region: "global" }));
      } else {
        writeFileSync(
          path.join(kimiHome, "credentials", "kimi-code.json"),
          JSON.stringify({ access_token: "cn-token-1", refresh_token: "cn-refresh-1" }),
        );
        writeFileSync(path.join(kimiHome, "region"), "mainland-cn\\n");
      }
      const configPath = path.join(kimiHome, "config.toml");
      let existing = "";
      try { existing = readFileSync(configPath, "utf8"); } catch {}
      const managedBlock = [
        '[providers."managed:kimi-code"]',
        'type = "kimi"',
        'base_url = "' + (region === "global" ? "https://api.moonshot.ai/coding/v1" : "https://api.kimi.com/coding/v1") + '"',
        '',
        '[providers."managed:kimi-code".oauth]',
        'storage = "file"',
        'region = "' + region + '"',
      ].join("\\n");
      writeFileSync(configPath, (existing.trimEnd() ? existing.trimEnd() + "\\n\\n" : "") + managedBlock + "\\n");
      process.exit(0);
    }, 80);
  }
} else {
  process.exit(0);
}
`,
    "utf8",
  );
  const launcherPath =
    process.platform === "win32" ? path.join(dir, "kimi.cmd") : path.join(dir, "kimi");
  await writeFile(
    launcherPath,
    process.platform === "win32"
      ? `@"${process.execPath}" "${scriptPath}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`,
  );
  await chmod(launcherPath, 0o755);
  return launcherPath;
}

describe("Kimi Code auth helpers", () => {
  it("normalizes empty KIMI_CODE_HOME consistently across history and account-identity", async () => {
    expect(getKimiCodeHome("/fake/home", { KIMI_CODE_HOME: "   " })).toBe(
      path.join("/fake/home", ".kimi-code"),
    );
    const readAuthFile = vi.fn(async (filePath: string) => {
      expect(filePath).toBe(path.join("/fake/home", ".kimi-code", "credentials", "kimi-code.json"));
      return "{}";
    });
    await fetchKimiAccount({
      environment: { KIMI_CODE_HOME: "   ", HOME: "/fake/home" },
      readAuthFile,
    });
    expect(readAuthFile).toHaveBeenCalledOnce();
  });

  it("parses verification URI and short code from ANSI-colored stderr", () => {
    const parsed = parseKimiDeviceLoginOutput(
      "\u001b[32mOpening browser for Kimi device login: https://auth.kimi.com/device?code=abc\u001b[0m\n" +
        "If it does not open, enter code: ABCD-1234\n",
    );
    expect(parsed).toEqual({
      verificationUri: "https://auth.kimi.com/device?code=abc",
      userCode: "ABCD-1234",
    });
  });

  it('extracts, strips, and merges [providers."managed:kimi-code"] without losing user providers', () => {
    const original = [
      'default_model = "kimi-code/kimi-for-coding"',
      "",
      "[providers.custom]",
      'type = "openai_legacy"',
      'base_url = "https://custom.example/v1"',
      'api_key = "user-custom-key"',
      "",
      '[providers."managed:kimi-code"]',
      'type = "kimi"',
      'base_url = "https://api.kimi.com/coding/v1"',
      "",
      '[providers."managed:kimi-code".oauth]',
      'storage = "file"',
      "",
      "[thinking]",
      "enabled = true",
      "",
    ].join("\n");

    const extracted = extractManagedKimiProviderBlocks(original);
    expect(extracted).toContain('[providers."managed:kimi-code"]');
    expect(extracted).toContain('[providers."managed:kimi-code".oauth]');
    expect(extracted).not.toContain("[providers.custom]");

    const stripped = stripManagedKimiProviderConfig(original);
    expect(stripped).toContain("[providers.custom]");
    expect(stripped).toContain('api_key = "user-custom-key"');
    expect(stripped).toContain("[thinking]");
    expect(stripped).not.toContain("managed:kimi-code");

    const replacement =
      '[providers."managed:kimi-code"]\nbase_url = "https://api.moonshot.ai/coding/v1"\n';
    const merged = mergeManagedKimiProviderConfig(original, replacement);
    expect(merged).toContain("[providers.custom]");
    expect(merged).toContain("https://api.moonshot.ai/coding/v1");
    expect(merged).not.toContain("https://api.kimi.com/coding/v1");
  });
});

describe("KimiAdapter.auth capability", () => {
  it("supports device-code login across regions, save-before-switch, API key mutual exclusion, and ACP logout", async () => {
    const root = await makeTempDir("codexhost-kimi-auth-");
    const kimiHome = path.join(root, "kimi-home");
    const authSlotsDir = path.join(root, "auth-slots");
    const mockCli = await createMockKimiCli(root);
    await mkdir(kimiHome, { recursive: true });

    // Seed user non-managed provider in config.toml.
    await writeFile(
      path.join(kimiHome, "config.toml"),
      ["[providers.user_custom]", 'base_url = "https://my-proxy.example/v1"', ""].join("\n"),
      "utf8",
    );

    const seenTransportEnvs: NodeJS.ProcessEnv[] = [];
    const logoutSpy = vi.fn(async () => undefined);
    let inspectCalls = 0;

    const adapter = new KimiAdapter(
      {
        command: mockCli,
        environment: { KIMI_CODE_HOME: kimiHome, KIMI_CODE_API_KEY: "ambient-env-key" },
        authSlotsDir,
      },
      {
        createTransport: (opts): KimiAcpTransportLike => {
          seenTransportEnvs.push({ ...opts.environment });
          return {
            sessionId: null,
            isClosed: false,
            setActivePromptHandler: () => undefined,
            setSessionEventHandler: () => undefined,
            inspect: async () => {
              inspectCalls += 1;
              return { initialize: { protocolVersion: 1 }, authReady: true };
            },
            openSession: async () => ({ sessionId: "s-1", configOptions: [] }),
            setConfigOption: async () => [],
            prompt: async () => ({ stopReason: "end_turn" }),
            cancel: async () => undefined,
            logout: logoutSpy,
            close: async () => undefined,
          };
        },
      },
    );
    adapters.push(adapter);

    // 1. Login mainland-cn via device code.
    const startCn = await adapter.auth.handle({
      harnessId: KIMI_ID,
      action: "loginStart",
      methodId: "kimi-device",
      options: { region: "mainland-cn" },
    });
    expect(harnessAuthStatusSchema.parse(startCn).activeLogin).toMatchObject({
      methodId: "kimi-device",
      primitive: "device-code",
      verificationUri: "https://auth.kimi.com/device?region=mainland-cn",
      userCode: "KIMI-CN01",
    });
    const cnLoginId = startCn.activeLogin!.loginId;

    const cnDone = await vi.waitFor(async () => {
      const polled = await adapter.auth.handle({
        harnessId: KIMI_ID,
        action: "loginStatus",
        loginId: cnLoginId,
      });
      expect(polled.activeLogin?.state).toBe("succeeded");
      return polled;
    });
    expect(cnDone.authenticated).toBe(true);
    const cnSlotId = cnDone.activeAccountId!;
    expect(cnSlotId).toBeTruthy();

    // Populate inspection cache and verify ambient KIMI_CODE_API_KEY is suppressed for OAuth slot.
    await adapter.inspect({ cwd: root });
    expect(inspectCalls).toBe(1);
    expect(seenTransportEnvs.at(-1)?.KIMI_CODE_API_KEY).toBeUndefined();

    // 2. Add global account as a new slot.
    const startGlobal = await adapter.auth.handle({
      harnessId: KIMI_ID,
      action: "loginStart",
      methodId: "kimi-device",
      options: { region: "global" },
      addAsNewSlot: true,
    });
    const globalLoginId = startGlobal.activeLogin!.loginId;
    const globalDone = await vi.waitFor(async () => {
      const polled = await adapter.auth.handle({
        harnessId: KIMI_ID,
        action: "loginStatus",
        loginId: globalLoginId,
      });
      expect(polled.activeLogin?.state).toBe("succeeded");
      return polled;
    });
    const globalSlotId = globalDone.activeAccountId!;
    expect(globalSlotId).not.toBe(cnSlotId);
    expect(globalDone.accounts).toHaveLength(2);
    expect(await readdir(path.join(kimiHome, "credentials"))).toEqual([
      "kimi-code-env-global.json",
    ]);

    // Simulate rotated refresh token on live global credential before switching.
    await writeFile(
      path.join(kimiHome, "credentials", "kimi-code-env-global.json"),
      JSON.stringify({ access_token: "global-token-2", refresh_token: "global-refresh-rotated" }),
      "utf8",
    );

    // 3. Switch back to mainland-cn slot (save-before-switch!).
    const switchedCn = await adapter.auth.handle({
      harnessId: KIMI_ID,
      action: "switchAccount",
      accountId: cnSlotId,
    });
    expect(switchedCn.activeAccountId).toBe(cnSlotId);
    expect(await readdir(path.join(kimiHome, "credentials"))).toEqual(["kimi-code.json"]);
    const cnConfig = await readFile(path.join(kimiHome, "config.toml"), "utf8");
    expect(cnConfig).toContain("[providers.user_custom]");
    expect(cnConfig).toContain("https://api.kimi.com/coding/v1");

    // Inspection cache must have been invalidated on switch.
    await adapter.inspect({ cwd: root });
    expect(inspectCalls).toBe(2);

    // Switch back to global slot and verify rotated refresh token was preserved.
    await adapter.auth.handle({
      harnessId: KIMI_ID,
      action: "switchAccount",
      accountId: globalSlotId,
    });
    const globalCreds = JSON.parse(
      await readFile(path.join(kimiHome, "credentials", "kimi-code-env-global.json"), "utf8"),
    );
    expect(globalCreds.refresh_token).toBe("global-refresh-rotated");

    // 4. Add API Key slot -> must snapshot & clear live OAuth files, inject KIMI_CODE_API_KEY, never leak secret.
    const apiKeyStatus = await adapter.auth.handle({
      harnessId: KIMI_ID,
      action: "loginStart",
      methodId: "kimi-api-key",
      secrets: { apiKey: "sk-kimi-secret-value-999" },
      options: { region: "mainland-cn", label: "Work Key" },
      addAsNewSlot: true,
    });
    expect(JSON.stringify(apiKeyStatus)).not.toContain("sk-kimi-secret-value-999");
    expect(apiKeyStatus.authenticated).toBe(true);
    const apiKeySlotId = apiKeyStatus.activeAccountId!;
    expect(await readdir(path.join(kimiHome, "credentials"))).toEqual([]);
    const configDuringApiKey = await readFile(path.join(kimiHome, "config.toml"), "utf8");
    expect(configDuringApiKey).toContain("[providers.user_custom]");
    expect(configDuringApiKey).not.toContain("managed:kimi-code");

    await adapter.inspect({ cwd: root });
    expect(seenTransportEnvs.at(-1)?.KIMI_CODE_API_KEY).toBe("sk-kimi-secret-value-999");

    // Switch back to CN OAuth slot -> restores OAuth files and suppresses API key.
    await adapter.auth.handle({
      harnessId: KIMI_ID,
      action: "switchAccount",
      accountId: cnSlotId,
    });
    await adapter.inspect({ cwd: root });
    expect(seenTransportEnvs.at(-1)?.KIMI_CODE_API_KEY).toBeUndefined();
    expect(await readdir(path.join(kimiHome, "credentials"))).toEqual(["kimi-code.json"]);

    // 5. Open an idle session, then logout -> closes idle session, runs ACP logout, clears live files & caches.
    const opened = await adapter.open({ kind: "create", cwd: root });
    expect(opened.ok).toBe(true);
    const logoutStatus = await adapter.auth.handle({
      harnessId: KIMI_ID,
      action: "logout",
    });
    expect(logoutSpy).toHaveBeenCalledOnce();
    expect(await readdir(path.join(kimiHome, "credentials"))).toEqual([]);
    const afterLogoutConfig = await readFile(path.join(kimiHome, "config.toml"), "utf8");
    expect(afterLogoutConfig).toContain("[providers.user_custom]");
    expect(afterLogoutConfig).not.toContain("managed:kimi-code");
    expect(logoutStatus.accounts.map((a) => a.id)).toEqual(
      expect.arrayContaining([globalSlotId, apiKeySlotId]),
    );
    expect(logoutStatus.accounts.map((a) => a.id)).not.toContain(cnSlotId);
  }, 15_000);

  it("cancels an in-progress device login and restores pre-login OAuth files on addAsNewSlot", async () => {
    const root = await makeTempDir("codexhost-kimi-cancel-");
    const kimiHome = path.join(root, "kimi-home");
    const authSlotsDir = path.join(root, "auth-slots");
    const mockCli = await createMockKimiCli(root);
    await mkdir(path.join(kimiHome, "credentials"), { recursive: true });
    await writeFile(
      path.join(kimiHome, "credentials", "kimi-code.json"),
      JSON.stringify({ access_token: "existing-cn", refresh_token: "existing-refresh" }),
    );
    await writeFile(path.join(kimiHome, "region"), "mainland-cn\n");

    const adapter = new KimiAdapter({
      command: mockCli,
      environment: { KIMI_CODE_HOME: kimiHome, MOCK_KIMI_LOGIN_MODE: "hang" },
      authSlotsDir,
    });
    adapters.push(adapter);

    const started = await adapter.auth.handle({
      harnessId: KIMI_ID,
      action: "loginStart",
      methodId: "kimi-device",
      options: { region: "global" },
      addAsNewSlot: true,
    });
    expect(started.activeLogin?.state).toBe("waiting");
    const loginId = started.activeLogin!.loginId;

    const cancelled = await adapter.auth.handle({
      harnessId: KIMI_ID,
      action: "loginCancel",
      loginId,
    });
    expect(cancelled.activeLogin).toBeUndefined();
    // Pre-login OAuth credential file must be restored!
    const restored = JSON.parse(
      await readFile(path.join(kimiHome, "credentials", "kimi-code.json"), "utf8"),
    );
    expect(restored.access_token).toBe("existing-cn");
  }, 15_000);

  it("forwards context.authSlotsDir in plugin createHarnessAdapter", async () => {
    const root = await makeTempDir("codexhost-kimi-plugin-");
    const kimiHome = path.join(root, "kimi-home");
    const authSlotsDir = path.join(root, "auth-slots");
    const adapter = createHarnessAdapter({
      environment: { KIMI_CODE_HOME: kimiHome },
      platform: process.platform,
      managedRemoteHost: false,
      authSlotsDir,
    });
    adapters.push(adapter);
    const status = await adapter.auth.handle({
      harnessId: KIMI_ID,
      action: "loginStart",
      methodId: "kimi-api-key",
      secrets: { apiKey: "sk-plugin-key-123" },
    });
    expect(status.authenticated).toBe(true);
    expect(status.accounts).toHaveLength(1);
    const storedIndex = JSON.parse(
      await readFile(path.join(authSlotsDir, "kimi-code", "index.json"), "utf8"),
    );
    expect(storedIndex.activeSlotId).toBe(status.activeAccountId);
  });

  it("preserves unslotted OAuth before switch/api-key, isolates logout(inactiveSlotId), and restores preLoginBackup on dispose (P0-5)", async () => {
    const root = await makeTempDir("codexhost-kimi-p05-");
    const kimiHome = path.join(root, "kimi-home");
    const authSlotsDir = path.join(root, "auth-slots");
    const mockCli = await createMockKimiCli(root);
    const logoutSpy = vi.fn(async () => undefined);

    const adapter = new KimiAdapter(
      {
        command: mockCli,
        environment: { KIMI_CODE_HOME: kimiHome, MOCK_KIMI_LOGIN_MODE: "hang" },
        authSlotsDir,
      },
      {
        createTransport: (): KimiAcpTransportLike => ({
          sessionId: null,
          isClosed: false,
          setActivePromptHandler: () => undefined,
          setSessionEventHandler: () => undefined,
          inspect: async () => ({ initialize: { protocolVersion: 1 }, authReady: true }),
          openSession: async () => ({ sessionId: "s-1", configOptions: [] }),
          setConfigOption: async () => [],
          prompt: async () => ({ stopReason: "end_turn" }),
          cancel: async () => undefined,
          logout: logoutSpy,
          close: async () => undefined,
        }),
      },
    );
    adapters.push(adapter);

    // 1. Create an API key slot so activeSlot.authKind === "api-key".
    const apiKeySlot = await adapter.auth.handle({
      harnessId: KIMI_ID,
      action: "loginStart",
      methodId: "kimi-api-key",
      secrets: { apiKey: "sk-kimi-active-1" },
    });
    const apiKeySlotId = apiKeySlot.activeAccountId!;

    // 2. Write an unslotted native OAuth credential on disk while API key slot is active.
    await mkdir(path.join(kimiHome, "credentials"), { recursive: true });
    await writeFile(
      path.join(kimiHome, "credentials", "kimi-code.json"),
      JSON.stringify({ access_token: "unslotted-cn-tok", refresh_token: "unslotted-cn-ref" }),
    );
    await writeFile(path.join(kimiHome, "region"), "mainland-cn\n");

    // Adding a second API key slot clears live OAuth files -> MUST preserve unslotted OAuth into a new slot first!
    const apiKey2 = await adapter.auth.handle({
      harnessId: KIMI_ID,
      action: "loginStart",
      methodId: "kimi-api-key",
      secrets: { apiKey: "sk-kimi-active-2" },
      addAsNewSlot: true,
    });
    const preservedOAuth = apiKey2.accounts.find((acc) => acc.authKind === "oauth");
    expect(preservedOAuth).toBeDefined();

    // Switch to preservedOAuth and verify unslotted credentials were saved intact.
    await adapter.auth.handle({
      harnessId: KIMI_ID,
      action: "switchAccount",
      accountId: preservedOAuth!.id,
    });
    const restoredCreds = JSON.parse(
      await readFile(path.join(kimiHome, "credentials", "kimi-code.json"), "utf8"),
    );
    expect(restoredCreds.access_token).toBe("unslotted-cn-tok");

    // 3. Simulate index.activeSlotId === undefined while live native OAuth exists on disk + an active login is running.
    const indexPath = path.join(authSlotsDir, "kimi-code", "index.json");
    const rawIndex = JSON.parse(await readFile(indexPath, "utf8")) as {
      schemaVersion: number;
      activeSlotId?: string;
      slots: Array<{ id: string }>;
    };
    delete rawIndex.activeSlotId;
    await writeFile(indexPath, JSON.stringify(rawIndex, null, 2));

    // Start a hanging device login (without addAsNewSlot so live credentials remain on disk).
    const hanging = await adapter.auth.handle({
      harnessId: KIMI_ID,
      action: "loginStart",
      methodId: "kimi-device",
      options: { region: "global" },
    });
    expect(hanging.activeLogin?.state).toBe("waiting");
    // Reset activeSlotId to undefined to also cover the activeSlotId === undefined branch during logout(inactiveSlotId).
    const rawIndex2 = JSON.parse(await readFile(indexPath, "utf8")) as {
      schemaVersion: number;
      activeSlotId?: string;
      slots: Array<{ id: string }>;
    };
    delete rawIndex2.activeSlotId;
    await writeFile(indexPath, JSON.stringify(rawIndex2, null, 2));

    // logout(inactiveSlotId) MUST only delete that slot: never cancel activeLogin, never run ACP logout, never wipe live files!
    const afterInactiveLogout = await adapter.auth.handle({
      harnessId: KIMI_ID,
      action: "logout",
      accountId: apiKeySlotId,
    });
    expect(afterInactiveLogout.accounts.some((acc) => acc.id === apiKeySlotId)).toBe(false);
    expect(afterInactiveLogout.activeLogin?.loginId).toBe(hanging.activeLogin!.loginId);
    expect(logoutSpy).not.toHaveBeenCalled();
    expect(
      JSON.parse(await readFile(path.join(kimiHome, "credentials", "kimi-code.json"), "utf8"))
        .access_token,
    ).toBe("unslotted-cn-tok");

    await adapter.auth.handle({
      harnessId: KIMI_ID,
      action: "loginCancel",
      loginId: hanging.activeLogin!.loginId,
    });

    // 4. Start addAsNewSlot login (clears live files), then dispose() -> MUST restore preLoginBackup to disk!
    await adapter.auth.handle({
      harnessId: KIMI_ID,
      action: "loginStart",
      methodId: "kimi-device",
      options: { region: "global" },
      addAsNewSlot: true,
    });
    expect(await readdir(path.join(kimiHome, "credentials"))).toEqual([]);

    await adapter.close();
    const afterDispose = JSON.parse(
      await readFile(path.join(kimiHome, "credentials", "kimi-code.json"), "utf8"),
    );
    expect(afterDispose.access_token).toBe("unslotted-cn-tok");
  }, 15_000);

  it("enforces strict single-segment regex in installLiveKimiOAuthBundle and rejects symlinks on write (P1-7)", async () => {
    const root = await makeTempDir("codexhost-kimi-p17-");
    const kimiHome = path.join(root, "kimi-home");
    await mkdir(kimiHome, { recursive: true });

    await installLiveKimiOAuthBundle(kimiHome, {
      "credentials/kimi-code-env-global.json": Buffer.from('{"ok":true}'),
      "credentials/kimi-code-env-../../escaped.json": Buffer.from("EVIL"),
      "credentials/kimi-code-env-sub/nested.json": Buffer.from("EVIL"),
      "credentials/kimi-code-env-..json": Buffer.from("EVIL"),
    });

    expect(await readdir(path.join(kimiHome, "credentials"))).toEqual([
      "kimi-code-env-global.json",
    ]);
    await expect(readFile(path.join(root, "escaped.json"), "utf8")).rejects.toThrow();

    if (process.platform !== "win32") {
      const victim = path.join(root, "victim.json");
      await writeFile(victim, "ORIGINAL");
      const symTarget = path.join(kimiHome, "credentials", "kimi-code.json");
      await symlink(victim, symTarget);
      await expect(
        installLiveKimiOAuthBundle(kimiHome, {
          "credentials/kimi-code.json": Buffer.from("OVERWRITE"),
        }),
      ).resolves.toBeUndefined();
      // clearLiveKimiOAuthFiles unlinks the symlink without following it, then writes a fresh regular file;
      // victim must remain untouched!
      expect(await readFile(victim, "utf8")).toBe("ORIGINAL");

      // Symlinked parent credentials directory must be refused before writing.
      const outsideDir = path.join(root, "outside");
      await mkdir(outsideDir, { recursive: true });
      const symKimiHome = path.join(root, "kimi-home-sym");
      await mkdir(symKimiHome, { recursive: true });
      await symlink(outsideDir, path.join(symKimiHome, "credentials"));
      await expect(
        installLiveKimiOAuthBundle(symKimiHome, {
          "credentials/kimi-code.json": Buffer.from("SHOULD-FAIL"),
        }),
      ).rejects.toThrow(/unsafe/i);
      expect(await readdir(outsideDir)).toEqual([]);
    }
  });

  it("aborts and awaits ALL overlapping inspectAccount() calls before switching accounts, and re-activates externally deleted OAuth slot", async () => {
    const root = await makeTempDir("codexhost-kimi-concurrent-inspect-");
    const kimiHome = path.join(root, "kimi-home");
    const authSlotsDir = path.join(root, "auth-slots");
    const mockCli = await createMockKimiCli(root);
    await mkdir(path.join(kimiHome, "credentials"), { recursive: true });

    const observedSignals: AbortSignal[] = [];
    const settledFlags: boolean[] = [];

    const adapter = new KimiAdapter(
      {
        command: mockCli,
        environment: { KIMI_CODE_HOME: kimiHome, MOCK_KIMI_LOGIN_MODE: "success" },
        authSlotsDir,
      },
      {
        fetchAccount: async ({ signal }) => {
          const index = observedSignals.length;
          if (signal) observedSignals.push(signal);
          settledFlags.push(false);
          await new Promise<void>((resolve) => {
            if (signal?.aborted) {
              settledFlags[index] = true;
              resolve();
              return;
            }
            signal?.addEventListener(
              "abort",
              () => {
                setTimeout(() => {
                  settledFlags[index] = true;
                  resolve();
                }, 15);
              },
              { once: true },
            );
          });
          return null;
        },
      },
    );
    adapters.push(adapter);

    // Complete an OAuth login and add an API-key slot so we can switch between them.
    const started = await adapter.auth.handle({
      harnessId: KIMI_ID,
      action: "loginStart",
      methodId: "kimi-device",
      options: { region: "mainland-cn" },
    });
    let done = started;
    for (let i = 0; i < 40 && done.activeLogin?.state !== "succeeded"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      done = await adapter.auth.handle({
        harnessId: KIMI_ID,
        action: "loginStatus",
        loginId: started.activeLogin!.loginId,
      });
    }
    expect(done.authenticated).toBe(true);
    const oauthSlotId = done.activeAccountId!;
    const credPath = path.join(kimiHome, "credentials", "kimi-code.json");
    const savedCredRaw = await readFile(credPath, "utf8");

    const withApiKey = await adapter.auth.handle({
      harnessId: KIMI_ID,
      action: "loginStart",
      methodId: "kimi-api-key",
      addAsNewSlot: true,
      secrets: { apiKey: "sk-kimi-switch-target" },
    });
    const apiKeySlotId = withApiKey.activeAccountId!;

    // Start TWO overlapping inspectAccount() calls simultaneously.
    const inspect1 = adapter.inspectAccount();
    const inspect2 = adapter.inspectAccount();
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(observedSignals).toHaveLength(2);

    // Switching account must abort and await BOTH overlapping inspectAccount() calls.
    await adapter.auth.handle({
      harnessId: KIMI_ID,
      action: "switchAccount",
      accountId: oauthSlotId,
    });
    expect(observedSignals.every((sig) => sig.aborted)).toBe(true);
    expect(settledFlags).toEqual([true, true]);
    await Promise.all([inspect1, inspect2]);

    // Externally delete live credentials/kimi-code.json while activeSlotId === oauthSlotId.
    await rm(credPath, { force: true });
    const unauth = await adapter.auth.handle({ harnessId: KIMI_ID, action: "status" });
    expect(unauth.authenticated).toBe(false);

    // Re-activating oauthSlotId must reinstall the stored bundle onto disk.
    const reactivated = await adapter.auth.handle({
      harnessId: KIMI_ID,
      action: "switchAccount",
      accountId: oauthSlotId,
    });
    expect(reactivated.authenticated).toBe(true);
    expect(reactivated.activeAccountId).toBe(oauthSlotId);
    expect(await readFile(credPath, "utf8")).toBe(savedCredRaw);

    // Switch back to apiKeySlotId just to verify clean state.
    const back = await adapter.auth.handle({
      harnessId: KIMI_ID,
      action: "switchAccount",
      accountId: apiKeySlotId,
    });
    expect(back.activeAccountId).toBe(apiKeySlotId);
  }, 15_000);
});
