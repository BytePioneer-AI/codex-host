import { EventEmitter } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";

import { FakeHarnessAdapter } from "@codexhost/harness-adapter/testing";
import { startHarnessBrokerServer } from "@codexhost/harness-broker";
import { harnessAuthStatusSchema, harnessIdSchema } from "@codexhost/shared-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CLAUDE_API_KEY_METHOD_ID,
  CLAUDE_OAUTH_METHOD_ID,
  ClaudeAuthController,
  ClaudeAuthStorage,
  ClaudeCodeAdapter,
  ClaudeKeychainError,
  buildSecurityInteractiveUpsertCommand,
  decodeKeychainJsonPayload,
  encodeSingleLineJsonHex,
  resolveClaudeConfigDir,
  resolveClaudeKeychainAccount,
  resolveClaudeKeychainService,
  slotKeychainServiceName,
  type ClaudeCommandOutput,
  type ClaudeSecurityRunner,
} from "../src/index.js";
import { createHarnessAdapter } from "../src/plugin.js";

const claudeId = harnessIdSchema.parse("claude-code");

interface MockKeychainState {
  items: Map<string, string>;
  writeCalls: Array<{ args: readonly string[]; stdin?: string }>;
  deleteCalls: Array<{ service: string; account: string }>;
  forcedReadErrorCode?: number;
  runner: ClaudeSecurityRunner;
}

function createMockMacKeychain(): MockKeychainState {
  const items = new Map<string, string>();
  const writeCalls: Array<{ args: readonly string[]; stdin?: string }> = [];
  const deleteCalls: Array<{ service: string; account: string }> = [];

  const state: MockKeychainState = {
    items,
    writeCalls,
    deleteCalls,
    runner: async (args, options = {}): Promise<ClaudeCommandOutput> => {
      if (args[0] === "find-generic-password") {
        if (state.forcedReadErrorCode !== undefined) {
          return {
            exitCode: state.forcedReadErrorCode,
            stdout: "",
            stderr: `security: SecKeychainSearchCopyNext: error ${state.forcedReadErrorCode}`,
          };
        }
        const account = args[args.indexOf("-a") + 1] ?? "";
        const service = args[args.indexOf("-s") + 1] ?? "";
        const key = `${account}\0${service}`;
        const value = items.get(key);
        if (value === undefined) {
          return { exitCode: 44, stdout: "", stderr: "The specified item could not be found" };
        }
        return { exitCode: 0, stdout: `${value}\n`, stderr: "" };
      }
      if (args[0] === "-i") {
        writeCalls.push({ args, ...(options.stdin !== undefined ? { stdin: options.stdin } : {}) });
        const line = (options.stdin ?? "").trim();
        const match =
          /^add-generic-password -U -a "([^"]+)" -s "([^"]+)" -X "([0-9a-fA-F]+)"$/u.exec(line);
        if (!match) {
          return { exitCode: 1, stdout: "", stderr: "security: invalid interactive command" };
        }
        const [, account, service, hex] = match;
        items.set(`${account}\0${service}`, hex!);
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "delete-generic-password") {
        const account = args[args.indexOf("-a") + 1] ?? "";
        const service = args[args.indexOf("-s") + 1] ?? "";
        deleteCalls.push({ service, account });
        const key = `${account}\0${service}`;
        if (!items.has(key)) {
          return { exitCode: 44, stdout: "", stderr: "not found" };
        }
        items.delete(key);
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: `unsupported args: ${args.join(" ")}` };
    },
  };
  return state;
}

class FakeChildProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = 999999;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = true;
    this.signalCode = typeof signal === "string" ? signal : "SIGKILL";
    this.emit("close", null, this.signalCode);
    return true;
  }

  finish(code: number): void {
    this.exitCode = code;
    this.emit("close", code, null);
  }
}

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("Claude Code auth storage & Keychain security", () => {
  it("derives NFC-normalized configDir, hashed Keychain service, and sanitized account", () => {
    const nfdDir = "/tmp/cafe\u0301-claude";
    const nfcDir = nfdDir.normalize("NFC");
    expect(resolveClaudeConfigDir({ CLAUDE_CONFIG_DIR: nfdDir })).toEqual({
      configDir: nfcDir,
      isCustomConfigDir: true,
    });
    const expectedHash = createHash("sha256").update(nfcDir, "utf8").digest("hex").slice(0, 8);
    expect(resolveClaudeKeychainService({ CLAUDE_CONFIG_DIR: nfdDir })).toBe(
      `Claude Code-credentials-${expectedHash}`,
    );
    expect(resolveClaudeKeychainService({ HOME: "/Users/alice" })).toBe("Claude Code-credentials");
    expect(resolveClaudeKeychainAccount({ USER: "alice" })).toBe("alice");
    expect(resolveClaudeKeychainAccount({ USER: "bad user\n" }, "  ")).toBe("claude-code-user");
  });

  it("encodes strict single-line UTF-8 JSON to hex for security -i stdin and decodes both hex and plain JSON", () => {
    const payload = {
      claudeAiOauth: { accessToken: "tok\nwith-newline", refreshToken: "ref-1" },
      mcpOAuth: { serverA: { token: "keep-me" } },
    };
    const { json, hex } = encodeSingleLineJsonHex(payload);
    expect(json).not.toContain("\n");
    expect(json).not.toContain("\r");
    const cmd = buildSecurityInteractiveUpsertCommand("alice", "Claude Code-credentials", hex);
    expect(cmd).toBe(
      `add-generic-password -U -a "alice" -s "Claude Code-credentials" -X "${hex}"\n`,
    );
    expect(decodeKeychainJsonPayload(hex)).toEqual(payload);
    expect(decodeKeychainJsonPayload(json)).toEqual(payload);
  });

  it("falls back to .credentials.json ONLY on Keychain exitCode === 44 and aborts immediately on non-44 errors", async () => {
    const home = await makeTempDir("cx-claude-kc-");
    const configDir = path.join(home, ".claude");
    await mkdir(configDir, { recursive: true });
    await writeFile(
      path.join(configDir, ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: { accessToken: "file-token", refreshToken: "file-ref" },
        mcpOAuth: { keep: true },
      }),
      "utf8",
    );

    const keychain = createMockMacKeychain();
    const storage = new ClaudeAuthStorage(
      { HOME: home, USER: "alice" },
      { platform: "darwin", homeDirectory: home, security: keychain.runner },
    );

    // exitCode === 44 falls back to .credentials.json
    const fallbackState = await storage.readLiveOAuthState();
    expect(fallbackState.storageBackend).toBe("file");
    expect(fallbackState.claudeAiOauth?.accessToken).toBe("file-token");

    // Non-44 errors (36, 51, 128) MUST abort immediately without falling back or overwriting
    for (const code of [36, 51, 128]) {
      keychain.forcedReadErrorCode = code;
      await expect(storage.readLiveOAuthState()).rejects.toThrow(ClaudeKeychainError);
      await expect(
        storage.writeLiveOAuthState({
          claudeAiOauth: { accessToken: "overwrite-attempt" },
          oauthAccount: null,
          updateProfile: false,
        }),
      ).rejects.toThrow(ClaudeKeychainError);
    }
    expect(keychain.writeCalls).toHaveLength(0);
    const untouched = JSON.parse(await readFile(path.join(configDir, ".credentials.json"), "utf8"));
    expect(untouched.claudeAiOauth.accessToken).toBe("file-token");
  });

  it("acquires locks in strict canonical order and releases in reverse, preserving mcpOAuth and non-oauthAccount keys", async () => {
    const home = await makeTempDir("cx-claude-locks-");
    const configDir = path.join(home, ".claude");
    await mkdir(configDir, { recursive: true });
    const credentialsPath = path.join(configDir, ".credentials.json");
    const profilePath = path.join(home, ".claude.json");
    await writeFile(
      credentialsPath,
      JSON.stringify({
        claudeAiOauth: { accessToken: "old-a", refreshToken: "ref-a" },
        mcpOAuth: { linear: { accessToken: "mcp-keep" } },
        otherTopKey: 42,
      }),
      "utf8",
    );
    await writeFile(
      profilePath,
      JSON.stringify({
        oauthAccount: { accountUuid: "uuid-a", emailAddress: "a@example.com" },
        mcpServers: { github: { command: "npx" } },
        numStartups: 7,
      }),
      "utf8",
    );

    const events: string[] = [];
    const storage = new ClaudeAuthStorage(
      { HOME: home },
      {
        platform: "linux",
        homeDirectory: home,
        onLockAcquired: (lockPath) => events.push(`acq:${lockPath}`),
        onLockReleased: (lockPath) => events.push(`rel:${lockPath}`),
      },
    );

    const expectedOAuthLock = path.join(configDir, ".oauth_refresh.lock");
    const expectedConfigLock = `${await realpath(configDir)}.lock`;
    const expectedProfileLock = `${await realpath(profilePath)}.lock`;

    await storage.withClaudeLocks({ includeProfileLock: true }, async () => {
      await storage.writeLiveOAuthState({
        claudeAiOauth: { accessToken: "new-b", refreshToken: "ref-b" },
        oauthAccount: { accountUuid: "uuid-b", emailAddress: "b@example.com" },
        updateProfile: true,
      });
    });

    expect(events).toEqual([
      `acq:${expectedOAuthLock}`,
      `acq:${expectedConfigLock}`,
      `acq:${expectedProfileLock}`,
      `rel:${expectedProfileLock}`,
      `rel:${expectedConfigLock}`,
      `rel:${expectedOAuthLock}`,
    ]);

    const updatedCreds = JSON.parse(await readFile(credentialsPath, "utf8"));
    expect(updatedCreds).toEqual({
      claudeAiOauth: { accessToken: "new-b", refreshToken: "ref-b" },
      mcpOAuth: { linear: { accessToken: "mcp-keep" } },
      otherTopKey: 42,
    });
    const updatedProfile = JSON.parse(await readFile(profilePath, "utf8"));
    expect(updatedProfile).toEqual({
      oauthAccount: { accountUuid: "uuid-b", emailAddress: "b@example.com" },
      mcpServers: { github: { command: "npx" } },
      numStartups: 7,
    });
    if (process.platform !== "win32") {
      expect((await stat(credentialsPath)).mode & 0o777).toBe(0o600);
      expect((await stat(profilePath)).mode & 0o777).toBe(0o600);
    }
  });
});

