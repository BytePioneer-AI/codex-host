// SPDX-License-Identifier: LGPL-3.0-or-later
// Best-effort local browser cookie reader for muse.ai (CDP -> Firefox -> macOS Chromium).
// Uses only Node 22 built-ins (`node:sqlite`, `node:crypto`) and `ws`. Never logs secrets.

import { execFile } from "node:child_process";
import { createDecipheriv, createHash, pbkdf2Sync, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";

import WebSocket from "ws";

const execFileAsync = promisify(execFile);
const DEFAULT_CDP_PORTS = [9222, 9223] as const;
const CHROMIUM_EPOCH_OFFSET_US = 11_644_473_600n * 1_000_000n;
const CHROMIUM_MAC_IV = Buffer.alloc(16, 0x20);
const V10_PREFIX = Buffer.from("v10", "ascii");

export interface DiscoveredBrowserCookies {
  readonly browser: string;
  readonly cookies: Record<string, string>;
  readonly cookieHeader: string;
}

export interface ChromiumCookieTarget {
  readonly browser: string;
  readonly keychainService: string;
  readonly userDataDir: string;
}

export interface LocalBrowserDiscoveryOptions {
  readonly platform?: string | undefined;
  readonly homeDir?: string | undefined;
  readonly cdpPorts?: readonly number[] | undefined;
  readonly cdpTimeoutMs?: number | undefined;
  readonly fetchCdp?: ((url: string, init?: RequestInit) => Promise<Response>) | undefined;
  readonly firefoxProfilesRoots?: readonly string[] | undefined;
  readonly chromiumTargets?: readonly ChromiumCookieTarget[] | undefined;
  readonly readKeychainSecret?: ((service: string) => Promise<string | undefined>) | undefined;
  readonly allowInteractiveKeychain?: boolean | undefined;
  readonly keychainTimeoutMs?: number | undefined;
  readonly nowMs?: (() => number) | undefined;
}

type CdpCookie = { name?: string; value?: string; domain?: string; expires?: number };
type CookieRow = { host_key?: unknown; name?: unknown; value?: unknown; encrypted_value?: unknown };

const isMuseHost = (host: string): boolean => {
  const h = host.trim().toLowerCase().replace(/^\./u, "");
  return /(?:^|\.)(?:muse\.ai|metaaivm\.com)$/u.test(h);
};

const buildResult = (
  browser: string,
  cookies: Record<string, string>,
): DiscoveredBrowserCookies | null =>
  cookies.hatch_sess?.trim()
    ? {
        browser,
        cookies,
        cookieHeader: Object.entries(cookies)
          .map(([k, v]) => `${k}=${v}`)
          .join("; "),
      }
    : null;

/**
 * Decrypts a macOS Chromium `v10` AES-128-CBC cookie value.
 * Supports Chromium v130+ (`meta.version >= 24`) 32-byte `SHA256(host_key)` prefix and legacy format.
 */
export function decryptMacChromiumCookie(
  encryptedValue: Uint8Array,
  hostKey: string,
  keychainPassword: string,
  dbMetaVersion?: number,
): string | null {
  const buf = Buffer.from(
    encryptedValue.buffer,
    encryptedValue.byteOffset,
    encryptedValue.byteLength,
  );
  if (buf.length <= 3 || !buf.subarray(0, 3).equals(V10_PREFIX)) return null;
  try {
    const key = pbkdf2Sync(keychainPassword, "saltysalt", 1003, 16, "sha1");
    const decipher = createDecipheriv("aes-128-cbc", key, CHROMIUM_MAC_IV);
    const decrypted = Buffer.concat([decipher.update(buf.subarray(3)), decipher.final()]);
    const expectedHash = createHash("sha256").update(hostKey, "utf8").digest();
    let payload: Buffer = decrypted;
    if (decrypted.length >= 32 && timingSafeEqual(decrypted.subarray(0, 32), expectedHash)) {
      payload = decrypted.subarray(32);
    } else if (dbMetaVersion !== undefined && dbMetaVersion >= 24 && decrypted.length >= 32) {
      if (/[\u0000-\u001f\u007f\ufffd]/u.test(decrypted.toString("utf8"))) return null;
    }
    const decoded = payload.toString("utf8").trim();
    return decoded && !/[\r\n\0]/u.test(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

async function withTempSqliteCopy<T>(
  sourceDbPath: string,
  fn: (db: DatabaseSync) => Promise<T> | T,
): Promise<T | null> {
  let tempDir: string | undefined;
  let db: DatabaseSync | undefined;
  try {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "codexhost-muse-cookies-"));
    const dbPath = path.join(tempDir, path.basename(sourceDbPath));
    await copyFile(sourceDbPath, dbPath);
    for (const suffix of ["-wal", "-shm"]) {
      const sidecar = `${sourceDbPath}${suffix}`;
      if (existsSync(sidecar)) await copyFile(sidecar, `${dbPath}${suffix}`).catch(() => undefined);
    }
    db = new DatabaseSync(dbPath, { readOnly: true });
    return await fn(db);
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore read-only DB close errors.
    }
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function readMacKeychainPassword(
  service: string,
  timeoutMs: number,
): Promise<string | undefined> {
  if (process.platform !== "darwin") return undefined;
  try {
    const { stdout } = await execFileAsync(
      "/usr/bin/security",
      ["find-generic-password", "-w", "-s", service],
      { timeout: timeoutMs, maxBuffer: 4096, windowsHide: true },
    );
    return stdout.replace(/\r?\n$/u, "") || undefined;
  } catch {
    return undefined;
  }
}

function sendCdpCommand(
  wsUrl: string,
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number,
): Promise<CdpCookie[]> {
  return new Promise<CdpCookie[]>((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error("CDP timeout"));
    }, timeoutMs);
    timer.unref();
    ws.once("open", () => ws.send(JSON.stringify({ id: 1, method, params })));
    ws.once("message", (raw) => {
      clearTimeout(timer);
      ws.close();
      try {
        const parsed = JSON.parse(String(raw)) as {
          error?: unknown;
          result?: { cookies?: CdpCookie[] };
        };
        if (parsed.error) reject(new Error("CDP error"));
        else resolve(parsed.result?.cookies ?? []);
      } catch (error) {
        reject(error);
      }
    });
    ws.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

async function probeCdpPort(
  port: number,
  timeoutMs: number,
  fetchFn: (url: string, init?: RequestInit) => Promise<Response>,
): Promise<DiscoveredBrowserCookies | null> {
  try {
    const res = await fetchFn(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const ver = (await res.json()) as { webSocketDebuggerUrl?: unknown };
    let wsUrl = typeof ver.webSocketDebuggerUrl === "string" ? ver.webSocketDebuggerUrl : "";
    if (!wsUrl) {
      const listRes = await fetchFn(`http://127.0.0.1:${port}/json/list`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (listRes.ok) {
        const list = (await listRes.json()) as Array<{ webSocketDebuggerUrl?: unknown }>;
        const match = list.find((e) => typeof e.webSocketDebuggerUrl === "string");
        wsUrl = typeof match?.webSocketDebuggerUrl === "string" ? match.webSocketDebuggerUrl : "";
      }
    }
    if (!/^ws:\/\/(?:127\.0\.0\.1|localhost):/u.test(wsUrl)) return null;

    let rawCookies: CdpCookie[];
    try {
      rawCookies = await sendCdpCommand(
        wsUrl,
        "Network.getCookies",
        { urls: ["https://muse.ai"] },
        timeoutMs,
      );
    } catch {
      rawCookies = await sendCdpCommand(wsUrl, "Storage.getCookies", {}, timeoutMs).catch(() => []);
    }
    const nowSec = Date.now() / 1000;
    const cookies: Record<string, string> = {};
    for (const c of rawCookies) {
      if (!c.name || !c.value) continue;
      if (c.domain && !isMuseHost(c.domain)) continue;
      if (typeof c.expires === "number" && c.expires > 0 && c.expires <= nowSec) continue;
      cookies[c.name] = c.value;
    }
    return buildResult("CDP", cookies);
  } catch {
    return null;
  }
}

function defaultFirefoxProfileRoots(platform: string, homeDir: string): string[] {
  if (platform === "darwin") {
    return [path.join(homeDir, "Library", "Application Support", "Firefox", "Profiles")];
  }
  if (platform === "win32") {
    const appData = process.env.APPDATA ?? path.join(homeDir, "AppData", "Roaming");
    return [path.join(appData, "Mozilla", "Firefox", "Profiles")];
  }
  return [path.join(homeDir, ".mozilla", "firefox")];
}

function defaultMacChromiumTargets(homeDir: string): ChromiumCookieTarget[] {
  const base = path.join(homeDir, "Library", "Application Support");
  return [
    {
      browser: "Chrome",
      keychainService: "Chrome Safe Storage",
      userDataDir: path.join(base, "Google", "Chrome"),
    },
    {
      browser: "Edge",
      keychainService: "Microsoft Edge Safe Storage",
      userDataDir: path.join(base, "Microsoft Edge"),
    },
    {
      browser: "Arc",
      keychainService: "Arc Safe Storage",
      userDataDir: path.join(base, "Arc", "User Data"),
    },
    {
      browser: "Brave",
      keychainService: "Brave Safe Storage",
      userDataDir: path.join(base, "BraveSoftware", "Brave-Browser"),
    },
  ];
}

async function listChromiumCookieFiles(userDataDir: string): Promise<string[]> {
  if (!existsSync(userDataDir)) return [];
  const entries = await readdir(userDataDir, { withFileTypes: true }).catch(() => []);
  const profiles = entries
    .filter((e) => e.isDirectory() && (e.name === "Default" || /^Profile \d+$/u.test(e.name)))
    .map((e) => e.name)
    .sort((a, b) => (a === "Default" ? -1 : b === "Default" ? 1 : a.localeCompare(b)));
  const files: string[] = [];
  for (const profile of profiles) {
    for (const rel of ["Cookies", path.join("Network", "Cookies")]) {
      const candidate = path.join(userDataDir, profile, rel);
      if (existsSync(candidate)) {
        files.push(candidate);
        break;
      }
    }
  }
  return files;
}

async function readMacChromiumProfileCookies(
  browser: string,
  cookiesDbPath: string,
  keychainService: string,
  nowMs: number,
  getSecret: (service: string) => Promise<string | undefined>,
): Promise<DiscoveredBrowserCookies | null> {
  return withTempSqliteCopy(cookiesDbPath, async (db) => {
    let metaVersion: number | undefined;
    try {
      const row = db.prepare("SELECT value FROM meta WHERE key = 'version'").get() as
        { value?: unknown } | undefined;
      if (Number.isFinite(Number(row?.value))) metaVersion = Number(row?.value);
    } catch {
      // Meta table is optional.
    }
    const nowUs = BigInt(Math.floor(nowMs)) * 1000n + CHROMIUM_EPOCH_OFFSET_US;
    const rows = db
      .prepare(
        "SELECT host_key, name, value, encrypted_value FROM cookies WHERE host_key LIKE '%muse.ai' AND (expires_utc = 0 OR expires_utc > ?)",
      )
      .all(nowUs) as CookieRow[];
    if (!rows.some((r) => r.name === "hatch_sess")) return null;

    let password: string | undefined;
    let queried = false;
    const cookies: Record<string, string> = {};
    for (const row of rows) {
      const name = typeof row.name === "string" ? row.name.trim() : "";
      const hostKey = typeof row.host_key === "string" ? row.host_key : "";
      if (!name) continue;
      const plain = typeof row.value === "string" ? row.value.trim() : "";
      if (plain && !/[\r\n\0]/u.test(plain)) {
        cookies[name] = plain;
        continue;
      }
      if (row.encrypted_value instanceof Uint8Array && row.encrypted_value.byteLength > 3) {
        if (!queried) {
          queried = true;
          password = await getSecret(keychainService);
        }
        const decoded = password
          ? decryptMacChromiumCookie(row.encrypted_value, hostKey, password, metaVersion)
          : null;
        if (decoded) cookies[name] = decoded;
      }
    }
    return buildResult(browser, cookies);
  });
}

/** Lazily yields local browser `muse.ai` cookie candidates: CDP -> Firefox -> macOS Chromium. */
export async function* iterLocalBrowserCookieCandidates(
  options: LocalBrowserDiscoveryOptions = {},
): AsyncGenerator<DiscoveredBrowserCookies> {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const nowMs = (options.nowMs ?? Date.now)();
  const fetchCdp = options.fetchCdp ?? globalThis.fetch.bind(globalThis);
  const cdpTimeoutMs = options.cdpTimeoutMs ?? 500;

  for (const port of options.cdpPorts ?? DEFAULT_CDP_PORTS) {
    const found = await probeCdpPort(port, cdpTimeoutMs, fetchCdp);
    if (found) yield found;
  }

  for (const root of options.firefoxProfilesRoots ??
    defaultFirefoxProfileRoots(platform, homeDir)) {
    if (!existsSync(root)) continue;
    for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isDirectory()) continue;
      const dbPath = path.join(root, entry.name, "cookies.sqlite");
      if (!existsSync(dbPath)) continue;
      const found = await withTempSqliteCopy(dbPath, (db) => {
        const rows = db
          .prepare(
            "SELECT name, value FROM moz_cookies WHERE host LIKE '%muse.ai' AND (expiry = 0 OR expiry > ?)",
          )
          .all(Math.floor(nowMs / 1000)) as Array<{ name?: unknown; value?: unknown }>;
        const cookies: Record<string, string> = {};
        for (const r of rows) {
          const name = typeof r.name === "string" ? r.name.trim() : "";
          const value = typeof r.value === "string" ? r.value.trim() : "";
          if (name && value && !/[\r\n\0]/u.test(value)) cookies[name] = value;
        }
        return buildResult("Firefox", cookies);
      });
      if (found) yield found;
    }
  }

  if (!options.allowInteractiveKeychain) return;
  if (platform !== "darwin" && !options.chromiumTargets) return;
  const keychainCache = new Map<string, string | undefined>();
  const keychainTimeoutMs = options.keychainTimeoutMs ?? 60_000;
  const readSecret =
    options.readKeychainSecret ??
    ((service: string) => readMacKeychainPassword(service, keychainTimeoutMs));
  const getSecret = async (service: string): Promise<string | undefined> => {
    if (keychainCache.has(service)) return keychainCache.get(service);
    const value = await readSecret(service).catch(() => undefined);
    keychainCache.set(service, value);
    return value;
  };

  for (const target of options.chromiumTargets ?? defaultMacChromiumTargets(homeDir)) {
    for (const cookieFile of await listChromiumCookieFiles(target.userDataDir)) {
      const found = await readMacChromiumProfileCookies(
        target.browser,
        cookieFile,
        target.keychainService,
        nowMs,
        getSecret,
      );
      if (found) yield found;
    }
  }
}

export async function discoverLocalBrowserCookies(
  options: LocalBrowserDiscoveryOptions = {},
): Promise<DiscoveredBrowserCookies | null> {
  for await (const candidate of iterLocalBrowserCookieCandidates(options)) return candidate;
  return null;
}
