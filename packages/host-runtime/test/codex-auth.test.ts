import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";
import type { JsonObject } from "@codexhost/protocol-core";
import {
  CODEX_STANDBY_AUTH_EXPIRED_SUMMARY,
  HARNESS_AUTH_EXTERNAL_CLIENT_CONFLICT_CODE,
  harnessIdSchema,
} from "@codexhost/shared-contracts";

import {
  CODEX_API_KEY_METHOD_ID,
  CODEX_AUTH_METHODS,
  CODEX_BROWSER_OAUTH_METHOD_ID,
  CODEX_DEVICE_CODE_METHOD_ID,
  CodexAuthController,
  parseCodexAuthBytes,
  readCodexCredentialStoreMode,
  type CodexAuthQuotaSnapshot,
  type CodexAuthScope,
} from "../src/account/codex-auth.js";
import { OfficialRuntimeScope } from "../src/codex-runtime/official-runtime-scope.js";
import { NativeAccountObserver } from "../src/native-account-observer.js";
import type { OwnedOfficialBackend } from "../src/codex-runtime/official-runtime-owner.js";
import type {
  OfficialAppServerConnection,
  OfficialAppServerExit,
} from "../src/official-app-server-connection.js";

const CODEX_ID = harnessIdSchema.parse("codex");
const tempDirs: string[] = [];
const controllers: CodexAuthController[] = [];