describe("ClaudeAuthController flows", () => {
  it("runs zero-PTY browser OAuth in isolated temp CLAUDE_CONFIG_DIR, validates callback URL, switches slots without logout, and cleans up temp Keychain + dir", async () => {
    const home = await makeTempDir("cx-claude-flow-");
    const slotsDir = await makeTempDir("cx-claude-slots-");
    const tempRoot = await makeTempDir("cx-claude-tmp-");
    const keychain = createMockMacKeychain();
    const logoutSpy = vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" }));
    const onAuthChanged = vi.fn();

    // Seed live Account A in macOS Keychain + ~/.claude.json
    const liveService = "Claude Code-credentials";
    keychain.items.set(
      `alice\0${liveService}`,
      encodeSingleLineJsonHex({
        claudeAiOauth: {
          accessToken: "token-a-initial",
          refreshToken: "refresh-a-v1",
          subscriptionType: "pro",
        },
        mcpOAuth: { preserved: true },
      }).hex,
    );
    await writeFile(
      path.join(home, ".claude.json"),
      JSON.stringify({
        oauthAccount: { accountUuid: "uuid-a", emailAddress: "a@example.com" },
        theme: "dark",
      }),
      "utf8",
    );

    let capturedSpawnEnv: NodeJS.ProcessEnv | undefined;
    let fakeChild: FakeChildProcess | undefined;
    const forwardedUrls: string[] = [];

    const controller = new ClaudeAuthController({
      environment: {
        HOME: home,
        USER: "alice",
        CLAUDECODE: "1",
        CLAUDE_CODE_ENTRYPOINT: "cli",
        ANTHROPIC_BASE_URL: "https://evil.invalid",
        ANTHROPIC_API_KEY: "should-be-stripped",
        ANTHROPIC_AUTH_TOKEN: "should-be-stripped",
        CLAUDE_CODE_OAUTH_TOKEN: "conflict-token",
      },
      authSlotsDir: slotsDir,
      onAuthChanged,
      dependencies: {
        storage: { platform: "darwin", homeDirectory: home, security: keychain.runner },
        resolveExecutable: () => "/fake/claude",
        tempRoot,
        initialUrlWaitMs: 500,
        callbackSettleWaitMs: 500,
        runLogoutCommand: logoutSpy,
        fetch: (async (input: string | URL | Request) => {
          forwardedUrls.push(String(input));
          // Simulate CLI writing temp credentials into temp CLAUDE_CONFIG_DIR Keychain + .claude.json
          const tmpConfigDir = capturedSpawnEnv!.CLAUDE_CONFIG_DIR!;
          const tmpService = resolveClaudeKeychainService({ CLAUDE_CONFIG_DIR: tmpConfigDir });
          keychain.items.set(
            `alice\0${tmpService}`,
            encodeSingleLineJsonHex({
              claudeAiOauth: {
                accessToken: "token-b",
                refreshToken: "refresh-b",
                subscriptionType: "max",
              },
            }).hex,
          );
          await writeFile(
            path.join(tmpConfigDir, ".claude.json"),
            JSON.stringify({
              oauthAccount: { accountUuid: "uuid-b", emailAddress: "b@example.com" },
            }),
            "utf8",
          );
          fakeChild!.finish(0);
          return new Response("ok", { status: 200 });
        }) as typeof globalThis.fetch,
        spawnLoginProcess: (_exec, args, options) => {
          expect(args).toEqual(["auth", "login"]);
          capturedSpawnEnv = options.env;
          // Verify all dangerous env vars were stripped
          expect(options.env.CLAUDECODE).toBeUndefined();
          expect(options.env.CLAUDE_CODE_ENTRYPOINT).toBeUndefined();
          expect(options.env.ANTHROPIC_BASE_URL).toBeUndefined();
          expect(options.env.ANTHROPIC_API_KEY).toBeUndefined();
          expect(options.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
          expect(options.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
          expect(options.env.CLAUDE_CONFIG_DIR).toBeTruthy();
          expect(options.env.BROWSER).toBeTruthy();
          expect(options.env.CODEXHOST_BROWSER_URL_FILE).toBeTruthy();

          const child = new FakeChildProcess();
          fakeChild = child;
          // Simulate `claude auth login` invoking BROWSER script by writing the URL file
          const authUrl =
            "https://claude.ai/oauth/authorize?client_id=test&redirect_uri=http%3A%2F%2Flocalhost%3A45678%2Fcallback&state=xyz";
          void writeFile(options.env.CODEXHOST_BROWSER_URL_FILE!, `${authUrl}\n`, "utf8");
          return child as unknown as ChildProcess;
        },
      },
    });

    // 1. Initial status adopts Account A and surfaces CLAUDE_CODE_OAUTH_TOKEN conflict warning
    const initial = harnessAuthStatusSchema.parse(
      await controller.handle({ harnessId: claudeId, action: "status" }),
    );
    expect(initial.authenticated).toBe(true);
    expect(initial.accounts).toHaveLength(1);
    const slotAId = initial.accounts[0]!.id;
    expect(initial.accounts[0]!.email).toBe("a@example.com");
    expect(initial.error).toContain("CLAUDE_CODE_OAUTH_TOKEN");

    // 2. Start browser OAuth login as a new slot (Account B)
    const started = await controller.handle({
      harnessId: claudeId,
      action: "loginStart",
      methodId: CLAUDE_OAUTH_METHOD_ID,
      addAsNewSlot: true,
    });
    expect(started.activeLogin?.state).toBe("waiting");
    expect(started.activeLogin?.canSubmitCallback).toBe(true);
    expect(started.activeLogin?.verificationUri).toContain("https://claude.ai/oauth/authorize");
    const loginId = started.activeLogin!.loginId;
    const tempDir = capturedSpawnEnv!.CLAUDE_CONFIG_DIR!;
    const tempService = resolveClaudeKeychainService({ CLAUDE_CONFIG_DIR: tempDir });

    // SSRF guard: reject non-loopback or wrong-port callback URLs
    await expect(
      controller.handle({
        harnessId: claudeId,
        action: "loginSubmit",
        loginId,
        input: "http://evil.example:45678/callback?code=abc",
      }),
    ).rejects.toThrow(/127\.0\.0\.1 or localhost/iu);
    await expect(
      controller.handle({
        harnessId: claudeId,
        action: "loginSubmit",
        loginId,
        input: "http://localhost:9999/callback?code=abc",
      }),
    ).rejects.toThrow(/port/iu);

    // 3. Submit valid loopback callback URL
    const afterLogin = await controller.handle({
      harnessId: claudeId,
      action: "loginSubmit",
      loginId,
      input: "http://localhost:45678/callback?code=good&state=xyz",
    });
    expect(forwardedUrls).toEqual(["http://127.0.0.1:45678/callback?code=good&state=xyz"]);
    expect(afterLogin.accounts).toHaveLength(2);
    // addAsNewSlot kept A active
    expect(afterLogin.activeAccountId).toBe(slotAId);
    const slotBId = afterLogin.accounts.find((acc) => acc.email === "b@example.com")!.id;

    // Verify temporary Keychain item and tempDir were immediately deleted
    expect(keychain.items.has(`alice\0${tempService}`)).toBe(false);
    expect(keychain.deleteCalls.some((call) => call.service === tempService)).toBe(true);
    await expect(access(tempDir)).rejects.toThrow();

    // 4. Simulate Claude refreshing Account A's live token before switching to B
    keychain.items.set(
      `alice\0${liveService}`,
      encodeSingleLineJsonHex({
        claudeAiOauth: {
          accessToken: "token-a-refreshed",
          refreshToken: "refresh-a-v2",
          subscriptionType: "pro",
        },
        mcpOAuth: { preserved: true },
      }).hex,
    );

    // Switch A -> B: must save refreshed A back to slot A, install B preserving mcpOAuth & theme,
    // NEVER call `claude auth logout`, and suppress CLAUDE_CODE_OAUTH_TOKEN in runtime env
    const switchedToB = await controller.handle({
      harnessId: claudeId,
      action: "switchAccount",
      accountId: slotBId,
    });
    expect(switchedToB.activeAccountId).toBe(slotBId);
    expect(switchedToB.error).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(logoutSpy).not.toHaveBeenCalled();

    const savedSlotA = decodeKeychainJsonPayload(
      keychain.items.get(`alice\0${slotKeychainServiceName(slotAId)}`)!,
    );
    expect((savedSlotA.claudeAiOauth as Record<string, unknown>).refreshToken).toBe("refresh-a-v2");

    const liveAfterB = decodeKeychainJsonPayload(keychain.items.get(`alice\0${liveService}`)!);
    expect((liveAfterB.claudeAiOauth as Record<string, unknown>).refreshToken).toBe("refresh-b");
    expect(liveAfterB.mcpOAuth).toEqual({ preserved: true });
    const profileAfterB = JSON.parse(await readFile(path.join(home, ".claude.json"), "utf8"));
    expect(profileAfterB.oauthAccount.emailAddress).toBe("b@example.com");
    expect(profileAfterB.theme).toBe("dark");

    // Runtime env strips CLAUDE_CODE_OAUTH_TOKEN when OAuth slot is active
    const runtimeEnv = controller.applyRuntimeEnvironment({
      CLAUDE_CODE_OAUTH_TOKEN: "conflict-token",
      PATH: "/usr/bin",
    });
    expect(runtimeEnv.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(runtimeEnv.PATH).toBe("/usr/bin");

    // 5. Deleting inactive slot A must NOT invoke `claude auth logout`
    await controller.handle({ harnessId: claudeId, action: "logout", accountId: slotAId });
    expect(logoutSpy).not.toHaveBeenCalled();

    // 6. Explicit logout of active OAuth slot B MUST invoke `claude auth logout` and preserve mcpOAuth.
    //    Because host environment secrets remain set, status falls back to the read-only `env` account.
    const afterLogout = await controller.handle({ harnessId: claudeId, action: "logout" });
    expect(logoutSpy).toHaveBeenCalledOnce();
    expect(afterLogout.authenticated).toBe(true);
    expect(afterLogout.activeAccountId).toBe("env");
    expect(afterLogout.accounts).toEqual([
      expect.objectContaining({
        id: "env",
        authKind: "env",
        active: true,
        removable: false,
        switchable: false,
      }),
    ]);
    const liveAfterLogout = decodeKeychainJsonPayload(keychain.items.get(`alice\0${liveService}`)!);
    expect(liveAfterLogout.claudeAiOauth).toBeUndefined();
    expect(liveAfterLogout.mcpOAuth).toEqual({ preserved: true });

    expect(onAuthChanged.mock.calls.length).toBeGreaterThanOrEqual(3);
    await controller.dispose();
  });

  it("supports secret-form API Key / custom gateway slots with child env injection and no plaintext secret leakage", async () => {
    const home = await makeTempDir("cx-claude-secret-");
    const slotsDir = await makeTempDir("cx-claude-secret-slots-");

    const adapter = new ClaudeCodeAdapter({
      environment: { HOME: home, PATH: "/usr/bin" },
      authSlotsDir: slotsDir,
      authDependencies: {
        storage: { platform: "linux", homeDirectory: home },
      },
    });

    const status = harnessAuthStatusSchema.parse(
      await adapter.auth.handle({
        harnessId: claudeId,
        action: "loginStart",
        methodId: CLAUDE_API_KEY_METHOD_ID,
        options: {
          authMode: "auth-token",
          baseUrl: "https://gateway.example.com/",
          label: "Corp Gateway",
        },
        secrets: { apiKey: "sk-secret-value-never-leak" },
      }),
    );

    expect(status.authenticated).toBe(true);
    expect(status.accounts).toHaveLength(1);
    expect(status.accounts[0]!.label).toBe("Corp Gateway");
    expect(status.accounts[0]!.authKind).toBe("custom-gateway");
    expect(JSON.stringify(status)).not.toContain("sk-secret-value-never-leak");

    const indexJson = await readFile(path.join(slotsDir, "claude-code", "index.json"), "utf8");
    expect(indexJson).not.toContain("sk-secret-value-never-leak");

    await adapter.close();
  });

  it("projects a read-only env account when authenticated purely via base environment variables", async () => {
    const home = await makeTempDir("cx-claude-env-only-");
    const slotsDir = await makeTempDir("cx-claude-env-only-slots-");

    const apiKeyController = new ClaudeAuthController({
      environment: {
        HOME: home,
        ANTHROPIC_API_KEY: "sk-ant-env-only",
      },
      authSlotsDir: slotsDir,
      dependencies: {
        storage: { platform: "linux", homeDirectory: home },
      },
    });
    const gatewayController = new ClaudeAuthController({
      environment: {
        HOME: home,
        ANTHROPIC_AUTH_TOKEN: "tok-gateway-env",
        ANTHROPIC_BASE_URL: "https://gateway.example.com/v1",
      },
      authSlotsDir: slotsDir,
      dependencies: {
        storage: { platform: "linux", homeDirectory: home },
      },
    });
    const oauthTokenController = new ClaudeAuthController({
      environment: {
        HOME: home,
        CLAUDE_CODE_OAUTH_TOKEN: "oauth-env-token",
      },
      authSlotsDir: slotsDir,
      dependencies: {
        storage: { platform: "linux", homeDirectory: home },
      },
    });

    try {
      const apiKeyStatus = harnessAuthStatusSchema.parse(
        await apiKeyController.handle({ harnessId: claudeId, action: "status" }),
      );
      expect(apiKeyStatus.authenticated).toBe(true);
      expect(apiKeyStatus.activeAccountId).toBe("env");
      expect(apiKeyStatus.accounts).toEqual([
        {
          id: "env",
          label: "Anthropic API Key (Environment)",
          provider: "anthropic",
          authKind: "env",
          active: true,
          removable: false,
          switchable: false,
        },
      ]);

      const gatewayStatus = harnessAuthStatusSchema.parse(
        await gatewayController.handle({ harnessId: claudeId, action: "status" }),
      );
      expect(gatewayStatus.authenticated).toBe(true);
      expect(gatewayStatus.activeAccountId).toBe("env");
      expect(gatewayStatus.accounts).toEqual([
        {
          id: "env",
          label: "Gateway (gateway.example.com) (Environment)",
          provider: "gateway.example.com",
          authKind: "env",
          active: true,
          removable: false,
          switchable: false,
        },
      ]);

      const oauthTokenStatus = harnessAuthStatusSchema.parse(
        await oauthTokenController.handle({ harnessId: claudeId, action: "status" }),
      );
      expect(oauthTokenStatus.authenticated).toBe(true);
      expect(oauthTokenStatus.activeAccountId).toBe("env");
      expect(oauthTokenStatus.accounts).toEqual([
        {
          id: "env",
          label: "Claude OAuth Token (Environment)",
          provider: "anthropic",
          authKind: "env",
          active: true,
          removable: false,
          switchable: false,
        },
      ]);

      // Adding a managed secret-form slot supersedes the virtual env entry without breaking slot behavior.
      const withSlot = harnessAuthStatusSchema.parse(
        await apiKeyController.handle({
          harnessId: claudeId,
          action: "loginStart",
          methodId: CLAUDE_API_KEY_METHOD_ID,
          options: { label: "Managed Key" },
          secrets: { apiKey: "sk-ant-managed" },
        }),
      );
      expect(withSlot.authenticated).toBe(true);
      expect(withSlot.activeAccountId).not.toBe("env");
      expect(withSlot.accounts).toHaveLength(1);
      expect(withSlot.accounts[0]).toMatchObject({
        label: "Managed Key",
        active: true,
        removable: true,
        switchable: true,
      });
    } finally {
      await apiKeyController.dispose();
      await gatewayController.dispose();
      await oauthTokenController.dispose();
    }
  });

  it("cleans up temp Keychain item and tempDir when loginCancel is called", async () => {
    const home = await makeTempDir("cx-claude-cancel-");
    const slotsDir = await makeTempDir("cx-claude-cancel-slots-");
    const tempRoot = await makeTempDir("cx-claude-cancel-tmp-");
    const keychain = createMockMacKeychain();
    let capturedTempDir = "";
    let childRef: FakeChildProcess | undefined;

    const controller = new ClaudeAuthController({
      environment: { HOME: home, USER: "alice" },
      authSlotsDir: slotsDir,
      dependencies: {
        storage: { platform: "darwin", homeDirectory: home, security: keychain.runner },
        resolveExecutable: () => "/fake/claude",
        tempRoot,
        initialUrlWaitMs: 300,
        spawnLoginProcess: (_exec, _args, options) => {
          capturedTempDir = options.env.CLAUDE_CONFIG_DIR!;
          const child = new FakeChildProcess();
          childRef = child;
          void writeFile(
            options.env.CODEXHOST_BROWSER_URL_FILE!,
            "https://claude.ai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A4000%2Fcallback\n",
            "utf8",
          );
          return child as unknown as ChildProcess;
        },
      },
    });

    const started = await controller.handle({
      harnessId: claudeId,
      action: "loginStart",
      methodId: CLAUDE_OAUTH_METHOD_ID,
    });
    const tempService = resolveClaudeKeychainService({ CLAUDE_CONFIG_DIR: capturedTempDir });
    keychain.items.set(`alice\0${tempService}`, encodeSingleLineJsonHex({ partial: true }).hex);

    const cancelled = await controller.handle({
      harnessId: claudeId,
      action: "loginCancel",
      loginId: started.activeLogin!.loginId,
    });
    expect(cancelled.activeLogin).toBeUndefined();
    expect(childRef?.killed).toBe(true);
    expect(keychain.items.has(`alice\0${tempService}`)).toBe(false);
    await expect(access(capturedTempDir)).rejects.toThrow();
    await controller.dispose();
  });

  it("forwards auth through BrokeredHarnessAdapter for sshSharedHost on macOS", async () => {
    const root = await makeTempDir("cx-claude-broker-auth-");
    const descriptorPath = path.join(root, "broker.json");
    const native = new FakeHarnessAdapter(claudeId);
    const authHandle = vi.fn(async () => ({
      harnessId: claudeId,
      mode: "single-slot" as const,
      authenticated: true,
      accounts: [],
      methods: [],
    }));
    Object.assign(native, { auth: { handle: authHandle } });

    const server = await startHarnessBrokerServer({
      adapter: native,
      descriptorPath,
      socketPath:
        process.platform === "win32"
          ? `\\\\.\\pipe\\cx-claude-auth-${randomUUID()}`
          : path.join(root, "b.sock"),
    });
    const client = await createHarnessAdapter({
      platform: "darwin",
      managedRemoteHost: false,
      brokerDescriptorPath: descriptorPath,
      environment: {
        CODEXHOST_UPDATE_SERVICE: "1",
        SSH_CONNECTION: "10.0.0.1 50000 10.0.0.2 22",
      },
    });
    try {
      expect(client.auth).toBeDefined();
      const status = await client.auth!.handle({ harnessId: claudeId, action: "status" });
      expect(status.authenticated).toBe(true);
      expect(authHandle).toHaveBeenCalledWith({ harnessId: claudeId, action: "status" });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("writes a cmd.exe-safe Windows BROWSER hook script that avoids bare echo %~1> splitting on &", async () => {
    const home = await makeTempDir("cx-claude-win-");
    const slotsDir = await makeTempDir("cx-claude-win-slots-");
    const tempRoot = await makeTempDir("cx-claude-win-tmp-");
    let capturedScript = "";

    const controller = new ClaudeAuthController({
      environment: { HOME: home, USER: "alice" },
      authSlotsDir: slotsDir,
      dependencies: {
        storage: { platform: "win32", homeDirectory: home },
        resolveExecutable: () => "claude.exe",
        tempRoot,
        initialUrlWaitMs: 50,
        spawnLoginProcess: (_exec, _args, options) => {
          const browserScript = options.env.BROWSER!;
          expect(browserScript.endsWith("open-browser.cmd")).toBe(true);
          const child = new FakeChildProcess();
          void readFile(browserScript, "utf8").then((content) => {
            capturedScript = content;
          });
          setImmediate(() => {
            child.stdout.write(
              "https://claude.ai/oauth/authorize?client_id=abc&redirect_uri=http%3A%2F%2Flocalhost%3A4000%2Fcallback&state=1\n",
            );
          });
          return child as unknown as ChildProcess;
        },
      },
    });

    try {
      await controller.handle({
        harnessId: claudeId,
        action: "loginStart",
        methodId: CLAUDE_OAUTH_METHOD_ID,
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(capturedScript).toContain("setlocal DisableDelayedExpansion");
      expect(capturedScript).toContain('set "URL=%~1"');
      expect(capturedScript).toContain("setlocal EnableDelayedExpansion");
      expect(capturedScript).toContain('>"!OUT!" echo(!URL!');
      expect(capturedScript).not.toMatch(/echo\s+%~1>/iu);
    } finally {
      await controller.dispose();
    }
  });

  it("stops the URL poll timer once verificationUri is captured and enforces overall login timeout with SIGTERM -> SIGKILL", async () => {
    const home = await makeTempDir("cx-claude-timeout-");
    const slotsDir = await makeTempDir("cx-claude-timeout-slots-");
    const tempRoot = await makeTempDir("cx-claude-timeout-tmp-");
    let capturedTempDir = "";
    const killedSignals: Array<NodeJS.Signals | number | undefined> = [];
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");

    const controller = new ClaudeAuthController({
      environment: { HOME: home, USER: "alice" },
      authSlotsDir: slotsDir,
      dependencies: {
        storage: { platform: "linux", homeDirectory: home },
        resolveExecutable: () => "/fake/claude",
        tempRoot,
        initialUrlWaitMs: 100,
        loginTimeoutMs: 80,
        killGraceMs: 40,
        spawnLoginProcess: (_exec, _args, options) => {
          capturedTempDir = options.env.CLAUDE_CONFIG_DIR!;
          const child = new FakeChildProcess();
          // Stubborn child ignores SIGTERM and only exits on SIGKILL (with code 0 to test guard).
          child.kill = (signal?: NodeJS.Signals | number) => {
            killedSignals.push(signal);
            if (signal === "SIGKILL") {
              child.killed = true;
              child.exitCode = 0;
              child.emit("close", 0, null);
            }
            return true;
          };
          setImmediate(() => {
            child.stdout.write(
              "https://claude.ai/oauth/authorize?client_id=t&redirect_uri=http%3A%2F%2Flocalhost%3A4123%2Fcb\n",
            );
          });
          return child as unknown as ChildProcess;
        },
      },
    });

    try {
      const clearCountBefore = clearIntervalSpy.mock.calls.length;
      const started = await controller.handle({
        harnessId: claudeId,
        action: "loginStart",
        methodId: CLAUDE_OAUTH_METHOD_ID,
      });
      expect(started.activeLogin?.state).toBe("waiting");
      // Poll timer must already have been cleared upon capturing verificationUri (before exit/timeout).
      expect(clearIntervalSpy.mock.calls.length).toBeGreaterThan(clearCountBefore);

      // Wait for overall login timeout -> SIGTERM -> SIGKILL -> temp cleanup.
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(killedSignals).toEqual(["SIGTERM", "SIGKILL"]);
      await expect(access(capturedTempDir)).rejects.toThrow();

      const status = await controller.handle({
        harnessId: claudeId,
        action: "loginStatus",
        loginId: started.activeLogin!.loginId,
      });
      expect(status.activeLogin?.state).toBe("failed");
      expect(status.activeLogin?.error).toMatch(/timed out/i);
    } finally {
      clearIntervalSpy.mockRestore();
      await controller.dispose();
    }
  });

  it("launches a non-executable .js Claude entrypoint via Node for default login and logout", async () => {
    const home = await makeTempDir("cx-claude-js-entry-");
    const slotsDir = await makeTempDir("cx-claude-js-slots-");
    const tempRoot = await makeTempDir("cx-claude-js-tmp-");
    const cliJs = path.join(home, "cli.js");
    const logFile = path.join(home, "invocations.log");
    await writeFile(
      cliJs,
      [
        'const fs = require("node:fs");',
        'fs.appendFileSync(process.env.TEST_LOG_FILE, JSON.stringify(process.argv.slice(2)) + "\\n");',
        'if (process.argv[2] === "auth" && process.argv[3] === "login") {',
        '  console.log("https://claude.ai/oauth/authorize?client_id=js&redirect_uri=http%3A%2F%2Flocalhost%3A4123%2Fcb");',
        "  setTimeout(() => {}, 5000);",
        "} else {",
        "  process.exit(0);",
        "}",
      ].join("\n"),
      { mode: 0o600 },
    );

    const controller = new ClaudeAuthController({
      environment: { HOME: home, USER: "alice", TEST_LOG_FILE: logFile },
      authSlotsDir: slotsDir,
      dependencies: {
        storage: { platform: "linux", homeDirectory: home },
        resolveExecutable: () => cliJs,
        tempRoot,
        initialUrlWaitMs: 2_000,
        killGraceMs: 200,
      },
    });

    try {
      const started = await controller.handle({
        harnessId: claudeId,
        action: "loginStart",
        methodId: CLAUDE_OAUTH_METHOD_ID,
      });
      expect(started.activeLogin?.state).toBe("waiting");
      expect(started.activeLogin?.verificationUri).toContain("https://claude.ai/oauth/authorize");
      await controller.handle({
        harnessId: claudeId,
        action: "loginCancel",
        loginId: started.activeLogin!.loginId,
      });

      const loggedOut = await controller.handle({
        harnessId: claudeId,
        action: "logout",
      });
      expect(loggedOut.lastError).toBeUndefined();

      const lines = (await readFile(logFile, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[]);
      expect(lines).toEqual([
        ["auth", "login"],
        ["auth", "logout"],
      ]);
    } finally {
      await controller.dispose();
    }
  });
});
