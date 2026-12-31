import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";

import { createAuthSlotStore } from "@codexhost/harness-adapter";
import { FakeHarnessAdapter } from "@codexhost/harness-adapter/testing";
import { startHarnessBrokerServer } from "@codexhost/harness-broker";
import { harnessAuthStatusSchema, harnessIdSchema } from "@codexhost/shared-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formatAntigravityTierPlan, probeAntigravityAcpTier } from "../src/quota.js";

import {
  ANTIGRAVITY_KEYRING_ACCOUNT,
  ANTIGRAVITY_KEYRING_SERVICE,
  ANTIGRAVITY_OAUTH_METHOD_ID,
  ANTIGRAVITY_UNIFIED_KEYRING_ACCOUNT,
  AntigravityAdapter,
  AntigravityAuthController,
  AntigravityAuthStorage,
  AntigravityKeyringError,
  GO_KEYRING_BASE64_PREFIX,
  GO_KEYRING_ENCODED_PREFIX,
  antigravitySlotKeychainService,
  antigravityUnifiedSessionMarkerPath,
  buildAntigravitySecurityUpsertCommand,
  decodeAntigravityKeyringPayload,
  decodeJwtEmail,
  detectActiveExternalAntigravityWriters,
  detectAntigravityEnvOverrides,
  encodeGoKeyringBase64,
  extractAntigravityEmail,
  type AntigravityCommandOutput,
  type AntigravityOAuthTokenPayload,
  type AntigravityProcessRunner,
} from "../src/index.js";
import { defaultAntigravityProcessRunner } from "../src/antigravity-auth-storage.js";
import { createHarnessAdapter } from "../src/plugin.js";

const agyId = harnessIdSchema.parse("antigravity");

function makeJwtWithEmail(email: string): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ sub: "123", email })).toString("base64url");
  return `${header}.${payload}.sig`;
}

interface MockKeyring {
  items: Map<string, string>;
  writeCalls: Array<{
    command: string;
    args: readonly string[];
    stdin?: string;
    service?: string;
  }>;
  forcedReadErrorCode?: number;
  tamperReadAfterNextLiveWrite?: () => string;
  runner: AntigravityProcessRunner;
}

function createMockMacKeyring(): MockKeyring {
  const items = new Map<string, string>();
  const writeCalls: Array<{
    command: string;
    args: readonly string[];
    stdin?: string;
    service?: string;
  }> = [];
  let armedTamper: (() => string) | undefined;

  const state: MockKeyring = {
    items,
    writeCalls,
    runner: async (command, args, options = {}): Promise<AntigravityCommandOutput> => {
      if (command === "/usr/bin/security" && args[0] === "find-generic-password") {
        if (state.forcedReadErrorCode !== undefined) {
          return {
            exitCode: state.forcedReadErrorCode,
            stdout: "",
            stderr: `security: error ${state.forcedReadErrorCode}`,
          };
        }
        const service = args[args.indexOf("-s") + 1] ?? "";
        const account = args[args.indexOf("-a") + 1] ?? "";
        if (
          service === ANTIGRAVITY_KEYRING_SERVICE &&
          account === ANTIGRAVITY_KEYRING_ACCOUNT &&
          armedTamper
        ) {
          const fn = armedTamper;
          armedTamper = undefined;
          return { exitCode: 0, stdout: `${fn()}\n`, stderr: "" };
        }
        const value = items.get(`${service}\0${account}`);
        if (value === undefined) {
          return { exitCode: 44, stdout: "", stderr: "not found" };
        }
        return { exitCode: 0, stdout: `${value}\n`, stderr: "" };
      }
      if (command === "/usr/bin/security" && args[0] === "-i") {
        const line = (options.stdin ?? "").trim();
        const match = /^add-generic-password -U -s '([^']+)' -a '([^']+)' -w '([^']+)'$/u.exec(
          line,
        );
        const matchedService = match?.[1];
        writeCalls.push({
          command,
          args,
          ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
          ...(matchedService !== undefined ? { service: matchedService } : {}),
        });
        if (!match) {
          return { exitCode: 1, stdout: "", stderr: "security: syntax error" };
        }
        const [, service, account, value] = match;
        items.set(`${service}\0${account}`, value!);
        if (
          service === ANTIGRAVITY_KEYRING_SERVICE &&
          account === ANTIGRAVITY_KEYRING_ACCOUNT &&
          state.tamperReadAfterNextLiveWrite
        ) {
          armedTamper = state.tamperReadAfterNextLiveWrite;
          state.tamperReadAfterNextLiveWrite = undefined;
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (command === "/usr/bin/security" && args[0] === "delete-generic-password") {
        const service = args[args.indexOf("-s") + 1] ?? "";
        const account = args[args.indexOf("-a") + 1] ?? "";
        const key = `${service}\0${account}`;
        if (!items.has(key)) {
          return { exitCode: 44, stdout: "", stderr: "not found" };
        }
        items.delete(key);
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: `unsupported: ${command} ${args.join(" ")}` };
    },
  };
  return state;
}

class FakeChildProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = 888888;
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