afterEach(async () => {
  await Promise.all(controllers.splice(0).map((c) => c.dispose()));
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.signature-part`;
}

function makeChatGptAuthJson(input: {
  email: string;
  sub: string;
  accountId: string;
  plan?: string;
  refreshToken?: string;
  extraField?: string;
}): string {
  const idToken = makeJwt({
    iss: "https://auth.openai.com",
    sub: input.sub,
    email: input.email,
    "https://api.openai.com/auth": {
      chatgpt_account_id: input.accountId,
      chatgpt_plan_type: input.plan ?? "plus",
    },
  });
  const accessToken = makeJwt({
    iss: "https://auth.openai.com",
    sub: input.sub,
    client_id: "app_EMoamEEZ73f0CkXaXp7hrann",
    exp: Math.floor(Date.now() / 1000) + 3600,
    "https://api.openai.com/auth": {
      chatgpt_account_id: input.accountId,
      chatgpt_plan_type: input.plan ?? "plus",
    },
  });
  return `${JSON.stringify(
    {
      auth_mode: "chatgpt",
      OPENAI_API_KEY: null,
      tokens: {
        id_token: idToken,
        access_token: accessToken,
        refresh_token: input.refreshToken ?? `rt-${input.accountId}`,
        account_id: input.accountId,
      },
      last_refresh: "2026-01-01T00:00:00.000Z",
      ...(input.extraField ? { custom_unknown_field: input.extraField } : {}),
    },
    null,
    2,
  )}\n`;
}

interface FakeScopeFixture {
  scope: CodexAuthScope;
  running: boolean;
  activeTurns: Map<string, string>;
  start: ReturnType<typeof vi.fn<() => Promise<void>>>;
  stop: ReturnType<typeof vi.fn<() => Promise<void>>>;
  controlRequest: ReturnType<
    typeof vi.fn<(method: string, params: JsonObject) => Promise<JsonObject>>
  >;
  completeTurn(threadId: string, turnId: string): void;
  setAccountReadResult(account: JsonObject | null): void;
}

function createFakeScope(initialAccount: JsonObject | null = null): FakeScopeFixture {
  let running = true;
  let accountReadResult: JsonObject | null = initialAccount;
  const activeTurns = new Map<string, string>();
  const turnCompletedListeners = new Set<(threadId: string, turn: JsonObject) => void>();

  const completeTurn = (threadId: string, turnId: string): void => {
    activeTurns.delete(threadId);
    for (const listener of turnCompletedListeners) {
      listener(threadId, { id: turnId, status: "interrupted" });
    }
  };

  const start = vi.fn(async () => {
    running = true;
  });
  const stop = vi.fn(async () => {
    running = false;
    activeTurns.clear();
  });
  const controlRequest = vi.fn(async (method: string, params: JsonObject): Promise<JsonObject> => {
    if (method === "account/read") {
      return { result: { account: accountReadResult, requiresOpenaiAuth: true } };
    }
    if (method === "turn/interrupt") {
      const threadId = String(params.threadId);
      const turnId = typeof params.turnId === "string" ? params.turnId : "turn-1";
      queueMicrotask(() => completeTurn(threadId, turnId));
      return { result: {} };
    }
    return { result: {} };
  });

  const scope: CodexAuthScope = {
    get closed() {
      return false;
    },
    owner: {
      get running() {
        return running;
      },
      get activeThreadIds() {
        return [...activeTurns.keys()];
      },
      activeTurnId(threadId: string) {
        return activeTurns.get(threadId);
      },
      controlRequest,
      onTurnCompleted(listener) {
        turnCompletedListeners.add(listener);
        return () => turnCompletedListeners.delete(listener);
      },
    },
    start,
    stop,
  };

  return {
    scope,
    get running() {
      return running;
    },
    set running(value: boolean) {
      running = value;
    },
    activeTurns,
    start,
    stop,
    controlRequest,
    completeTurn,
    setAccountReadResult(account: JsonObject | null) {
      accountReadResult = account;
    },
  };
}

interface FakeLoginProcess {
  connection: OfficialAppServerConnection;
  cwd: string;
  environment: NodeJS.ProcessEnv;
  requests: JsonObject[];
  stopped: boolean;
  emitCompleted(loginId: string, success: boolean, error?: string): void;
}

function createFakeLoginSpawner(
  responder: (
    request: JsonObject,
    proc: { cwd: string; environment: NodeJS.ProcessEnv },
  ) => JsonObject,
): {
  spawn: (input: {
    stockCodexPath: string;
    arguments: string[];
    cwd: string;
    environment: NodeJS.ProcessEnv;
  }) => OfficialAppServerConnection;
  processes: FakeLoginProcess[];
} {
  const processes: FakeLoginProcess[] = [];

  const spawn = (input: {
    stockCodexPath: string;
    arguments: string[];
    cwd: string;
    environment: NodeJS.ProcessEnv;
  }): OfficialAppServerConnection => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const closed = Promise.withResolvers<OfficialAppServerExit>();
    const requests: JsonObject[] = [];
    let buffer = "";

    const proc: FakeLoginProcess = {
      connection: null as unknown as OfficialAppServerConnection,
      cwd: input.cwd,
      environment: input.environment,
      requests,
      stopped: false,
      emitCompleted(loginId: string, success: boolean, error?: string) {
        stdout.write(
          `${JSON.stringify({
            method: "account/login/completed",
            params: { loginId, success, ...(error ? { error } : {}) },
          })}\n`,
        );
      },
    };

    const closeProcess = (): void => {
      if (proc.stopped) return;
      proc.stopped = true;
      stdin.end();
      stdout.end();
      stderr.end();
      closed.resolve({ code: 0, signal: null });
    };

    stdin.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let idx: number;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as JsonObject;
        requests.push(msg);
        if (msg.method === "initialized") continue;
        if (msg.method === "initialize") {
          stdout.write(`${JSON.stringify({ id: msg.id, result: { userAgent: "fake-codex" } })}\n`);
          continue;
        }
        const reply = responder(msg, { cwd: input.cwd, environment: input.environment });
        stdout.write(`${JSON.stringify({ id: msg.id, ...reply })}\n`);
      }
    });

    const connection: OfficialAppServerConnection = {
      stdin,
      stdout,
      stderr,
      closed: closed.promise,
      stopProcess: async () => {
        closeProcess();
        return closed.promise;
      },
      close: closeProcess,
    };
    proc.connection = connection;
    processes.push(proc);
    return connection;
  };

  return { spawn, processes };
}

describe("CodexAuthController", () => {
  it("auto-adopts live auth.json in file mode, preserves unknown fields, and separates same-email workspaces", async () => {
    const root = await makeTempDir("cx-codex-auth-adopt-");
    const codexHome = path.join(root, "codex-home");
    const authSlotsDir = path.join(root, "auth-slots");
    await mkdir(codexHome, { recursive: true });

    const personalRaw = makeChatGptAuthJson({
      email: "alice@example.com",
      sub: "user-alice",
      accountId: "ws-personal",
      plan: "plus",
      extraField: "keep-me-verbatim",
    });
    const teamRaw = makeChatGptAuthJson({
      email: "alice@example.com",
      sub: "user-alice",
      accountId: "ws-team",
      plan: "team",
    });

    await writeFile(path.join(codexHome, "auth.json"), personalRaw, { mode: 0o600 });
    const fakeScope = createFakeScope({
      type: "chatgpt",
      email: "alice@example.com",
      planType: "plus",
    });
    const controller = new CodexAuthController({
      codexHome,
      authSlotsDir,
      scope: fakeScope.scope,
      environment: () => ({}),
      resolveCodexExecutable: () => "/usr/local/bin/codex",
    });
    controllers.push(controller);

    const status1 = await controller.handle({ harnessId: CODEX_ID, action: "status" });
    expect(status1.authenticated).toBe(true);
    expect(status1.accounts).toHaveLength(1);
    const personalSlot = status1.accounts[0]!;
    expect(personalSlot.active).toBe(true);
    expect(personalSlot.email).toBe("alice@example.com");
    expect(personalSlot.plan).toBe("plus");

    // Stored slot file preserves exact UTF-8 bytes including unknown fields.
    const storedPersonal = await readFile(
      path.join(authSlotsDir, "codex", "slots", personalSlot.id, "auth.json"),
      "utf8",
    );
    expect(storedPersonal).toBe(personalRaw);

    // Same email + sub with a different workspace account_id produces a distinct slot without overwriting.
    await writeFile(path.join(codexHome, "auth.json"), teamRaw, { mode: 0o600 });
    const status2 = await controller.handle({ harnessId: CODEX_ID, action: "status" });
    expect(status2.accounts).toHaveLength(2);
    expect(status2.activeAccountId).not.toBe(personalSlot.id);
    const teamSlot = status2.accounts.find((a) => a.id === status2.activeAccountId)!;
    expect(teamSlot.email).toBe("alice@example.com");
    expect(teamSlot.plan).toBe("team");
    expect(teamSlot.id).not.toBe(personalSlot.id);
  });

  it.each(["keyring", "auto", "ephemeral"])(
    "rejects mutations and marks slots non-switchable when config.toml sets cli_auth_credentials_store = %s",
    async (storeMode) => {
      const root = await makeTempDir(`cx-codex-store-${storeMode}-`);
      const codexHome = path.join(root, "codex-home");
      const authSlotsDir = path.join(root, "auth-slots");
      await mkdir(codexHome, { recursive: true });
      await writeFile(
        path.join(codexHome, "auth.json"),
        makeChatGptAuthJson({ email: "saved@example.com", sub: "u-saved", accountId: "acc-saved" }),
        { mode: 0o600 },
      );

      const fakeScope = createFakeScope({
        type: "chatgpt",
        email: "a@example.com",
        planType: "pro",
      });
      const controller = new CodexAuthController({
        codexHome,
        authSlotsDir,
        scope: fakeScope.scope,
        environment: () => ({}),
        resolveCodexExecutable: () => "/usr/local/bin/codex",
      });
      controllers.push(controller);

      // Seed at least one persisted slot in file mode before switching config.toml to non-file mode.
      const seeded = await controller.handle({ harnessId: CODEX_ID, action: "status" });
      expect(seeded.accounts).toHaveLength(1);

      await writeFile(
        path.join(codexHome, "config.toml"),
        `# comment\ncli_auth_credentials_store = "${storeMode}" # inline comment\n[features]\nplugins = false\n`,
      );
      expect(await readCodexCredentialStoreMode(codexHome)).toBe(storeMode);

      const status = await controller.handle({ harnessId: CODEX_ID, action: "status" });
      expect(status.error).toContain('cli_auth_credentials_store = "file"');
      expect(status.error).toContain(storeMode);
      expect(status.accounts.length).toBeGreaterThanOrEqual(1);
      for (const account of status.accounts) {
        expect(account.switchable).toBe(false);
        expect(account.active).toBe(false);
      }

      await expect(
        controller.handle({ harnessId: CODEX_ID, action: "switchAccount", accountId: "slot-x" }),
      ).rejects.toThrow(/cli_auth_credentials_store = "file"/u);
      await expect(
        controller.handle({
          harnessId: CODEX_ID,
          action: "loginStart",
          methodId: CODEX_API_KEY_METHOD_ID,
          secrets: { apiKey: "sk-test-1234567890" },
        }),
      ).rejects.toThrow(/cli_auth_credentials_store = "file"/u);
      await expect(controller.handle({ harnessId: CODEX_ID, action: "logout" })).rejects.toThrow(
        /cli_auth_credentials_store = "file"/u,
      );
    },
  );

  it("refuses live credential mutations when runtime env override is set without leaking secret value", async () => {
    const root = await makeTempDir("cx-codex-env-guard-");
    const codexHome = path.join(root, "codex-home");
    const authSlotsDir = path.join(root, "auth-slots");
    await mkdir(codexHome, { recursive: true });
    await writeFile(
      path.join(codexHome, "auth.json"),
      makeChatGptAuthJson({ email: "a@example.com", sub: "u1", accountId: "acc-1" }),
    );

    const secretValue = "sk-live-super-secret-env-987654321";
    const fakeScope = createFakeScope();
    const controller = new CodexAuthController({
      codexHome,
      authSlotsDir,
      scope: fakeScope.scope,
      environment: () => ({ OPENAI_API_KEY: secretValue }),
      resolveCodexExecutable: () => "/usr/local/bin/codex",
    });
    controllers.push(controller);

    const status = await controller.handle({ harnessId: CODEX_ID, action: "status" });
    expect(status.error).toContain("OPENAI_API_KEY");
    expect(status.error).not.toContain(secretValue);

    await expect(controller.handle({ harnessId: CODEX_ID, action: "logout" })).rejects.toThrow(
      /OPENAI_API_KEY/u,
    );
    await expect(
      controller.handle({
        harnessId: CODEX_ID,
        action: "loginStart",
        methodId: CODEX_API_KEY_METHOD_ID,
        secrets: { apiKey: "sk-other-1234" },
      }),
    ).rejects.toThrow(/OPENAI_API_KEY/u);
  });

  it("executes 5-step atomic switch: interrupts turns, double-captures rotated refresh_token, caches quota, and verifies account/read", async () => {
    const root = await makeTempDir("cx-codex-switch-");
    const codexHome = path.join(root, "codex-home");
    const authSlotsDir = path.join(root, "auth-slots");
    await mkdir(codexHome, { recursive: true });

    const authAInitial = makeChatGptAuthJson({
      email: "alice@example.com",
      sub: "u-alice",
      accountId: "acc-alice",
      plan: "plus",
      refreshToken: "rt-alice-initial",
    });
    const authARotated = makeChatGptAuthJson({
      email: "alice@example.com",
      sub: "u-alice",
      accountId: "acc-alice",
      plan: "plus",
      refreshToken: "rt-alice-rotated-on-exit",
    });
    const authB = makeChatGptAuthJson({
      email: "bob@example.com",
      sub: "u-bob",
      accountId: "acc-bob",
      plan: "pro",
      refreshToken: "rt-bob",
    });

    const fakeScope = createFakeScope({
      type: "chatgpt",
      email: "bob@example.com",
      planType: "pro",
    });

    const quotaSnapshot: CodexAuthQuotaSnapshot = {
      cachedCredits: {
        usedPercent: 42,
        periodType: "five_hour",
      },
      cachedQuotaUpdatedAt: "2026-06-01T10:00:00.000Z",
    };

    const controller = new CodexAuthController({
      codexHome,
      authSlotsDir,
      scope: fakeScope.scope,
      environment: () => ({}),
      resolveCodexExecutable: () => "/usr/local/bin/codex",
      readObservedQuota: () => quotaSnapshot,
    });
    controllers.push(controller);

    // Seed slot B first, then slot A as active.
    await writeFile(path.join(codexHome, "auth.json"), authB, { mode: 0o600 });
    const afterB = await controller.handle({ harnessId: CODEX_ID, action: "status" });
    const slotBId = afterB.activeAccountId!;

    await writeFile(path.join(codexHome, "auth.json"), authAInitial, { mode: 0o600 });
    const afterA = await controller.handle({ harnessId: CODEX_ID, action: "status" });
    const slotAId = afterA.activeAccountId!;
    expect(slotAId).not.toBe(slotBId);

    // Simulate an active native turn and a refresh_token rotation happening during scope.stop().
    fakeScope.activeTurns.set("thread-native-1", "turn-native-9");
    fakeScope.stop.mockImplementationOnce(async () => {
      await writeFile(path.join(codexHome, "auth.json"), authARotated, { mode: 0o600 });
      fakeScope.running = false;
      fakeScope.activeTurns.clear();
    });

    const switched = await controller.handle({
      harnessId: CODEX_ID,
      action: "switchAccount",
      accountId: slotBId,
    });

    expect(switched.activeAccountId).toBe(slotBId);
    expect(switched.interruptedTurnCount).toBe(1);
    expect(fakeScope.controlRequest).toHaveBeenCalledWith("turn/interrupt", {
      threadId: "thread-native-1",
      turnId: "turn-native-9",
    });
    expect(fakeScope.stop).toHaveBeenCalledTimes(1);
    expect(fakeScope.start).toHaveBeenCalledTimes(1);
    expect(fakeScope.controlRequest).toHaveBeenCalledWith("account/read", { refreshToken: false });

    // Live auth.json now holds exact target bytes for slot B.
    expect(await readFile(path.join(codexHome, "auth.json"), "utf8")).toBe(authB);

    // Slot A saved back the post-stop rotated refresh_token AND cached quota snapshot.
    const savedSlotA = await readFile(
      path.join(authSlotsDir, "codex", "slots", slotAId, "auth.json"),
      "utf8",
    );
    expect(savedSlotA).toBe(authARotated);
    const slotAMeta = switched.accounts.find((a) => a.id === slotAId)!;
    expect(slotAMeta.cachedCredits).toEqual(quotaSnapshot.cachedCredits);
    expect(slotAMeta.cachedQuotaUpdatedAt).toBe(quotaSnapshot.cachedQuotaUpdatedAt);
  });

  it("rolls back live auth.json and restarts scope when scope.start() or account/read verification fails", async () => {
    const root = await makeTempDir("cx-codex-rollback-");
    const codexHome = path.join(root, "codex-home");
    const authSlotsDir = path.join(root, "auth-slots");
    await mkdir(codexHome, { recursive: true });

    const authA = makeChatGptAuthJson({
      email: "alice@example.com",
      sub: "u-alice",
      accountId: "acc-alice",
    });
    const authB = makeChatGptAuthJson({
      email: "bob@example.com",
      sub: "u-bob",
      accountId: "acc-bob",
    });

    const fakeScope = createFakeScope({
      type: "chatgpt",
      email: "alice@example.com",
    });
    const controller = new CodexAuthController({
      codexHome,
      authSlotsDir,
      scope: fakeScope.scope,
      environment: () => ({}),
      resolveCodexExecutable: () => "/usr/local/bin/codex",
    });
    controllers.push(controller);

    await writeFile(path.join(codexHome, "auth.json"), authB, { mode: 0o600 });
    const slotBId = (await controller.handle({ harnessId: CODEX_ID, action: "status" }))
      .activeAccountId!;
    await writeFile(path.join(codexHome, "auth.json"), authA, { mode: 0o600 });
    const slotAId = (await controller.handle({ harnessId: CODEX_ID, action: "status" }))
      .activeAccountId!;

    // Case 1: scope.start() fails on target activation -> restores authA and restarts.
    fakeScope.start.mockRejectedValueOnce(new Error("codex startup crashed"));
    await expect(
      controller.handle({ harnessId: CODEX_ID, action: "switchAccount", accountId: slotBId }),
    ).rejects.toThrow(/codex startup crashed/u);
    expect(await readFile(path.join(codexHome, "auth.json"), "utf8")).toBe(authA);
    expect(fakeScope.running).toBe(true);
    expect(
      (await controller.handle({ harnessId: CODEX_ID, action: "status" })).activeAccountId,
    ).toBe(slotAId);

    // Case 2: account/read returns wrong account (still Alice instead of Bob) -> rolls back to authA.
    fakeScope.setAccountReadResult({
      type: "chatgpt",
      email: "wrong-person@example.com",
    });
    await expect(
      controller.handle({ harnessId: CODEX_ID, action: "switchAccount", accountId: slotBId }),
    ).rejects.toThrow(/does not match target slot/u);
    expect(await readFile(path.join(codexHome, "auth.json"), "utf8")).toBe(authA);
    expect(fakeScope.running).toBe(true);
    expect(
      (await controller.handle({ harnessId: CODEX_ID, action: "status" })).activeAccountId,
    ).toBe(slotAId);
  });

  it("returns -32089 on recent external WAL writes only when own scope.owner is not running, and allows force: true", async () => {
    const root = await makeTempDir("cx-codex-wal-");
    const codexHome = path.join(root, "codex-home");
    const authSlotsDir = path.join(root, "auth-slots");
    await mkdir(codexHome, { recursive: true });

    const authA = makeChatGptAuthJson({ email: "a@example.com", sub: "u1", accountId: "acc-1" });
    const authB = makeChatGptAuthJson({ email: "b@example.com", sub: "u2", accountId: "acc-2" });

    const fakeScope = createFakeScope({
      type: "chatgpt",
      email: "b@example.com",
    });
    const controller = new CodexAuthController({
      codexHome,
      authSlotsDir,
      scope: fakeScope.scope,
      environment: () => ({}),
      resolveCodexExecutable: () => "/usr/local/bin/codex",
    });
    controllers.push(controller);

    await writeFile(path.join(codexHome, "auth.json"), authB);
    const slotBId = (await controller.handle({ harnessId: CODEX_ID, action: "status" }))
      .activeAccountId!;
    await writeFile(path.join(codexHome, "auth.json"), authA);
    const slotAId = (await controller.handle({ harnessId: CODEX_ID, action: "status" }))
      .activeAccountId!;

    // Create a fresh non-empty WAL file.
    const walPath = path.join(codexHome, "state_5.sqlite-wal");
    await writeFile(walPath, "active-wal-bytes");

    // 1. Own scope.owner IS running -> must NOT false-positive on our own WAL!
    fakeScope.running = true;
    const switchedWhileRunning = await controller.handle({
      harnessId: CODEX_ID,
      action: "switchAccount",
      accountId: slotBId,
    });
    expect(switchedWhileRunning.activeAccountId).toBe(slotBId);

    // 2. Own scope.owner is NOT running & WAL is fresh -> must fail with -32089.
    fakeScope.running = false;
    const now = new Date();
    await utimes(walPath, now, now);
    await expect(
      controller.handle({ harnessId: CODEX_ID, action: "switchAccount", accountId: slotAId }),
    ).rejects.toMatchObject({ code: HARNESS_AUTH_EXTERNAL_CLIENT_CONFLICT_CODE });

    // 3. Retry with force: true -> succeeds.
    fakeScope.setAccountReadResult({
      type: "chatgpt",
      email: "a@example.com",
    });
    const forced = await controller.handle({
      harnessId: CODEX_ID,
      action: "switchAccount",
      accountId: slotAId,
      force: true,
    });
    expect(forced.activeAccountId).toBe(slotAId);
  });

  it("supports isolated standby device-code, browser-oauth, and api-key logins without interrupting active account, and cleans up temp dirs", async () => {
    const root = await makeTempDir("cx-codex-login-");
    const codexHome = path.join(root, "codex-home");
    const authSlotsDir = path.join(root, "auth-slots");
    await mkdir(codexHome, { recursive: true });

    const authActive = makeChatGptAuthJson({
      email: "active@example.com",
      sub: "u-active",
      accountId: "acc-active",
    });
    const authDevice = makeChatGptAuthJson({
      email: "device@example.com",
      sub: "u-device",
      accountId: "acc-device",
      plan: "pro",
    });
    const authBrowser = makeChatGptAuthJson({
      email: "browser@example.com",
      sub: "u-browser",
      accountId: "acc-browser",
      plan: "team",
    });
    await writeFile(path.join(codexHome, "auth.json"), authActive, { mode: 0o600 });

    const fakeScope = createFakeScope({
      type: "chatgpt",
      email: "active@example.com",
    });
    const spawner = createFakeLoginSpawner((request) => {
      if (request.method === "account/login/start") {
        const type = (request.params as JsonObject | undefined)?.type;
        if (type === "chatgptDeviceCode") {
          return {
            result: {
              type: "chatgptDeviceCode",
              loginId: "srv-device-1",
              verificationUrl: "https://auth.openai.com/codex/device",
              userCode: "ABCD-1234",
            },
          };
        }
        if (type === "chatgpt") {
          return {
            result: {
              type: "chatgpt",
              loginId: "srv-browser-1",
              authUrl: "https://auth.openai.com/oauth/authorize?state=xyz",
            },
          };
        }
      }
      return { result: {} };
    });

    const controller = new CodexAuthController({
      codexHome,
      authSlotsDir,
      scope: fakeScope.scope,
      environment: () => ({ PATH: process.env.PATH ?? "" }),
      resolveCodexExecutable: () => "/usr/local/bin/codex",
      spawnLoginConnection: spawner.spawn,
      fetch: async () => new Response(null, { status: 503 }),
    });
    controllers.push(controller);

    const initial = await controller.handle({ harnessId: CODEX_ID, action: "status" });
    const activeSlotId = initial.activeAccountId!;

    // 1. Standby device-code login.
    const startedDevice = await controller.handle({
      harnessId: CODEX_ID,
      action: "loginStart",
      methodId: CODEX_DEVICE_CODE_METHOD_ID,
      addAsNewSlot: true,
    });
    expect(startedDevice.activeLogin).toMatchObject({
      methodId: CODEX_DEVICE_CODE_METHOD_ID,
      primitive: "device-code",
      state: "waiting",
      verificationUri: "https://auth.openai.com/codex/device",
      userCode: "ABCD-1234",
    });
    const deviceProc = spawner.processes[0]!;
    // Verify isolated temp CODEX_HOME config.toml and permissions.
    const tmpConfig = await readFile(path.join(deviceProc.cwd, "config.toml"), "utf8");
    expect(tmpConfig).toContain('cli_auth_credentials_store = "file"');
    expect(tmpConfig).toContain("plugins = false");
    if (process.platform !== "win32") {
      expect((await stat(deviceProc.cwd)).mode & 0o077).toBe(0);
    }

    await writeFile(path.join(deviceProc.cwd, "auth.json"), authDevice, { mode: 0o600 });
    deviceProc.emitCompleted("srv-device-1", true);
    await vi.waitFor(() => expect(deviceProc.stopped).toBe(true));

    const doneDevice = await controller.handle({
      harnessId: CODEX_ID,
      action: "loginStatus",
      loginId: startedDevice.activeLogin!.loginId,
    });
    expect(doneDevice.activeLogin?.state).toBe("succeeded");
    expect(doneDevice.activeAccountId).toBe(activeSlotId);
    expect(doneDevice.accounts.some((a) => a.email === "device@example.com" && !a.active)).toBe(
      true,
    );
    expect(fakeScope.stop).not.toHaveBeenCalled();
    expect(deviceProc.stopped).toBe(true);
    await expect(stat(deviceProc.cwd)).rejects.toThrow();

    // 2. Standby browser-oauth login.
    const startedBrowser = await controller.handle({
      harnessId: CODEX_ID,
      action: "loginStart",
      methodId: CODEX_BROWSER_OAUTH_METHOD_ID,
      addAsNewSlot: true,
    });
    expect(startedBrowser.activeLogin).toMatchObject({
      methodId: CODEX_BROWSER_OAUTH_METHOD_ID,
      primitive: "browser-oauth",
      state: "waiting",
      verificationUri: "https://auth.openai.com/oauth/authorize?state=xyz",
    });
    const browserProc = spawner.processes[1]!;
    await writeFile(path.join(browserProc.cwd, "auth.json"), authBrowser, { mode: 0o600 });
    browserProc.emitCompleted("srv-browser-1", true);
    await vi.waitFor(() => expect(browserProc.stopped).toBe(true));

    const doneBrowser = await controller.handle({
      harnessId: CODEX_ID,
      action: "loginStatus",
      loginId: startedBrowser.activeLogin!.loginId,
    });
    expect(doneBrowser.activeLogin?.state).toBe("succeeded");
    expect(doneBrowser.activeAccountId).toBe(activeSlotId);
    expect(doneBrowser.accounts.some((a) => a.email === "browser@example.com" && !a.active)).toBe(
      true,
    );
    expect(fakeScope.stop).not.toHaveBeenCalled();
    await expect(stat(browserProc.cwd)).rejects.toThrow();

    // 3. Standby API Key login masks key and does not interrupt running scope.
    const rawKey = "sk-proj-secret-test-key-9988";
    const afterApiKey = await controller.handle({
      harnessId: CODEX_ID,
      action: "loginStart",
      methodId: CODEX_API_KEY_METHOD_ID,
      secrets: { apiKey: rawKey },
      addAsNewSlot: true,
    });
    expect(afterApiKey.activeAccountId).toBe(activeSlotId);
    const apiKeySlot = afterApiKey.accounts.find((a) => a.authKind === "api-key")!;
    expect(apiKeySlot.label).toBe("API Key (…9988)");
    expect(JSON.stringify(afterApiKey)).not.toContain(rawKey);
    expect(fakeScope.stop).not.toHaveBeenCalled();

    // Verify API Key slot switches cleanly when official account/read returns apiKey mode.
    fakeScope.setAccountReadResult({ type: "apiKey" });
    const switchedToKey = await controller.handle({
      harnessId: CODEX_ID,
      action: "switchAccount",
      accountId: apiKeySlot.id,
    });
    expect(switchedToKey.activeAccountId).toBe(apiKeySlot.id);
    expect(JSON.parse(await readFile(path.join(codexHome, "auth.json"), "utf8"))).toEqual({
      OPENAI_API_KEY: rawKey,
    });
  });

  it("cleans up subprocess and temp dir on loginCancel, timeout, and dispose", async () => {
    const root = await makeTempDir("cx-codex-cleanup-");
    const codexHome = path.join(root, "codex-home");
    const authSlotsDir = path.join(root, "auth-slots");
    await mkdir(codexHome, { recursive: true });

    const fakeScope = createFakeScope();
    const spawner = createFakeLoginSpawner(() => ({
      result: {
        type: "chatgptDeviceCode",
        loginId: "srv-cleanup",
        verificationUrl: "https://auth.openai.com/codex/device",
        userCode: "WXYZ-5678",
      },
    }));

    const controller = new CodexAuthController({
      codexHome,
      authSlotsDir,
      scope: fakeScope.scope,
      environment: () => ({}),
      resolveCodexExecutable: () => "/usr/local/bin/codex",
      spawnLoginConnection: spawner.spawn,
      loginTimeoutMs: 60,
    });
    controllers.push(controller);

    // 1. Cancel cleans up immediately.
    const started1 = await controller.handle({
      harnessId: CODEX_ID,
      action: "loginStart",
      methodId: CODEX_DEVICE_CODE_METHOD_ID,
      addAsNewSlot: true,
    });
    const proc1 = spawner.processes[0]!;
    await controller.handle({
      harnessId: CODEX_ID,
      action: "loginCancel",
      loginId: started1.activeLogin!.loginId,
    });
    expect(proc1.stopped).toBe(true);
    await expect(stat(proc1.cwd)).rejects.toThrow();

    // 2. Timeout cleans up and marks failed.
    const started2 = await controller.handle({
      harnessId: CODEX_ID,
      action: "loginStart",
      methodId: CODEX_DEVICE_CODE_METHOD_ID,
      addAsNewSlot: true,
    });
    const proc2 = spawner.processes[1]!;
    await vi.waitFor(() => expect(proc2.stopped).toBe(true));
    const timedOut = await controller.handle({
      harnessId: CODEX_ID,
      action: "loginStatus",
      loginId: started2.activeLogin!.loginId,
    });
    expect(timedOut.activeLogin?.state).toBe("failed");
    expect(timedOut.activeLogin?.error).toContain("timed out");
    await expect(stat(proc2.cwd)).rejects.toThrow();

    // 3. dispose() terminates active login and removes temp dir.
    const longController = new CodexAuthController({
      codexHome,
      authSlotsDir,
      scope: fakeScope.scope,
      environment: () => ({}),
      resolveCodexExecutable: () => "/usr/local/bin/codex",
      spawnLoginConnection: spawner.spawn,
      loginTimeoutMs: 60_000,
    });
    await longController.handle({
      harnessId: CODEX_ID,
      action: "loginStart",
      methodId: CODEX_DEVICE_CODE_METHOD_ID,
      addAsNewSlot: true,
    });
    const proc3 = spawner.processes[2]!;
    await longController.dispose();
    expect(proc3.stopped).toBe(true);
    await expect(stat(proc3.cwd)).rejects.toThrow();

    // No leftover tmp-login-* directories remain.
    const entries = await readdir(path.join(authSlotsDir, "codex"));
    expect(entries.filter((name) => name.startsWith("tmp-login-"))).toEqual([]);
  });

  it("removes standby slots with zero interruption vs clears live auth.json and interrupts turns on active logout", async () => {
    const root = await makeTempDir("cx-codex-logout-");
    const codexHome = path.join(root, "codex-home");
    const authSlotsDir = path.join(root, "auth-slots");
    await mkdir(codexHome, { recursive: true });

    const authA = makeChatGptAuthJson({ email: "a@example.com", sub: "u1", accountId: "acc-1" });
    const authB = makeChatGptAuthJson({ email: "b@example.com", sub: "u2", accountId: "acc-2" });

    const fakeScope = createFakeScope({ type: "chatgpt", email: "a@example.com" });
    const controller = new CodexAuthController({
      codexHome,
      authSlotsDir,
      scope: fakeScope.scope,
      environment: () => ({}),
      resolveCodexExecutable: () => "/usr/local/bin/codex",
    });
    controllers.push(controller);

    await writeFile(path.join(codexHome, "auth.json"), authB, { mode: 0o600 });
    const slotBId = (await controller.handle({ harnessId: CODEX_ID, action: "status" }))
      .activeAccountId!;
    await writeFile(path.join(codexHome, "auth.json"), authA, { mode: 0o600 });
    const slotAId = (await controller.handle({ harnessId: CODEX_ID, action: "status" }))
      .activeAccountId!;

    // 1. Logout standby slot B -> zero interruption, live auth.json untouched.
    fakeScope.activeTurns.set("thread-1", "turn-1");
    const afterStandbyLogout = await controller.handle({
      harnessId: CODEX_ID,
      action: "logout",
      accountId: slotBId,
    });
    expect(afterStandbyLogout.authenticated).toBe(true);
    expect(afterStandbyLogout.activeAccountId).toBe(slotAId);
    expect(afterStandbyLogout.accounts.map((a) => a.id)).toEqual([slotAId]);
    expect(fakeScope.stop).not.toHaveBeenCalled();
    expect(await readFile(path.join(codexHome, "auth.json"), "utf8")).toBe(authA);

    // 2. Logout active slot A -> interrupts active turn, stops scope, deletes live auth.json, restarts scope.
    const afterActiveLogout = await controller.handle({
      harnessId: CODEX_ID,
      action: "logout",
      accountId: slotAId,
    });
    expect(afterActiveLogout.authenticated).toBe(false);
    expect(afterActiveLogout.activeAccountId).toBeUndefined();
    expect(afterActiveLogout.accounts).toEqual([]);
    expect(afterActiveLogout.interruptedTurnCount).toBe(1);
    expect(fakeScope.stop).toHaveBeenCalledTimes(1);
    expect(fakeScope.start).toHaveBeenCalledTimes(1);
    await expect(stat(path.join(codexHome, "auth.json"))).rejects.toThrow();
  });

  it("parses API key auth.json cleanly without leaking plaintext in metadata", () => {
    const raw = Buffer.from(JSON.stringify({ OPENAI_API_KEY: "sk-secret-value-4321" }), "utf8");
    const parsed = parseCodexAuthBytes(raw);
    expect(parsed).toMatchObject({
      kind: "api-key",
      label: "API Key (…4321)",
      authKind: "api-key",
      provider: "openai",
    });
    expect(JSON.stringify(parsed)).not.toContain("sk-secret-value-4321");
  });

  it("blocks concurrent scope.start() and refreshBeforeRequest() behind maintenance barrier until new auth.json is written", async () => {
    const root = await makeTempDir("cx-codex-maint-barrier-");
    const codexHome = path.join(root, "codex-home");
    const authSlotsDir = path.join(root, "auth-slots");
    await mkdir(codexHome, { recursive: true });

    const authA = makeChatGptAuthJson({
      email: "alice@example.com",
      sub: "u-alice",
      accountId: "acc-alice",
      plan: "plus",
    });
    const authB = makeChatGptAuthJson({
      email: "bob@example.com",
      sub: "u-bob",
      accountId: "acc-bob",
      plan: "pro",
    });

    const startedAuthSnapshots: string[] = [];
    const stopEntered = Promise.withResolvers<void>();
    const releaseStop = Promise.withResolvers<void>();
    let generation = 0;

    const scope = new OfficialRuntimeScope({
      permanentHome: codexHome,
      diagnosticOutput: new PassThrough(),
      shouldReplaceIdleBackend: () => false,
      createBackend: (): OwnedOfficialBackend => {
        const currentGen = ++generation;
        const exit = Promise.withResolvers<OfficialAppServerExit>();
        let authAtStart = "";
        let connection: OfficialAppServerConnection | undefined;
        return {
          closed: exit.promise,
          async start() {
            authAtStart = await readFile(path.join(codexHome, "auth.json"), "utf8");
            startedAuthSnapshots.push(authAtStart);
          },
          async connect() {
            const stdin = new PassThrough();
            const stdout = new PassThrough();
            const stderr = new PassThrough();
            const connClosed = Promise.withResolvers<OfficialAppServerExit>();
            let buffer = "";
            stdin.on("data", (chunk: Buffer) => {
              buffer += chunk.toString("utf8");
              let idx: number;
              while ((idx = buffer.indexOf("\n")) >= 0) {
                const line = buffer.slice(0, idx);
                buffer = buffer.slice(idx + 1);
                if (!line.trim()) continue;
                const msg = JSON.parse(line) as JsonObject;
                if (msg.method === "initialized") continue;
                if (msg.method === "initialize") {
                  stdout.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`);
                  continue;
                }
                if (msg.method === "config/read") {
                  stdout.write(
                    `${JSON.stringify({ id: msg.id, result: { config: { cli_auth_credentials_store: "file" } } })}\n`,
                  );
                  continue;
                }
                if (msg.method === "account/read") {
                  const parsed = parseCodexAuthBytes(Buffer.from(authAtStart, "utf8"));
                  const account =
                    parsed?.kind === "chatgpt"
                      ? {
                          type: "chatgpt",
                          email: parsed.email ?? "unknown@example.com",
                          planType: parsed.plan ?? "plus",
                        }
                      : null;
                  stdout.write(
                    `${JSON.stringify({ id: msg.id, result: { account, requiresOpenaiAuth: true } })}\n`,
                  );
                }
              }
            });
            connection = {
              stdin,
              stdout,
              stderr,
              closed: connClosed.promise,
              close() {
                stdout.end();
                connClosed.resolve({ code: 0, signal: null });
              },
            };
            return connection;
          },
          async stop() {
            if (currentGen === 1) {
              stopEntered.resolve();
              await releaseStop.promise;
            }
            connection?.close();
            exit.resolve({ code: 0, signal: null });
          },
        };
      },
    });

    const management = scope.owner.attachManagement(async () => {});
    management.configure({
      clientInfo: { name: "codexhost_test", version: "1" },
      capabilities: { experimentalApi: true },
    });

    const controller = new CodexAuthController({
      codexHome,
      authSlotsDir,
      scope,
      environment: () => ({}),
      resolveCodexExecutable: () => "/usr/local/bin/codex",
    });
    controllers.push(controller);

    try {
      await writeFile(path.join(codexHome, "auth.json"), authB, { mode: 0o600 });
      const slotBId = (await controller.handle({ harnessId: CODEX_ID, action: "status" }))
        .activeAccountId!;
      await writeFile(path.join(codexHome, "auth.json"), authA, { mode: 0o600 });
      await controller.handle({ harnessId: CODEX_ID, action: "status" });

      await scope.start();
      expect(startedAuthSnapshots).toEqual([authA]);

      const switchPromise = controller.handle({
        harnessId: CODEX_ID,
        action: "switchAccount",
        accountId: slotBId,
      });

      await stopEntered.promise;

      let startResolvedBeforeRelease = false;
      let refreshResolvedBeforeRelease = false;
      const concurrentStart = scope.start().then(() => {
        startResolvedBeforeRelease = true;
      });
      const concurrentRefresh = scope.refreshBeforeRequest();
      expect(concurrentRefresh).toBeDefined();
      const trackedRefresh = concurrentRefresh!.then(() => {
        refreshResolvedBeforeRelease = true;
      });

      await Promise.resolve();
      expect(startResolvedBeforeRelease).toBe(false);
      expect(refreshResolvedBeforeRelease).toBe(false);
      expect(startedAuthSnapshots).toEqual([authA]);

      releaseStop.resolve();
      const switched = await switchPromise;
      await Promise.all([concurrentStart, trackedRefresh]);

      expect(switched.activeAccountId).toBe(slotBId);
      // Backend must only restart once with authB, never prematurely with stale authA.
      expect(startedAuthSnapshots).toEqual([authA, authB]);
    } finally {
      management.close();
      await scope.close();
    }
  });

  it("recovers scope.start() when switch fails after stop before writing auth.json, and when active logout fails after stop", async () => {
    const root = await makeTempDir("cx-codex-stop-recovery-");
    const codexHome = path.join(root, "codex-home");
    const authSlotsDir = path.join(root, "auth-slots");
    await mkdir(codexHome, { recursive: true });

    const authA = makeChatGptAuthJson({
      email: "alice@example.com",
      sub: "u-alice",
      accountId: "acc-alice",
    });
    const authB = makeChatGptAuthJson({
      email: "bob@example.com",
      sub: "u-bob",
      accountId: "acc-bob",
    });

    const fakeScope = createFakeScope({
      type: "chatgpt",
      email: "bob@example.com",
    });
    const controller = new CodexAuthController({
      codexHome,
      authSlotsDir,
      scope: fakeScope.scope,
      environment: () => ({}),
      resolveCodexExecutable: () => "/usr/local/bin/codex",
    });
    controllers.push(controller);

    await writeFile(path.join(codexHome, "auth.json"), authB, { mode: 0o600 });
    const slotBId = (await controller.handle({ harnessId: CODEX_ID, action: "status" }))
      .activeAccountId!;
    await writeFile(path.join(codexHome, "auth.json"), authA, { mode: 0o600 });
    const slotAId = (await controller.handle({ harnessId: CODEX_ID, action: "status" }))
      .activeAccountId!;

    // Case 1: Post-stop parse failure occurs BEFORE live auth.json is overwritten -> scope restarts without rolling back auth.json.
    fakeScope.stop.mockImplementationOnce(async () => {
      fakeScope.running = false;
      await writeFile(path.join(codexHome, "auth.json"), "{corrupted-json", { mode: 0o600 });
    });
    await expect(
      controller.handle({ harnessId: CODEX_ID, action: "switchAccount", accountId: slotBId }),
    ).rejects.toThrow(/invalid JSON/u);
    expect(fakeScope.stop).toHaveBeenCalledTimes(1);
    expect(fakeScope.start).toHaveBeenCalledTimes(1);
    expect(fakeScope.running).toBe(true);
    expect(await readFile(path.join(codexHome, "auth.json"), "utf8")).toBe("{corrupted-json");

    // Restore valid authA for Case 2.
    await writeFile(path.join(codexHome, "auth.json"), authA, { mode: 0o600 });
    fakeScope.stop.mockClear();
    fakeScope.start.mockClear();

    // Case 2: Active logout fails after scope.stop() while persisting index -> finally still restarts scope.
    const indexPath = path.join(authSlotsDir, "codex", "index.json");
    fakeScope.stop.mockImplementationOnce(async () => {
      fakeScope.running = false;
      await rm(indexPath, { force: true });
      await mkdir(indexPath);
    });
    await expect(
      controller.handle({ harnessId: CODEX_ID, action: "logout", accountId: slotAId }),
    ).rejects.toThrow();
    expect(fakeScope.stop).toHaveBeenCalledTimes(1);
    expect(fakeScope.start).toHaveBeenCalledTimes(1);
    expect(fakeScope.running).toBe(true);
  });

  it("defaults CODEX_AUTH_METHODS to remote-capable browser-oauth while retaining device-code fallback", async () => {
    expect(CODEX_AUTH_METHODS.map((m) => m.id)).toEqual([
      CODEX_BROWSER_OAUTH_METHOD_ID,
      CODEX_DEVICE_CODE_METHOD_ID,
      CODEX_API_KEY_METHOD_ID,
    ]);
    expect(CODEX_AUTH_METHODS[0]).toMatchObject({
      id: CODEX_BROWSER_OAUTH_METHOD_ID,
      primitive: "browser-oauth",
      remoteSupported: true,
    });
    expect(CODEX_AUTH_METHODS[1]).toMatchObject({
      id: CODEX_DEVICE_CODE_METHOD_ID,
      primitive: "device-code",
      remoteSupported: true,
    });
  });

  it("exposes canSubmitCallback for loopback browser-oauth and forwards validated loginSubmit while enforcing SSRF and state guards", async () => {
    const root = await makeTempDir("cx-codex-callback-submit-");
    const codexHome = path.join(root, "codex-home");
    const authSlotsDir = path.join(root, "auth-slots");
    await mkdir(codexHome, { recursive: true });

    const authActive = makeChatGptAuthJson({
      email: "active@example.com",
      sub: "u-active",
      accountId: "acc-active",
    });
    const authManual = makeChatGptAuthJson({
      email: "manual@example.com",
      sub: "u-manual",
      accountId: "acc-manual",
      plan: "plus",
    });
    await writeFile(path.join(codexHome, "auth.json"), authActive, { mode: 0o600 });

    const fakeScope = createFakeScope({
      type: "chatgpt",
      email: "active@example.com",
    });
    const spawner = createFakeLoginSpawner((request) => {
      if (request.method === "account/login/start") {
        const type = (request.params as JsonObject | undefined)?.type;
        if (type === "chatgptDeviceCode") {
          return {
            result: {
              type: "chatgptDeviceCode",
              loginId: "srv-dev-submit",
              verificationUrl: "https://auth.openai.com/codex/device",
              userCode: "DEV-9999",
            },
          };
        }
        if (type === "chatgpt") {
          return {
            result: {
              type: "chatgpt",
              loginId: "srv-browser-cb",
              authUrl:
                "https://auth.openai.com/oauth/authorize?client_id=app_codex&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback&state=st-1",
            },
          };
        }
      }
      return { result: {} };
    });

    const fetchedCalls: Array<{ url: string; init?: RequestInit }> = [];
    let nextFetchStatus = 200;
    let completeOnFetch: (() => Promise<void>) | undefined;
    const fakeFetch: typeof globalThis.fetch = vi.fn(async (input, init) => {
      fetchedCalls.push({ url: String(input), ...(init ? { init } : {}) });
      const status = nextFetchStatus;
      if (status < 400 && completeOnFetch) {
        await completeOnFetch();
      }
      return new Response("ok", { status });
    });

    const controller = new CodexAuthController({
      codexHome,
      authSlotsDir,
      scope: fakeScope.scope,
      environment: () => ({ PATH: process.env.PATH ?? "" }),
      resolveCodexExecutable: () => "/usr/local/bin/codex",
      spawnLoginConnection: spawner.spawn,
      fetch: fakeFetch,
      callbackSettleWaitMs: 50,
    });
    controllers.push(controller);

    // 1. Unknown loginId is rejected when no login is active.
    await expect(
      controller.handle({
        harnessId: CODEX_ID,
        action: "loginSubmit",
        loginId: "non-existent",
        input: "http://localhost:1455/auth/callback?code=abc",
      }),
    ).rejects.toThrow(/No active Codex login/u);

    // 2. Device-code session does not advertise canSubmitCallback and rejects loginSubmit.
    const startedDevice = await controller.handle({
      harnessId: CODEX_ID,
      action: "loginStart",
      methodId: CODEX_DEVICE_CODE_METHOD_ID,
      addAsNewSlot: true,
    });
    expect(startedDevice.activeLogin?.canSubmitCallback).toBeUndefined();
    await expect(
      controller.handle({
        harnessId: CODEX_ID,
        action: "loginSubmit",
        loginId: startedDevice.activeLogin!.loginId,
        input: "http://localhost:1455/auth/callback?code=abc",
      }),
    ).rejects.toThrow(/browser OAuth/u);

    // 3. Browser OAuth with loopback redirect_uri advertises canSubmitCallback: true.
    const startedBrowser = await controller.handle({
      harnessId: CODEX_ID,
      action: "loginStart",
      methodId: CODEX_BROWSER_OAUTH_METHOD_ID,
      addAsNewSlot: true,
    });
    const loginId = startedBrowser.activeLogin!.loginId;
    expect(startedBrowser.activeLogin).toMatchObject({
      methodId: CODEX_BROWSER_OAUTH_METHOD_ID,
      primitive: "browser-oauth",
      state: "waiting",
      canSubmitCallback: true,
    });

    // 4. SSRF & mismatch guards reject non-loopback host, wrong port, and wrong path without calling fetch.
    for (const badUrl of [
      "https://evil.example/auth/callback?code=abc",
      "http://169.254.169.254:1455/auth/callback?code=abc",
      "http://localhost:9999/auth/callback?code=abc",
      "http://localhost:1455/other/path?code=abc",
      "http://user:pass@localhost:1455/auth/callback?code=abc",
    ]) {
      await expect(
        controller.handle({
          harnessId: CODEX_ID,
          action: "loginSubmit",
          loginId,
          input: badUrl,
        }),
      ).rejects.toThrow();
    }
    expect(fetchedCalls).toHaveLength(0);

    // 5. Local callback listener returning HTTP >= 400 surfaces a clear error.
    nextFetchStatus = 400;
    await expect(
      controller.handle({
        harnessId: CODEX_ID,
        action: "loginSubmit",
        loginId,
        input: "http://localhost:1455/auth/callback?code=bad",
      }),
    ).rejects.toThrow(/HTTP 400/u);
    expect(fetchedCalls).toHaveLength(1);
    expect(fetchedCalls[0]!.url).toBe("http://127.0.0.1:1455/auth/callback?code=bad");
    expect(fetchedCalls[0]!.init).toMatchObject({ method: "GET", redirect: "manual" });

    // 6. Valid callback forwards to 127.0.0.1, settles completion, saves standby slot, and clears activeLogin.
    const browserProc = spawner.processes[1]!;
    nextFetchStatus = 200;
    completeOnFetch = async () => {
      await writeFile(path.join(browserProc.cwd, "auth.json"), authManual, { mode: 0o600 });
      browserProc.emitCompleted("srv-browser-cb", true);
    };

    const outcome = await controller.handleWithOutcome({
      harnessId: CODEX_ID,
      action: "loginSubmit",
      loginId,
      input: "http://localhost:1455/auth/callback?code=good&state=st-1",
    });
    const loopbackCalls = fetchedCalls.filter((c) => c.url.startsWith("http://127.0.0.1"));
    expect(loopbackCalls).toHaveLength(2);
    expect(loopbackCalls[1]!.url).toBe("http://127.0.0.1:1455/auth/callback?code=good&state=st-1");
    expect(fetchedCalls.some((c) => c.url === "https://chatgpt.com/backend-api/wham/usage")).toBe(
      true,
    );
    expect(outcome.authChanged).toBe(true);
    expect(outcome.liveChanged).toBe(false);
    expect(outcome.status.activeLogin?.state).toBe("succeeded");
    expect(outcome.status.accounts.some((account) => account.email === "manual@example.com")).toBe(
      true,
    );

    // Active login is cleared after terminal state is returned.
    const afterStatus = await controller.handle({ harnessId: CODEX_ID, action: "status" });
    expect(afterStatus.activeLogin).toBeUndefined();
  });

  it("follows validated same-port loopback /success redirect on loginSubmit and rejects invalid or chained redirects", async () => {
    const root = await makeTempDir("cx-codex-callback-redirect-");
    const codexHome = path.join(root, "codex-home");
    const authSlotsDir = path.join(root, "auth-slots");
    await mkdir(codexHome, { recursive: true });

    const authActive = makeChatGptAuthJson({
      email: "active@example.com",
      sub: "u-active",
      accountId: "acc-active",
    });
    const authAbsRedirect = makeChatGptAuthJson({
      email: "abs-redirect@example.com",
      sub: "u-abs-redirect",
      accountId: "acc-abs-redirect",
      plan: "plus",
    });
    const authRelRedirect = makeChatGptAuthJson({
      email: "rel-redirect@example.com",
      sub: "u-rel-redirect",
      accountId: "acc-rel-redirect",
      plan: "pro",
    });
    await writeFile(path.join(codexHome, "auth.json"), authActive, { mode: 0o600 });

    const fakeScope = createFakeScope({
      type: "chatgpt",
      email: "active@example.com",
    });
    let serverLoginSeq = 0;
    const spawner = createFakeLoginSpawner((request) => {
      if (request.method === "account/login/start") {
        serverLoginSeq += 1;
        return {
          result: {
            type: "chatgpt",
            loginId: `srv-redir-${serverLoginSeq}`,
            authUrl:
              "https://auth.openai.com/oauth/authorize?client_id=app_codex&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback&state=st-r",
          },
        };
      }
      return { result: {} };
    });

    let fetchHandler: (url: string, init?: RequestInit) => Promise<Response> = async () =>
      new Response("ok", { status: 200 });
    const fetchedCalls: Array<{ url: string; init?: RequestInit }> = [];
    const fakeFetch: typeof globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      fetchedCalls.push({ url, ...(init ? { init } : {}) });
      return fetchHandler(url, init);
    });

    const controller = new CodexAuthController({
      codexHome,
      authSlotsDir,
      scope: fakeScope.scope,
      environment: () => ({ PATH: process.env.PATH ?? "" }),
      resolveCodexExecutable: () => "/usr/local/bin/codex",
      spawnLoginConnection: spawner.spawn,
      fetch: fakeFetch,
      callbackSettleWaitMs: 50,
    });
    controllers.push(controller);

    // 1. Absolute loopback 302 -> http://127.0.0.1:1455/success?... triggers secondary GET and completes login.
    const started1 = await controller.handle({
      harnessId: CODEX_ID,
      action: "loginStart",
      methodId: CODEX_BROWSER_OAUTH_METHOD_ID,
      addAsNewSlot: true,
    });
    const loginId1 = started1.activeLogin!.loginId;
    const proc1 = spawner.processes[0]!;
    fetchHandler = async (url) => {
      if (url.includes("/auth/callback")) {
        return new Response(null, {
          status: 302,
          headers: { location: "http://127.0.0.1:1455/success?id_token=tok&plan=plus" },
        });
      }
      if (url === "http://127.0.0.1:1455/success?id_token=tok&plan=plus") {
        await writeFile(path.join(proc1.cwd, "auth.json"), authAbsRedirect, { mode: 0o600 });
        proc1.emitCompleted("srv-redir-1", true);
        return new Response("<html>ok</html>", { status: 200 });
      }
      if (url === "https://chatgpt.com/backend-api/wham/usage") {
        return new Response(
          JSON.stringify({
            plan_type: "plus",
            rate_limit: {
              primary_window: {
                used_percent: 5,
                limit_window_seconds: 18_000,
                reset_after_seconds: 3600,
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const outcome1 = await controller.handleWithOutcome({
      harnessId: CODEX_ID,
      action: "loginSubmit",
      loginId: loginId1,
      input: "http://localhost:1455/auth/callback?code=c1&state=st-r",
    });
    const loopback1 = fetchedCalls.filter((c) => c.url.startsWith("http://127.0.0.1"));
    expect(loopback1.map((c) => c.url)).toEqual([
      "http://127.0.0.1:1455/auth/callback?code=c1&state=st-r",
      "http://127.0.0.1:1455/success?id_token=tok&plan=plus",
    ]);
    expect(loopback1[1]!.init).toMatchObject({ method: "GET", redirect: "manual" });
    expect(outcome1.status.activeLogin?.state).toBe("succeeded");
    const addedAbsAccount = outcome1.status.accounts.find(
      (account) => account.email === "abs-redirect@example.com",
    );
    expect(addedAbsAccount).toBeTruthy();
    expect(addedAbsAccount?.cachedCredits?.usedPercent).toBe(5);

    // 2. Relative 302 -> /success?ok=1 succeeds.
    fetchedCalls.length = 0;
    const started2 = await controller.handle({
      harnessId: CODEX_ID,
      action: "loginStart",
      methodId: CODEX_BROWSER_OAUTH_METHOD_ID,
      addAsNewSlot: true,
    });
    const loginId2 = started2.activeLogin!.loginId;
    const proc2 = spawner.processes[1]!;
    fetchHandler = async (url) => {
      if (url.includes("/auth/callback")) {
        return new Response(null, {
          status: 302,
          headers: { location: "/success?ok=1" },
        });
      }
      if (url === "http://127.0.0.1:1455/success?ok=1") {
        await writeFile(path.join(proc2.cwd, "auth.json"), authRelRedirect, { mode: 0o600 });
        proc2.emitCompleted("srv-redir-2", true);
        return new Response("ok", { status: 200 });
      }
      if (url === "https://chatgpt.com/backend-api/wham/usage") {
        return new Response(
          JSON.stringify({
            plan_type: "pro",
            rate_limit: {
              primary_window: {
                used_percent: 10,
                limit_window_seconds: 18_000,
                reset_after_seconds: 3600,
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const outcome2 = await controller.handleWithOutcome({
      harnessId: CODEX_ID,
      action: "loginSubmit",
      loginId: loginId2,
      input: "http://localhost:1455/auth/callback?code=c2&state=st-r",
    });
    expect(
      fetchedCalls.filter((c) => c.url.startsWith("http://127.0.0.1")).map((c) => c.url),
    ).toEqual([
      "http://127.0.0.1:1455/auth/callback?code=c2&state=st-r",
      "http://127.0.0.1:1455/success?ok=1",
    ]);
    expect(outcome2.status.activeLogin?.state).toBe("succeeded");
    expect(
      outcome2.status.accounts.some((account) => account.email === "rel-redirect@example.com"),
    ).toBe(true);

    // 3. Invalid redirects (external host, wrong port, wrong path, non-http, credentials, missing Location),
    //    chained redirects, and /success HTTP 500 are all rejected.
    const started3 = await controller.handle({
      harnessId: CODEX_ID,
      action: "loginStart",
      methodId: CODEX_BROWSER_OAUTH_METHOD_ID,
      addAsNewSlot: true,
    });
    const loginId3 = started3.activeLogin!.loginId;

    for (const badLocation of [
      null,
      "http://evil.example:1455/success?ok=1",
      "https://127.0.0.1:1455/success?ok=1",
      "//evil.example:1455/success",
      "http://127.0.0.1:9999/success?ok=1",
      "http://127.0.0.1/success?ok=1",
      "http://127.0.0.1:1455/other?ok=1",
      "/success/extra?ok=1",
      "http://user:pass@127.0.0.1:1455/success",
    ]) {
      fetchedCalls.length = 0;
      fetchHandler = async () =>
        new Response(null, {
          status: 302,
          ...(badLocation !== null ? { headers: { location: badLocation } } : {}),
        });
      await expect(
        controller.handle({
          harnessId: CODEX_ID,
          action: "loginSubmit",
          loginId: loginId3,
          input: "http://localhost:1455/auth/callback?code=bad-redir",
        }),
      ).rejects.toThrow();
      expect(fetchedCalls).toHaveLength(1);
    }

    // Chained 302 on /success is rejected without following a third hop.
    fetchedCalls.length = 0;
    fetchHandler = async (url) => {
      if (url.includes("/auth/callback")) {
        return new Response(null, {
          status: 302,
          headers: { location: "http://[::1]:1455/success?hop=1" },
        });
      }
      return new Response(null, {
        status: 302,
        headers: { location: "http://127.0.0.1:1455/success?hop=2" },
      });
    };
    await expect(
      controller.handle({
        harnessId: CODEX_ID,
        action: "loginSubmit",
        loginId: loginId3,
        input: "http://localhost:1455/auth/callback?code=chained",
      }),
    ).rejects.toThrow(/unexpected redirect \(HTTP 302\)/u);
    expect(fetchedCalls.map((c) => c.url)).toEqual([
      "http://127.0.0.1:1455/auth/callback?code=chained",
      "http://127.0.0.1:1455/success?hop=1",
    ]);

    // HTTP 500 from /success is rejected.
    fetchedCalls.length = 0;
    fetchHandler = async (url) => {
      if (url.includes("/auth/callback")) {
        return new Response(null, {
          status: 302,
          headers: { location: "http://localhost:1455/success?err=1" },
        });
      }
      return new Response("boom", { status: 500 });
    };
    await expect(
      controller.handle({
        harnessId: CODEX_ID,
        action: "loginSubmit",
        loginId: loginId3,
        input: "http://localhost:1455/auth/callback?code=err500",
      }),
    ).rejects.toThrow(/HTTP 500/u);
    expect(fetchedCalls.map((c) => c.url)).toEqual([
      "http://127.0.0.1:1455/auth/callback?code=err500",
      "http://127.0.0.1:1455/success?err=1",
    ]);
  });

  it("refreshes file-backed ChatGPT standby slots read-only via wham/usage with two-stage reset credits and singleflight/cache", async () => {
    const root = await makeTempDir("cx-codex-standby-refresh-");
    const codexHome = path.join(root, "codex-home");
    const authSlotsDir = path.join(root, "auth-slots");
    await mkdir(codexHome, { recursive: true });

    const authActive = makeChatGptAuthJson({
      email: "active@example.test",
      sub: "u-active",
      accountId: "acc-active",
      plan: "team",
    });
    const authFree = makeChatGptAuthJson({
      email: "free@example.test",
      sub: "u-free",
      accountId: "acc-free",
      plan: "free",
    });
    const authTeamStandby = makeChatGptAuthJson({
      email: "team-standby@example.test",
      sub: "u-team-standby",
      accountId: "acc-team-standby",
      plan: "team",
    });

    const requestedUrls: Array<{ url: string; headers: Headers }> = [];
    const freeGate = Promise.withResolvers<void>();
    let holdFreeOnce = true;
    const mockFetch = vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = new Headers(init?.headers);
      requestedUrls.push({ url, headers });
      expect(init?.redirect).toBe("manual");
      expect(headers.get("originator")).toBe("codex_cli_rs");
      expect(headers.get("user-agent")).toContain("codex_cli_rs/");
      expect(headers.has("version")).toBe(false);

      const acctId = headers.get("chatgpt-account-id");
      if (url.endsWith("/wham/usage") && acctId === "acc-free") {
        if (holdFreeOnce) {
          holdFreeOnce = false;
          await freeGate.promise;
        }
        return new Response(
          JSON.stringify({
            plan_type: "free",
            rate_limit: {
              primary_window: {
                used_percent: 0,
                limit_window_seconds: 2_592_000,
                reset_after_seconds: 707_582,
              },
              secondary_window: null,
            },
            credits: {
              has_credits: true,
              unlimited: false,
              balance: "62103.0990500000",
            },
            rate_limit_reset_credits: { available_count: 0 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/wham/usage") && acctId === "acc-team-standby") {
        return new Response(
          JSON.stringify({
            plan_type: "team",
            rate_limit: {
              primary_window: {
                used_percent: 12,
                limit_window_seconds: 18_000,
                reset_at: 1_900_000_000,
              },
              secondary_window: {
                used_percent: 64,
                limit_window_seconds: 604_800,
                reset_at: 1_900_500_000,
              },
            },
            credits: { has_credits: false, unlimited: false, balance: null },
            rate_limit_reset_credits: { available_count: 1 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/wham/rate-limit-reset-credits") && acctId === "acc-team-standby") {
        return new Response(
          JSON.stringify({
            credits: [{ id: "card-1", status: "available", expires_at: 1_901_000_000 }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    });

    const fakeScope = createFakeScope({ type: "chatgpt", email: "active@example.test" });
    let nowMs = Date.UTC(2026, 11, 15, 10, 0, 0);
    const controller = new CodexAuthController({
      codexHome,
      authSlotsDir,
      scope: fakeScope.scope,
      environment: () => ({}),
      resolveCodexExecutable: () => "/usr/local/bin/codex",
      fetch: mockFetch,
      now: () => new Date(nowMs),
      standbyRefreshStaggerMs: 0,
      standbyRefreshRetryDelayMs: 0,
    });
    controllers.push(controller);

    // Seed three slots + one API key slot (API key must be skipped cleanly).
    await writeFile(path.join(codexHome, "auth.json"), authFree, { mode: 0o600 });
    const freeSlotId = (await controller.handle({ harnessId: CODEX_ID, action: "status" }))
      .activeAccountId!;
    await writeFile(path.join(codexHome, "auth.json"), authTeamStandby, { mode: 0o600 });
    const teamStandbyId = (await controller.handle({ harnessId: CODEX_ID, action: "status" }))
      .activeAccountId!;
    await writeFile(path.join(codexHome, "auth.json"), authActive, { mode: 0o600 });
    await controller.handle({ harnessId: CODEX_ID, action: "status" });
    await controller.handle({
      harnessId: CODEX_ID,
      action: "loginStart",
      methodId: CODEX_API_KEY_METHOD_ID,
      addAsNewSlot: true,
      secrets: { apiKey: "sk-test-standby-1234" },
    });

    // Plain status without refresh: true never calls wham/usage.
    expect(mockFetch).not.toHaveBeenCalled();

    // Concurrent single-slot refreshes for the same slot coalesce via singleflight.
    const [p1, p2] = [
      controller.handle({
        harnessId: CODEX_ID,
        action: "status",
        refresh: true,
        accountId: freeSlotId,
      }),
      controller.handle({
        harnessId: CODEX_ID,
        action: "status",
        refresh: true,
        accountId: freeSlotId,
      }),
    ];
    freeGate.resolve();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const freeAcc = r1.accounts.find((a) => a.id === freeSlotId);
    expect(freeAcc?.cachedCredits).toEqual({
      usedPercent: 0,
      periodType: "monthly",
      resetsAt: new Date((Math.floor(nowMs / 1_000) + 707_582) * 1_000).toISOString(),
      creditBalance: { balance: 62103.09905 },
    });
    expect(r2.accounts.find((a) => a.id === freeSlotId)?.cachedCredits).toEqual(
      freeAcc?.cachedCredits,
    );

    // Global refresh hits team standby + its second-stage reset-credits endpoint, while reusing free's 60s cache and skipping active & API key.
    const refreshedAll = await controller.handle({
      harnessId: CODEX_ID,
      action: "status",
      refresh: true,
    });
    expect(mockFetch).toHaveBeenCalledTimes(3); // +1 usage for team standby, +1 reset-credits detail
    const teamAcc = refreshedAll.accounts.find((a) => a.id === teamStandbyId);
    expect(teamAcc?.cachedCredits?.usedPercent).toBe(12);
    expect(teamAcc?.cachedCredits?.resetCredits).toEqual({
      availableCount: 1,
      nextExpiresAt: new Date(1_901_000_000 * 1_000).toISOString(),
      expiresAt: [new Date(1_901_000_000 * 1_000).toISOString()],
    });
    // Slot auth.json bytes remain strictly untouched.
    const storedFreeAuth = await readFile(
      path.join(authSlotsDir, "codex", "slots", freeSlotId, "auth.json"),
      "utf8",
    );
    expect(storedFreeAuth).toBe(authFree);
  });

  it("preserves cachedCredits on 401 (never refreshing tokens), 429 (honoring Retry-After), and Cloudflare HTML challenges", async () => {
    const root = await makeTempDir("cx-codex-standby-errors-");
    const codexHome = path.join(root, "codex-home");
    const authSlotsDir = path.join(root, "auth-slots");
    await mkdir(codexHome, { recursive: true });

    const authActive = makeChatGptAuthJson({
      email: "active@example.test",
      sub: "u-active",
      accountId: "acc-active",
      plan: "team",
    });
    const authStandby = makeChatGptAuthJson({
      email: "standby@example.test",
      sub: "u-standby",
      accountId: "acc-standby",
      plan: "free",
    });

    let mode: "ok" | "429" | "cf" | "401" = "ok";
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      // Must never call token refresh endpoint.
      expect(url).not.toContain("/oauth/token");
      if (mode === "ok") {
        return new Response(
          JSON.stringify({
            plan_type: "free",
            rate_limit: {
              primary_window: {
                used_percent: 20,
                limit_window_seconds: 2_592_000,
                reset_after_seconds: 1000,
              },
            },
            credits: { has_credits: true, unlimited: false, balance: "500" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (mode === "429") {
        return new Response("rate limited", {
          status: 429,
          headers: { "retry-after": "120" },
        });
      }
      if (mode === "cf") {
        return new Response("<!DOCTYPE html><html><title>Just a moment...</title></html>", {
          status: 403,
          headers: { "content-type": "text/html" },
        });
      }
      return new Response(JSON.stringify({ detail: "token_expired" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      });
    });

    let nowMs = Date.UTC(2026, 11, 15, 10, 0, 0);
    const controller = new CodexAuthController({
      codexHome,
      authSlotsDir,
      scope: createFakeScope({ type: "chatgpt", email: "active@example.test" }).scope,
      environment: () => ({}),
      resolveCodexExecutable: () => "/usr/local/bin/codex",
      fetch: mockFetch,
      now: () => new Date(nowMs),
      standbyRefreshCacheTtlMs: 1_000,
      standbyRefreshStaggerMs: 0,
      standbyRefreshRetryDelayMs: 0,
    });
    controllers.push(controller);

    await writeFile(path.join(codexHome, "auth.json"), authStandby, { mode: 0o600 });
    const standbyId = (await controller.handle({ harnessId: CODEX_ID, action: "status" }))
      .activeAccountId!;
    await writeFile(path.join(codexHome, "auth.json"), authActive, { mode: 0o600 });
    await controller.handle({ harnessId: CODEX_ID, action: "status" });

    // 1) Initial successful refresh populates cachedCredits.
    const initial = await controller.handle({
      harnessId: CODEX_ID,
      action: "status",
      refresh: true,
      accountId: standbyId,
    });
    const seededCredits = initial.accounts.find((a) => a.id === standbyId)?.cachedCredits;
    expect(seededCredits?.creditBalance).toEqual({ balance: 500 });

    // 2) HTTP 429 preserves cachedCredits and honors Retry-After: 120s.
    nowMs += 2_000;
    mode = "429";
    const after429 = await controller.handle({
      harnessId: CODEX_ID,
      action: "status",
      refresh: true,
      accountId: standbyId,
    });
    expect(after429.accounts.find((a) => a.id === standbyId)?.cachedCredits).toEqual(seededCredits);
    expect(after429.accounts.find((a) => a.id === standbyId)?.cachedQuotaSummary).toBeUndefined();
    const callsAfter429 = mockFetch.mock.calls.length;
    // Within Retry-After window (60s < 120s), another refresh must not hit network.
    nowMs += 60_000;
    await controller.handle({
      harnessId: CODEX_ID,
      action: "status",
      refresh: true,
      accountId: standbyId,
    });
    expect(mockFetch.mock.calls.length).toBe(callsAfter429);

    // 3) Cloudflare HTML challenge preserves cachedCredits.
    nowMs += 65_000;
    mode = "cf";
    const afterCf = await controller.handle({
      harnessId: CODEX_ID,
      action: "status",
      refresh: true,
      accountId: standbyId,
    });
    expect(afterCf.accounts.find((a) => a.id === standbyId)?.cachedCredits).toEqual(seededCredits);

    // 4) HTTP 401 preserves cachedCredits, sets sanitized expired summary, and keeps auth.json unchanged.
    nowMs += 2_000;
    mode = "401";
    const after401 = await controller.handle({
      harnessId: CODEX_ID,
      action: "status",
      refresh: true,
      accountId: standbyId,
    });
    const expiredAccount = after401.accounts.find((a) => a.id === standbyId);
    expect(expiredAccount?.cachedCredits).toEqual(seededCredits);
    expect(expiredAccount?.cachedQuotaSummary).toBe(CODEX_STANDBY_AUTH_EXPIRED_SUMMARY);
    const storedStandbyAuth = await readFile(
      path.join(authSlotsDir, "codex", "slots", standbyId, "auth.json"),
      "utf8",
    );
    expect(storedStandbyAuth).toBe(authStandby);
  });

  it("reports authChanged only when standby metadata changes and skips disk rewrite on 60s cache hit", async () => {
    const root = await makeTempDir("cx-codex-standby-outcome-");
    const codexHome = path.join(root, "codex-home");
    const authSlotsDir = path.join(root, "auth-slots");
    await mkdir(codexHome, { recursive: true });

    const authActive = makeChatGptAuthJson({
      email: "active@example.test",
      sub: "u-active",
      accountId: "acc-active",
      plan: "team",
    });
    const authStandby = makeChatGptAuthJson({
      email: "standby@example.test",
      sub: "u-standby",
      accountId: "acc-standby",
      plan: "free",
    });

    let mode: "ok" | "401" = "ok";
    const mockFetch = vi.fn<typeof fetch>(async () => {
      if (mode === "ok") {
        return new Response(
          JSON.stringify({
            plan_type: "free",
            rate_limit: {
              primary_window: {
                used_percent: 15,
                limit_window_seconds: 2_592_000,
                reset_after_seconds: 1000,
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ detail: "token_expired" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      });
    });

    let nowMs = Date.UTC(2026, 11, 15, 10, 0, 0);
    const controller = new CodexAuthController({
      codexHome,
      authSlotsDir,
      scope: createFakeScope({ type: "chatgpt", email: "active@example.test" }).scope,
      environment: () => ({}),
      resolveCodexExecutable: () => "/usr/local/bin/codex",
      fetch: mockFetch,
      now: () => new Date(nowMs),
      standbyRefreshStaggerMs: 0,
      standbyRefreshRetryDelayMs: 0,
    });
    controllers.push(controller);

    await writeFile(path.join(codexHome, "auth.json"), authStandby, { mode: 0o600 });
    const standbyId = (await controller.handle({ harnessId: CODEX_ID, action: "status" }))
      .activeAccountId!;
    await writeFile(path.join(codexHome, "auth.json"), authActive, { mode: 0o600 });
    await controller.handle({ harnessId: CODEX_ID, action: "status" });

    // 1. First refresh updates standby metadata -> authChanged: true, liveChanged: false.
    const first = await controller.handleWithOutcome({
      harnessId: CODEX_ID,
      action: "status",
      refresh: true,
      accountId: standbyId,
    });
    expect(first.authChanged).toBe(true);
    expect(first.liveChanged).toBe(false);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // 2. Cache hit within 60s -> authChanged: false and index.json is not rewritten.
    const indexPath = path.join(authSlotsDir, "codex", "index.json");
    const staleStamp = new Date(nowMs - 30_000);
    await utimes(indexPath, staleStamp, staleStamp);
    const mtimeBeforeCacheHit = (await stat(indexPath)).mtimeMs;

    nowMs += 10_000;
    const cached = await controller.handleWithOutcome({
      harnessId: CODEX_ID,
      action: "status",
      refresh: true,
      accountId: standbyId,
    });
    expect(cached.authChanged).toBe(false);
    expect(cached.liveChanged).toBe(false);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect((await stat(indexPath)).mtimeMs).toBe(mtimeBeforeCacheHit);

    // 3. After 60s TTL, transition to 401 updates cachedQuotaSummary -> authChanged: true.
    nowMs += 60_000;
    mode = "401";
    const expired = await controller.handleWithOutcome({
      harnessId: CODEX_ID,
      action: "status",
      refresh: true,
      accountId: standbyId,
    });
    expect(expired.authChanged).toBe(true);
    expect(expired.liveChanged).toBe(false);
    expect(mockFetch).toHaveBeenCalledTimes(2);

    // 4. After another 60s TTL, repeated 401 leaves metadata unchanged -> authChanged: false & no rewrite.
    await utimes(indexPath, staleStamp, staleStamp);
    const mtimeBeforeNoop401 = (await stat(indexPath)).mtimeMs;
    nowMs += 65_000;
    const repeated401 = await controller.handleWithOutcome({
      harnessId: CODEX_ID,
      action: "status",
      refresh: true,
      accountId: standbyId,
    });
    expect(repeated401.authChanged).toBe(false);
    expect(repeated401.liveChanged).toBe(false);
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect((await stat(indexPath)).mtimeMs).toBe(mtimeBeforeNoop401);
  });

  it("isolates stale in-flight standby refreshes across re-login and slot switch, and clears expired summary on re-login", async () => {
    const root = await makeTempDir("cx-codex-standby-generation-");
    const codexHome = path.join(root, "codex-home");
    const authSlotsDir = path.join(root, "auth-slots");
    await mkdir(codexHome, { recursive: true });

    const authActive = makeChatGptAuthJson({
      email: "active@example.test",
      sub: "u-active",
      accountId: "acc-active",
      plan: "team",
      refreshToken: "rt-active-1",
    });
    const authStandbyV1 = makeChatGptAuthJson({
      email: "standby@example.test",
      sub: "u-standby",
      accountId: "acc-standby",
      plan: "free",
      refreshToken: "rt-standby-v1",
    });
    const authStandbyV2 = makeChatGptAuthJson({
      email: "standby@example.test",
      sub: "u-standby",
      accountId: "acc-standby",
      plan: "free",
      refreshToken: "rt-standby-v2",
    });

    const fakeScope = createFakeScope({ type: "chatgpt", email: "active@example.test" });
    const spawner = createFakeLoginSpawner((request) => {
      if (request.method === "account/login/start") {
        return {
          result: {
            type: "chatgptDeviceCode",
            loginId: "srv-relogin-standby",
            verificationUrl: "https://auth.openai.com/codex/device",
            userCode: "RELOG-1234",
          },
        };
      }
      return { result: {} };
    });

    const stale401Gate = Promise.withResolvers<void>();
    const switchRaceGate = Promise.withResolvers<void>();
    let fetchMode:
      "initial-401" | "block-stale-401" | "transient-503" | "block-switch-race" | "ok-fresh" =
      "initial-401";

    const mockFetch = vi.fn<typeof fetch>(async () => {
      if (fetchMode === "initial-401") {
        return new Response(JSON.stringify({ detail: "expired" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
      if (fetchMode === "block-stale-401") {
        await stale401Gate.promise;
        return new Response(JSON.stringify({ detail: "stale_401" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
      if (fetchMode === "transient-503") {
        return new Response("unavailable", { status: 503 });
      }
      if (fetchMode === "block-switch-race") {
        await switchRaceGate.promise;
        return new Response(
          JSON.stringify({
            plan_type: "free",
            credits: { has_credits: true, unlimited: false, balance: "222" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          plan_type: "free",
          credits: { has_credits: true, unlimited: false, balance: "999" },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    let nowMs = Date.UTC(2026, 11, 15, 10, 0, 0);
    const controller = new CodexAuthController({
      codexHome,
      authSlotsDir,
      scope: fakeScope.scope,
      environment: () => ({ PATH: process.env.PATH ?? "" }),
      resolveCodexExecutable: () => "/usr/local/bin/codex",
      spawnLoginConnection: spawner.spawn,
      fetch: mockFetch,
      now: () => new Date(nowMs),
      standbyRefreshStaggerMs: 0,
      standbyRefreshRetryDelayMs: 0,
    });
    controllers.push(controller);

    await writeFile(path.join(codexHome, "auth.json"), authStandbyV1, { mode: 0o600 });
    const standbyId = (await controller.handle({ harnessId: CODEX_ID, action: "status" }))
      .activeAccountId!;
    await writeFile(path.join(codexHome, "auth.json"), authActive, { mode: 0o600 });
    const activeId = (await controller.handle({ harnessId: CODEX_ID, action: "status" }))
      .activeAccountId!;

    // Seed expired summary via initial 401.
    const afterInitial401 = await controller.handle({
      harnessId: CODEX_ID,
      action: "status",
      refresh: true,
      accountId: standbyId,
    });
    expect(afterInitial401.accounts.find((a) => a.id === standbyId)?.cachedQuotaSummary).toBe(
      CODEX_STANDBY_AUTH_EXPIRED_SUMMARY,
    );

    // Advance past 60s cache TTL, start a stale refresh that blocks on stale401Gate.
    nowMs += 65_000;
    fetchMode = "block-stale-401";
    const staleRefreshPromise = controller.handleWithOutcome({
      harnessId: CODEX_ID,
      action: "status",
      refresh: true,
      accountId: standbyId,
    });
    await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2));

    // Re-login the standby slot while staleRefreshPromise is in flight; follow-up probe hits transient 503.
    fetchMode = "transient-503";
    const relogin = await controller.handle({
      harnessId: CODEX_ID,
      action: "loginStart",
      methodId: CODEX_DEVICE_CODE_METHOD_ID,
      addAsNewSlot: true,
    });
    const proc = spawner.processes[0]!;
    await writeFile(path.join(proc.cwd, "auth.json"), authStandbyV2, { mode: 0o600 });
    proc.emitCompleted("srv-relogin-standby", true);
    await vi.waitFor(() => expect(proc.stopped).toBe(true));
    const afterRelogin = await controller.handle({
      harnessId: CODEX_ID,
      action: "loginStatus",
      loginId: relogin.activeLogin!.loginId,
    });
    expect(
      afterRelogin.accounts.find((a) => a.id === standbyId)?.cachedQuotaSummary,
    ).toBeUndefined();

    // Release stale 401: it must be discarded and must not reinstate expired summary or cache.
    stale401Gate.resolve();
    const staleOutcome = await staleRefreshPromise;
    expect(staleOutcome.authChanged).toBe(false);
    const statusAfterStale = await controller.handle({ harnessId: CODEX_ID, action: "status" });
    expect(
      statusAfterStale.accounts.find((a) => a.id === standbyId)?.cachedQuotaSummary,
    ).toBeUndefined();

    // Start another standby refresh and switch to that slot before it resolves.
    fetchMode = "block-switch-race";
    const switchRacePromise = controller.handleWithOutcome({
      harnessId: CODEX_ID,
      action: "status",
      refresh: true,
      accountId: standbyId,
    });
    await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(4));

    fakeScope.setAccountReadResult({ type: "chatgpt", email: "standby@example.test" });
    await controller.handle({
      harnessId: CODEX_ID,
      action: "switchAccount",
      accountId: standbyId,
    });

    switchRaceGate.resolve();
    const raceOutcome = await switchRacePromise;
    expect(raceOutcome.authChanged).toBe(false);

    // Switch back to activeId and verify stale 222 result was neither cached nor persisted.
    fakeScope.setAccountReadResult({ type: "chatgpt", email: "active@example.test" });
    await controller.handle({
      harnessId: CODEX_ID,
      action: "switchAccount",
      accountId: activeId,
    });
    const beforeFresh = await controller.handle({ harnessId: CODEX_ID, action: "status" });
    expect(beforeFresh.accounts.find((a) => a.id === standbyId)?.cachedCredits).toBeUndefined();

    fetchMode = "ok-fresh";
    const freshOutcome = await controller.handleWithOutcome({
      harnessId: CODEX_ID,
      action: "status",
      refresh: true,
      accountId: standbyId,
    });
    expect(freshOutcome.authChanged).toBe(true);
    expect(
      freshOutcome.status.accounts.find((a) => a.id === standbyId)?.cachedCredits?.creditBalance,
    ).toEqual({ balance: 999 });
  });

  it("cancels unconsumed response body streams on 401, 429, and 3xx responses in fetchCodexWhamUsage", async () => {
    const { fetchCodexWhamUsage } = await import("../src/account/codex-wham-client.js");
    for (const status of [401, 429, 302] as const) {
      let cancelled = false;
      const body = new ReadableStream({
        cancel() {
          cancelled = true;
        },
      });
      const response = new Response(body, {
        status,
        headers: status === 429 ? { "retry-after": "30" } : {},
      });
      const textSpy = vi.spyOn(response, "text");
      const result = await fetchCodexWhamUsage({
        accessToken: "tok",
        accountId: "acc",
        fetchImpl: async () => response,
      });
      expect(cancelled).toBe(true);
      expect(textSpy).not.toHaveBeenCalled();
      if (status === 401) expect(result).toEqual({ kind: "auth_expired" });
      if (status === 429) expect(result).toEqual({ kind: "rate_limited", retryAfterMs: 30_000 });
      if (status === 302) expect(result).toEqual({ kind: "transient", reason: "redirect" });
    }
  });

  it("surfaces sanitized account/read RPC error code/message without leaking secrets and distinguishes non-object results", async () => {
    const root = await makeTempDir("cx-codex-verify-err-");
    const codexHome = path.join(root, "codex-home");
    const authSlotsDir = path.join(root, "auth-slots");
    await mkdir(codexHome, { recursive: true });

    const authA = makeChatGptAuthJson({
      email: "alice@example.com",
      sub: "u-alice",
      accountId: "acc-alice",
    });
    const authB = makeChatGptAuthJson({
      email: "bob@example.com",
      sub: "u-bob",
      accountId: "acc-bob",
    });

    const fakeScope = createFakeScope({
      type: "chatgpt",
      email: "alice@example.com",
    });
    const controller = new CodexAuthController({
      codexHome,
      authSlotsDir,
      scope: fakeScope.scope,
      environment: () => ({}),
      resolveCodexExecutable: () => "/usr/local/bin/codex",
    });
    controllers.push(controller);

    await writeFile(path.join(codexHome, "auth.json"), authB, { mode: 0o600 });
    const slotBId = (await controller.handle({ harnessId: CODEX_ID, action: "status" }))
      .activeAccountId!;
    await writeFile(path.join(codexHome, "auth.json"), authA, { mode: 0o600 });
    await controller.handle({ harnessId: CODEX_ID, action: "status" });

    const leakedJwt = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEyMyJ9.signature123456";
    const leakedBearer = "Bearer top-secret-bearer-token-value";
    const leakedRefresh = "refresh_token=rt_super_secret_token_9876543210abcdef1234";
    let accountReadCalls = 0;
    fakeScope.controlRequest.mockImplementation(async (method: string) => {
      if (method === "account/read") {
        accountReadCalls += 1;
        if (accountReadCalls === 1) {
          return {
            error: {
              code: -32001,
              message: `Token exchange failed: ${leakedBearer} ${leakedJwt} ${leakedRefresh}`,
            },
          };
        }
        return {
          result: {
            account: { type: "chatgpt", email: "alice@example.com", planType: "plus" },
            requiresOpenaiAuth: true,
          },
        };
      }
      return { result: {} };
    });

    let rpcFailure: Error | undefined;
    try {
      await controller.handle({ harnessId: CODEX_ID, action: "switchAccount", accountId: slotBId });
    } catch (error) {
      rpcFailure = error as Error;
    }
    expect(rpcFailure).toBeDefined();
    expect(rpcFailure!.message).toContain("account/read");
    expect(rpcFailure!.message).toContain("-32001");
    expect(rpcFailure!.message).toContain("Token exchange failed");
    expect(rpcFailure!.message).toContain("[redacted]");
    expect(rpcFailure!.message).not.toContain("top-secret-bearer-token-value");
    expect(rpcFailure!.message).not.toContain("eyJhbGci");
    expect(rpcFailure!.message).not.toContain("rt_super_secret_token");
    expect(rpcFailure!.message).not.toContain("rollback incomplete");
    expect(await readFile(path.join(codexHome, "auth.json"), "utf8")).toBe(authA);

    // Non-object result is distinguished from JSON-RPC error.
    accountReadCalls = 0;
    fakeScope.controlRequest.mockImplementation(async (method: string) => {
      if (method === "account/read") {
        accountReadCalls += 1;
        if (accountReadCalls === 1) {
          return { result: "unexpected-string" };
        }
        return {
          result: {
            account: { type: "chatgpt", email: "alice@example.com", planType: "plus" },
            requiresOpenaiAuth: true,
          },
        };
      }
      return { result: {} };
    });

    await expect(
      controller.handle({ harnessId: CODEX_ID, action: "switchAccount", accountId: slotBId }),
    ).rejects.toThrow(/invalid non-object result/u);
    expect(await readFile(path.join(codexHome, "auth.json"), "utf8")).toBe(authA);
  });

  it("holds ready barrier during switch verification and rollback so NativeAccountObserver never broadcasts account/updated(null)", async () => {
    const root = await makeTempDir("cx-codex-observer-barrier-");
    const codexHome = path.join(root, "codex-home");
    const authSlotsDir = path.join(root, "auth-slots");
    await mkdir(codexHome, { recursive: true });

    const authA = makeChatGptAuthJson({
      email: "alice@example.com",
      sub: "u-alice",
      accountId: "acc-alice",
      plan: "plus",
    });
    const authB = makeChatGptAuthJson({
      email: "bob@example.com",
      sub: "u-bob",
      accountId: "acc-bob",
      plan: "plus",
    });

    let failTargetAccountRead = true;
    const notifications: Array<{ method: string; params: JsonObject }> = [];
    const gatePhasesDuringAccountRead: string[] = [];
    let scopeRef: OfficialRuntimeScope | undefined;

    const scope = new OfficialRuntimeScope({
      permanentHome: codexHome,
      diagnosticOutput: new PassThrough(),
      createBackend: (): OwnedOfficialBackend => {
        const exit = Promise.withResolvers<OfficialAppServerExit>();
        let authAtStart = "";
        let connection: OfficialAppServerConnection | undefined;
        return {
          closed: exit.promise,
          async start() {
            authAtStart = await readFile(path.join(codexHome, "auth.json"), "utf8");
          },
          async connect() {
            const stdin = new PassThrough();
            const stdout = new PassThrough();
            const stderr = new PassThrough();
            const connClosed = Promise.withResolvers<OfficialAppServerExit>();
            let buffer = "";
            stdin.on("data", (chunk: Buffer) => {
              buffer += chunk.toString("utf8");
              let idx: number;
              while ((idx = buffer.indexOf("\n")) >= 0) {
                const line = buffer.slice(0, idx);
                buffer = buffer.slice(idx + 1);
                if (!line.trim()) continue;
                const msg = JSON.parse(line) as JsonObject;
                if (msg.method === "initialized") continue;
                if (msg.method === "initialize") {
                  stdout.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`);
                  continue;
                }
                if (msg.method === "config/read") {
                  stdout.write(
                    `${JSON.stringify({ id: msg.id, result: { config: { cli_auth_credentials_store: "file" } } })}\n`,
                  );
                  continue;
                }
                if (msg.method === "account/read") {
                  gatePhasesDuringAccountRead.push(scopeRef!.gate.phase);
                  const parsed = parseCodexAuthBytes(Buffer.from(authAtStart, "utf8"));
                  if (
                    failTargetAccountRead &&
                    parsed?.kind === "chatgpt" &&
                    parsed.email === "bob@example.com"
                  ) {
                    stdout.write(
                      `${JSON.stringify({ id: msg.id, result: { account: null, requiresOpenaiAuth: true } })}\n`,
                    );
                    continue;
                  }
                  const account =
                    parsed?.kind === "chatgpt"
                      ? {
                          type: "chatgpt",
                          email: parsed.email,
                          planType: parsed.plan ?? "plus",
                        }
                      : null;
                  stdout.write(
                    `${JSON.stringify({ id: msg.id, result: { account, requiresOpenaiAuth: true } })}\n`,
                  );
                }
              }
            });
            connection = {
              stdin,
              stdout,
              stderr,
              closed: connClosed.promise,
              close() {
                stdout.end();
                connClosed.resolve({ code: 0, signal: null });
              },
            };
            return connection;
          },
          async stop() {
            connection?.close();
            exit.resolve({ code: 0, signal: null });
          },
        };
      },
    });
    scopeRef = scope;

    const management = scope.owner.attachManagement(async () => {});
    management.configure({
      clientInfo: { name: "codexhost_test", version: "1" },
      capabilities: { experimentalApi: true },
    });

    const observer = new NativeAccountObserver({
      control: { refresh: undefined },
      scope,
      notify: async (method, params) => {
        notifications.push({ method, params });
      },
      diagnose: () => undefined,
    });

    const controller = new CodexAuthController({
      codexHome,
      authSlotsDir,
      scope,
      environment: () => ({}),
      resolveCodexExecutable: () => "/usr/local/bin/codex",
    });
    controllers.push(controller);

    try {
      await writeFile(path.join(codexHome, "auth.json"), authB, { mode: 0o600 });
      const slotBId = (await controller.handle({ harnessId: CODEX_ID, action: "status" }))
        .activeAccountId!;
      await writeFile(path.join(codexHome, "auth.json"), authA, { mode: 0o600 });
      await controller.handle({ harnessId: CODEX_ID, action: "status" });

      await scope.start();
      observer.initialized(scope.owner.generation);

      // 1. Target returns account: null -> rolled back under barrier; observer must NEVER emit authMode: null.
      await expect(
        controller.handle({ harnessId: CODEX_ID, action: "switchAccount", accountId: slotBId }),
      ).rejects.toThrow(/did not activate the target account/u);

      await vi.waitFor(() => {
        expect(notifications.some((n) => n.method === "account/updated")).toBe(true);
      });
      expect(
        notifications.filter((n) => n.method === "account/updated" && n.params.authMode === null),
      ).toEqual([]);
      expect(notifications.at(-1)).toEqual({
        method: "account/updated",
        params: { authMode: "chatgpt", planType: "plus" },
      });
      // First two account/read calls (target verification + restored verification) ran while gate was still unavailable.
      expect(gatePhasesDuringAccountRead.slice(0, 2)).toEqual(["unavailable", "unavailable"]);
      expect(await readFile(path.join(codexHome, "auth.json"), "utf8")).toBe(authA);

      // 2. Successful switch holds gate unavailable during verification, then broadcasts verified target.
      notifications.length = 0;
      gatePhasesDuringAccountRead.length = 0;
      failTargetAccountRead = false;

      const switched = await controller.handle({
        harnessId: CODEX_ID,
        action: "switchAccount",
        accountId: slotBId,
      });
      expect(switched.activeAccountId).toBe(slotBId);
      await vi.waitFor(() => {
        expect(notifications).toEqual([
          { method: "account/updated", params: { authMode: "chatgpt", planType: "plus" } },
        ]);
      });
      expect(gatePhasesDuringAccountRead[0]).toBe("unavailable");
      expect(scope.gate.phase).toBe("ready");
    } finally {
      observer.close();
      management.close();
      await scope.close();
    }
  });

  it("reports rollback failures explicitly instead of swallowing them, and safely clears auth.json when rolling back from no prior login", async () => {
    const root = await makeTempDir("cx-codex-rollback-explicit-");
    const codexHome = path.join(root, "codex-home");
    const authSlotsDir = path.join(root, "auth-slots");
    await mkdir(codexHome, { recursive: true });

    const authA = makeChatGptAuthJson({
      email: "alice@example.com",
      sub: "u-alice",
      accountId: "acc-alice",
    });
    const authB = makeChatGptAuthJson({
      email: "bob@example.com",
      sub: "u-bob",
      accountId: "acc-bob",
    });

    let diagnosticLog = "";
    const diagnosticOutput = new PassThrough();
    diagnosticOutput.on("data", (chunk: Buffer) => {
      diagnosticLog += chunk.toString("utf8");
    });

    const fakeScope = createFakeScope({
      type: "chatgpt",
      email: "alice@example.com",
    });
    const controller = new CodexAuthController({
      codexHome,
      authSlotsDir,
      scope: fakeScope.scope,
      diagnosticOutput,
      environment: () => ({}),
      resolveCodexExecutable: () => "/usr/local/bin/codex",
    });
    controllers.push(controller);

    await writeFile(path.join(codexHome, "auth.json"), authB, { mode: 0o600 });
    const slotBId = (await controller.handle({ harnessId: CODEX_ID, action: "status" }))
      .activeAccountId!;
    await writeFile(path.join(codexHome, "auth.json"), authA, { mode: 0o600 });
    await controller.handle({ harnessId: CODEX_ID, action: "status" });

    // Case 1: Target start fails AND rollback restart also fails -> rollback failure is surfaced + logged.
    fakeScope.start
      .mockRejectedValueOnce(new Error("target start boom"))
      .mockRejectedValueOnce(new Error("rollback restart crashed Bearer secret-token-123"));

    let combinedError: Error | undefined;
    try {
      await controller.handle({ harnessId: CODEX_ID, action: "switchAccount", accountId: slotBId });
    } catch (error) {
      combinedError = error as Error;
    }
    expect(combinedError).toBeDefined();
    expect(combinedError!.message).toContain("target start boom");
    expect(combinedError!.message).toContain("rollback incomplete");
    expect(combinedError!.message).toContain("rollback restart crashed");
    expect(combinedError!.message).not.toContain("secret-token-123");
    expect(diagnosticLog).toContain("rollback incomplete");
    expect(diagnosticLog).not.toContain("secret-token-123");
    expect(await readFile(path.join(codexHome, "auth.json"), "utf8")).toBe(authA);

    // Case 1b: Long primary error (>512 chars) still preserves the rollback-incomplete suffix within budget.
    fakeScope.start
      .mockRejectedValueOnce(new Error("x".repeat(600)))
      .mockRejectedValueOnce(new Error("rollback restart crashed"));
    let longPrimaryError: Error | undefined;
    try {
      await controller.handle({ harnessId: CODEX_ID, action: "switchAccount", accountId: slotBId });
    } catch (error) {
      longPrimaryError = error as Error;
    }
    expect(longPrimaryError).toBeDefined();
    expect(longPrimaryError!.message.length).toBeLessThanOrEqual(512);
    expect(longPrimaryError!.message).toContain("rollback incomplete");
    expect(longPrimaryError!.message).toContain("rollback restart crashed");

    // Case 2: No pre-existing live auth.json (backupRaw === null) -> failed switch cleanly removes live auth.json.
    await rm(path.join(codexHome, "auth.json"), { force: true });
    fakeScope.setAccountReadResult(null);
    let noBackupError: Error | undefined;
    try {
      await controller.handle({ harnessId: CODEX_ID, action: "switchAccount", accountId: slotBId });
    } catch (error) {
      noBackupError = error as Error;
    }
    expect(noBackupError).toBeDefined();
    expect(noBackupError!.message).toContain("did not activate the target account");
    expect(noBackupError!.message).not.toContain("rollback incomplete");
    await expect(stat(path.join(codexHome, "auth.json"))).rejects.toThrow();
    const statusAfter = await controller.handle({ harnessId: CODEX_ID, action: "status" });
    expect(statusAfter.authenticated).toBe(false);
    expect(statusAfter.activeAccountId).toBeUndefined();
  });

  it("refuses switch before touching auth.json when live config/read reports non-file store or target ChatGPT slot is incomplete", async () => {
    const root = await makeTempDir("cx-codex-prechecks-");
    const codexHome = path.join(root, "codex-home");
    const authSlotsDir = path.join(root, "auth-slots");
    await mkdir(codexHome, { recursive: true });

    const authA = makeChatGptAuthJson({
      email: "alice@example.com",
      sub: "u-alice",
      accountId: "acc-alice",
    });
    const authB = makeChatGptAuthJson({
      email: "bob@example.com",
      sub: "u-bob",
      accountId: "acc-bob",
    });

    const fakeScope = createFakeScope({
      type: "chatgpt",
      email: "alice@example.com",
    });
    const controller = new CodexAuthController({
      codexHome,
      authSlotsDir,
      scope: fakeScope.scope,
      environment: () => ({}),
      resolveCodexExecutable: () => "/usr/local/bin/codex",
    });
    controllers.push(controller);

    await writeFile(path.join(codexHome, "auth.json"), authB, { mode: 0o600 });
    const slotBId = (await controller.handle({ harnessId: CODEX_ID, action: "status" }))
      .activeAccountId!;
    await writeFile(path.join(codexHome, "auth.json"), authA, { mode: 0o600 });
    await controller.handle({ harnessId: CODEX_ID, action: "status" });

    // 1. config.toml is absent, but live config/read reports cli_auth_credentials_store = "auto".
    fakeScope.controlRequest.mockImplementation(async (method: string) => {
      if (method === "config/read") {
        return { result: { config: { cli_auth_credentials_store: "auto" } } };
      }
      return { result: { account: { type: "chatgpt", email: "alice@example.com" } } };
    });

    await expect(
      controller.handle({ harnessId: CODEX_ID, action: "switchAccount", accountId: slotBId }),
    ).rejects.toThrow(/config\/read.*cli_auth_credentials_store = "file"/u);
    expect(fakeScope.stop).not.toHaveBeenCalled();
    expect(await readFile(path.join(codexHome, "auth.json"), "utf8")).toBe(authA);

    // 2. Restore file mode in config/read, then corrupt slot B to omit refresh_token -> refused before stop/write.
    fakeScope.controlRequest.mockImplementation(async (method: string) => {
      if (method === "config/read") {
        return { result: { config: { cli_auth_credentials_store: "file" } } };
      }
      return { result: { account: { type: "chatgpt", email: "bob@example.com" } } };
    });
    const incompleteSlotB = JSON.stringify({
      auth_mode: "chatgpt",
      tokens: {
        access_token: makeJwt({ sub: "u-bob" }),
        id_token: makeJwt({ sub: "u-bob", email: "bob@example.com" }),
      },
    });
    await writeFile(
      path.join(authSlotsDir, "codex", "slots", slotBId, "auth.json"),
      incompleteSlotB,
      { mode: 0o600 },
    );

    await expect(
      controller.handle({ harnessId: CODEX_ID, action: "switchAccount", accountId: slotBId }),
    ).rejects.toThrow(/tokens\.refresh_token/u);
    expect(fakeScope.stop).not.toHaveBeenCalled();
    expect(await readFile(path.join(codexHome, "auth.json"), "utf8")).toBe(authA);
  });
});
