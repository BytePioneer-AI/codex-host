import { createCipheriv, createHash, pbkdf2Sync } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  MUSE_APP_HARNESS_ID,
  MUSE_BROWSER_METHOD_ID,
  MUSE_COOKIE_METHOD_ID,
  MUSE_IMPORT_LOCAL_BROWSER_METHOD_ID,
  MuseAppAdapter,
  discoverLocalBrowserCookies,
} from "../src/index.js";
import { MockMuseServer } from "./mock-muse-server.js";

const CHROMIUM_EPOCH_OFFSET_US = 11_644_473_600n * 1_000_000n;
const CHROMIUM_MAC_IV = Buffer.alloc(16, 0x20);

function encryptMacChromiumCookie(
  plaintext: string,
  hostKey: string,
  keychainPassword: string,
  includeV130HostHashPrefix: boolean,
): Buffer {
  const key = pbkdf2Sync(keychainPassword, "saltysalt", 1003, 16, "sha1");
  const rawBytes = Buffer.from(plaintext, "utf8");
  const payload = includeV130HostHashPrefix
    ? Buffer.concat([createHash("sha256").update(hostKey, "utf8").digest(), rawBytes])
    : rawBytes;
  const cipher = createCipheriv("aes-128-cbc", key, CHROMIUM_MAC_IV);
  const encrypted = Buffer.concat([cipher.update(payload), cipher.final()]);
  return Buffer.concat([Buffer.from("v10", "ascii"), encrypted]);
}

async function createChromiumCookiesDb(options: {
  userDataDir: string;
  profile?: string;
  metaVersion: number;
  keychainPassword: string;
  includeHostHashPrefix: boolean;
  cookies: Array<{ hostKey: string; name: string; value: string; expired?: boolean }>;
}): Promise<void> {
  const profileDir = path.join(options.userDataDir, options.profile ?? "Default");
  await mkdir(profileDir, { recursive: true });
  const dbPath = path.join(profileDir, "Cookies");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE cookies (
        host_key TEXT NOT NULL,
        name TEXT NOT NULL,
        value TEXT NOT NULL DEFAULT '',
        encrypted_value BLOB NOT NULL,
        expires_utc INTEGER NOT NULL
      );
    `);
    db.prepare("INSERT INTO meta (key, value) VALUES ('version', ?)").run(
      String(options.metaVersion),
    );
    const futureUs = BigInt(Date.now() + 3_600_000) * 1000n + CHROMIUM_EPOCH_OFFSET_US;
    const pastUs = BigInt(Date.now() - 3_600_000) * 1000n + CHROMIUM_EPOCH_OFFSET_US;
    const insert = db.prepare(
      "INSERT INTO cookies (host_key, name, value, encrypted_value, expires_utc) VALUES (?, ?, '', ?, ?)",
    );
    for (const cookie of options.cookies) {
      const enc = encryptMacChromiumCookie(
        cookie.value,
        cookie.hostKey,
        options.keychainPassword,
        options.includeHostHashPrefix,
      );
      insert.run(cookie.hostKey, cookie.name, enc, cookie.expired ? pastUs : futureUs);
    }
  } finally {
    db.close();
  }
}

async function createFirefoxCookiesDb(options: {
  profilesRoot: string;
  profileName?: string;
  cookies: Array<{ host: string; name: string; value: string; expired?: boolean }>;
}): Promise<void> {
  const profileDir = path.join(options.profilesRoot, options.profileName ?? "abc.default-release");
  await mkdir(profileDir, { recursive: true });
  const dbPath = path.join(profileDir, "cookies.sqlite");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE moz_cookies (
        host TEXT NOT NULL,
        name TEXT NOT NULL,
        value TEXT NOT NULL,
        expiry INTEGER NOT NULL
      );
    `);
    const futureSec = Math.floor(Date.now() / 1000) + 3600;
    const pastSec = Math.floor(Date.now() / 1000) - 3600;
    const insert = db.prepare(
      "INSERT INTO moz_cookies (host, name, value, expiry) VALUES (?, ?, ?, ?)",
    );
    for (const cookie of options.cookies) {
      insert.run(cookie.host, cookie.name, cookie.value, cookie.expired ? pastSec : futureSec);
    }
  } finally {
    db.close();
  }
}

