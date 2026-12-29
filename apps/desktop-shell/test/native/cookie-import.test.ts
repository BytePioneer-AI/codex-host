import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { Cookie, CookiesSetDetails } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createCachedBrowserIconResolver,
  getBrowserAppCandidatePaths,
  resolveBrowserIconDataUrl,
} from "../../src/main/native/cookie-import/browser-icons.js";
import {
  deriveChromiumMacosKey,
  readChromiumCookiesForSites,
  scanChromiumSites,
} from "../../src/main/native/cookie-import/chromium.js";
import {
  isBlockedGoogleSite,
  isSensitiveSite,
  registrableSite,
  sensitiveSiteKind,
} from "../../src/main/native/cookie-import/domain.js";
import {
  readFirefoxCookiesForSites,
  scanFirefoxSites,
} from "../../src/main/native/cookie-import/firefox.js";
import {
  IMPORTED_SITES_METADATA_FILE,
  SITE_INDEX_MAX_AGE_MS,
  createSidebarCookieImportController,
  type SidebarCookieSessionLike,
} from "../../src/main/native/cookie-import/index.js";
import {
  FORCE_KILL_DELAY_MS,
  KeychainError,
  readMacosSafeStoragePassword,
  type SecuritySpawnFn,
} from "../../src/main/native/cookie-import/keychain.js";
import {
  COOKIE_DB_TEMP_PREFIX,
  cleanupStaleCookieDbTempDirs,
  createCookieDbTempDir,
  withTempSqliteCopy,
} from "../../src/main/native/cookie-import/sqlite-copy.js";
import {
  discoverBrowserSources,
  discoverFirefoxProfiles,
} from "../../src/main/native/cookie-import/sources.js";
import {
  GRACEFUL_CANCEL_TIMEOUT_MS,
  createCookieImportTaskRunner,
  runInlinedCookieImportWorker,
  type ActiveCookieWorkerEntry,
} from "../../src/main/native/cookie-import/worker-runner.js";
import { executeCookieImportTask } from "../../src/main/native/cookie-import/worker.js";

const CHROMIUM_EPOCH_OFFSET_SEC = 11_644_473_600;
const tempDirs: string[] = [];

function makeTempDir(prefix = "codexhost-cookie-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function unixMsToChromiumUtc(unixMs: number): bigint {
  return (BigInt(Math.floor(unixMs / 1000)) + BigInt(CHROMIUM_EPOCH_OFFSET_SEC)) * 1_000_000n;
}

function encryptChromiumFixtureValue(
  plaintextValue: string,
  password: string,
  opts: { dbVersion: number; hostKey: string; prefix?: "v10" | "v11"; wrongHash?: boolean },
): Buffer {
  const key = deriveChromiumMacosKey(password);
  const iv = Buffer.alloc(16, 0x20);
  const valueBuf = Buffer.from(plaintextValue, "utf8");
  const payload =
    opts.dbVersion >= 24
      ? Buffer.concat([
          crypto
            .createHash("sha256")
            .update(opts.wrongHash ? "wrong.host.invalid" : opts.hostKey, "utf8")
            .digest(),
          valueBuf,
        ])
      : valueBuf;
  const cipher = crypto.createCipheriv("aes-128-cbc", key, iv);
  const encrypted = Buffer.concat([cipher.update(payload), cipher.final()]);
  return Buffer.concat([Buffer.from(opts.prefix ?? "v10", "utf8"), encrypted]);
}