describe("Antigravity auth storage & Keyring codecs", () => {
  it.runIf(process.platform === "win32")(
    "switches Windows credentials without overwriting the standby account",
    async () => {
      const home = await makeTempDir("cx-agy-win-");
      const store = createAuthSlotStore({ harnessId: agyId, authSlotsDir: home });
      const prefix = `codexhost.test.${randomUUID()}.`;
      const runCommand: AntigravityProcessRunner = (command, args, options) => {
        // Isolate every native operation, including live reads and logout, from the user's AGY.
        const [action, service, account, data] = options!.stdin!.split("\n");
        return defaultAntigravityProcessRunner(command, args, {
          stdin: `${action}\n${prefix}${service}\n${account}\n${data}\n`,
        });
      };
      const dependencies = { homeDirectory: home, runCommand };
      const storage = new AntigravityAuthStorage({}, dependencies);
      const controller = new AntigravityAuthController({
        environment: { HOME: home },
        authSlotsDir: home,
        hasActiveTurn: () => false,
        closeIdleSessions: vi.fn(async () => undefined),
        onAuthChanged: vi.fn(),
        dependencies: { storage: dependencies },
      });
      const a = { id_token_email: "a@example.com", refresh_token: "本地" };
      const b = { id_token_email: "b@example.com", refresh_token: "standby", unified: true };
      const slotB = randomUUID();
      let slotA: string | undefined;
      try {
        await storage.writeLiveCredential(a);
        const status = await controller.handle({ harnessId: agyId, action: "status" });
        slotA = status.activeAccountId;
        expect(status.accounts[0]?.email).toBe(a.id_token_email);
        await expect(storage.loadSlotPayload(store, slotA!)).rejects.toThrow(/missing/);
        await storage.saveSlotPayload(store, slotB, b);
        const index = await store.readIndex();
        index.slots.push({ ...index.slots[0]!, id: slotB, email: b.id_token_email });
        await store.writeIndex(index);
        const switched = await controller.handle({
          harnessId: agyId,
          action: "switchAccount",
          accountId: slotB,
        });
        expect(switched.activeAccountId).toBe(slotB);
        expect(await storage.readLiveCredential()).toEqual(b);
        expect(await storage.loadSlotPayload(store, slotA!)).toEqual(a);
        await expect(
          storage.writeLiveCredential({ refresh_token: "界".repeat(900) }),
        ).rejects.toThrow(/2560/);
        expect(await storage.readLiveCredential()).toEqual(b);
      } finally {
        await controller.dispose();
        await storage.deleteLiveCredential();
        await storage.deleteSlotPayload(store, slotB);
        if (slotA) await storage.deleteSlotPayload(store, slotA);
      }
      expect(await storage.readLiveCredential()).toBeNull();
      await expect(storage.loadSlotPayload(store, slotB)).rejects.toThrow(/missing/);
    },
  );

  it("encodes go-keyring-base64 via security -i stdin and decodes go-keyring-base64, go-keyring-encoded, and raw JSON", () => {
    const payload: AntigravityOAuthTokenPayload = {
      id_token_email: "alice@example.com",
      token: { access_token: "acc-1", refresh_token: "ref-1" },
    };
    const encoded = encodeGoKeyringBase64(payload);
    expect(encoded.startsWith(GO_KEYRING_BASE64_PREFIX)).toBe(true);
    expect(buildAntigravitySecurityUpsertCommand("gemini", "antigravity", encoded)).toBe(
      `add-generic-password -U -s 'gemini' -a 'antigravity' -w '${encoded}'\n`,
    );

    expect(decodeAntigravityKeyringPayload(encoded)).toEqual(payload);
    const legacyEncoded = `${GO_KEYRING_ENCODED_PREFIX}${Buffer.from(JSON.stringify(payload), "utf8").toString("base64")}`;
    expect(decodeAntigravityKeyringPayload(legacyEncoded)).toEqual(payload);
    expect(decodeAntigravityKeyringPayload(JSON.stringify(payload))).toEqual(payload);
  });

  it("extracts email strictly via id_token_email || decodeJwtEmail(id_token)", () => {
    const jwt = makeJwtWithEmail("jwt-user@example.com");
    expect(decodeJwtEmail(jwt)).toBe("jwt-user@example.com");
    expect(decodeJwtEmail("not-a-jwt")).toBeUndefined();

    expect(extractAntigravityEmail({ id_token_email: "direct@example.com", id_token: jwt })).toBe(
      "direct@example.com",
    );
    expect(extractAntigravityEmail({ id_token: jwt })).toBe("jwt-user@example.com");
    expect(extractAntigravityEmail({ id_token_email: "", id_token: jwt })).toBe(
      "jwt-user@example.com",
    );
  });

  it("aborts immediately on macOS Keychain non-44 errors", async () => {
    const keyring = createMockMacKeyring();
    keyring.forcedReadErrorCode = 36;
    const storage = new AntigravityAuthStorage(
      {},
      { platform: "darwin", runCommand: keyring.runner },
    );
    await expect(storage.readLiveCredential()).rejects.toThrow(AntigravityKeyringError);
  });

  it("uses secret-tool on Linux with D-Bus (non-WSL) and 0o600 file fallback on Linux without D-Bus or WSL", async () => {
    const home = await makeTempDir("cx-agy-linux-");
    const secretStore = new Map<string, string>();
    const linuxRunner: AntigravityProcessRunner = async (command, args, options = {}) => {
      expect(command).toBe("secret-tool");
      const username = args[args.indexOf("username") + 1] ?? "antigravity";
      const key = `gemini:${username}`;
      if (args[0] === "store") {
        secretStore.set(key, options.stdin ?? "");
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "lookup") {
        const val = secretStore.get(key);
        return val
          ? { exitCode: 0, stdout: val, stderr: "" }
          : { exitCode: 1, stdout: "", stderr: "" };
      }
      if (args[0] === "clear") {
        secretStore.delete(key);
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: "unknown" };
    };

    const dbusStorage = new AntigravityAuthStorage(
      { HOME: home, DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" },
      { platform: "linux", homeDirectory: home, isWsl: async () => false, runCommand: linuxRunner },
    );
    const payload: AntigravityOAuthTokenPayload = {
      id_token_email: "linux@example.com",
      token: { refresh_token: "ref-linux" },
    };
    await dbusStorage.writeLiveCredential(payload);
    expect(secretStore.get("gemini:antigravity")).toBe(JSON.stringify(payload));
    expect(await dbusStorage.readLiveCredential()).toEqual(payload);
    await dbusStorage.writeLiveCredential({ ...payload, unified: true });
    expect(await dbusStorage.hasUnifiedSessionMarker()).toBe(true);
    expect(secretStore.has("gemini:antigravity-unified")).toBe(true);
    await dbusStorage.writeLiveCredential(payload);
    expect(await dbusStorage.hasUnifiedSessionMarker()).toBe(false);
    await dbusStorage.deleteLiveCredential();
    expect(await dbusStorage.readLiveCredential()).toBeNull();

    // WSL falls back to 0o600 file even when DBUS_SESSION_BUS_ADDRESS is set
    const wslStorage = new AntigravityAuthStorage(
      {
        HOME: home,
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
        WSL_DISTRO_NAME: "Ubuntu",
      },
      { platform: "linux", homeDirectory: home, isWsl: async () => true },
    );
    await wslStorage.writeLiveCredential({ ...payload, unified: true });
    expect(await wslStorage.hasUnifiedSessionMarker()).toBe(true);
    await wslStorage.writeLiveCredential(payload);
    expect(await wslStorage.hasUnifiedSessionMarker()).toBe(false);
    const tokenFile = wslStorage.fallbackTokenFilePath;
    expect(JSON.parse(await readFile(tokenFile, "utf8"))).toEqual(payload);
    if (process.platform !== "win32") {
      expect((await stat(tokenFile)).mode & 0o777).toBe(0o600);
    }
  });

  it("detects env overrides and scans active non-empty .db-wal files while filtering size === 0 and stale WALs", async () => {
    expect(
      detectAntigravityEnvOverrides({
        GEMINI_API_KEY: "key",
        GOOGLE_GENAI_USE_VERTEXAI: "false",
      }),
    ).toEqual(["GEMINI_API_KEY"]);
    expect(
      detectAntigravityEnvOverrides({
        GOOGLE_API_KEY: "k",
        AGY_ADC_AUTH: "1",
        GOOGLE_GENAI_USE_VERTEXAI: "true",
      }),
    ).toEqual(["GOOGLE_API_KEY", "AGY_ADC_AUTH", "GOOGLE_GENAI_USE_VERTEXAI"]);

    const home = await makeTempDir("cx-agy-wal-");
    const convDir = path.join(home, ".gemini", "antigravity-insiders", "conversations");
    await mkdir(convDir, { recursive: true });
    const emptyWal = path.join(convDir, "empty.db-wal");
    const staleWal = path.join(convDir, "stale.db-wal");
    const activeWal = path.join(convDir, "active.db-wal");

    const nowMs = 1_700_000_000_000;
    await writeFile(emptyWal, Buffer.alloc(0));
    await utimes(emptyWal, nowMs / 1000, nowMs / 1000);
    await writeFile(staleWal, Buffer.from("stale-pages"));
    await utimes(staleWal, (nowMs - 120_000) / 1000, (nowMs - 120_000) / 1000);
    await writeFile(activeWal, Buffer.from("live-wal-frame"));
    await utimes(activeWal, (nowMs - 5_000) / 1000, (nowMs - 5_000) / 1000);

    const active = await detectActiveExternalAntigravityWriters(home, nowMs);
    expect(active).toHaveLength(1);
    expect(active[0]!.filePath).toBe(activeWal);
  });
});

describe("AntigravityAuthController 6-step switch & zero-PTY login", () => {
  it("enforces active turn guard, external WAL guard, idle session close, readback verification with rollback, and cache invalidation", async () => {
    const home = await makeTempDir("cx-agy-switch-");
    const slotsDir = await makeTempDir("cx-agy-slots-");
    const keyring = createMockMacKeyring();

    const payloadA: AntigravityOAuthTokenPayload = {
      id_token: makeJwtWithEmail("alice@example.com"),
      token: { access_token: "acc-a", refresh_token: "ref-a" },
    };
    const payloadB: AntigravityOAuthTokenPayload = {
      id_token_email: "bob@example.com",
      token: { access_token: "acc-b", refresh_token: "ref-b" },
    };

    const liveKey = `${ANTIGRAVITY_KEYRING_SERVICE}\0${ANTIGRAVITY_KEYRING_ACCOUNT}`;
    keyring.items.set(liveKey, encodeGoKeyringBase64(payloadA));

    let hasActiveTurn = false;
    const callOrder: string[] = [];
    const closeIdleSessions = vi.fn(async () => {
      callOrder.push("closeIdleSessions");
    });
    const onAuthChanged = vi.fn(() => {
      callOrder.push("onAuthChanged");
    });

    const controller = new AntigravityAuthController({
      environment: { HOME: home },
      authSlotsDir: slotsDir,
      hasActiveTurn: () => hasActiveTurn,
      closeIdleSessions,
      onAuthChanged,
      dependencies: {
        storage: { platform: "darwin", homeDirectory: home, runCommand: keyring.runner },
        resolveExecutable: () => "/fake/agy",
      },
    });

    // Adopt Account A (via JWT email fallback!)
    const statusA = harnessAuthStatusSchema.parse(
      await controller.handle({ harnessId: agyId, action: "status" }),
    );
    expect(statusA.authenticated).toBe(true);
    expect(statusA.accounts).toHaveLength(1);
    expect(statusA.accounts[0]!.email).toBe("alice@example.com");
    const slotAId = statusA.accounts[0]!.id;

    // Seed Account B via status + swap back to A using login or direct slot store seeding
    keyring.items.set(liveKey, encodeGoKeyringBase64(payloadB));
    const statusB = await controller.handle({ harnessId: agyId, action: "status" });
    const slotBId = statusB.accounts.find((a) => a.email === "bob@example.com")!.id;
    // Save slot B & restore live to A, make A active
    keyring.items.set(
      `${antigravitySlotKeychainService(slotBId)}\0${ANTIGRAVITY_KEYRING_ACCOUNT}`,
      encodeGoKeyringBase64(payloadB),
    );
    keyring.items.set(liveKey, encodeGoKeyringBase64(payloadA));
    await controller.handle({ harnessId: agyId, action: "status" });

    // Guard 1 (Plan A): Switching while a Turn is active closes sessions and succeeds cleanly,
    // and recent non-empty WAL files in shared ~/.gemini/antigravity-cli/conversations (own
    // `agy acp` multi-DB / subagent / residual WALs) never false-positive trigger -32089.
    const cliWalDir = path.join(home, ".gemini", "antigravity-cli", "conversations");
    await mkdir(cliWalDir, { recursive: true });
    await writeFile(path.join(cliWalDir, "subagent-1.db-wal"), Buffer.from("own-cli-wal-1"));
    await writeFile(path.join(cliWalDir, "historical-2.db-wal"), Buffer.from("own-cli-wal-2"));
    hasActiveTurn = true;
    const switchedDuringTurn = await controller.handle({
      harnessId: agyId,
      action: "switchAccount",
      accountId: slotBId,
    });
    expect(switchedDuringTurn.activeAccountId).toBe(slotBId);
    expect(closeIdleSessions).toHaveBeenCalledTimes(1);
    hasActiveTurn = false;
    await controller.handle({
      harnessId: agyId,
      action: "switchAccount",
      accountId: slotAId,
    });
    closeIdleSessions.mockClear();

    // Guard 2: Active non-empty external IDE WAL (~/.gemini/antigravity/conversations) still blocks
    // switch with conflict code -32089, while force: true explicitly overrides it.
    const walDir = path.join(home, ".gemini", "antigravity", "conversations");
    await mkdir(walDir, { recursive: true });
    const walPath = path.join(walDir, "external.db-wal");
    await writeFile(walPath, Buffer.from("wal-bytes"));
    await expect(
      controller.handle({ harnessId: agyId, action: "switchAccount", accountId: slotBId }),
    ).rejects.toMatchObject({
      code: -32089,
      message: expect.stringMatching(/actively writing/iu),
    });
    expect(closeIdleSessions).not.toHaveBeenCalled();

    // Own recently-closed session WAL is ignored when listed via ownNativeSessionIds.
    const ownController = new AntigravityAuthController({
      environment: { HOME: home },
      authSlotsDir: slotsDir,
      hasActiveTurn: () => false,
      closeIdleSessions: async () => undefined,
      ownNativeSessionIds: () => ["external"],
      onAuthChanged: () => undefined,
      dependencies: {
        storage: { platform: "darwin", homeDirectory: home, runCommand: keyring.runner },
        resolveExecutable: () => "/fake/agy",
      },
    });
    const ownSwitched = await ownController.handle({
      harnessId: agyId,
      action: "switchAccount",
      accountId: slotBId,
    });
    expect(ownSwitched.activeAccountId).toBe(slotBId);
    // Switch back to A via force: true while external WAL is still active on original controller.
    const forcedBack = await controller.handle({
      harnessId: agyId,
      action: "switchAccount",
      accountId: slotAId,
      force: true,
    });
    expect(forcedBack.activeAccountId).toBe(slotAId);
    await ownController.dispose();
    await rm(walPath, { force: true });
    onAuthChanged.mockClear();
    closeIdleSessions.mockClear();

    // Guard 5: Readback mismatch immediately rolls back live Keyring to Account A!
    keyring.tamperReadAfterNextLiveWrite = () =>
      encodeGoKeyringBase64({
        id_token_email: "bob@example.com",
        token: { refresh_token: "corrupted-refresh-token" },
      });
    await expect(
      controller.handle({ harnessId: agyId, action: "switchAccount", accountId: slotBId }),
    ).rejects.toThrow(/readback verification failed/iu);
    // Live Keyring was rolled back to Account A!
    const rolledBack = decodeAntigravityKeyringPayload(keyring.items.get(liveKey)!);
    expect(rolledBack.token?.refresh_token).toBe("ref-a");
    expect(onAuthChanged).not.toHaveBeenCalled();

    // Clean switch A -> B succeeds and clears caches
    closeIdleSessions.mockClear();
    callOrder.length = 0;
    const switched = await controller.handle({
      harnessId: agyId,
      action: "switchAccount",
      accountId: slotBId,
    });
    expect(switched.activeAccountId).toBe(slotBId);
    expect(closeIdleSessions).toHaveBeenCalledOnce();
    expect(callOrder).toEqual(["closeIdleSessions", "onAuthChanged"]);
    // Slot A backup is preserved in its dedicated macOS Keychain item
    const backedUpA = decodeAntigravityKeyringPayload(
      keyring.items.get(
        `${antigravitySlotKeychainService(slotAId)}\0${ANTIGRAVITY_KEYRING_ACCOUNT}`,
      )!,
    );
    expect(backedUpA.token?.refresh_token).toBe("ref-a");
    expect(decodeAntigravityKeyringPayload(keyring.items.get(liveKey)!).token?.refresh_token).toBe(
      "ref-b",
    );

    await controller.dispose();
  });

  it("runs zero-PTY agy login --no-browser without SSH_CLIENT, handles loginSubmit, and restores live Keyring on cancel", async () => {
    const home = await makeTempDir("cx-agy-login-");
    const slotsDir = await makeTempDir("cx-agy-login-slots-");
    const keyring = createMockMacKeyring();
    const liveKey = `${ANTIGRAVITY_KEYRING_SERVICE}\0${ANTIGRAVITY_KEYRING_ACCOUNT}`;
    const originalPayload: AntigravityOAuthTokenPayload = {
      id_token_email: "original@example.com",
      token: { refresh_token: "ref-original" },
    };
    keyring.items.set(liveKey, encodeGoKeyringBase64(originalPayload));

    const closeIdleSessions = vi.fn(async () => undefined);
    const onAuthChanged = vi.fn();
    let lastChild: FakeChildProcess | undefined;
    let lastSpawnEnv: NodeJS.ProcessEnv | undefined;
    let receivedStdin = "";

    const controller = new AntigravityAuthController({
      environment: { HOME: home },
      authSlotsDir: slotsDir,
      hasActiveTurn: () => false,
      closeIdleSessions,
      onAuthChanged,
      dependencies: {
        storage: { platform: "darwin", homeDirectory: home, runCommand: keyring.runner },
        resolveExecutable: () => "/fake/agy",
        initialUrlWaitMs: 500,
        submitSettleWaitMs: 500,
        spawnLoginProcess: (_exec, args, options) => {
          expect(args).toEqual(["login", "--no-browser"]);
          lastSpawnEnv = options.env;
          const child = new FakeChildProcess();
          lastChild = child;
          receivedStdin = "";
          child.stdin.setEncoding("utf8");
          child.stdin.on("data", (chunk: string) => {
            receivedStdin += chunk;
            if (receivedStdin.includes("auth-code-123\n")) {
              keyring.items.set(
                liveKey,
                encodeGoKeyringBase64({
                  id_token_email: "newuser@example.com",
                  token: { refresh_token: "ref-newuser" },
                }),
              );
              child.finish(0);
            }
          });
          setImmediate(() => {
            child.stdout.write(
              "Open https://accounts.google.com/o/oauth2/v2/auth?client_id=agy&redirect_uri=http://localhost:9000\n",
            );
          });
          return child as unknown as ChildProcess;
        },
      },
    });

    // 1. Start login then cancel -> must kill child and restore original live Keyring!
    const startedCancel = await controller.handle({
      harnessId: agyId,
      action: "loginStart",
      methodId: ANTIGRAVITY_OAUTH_METHOD_ID,
    });
    // On Windows, SSH_CLIENT makes agy store the credential in a file instead of the Keyring.
    expect(lastSpawnEnv?.SSH_CLIENT).toBeUndefined();
    expect(closeIdleSessions).toHaveBeenCalledOnce();
    expect(startedCancel.activeLogin?.state).toBe("waiting");
    expect(startedCancel.activeLogin?.canSubmitCode).toBe(true);
    expect(startedCancel.activeLogin?.canSubmitCallback).toBe(true);
    expect(startedCancel.activeLogin?.verificationUri).toContain("https://accounts.google.com/");

    // Simulate partial overwrite by agy during login before user cancels
    keyring.items.delete(liveKey);
    const cancelled = await controller.handle({
      harnessId: agyId,
      action: "loginCancel",
      loginId: startedCancel.activeLogin!.loginId,
    });
    expect(cancelled.activeLogin).toBeUndefined();
    expect(lastChild?.killed).toBe(true);
    expect(decodeAntigravityKeyringPayload(keyring.items.get(liveKey)!)).toEqual(originalPayload);

    // 2. Start login again and submit code -> saves & activates new slot
    const startedOk = await controller.handle({
      harnessId: agyId,
      action: "loginStart",
      methodId: ANTIGRAVITY_OAUTH_METHOD_ID,
    });
    const completed = await controller.handle({
      harnessId: agyId,
      action: "loginSubmit",
      loginId: startedOk.activeLogin!.loginId,
      input: "auth-code-123",
    });
    expect(receivedStdin).toBe("auth-code-123\n");
    expect(completed.authenticated).toBe(true);
    expect(completed.accounts.map((a) => a.email)).toEqual(
      expect.arrayContaining(["original@example.com", "newuser@example.com"]),
    );
    const newSlot = completed.accounts.find((a) => a.email === "newuser@example.com")!;
    expect(completed.activeAccountId).toBe(newSlot.id);
    expect(onAuthChanged).toHaveBeenCalled();

    // 3. Logout clears live Keyring
    const loggedOut = await controller.handle({ harnessId: agyId, action: "logout" });
    expect(keyring.items.has(liveKey)).toBe(false);
    expect(loggedOut.activeAccountId).toBeUndefined();

    await controller.dispose();
  });

  it("supports unified Google sessions (antigravity-unified Keyring account) across login, switch, and logout", async () => {
    const home = await makeTempDir("cx-agy-unified-");
    const slotsDir = await makeTempDir("cx-agy-unified-slots-");
    const markerPath = antigravityUnifiedSessionMarkerPath(home);
    await mkdir(path.dirname(markerPath), { recursive: true });
    await writeFile(markerPath, "");

    const keyring = createMockMacKeyring();
    const unifiedLiveKey = `${ANTIGRAVITY_KEYRING_SERVICE}\0${ANTIGRAVITY_UNIFIED_KEYRING_ACCOUNT}`;
    const payloadA: AntigravityOAuthTokenPayload = {
      id_token_email: "unified-a@example.com",
      unified: true,
      auth_method: "google",
      token: { access_token: "acc-ua", refresh_token: "ref-ua" },
    };
    const payloadB: AntigravityOAuthTokenPayload = {
      id_token_email: "unified-b@example.com",
      unified: true,
      auth_method: "google",
      token: { access_token: "acc-ub", refresh_token: "ref-ub" },
    };
    keyring.items.set(unifiedLiveKey, encodeGoKeyringBase64(payloadA));

    const inspectSlotQuota = vi.fn(async (payload: { id_token_email?: string }) => ({
      credits: {
        label: "Gemini Models · 5-hour window",
        usedPercent: payload.id_token_email === "unified-b@example.com" ? 25 : 0,
        periodType: "five_hour" as const,
      },
      observedAt: "2026-12-12T16:30:00.000Z",
      plan:
        payload.id_token_email === "unified-b@example.com" ? "Google AI Pro" : "Google AI Ultra",
    }));

    const closeIdleSessions = vi.fn(async () => undefined);
    const onAuthChanged = vi.fn();
    let capturedIsolatedHome: string | undefined;
    let capturedEnv: NodeJS.ProcessEnv | undefined;

    const controller = new AntigravityAuthController({
      environment: { HOME: home },
      authSlotsDir: slotsDir,
      hasActiveTurn: () => true,
      closeIdleSessions,
      onAuthChanged,
      dependencies: {
        storage: { platform: "darwin", homeDirectory: home, runCommand: keyring.runner },
        resolveExecutable: () => "/fake/agy",
        inspectSlotQuota,
        initialUrlWaitMs: 500,
        submitSettleWaitMs: 500,
        spawnLoginProcess: (_exec, args, opts) => {
          expect(args).toEqual(["login", "--no-browser"]);
          capturedEnv = opts.env;
          capturedIsolatedHome = opts.env.HOME;
          const child = new FakeChildProcess();
          let buf = "";
          child.stdin.setEncoding("utf8");
          child.stdin.on("data", (chunk: string) => {
            buf += chunk;
            if (buf.includes("code-b\n")) {
              const targetHome = opts.env.HOME!;
              void (async () => {
                const geminiDir = path.join(targetHome, ".gemini");
                const cliDir = path.join(geminiDir, "antigravity-cli");
                await mkdir(cliDir, { recursive: true });
                await writeFile(path.join(geminiDir, "antigravity-unified-session"), "");
                await writeFile(
                  path.join(cliDir, "antigravity-oauth-token-unified"),
                  JSON.stringify(payloadB),
                );
                child.finish(0);
              })();
            }
          });
          setImmediate(() => {
            child.stdout.write(
              "Open https://accounts.google.com/o/oauth2/auth?client_id=agy&scope=flexible-api\n",
            );
          });
          return child as unknown as ChildProcess;
        },
      },
    });

    const initial = await controller.handle({ harnessId: agyId, action: "status" });
    expect(initial.authenticated).toBe(true);
    expect(initial.accounts).toHaveLength(1);
    expect(initial.accounts[0]!.email).toBe("unified-a@example.com");
    const slotAId = initial.accounts[0]!.id;

    // Even with an active turn and an external IDE WAL, adding a standby slot runs in an isolated
    // temp HOME with SSH_CONNECTION and never closes sessions or touches live Keyring.
    const ideWalDir = path.join(home, ".gemini", "antigravity", "conversations");
    await mkdir(ideWalDir, { recursive: true });
    const ideWalPath = path.join(ideWalDir, "ide-active.db-wal");
    await writeFile(ideWalPath, Buffer.from("ide-wal"));
    const liveWritesBeforeAdd = keyring.writeCalls.filter(
      (call) => call.service === ANTIGRAVITY_KEYRING_SERVICE,
    ).length;

    const started = await controller.handle({
      harnessId: agyId,
      action: "loginStart",
      methodId: ANTIGRAVITY_OAUTH_METHOD_ID,
      addAsNewSlot: true,
    });
    expect(started.activeLogin?.state).toBe("waiting");
    expect(capturedIsolatedHome).toBeDefined();
    expect(capturedIsolatedHome).not.toBe(home);
    expect(capturedEnv?.SSH_CONNECTION).toBe("127.0.0.1 0 127.0.0.1 0");
    expect(closeIdleSessions).not.toHaveBeenCalled();

    // Cancelling an isolated standby login must clean up temp HOME and NEVER write live Keyring.
    const cancelledTempHome = capturedIsolatedHome!;
    await controller.handle({
      harnessId: agyId,
      action: "loginCancel",
      loginId: started.activeLogin!.loginId,
    });
    expect(
      keyring.writeCalls.filter((call) => call.service === ANTIGRAVITY_KEYRING_SERVICE),
    ).toHaveLength(liveWritesBeforeAdd);
    await expect(stat(cancelledTempHome)).rejects.toThrow();

    // Start again and complete isolated standby login.
    const startedAgain = await controller.handle({
      harnessId: agyId,
      action: "loginStart",
      methodId: ANTIGRAVITY_OAUTH_METHOD_ID,
      addAsNewSlot: true,
    });
    expect(startedAgain.activeLogin?.state).toBe("waiting");

    const afterAdd = await controller.handle({
      harnessId: agyId,
      action: "loginSubmit",
      loginId: startedAgain.activeLogin!.loginId,
      input: "code-b",
    });
    expect(afterAdd.accounts).toHaveLength(2);
    // addAsNewSlot keeps Account A active, never writes live Keyring, cleans up isolated temp HOME,
    // and captures standby B's structured quota snapshot.
    expect(afterAdd.activeAccountId).toBe(slotAId);
    expect(afterAdd.accounts.find((a) => a.active)?.email).toBe("unified-a@example.com");
    expect(
      keyring.writeCalls.filter((call) => call.service === ANTIGRAVITY_KEYRING_SERVICE),
    ).toHaveLength(liveWritesBeforeAdd);
    expect(onAuthChanged).not.toHaveBeenCalled();
    await expect(stat(capturedIsolatedHome!)).rejects.toThrow();
    await rm(ideWalPath, { force: true });
    const slotB = afterAdd.accounts.find((a) => a.email === "unified-b@example.com")!;
    expect(afterAdd.activeLogin?.state).toBe("succeeded");
    await vi.waitFor(async () => {
      const latest = await controller.handle({ harnessId: agyId, action: "status" });
      const hydratedB = latest.accounts.find((a) => a.id === slotB.id);
      expect(hydratedB?.cachedCredits?.usedPercent).toBe(25);
      expect(hydratedB?.cachedQuotaUpdatedAt).toBe("2026-12-12T16:30:00.000Z");
      expect(hydratedB?.plan).toBe("Google AI Pro");
    });
    expect(formatAntigravityTierPlan({ id: "g1-ultra-tier", name: "Google AI Ultra" })).toBe(
      "Ultra 20x",
    );
    expect(formatAntigravityTierPlan({ id: "g1-ultra-lite-tier", name: "Google AI Ultra" })).toBe(
      "Ultra 5x",
    );
    expect(formatAntigravityTierPlan({ id: "g1-pro-tier", name: "Google AI Pro" })).toBe("AI Pro");
    expect(formatAntigravityTierPlan({ id: "g1-plus-tier", name: "Google AI Plus" })).toBe(
      "AI Plus",
    );
    expect(formatAntigravityTierPlan({ id: "custom-tier", name: "Custom Tier" })).toBe(
      "Custom Tier",
    );
    expect(decodeAntigravityKeyringPayload(keyring.items.get(unifiedLiveKey)!)).toEqual(payloadA);

    // Batch refresh skips slots listed in skipAccountIds (paused quota probing).
    inspectSlotQuota.mockClear();
    await controller.handle({
      harnessId: agyId,
      action: "status",
      refresh: true,
      skipAccountIds: [slotB.id],
    });
    expect(inspectSlotQuota).not.toHaveBeenCalled();

    // Explicit per-slot refresh updates standby slot without touching live Keyring
    const refreshedStandby = await controller.handle({
      harnessId: agyId,
      action: "status",
      refresh: true,
      accountId: slotB.id,
    });
    expect(inspectSlotQuota).toHaveBeenCalledTimes(1);
    expect(
      refreshedStandby.accounts.find((a) => a.id === slotB.id)?.cachedCredits?.usedPercent,
    ).toBe(25);
    expect(decodeAntigravityKeyringPayload(keyring.items.get(unifiedLiveKey)!)).toEqual(payloadA);

    const slotBId = slotB.id;
    const switchedToB = await controller.handle({
      harnessId: agyId,
      action: "switchAccount",
      accountId: slotBId,
    });
    expect(switchedToB.activeAccountId).toBe(slotBId);
    expect(decodeAntigravityKeyringPayload(keyring.items.get(unifiedLiveKey)!)).toEqual(payloadB);

    const switchedBack = await controller.handle({
      harnessId: agyId,
      action: "switchAccount",
      accountId: slotAId,
    });
    expect(switchedBack.activeAccountId).toBe(slotAId);
    expect(decodeAntigravityKeyringPayload(keyring.items.get(unifiedLiveKey)!)).toEqual(payloadA);

    await controller.handle({ harnessId: agyId, action: "logout" });
    expect(keyring.items.has(unifiedLiveKey)).toBe(false);
    await controller.dispose();
  });

  it("falls back to legacy agy acp --login with SSH_CLIENT=1 when agy login --no-browser is unsupported", async () => {
    const home = await makeTempDir("cx-agy-legacy-");
    const slotsDir = await makeTempDir("cx-agy-legacy-slots-");
    const keyring = createMockMacKeyring();
    const seenLogins: Array<{ args: string[]; sshClient: string | undefined }> = [];

    const controller = new AntigravityAuthController({
      environment: { HOME: home },
      authSlotsDir: slotsDir,
      hasActiveTurn: () => false,
      closeIdleSessions: async () => undefined,
      onAuthChanged: () => undefined,
      dependencies: {
        storage: { platform: "darwin", homeDirectory: home, runCommand: keyring.runner },
        resolveExecutable: () => "/fake/agy",
        initialUrlWaitMs: 500,
        submitSettleWaitMs: 500,
        spawnLoginProcess: (_exec, args, options) => {
          seenLogins.push({ args: [...args], sshClient: options.env?.SSH_CLIENT });
          const child = new FakeChildProcess();
          if (args[0] === "login") {
            setImmediate(() => {
              child.stderr.write('Error: unknown command "login" for "agy"\n');
              child.finish(1);
            });
          } else {
            setImmediate(() => {
              child.stdout.write(
                "Open https://accounts.google.com/o/oauth2/v2/auth?client_id=legacy\n",
              );
            });
          }
          return child as unknown as ChildProcess;
        },
      },
    });

    const started = await controller.handle({
      harnessId: agyId,
      action: "loginStart",
      methodId: ANTIGRAVITY_OAUTH_METHOD_ID,
    });
    expect(seenLogins).toEqual([
      { args: ["login", "--no-browser"], sshClient: undefined },
      { args: ["acp", "--login"], sshClient: "1" },
    ]);
    expect(started.activeLogin?.state).toBe("waiting");
    expect(started.activeLogin?.verificationUri).toContain("client_id=legacy");
    await controller.dispose();
  });

  it("refuses Keyring slot overwrite when env override is set", async () => {
    const home = await makeTempDir("cx-agy-env-");
    const slotsDir = await makeTempDir("cx-agy-env-slots-");
    const adapter = new AntigravityAdapter({
      environment: { HOME: home, GEMINI_API_KEY: "env-api-key" },
      authSlotsDir: slotsDir,
      authDependencies: {
        storage: { platform: "linux", homeDirectory: home, isWsl: async () => true },
      },
    });

    const status = await adapter.auth.handle({ harnessId: agyId, action: "status" });
    expect(status.authenticated).toBe(true);
    expect(status.error).toContain("GEMINI_API_KEY");
    await expect(
      adapter.auth.handle({
        harnessId: agyId,
        action: "loginStart",
        methodId: ANTIGRAVITY_OAUTH_METHOD_ID,
      }),
    ).rejects.toThrow(/GEMINI_API_KEY/iu);
    await adapter.close();
  });

  it("forwards auth through BrokeredHarnessAdapter via plugin.ts", async () => {
    const root = await makeTempDir("cx-agy-broker-auth-");
    const descriptorPath = path.join(root, "broker.json");
    const native = new FakeHarnessAdapter(agyId);
    const authHandle = vi.fn(async () => ({
      harnessId: agyId,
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
          ? `\\\\.\\pipe\\cx-agy-auth-${randomUUID()}`
          : path.join(root, "b.sock"),
    });
    const client = createHarnessAdapter({
      platform: "darwin",
      managedRemoteHost: true,
      brokerDescriptorPath: descriptorPath,
      environment: {},
    });
    try {
      expect(client.auth).toBeDefined();
      const status = await client.auth!.handle({ harnessId: agyId, action: "status" });
      expect(status.authenticated).toBe(true);
      expect(authHandle).toHaveBeenCalledWith({ harnessId: agyId, action: "status" });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("keeps the native session marker and Keyring in sync across mixed account switches and rollback", async () => {
    const home = await makeTempDir("cx-agy-mixed-");
    const slotsDir = await makeTempDir("cx-agy-mixed-slots-");
    const keyring = createMockMacKeyring();
    const legacyKey = `${ANTIGRAVITY_KEYRING_SERVICE}\0${ANTIGRAVITY_KEYRING_ACCOUNT}`;
    const unifiedKey = `${ANTIGRAVITY_KEYRING_SERVICE}\0${ANTIGRAVITY_UNIFIED_KEYRING_ACCOUNT}`;

    const legacyPayload: AntigravityOAuthTokenPayload = {
      id_token_email: "legacy@example.com",
      token: { access_token: "acc-leg", refresh_token: "ref-leg" },
    };
    const unifiedPayload: AntigravityOAuthTokenPayload = {
      id_token_email: "unified@example.com",
      unified: true,
      token: { access_token: "acc-uni", refresh_token: "ref-uni" },
    };

    // Start with unified in unifiedKey so status adopts it, then save it as a slot and restore legacy.
    keyring.items.set(unifiedKey, encodeGoKeyringBase64(unifiedPayload));
    const controller = new AntigravityAuthController({
      environment: { HOME: home },
      authSlotsDir: slotsDir,
      hasActiveTurn: () => false,
      closeIdleSessions: async () => undefined,
      onAuthChanged: () => undefined,
      dependencies: {
        storage: { platform: "darwin", homeDirectory: home, runCommand: keyring.runner },
        resolveExecutable: () => "/fake/agy",
      },
    });

    try {
      const statusUni = await controller.handle({ harnessId: agyId, action: "status" });
      const unifiedSlotId = statusUni.accounts[0]!.id;
      keyring.items.set(
        `${antigravitySlotKeychainService(unifiedSlotId)}\0${ANTIGRAVITY_KEYRING_ACCOUNT}`,
        encodeGoKeyringBase64(unifiedPayload),
      );

      // Put legacy account into live `antigravity` and remove `antigravity-unified` (marker is absent).
      keyring.items.delete(unifiedKey);
      keyring.items.set(legacyKey, encodeGoKeyringBase64(legacyPayload));
      const statusLeg = await controller.handle({ harnessId: agyId, action: "status" });
      const legacySlotId = statusLeg.accounts.find((a) => a.email === "legacy@example.com")!.id;
      expect(statusLeg.activeAccountId).toBe(legacySlotId);

      const marker = antigravityUnifiedSessionMarkerPath(home);
      // If agy cannot select the new credential, keep the old account usable.
      await mkdir(marker, { recursive: true });
      await expect(
        controller.handle({ harnessId: agyId, action: "switchAccount", accountId: unifiedSlotId }),
      ).rejects.toThrow();
      expect(keyring.items.has(unifiedKey)).toBe(false);
      expect(decodeAntigravityKeyringPayload(keyring.items.get(legacyKey)!)).toEqual(legacyPayload);
      await rm(marker, { recursive: true });

      const switchedToUnified = await controller.handle({
        harnessId: agyId,
        action: "switchAccount",
        accountId: unifiedSlotId,
      });
      expect(switchedToUnified.activeAccountId).toBe(unifiedSlotId);
      expect(await readFile(marker, "utf8")).toBe("");
      expect(keyring.items.has(legacyKey)).toBe(false);
      expect(decodeAntigravityKeyringPayload(keyring.items.get(unifiedKey)!)).toEqual(
        unifiedPayload,
      );

      keyring.tamperReadAfterNextLiveWrite = () => encodeGoKeyringBase64(unifiedPayload);
      await expect(
        controller.handle({ harnessId: agyId, action: "switchAccount", accountId: legacySlotId }),
      ).rejects.toThrow(/readback verification failed/iu);
      expect(await readFile(marker, "utf8")).toBe("");
      expect(keyring.items.has(legacyKey)).toBe(false);
      expect(decodeAntigravityKeyringPayload(keyring.items.get(unifiedKey)!)).toEqual(
        unifiedPayload,
      );

      const switchedToLegacy = await controller.handle({
        harnessId: agyId,
        action: "switchAccount",
        accountId: legacySlotId,
      });
      expect(switchedToLegacy.activeAccountId).toBe(legacySlotId);
      await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
      expect(keyring.items.has(unifiedKey)).toBe(false);
      expect(decodeAntigravityKeyringPayload(keyring.items.get(legacyKey)!)).toEqual(legacyPayload);
    } finally {
      await controller.dispose();
    }
  });

  it("syncs live Keyring before logout and cancels active login on switchAccount and logout", async () => {
    const home = await makeTempDir("cx-agy-sync-logout-");
    const slotsDir = await makeTempDir("cx-agy-sync-logout-slots-");
    const keyring = createMockMacKeyring();
    const liveKey = `${ANTIGRAVITY_KEYRING_SERVICE}\0${ANTIGRAVITY_KEYRING_ACCOUNT}`;

    const payloadA: AntigravityOAuthTokenPayload = {
      id_token_email: "alice@example.com",
      token: { refresh_token: "ref-a" },
    };
    const payloadB: AntigravityOAuthTokenPayload = {
      id_token_email: "bob@example.com",
      token: { refresh_token: "ref-b" },
    };
    keyring.items.set(liveKey, encodeGoKeyringBase64(payloadA));

    let spawnedChild: FakeChildProcess | undefined;
    const controller = new AntigravityAuthController({
      environment: { HOME: home },
      authSlotsDir: slotsDir,
      hasActiveTurn: () => false,
      closeIdleSessions: async () => undefined,
      onAuthChanged: () => undefined,
      dependencies: {
        storage: { platform: "darwin", homeDirectory: home, runCommand: keyring.runner },
        resolveExecutable: () => "/fake/agy",
        initialUrlWaitMs: 50,
        spawnLoginProcess: () => {
          spawnedChild = new FakeChildProcess();
          setImmediate(() => {
            spawnedChild?.stdout.write(
              "Open https://accounts.google.com/o/oauth2/auth?client_id=agy\n",
            );
          });
          return spawnedChild as unknown as ChildProcess;
        },
      },
    });

    try {
      const initial = await controller.handle({ harnessId: agyId, action: "status" });
      const slotAId = initial.accounts[0]!.id;

      // User externally runs `agy login` and switches live Keyring to Bob without calling status.
      keyring.items.set(liveKey, encodeGoKeyringBase64(payloadB));

      // Logging out stale slot A must sync Bob into index first and NOT delete Bob from live Keyring!
      const afterDeleteA = await controller.handle({
        harnessId: agyId,
        action: "logout",
        accountId: slotAId,
      });
      expect(afterDeleteA.accounts.some((a) => a.id === slotAId)).toBe(false);
      expect(afterDeleteA.accounts.some((a) => a.email === "bob@example.com" && a.active)).toBe(
        true,
      );
      expect(decodeAntigravityKeyringPayload(keyring.items.get(liveKey)!)).toEqual(payloadB);

      // Start a login, then call logout -> active login subprocess must be cancelled.
      await controller.handle({
        harnessId: agyId,
        action: "loginStart",
        methodId: ANTIGRAVITY_OAUTH_METHOD_ID,
      });
      const loginChild1 = spawnedChild!;
      expect(loginChild1.killed).toBe(false);
      await controller.handle({ harnessId: agyId, action: "logout" });
      expect(loginChild1.killed).toBe(true);
      expect(keyring.items.has(liveKey)).toBe(false);

      // Re-seed A & B, start a login, then switchAccount -> active login subprocess must be cancelled.
      keyring.items.set(liveKey, encodeGoKeyringBase64(payloadA));
      const sA = await controller.handle({ harnessId: agyId, action: "status" });
      const newSlotA = sA.accounts[0]!.id;
      keyring.items.set(liveKey, encodeGoKeyringBase64(payloadB));
      const sB = await controller.handle({ harnessId: agyId, action: "status" });
      const newSlotB = sB.accounts.find((a) => a.email === "bob@example.com")!.id;
      keyring.items.set(
        `${antigravitySlotKeychainService(newSlotA)}\0${ANTIGRAVITY_KEYRING_ACCOUNT}`,
        encodeGoKeyringBase64(payloadA),
      );

      await controller.handle({
        harnessId: agyId,
        action: "loginStart",
        methodId: ANTIGRAVITY_OAUTH_METHOD_ID,
      });
      const loginChild2 = spawnedChild!;
      const switched = await controller.handle({
        harnessId: agyId,
        action: "switchAccount",
        accountId: newSlotA,
      });
      expect(loginChild2.killed).toBe(true);
      expect(switched.activeAccountId).toBe(newSlotA);
      expect(switched.activeLogin).toBeUndefined();
      expect(newSlotB).not.toBe(newSlotA);
    } finally {
      await controller.dispose();
    }
  });

  it("enforces overall login timeout with SIGTERM -> SIGKILL escalation and ignores post-timeout exit(0)", async () => {
    const home = await makeTempDir("cx-agy-timeout-");
    const slotsDir = await makeTempDir("cx-agy-timeout-slots-");
    const keyring = createMockMacKeyring();
    const liveKey = `${ANTIGRAVITY_KEYRING_SERVICE}\0${ANTIGRAVITY_KEYRING_ACCOUNT}`;
    const originalPayload: AntigravityOAuthTokenPayload = {
      id_token_email: "keep@example.com",
      token: { refresh_token: "ref-keep" },
    };
    keyring.items.set(liveKey, encodeGoKeyringBase64(originalPayload));

    const killedSignals: Array<NodeJS.Signals | number | undefined> = [];
    const controller = new AntigravityAuthController({
      environment: { HOME: home },
      authSlotsDir: slotsDir,
      hasActiveTurn: () => false,
      closeIdleSessions: async () => undefined,
      onAuthChanged: () => undefined,
      dependencies: {
        storage: { platform: "darwin", homeDirectory: home, runCommand: keyring.runner },
        resolveExecutable: () => "/fake/agy",
        initialUrlWaitMs: 10,
        loginTimeoutMs: 40,
        killGraceMs: 40,
        spawnLoginProcess: () => {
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
          return child as unknown as ChildProcess;
        },
      },
    });

    try {
      const started = await controller.handle({
        harnessId: agyId,
        action: "loginStart",
        methodId: ANTIGRAVITY_OAUTH_METHOD_ID,
      });
      keyring.items.delete(liveKey);

      await vi.waitFor(
        () => {
          expect(killedSignals).toEqual(["SIGTERM", "SIGKILL"]);
          expect(keyring.items.get(liveKey)).toBeDefined();
        },
        { timeout: 2_000 },
      );
      expect(decodeAntigravityKeyringPayload(keyring.items.get(liveKey)!)).toEqual(originalPayload);

      const status = await controller.handle({
        harnessId: agyId,
        action: "loginStatus",
        loginId: started.activeLogin!.loginId,
      });
      expect(status.activeLogin?.state).toBe("failed");
      expect(status.activeLogin?.error).toMatch(/timed out/i);
    } finally {
      await controller.dispose();
    }
  });

  it("awaits child exit (with SIGTERM -> SIGKILL escalation) in probeAntigravityAcpTier before resolving", async () => {
    if (process.platform === "win32") return;
    const root = await makeTempDir("cx-agy-probe-");
    const pidFile = path.join(root, "child.pid");
    const fakeAgy = path.join(root, "fake-agy.mjs");
    // Script responds with tier info, ignores stdin EOF and SIGTERM, and only dies on SIGKILL.
    await writeFile(
      fakeAgy,
      [
        "#!/usr/bin/env node",
        'import { writeFileSync } from "node:fs";',
        `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
        'process.on("SIGTERM", () => {});',
        'let buf = "";',
        'process.stdin.setEncoding("utf8");',
        'process.stdin.on("data", (chunk) => {',
        "  buf += chunk;",
        '  for (const line of buf.split("\\n")) {',
        "    if (!line.trim()) continue;",
        "    try {",
        "      const msg = JSON.parse(line);",
        "      if (msg.id === 1) {",
        '        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { agentCapabilities: { _meta: { antigravity: { tier: true } } } } }) + "\\n");',
        "      } else if (msg.id === 2) {",
        '        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { _meta: { antigravity: { tier: { id: "g1-pro-tier", name: "Google AI Pro" } } } } }) + "\\n");',
        "      }",
        "    } catch {}",
        "  }",
        '  buf = "";',
        "});",
        "setInterval(() => {}, 10_000);",
      ].join("\n"),
      { mode: 0o755 },
    );

    const plan = await probeAntigravityAcpTier(fakeAgy, process.env, {
      timeoutMs: 5_000,
      graceMs: 80,
    });
    expect(plan).toBe("AI Pro");

    // By the time probeAntigravityAcpTier resolves, the stubborn child MUST already be dead!
    const pid = Number(await readFile(pidFile, "utf8"));
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);
  });

  it("preflightMutation rejects external WAL conflicts (-32089) without closing sessions or mutating Keyring, ignores own sessions, and allows force", async () => {
    const home = await makeTempDir("cx-agy-preflight-");
    const slotsDir = await makeTempDir("cx-agy-preflight-slots-");
    const keyring = createMockMacKeyring();

    const payloadA: AntigravityOAuthTokenPayload = {
      id_token_email: "alice@example.com",
      token: { access_token: "acc-a", refresh_token: "ref-a" },
    };
    const payloadB: AntigravityOAuthTokenPayload = {
      id_token_email: "bob@example.com",
      token: { access_token: "acc-b", refresh_token: "ref-b" },
    };
    const liveKey = `${ANTIGRAVITY_KEYRING_SERVICE}\0${ANTIGRAVITY_KEYRING_ACCOUNT}`;
    keyring.items.set(liveKey, encodeGoKeyringBase64(payloadA));

    let ownIds: string[] = ["own-session-1"];
    const closeIdleSessions = vi.fn(async () => undefined);
    const onAuthChanged = vi.fn();

    const controller = new AntigravityAuthController({
      environment: { HOME: home },
      authSlotsDir: slotsDir,
      hasActiveTurn: () => true,
      closeIdleSessions,
      ownNativeSessionIds: () => ownIds,
      onAuthChanged,
      dependencies: {
        storage: { platform: "darwin", homeDirectory: home, runCommand: keyring.runner },
        resolveExecutable: () => "/fake/agy",
      },
    });

    try {
      // Seed slots A (active) and B (standby).
      const statusA = await controller.handle({ harnessId: agyId, action: "status" });
      const slotAId = statusA.accounts[0]!.id;
      keyring.items.set(liveKey, encodeGoKeyringBase64(payloadB));
      const statusB = await controller.handle({ harnessId: agyId, action: "status" });
      const slotBId = statusB.accounts.find((a) => a.email === "bob@example.com")!.id;
      keyring.items.set(
        `${antigravitySlotKeychainService(slotBId)}\0${ANTIGRAVITY_KEYRING_ACCOUNT}`,
        encodeGoKeyringBase64(payloadB),
      );
      keyring.items.set(liveKey, encodeGoKeyringBase64(payloadA));
      await controller.handle({ harnessId: agyId, action: "status" });

      const walDir = path.join(home, ".gemini", "antigravity", "conversations");
      await mkdir(walDir, { recursive: true });
      const ownWal = path.join(walDir, "own-session-1.db-wal");
      await writeFile(ownWal, Buffer.from("own-active-turn-wal"));

      // Own session's active WAL + active turn must NOT trip preflightMutation.
      await expect(
        controller.preflightMutation({
          harnessId: agyId,
          action: "switchAccount",
          accountId: slotBId,
        }),
      ).resolves.toBeUndefined();
      await expect(
        controller.preflightMutation({ harnessId: agyId, action: "logout" }),
      ).resolves.toBeUndefined();

      // External client WAL rejects switchAccount & logout (without accountId) with -32089.
      const externalWal = path.join(walDir, "external-client.db-wal");
      await writeFile(externalWal, Buffer.from("external-wal-frame"));
      await expect(
        controller.preflightMutation({
          harnessId: agyId,
          action: "switchAccount",
          accountId: slotBId,
        }),
      ).rejects.toMatchObject({ code: -32089 });
      await expect(
        controller.preflightMutation({ harnessId: agyId, action: "logout" }),
      ).rejects.toMatchObject({ code: -32089 });
      await expect(
        controller.preflightMutation({ harnessId: agyId, action: "logout", accountId: slotAId }),
      ).rejects.toMatchObject({ code: -32089 });
      await expect(
        controller.preflightMutation({
          harnessId: agyId,
          action: "loginStart",
          methodId: ANTIGRAVITY_OAUTH_METHOD_ID,
        }),
      ).rejects.toMatchObject({ code: -32089 });
      await expect(
        controller.preflightMutation({
          harnessId: agyId,
          action: "loginStart",
          methodId: ANTIGRAVITY_OAUTH_METHOD_ID,
          addAsNewSlot: true,
        }),
      ).resolves.toEqual({ mutatesLiveCredential: false });

      // When live Keyring is empty despite stale index.activeSlotId, addAsNewSlot falls back to
      // mutating live Keyring and must surface external WAL conflicts (-32089) unless forced.
      keyring.items.delete(liveKey);
      await expect(
        controller.preflightMutation({
          harnessId: agyId,
          action: "loginStart",
          methodId: ANTIGRAVITY_OAUTH_METHOD_ID,
          addAsNewSlot: true,
        }),
      ).rejects.toMatchObject({ code: -32089 });
      await expect(
        controller.preflightMutation({
          harnessId: agyId,
          action: "loginStart",
          methodId: ANTIGRAVITY_OAUTH_METHOD_ID,
          addAsNewSlot: true,
          force: true,
        }),
      ).resolves.toEqual({ mutatesLiveCredential: true });
      keyring.items.set(liveKey, encodeGoKeyringBase64(payloadA));

      // force: true overrides external WAL conflict; standby slot logout & no-op switch are allowed.
      await expect(
        controller.preflightMutation({
          harnessId: agyId,
          action: "switchAccount",
          accountId: slotBId,
          force: true,
        }),
      ).resolves.toBeUndefined();
      await expect(
        controller.preflightMutation({ harnessId: agyId, action: "logout", force: true }),
      ).resolves.toBeUndefined();
      await expect(
        controller.preflightMutation({
          harnessId: agyId,
          action: "logout",
          accountId: slotBId,
        }),
      ).resolves.toBeUndefined();
      await expect(
        controller.preflightMutation({
          harnessId: agyId,
          action: "switchAccount",
          accountId: slotAId,
        }),
      ).resolves.toBeUndefined();

      // Missing target slot rejects before turning down active turns.
      ownIds = ["own-session-1", "external-client"];
      await expect(
        controller.preflightMutation({
          harnessId: agyId,
          action: "switchAccount",
          accountId: "nonexistent-slot",
        }),
      ).rejects.toThrow(/does not exist/i);

      // Preflight never closes sessions, writes Keyring, or triggers auth change notifications.
      expect(closeIdleSessions).not.toHaveBeenCalled();
      expect(onAuthChanged).not.toHaveBeenCalled();
      expect(keyring.writeCalls).toHaveLength(0);
    } finally {
      await controller.dispose();
    }
  });

  it("does not roll back live Keyring when logout/switchAccount runs right after a succeeded login before loginStatus clears activeLogin", async () => {
    const home = await makeTempDir("cx-agy-post-success-");
    const slotsDir = await makeTempDir("cx-agy-post-success-slots-");
    const keyring = createMockMacKeyring();
    const liveKey = `${ANTIGRAVITY_KEYRING_SERVICE}\0${ANTIGRAVITY_KEYRING_ACCOUNT}`;
    const payloadA: AntigravityOAuthTokenPayload = {
      id_token_email: "alice@example.com",
      token: { refresh_token: "ref-a" },
    };
    const payloadB: AntigravityOAuthTokenPayload = {
      id_token_email: "bob@example.com",
      token: { refresh_token: "ref-b" },
    };
    keyring.items.set(liveKey, encodeGoKeyringBase64(payloadA));

    let spawnedChild: FakeChildProcess | undefined;
    let authChangedCount = 0;
    const controller = new AntigravityAuthController({
      environment: { HOME: home },
      authSlotsDir: slotsDir,
      hasActiveTurn: () => false,
      closeIdleSessions: async () => undefined,
      onAuthChanged: () => {
        authChangedCount += 1;
      },
      dependencies: {
        storage: { platform: "darwin", homeDirectory: home, runCommand: keyring.runner },
        resolveExecutable: () => "/fake/agy",
        initialUrlWaitMs: 50,
        spawnLoginProcess: () => {
          spawnedChild = new FakeChildProcess();
          setImmediate(() => {
            spawnedChild?.stdout.write(
              "Open https://accounts.google.com/o/oauth2/auth?client_id=agy\n",
            );
          });
          return spawnedChild as unknown as ChildProcess;
        },
      },
    });

    try {
      const initial = await controller.handle({ harnessId: agyId, action: "status" });
      const slotAId = initial.accounts[0]!.id;

      await controller.handle({
        harnessId: agyId,
        action: "loginStart",
        methodId: ANTIGRAVITY_OAUTH_METHOD_ID,
      });
      // Login completes and writes Bob into live Keyring, exiting 0 (without loginStatus clearing #activeLogin).
      keyring.items.set(liveKey, encodeGoKeyringBase64(payloadB));
      spawnedChild!.finish(0);
      await vi.waitFor(() => {
        expect(authChangedCount).toBeGreaterThan(0);
      });

      // Immediately deleting old slot A before loginStatus must NOT roll back live Keyring to Alice.
      const afterDeleteA = await controller.handle({
        harnessId: agyId,
        action: "logout",
        accountId: slotAId,
      });
      expect(afterDeleteA.accounts.some((a) => a.id === slotAId)).toBe(false);
      expect(afterDeleteA.accounts.some((a) => a.email === "bob@example.com" && a.active)).toBe(
        true,
      );
      expect(decodeAntigravityKeyringPayload(keyring.items.get(liveKey)!)).toEqual(payloadB);
    } finally {
      await controller.dispose();
    }
  });

  it("writes live Keyring and authenticates when addAsNewSlot login runs with stale activeSlotId but empty live Keyring", async () => {
    const home = await makeTempDir("cx-agy-stale-active-");
    const slotsDir = await makeTempDir("cx-agy-stale-active-slots-");
    const keyring = createMockMacKeyring();
    const liveKey = `${ANTIGRAVITY_KEYRING_SERVICE}\0${ANTIGRAVITY_KEYRING_ACCOUNT}`;
    const payloadA: AntigravityOAuthTokenPayload = {
      id_token_email: "alice@example.com",
      token: { access_token: "acc-a", refresh_token: "ref-a" },
    };
    const payloadB: AntigravityOAuthTokenPayload = {
      id_token_email: "bob@example.com",
      token: { access_token: "acc-b", refresh_token: "ref-b" },
    };
    keyring.items.set(liveKey, encodeGoKeyringBase64(payloadA));

    let spawnedChild: FakeChildProcess | undefined;
    let spawnedEnv: NodeJS.ProcessEnv | undefined;
    let authChangedCount = 0;

    const controller = new AntigravityAuthController({
      environment: { HOME: home },
      authSlotsDir: slotsDir,
      hasActiveTurn: () => false,
      closeIdleSessions: async () => undefined,
      onAuthChanged: () => {
        authChangedCount += 1;
      },
      dependencies: {
        storage: { platform: "darwin", homeDirectory: home, runCommand: keyring.runner },
        resolveExecutable: () => "/fake/agy",
        initialUrlWaitMs: 50,
        submitSettleWaitMs: 200,
        spawnLoginProcess: (_exec, _args, options) => {
          spawnedEnv = options.env;
          spawnedChild = new FakeChildProcess();
          setImmediate(() => {
            spawnedChild?.stdout.write(
              "Open https://accounts.google.com/o/oauth2/auth?client_id=agy\n",
            );
          });
          return spawnedChild as unknown as ChildProcess;
        },
      },
    });

    try {
      // Seed slot A into index.json as activeSlotId, then externally remove live Keyring (e.g. `agy logout`).
      const initial = await controller.handle({ harnessId: agyId, action: "status" });
      expect(initial.authenticated).toBe(true);
      expect(initial.activeAccountId).toBeDefined();

      keyring.items.delete(liveKey);
      const loggedOutExternally = await controller.handle({ harnessId: agyId, action: "status" });
      expect(loggedOutExternally.authenticated).toBe(false);
      expect(loggedOutExternally.accounts).toHaveLength(1);

      // UI sends addAsNewSlot: true because accounts.length > 0. Without a live credential, login
      // must NOT run in an isolated temp HOME; it must write live Keyring and authenticate.
      const started = await controller.handle({
        harnessId: agyId,
        action: "loginStart",
        methodId: ANTIGRAVITY_OAUTH_METHOD_ID,
        addAsNewSlot: true,
      });
      expect(spawnedEnv?.HOME).toBe(home);
      expect(spawnedEnv?.SSH_CONNECTION).toBeUndefined();

      keyring.items.set(liveKey, encodeGoKeyringBase64(payloadB));
      spawnedChild!.finish(0);
      await vi.waitFor(() => {
        expect(authChangedCount).toBeGreaterThan(0);
      });

      const finished = await controller.handle({
        harnessId: agyId,
        action: "loginStatus",
        loginId: started.activeLogin!.loginId,
      });
      expect(finished.authenticated).toBe(true);
      expect(finished.activeLogin?.state).toBe("succeeded");
      const bobSlot = finished.accounts.find((a) => a.email === "bob@example.com");
      expect(bobSlot).toBeDefined();
      expect(finished.activeAccountId).toBe(bobSlot!.id);
      expect(decodeAntigravityKeyringPayload(keyring.items.get(liveKey)!)).toEqual(payloadB);
    } finally {
      await controller.dispose();
    }
  });

  it("completes standby login immediately without waiting for quota inspection, persists quota asynchronously, and stops safely on dispose", async () => {
    const home = await makeTempDir("cx-agy-async-quota-");
    const slotsDir = await makeTempDir("cx-agy-async-quota-slots-");
    const keyring = createMockMacKeyring();
    const liveKey = `${ANTIGRAVITY_KEYRING_SERVICE}\0${ANTIGRAVITY_KEYRING_ACCOUNT}`;
    const payloadA: AntigravityOAuthTokenPayload = {
      id_token_email: "alice@example.com",
      token: { access_token: "acc-a", refresh_token: "ref-a" },
    };
    const payloadB: AntigravityOAuthTokenPayload = {
      id_token_email: "bob@example.com",
      token: { access_token: "acc-b", refresh_token: "ref-b" },
    };
    const payloadC: AntigravityOAuthTokenPayload = {
      id_token_email: "carol@example.com",
      token: { access_token: "acc-c", refresh_token: "ref-c" },
    };
    keyring.items.set(liveKey, encodeGoKeyringBase64(payloadA));

    const quotaResolvers = new Map<
      string,
      PromiseWithResolvers<{
        credits: { label: string; usedPercent: number; periodType: "five_hour" };
        observedAt: string;
        plan: string;
      } | null>
    >();
    const inspectSlotQuota = vi.fn((payload: AntigravityOAuthTokenPayload) => {
      const email = payload.id_token_email ?? "unknown";
      const deferred = Promise.withResolvers<{
        credits: { label: string; usedPercent: number; periodType: "five_hour" };
        observedAt: string;
        plan: string;
      } | null>();
      quotaResolvers.set(email, deferred);
      return deferred.promise;
    });

    const controller = new AntigravityAuthController({
      environment: { HOME: home },
      authSlotsDir: slotsDir,
      hasActiveTurn: () => false,
      closeIdleSessions: async () => undefined,
      onAuthChanged: () => undefined,
      dependencies: {
        storage: { platform: "darwin", homeDirectory: home, runCommand: keyring.runner },
        resolveExecutable: () => "/fake/agy",
        inspectSlotQuota,
        initialUrlWaitMs: 500,
        submitSettleWaitMs: 500,
        spawnLoginProcess: (_exec, _args, opts) => {
          const child = new FakeChildProcess();
          let buf = "";
          child.stdin.setEncoding("utf8");
          child.stdin.on("data", (chunk: string) => {
            buf += chunk;
            const payload = buf.includes("code-b\n")
              ? payloadB
              : buf.includes("code-c\n")
                ? payloadC
                : null;
            if (!payload) return;
            const targetHome = opts.env.HOME!;
            void (async () => {
              const cliDir = path.join(targetHome, ".gemini", "antigravity-cli");
              await mkdir(cliDir, { recursive: true });
              await writeFile(
                path.join(cliDir, "antigravity-oauth-token"),
                JSON.stringify(payload),
              );
              child.finish(0);
            })();
          });
          setImmediate(() => {
            child.stdout.write("Open https://accounts.google.com/o/oauth2/auth?client_id=agy\n");
          });
          return child as unknown as ChildProcess;
        },
      },
    });

    try {
      await controller.handle({ harnessId: agyId, action: "status" });

      // 1. Standby login for Bob returns succeeded immediately while quota probe is still pending.
      const startedB = await controller.handle({
        harnessId: agyId,
        action: "loginStart",
        methodId: ANTIGRAVITY_OAUTH_METHOD_ID,
        addAsNewSlot: true,
      });
      const submittedB = await controller.handle({
        harnessId: agyId,
        action: "loginSubmit",
        loginId: startedB.activeLogin!.loginId,
        input: "code-b",
      });
      expect(submittedB.activeLogin?.state).toBe("succeeded");
      const bobBefore = submittedB.accounts.find((a) => a.email === "bob@example.com");
      expect(bobBefore).toBeDefined();
      expect(bobBefore?.cachedCredits).toBeUndefined();
      expect(quotaResolvers.has("bob@example.com")).toBe(true);

      // Resolving the background probe writes cachedCredits and plan asynchronously.
      quotaResolvers.get("bob@example.com")!.resolve({
        credits: {
          label: "Gemini Models · 5-hour window",
          usedPercent: 40,
          periodType: "five_hour",
        },
        observedAt: "2026-12-14T10:00:00.000Z",
        plan: "AI Pro",
      });
      await vi.waitFor(async () => {
        const latest = await controller.handle({ harnessId: agyId, action: "status" });
        const bobAfter = latest.accounts.find((a) => a.email === "bob@example.com");
        expect(bobAfter?.cachedCredits?.usedPercent).toBe(40);
        expect(bobAfter?.plan).toBe("AI Pro");
      });

      // 2. Standby login for Carol followed by immediate dispose() must not hang or write after dispose.
      const startedC = await controller.handle({
        harnessId: agyId,
        action: "loginStart",
        methodId: ANTIGRAVITY_OAUTH_METHOD_ID,
        addAsNewSlot: true,
      });
      const submittedC = await controller.handle({
        harnessId: agyId,
        action: "loginSubmit",
        loginId: startedC.activeLogin!.loginId,
        input: "code-c",
      });
      expect(submittedC.activeLogin?.state).toBe("succeeded");
      expect(quotaResolvers.has("carol@example.com")).toBe(true);

      await controller.dispose();
      quotaResolvers.get("carol@example.com")!.resolve({
        credits: {
          label: "Gemini Models · 5-hour window",
          usedPercent: 90,
          periodType: "five_hour",
        },
        observedAt: "2026-12-14T10:05:00.000Z",
        plan: "Ultra 20x",
      });
      await new Promise((resolve) => setTimeout(resolve, 20));

      const rawIndex = JSON.parse(
        await readFile(path.join(slotsDir, "antigravity", "index.json"), "utf8"),
      ) as { slots: Array<{ email?: string; cachedCredits?: unknown; plan?: string }> };
      const carolPersisted = rawIndex.slots.find((slot) => slot.email === "carol@example.com");
      expect(carolPersisted).toBeDefined();
      expect(carolPersisted?.cachedCredits).toBeUndefined();
      expect(carolPersisted?.plan).toBeUndefined();
    } finally {
      await controller.dispose();
    }
  });

  it("sets canSubmitCode and canSubmitCallback to false once stdin is closed, child exits, or code was already submitted", async () => {
    const home = await makeTempDir("cx-agy-cansubmit-");
    const slotsDir = await makeTempDir("cx-agy-cansubmit-slots-");
    const keyring = createMockMacKeyring();

    let spawnedChild: FakeChildProcess | undefined;
    const controller = new AntigravityAuthController({
      environment: { HOME: home },
      authSlotsDir: slotsDir,
      hasActiveTurn: () => false,
      closeIdleSessions: async () => undefined,
      onAuthChanged: () => undefined,
      dependencies: {
        storage: { platform: "darwin", homeDirectory: home, runCommand: keyring.runner },
        resolveExecutable: () => "/fake/agy",
        initialUrlWaitMs: 200,
        submitSettleWaitMs: 30,
        spawnLoginProcess: () => {
          spawnedChild = new FakeChildProcess();
          setImmediate(() => {
            spawnedChild?.stdout.write(
              "Open https://accounts.google.com/o/oauth2/auth?client_id=agy\n",
            );
          });
          return spawnedChild as unknown as ChildProcess;
        },
      },
    });

    try {
      // 1. Destroying stdin disables manual submission immediately.
      const started1 = await controller.handle({
        harnessId: agyId,
        action: "loginStart",
        methodId: ANTIGRAVITY_OAUTH_METHOD_ID,
      });
      expect(started1.activeLogin?.canSubmitCode).toBe(true);
      expect(started1.activeLogin?.canSubmitCallback).toBe(true);

      spawnedChild!.stdin.destroy();
      const afterDestroy = await controller.handle({
        harnessId: agyId,
        action: "loginStatus",
        loginId: started1.activeLogin!.loginId,
      });
      expect(afterDestroy.activeLogin?.canSubmitCode).toBe(false);
      expect(afterDestroy.activeLogin?.canSubmitCallback).toBe(false);

      // 2. Child exiting before close/finalization disables manual submission.
      const started2 = await controller.handle({
        harnessId: agyId,
        action: "loginStart",
        methodId: ANTIGRAVITY_OAUTH_METHOD_ID,
      });
      spawnedChild!.exitCode = 0;
      const afterExit = await controller.handle({
        harnessId: agyId,
        action: "status",
      });
      expect(afterExit.activeLogin?.canSubmitCode).toBe(false);
      expect(afterExit.activeLogin?.canSubmitCallback).toBe(false);

      // 3. Submitting once disables further submission while still waiting for subprocess completion.
      const started3 = await controller.handle({
        harnessId: agyId,
        action: "loginStart",
        methodId: ANTIGRAVITY_OAUTH_METHOD_ID,
      });
      const afterSubmit = await controller.handle({
        harnessId: agyId,
        action: "loginSubmit",
        loginId: started3.activeLogin!.loginId,
        input: "slow-code",
      });
      expect(afterSubmit.activeLogin?.state).toBe("waiting");
      expect(afterSubmit.activeLogin?.canSubmitCode).toBe(false);
      expect(afterSubmit.activeLogin?.canSubmitCallback).toBe(false);
    } finally {
      await controller.dispose();
    }
  });
});
