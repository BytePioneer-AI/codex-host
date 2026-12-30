// SPDX-License-Identifier: LGPL-3.0-only

import { createCipheriv, pbkdf2Sync, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  DEFAULT_KEYCHAIN_TIMEOUT_MS,
  GROK_BOT_DESKTOP_LOCAL_STATE_FILE,
  GROK_BOT_DESKTOP_SECRETS_FILE,
  GROK_BOT_HARNESS_ID,
  GROK_BOT_LOCAL_DESKTOP_METHOD_ID,
  GrokBotAdapter,
  decryptElectronSafeStorageV10,
  decryptWindowsElectronSafeStorageV10,
  discoverLocalDesktopCredential,
  tryDiscoverLocalDesktopCredential,
} from "../src/index.js";
import { MockGrokConnectServer, makeFakeJwt } from "./mock-connect-server.js";

function encryptElectronSafeStorageV10(
  plaintext: string,
  password: string,
  platform: NodeJS.Platform = "darwin",
): Buffer {
  const iterations = platform === "darwin" ? 1003 : 1;
  const effectivePassword = platform === "linux" ? "peanuts" : password;
  const key = pbkdf2Sync(effectivePassword, "saltysalt", iterations, 16, "sha1");
  const iv = Buffer.alloc(16, 0x20);
  const cipher = createCipheriv("aes-128-cbc", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return Buffer.concat([Buffer.from("v10", "ascii"), encrypted]);
}

function encryptWindowsElectronSafeStorageV10(plaintext: string, masterKey: Buffer): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", masterKey, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([Buffer.from("v10", "ascii"), iv, encrypted, tag]);
}