function createFakeCookieSession() {
  const stored: Cookie[] = [];
  const setCalls: CookiesSetDetails[] = [];
  const removeCalls: Array<{ url: string; name: string }> = [];
  const flushStore = vi.fn(async () => {});

  const session: SidebarCookieSessionLike = {
    cookies: {
      async get() {
        return [...stored];
      },
      async set(details: CookiesSetDetails) {
        setCalls.push(details);
        const parsed = new URL(details.url);
        const domain = details.domain ?? parsed.hostname;
        const idx = stored.findIndex(
          (c) => c.name === details.name && c.domain === domain && c.path === (details.path ?? "/"),
        );
        const entry: Cookie = {
          name: details.name ?? "",
          value: details.value ?? "",
          domain,
          hostOnly: details.domain === undefined,
          path: details.path ?? "/",
          secure: Boolean(details.secure),
          httpOnly: Boolean(details.httpOnly),
          session: details.expirationDate === undefined,
          expirationDate: details.expirationDate,
          sameSite: details.sameSite ?? "unspecified",
        };
        if (idx >= 0) {
          stored[idx] = entry;
        } else {
          stored.push(entry);
        }
      },
      async remove(url: string, name: string) {
        removeCalls.push({ url, name });
        const parsed = new URL(url);
        for (let i = stored.length - 1; i >= 0; i -= 1) {
          const item = stored[i]!;
          const cleanDomain = (item.domain ?? "").replace(/^\.+/, "");
          if (item.name === name && cleanDomain === parsed.hostname) {
            stored.splice(i, 1);
          }
        }
      },
      flushStore,
    },
  };

  return { session, stored, setCalls, removeCalls, flushStore };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("cookie-import domain classification", () => {
  it("normalizes registrable sites with multi-segment public suffixes and rejects local/IP hosts", () => {
    expect(registrableSite(".www.github.com")).toBe("github.com");
    expect(registrableSite("app.sub.example.co.uk")).toBe("example.co.uk");
    expect(registrableSite("news.sina.com.cn")).toBe("sina.com.cn");
    expect(registrableSite("docs.alice.github.io")).toBe("alice.github.io");
    expect(registrableSite("foo.github.io")).toBe("foo.github.io");
    expect(registrableSite("bar.github.io")).toBe("bar.github.io");
    expect(registrableSite("preview.my-app.vercel.app")).toBe("my-app.vercel.app");
    expect(registrableSite("shop.co.id")).toBe("shop.co.id");
    expect(registrableSite("bank.co.id")).toBe("bank.co.id");
    expect(registrableSite("app.shop.co.id")).toBe("shop.co.id");
    expect(registrableSite("foo.s3.amazonaws.com")).toBe("foo.s3.amazonaws.com");
    expect(registrableSite("bar.s3.amazonaws.com")).toBe("bar.s3.amazonaws.com");

    expect(registrableSite("")).toBeNull();
    expect(registrableSite("localhost")).toBeNull();
    expect(registrableSite("app.localhost")).toBeNull();
    expect(registrableSite("printer.local")).toBeNull();
    expect(registrableSite("127.0.0.1")).toBeNull();
    expect(registrableSite("[::1]")).toBeNull();
    expect(registrableSite("co.uk")).toBeNull();
    expect(registrableSite("co.id")).toBeNull();
    expect(registrableSite("github.io")).toBeNull();
  });

  it("blocks Google ecosystem sites and flags sensitive email/SSO/banking sites", () => {
    for (const host of [
      "accounts.google.com",
      ".google.co.jp",
      "google.com.hk",
      "accounts.google.co.za",
      ".GOOGLE.IS.",
      "storage.googleapis.com",
      "ad.doubleclick.net",
      "youtu.be",
      "mail.gmail.com",
      "www.youtube.com",
      "lh3.googleusercontent.com",
      "ssl.gstatic.com",
    ]) {
      expect(isBlockedGoogleSite(host), host).toBe(true);
    }
    expect(isBlockedGoogleSite("github.com")).toBe(false);
    expect(isBlockedGoogleSite("google.com.example.org")).toBe(false);
    expect(sensitiveSiteKind("paypal.com.example.org")).toBeUndefined();
    expect(sensitiveSiteKind("vault.bitwarden.eu")).toBe("sso");
    expect(sensitiveSiteKind("mail.yahoo.co.jp")).toBe("email");
    expect(sensitiveSiteKind("login.icbc.com.cn")).toBe("banking");

    for (const host of [
      "outlook.com",
      "my.1password.com",
      "vault.bitwarden.com",
      "login.okta.com",
      "login.microsoftonline.com",
      "www.paypal.com",
      "dashboard.stripe.com",
      "my.alipay.com",
      "netbank.cmbchina.com",
      "mail.163.com",
    ]) {
      expect(isSensitiveSite(host), host).toBe(true);
    }
    expect(isSensitiveSite("github.com")).toBe(false);

    expect(sensitiveSiteKind("outlook.com")).toBe("email");
    expect(sensitiveSiteKind("mail.163.com")).toBe("email");
    expect(sensitiveSiteKind("proton.me")).toBe("email");
    expect(sensitiveSiteKind("login.microsoftonline.com")).toBe("sso");
    expect(sensitiveSiteKind("my.1password.com")).toBe("sso");
    expect(sensitiveSiteKind("login.okta.com")).toBe("sso");
    expect(sensitiveSiteKind("www.paypal.com")).toBe("banking");
    expect(sensitiveSiteKind("dashboard.stripe.com")).toBe("banking");
    expect(sensitiveSiteKind("netbank.cmbchina.com")).toBe("banking");
    expect(sensitiveSiteKind("github.com")).toBeUndefined();
    expect(sensitiveSiteKind("")).toBeUndefined();
  });
});

describe("chromium SQLite scanning and AES-128-CBC decryption", () => {
  const nowMs = Date.UTC(2026, 11, 20, 12, 0, 0);
  const futureUtc = unixMsToChromiumUtc(nowMs + 7 * 24 * 3600 * 1000);
  const pastUtc = unixMsToChromiumUtc(nowMs - 3600 * 1000);
  const recentAccessUtc = unixMsToChromiumUtc(nowMs - 2 * 24 * 3600 * 1000);
  const oldAccessUtc = unixMsToChromiumUtc(nowMs - 45 * 24 * 3600 * 1000);

  it("scans and decrypts v24 WAL database with SHA-256 host binding, CHIPS/expiry/SameSite rules, and wrong-key rejection", () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "Cookies");
    const password = "test-chrome-safe-storage-secret";

    const db = new DatabaseSync(dbPath);
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);");
    db.exec("INSERT INTO meta (key, value) VALUES ('version', '24');");
    db.exec(`
      CREATE TABLE cookies (
        creation_utc INTEGER NOT NULL,
        host_key TEXT NOT NULL,
        top_frame_site_key TEXT NOT NULL DEFAULT '',
        name TEXT NOT NULL,
        value TEXT NOT NULL DEFAULT '',
        encrypted_value BLOB NOT NULL DEFAULT X'',
        path TEXT NOT NULL DEFAULT '/',
        expires_utc INTEGER NOT NULL DEFAULT 0,
        is_secure INTEGER NOT NULL DEFAULT 0,
        is_httponly INTEGER NOT NULL DEFAULT 0,
        last_access_utc INTEGER NOT NULL DEFAULT 0,
        samesite INTEGER NOT NULL DEFAULT -1
      );
    `);

    const insert = db.prepare(`
      INSERT INTO cookies (
        creation_utc, host_key, top_frame_site_key, name, value, encrypted_value,
        path, expires_utc, is_secure, is_httponly, last_access_utc, samesite
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    // 1. Recent valid HttpOnly host-only __Host- cookie + domain cookie on github.com
    insert.run(
      recentAccessUtc,
      "github.com",
      "",
      "__Host-user_session",
      "",
      encryptChromiumFixtureValue("gh-host-secret", password, {
        dbVersion: 24,
        hostKey: "github.com",
        prefix: "v10",
      }),
      "/",
      futureUtc,
      1,
      1,
      recentAccessUtc,
      1, // Lax
    );
    insert.run(
      recentAccessUtc,
      ".github.com",
      "",
      "logged_in",
      "",
      encryptChromiumFixtureValue("yes", password, {
        dbVersion: 24,
        hostKey: ".github.com",
        prefix: "v11",
      }),
      "/",
      futureUtc,
      0, // insecure + SameSite=0 -> must downgrade to unspecified
      0,
      recentAccessUtc,
      0,
    );

    // 2. Corrupted v24 hash binding on github.com -> must be skipped
    insert.run(
      recentAccessUtc,
      "github.com",
      "",
      "bad_hash_cookie",
      "",
      encryptChromiumFixtureValue("tampered", password, {
        dbVersion: 24,
        hostKey: "github.com",
        wrongHash: true,
      }),
      "/",
      futureUtc,
      1,
      1,
      recentAccessUtc,
      1,
    );

    // 3. C0 control character in plaintext -> must be skipped
    insert.run(
      recentAccessUtc,
      "github.com",
      "",
      "bad_ctrl_cookie",
      "",
      encryptChromiumFixtureValue("abc\u0007def", password, {
        dbVersion: 24,
        hostKey: "github.com",
      }),
      "/",
      futureUtc,
      1,
      1,
      recentAccessUtc,
      1,
    );

    // 4. CHIPS partitioned cookie -> must be ignored in both scan and extract
    insert.run(
      recentAccessUtc,
      "github.com",
      "https://embedder.example",
      "chips_cookie",
      "",
      encryptChromiumFixtureValue("partitioned", password, {
        dbVersion: 24,
        hostKey: "github.com",
      }),
      "/",
      futureUtc,
      1,
      1,
      recentAccessUtc,
      0,
    );

    // 5. Expired cookie -> must be ignored
    insert.run(
      pastUtc,
      "github.com",
      "",
      "expired_cookie",
      "",
      encryptChromiumFixtureValue("old", password, {
        dbVersion: 24,
        hostKey: "github.com",
      }),
      "/",
      pastUtc,
      1,
      1,
      pastUtc,
      1,
    );

    // 6. Sensitive site (paypal.com)
    insert.run(
      recentAccessUtc,
      ".paypal.com",
      "",
      "pp_sid",
      "",
      encryptChromiumFixtureValue("pp-val", password, {
        dbVersion: 24,
        hostKey: ".paypal.com",
      }),
      "/",
      futureUtc,
      1,
      1,
      recentAccessUtc,
      2, // Strict
    );

    // 7. Older site (>30 days)
    insert.run(
      oldAccessUtc,
      ".linear.app",
      "",
      "lin_sid",
      "",
      encryptChromiumFixtureValue("lin-val", password, {
        dbVersion: 24,
        hostKey: ".linear.app",
      }),
      "/",
      futureUtc,
      1,
      1,
      oldAccessUtc,
      1,
    );

    // 8. Site with ONLY SameSite=0 HttpOnly cookie -> grouped as older even if recent
    insert.run(
      recentAccessUtc,
      ".tracker.example",
      "",
      "trk",
      "",
      encryptChromiumFixtureValue("trk-val", password, {
        dbVersion: 24,
        hostKey: ".tracker.example",
      }),
      "/",
      futureUtc,
      1,
      1,
      recentAccessUtc,
      0,
    );

    // 9. Site with NO HttpOnly cookies -> omitted from site scan
    insert.run(
      recentAccessUtc,
      ".nohttponly.example",
      "",
      "theme",
      "",
      encryptChromiumFixtureValue("dark", password, {
        dbVersion: 24,
        hostKey: ".nohttponly.example",
      }),
      "/",
      futureUtc,
      1,
      0,
      recentAccessUtc,
      1,
    );

    // 10. Blocked Google sites & localhost
    insert.run(
      recentAccessUtc,
      ".google.com",
      "",
      "SID",
      "x",
      Buffer.alloc(0),
      "/",
      futureUtc,
      1,
      1,
      recentAccessUtc,
      1,
    );
    insert.run(
      recentAccessUtc,
      ".youtube.com",
      "",
      "YSC",
      "x",
      Buffer.alloc(0),
      "/",
      futureUtc,
      1,
      1,
      recentAccessUtc,
      1,
    );
    insert.run(
      recentAccessUtc,
      "localhost",
      "",
      "dev",
      "x",
      Buffer.alloc(0),
      "/",
      futureUtc,
      0,
      1,
      recentAccessUtc,
      1,
    );

    // Keep `db` open in WAL mode to prove temp copy handles live WAL sidecar cleanly!
    try {
      const scan = scanChromiumSites(dbPath, nowMs);
      expect(scan.skippedGoogleCount).toBe(2);
      expect(
        scan.sites.map((s) => ({
          site: s.site,
          group: s.group,
          sensitiveKind: s.sensitiveKind,
          cookieCount: s.cookieCount,
        })),
      ).toEqual([
        { site: "github.com", group: "recent", sensitiveKind: undefined, cookieCount: 4 },
        { site: "paypal.com", group: "sensitive", sensitiveKind: "banking", cookieCount: 1 },
        { site: "tracker.example", group: "older", sensitiveKind: undefined, cookieCount: 1 },
        { site: "linear.app", group: "older", sensitiveKind: undefined, cookieCount: 1 },
      ]);

      const extracted = readChromiumCookiesForSites(dbPath, ["github.com"], password, nowMs);
      expect(extracted.skippedCookieCount).toBe(2); // bad_hash_cookie + bad_ctrl_cookie
      expect(extracted.cookies).toEqual([
        expect.objectContaining({
          site: "github.com",
          hostKey: "github.com",
          name: "__Host-user_session",
          value: "gh-host-secret",
          secure: true,
          httpOnly: true,
          sameSite: "lax",
        }),
        expect.objectContaining({
          site: "github.com",
          hostKey: ".github.com",
          name: "logged_in",
          value: "yes",
          secure: false,
          httpOnly: false,
          sameSite: "unspecified",
        }),
      ]);

      // Wrong password must fail decryption and skip all encrypted cookies
      const wrong = readChromiumCookiesForSites(dbPath, ["github.com"], "wrong-password", nowMs);
      expect(wrong.cookies).toHaveLength(0);
      expect(wrong.skippedCookieCount).toBe(4);
    } finally {
      db.close();
    }
  });

  it("supports legacy v23 Chromium schema without top_frame_site_key or SHA-256 prefix", () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "Cookies");
    const password = "v23-password";

    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);");
    db.exec("INSERT INTO meta (key, value) VALUES ('version', '23');");
    db.exec(`
      CREATE TABLE cookies (
        creation_utc INTEGER NOT NULL,
        host_key TEXT NOT NULL,
        name TEXT NOT NULL,
        value TEXT NOT NULL DEFAULT '',
        encrypted_value BLOB NOT NULL DEFAULT X'',
        path TEXT NOT NULL DEFAULT '/',
        expires_utc INTEGER NOT NULL DEFAULT 0,
        is_secure INTEGER NOT NULL DEFAULT 0,
        is_httponly INTEGER NOT NULL DEFAULT 0,
        last_access_utc INTEGER NOT NULL DEFAULT 0,
        samesite INTEGER NOT NULL DEFAULT -1
      );
    `);
    db.prepare(
      `INSERT INTO cookies (
        creation_utc, host_key, name, value, encrypted_value, path,
        expires_utc, is_secure, is_httponly, last_access_utc, samesite
      ) VALUES (?, ?, ?, '', ?, '/app', ?, 1, 1, ?, 0)`,
    ).run(
      recentAccessUtc,
      ".notion.so",
      "token_v2",
      encryptChromiumFixtureValue("v23-plain-token", password, {
        dbVersion: 23,
        hostKey: ".notion.so",
      }),
      futureUtc,
      recentAccessUtc,
    );
    db.close();

    const scan = scanChromiumSites(dbPath, nowMs);
    expect(scan.sites).toHaveLength(1);
    expect(scan.sites[0]!.site).toBe("notion.so");

    const extracted = readChromiumCookiesForSites(dbPath, ["notion.so"], password, nowMs);
    expect(extracted.skippedCookieCount).toBe(0);
    expect(extracted.cookies).toEqual([
      expect.objectContaining({
        site: "notion.so",
        hostKey: ".notion.so",
        name: "token_v2",
        value: "v23-plain-token",
        path: "/app",
        secure: true,
        httpOnly: true,
        sameSite: "no_restriction",
      }),
    ]);
  });
});

describe("firefox profiles.ini traversal defense and moz_cookies parsing", () => {
  const nowMs = Date.UTC(2026, 11, 20, 12, 0, 0);

  it("blocks IsRelative=1 path traversal in profiles.ini and parses cookies.sqlite skipping container cookies", () => {
    const base = makeTempDir();
    const firefoxRoot = path.join(base, "Firefox");
    const validProfile = path.join(firefoxRoot, "Profiles", "abc123.default-release");
    const escapedProfile = path.join(base, "escaped-profile");
    fs.mkdirSync(validProfile, { recursive: true });
    fs.mkdirSync(escapedProfile, { recursive: true });

    // Put a cookies.sqlite inside the escaped folder to ensure it is STILL rejected
    fs.writeFileSync(path.join(escapedProfile, "cookies.sqlite"), "not-allowed");

    const dbPath = path.join(validProfile, "cookies.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE moz_cookies (
        id INTEGER PRIMARY KEY,
        originAttributes TEXT NOT NULL DEFAULT '',
        name TEXT NOT NULL,
        value TEXT NOT NULL,
        host TEXT NOT NULL,
        path TEXT NOT NULL DEFAULT '/',
        expiry INTEGER NOT NULL DEFAULT 0,
        lastAccessed INTEGER NOT NULL DEFAULT 0,
        creationTime INTEGER NOT NULL DEFAULT 0,
        isSecure INTEGER NOT NULL DEFAULT 0,
        isHttpOnly INTEGER NOT NULL DEFAULT 0,
        sameSite INTEGER NOT NULL DEFAULT 0
      );
    `);

    const insert = db.prepare(`
      INSERT INTO moz_cookies (
        originAttributes, name, value, host, path, expiry,
        lastAccessed, creationTime, isSecure, isHttpOnly, sameSite
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const futureSec = Math.floor(nowMs / 1000) + 86400;
    const futureMs = nowMs + 86400 * 1000;
    const recentMicros = (nowMs - 3600 * 1000) * 1000;

    // Valid recent cookie (expiry in seconds)
    insert.run(
      "",
      "sid",
      "ff-secret",
      ".example.org",
      "/",
      futureSec,
      recentMicros,
      recentMicros,
      1,
      1,
      1,
    );
    // Valid cookie with expiry in milliseconds
    insert.run(
      "",
      "__Host-csrf",
      "csrf-123",
      "example.org",
      "/",
      futureMs,
      recentMicros,
      recentMicros,
      1,
      1,
      2,
    );
    // Container cookie (originAttributes non-empty) -> must be skipped
    insert.run(
      "^userContextId=1",
      "container_sid",
      "nope",
      ".example.org",
      "/",
      futureSec,
      recentMicros,
      recentMicros,
      1,
      1,
      1,
    );
    // Blocked Google cookie
    insert.run("", "HSID", "g", ".google.com", "/", futureSec, recentMicros, recentMicros, 1, 1, 1);
    db.close();

    fs.writeFileSync(
      path.join(firefoxRoot, "profiles.ini"),
      [
        "[Profile0]",
        "Name=escaped",
        "IsRelative=1",
        "Path=../escaped-profile",
        "",
        "[Profile1]",
        "Name=default-release",
        "IsRelative=1",
        "Path=Profiles/abc123.default-release",
        "Default=1",
      ].join("\n"),
      "utf8",
    );

    const profiles = discoverFirefoxProfiles(firefoxRoot);
    expect(profiles).toHaveLength(1);
    expect(profiles[0]).toMatchObject({
      id: "abc123.default-release",
      name: "default-release",
      isDefault: true,
      engine: "firefox",
    });

    const scan = scanFirefoxSites(dbPath, nowMs);
    expect(scan.skippedGoogleCount).toBe(1);
    expect(scan.sites).toEqual([
      {
        site: "example.org",
        group: "recent",
        cookieCount: 2,
        lastUsedAt: Math.floor(recentMicros / 1000),
        alreadyImported: false,
      },
    ]);

    const extracted = readFirefoxCookiesForSites(dbPath, ["example.org"], nowMs);
    expect(extracted.cookies).toHaveLength(2);
    expect(extracted.cookies.map((c) => c.name)).toEqual(["sid", "__Host-csrf"]);
    expect(extracted.cookies[1]!.expirationDate).toBe(Math.floor(futureMs / 1000));
  });
});

describe("cross-platform browser source discovery", () => {
  it("discovers macOS Chromium/Firefox profiles with Local State ordering and marks Safari as safari_fda", () => {
    const home = makeTempDir();
    const appSupport = path.join(home, "Library", "Application Support");

    const chromeRoot = path.join(appSupport, "Google", "Chrome");
    fs.mkdirSync(path.join(chromeRoot, "Default"), { recursive: true });
    fs.mkdirSync(path.join(chromeRoot, "Profile 1", "Network"), { recursive: true });
    fs.writeFileSync(path.join(chromeRoot, "Default", "Cookies"), "");
    fs.writeFileSync(path.join(chromeRoot, "Profile 1", "Network", "Cookies"), "");
    fs.writeFileSync(
      path.join(chromeRoot, "Local State"),
      JSON.stringify({
        profile: {
          last_active_profiles: ["Profile 1", "Default"],
          info_cache: {
            Default: { name: "Personal" },
            "Profile 1": { name: "Work" },
          },
        },
      }),
    );

    const arcProfile = path.join(appSupport, "Arc", "User Data", "Default", "Network");
    fs.mkdirSync(arcProfile, { recursive: true });
    fs.writeFileSync(path.join(arcProfile, "Cookies"), "");

    const egoProfile = path.join(appSupport, "Citro Labs", "ego lite", "Profile 3");
    fs.mkdirSync(egoProfile, { recursive: true });
    fs.writeFileSync(path.join(egoProfile, "Cookies"), "");

    fs.mkdirSync(path.join(home, "Library", "Safari"), { recursive: true });

    const result = discoverBrowserSources({ platform: "darwin", homeDir: home });
    expect(result.platform).toBe("darwin");
    expect(result.sources.map((s) => s.browserId)).toEqual(["chrome", "arc", "ego-lite", "safari"]);

    const chrome = result.sources.find((s) => s.browserId === "chrome")!;
    expect(chrome.available).toBe(true);
    expect(chrome.requiresKeychain).toBe(true);
    expect(chrome.keychainItem).toBe("Chrome Safe Storage");
    expect(chrome.profiles).toEqual([
      { id: "Profile 1", name: "Work", isDefault: true },
      { id: "Default", name: "Personal" },
    ]);

    const arc = result.sources.find((s) => s.browserId === "arc")!;
    expect(arc.keychainItem).toBe("Arc Safe Storage");

    expect(result.sources.find((s) => s.browserId === "ego-lite")).toMatchObject({
      label: "Ego Lite",
      available: true,
      requiresKeychain: true,
      keychainItem: "ego safe storage",
      profiles: [{ id: "Profile 3", isDefault: true }],
    });

    const safari = result.sources.find((s) => s.browserId === "safari")!;
    expect(safari).toMatchObject({
      available: false,
      requiresKeychain: false,
      unavailableReason: "safari_fda",
      profiles: [],
    });
  });

  it("marks Chromium browsers as windows_locked on Windows and linux_keyring on Linux while keeping Firefox available", () => {
    const winHome = makeTempDir();
    const localAppData = path.join(winHome, "AppData", "Local");
    const appData = path.join(winHome, "AppData", "Roaming");
    fs.mkdirSync(path.join(localAppData, "Google", "Chrome", "User Data"), { recursive: true });
    fs.mkdirSync(path.join(localAppData, "Microsoft", "Edge", "User Data"), { recursive: true });
    const winFfRoot = path.join(appData, "Mozilla", "Firefox");
    const winFfProfile = path.join(winFfRoot, "Profiles", "win.default");
    fs.mkdirSync(winFfProfile, { recursive: true });
    fs.writeFileSync(path.join(winFfProfile, "cookies.sqlite"), "");
    fs.writeFileSync(
      path.join(winFfRoot, "profiles.ini"),
      "[Profile0]\nName=default\nIsRelative=1\nPath=Profiles/win.default\nDefault=1\n",
    );

    const winSources = discoverBrowserSources({
      platform: "win32",
      homeDir: winHome,
      appDataDir: appData,
      localAppDataDir: localAppData,
    });
    expect(winSources.platform).toBe("win32");
    expect(winSources.sources).toEqual([
      expect.objectContaining({
        browserId: "chrome",
        available: false,
        unavailableReason: "windows_locked",
      }),
      expect.objectContaining({
        browserId: "edge",
        available: false,
        unavailableReason: "windows_locked",
      }),
      expect.objectContaining({ browserId: "firefox", available: true, requiresKeychain: false }),
    ]);

    const linuxHome = makeTempDir();
    fs.mkdirSync(path.join(linuxHome, ".config", "google-chrome"), { recursive: true });
    fs.mkdirSync(path.join(linuxHome, ".config", "BraveSoftware", "Brave-Browser"), {
      recursive: true,
    });
    const linuxFfRoot = path.join(linuxHome, ".mozilla", "firefox");
    const linuxFfProfile = path.join(linuxFfRoot, "xyz.default-release");
    fs.mkdirSync(linuxFfProfile, { recursive: true });
    fs.writeFileSync(path.join(linuxFfProfile, "cookies.sqlite"), "");
    fs.writeFileSync(
      path.join(linuxFfRoot, "profiles.ini"),
      "[Profile0]\nName=default\nIsRelative=1\nPath=xyz.default-release\nDefault=1\n",
    );

    const linuxSources = discoverBrowserSources({ platform: "linux", homeDir: linuxHome });
    expect(linuxSources.platform).toBe("linux");
    expect(linuxSources.sources).toEqual([
      expect.objectContaining({
        browserId: "chrome",
        available: false,
        unavailableReason: "linux_keyring",
      }),
      expect.objectContaining({
        browserId: "brave",
        available: false,
        unavailableReason: "linux_keyring",
      }),
      expect.objectContaining({ browserId: "firefox", available: true, requiresKeychain: false }),
    ]);
  });
});

describe("macOS Keychain helper classification and abort handling", () => {
  function createFakeChildProcess(pid?: number) {
    const child = new EventEmitter() as EventEmitter & {
      pid?: number;
      stdout: EventEmitter;
      stderr: EventEmitter;
      kill: ReturnType<typeof vi.fn>;
    };
    child.pid = pid;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = vi.fn(() => true);
    return child;
  }

  it("returns password on exit 0 and classifies denied, not_found, and AbortSignal cancellation", async () => {
    const okSpawn: SecuritySpawnFn = () => {
      const child = createFakeChildProcess();
      queueMicrotask(() => {
        child.stdout.emit("data", Buffer.from("secret-pass\n", "utf8"));
        child.emit("close", 0);
      });
      return child as unknown as ReturnType<SecuritySpawnFn>;
    };
    expect(await readMacosSafeStoragePassword("Chrome Safe Storage", { spawnImpl: okSpawn })).toBe(
      "secret-pass",
    );

    const deniedSpawn: SecuritySpawnFn = () => {
      const child = createFakeChildProcess();
      queueMicrotask(() => {
        child.stderr.emit("data", Buffer.from("User interaction is not allowed.\n"));
        child.emit("close", 128);
      });
      return child as unknown as ReturnType<SecuritySpawnFn>;
    };
    await expect(
      readMacosSafeStoragePassword("Chrome Safe Storage", { spawnImpl: deniedSpawn }),
    ).rejects.toMatchObject({ name: "KeychainError", code: "keychain_denied" });

    const notFoundSpawn: SecuritySpawnFn = () => {
      const child = createFakeChildProcess();
      queueMicrotask(() => {
        child.stderr.emit(
          "data",
          Buffer.from("The specified item could not be found in the keychain."),
        );
        child.emit("close", 44);
      });
      return child as unknown as ReturnType<SecuritySpawnFn>;
    };
    await expect(
      readMacosSafeStoragePassword("Chrome Safe Storage", { spawnImpl: notFoundSpawn }),
    ).rejects.toBeInstanceOf(KeychainError);
    await expect(
      readMacosSafeStoragePassword("Chrome Safe Storage", { spawnImpl: notFoundSpawn }),
    ).rejects.toMatchObject({ code: "keychain_not_found" });

    // AbortSignal sends SIGTERM, keeps forceKillTimer alive until exit or SIGKILL fallback,
    // reports child pid, and escalates to SIGKILL when the child stays alive.
    vi.useFakeTimers();
    try {
      const pidEvents: Array<number | null> = [];
      const abortController = new AbortController();
      const hangingChild = createFakeChildProcess(4242);
      const hangingSpawn: SecuritySpawnFn = () =>
        hangingChild as unknown as ReturnType<SecuritySpawnFn>;
      const promise = readMacosSafeStoragePassword("Chrome Safe Storage", {
        signal: abortController.signal,
        spawnImpl: hangingSpawn,
        onChildPid: (pid) => pidEvents.push(pid),
      });
      const settledExpect = expect(promise).rejects.toMatchObject({ code: "cancelled" });
      expect(pidEvents).toEqual([4242]);

      abortController.abort();
      expect(hangingChild.kill).toHaveBeenCalledWith("SIGTERM");
      expect(hangingChild.kill).not.toHaveBeenCalledWith("SIGKILL");

      await vi.advanceTimersByTimeAsync(FORCE_KILL_DELAY_MS - 1);
      expect(hangingChild.kill).not.toHaveBeenCalledWith("SIGKILL");

      await vi.advanceTimersByTimeAsync(1);
      expect(hangingChild.kill).toHaveBeenCalledWith("SIGKILL");
      await settledExpect;

      // Exiting after SIGTERM clears the force-kill timer and clears reported PID without SIGKILL.
      const cleanPidEvents: Array<number | null> = [];
      const cleanAbort = new AbortController();
      const exitingChild = createFakeChildProcess(5151);
      const cleanPromise = readMacosSafeStoragePassword("Chrome Safe Storage", {
        signal: cleanAbort.signal,
        spawnImpl: () => exitingChild as unknown as ReturnType<SecuritySpawnFn>,
        onChildPid: (pid) => cleanPidEvents.push(pid),
      });
      const cleanExpect = expect(cleanPromise).rejects.toMatchObject({ code: "cancelled" });
      cleanAbort.abort();
      expect(exitingChild.kill).toHaveBeenCalledWith("SIGTERM");
      exitingChild.emit("exit", null, "SIGTERM");
      await cleanExpect;
      await vi.advanceTimersByTimeAsync(FORCE_KILL_DELAY_MS + 100);
      expect(exitingChild.kill).not.toHaveBeenCalledWith("SIGKILL");
      expect(cleanPidEvents).toEqual([5151, null]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("createSidebarCookieImportController end-to-end", () => {
  const nowMs = Date.UTC(2026, 11, 20, 12, 0, 0);

  it("writes __Host- host-only cookies without domain, writes domain cookies with domain, flushes store, persists metadata without plaintext, and removes site cleanly", async () => {
    const dataDir = makeTempDir();
    const fakeHome = makeTempDir();
    const ffRoot = path.join(fakeHome, "Library", "Application Support", "Firefox");
    const ffProfile = path.join(ffRoot, "Profiles", "test.default");
    fs.mkdirSync(ffProfile, { recursive: true });
    fs.writeFileSync(
      path.join(ffRoot, "profiles.ini"),
      "[Profile0]\nName=Default User\nIsRelative=1\nPath=Profiles/test.default\nDefault=1\n",
    );

    const dbPath = path.join(ffProfile, "cookies.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE moz_cookies (
        originAttributes TEXT NOT NULL DEFAULT '',
        name TEXT NOT NULL,
        value TEXT NOT NULL,
        host TEXT NOT NULL,
        path TEXT NOT NULL DEFAULT '/',
        expiry INTEGER NOT NULL DEFAULT 0,
        lastAccessed INTEGER NOT NULL DEFAULT 0,
        creationTime INTEGER NOT NULL DEFAULT 0,
        isSecure INTEGER NOT NULL DEFAULT 0,
        isHttpOnly INTEGER NOT NULL DEFAULT 0,
        sameSite INTEGER NOT NULL DEFAULT 1
      );
    `);
    const futureSec = Math.floor(nowMs / 1000) + 7200;
    const recentMicros = (nowMs - 60_000) * 1000;
    const insert = db.prepare(
      "INSERT INTO moz_cookies VALUES ('', ?, ?, ?, '/', ?, ?, ?, ?, ?, ?)",
    );
    insert.run(
      "__Host-session",
      "SUPER_SECRET_HOST_COOKIE",
      "example.com",
      futureSec,
      recentMicros,
      recentMicros,
      1,
      1,
      1,
    );
    insert.run(
      "domain_tok",
      "SUPER_SECRET_DOMAIN_COOKIE",
      ".example.com",
      futureSec,
      recentMicros,
      recentMicros,
      1,
      1,
      1,
    );
    insert.run(
      "other_sid",
      "KEEP_OTHER_SITE",
      ".keepme.org",
      futureSec,
      recentMicros,
      recentMicros,
      1,
      1,
      1,
    );
    db.close();

    const fakeSession = createFakeCookieSession();
    const controller = createSidebarCookieImportController(
      { dataDir },
      {
        getSidebarSession: () => fakeSession.session,
        now: () => nowMs,
        discoveryEnv: { platform: "darwin", homeDir: fakeHome },
        runWorkerTask: createCookieImportTaskRunner(),
      },
    );

    const sources = await controller.listSources();
    expect(sources.sources).toHaveLength(1);
    expect(sources.sources[0]!.browserId).toBe("firefox");

    const beforeScan = await controller.listSites("firefox", "test.default");
    expect(beforeScan.sites.map((s) => s.site).sort()).toEqual(["example.com", "keepme.org"]);
    expect(beforeScan.sites.every((s) => s.alreadyImported === false)).toBe(true);

    const importResult = await controller.importSites("firefox", "test.default", [
      "example.com",
      "keepme.org",
    ]);
    expect(importResult).toEqual({
      status: "imported",
      importedSites: ["example.com", "keepme.org"],
      importedCookieCount: 3,
      skippedCookieCount: 0,
      failedSites: [],
    });
    expect(fakeSession.flushStore).toHaveBeenCalledTimes(1);

    const hostOnlyCall = fakeSession.setCalls.find((c) => c.name === "__Host-session")!;
    expect(hostOnlyCall).toBeDefined();
    expect("domain" in hostOnlyCall).toBe(false);
    expect(hostOnlyCall.url).toBe("https://example.com/");
    expect(hostOnlyCall.httpOnly).toBe(true);
    expect(hostOnlyCall.secure).toBe(true);

    const domainCall = fakeSession.setCalls.find((c) => c.name === "domain_tok")!;
    expect(domainCall.domain).toBe(".example.com");
    expect(domainCall.url).toBe("https://example.com/");

    // Metadata file on disk must NEVER contain cookie plaintext values
    const metadataRaw = fs.readFileSync(path.join(dataDir, IMPORTED_SITES_METADATA_FILE), "utf8");
    expect(metadataRaw).not.toContain("SUPER_SECRET_HOST_COOKIE");
    expect(metadataRaw).not.toContain("SUPER_SECRET_DOMAIN_COOKIE");
    expect(metadataRaw).not.toContain("KEEP_OTHER_SITE");
    expect(metadataRaw).not.toContain("__Host-session");

    const afterScan = await controller.listSites("firefox", "test.default");
    expect(afterScan.sites.every((s) => s.alreadyImported === true)).toBe(true);

    const importedList = await controller.listImported();
    expect(importedList).toHaveLength(2);

    // Removing example.com removes both its host-only & domain cookies and leaves keepme.org intact
    const remaining = await controller.removeImportedSite("example.com");
    expect(remaining.map((r) => r.site)).toEqual(["keepme.org"]);
    expect(fakeSession.stored.map((c) => c.name)).toEqual(["other_sid"]);
    expect(fakeSession.flushStore).toHaveBeenCalledTimes(2);
  });

  it("cancels an in-flight import when cancel() is called", async () => {
    const dataDir = makeTempDir();
    const fakeSession = createFakeCookieSession();
    let capturedSignal: AbortSignal | null = null;

    const controller = createSidebarCookieImportController(
      { dataDir },
      {
        getSidebarSession: () => fakeSession.session,
        runWorkerTask: async (_task, signal) => {
          capturedSignal = signal;
          return new Promise((resolve) => {
            signal.addEventListener(
              "abort",
              () => resolve({ ok: false, code: "cancelled", message: "Operation cancelled" }),
              { once: true },
            );
          });
        },
      },
    );

    const runPromise = controller.importSites("chrome", "Default", ["github.com"]);
    await vi.waitFor(() => expect(capturedSignal).not.toBeNull());
    await controller.cancel();

    const result = await runPromise;
    expect(result.status).toBe("cancelled");
    expect(capturedSignal!.aborted).toBe(true);
  });

  it("skips macOS Keychain prompt when Chromium profile has no matching unexpired cookies", async () => {
    const homeDir = makeTempDir();
    const nowMs = Date.UTC(2026, 6, 1, 12, 0, 0);
    const chromeDefault = path.join(
      homeDir,
      "Library",
      "Application Support",
      "Google",
      "Chrome",
      "Default",
      "Network",
    );
    fs.mkdirSync(chromeDefault, { recursive: true });
    const dbPath = path.join(chromeDefault, "Cookies");
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE cookies(
          host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB,
          path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER,
          samesite INTEGER, last_access_utc INTEGER, creation_utc INTEGER,
          top_frame_site_key TEXT
        );
      `);
      db.prepare("INSERT INTO meta VALUES ('version', '24')").run();
      const insert = db.prepare(
        "INSERT INTO cookies(host_key, name, expires_utc, top_frame_site_key) VALUES (?, 'sid', ?, ?)",
      );
      insert.run(".github.com", unixMsToChromiumUtc(nowMs - 1000), "");
      insert.run(".github.com", 0, "https://example.org");
      insert.run(".accounts.google.is", 0, "");
    } finally {
      db.close();
    }

    const readKeychainPassword = vi.fn(async () => "should-never-be-called");
    const res = await executeCookieImportTask(
      {
        kind: "extractCookies",
        browserId: "chrome",
        profileId: "Default",
        sites: ["github.com", "google.is"],
        nowMs,
        env: { platform: "darwin", homeDir },
      },
      new AbortController().signal,
      { readKeychainPassword },
    );

    expect(readKeychainPassword).not.toHaveBeenCalled();
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect((res.data as { cookies: unknown[] }).cookies).toEqual([]);
    }
  });

  it("delivers graceful cancel message before terminating worker on hardTimeout", async () => {
    const markerFile = path.join(makeTempDir(), "cancelled.txt");
    const workerCode = `
      const fs = require("node:fs");
      const { parentPort } = require("node:worker_threads");
      parentPort.on("message", (msg) => {
        if (msg && msg.type === "cancel") {
          fs.writeFileSync(${JSON.stringify(markerFile)}, "received-cancel");
          process.exit(0);
        }
      });
      setInterval(() => {}, 1000);
    `;

    const res = await runInlinedCookieImportWorker(
      workerCode,
      { kind: "listSources" },
      new AbortController().signal,
      80,
    );

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("failed");
      expect(res.message).toContain("timed out");
    }
    await vi.waitFor(() => {
      expect(fs.existsSync(markerFile)).toBe(true);
      expect(fs.readFileSync(markerFile, "utf8")).toBe("received-cancel");
    });
  });

  it("ensures graceful cancel timeout exceeds keychain force-kill delay and cleans up main-managed 0700 temp dirs on worker exit and stale startup sweep", async () => {
    expect(GRACEFUL_CANCEL_TIMEOUT_MS).toBeGreaterThan(FORCE_KILL_DELAY_MS);

    // Main-managed workRootDir holds copies and is removed when worker exits even if worker crashes
    const dbDir = makeTempDir();
    const fakeDb = path.join(dbDir, "Cookies");
    fs.writeFileSync(fakeDb, "sqlite-bytes");
    const workRoot = createCookieDbTempDir();
    tempDirs.push(workRoot);
    if (process.platform !== "win32") {
      expect(fs.statSync(workRoot).mode & 0o777).toBe(0o700);
    }
    const observedCopyPath = withTempSqliteCopy(
      fakeDb,
      (copiedPath) => {
        expect(path.dirname(path.dirname(copiedPath))).toBe(workRoot);
        expect(fs.existsSync(copiedPath)).toBe(true);
        return copiedPath;
      },
      workRoot,
    );
    expect(fs.existsSync(observedCopyPath)).toBe(false);
    fs.rmSync(workRoot, { recursive: true, force: true });

    let startedEntry: ActiveCookieWorkerEntry | null = null;
    let exitedEntry: ActiveCookieWorkerEntry | null = null;
    let leakedFile = "";
    const workerCode = `
      const fs = require("node:fs");
      const path = require("node:path");
      const { parentPort, workerData } = require("node:worker_threads");
      const copyPath = path.join(workerData.tempDir, "cookies.sqlite");
      fs.writeFileSync(copyPath, "leaked-cookie-db");
      parentPort.postMessage({ type: "keychain-pid", pid: 999999 });
      parentPort.postMessage({ ok: true, data: { copyPath } });
    `;

    const res = await runInlinedCookieImportWorker(
      workerCode,
      { kind: "listSources" },
      new AbortController().signal,
      5000,
      {
        onWorkerStart(entry) {
          startedEntry = entry;
        },
        onWorkerExit(entry) {
          exitedEntry = entry;
        },
      },
    );
    expect(res.ok).toBe(true);
    expect(startedEntry).not.toBeNull();
    expect(exitedEntry).toBe(startedEntry);
    if (res.ok) {
      leakedFile = (res.data as unknown as { copyPath: string }).copyPath;
    }
    expect(fs.existsSync(startedEntry!.tempDir)).toBe(false);
    expect(fs.existsSync(leakedFile)).toBe(false);

    // Stale sweep removes legacy and dead-PID directories while sparing live-PID directories
    const tmpRoot = makeTempDir();
    const legacyDir = path.join(tmpRoot, `${COOKIE_DB_TEMP_PREFIX}legacy123`);
    const deadPidDir = path.join(tmpRoot, `${COOKIE_DB_TEMP_PREFIX}99999999-dead`);
    const livePidDir = path.join(tmpRoot, `${COOKIE_DB_TEMP_PREFIX}${process.pid}-live`);
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.mkdirSync(deadPidDir, { recursive: true });
    fs.mkdirSync(livePidDir, { recursive: true });

    cleanupStaleCookieDbTempDirs(tmpRoot);
    expect(fs.existsSync(legacyDir)).toBe(false);
    expect(fs.existsSync(deadPidDir)).toBe(false);
    expect(fs.existsSync(livePidDir)).toBe(true);
  });

  it("findOffer picks the most recently used browser profile across browsers with zero Keychain, respects HttpOnly/URL filters, SWR cache, and import/remove transitions", async () => {
    const dataDir = makeTempDir();
    const fakeHome = makeTempDir();
    const appSupport = path.join(fakeHome, "Library", "Application Support");
    let currentNowMs = Date.UTC(2026, 11, 20, 12, 0, 0);
    const futureUtc = unixMsToChromiumUtc(currentNowMs + 7 * 24 * 3600 * 1000);
    const futureSec = Math.floor(currentNowMs / 1000) + 7 * 24 * 3600;
    const tOlderMs = currentNowMs - 4 * 3600 * 1000;
    const tNewerMs = currentNowMs - 60 * 1000;

    // 1. Chrome (Default: github.com older, linear.app recent; Profile 1: corrupted DB must be skipped)
    const chromeRoot = path.join(appSupport, "Google", "Chrome");
    const chromeDefaultNet = path.join(chromeRoot, "Default", "Network");
    const chromeBrokenNet = path.join(chromeRoot, "Profile 1", "Network");
    fs.mkdirSync(chromeDefaultNet, { recursive: true });
    fs.mkdirSync(chromeBrokenNet, { recursive: true });
    fs.writeFileSync(path.join(chromeBrokenNet, "Cookies"), "not-a-valid-sqlite-database");
    fs.writeFileSync(
      path.join(chromeRoot, "Local State"),
      JSON.stringify({
        profile: {
          last_active_profiles: ["Default", "Profile 1"],
          info_cache: {
            Default: { name: "Work" },
            "Profile 1": { name: "Broken" },
          },
        },
      }),
    );

    const chromeDb = new DatabaseSync(path.join(chromeDefaultNet, "Cookies"));
    try {
      chromeDb.exec(`
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
        INSERT INTO meta (key, value) VALUES ('version', '24');
        CREATE TABLE cookies (
          creation_utc INTEGER NOT NULL,
          host_key TEXT NOT NULL,
          top_frame_site_key TEXT NOT NULL DEFAULT '',
          name TEXT NOT NULL,
          value TEXT NOT NULL DEFAULT '',
          encrypted_value BLOB NOT NULL DEFAULT X'',
          path TEXT NOT NULL DEFAULT '/',
          expires_utc INTEGER NOT NULL DEFAULT 0,
          is_secure INTEGER NOT NULL DEFAULT 0,
          is_httponly INTEGER NOT NULL DEFAULT 0,
          last_access_utc INTEGER NOT NULL DEFAULT 0,
          samesite INTEGER NOT NULL DEFAULT -1
        );
      `);
      const ins = chromeDb.prepare(
        "INSERT INTO cookies (creation_utc, host_key, name, value, expires_utc, is_secure, is_httponly, last_access_utc, samesite) VALUES (?, ?, ?, ?, ?, 1, 1, ?, 1)",
      );
      ins.run(
        unixMsToChromiumUtc(tOlderMs),
        ".github.com",
        "gh_sess",
        "chrome-older",
        futureUtc,
        unixMsToChromiumUtc(tOlderMs),
      );
      ins.run(
        unixMsToChromiumUtc(tNewerMs),
        ".linear.app",
        "lin_sess",
        "chrome-linear",
        futureUtc,
        unixMsToChromiumUtc(tNewerMs),
      );
      // Equal-timestamp tie-break test: Chrome appears before Firefox in macOS discovery order
      ins.run(
        unixMsToChromiumUtc(tOlderMs),
        ".tiebreak.dev",
        "tb_sess",
        "chrome-tie",
        futureUtc,
        unixMsToChromiumUtc(tOlderMs),
      );
    } finally {
      chromeDb.close();
    }

    // 2. Firefox (github.com NEWER than Chrome -> Firefox must win for github.com; tiebreak.dev equal -> Chrome keeps win)
    const ffRoot = path.join(appSupport, "Firefox");
    const ffProfile = path.join(ffRoot, "Profiles", "ff.default");
    fs.mkdirSync(ffProfile, { recursive: true });
    fs.writeFileSync(
      path.join(ffRoot, "profiles.ini"),
      "[Profile0]\nName=Main Firefox\nIsRelative=1\nPath=Profiles/ff.default\nDefault=1\n",
    );
    const ffDbPath = path.join(ffProfile, "cookies.sqlite");
    const ffDb = new DatabaseSync(ffDbPath);
    try {
      ffDb.exec(`
        CREATE TABLE moz_cookies (
          originAttributes TEXT NOT NULL DEFAULT '',
          name TEXT NOT NULL,
          value TEXT NOT NULL,
          host TEXT NOT NULL,
          path TEXT NOT NULL DEFAULT '/',
          expiry INTEGER NOT NULL DEFAULT 0,
          lastAccessed INTEGER NOT NULL DEFAULT 0,
          creationTime INTEGER NOT NULL DEFAULT 0,
          isSecure INTEGER NOT NULL DEFAULT 0,
          isHttpOnly INTEGER NOT NULL DEFAULT 0,
          sameSite INTEGER NOT NULL DEFAULT 1
        );
      `);
      const ins = ffDb.prepare(
        "INSERT INTO moz_cookies VALUES ('', ?, ?, ?, '/', ?, ?, ?, 1, 1, 1)",
      );
      ins.run("gh_sess", "ff-gh-val", ".github.com", futureSec, tNewerMs * 1000, tNewerMs * 1000);
      ins.run("gh_extra", "ff-extra", ".github.com", futureSec, tNewerMs * 1000, tNewerMs * 1000);
      ins.run("tb_sess", "ff-tie", ".tiebreak.dev", futureSec, tOlderMs * 1000, tOlderMs * 1000);
    } finally {
      ffDb.close();
    }

    const fakeSession = createFakeCookieSession();
    const readKeychainPassword = vi.fn(async () => {
      throw new Error("Keychain must never be called during findOffer");
    });
    const baseRunner = createCookieImportTaskRunner({ readKeychainPassword });
    const buildIndexCalls: number[] = [];
    const runWorkerTask: typeof baseRunner = async (task, signal) => {
      if (task.kind === "buildSiteIndex") {
        buildIndexCalls.push(currentNowMs);
      }
      return baseRunner(task, signal);
    };

    const controller = createSidebarCookieImportController(
      { dataDir },
      {
        getSidebarSession: () => fakeSession.session,
        now: () => currentNowMs,
        discoveryEnv: { platform: "darwin", homeDir: fakeHome },
        runWorkerTask,
        resolveBrowserIcon: async (browserId) =>
          browserId === "chrome" ? "data:image/png;base64,CHROMEICON" : undefined,
      },
    );

    // Concurrent cold calls share a single buildSiteIndex worker invocation (single-flight)
    const [ghOffer, linOffer, tieOffer] = await Promise.all([
      controller.findOffer("https://gist.github.com/user/123"),
      controller.findOffer("https://linear.app/team/issue"),
      controller.findOffer("https://app.tiebreak.dev/home"),
    ]);

    expect(buildIndexCalls).toHaveLength(1);
    expect(readKeychainPassword).not.toHaveBeenCalled();

    // Firefox wins for github.com (newer lastUsedAt) and DTO omits lastUsedAt
    expect(ghOffer).toEqual({
      site: "github.com",
      browserId: "firefox",
      browserLabel: "Firefox",
      profileId: "ff.default",
      profileName: "Main Firefox",
      requiresKeychain: false,
      cookieCount: 2,
    });
    expect("lastUsedAt" in (ghOffer as unknown as Record<string, unknown>)).toBe(false);

    // Chrome wins for linear.app (only in Chrome) and tiebreak.dev (equal timestamp, earlier order)
    expect(linOffer).toEqual({
      site: "linear.app",
      browserId: "chrome",
      browserLabel: "Google Chrome",
      profileId: "Default",
      profileName: "Work",
      requiresKeychain: true,
      keychainItem: "Chrome Safe Storage",
      iconDataUrl: "data:image/png;base64,CHROMEICON",
      cookieCount: 1,
    });
    expect(tieOffer?.browserId).toBe("chrome");

    // Google sites, localhost, IPs, non-http(s), userinfo, and invalid URLs always return null
    for (const ignoredUrl of [
      "https://accounts.google.com/signin",
      "https://www.youtube.com/watch?v=1",
      "http://localhost:3000/",
      "http://127.0.0.1:4400/",
      "http://[::1]:4400/",
      "file:///etc/passwd",
      "about:blank",
      "javascript:alert(1)",
      "https://user:pass@github.com/",
      "",
      "not-a-url",
    ]) {
      expect(await controller.findOffer(ignoredUrl), ignoredUrl).toBeNull();
    }

    // Non-HttpOnly or expired HttpOnly cookies in sidebar session do NOT suppress the offer
    fakeSession.stored.push(
      {
        name: "theme",
        value: "dark",
        domain: ".github.com",
        hostOnly: false,
        path: "/",
        secure: true,
        httpOnly: false,
        session: false,
        expirationDate: futureSec,
        sameSite: "lax",
      },
      {
        name: "expired_sid",
        value: "old",
        domain: ".github.com",
        hostOnly: false,
        path: "/",
        secure: true,
        httpOnly: true,
        session: false,
        expirationDate: Math.floor(currentNowMs / 1000) - 60,
        sameSite: "lax",
      },
    );
    expect(await controller.findOffer("https://github.com/")).toMatchObject({
      site: "github.com",
      browserId: "firefox",
    });
    // Unchanged disk state and activity window: reuse the index.
    expect(buildIndexCalls).toHaveLength(1);

    // Importing github.com writes HttpOnly cookies -> findOffer immediately returns null
    const importRes = await controller.importSites("firefox", "ff.default", ["github.com"]);
    expect(importRes.status).toBe("imported");
    expect(await controller.findOffer("https://github.com/dashboard")).toBeNull();

    // Removing github.com clears its cookies -> findOffer returns the offer again
    await controller.removeImportedSite("github.com");
    expect(await controller.findOffer("https://github.com/dashboard")).toMatchObject({
      site: "github.com",
      browserId: "firefox",
    });

    // A main database write invalidates the index without advancing the clock.
    const ffDbUpdate = new DatabaseSync(ffDbPath);
    try {
      ffDbUpdate
        .prepare("INSERT INTO moz_cookies VALUES ('', ?, ?, ?, '/', ?, ?, ?, 1, 1, 1)")
        .run(
          "new_sid",
          "fresh-val",
          ".freshsite.io",
          futureSec,
          currentNowMs * 1000,
          currentNowMs * 1000,
        );
    } finally {
      ffDbUpdate.close();
    }

    const staleHit = await controller.findOffer("https://linear.app/");
    expect(staleHit?.site).toBe("linear.app");

    await vi.waitFor(async () => {
      const freshOffer = await controller.findOffer("https://freshsite.io/app");
      expect(freshOffer).toEqual({
        site: "freshsite.io",
        browserId: "firefox",
        browserLabel: "Firefox",
        profileId: "ff.default",
        profileName: "Main Firefox",
        requiresKeychain: false,
        cookieCount: 1,
      });
    });
    expect(buildIndexCalls).toHaveLength(2);
    // Natural expiry forces revalidation even when disk metadata is unchanged.
    currentNowMs += SITE_INDEX_MAX_AGE_MS;
    expect((await controller.findOffer("https://linear.app/"))?.site).toBe("linear.app");
    expect(buildIndexCalls).toHaveLength(3);
    expect(readKeychainPassword).not.toHaveBeenCalled();
    controller.cleanupSync?.();
  });

  it("tracks Firefox profiles and WAL commits but ignores shared-memory churn", async () => {
    const homeDir = makeTempDir();
    const root = path.join(homeDir, ".mozilla", "firefox");
    const dir = path.join(root, "work");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "cookies.sqlite");
    const db = new DatabaseSync(file);
    const session = createFakeCookieSession();
    const runner = createCookieImportTaskRunner();
    let builds = 0;
    const controller = createSidebarCookieImportController(
      { dataDir: homeDir },
      {
        discoveryEnv: { platform: "linux", homeDir },
        getSidebarSession: () => session.session,
        runWorkerTask: (task, signal) => {
          if (task.kind === "buildSiteIndex") builds++;
          return runner(task, signal);
        },
      },
    );
    const offer = () => controller.findOffer("https://example.org");
    try {
      db.exec(`
        PRAGMA journal_mode=WAL;
        PRAGMA wal_autocheckpoint=0;
        CREATE TABLE moz_cookies(host TEXT, name TEXT, value TEXT, isHttpOnly INTEGER, lastAccessed INTEGER);
      `);
      const insert = db.prepare("INSERT INTO moz_cookies VALUES (?, 'sid', 'test', 1, ?)");
      for (const host of [
        "example.org",
        "google.is",
        "yahoo.co.jp",
        "bitwarden.eu",
        "icbc.com.cn",
      ]) {
        insert.run(host, Date.now() * 1000);
      }
      expect(await offer()).toBeNull();
      fs.writeFileSync(path.join(root, "profiles.ini"), "[Profile0]\nPath=work\n");
      await vi.waitFor(async () => expect(await offer()).toMatchObject({ cookieCount: 1 }));
      expect(builds).toBe(2);

      fs.utimesSync(`${file}-shm`, 1, 1);
      expect(await offer()).toMatchObject({ cookieCount: 1 });
      expect(builds).toBe(2);
      const before = fs.statSync(file);
      const walSize = fs.statSync(`${file}-wal`).size;
      insert.run("example.org", Date.now() * 1000);
      expect(fs.statSync(file).mtimeMs).toBe(before.mtimeMs);
      expect(fs.statSync(`${file}-wal`).size).toBeGreaterThan(walSize);
      const stale = await Promise.all([offer(), offer()]);
      expect(stale.map((item) => item?.cookieCount)).toEqual([1, 1]);
      await vi.waitFor(async () => expect(await offer()).toMatchObject({ cookieCount: 2 }));
      expect(builds).toBe(3);

      const { sites, skippedGoogleCount } = await controller.listSites("firefox", "work");
      expect(skippedGoogleCount).toBe(1);
      const manual = ["yahoo.co.jp", "bitwarden.eu", "icbc.com.cn"];
      for (const [i, site] of manual.entries()) {
        expect(sites.find((s) => s.site === site)).toMatchObject({
          group: "sensitive",
          sensitiveKind: ["email", "sso", "banking"][i],
        });
        expect(await controller.findOffer(`https://${site}`)).toBeNull();
      }
      expect(await controller.findOffer("https://accounts.google.is")).toBeNull();
      const result = await controller.importSites("firefox", "work", [...manual, "google.is"]);
      expect(result.importedSites).toEqual(manual);
    } finally {
      controller.cleanupSync?.();
      db.close();
    }
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "isolates per-path permission errors during site index fingerprinting and retries once accessible",
    async () => {
      const dataDir = makeTempDir();
      const homeDir = makeTempDir();
      const appSupport = path.join(homeDir, "Library", "Application Support");
      const chromeDir = path.join(appSupport, "Google", "Chrome");
      const chromeProfile = path.join(chromeDir, "Default");
      fs.mkdirSync(chromeProfile, { recursive: true });
      const currentNowMs = Date.UTC(2026, 11, 20, 12, 0, 0);
      const futureUtc = unixMsToChromiumUtc(currentNowMs + 7 * 24 * 60 * 60 * 1000);
      const chromeDb = new DatabaseSync(path.join(chromeProfile, "Cookies"));
      try {
        chromeDb.exec(`
          CREATE TABLE cookies (
            creation_utc INTEGER NOT NULL DEFAULT 0,
            host_key TEXT NOT NULL,
            name TEXT NOT NULL,
            value TEXT NOT NULL DEFAULT '',
            encrypted_value BLOB NOT NULL DEFAULT X'',
            path TEXT NOT NULL DEFAULT '/',
            expires_utc INTEGER NOT NULL DEFAULT 0,
            is_secure INTEGER NOT NULL DEFAULT 0,
            is_httponly INTEGER NOT NULL DEFAULT 0,
            last_access_utc INTEGER NOT NULL DEFAULT 0,
            samesite INTEGER NOT NULL DEFAULT -1
          );
        `);
        chromeDb
          .prepare(
            "INSERT INTO cookies (creation_utc, host_key, name, value, expires_utc, is_secure, is_httponly, last_access_utc, samesite) VALUES (?, '.chromeonly.example', 'sid', 'val', ?, 1, 1, ?, 1)",
          )
          .run(unixMsToChromiumUtc(currentNowMs), futureUtc, unixMsToChromiumUtc(currentNowMs));
      } finally {
        chromeDb.close();
      }

      const ffRoot = path.join(appSupport, "Firefox");
      const ffProfile = path.join(ffRoot, "work");
      fs.mkdirSync(ffProfile, { recursive: true });
      fs.writeFileSync(path.join(ffRoot, "profiles.ini"), "[Profile0]\nPath=work\n");
      const ffDb = new DatabaseSync(path.join(ffProfile, "cookies.sqlite"));
      try {
        ffDb.exec(
          "CREATE TABLE moz_cookies(host TEXT, name TEXT, value TEXT, isHttpOnly INTEGER, lastAccessed INTEGER);",
        );
        ffDb
          .prepare("INSERT INTO moz_cookies VALUES ('healthy.example', 'sid', 'val', 1, ?)")
          .run(currentNowMs * 1000);
      } finally {
        ffDb.close();
      }

      const session = createFakeCookieSession();
      const baseRunner = createCookieImportTaskRunner();
      let builds = 0;
      const controller = createSidebarCookieImportController(
        { dataDir },
        {
          now: () => currentNowMs,
          discoveryEnv: { platform: "darwin", homeDir },
          getSidebarSession: () => session.session,
          runWorkerTask: (task, signal) => {
            if (task.kind === "buildSiteIndex") builds++;
            return baseRunner(task, signal);
          },
        },
      );

      fs.chmodSync(chromeDir, 0o000);
      try {
        expect(await controller.findOffer("https://healthy.example/")).toMatchObject({
          site: "healthy.example",
          browserId: "firefox",
          cookieCount: 1,
        });
        expect(builds).toBe(1);
        expect(await controller.findOffer("https://chromeonly.example/")).toBeNull();
        expect(builds).toBe(1);

        // Restoring access flips Chrome's missing Local State from error:EACCES to ENOENT (null),
        // invalidating the cached index even though chromeDir mtimeMs did not change.
        fs.chmodSync(chromeDir, 0o700);
        await vi.waitFor(async () => {
          expect(await controller.findOffer("https://chromeonly.example/")).toMatchObject({
            site: "chromeonly.example",
            browserId: "chrome",
            cookieCount: 1,
          });
        });
        expect(builds).toBe(2);
      } finally {
        fs.chmodSync(chromeDir, 0o700);
        controller.cleanupSync?.();
      }
    },
  );

  it("listImported prunes logged-out or expired sites from sidebar session and persists cleanup, while staying conservative on session error", async () => {
    const dataDir = makeTempDir();
    const currentNowMs = Date.UTC(2026, 11, 20, 12, 0, 0);
    const nowSec = Math.floor(currentNowMs / 1000);
    const fakeSession = createFakeCookieSession();

    const metadataPath = path.join(dataDir, IMPORTED_SITES_METADATA_FILE);
    fs.writeFileSync(
      metadataPath,
      JSON.stringify({
        version: 1,
        sites: [
          {
            site: "alive.example",
            browserId: "chrome",
            browserLabel: "Google Chrome",
            profileId: "Default",
            profileName: "Default",
            importedAt: currentNowMs - 1000,
            cookieCount: 2,
          },
          {
            site: "loggedout.example",
            browserId: "chrome",
            browserLabel: "Google Chrome",
            profileId: "Default",
            profileName: "Default",
            importedAt: currentNowMs - 2000,
            cookieCount: 1,
          },
          {
            site: "expired.example",
            browserId: "firefox",
            browserLabel: "Firefox",
            profileId: "default",
            profileName: "Default",
            importedAt: currentNowMs - 3000,
            cookieCount: 1,
          },
        ],
      }),
    );

    // alive.example has an unexpired session cookie; expired.example only has an expired cookie;
    // loggedout.example has no cookies at all in persist:sidebar-browser.
    fakeSession.stored.push(
      {
        name: "sid",
        value: "live",
        domain: ".alive.example",
        hostOnly: false,
        path: "/",
        secure: true,
        httpOnly: true,
        session: true,
        sameSite: "lax",
      },
      {
        name: "old_sid",
        value: "dead",
        domain: ".expired.example",
        hostOnly: false,
        path: "/",
        secure: true,
        httpOnly: true,
        session: false,
        expirationDate: nowSec - 10,
        sameSite: "lax",
      },
    );

    const controller = createSidebarCookieImportController(
      { dataDir },
      {
        getSidebarSession: () => fakeSession.session,
        now: () => currentNowMs,
      },
    );

    const reconciled = await controller.listImported();
    expect(reconciled.map((r) => r.site)).toEqual(["alive.example"]);

    // Persisted JSON must also be pruned
    const persistedAfter = JSON.parse(fs.readFileSync(metadataPath, "utf8")) as {
      sites: Array<{ site: string }>;
    };
    expect(persistedAfter.sites.map((s) => s.site)).toEqual(["alive.example"]);

    // Conservative fallback: if session.cookies.get throws, return persisted records intact
    const failingController = createSidebarCookieImportController(
      { dataDir },
      {
        getSidebarSession: () => ({
          cookies: {
            async get() {
              throw new Error("session unavailable");
            },
            async set() {},
            async remove() {},
            async flushStore() {},
          },
        }),
        now: () => currentNowMs,
      },
    );
    const conservative = await failingController.listImported();
    expect(conservative.map((r) => r.site)).toEqual(["alive.example"]);
  });

  it("listSources returns Chromium email, exact zero-Keychain siteCount, keychainItem, iconDataUrl, and listSites includes sensitiveKind", async () => {
    const dataDir = makeTempDir();
    const fakeHome = makeTempDir();
    const appSupport = path.join(fakeHome, "Library", "Application Support");
    const chromeRoot = path.join(appSupport, "Google", "Chrome");
    const defaultNet = path.join(chromeRoot, "Default", "Network");
    const brokenNet = path.join(chromeRoot, "Profile 1", "Network");
    fs.mkdirSync(defaultNet, { recursive: true });
    fs.mkdirSync(brokenNet, { recursive: true });
    fs.writeFileSync(path.join(brokenNet, "Cookies"), "corrupt-db-bytes");
    fs.writeFileSync(
      path.join(chromeRoot, "Local State"),
      JSON.stringify({
        profile: {
          last_active_profiles: ["Default", "Profile 1"],
          info_cache: {
            Default: { name: "Work", user_name: "  alice@example.com  " },
            "Profile 1": { name: "Empty Email", user_name: "   " },
          },
        },
      }),
    );

    const futureUtc = unixMsToChromiumUtc(nowMs + 7 * 24 * 3600 * 1000);
    const pastUtc = unixMsToChromiumUtc(nowMs - 3600 * 1000);
    const recentUtc = unixMsToChromiumUtc(nowMs - 60_000);

    const db = new DatabaseSync(path.join(defaultNet, "Cookies"));
    try {
      db.exec(`
        CREATE TABLE cookies (
          creation_utc INTEGER NOT NULL,
          host_key TEXT NOT NULL,
          top_frame_site_key TEXT NOT NULL DEFAULT '',
          name TEXT NOT NULL,
          value TEXT NOT NULL DEFAULT '',
          encrypted_value BLOB NOT NULL DEFAULT X'',
          path TEXT NOT NULL DEFAULT '/',
          expires_utc INTEGER NOT NULL DEFAULT 0,
          is_secure INTEGER NOT NULL DEFAULT 0,
          is_httponly INTEGER NOT NULL DEFAULT 0,
          last_access_utc INTEGER NOT NULL DEFAULT 0,
          samesite INTEGER NOT NULL DEFAULT -1
        );
      `);
      const ins = db.prepare(
        "INSERT INTO cookies (creation_utc, host_key, name, value, expires_utc, is_secure, is_httponly, last_access_utc, samesite) VALUES (?, ?, ?, ?, ?, 1, ?, ?, 1)",
      );
      // 4 valid sites: 1 normal + 3 sensitive kinds (email / sso / banking)
      ins.run(recentUtc, ".github.com", "sid", "v", futureUtc, 1, recentUtc);
      ins.run(recentUtc, ".outlook.com", "mail_sid", "v", futureUtc, 1, recentUtc);
      ins.run(recentUtc, ".okta.com", "sso_sid", "v", futureUtc, 1, recentUtc);
      ins.run(recentUtc, ".paypal.com", "pay_sid", "v", futureUtc, 1, recentUtc);
      // Must NOT be counted in siteCount: expired, blocked Google, non-HttpOnly
      ins.run(pastUtc, ".expired.example", "old", "v", pastUtc, 1, pastUtc);
      ins.run(recentUtc, ".google.com", "SID", "v", futureUtc, 1, recentUtc);
      ins.run(recentUtc, ".google.is", "SID", "v", futureUtc, 1, recentUtc);
      ins.run(recentUtc, ".themeonly.example", "mode", "dark", futureUtc, 0, recentUtc);
    } finally {
      db.close();
    }

    const fakeSession = createFakeCookieSession();
    const readKeychainPassword = vi.fn(async () => {
      throw new Error("Keychain must never be called during listSources or listSites");
    });
    const resolveBrowserIcon = vi.fn(async (browserId: string) =>
      browserId === "chrome" ? "data:image/png;base64,MOCKCHROME" : undefined,
    );

    const controller = createSidebarCookieImportController(
      { dataDir },
      {
        getSidebarSession: () => fakeSession.session,
        now: () => nowMs,
        discoveryEnv: { platform: "darwin", homeDir: fakeHome },
        runWorkerTask: createCookieImportTaskRunner({ readKeychainPassword }),
        resolveBrowserIcon,
      },
    );

    const sourcesResult = await controller.listSources();
    expect(readKeychainPassword).not.toHaveBeenCalled();
    expect(resolveBrowserIcon).toHaveBeenCalledWith("chrome");
    expect(sourcesResult.sources).toEqual([
      {
        browserId: "chrome",
        label: "Google Chrome",
        available: true,
        requiresKeychain: true,
        keychainItem: "Chrome Safe Storage",
        iconDataUrl: "data:image/png;base64,MOCKCHROME",
        profiles: [
          {
            id: "Default",
            name: "Work",
            isDefault: true,
            email: "alice@example.com",
            siteCount: 4,
          },
          {
            id: "Profile 1",
            name: "Empty Email",
            siteCount: 0,
          },
        ],
      },
    ]);

    const sitesResult = await controller.listSites("chrome", "Default");
    expect(readKeychainPassword).not.toHaveBeenCalled();
    expect(sitesResult.skippedGoogleCount).toBe(2);
    const targets = ["outlook.com", "okta.com", "paypal.com", "google.is"];
    for (const site of targets) {
      expect(await controller.findOffer(`https://${site}`)).toBeNull();
    }
    const extracted = readChromiumCookiesForSites(
      path.join(defaultNet, "Cookies"),
      targets,
      "",
      nowMs,
    );
    expect(extracted.cookies.map((cookie) => cookie.site)).toEqual(targets.slice(0, 3));
    const bySite = new Map(sitesResult.sites.map((item) => [item.site, item]));
    expect(bySite.get("github.com")).toMatchObject({ group: "recent" });
    expect("sensitiveKind" in bySite.get("github.com")!).toBe(false);
    expect(bySite.get("outlook.com")).toMatchObject({ group: "sensitive", sensitiveKind: "email" });
    expect(bySite.get("okta.com")).toMatchObject({ group: "sensitive", sensitiveKind: "sso" });
    expect(bySite.get("paypal.com")).toMatchObject({
      group: "sensitive",
      sensitiveKind: "banking",
    });
  });
});