describe("Meta Muse local browser cookie auto-reuse and fallback", () => {
  const tempDirs: string[] = [];
  const servers: MockMuseServer[] = [];
  const adapters: MuseAppAdapter[] = [];

  afterEach(async () => {
    for (const adapter of adapters.splice(0)) await adapter.close();
    for (const server of servers.splice(0)) await server.close();
    for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  async function makeTempDir() {
    const dir = await mkdtemp(path.join(os.tmpdir(), "codexhost-muse-browser-"));
    tempDirs.push(dir);
    return dir;
  }

  async function startMockServer() {
    const server = new MockMuseServer({
      accounts: [
        {
          cookieToken: "sess-chrome-v130",
          viewerId: "viewer-v130",
          email: "v130@muse.test",
          name: "Chrome v130 User",
        },
        {
          cookieToken: "sess-chrome-legacy",
          viewerId: "viewer-legacy",
          email: "legacy@muse.test",
          name: "Chrome Legacy User",
        },
        {
          cookieToken: "sess-firefox",
          viewerId: "viewer-ff",
          email: "ff@muse.test",
          name: "Firefox User",
        },
      ],
    });
    await server.start();
    servers.push(server);
    return server;
  }

  it("never triggers macOS Keychain on passive inspect/status, and decrypts Chromium v130+ (32B SHA256 prefix) on credentialAccess='allow'", async () => {
    const dir = await makeTempDir();
    const server = await startMockServer();
    const chromeDir = path.join(dir, "Chrome");
    const keychainSecret = "test-chrome-safe-storage-secret";

    await createChromiumCookiesDb({
      userDataDir: chromeDir,
      metaVersion: 24,
      keychainPassword: keychainSecret,
      includeHostHashPrefix: true,
      cookies: [
        { hostKey: ".muse.ai", name: "hatch_sess", value: "sess-chrome-v130" },
        { hostKey: ".muse.ai", name: "hatch_gw", value: "gw-token-1" },
        { hostKey: ".muse.ai", name: "hatch_vml", value: "vml-token-1" },
        { hostKey: ".muse.ai", name: "expired_cookie", value: "stale", expired: true },
      ],
    });

    const readKeychainSecret = vi.fn(async (service: string) =>
      service === "Chrome Safe Storage" ? keychainSecret : undefined,
    );

    const adapter = new MuseAppAdapter({
      authSlotsDir: path.join(dir, "auth-slots"),
      baseUrl: server.baseUrl,
      noiseUrl: server.noiseUrl,
      platform: "darwin",
      browserExecutable: null,
      localBrowserDiscovery: {
        platform: "darwin",
        cdpPorts: [],
        firefoxProfilesRoots: [],
        chromiumTargets: [
          {
            browser: "Chrome",
            keychainService: "Chrome Safe Storage",
            userDataDir: chromeDir,
          },
        ],
        readKeychainSecret,
      },
      gatewayOptions: { heartbeatIntervalMs: 0, idleTimeoutMs: 0, autoReconnect: false },
    });
    adapters.push(adapter);

    // Passive inspect & auth.status must NOT touch macOS Keychain.
    expect(await adapter.inspect({ purpose: "availability" })).toMatchObject({
      status: "unavailable",
      error: { code: "authenticationRequired" },
    });
    const passiveStatus = await adapter.auth.handle({
      harnessId: MUSE_APP_HARNESS_ID,
      action: "status",
    });
    expect(passiveStatus.authenticated).toBe(false);
    expect(readKeychainSecret).not.toHaveBeenCalled();

    // Explicit credentialAccess: "allow" unlocks interactive Keychain read & authenticates.
    const inspection = await adapter.inspect({
      purpose: "availability",
      credentialAccess: "allow",
    });
    expect(inspection).toMatchObject({ status: "ready" });

    const status = await adapter.auth.handle({
      harnessId: MUSE_APP_HARNESS_ID,
      action: "status",
    });
    expect(status.authenticated).toBe(true);
    expect(status.accounts).toHaveLength(1);
    expect(status.accounts[0]).toMatchObject({
      authKind: "local-browser",
      label: "Local Browser (Chrome)",
      email: "v130@muse.test",
      active: true,
    });
    expect(status.methods.map((m) => m.id)).toEqual([
      MUSE_BROWSER_METHOD_ID,
      MUSE_COOKIE_METHOD_ID,
    ]);
    for (const method of status.methods) {
      expect(method.localizations?.en?.label).toBeTruthy();
      expect(method.localizations?.["zh-CN"]?.label).toBeTruthy();
      expect(method.localizations?.["zh-CN"]?.description).toBeTruthy();
      for (const field of method.fields ?? []) {
        expect(field.localizations?.en?.label).toBeTruthy();
        expect(field.localizations?.["zh-CN"]?.label).toBeTruthy();
        expect(field.placeholderLocalizations?.en).toBeTruthy();
        expect(field.placeholderLocalizations?.["zh-CN"]).toBeTruthy();
      }
    }

    // Subsequent inspect reuses the persisted slot without hitting Keychain again.
    expect(await adapter.inspect({ refresh: true })).toMatchObject({ status: "ready" });
    expect(readKeychainSecret).toHaveBeenCalledTimes(1);
  });

  it("decrypts legacy macOS Chromium cookies (without 32-byte host_key prefix)", async () => {
    const dir = await makeTempDir();
    const edgeDir = path.join(dir, "Edge");
    const keychainSecret = "test-edge-secret";

    await createChromiumCookiesDb({
      userDataDir: edgeDir,
      profile: "Profile 1",
      metaVersion: 20,
      keychainPassword: keychainSecret,
      includeHostHashPrefix: false,
      cookies: [
        { hostKey: "muse.ai", name: "hatch_sess", value: "sess-chrome-legacy" },
        { hostKey: "muse.ai", name: "hatch_gw", value: "gw-legacy" },
      ],
    });

    const found = await discoverLocalBrowserCookies({
      platform: "darwin",
      allowInteractiveKeychain: true,
      cdpPorts: [],
      firefoxProfilesRoots: [],
      chromiumTargets: [
        {
          browser: "Edge",
          keychainService: "Microsoft Edge Safe Storage",
          userDataDir: edgeDir,
        },
      ],
      readKeychainSecret: async () => keychainSecret,
    });

    expect(found).toEqual({
      browser: "Edge",
      cookies: { hatch_sess: "sess-chrome-legacy", hatch_gw: "gw-legacy" },
      cookieHeader: "hatch_sess=sess-chrome-legacy; hatch_gw=gw-legacy",
    });
  });

  it("discovers unencrypted Firefox cookies.sqlite and supports explicit import-local-browser", async () => {
    const dir = await makeTempDir();
    const server = await startMockServer();
    const ffRoot = path.join(dir, "FirefoxProfiles");

    await createFirefoxCookiesDb({
      profilesRoot: ffRoot,
      cookies: [
        { host: ".muse.ai", name: "hatch_sess", value: "sess-firefox" },
        { host: ".muse.ai", name: "hatch_vml", value: "vml-ff" },
      ],
    });

    const adapter = new MuseAppAdapter({
      authSlotsDir: path.join(dir, "auth-slots"),
      baseUrl: server.baseUrl,
      noiseUrl: server.noiseUrl,
      platform: "darwin",
      browserExecutable: null,
      localBrowserDiscovery: {
        platform: "darwin",
        cdpPorts: [],
        firefoxProfilesRoots: [ffRoot],
        chromiumTargets: [],
      },
      gatewayOptions: { heartbeatIntervalMs: 0, idleTimeoutMs: 0, autoReconnect: false },
    });
    adapters.push(adapter);

    const status = await adapter.auth.handle({
      harnessId: MUSE_APP_HARNESS_ID,
      action: "status",
    });
    expect(status.authenticated).toBe(true);
    expect(status.accounts[0]).toMatchObject({
      authKind: "local-browser",
      label: "Local Browser (Firefox)",
      email: "ff@muse.test",
    });

    // Logout suppresses immediate auto-reimport, while explicit import-local-browser re-imports cleanly.
    const afterLogout = await adapter.auth.handle({
      harnessId: MUSE_APP_HARNESS_ID,
      action: "logout",
    });
    expect(afterLogout.authenticated).toBe(false);
    expect(await adapter.inspect()).toMatchObject({
      status: "unavailable",
      error: { code: "authenticationRequired" },
    });

    const reimported = await adapter.auth.handle({
      harnessId: MUSE_APP_HARNESS_ID,
      action: "loginStart",
      methodId: MUSE_IMPORT_LOCAL_BROWSER_METHOD_ID,
    });
    expect(reimported.authenticated).toBe(true);
    expect(reimported.accounts[0]?.email).toBe("ff@muse.test");
  });

  it.each([MUSE_IMPORT_LOCAL_BROWSER_METHOD_ID, MUSE_COOKIE_METHOD_ID])(
    "preserves network failures for %s without echoing individual cookie values",
    async (methodId) => {
      const root = await makeTempDir();
      await createFirefoxCookiesDb({
        profilesRoot: root,
        cookies: [{ host: ".muse.ai", name: "hatch_sess", value: "sentinel-session" }],
      });
      const adapter = new MuseAppAdapter({
        browserExecutable: null,
        localBrowserDiscovery: { cdpPorts: [], firefoxProfilesRoots: [root], chromiumTargets: [] },
        fetch: async () => {
          throw new TypeError("fetch failed", {
            cause: new Error("getaddrinfo ENOTFOUND sentinel-session"),
          });
        },
      });
      adapters.push(adapter);
      const login = adapter.auth.handle({
        harnessId: MUSE_APP_HARNESS_ID,
        action: "loginStart",
        methodId,
        ...(methodId === MUSE_COOKIE_METHOD_ID
          ? { secrets: { cookies: "hatch_sess=sentinel-session" } }
          : {}),
      });
      await expect(login).rejects.toThrow(/ENOTFOUND.*Network Proxy/u);
      await expect(login).rejects.not.toThrow(/sentinel|rejected the session/u);
      expect(await adapter.auth.getActiveCredential()).toBeNull();
    },
  );

  it.each([MUSE_IMPORT_LOCAL_BROWSER_METHOD_ID, MUSE_COOKIE_METHOD_ID])(
    "aborts pending %s verification on disposal and ignores late session success",
    async (methodId) => {
      const root = await makeTempDir();
      await createFirefoxCookiesDb({
        profilesRoot: root,
        cookies: [{ host: ".muse.ai", name: "hatch_sess", value: "sentinel-session" }],
      });
      const session = Promise.withResolvers<Response>();
      const verifying = Promise.withResolvers<AbortSignal>();
      const adapter = new MuseAppAdapter({
        browserExecutable: null,
        localBrowserDiscovery: { cdpPorts: [], firefoxProfilesRoots: [root], chromiumTargets: [] },
        fetch: async (url, init) => {
          if (url.endsWith("/api/auth/check")) return Response.json({ ok: true });
          verifying.resolve(init!.signal!);
          return session.promise;
        },
      });
      adapters.push(adapter);
      const login = adapter.auth.handle({
        harnessId: MUSE_APP_HARNESS_ID,
        action: "loginStart",
        methodId,
        secrets: { cookies: "hatch_sess=sentinel-session" },
      });
      const signal = await verifying.promise;
      await adapter.auth.dispose();
      session.resolve(Response.json({ authenticated: true }));
      await expect(login).rejects.toThrow();
      expect(signal.aborted).toBe(true);
      expect(await adapter.auth.getActiveCredential()).toBeNull();
    },
  );

  it("smoothly falls back to authenticationRequired when discovered cookies fail live verification", async () => {
    const dir = await makeTempDir();
    const server = await startMockServer();
    const ffRoot = path.join(dir, "FirefoxProfiles");

    await createFirefoxCookiesDb({
      profilesRoot: ffRoot,
      cookies: [{ host: ".muse.ai", name: "hatch_sess", value: "revoked-or-invalid-token" }],
    });

    const adapter = new MuseAppAdapter({
      authSlotsDir: path.join(dir, "auth-slots"),
      baseUrl: server.baseUrl,
      noiseUrl: server.noiseUrl,
      platform: "darwin",
      browserExecutable: null,
      localBrowserDiscovery: {
        platform: "darwin",
        cdpPorts: [],
        firefoxProfilesRoots: [ffRoot],
        chromiumTargets: [],
      },
      gatewayOptions: { heartbeatIntervalMs: 0, idleTimeoutMs: 0, autoReconnect: false },
    });
    adapters.push(adapter);

    expect(await adapter.inspect({ purpose: "availability" })).toMatchObject({
      status: "unavailable",
      error: { code: "authenticationRequired" },
    });
    expect(await adapter.open({ kind: "create", cwd: dir })).toMatchObject({
      ok: false,
      error: { code: "authenticationRequired" },
    });
    const status = await adapter.auth.handle({
      harnessId: MUSE_APP_HARNESS_ID,
      action: "status",
    });
    expect(status.authenticated).toBe(false);
    expect(status.accounts).toHaveLength(0);
  });

  it("smoothly falls back to authenticationRequired on Keychain denial without repeating prompts, keeping secret-form working", async () => {
    const dir = await makeTempDir();
    const server = await startMockServer();
    const chromeDir = path.join(dir, "Chrome");

    await createChromiumCookiesDb({
      userDataDir: chromeDir,
      metaVersion: 24,
      keychainPassword: "real-password",
      includeHostHashPrefix: true,
      cookies: [{ hostKey: ".muse.ai", name: "hatch_sess", value: "sess-chrome-v130" }],
    });

    const readKeychainSecret = vi.fn(async () => undefined);

    const adapter = new MuseAppAdapter({
      authSlotsDir: path.join(dir, "auth-slots"),
      baseUrl: server.baseUrl,
      noiseUrl: server.noiseUrl,
      platform: "darwin",
      browserExecutable: null,
      localBrowserDiscovery: {
        platform: "darwin",
        cdpPorts: [],
        firefoxProfilesRoots: [],
        chromiumTargets: [
          {
            browser: "Chrome",
            keychainService: "Chrome Safe Storage",
            userDataDir: chromeDir,
          },
        ],
        readKeychainSecret,
      },
      gatewayOptions: { heartbeatIntervalMs: 0, idleTimeoutMs: 0, autoReconnect: false },
    });
    adapters.push(adapter);

    expect(
      await adapter.inspect({ purpose: "availability", credentialAccess: "allow" }),
    ).toMatchObject({
      status: "unavailable",
      error: { code: "authenticationRequired" },
    });
    // Cached interactive failure prevents repeated Keychain prompts on subsequent checks.
    expect(
      await adapter.inspect({ purpose: "availability", credentialAccess: "allow" }),
    ).toMatchObject({
      status: "unavailable",
      error: { code: "authenticationRequired" },
    });
    expect(readKeychainSecret).toHaveBeenCalledTimes(1);

    // Fallback secret-form sign-in continues to work seamlessly.
    const signedIn = await adapter.auth.handle({
      harnessId: MUSE_APP_HARNESS_ID,
      action: "loginStart",
      methodId: MUSE_COOKIE_METHOD_ID,
      secrets: { cookies: "hatch_sess=sess-firefox" },
    });
    expect(signedIn.authenticated).toBe(true);
    expect(await adapter.inspect({ purpose: "availability" })).toMatchObject({ status: "ready" });
  });

  it("surfaces sanitized browser name and upstream rejection reason (e.g. HTTP 403 hatchAdmissionInvalidated) on import-local-browser", async () => {
    const dir = await makeTempDir();
    const server = await startMockServer();
    const chromeDir = path.join(dir, "Chrome");
    const keychainSecret = "test-chrome-secret";
    const secretCookieValue = "super-secret-hatch-sess-value-999";

    await createChromiumCookiesDb({
      userDataDir: chromeDir,
      metaVersion: 24,
      keychainPassword: keychainSecret,
      includeHostHashPrefix: true,
      cookies: [{ hostKey: ".muse.ai", name: "hatch_sess", value: secretCookieValue }],
    });

    server.nextAuthCheckResponses.push({
      status: 403,
      body: { type: "hatchAdmissionInvalidated", reason: "activation", status: 403 },
    });

    const adapter = new MuseAppAdapter({
      authSlotsDir: path.join(dir, "auth-slots"),
      baseUrl: server.baseUrl,
      noiseUrl: server.noiseUrl,
      platform: "darwin",
      browserExecutable: null,
      localBrowserDiscovery: {
        platform: "darwin",
        cdpPorts: [],
        firefoxProfilesRoots: [],
        chromiumTargets: [
          {
            browser: "Chrome",
            keychainService: "Chrome Safe Storage",
            userDataDir: chromeDir,
          },
        ],
        readKeychainSecret: async () => keychainSecret,
      },
      gatewayOptions: { heartbeatIntervalMs: 0, idleTimeoutMs: 0, autoReconnect: false },
    });
    adapters.push(adapter);

    let caughtError: Error | undefined;
    try {
      await adapter.auth.handle({
        harnessId: MUSE_APP_HARNESS_ID,
        action: "loginStart",
        methodId: MUSE_IMPORT_LOCAL_BROWSER_METHOD_ID,
      });
    } catch (error) {
      caughtError = error as Error;
    }

    expect(caughtError).toBeInstanceOf(Error);
    expect(caughtError!.message).toContain("Chrome");
    expect(caughtError!.message).toContain("403");
    expect(caughtError!.message).toContain("hatchAdmissionInvalidated");
    expect(caughtError!.message).not.toContain(secretCookieValue);
    expect(caughtError!.message).not.toContain(keychainSecret);
  });

  it("muse-browser reuses valid local browser cookies immediately without opening a window, and falls back to temp browser on 403", async () => {
    const dir = await makeTempDir();
    const server = await startMockServer();
    const chromeDir = path.join(dir, "Chrome");
    const keychainSecret = "test-chrome-merged-secret";

    await createChromiumCookiesDb({
      userDataDir: chromeDir,
      metaVersion: 24,
      keychainPassword: keychainSecret,
      includeHostHashPrefix: true,
      cookies: [{ hostKey: ".muse.ai", name: "hatch_sess", value: "sess-chrome-v130" }],
    });

    const launchSpy = vi.fn(async () => ({
      cookies: async () => ({ hatch_sess: "sess-firefox" }),
      close: async () => undefined,
    }));

    const adapter1 = new MuseAppAdapter({
      authSlotsDir: path.join(dir, "auth-slots-1"),
      baseUrl: server.baseUrl,
      noiseUrl: server.noiseUrl,
      platform: "darwin",
      browserExecutable: null,
      launchBrowserSession: launchSpy,
      browserPollIntervalMs: 15,
      localBrowserDiscovery: {
        platform: "darwin",
        cdpPorts: [],
        firefoxProfilesRoots: [],
        chromiumTargets: [
          {
            browser: "Chrome",
            keychainService: "Chrome Safe Storage",
            userDataDir: chromeDir,
          },
        ],
        readKeychainSecret: async () => keychainSecret,
      },
      gatewayOptions: { heartbeatIntervalMs: 0, idleTimeoutMs: 0, autoReconnect: false },
    });
    adapters.push(adapter1);

    // 1) Valid Chrome cookies -> instant sign-in without launching temporary browser.
    const instant = await adapter1.auth.handle({
      harnessId: MUSE_APP_HARNESS_ID,
      action: "loginStart",
      methodId: MUSE_BROWSER_METHOD_ID,
    });
    expect(instant.authenticated).toBe(true);
    expect(instant.activeLogin).toBeUndefined();
    expect(instant.accounts[0]?.email).toBe("v130@muse.test");
    expect(launchSpy).not.toHaveBeenCalled();

    // 2) Upstream 403 on local Chrome cookies -> smoothly falls back to launching temp browser.
    server.nextAuthCheckResponses.push({
      status: 403,
      body: { type: "hatchAdmissionInvalidated", reason: "activation", status: 403 },
    });
    let pollStep = 0;
    const closeSpy = vi.fn(async () => undefined);
    const fallbackLaunchSpy = vi.fn(async () => ({
      cookies: async () => {
        pollStep += 1;
        return pollStep >= 2 ? { hatch_sess: "sess-firefox" } : {};
      },
      close: closeSpy,
    }));

    const adapter2 = new MuseAppAdapter({
      authSlotsDir: path.join(dir, "auth-slots-2"),
      baseUrl: server.baseUrl,
      noiseUrl: server.noiseUrl,
      platform: "darwin",
      browserExecutable: null,
      launchBrowserSession: fallbackLaunchSpy,
      browserPollIntervalMs: 15,
      localBrowserDiscovery: {
        platform: "darwin",
        cdpPorts: [],
        firefoxProfilesRoots: [],
        chromiumTargets: [
          {
            browser: "Chrome",
            keychainService: "Chrome Safe Storage",
            userDataDir: chromeDir,
          },
        ],
        readKeychainSecret: async () => keychainSecret,
      },
      gatewayOptions: { heartbeatIntervalMs: 0, idleTimeoutMs: 0, autoReconnect: false },
    });
    adapters.push(adapter2);

    const started = await adapter2.auth.handle({
      harnessId: MUSE_APP_HARNESS_ID,
      action: "loginStart",
      methodId: MUSE_BROWSER_METHOD_ID,
    });
    expect(fallbackLaunchSpy).toHaveBeenCalledTimes(1);
    expect(started.activeLogin?.state).toBe("waiting");
    expect(started.activeLogin?.verificationUri).toBeUndefined();
    expect(started.activeLogin?.instructionsLocalizations?.en).toBeTruthy();
    expect(started.activeLogin?.instructionsLocalizations?.["zh-CN"]).toContain("浏览器窗口");

    await vi.waitFor(async () => {
      const polled = await adapter2.auth.handle({
        harnessId: MUSE_APP_HARNESS_ID,
        action: "loginStatus",
        loginId: started.activeLogin!.loginId,
      });
      expect(polled.authenticated).toBe(true);
      expect(polled.activeLogin?.state).toBe("succeeded");
    });
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });
});