describe("Local Grok Bot Desktop credential discovery, macOS Keychain guard & Windows AES-256-GCM", () => {
  let server: MockGrokConnectServer;
  let tempDir: string;
  let desktopDir: string;
  let slotsDir: string;
  const testPassword = "test-keychain-safe-storage-password";

  beforeEach(async () => {
    server = new MockGrokConnectServer();
    await server.start();
    tempDir = await mkdtemp(path.join(os.tmpdir(), "grok-bot-local-desktop-"));
    desktopDir = path.join(tempDir, "Grok Bot");
    slotsDir = path.join(tempDir, "slots");
    await mkdir(desktopDir, { recursive: true });
  });

  afterEach(async () => {
    await server.stop();
    await rm(tempDir, { recursive: true, force: true });
  });

  async function writeEncryptedSandSecrets(opts: {
    accessToken: string;
    refreshToken?: string;
    email?: string;
    teamId?: string;
    machineId?: string;
    platform?: NodeJS.Platform;
    format?: "base64" | "hex" | "buffer-json";
    windowsMasterKey?: Buffer;
  }): Promise<void> {
    const plat = opts.platform ?? "darwin";
    const encode = (value: string): unknown => {
      const buf =
        plat === "win32" && opts.windowsMasterKey
          ? encryptWindowsElectronSafeStorageV10(value, opts.windowsMasterKey)
          : encryptElectronSafeStorageV10(value, testPassword, plat);
      if (opts.format === "hex") return buf.toString("hex");
      if (opts.format === "buffer-json") return { type: "Buffer", data: [...buf] };
      return buf.toString("base64");
    };
    const accountHash = "a".repeat(64);
    const cursorAccounts = JSON.stringify({
      active: accountHash,
      accounts: {
        [accountHash]: {
          "cursor-access-token": encode(opts.accessToken),
          ...(opts.refreshToken ? { "cursor-refresh-token": encode(opts.refreshToken) } : {}),
          ...(opts.email || opts.teamId
            ? {
                "cursor-account-profile": encode(
                  JSON.stringify({ email: opts.email, selectedTeamId: opts.teamId }),
                ),
              }
            : {}),
        },
      },
    });
    const secretsJson = {
      version: 1,
      ...(opts.machineId ? { "cursor-machine-id": encode(opts.machineId) } : {}),
      "cursor-accounts": cursorAccounts,
    };
    await writeFile(
      path.join(desktopDir, GROK_BOT_DESKTOP_SECRETS_FILE),
      JSON.stringify(secretsJson, null, 2),
      "utf8",
    );
  }

  it("requests macOS Keychain at most once (single-flight) when needed, then caches the verified slot", async () => {
    expect(DEFAULT_KEYCHAIN_TIMEOUT_MS).toBe(60_000);
    const jwt = makeFakeJwt({
      email: "desktop-user@example.com",
      exp: Math.floor(Date.now() / 1000) + 3600,
    });

    // Verify low-level PBKDF2-SHA1 + AES-128-CBC round-trip on darwin and linux
    const darwinEnc = encryptElectronSafeStorageV10("hello-grok-bot", testPassword, "darwin");
    expect(decryptElectronSafeStorageV10(darwinEnc, testPassword, "darwin")).toBe("hello-grok-bot");
    expect(decryptElectronSafeStorageV10(darwinEnc, "wrong-pass", "darwin")).toBeNull();
    const linuxEnc = encryptElectronSafeStorageV10("linux-secret", "ignored", "linux");
    expect(decryptElectronSafeStorageV10(linuxEnc, "", "linux")).toBe("linux-secret");

    // Hex encoding check with allowKeychainPrompt: true
    await writeEncryptedSandSecrets({
      accessToken: jwt,
      refreshToken: "refresh-hex",
      format: "hex",
    });
    const hexFound = await tryDiscoverLocalDesktopCredential({
      desktopAppDataDir: desktopDir,
      platform: "darwin",
      allowKeychainPrompt: true,
      readSafeStoragePassword: async () => testPassword,
    });
    expect(hexFound?.tokens.accessToken).toBe(jwt);
    expect(hexFound?.tokens.refreshToken).toBe("refresh-hex");

    // Write real macOS base64 v10 secrets
    await writeEncryptedSandSecrets({
      accessToken: jwt,
      refreshToken: "refresh-desktop-1",
      email: "desktop-user@example.com",
      teamId: "team-desktop-7",
      machineId: "desktop-machine-1234",
      format: "base64",
    });

    server.onUnary = (method, _body, headers) => {
      if (method === "ListGrokBotAgents") {
        expect(headers.authorization).toBe(`Bearer ${jwt}`);
        expect(headers["x-cursor-team-id"]).toBe("team-desktop-7");
        return { body: { agents: [{ agent_id: "bot-1", name: "My Desktop Bot" }] } };
      }
      return { body: {} };
    };

    let keychainReads = 0;
    const adapter = new GrokBotAdapter({
      authSlotsDir: slotsDir,
      desktopAppDataDir: desktopDir,
      apiBaseUrl: server.baseUrl,
      authOptions: {
        localDesktopDiscovery: {
          platform: "darwin",
          readSafeStoragePassword: async () => {
            keychainReads += 1;
            return testPassword;
          },
        },
      },
    });

    try {
      // Concurrent inspect() + auth.status across 4 independent adapter instances sharing authSlotsDir
      // MUST coalesce into strictly 1 Keychain prompt total!
      const extraAdapters = Array.from(
        { length: 3 },
        () =>
          new GrokBotAdapter({
            authSlotsDir: slotsDir,
            desktopAppDataDir: desktopDir,
            apiBaseUrl: server.baseUrl,
            authOptions: {
              localDesktopDiscovery: {
                platform: "darwin",
                readSafeStoragePassword: async () => {
                  keychainReads += 1;
                  await new Promise((r) => setTimeout(r, 25));
                  return testPassword;
                },
              },
            },
          }),
      );
      try {
        const [firstInspect, firstStatus, ...extraInspects] = await Promise.all([
          adapter.inspect(),
          adapter.auth.handle({
            harnessId: GROK_BOT_HARNESS_ID,
            action: "status",
          }),
          ...extraAdapters.map((instance) => instance.inspect()),
        ]);
        expect(firstInspect.status).toBe("ready");
        expect(firstStatus.authenticated).toBe(true);
        for (const extra of extraInspects) {
          expect(extra.status).toBe("ready");
        }
        expect(keychainReads).toBe(1);
      } finally {
        await Promise.all(extraAdapters.map((instance) => instance.close()));
      }

      const status = await adapter.auth.handle({
        harnessId: GROK_BOT_HARNESS_ID,
        action: "status",
      });
      expect(status.authenticated).toBe(true);
      expect(status.accounts[0]).toMatchObject({
        label: "Grok Bot Desktop (Local)",
        authKind: "local-desktop",
        email: "desktop-user@example.com",
        active: true,
      });
      // Subsequent calls use saved slot without re-reading Keychain
      expect(keychainReads).toBe(1);
    } finally {
      await adapter.close();
    }
  });

  it("remembers macOS Keychain denial/timeout to prevent reprompting and allows explicit import-local-desktop retry", async () => {
    const jwt = makeFakeJwt({
      email: "denied@example.com",
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    await writeEncryptedSandSecrets({ accessToken: jwt, format: "base64" });

    server.onUnary = (method) =>
      method === "ListGrokBotAgents" ? { body: { agents: [] } } : { body: {} };

    let calls = 0;
    let shouldAllow = false;
    const adapter = new GrokBotAdapter({
      authSlotsDir: slotsDir,
      desktopAppDataDir: desktopDir,
      apiBaseUrl: server.baseUrl,
      authOptions: {
        localDesktopDiscovery: {
          platform: "darwin",
          readSafeStoragePassword: async () => {
            calls += 1;
            if (!shouldAllow) {
              const err = Object.assign(new Error("timed out"), {
                killed: true,
                signal: "SIGTERM",
              });
              throw err;
            }
            return testPassword;
          },
        },
      },
    });

    try {
      // First inspect() requests Keychain once and hits timeout/denial -> falls back to authenticationRequired
      const first = await adapter.inspect();
      expect(first.status).toBe("unavailable");
      if (first.status !== "ready") {
        expect(first.error.code).toBe("authenticationRequired");
        expect(first.error.message).toContain("始终允许");
      }
      expect(calls).toBe(1);

      // Subsequent inspect() / status() on this instance AND a fresh sibling instance sharing authSlotsDir
      // do NOT reprompt because denial/timeout is remembered across instances
      await adapter.inspect();
      await adapter.auth.handle({ harnessId: GROK_BOT_HARNESS_ID, action: "status" });
      const sibling = new GrokBotAdapter({
        authSlotsDir: slotsDir,
        desktopAppDataDir: desktopDir,
        apiBaseUrl: server.baseUrl,
        authOptions: {
          localDesktopDiscovery: {
            platform: "darwin",
            readSafeStoragePassword: async () => {
              calls += 1;
              return testPassword;
            },
          },
        },
      });
      try {
        const siblingRes = await sibling.inspect();
        expect(siblingRes.status).toBe("unavailable");
      } finally {
        await sibling.close();
      }
      expect(calls).toBe(1);

      // Explicit import-local-desktop retries and succeeds once user approves
      shouldAllow = true;
      const imported = await adapter.auth.handle({
        harnessId: GROK_BOT_HARNESS_ID,
        action: "loginStart",
        methodId: GROK_BOT_LOCAL_DESKTOP_METHOD_ID,
      });
      expect(imported.authenticated).toBe(true);
      expect(calls).toBe(2);
    } finally {
      await adapter.close();
    }
  });

  it("smoothly falls back to authenticationRequired on 401 liveness failure and missing files", async () => {
    const expiredJwt = makeFakeJwt({
      email: "expired@example.com",
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    await writeEncryptedSandSecrets({ accessToken: expiredJwt, format: "base64" });

    server.onUnary = (method) =>
      method === "ListGrokBotAgents"
        ? { status: 401, body: { code: "unauthenticated", message: "token expired" } }
        : { body: {} };

    const adapter = new GrokBotAdapter({
      authSlotsDir: slotsDir,
      desktopAppDataDir: desktopDir,
      apiBaseUrl: server.baseUrl,
      authOptions: {
        localDesktopDiscovery: {
          platform: "darwin",
          readSafeStoragePassword: async () => testPassword,
        },
      },
    });

    try {
      const res = await adapter.inspect({ credentialAccess: "allow" });
      expect(res.status).toBe("unavailable");
      if (res.status !== "ready") expect(res.error.code).toBe("authenticationRequired");

      await expect(
        adapter.auth.handle({
          harnessId: GROK_BOT_HARNESS_ID,
          action: "loginStart",
          methodId: GROK_BOT_LOCAL_DESKTOP_METHOD_ID,
        }),
      ).rejects.toThrow("verification failed");
    } finally {
      await adapter.close();
    }

    const missingResult = await discoverLocalDesktopCredential({
      desktopAppDataDir: path.join(tempDir, "nonexistent-dir"),
      platform: "darwin",
      allowKeychainPrompt: true,
    });
    expect(missingResult).toEqual({ ok: false, reason: "missing" });
  });

  it("decrypts Windows Local State DPAPI master key + v10 AES-256-GCM sand-secrets.json and auto-discovers silently", async () => {
    const masterKey = randomBytes(32);
    const fakeDpapiBlob = Buffer.from("simulated-windows-dpapi-wrapped-key");
    const wrappedEncryptedKey = Buffer.concat([
      Buffer.from("DPAPI", "ascii"),
      fakeDpapiBlob,
    ]).toString("base64");

    // Verify low-level Windows AES-256-GCM decryption
    const sampleCipher = encryptWindowsElectronSafeStorageV10("win-secret-payload", masterKey);
    expect(decryptWindowsElectronSafeStorageV10(sampleCipher, masterKey)).toBe(
      "win-secret-payload",
    );
    expect(decryptWindowsElectronSafeStorageV10(sampleCipher, randomBytes(32))).toBeNull();

    await writeFile(
      path.join(desktopDir, GROK_BOT_DESKTOP_LOCAL_STATE_FILE),
      JSON.stringify({ os_crypt: { encrypted_key: wrappedEncryptedKey } }),
      "utf8",
    );

    const winJwt = makeFakeJwt({
      email: "win-user@example.com",
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    await writeEncryptedSandSecrets({
      accessToken: winJwt,
      refreshToken: "win-refresh-1",
      email: "win-user@example.com",
      teamId: "win-team-3",
      platform: "win32",
      windowsMasterKey: masterKey,
    });

    server.onUnary = (method, _body, headers) => {
      if (method === "ListGrokBotAgents") {
        expect(headers.authorization).toBe(`Bearer ${winJwt}`);
        expect(headers["x-cursor-team-id"]).toBe("win-team-3");
        return { body: { agents: [{ agent_id: "win-bot", name: "Win Bot" }] } };
      }
      return { body: {} };
    };

    let dpapiCalls = 0;
    const adapter = new GrokBotAdapter({
      authSlotsDir: slotsDir,
      desktopAppDataDir: desktopDir,
      apiBaseUrl: server.baseUrl,
      authOptions: {
        localDesktopDiscovery: {
          platform: "win32",
          decryptWindowsDpapiBytes: async (blob) => {
            dpapiCalls += 1;
            expect(blob.equals(fakeDpapiBlob)).toBe(true);
            return masterKey;
          },
        },
      },
    });

    try {
      // On Windows (no Keychain password prompt), passive inspect() auto-discovers silently!
      const inspection = await adapter.inspect();
      expect(inspection.status).toBe("ready");
      expect(dpapiCalls).toBe(1);

      const status = await adapter.auth.handle({
        harnessId: GROK_BOT_HARNESS_ID,
        action: "status",
      });
      expect(status.authenticated).toBe(true);
      expect(status.accounts[0]).toMatchObject({
        label: "Grok Bot Desktop (Local)",
        authKind: "local-desktop",
        email: "win-user@example.com",
      });
    } finally {
      await adapter.close();
    }
  });
});