describe("browser-icons path resolution and caching", () => {
  it("builds standard candidate paths for macOS and Windows and returns empty on Linux", () => {
    expect(
      getBrowserAppCandidatePaths("chrome", { platform: "darwin", homeDir: "/Users/tester" }),
    ).toEqual(["/Applications/Google Chrome.app", "/Users/tester/Applications/Google Chrome.app"]);

    expect(
      getBrowserAppCandidatePaths("ego-lite", { platform: "darwin", homeDir: "/Users/tester" }),
    ).toEqual(["/Applications/ego lite.app", "/Users/tester/Applications/ego lite.app"]);

    expect(
      getBrowserAppCandidatePaths("safari", { platform: "darwin", homeDir: "/Users/tester" }),
    ).toEqual([
      "/System/Cryptexes/App/System/Applications/Safari.app",
      "/System/Applications/Safari.app",
      "/Applications/Safari.app",
    ]);

    expect(
      getBrowserAppCandidatePaths("edge", {
        platform: "win32",
        homeDir: "C:\\Users\\tester",
        programFiles: "C:\\Program Files",
        programFilesX86: "C:\\Program Files (x86)",
        localAppData: "C:\\Users\\tester\\AppData\\Local",
      }),
    ).toEqual([
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Users\\tester\\AppData\\Local\\Microsoft\\Edge\\Application\\msedge.exe",
    ]);

    expect(
      getBrowserAppCandidatePaths("chrome", { platform: "linux", homeDir: "/home/tester" }),
    ).toEqual([]);
  });

  it("caches resolved PNG data URLs and misses per browserId without re-reading disk, and safely degrades on empty/invalid icons", async () => {
    const existsSync = vi.fn(
      (candidate: string) =>
        candidate === "/Users/tester/Applications/Arc.app" ||
        candidate === "/Applications/Brave Browser.app" ||
        candidate === "/Applications/Firefox.app",
    );
    const getFileIcon = vi.fn(async (filePath: string) => {
      if (filePath.endsWith("Arc.app")) {
        return {
          isEmpty: () => false,
          toDataURL: () => "data:image/png;base64,ARCICON",
        };
      }
      if (filePath.endsWith("Brave Browser.app")) {
        return {
          isEmpty: () => false,
          toDataURL: () => "data:image/svg+xml;base64,NOTPNG",
        };
      }
      return {
        isEmpty: () => true,
        toDataURL: () => "data:image/png;base64,EMPTY",
      };
    });

    const resolver = createCachedBrowserIconResolver({
      env: { platform: "darwin", homeDir: "/Users/tester" },
      existsSync,
      getFileIcon,
    });

    // Hit cached across repeated/concurrent calls
    const [arc1, arc2] = await Promise.all([resolver("arc"), resolver("arc")]);
    expect(arc1).toBe("data:image/png;base64,ARCICON");
    expect(arc2).toBe("data:image/png;base64,ARCICON");
    expect(getFileIcon).toHaveBeenCalledTimes(1);
    expect(getFileIcon).toHaveBeenCalledWith("/Users/tester/Applications/Arc.app", {
      size: "normal",
    });

    // Missing app cached as undefined
    const existsCountBeforeMiss = existsSync.mock.calls.length;
    expect(await resolver("chrome")).toBeUndefined();
    const existsCountAfterFirstMiss = existsSync.mock.calls.length;
    expect(existsCountAfterFirstMiss).toBeGreaterThan(existsCountBeforeMiss);
    expect(await resolver("chrome")).toBeUndefined();
    expect(existsSync.mock.calls.length).toBe(existsCountAfterFirstMiss);

    // Non-PNG data URL and empty NativeImage both degrade safely to undefined
    expect(await resolver("brave")).toBeUndefined();
    expect(await resolver("firefox")).toBeUndefined();

    // macOS .app prefers bundle .icns extraction over Electron getFileIcon
    const extractMacosBundleIcon = vi.fn(async () => "data:image/png;base64,ICNSICON");
    const macosIcnsResult = await resolveBrowserIconDataUrl("chrome", {
      env: { platform: "darwin", homeDir: "/Users/tester" },
      existsSync: () => true,
      extractMacosBundleIcon,
      getFileIcon,
    });
    expect(macosIcnsResult).toBe("data:image/png;base64,ICNSICON");
    expect(extractMacosBundleIcon).toHaveBeenCalledWith("/Applications/Google Chrome.app");

    // Without Electron runtime and when bundle icon extraction yields nothing, gracefully degrades
    const noElectronResult = await resolveBrowserIconDataUrl("chrome", {
      env: { platform: "darwin", homeDir: "/Users/tester" },
      existsSync: () => true,
      extractMacosBundleIcon: async () => undefined,
    });
    expect(noElectronResult).toBeUndefined();
  });
});
