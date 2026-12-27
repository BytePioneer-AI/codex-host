import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";

import type { SidebarCookieSiteSummary } from "../../../shared/contracts.js";
import { isBlockedGoogleSite, registrableSite, sensitiveSiteKind } from "./domain.js";
import { withTempSqliteCopy } from "./sqlite-copy.js";
import type {
  CookieExtractionResult,
  ElectronSameSite,
  ExtractedCookie,
  SiteScanResult,
} from "./types.js";

const CHROMIUM_EPOCH_OFFSET_SEC = 11_644_473_600;
const CHROMIUM_EPOCH_OFFSET_MS_BIGINT = BigInt(CHROMIUM_EPOCH_OFFSET_SEC) * 1000n;
const RECENT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const CHROMIUM_PBKDF2_SALT = Buffer.from("saltysalt", "utf8");
const CHROMIUM_PBKDF2_ITERATIONS = 1003;
const CHROMIUM_AES_KEY_LEN = 16;
const CHROMIUM_AES_IV = Buffer.alloc(16, 0x20);
// eslint-disable-next-line no-control-regex
const C0_CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

export function chromiumUtcToUnixMs(raw: unknown): number {
  if (raw === null || raw === undefined) {
    return 0;
  }
  if (typeof raw === "bigint") {
    if (raw <= 0n) {
      return 0;
    }
    const unixMs = raw / 1000n - CHROMIUM_EPOCH_OFFSET_MS_BIGINT;
    if (unixMs <= 0n) {
      return 0;
    }
    return unixMs > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(unixMs);
  }
  const micros = Math.floor(Number(raw) / 1000);
  if (!Number.isFinite(micros) || micros <= 0) {
    return 0;
  }
  const unixMs = micros - CHROMIUM_EPOCH_OFFSET_SEC * 1000;
  return unixMs > 0 ? unixMs : 0;
}

export function mapChromiumSameSite(raw: unknown, secure: boolean): ElectronSameSite {
  const num = Number(raw);
  let mapped: ElectronSameSite;
  if (num === 0) {
    mapped = "no_restriction";
  } else if (num === 1) {
    mapped = "lax";
  } else if (num === 2) {
    mapped = "strict";
  } else {
    mapped = "unspecified";
  }
  if (mapped === "no_restriction" && !secure) {
    return "unspecified";
  }
  return mapped;
}

function getCookieTableColumns(db: DatabaseSync): Set<string> {
  const rows = db.prepare("PRAGMA table_info(cookies)").all() as Array<{ name?: unknown }>;
  const cols = new Set<string>();
  for (const row of rows) {
    if (typeof row.name === "string") {
      cols.add(row.name);
    }
  }
  return cols;
}

function readChromiumDbVersion(db: DatabaseSync): number {
  try {
    const row = db.prepare("SELECT value FROM meta WHERE key = 'version'").get() as
      { value?: unknown } | undefined;
    if (!row || row.value === undefined || row.value === null) {
      return 0;
    }
    const parsed = Number.parseInt(String(row.value), 10);
    return Number.isFinite(parsed) ? parsed : 0;
  } catch {
    return 0;
  }
}

function isExpiredChromiumCookie(
  expiresUtc: unknown,
  nowSec: number,
): { expired: boolean; expirySec?: number } {
  if (typeof expiresUtc === "bigint") {
    if (expiresUtc <= 0n) {
      return { expired: false };
    }
    const expirySec = Math.floor(chromiumUtcToUnixMs(expiresUtc) / 1000);
    if (expirySec <= nowSec) {
      return { expired: true };
    }
    return { expired: false, expirySec };
  }
  const rawNum = Number(expiresUtc ?? 0);
  if (!Number.isFinite(rawNum) || rawNum <= 0) {
    return { expired: false };
  }
  const expirySec = Math.floor(chromiumUtcToUnixMs(expiresUtc) / 1000);
  if (expirySec <= nowSec) {
    return { expired: true };
  }
  return { expired: false, expirySec };
}

function toBuffer(raw: unknown): Buffer | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  if (Buffer.isBuffer(raw)) {
    return raw;
  }
  if (raw instanceof Uint8Array) {
    return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  return null;
}

export function deriveChromiumMacosKey(safeStoragePassword: string): Buffer {
  return crypto.pbkdf2Sync(
    Buffer.from(safeStoragePassword, "utf8"),
    CHROMIUM_PBKDF2_SALT,
    CHROMIUM_PBKDF2_ITERATIONS,
    CHROMIUM_AES_KEY_LEN,
    "sha1",
  );
}

function decryptChromiumValue(
  encryptedBuf: Buffer,
  key: Buffer,
  hostKey: string,
  dbVersion: number,
): string | null {
  if (encryptedBuf.length < 3) {
    return null;
  }
  // v10 or v11 prefix
  const isV10OrV11 =
    encryptedBuf[0] === 0x76 &&
    encryptedBuf[1] === 0x31 &&
    (encryptedBuf[2] === 0x30 || encryptedBuf[2] === 0x31);
  if (!isV10OrV11) {
    return null;
  }

  const ciphertext = encryptedBuf.subarray(3);
  if (ciphertext.length === 0 || ciphertext.length % 16 !== 0) {
    return null;
  }

  let plaintext: Buffer;
  try {
    const decipher = crypto.createDecipheriv("aes-128-cbc", key, CHROMIUM_AES_IV);
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    return null;
  }

  let valueBytes: Buffer;
  if (dbVersion >= 24) {
    if (plaintext.length < 32) {
      return null;
    }
    const expectedHash = crypto.createHash("sha256").update(hostKey, "utf8").digest();
    if (!crypto.timingSafeEqual(plaintext.subarray(0, 32), expectedHash)) {
      return null;
    }
    valueBytes = plaintext.subarray(32);
  } else {
    valueBytes = plaintext;
  }

  let decoded: string;
  try {
    decoded = STRICT_UTF8_DECODER.decode(valueBytes);
  } catch {
    return null;
  }
  if (C0_CONTROL_RE.test(decoded)) {
    return null;
  }
  return decoded;
}

/**
 * Scans a Chromium Cookies SQLite database for plaintext site metadata without
 * touching Keychain or decrypting cookie values.
 */
export function scanChromiumSites(
  dbPath: string,
  nowMs: number = Date.now(),
  alreadyImportedSites?: ReadonlySet<string>,
  tempRootDir?: string,
): SiteScanResult {
  const nowSec = Math.floor(nowMs / 1000);

  return withTempSqliteCopy(
    dbPath,
    (copiedPath) => {
      const db = new DatabaseSync(copiedPath);
      try {
        const cols = getCookieTableColumns(db);
        if (!cols.has("host_key")) {
          return { sites: [], skippedGoogleCount: 0 };
        }

        const selectParts = [
          "host_key",
          cols.has("expires_utc") ? "expires_utc" : "0 AS expires_utc",
          cols.has("is_httponly") ? "is_httponly" : "0 AS is_httponly",
          cols.has("samesite") ? "samesite" : "-1 AS samesite",
          cols.has("last_access_utc") ? "last_access_utc" : "0 AS last_access_utc",
          cols.has("creation_utc") ? "creation_utc" : "0 AS creation_utc",
          cols.has("top_frame_site_key") ? "top_frame_site_key" : "'' AS top_frame_site_key",
        ];

        const stmt = db.prepare(`SELECT ${selectParts.join(", ")} FROM cookies`);
        stmt.setReadBigInts(true);
        const rows = stmt.all() as Array<Record<string, unknown>>;

        const skippedGoogleSites = new Set<string>();
        const stats = new Map<
          string,
          {
            cookieCount: number;
            lastUsedAt: number;
            hasHttpOnly: boolean;
            hasRecentHttpOnly: boolean;
          }
        >();

        for (const row of rows) {
          if (typeof row.top_frame_site_key === "string" && row.top_frame_site_key.length > 0) {
            continue;
          }
          if (isExpiredChromiumCookie(row.expires_utc, nowSec).expired) {
            continue;
          }
          const hostKey = typeof row.host_key === "string" ? row.host_key : "";
          const site = registrableSite(hostKey);
          if (!site) {
            continue;
          }
          if (isBlockedGoogleSite(site)) {
            skippedGoogleSites.add(site);
            continue;
          }

          const isHttpOnly = Number(row.is_httponly ?? 0) === 1;
          const sameSite = Number(row.samesite ?? -1);
          const lastUsedAt =
            chromiumUtcToUnixMs(row.last_access_utc) || chromiumUtcToUnixMs(row.creation_utc);

          let entry = stats.get(site);
          if (!entry) {
            entry = {
              cookieCount: 0,
              lastUsedAt: 0,
              hasHttpOnly: false,
              hasRecentHttpOnly: false,
            };
            stats.set(site, entry);
          }
          entry.cookieCount += 1;
          if (lastUsedAt > entry.lastUsedAt) {
            entry.lastUsedAt = lastUsedAt;
          }
          if (isHttpOnly) {
            entry.hasHttpOnly = true;
            if (sameSite !== 0) {
              entry.hasRecentHttpOnly = true;
            }
          }
        }

        const sites: SidebarCookieSiteSummary[] = [];
        for (const [site, entry] of stats.entries()) {
          if (!entry.hasHttpOnly) {
            continue;
          }
          const sensitiveKind = sensitiveSiteKind(site);
          const group = sensitiveKind
            ? "sensitive"
            : entry.lastUsedAt > 0 &&
                nowMs - entry.lastUsedAt <= RECENT_WINDOW_MS &&
                entry.hasRecentHttpOnly
              ? "recent"
              : "older";

          sites.push({
            site,
            group,
            ...(sensitiveKind ? { sensitiveKind } : {}),
            cookieCount: entry.cookieCount,
            lastUsedAt: entry.lastUsedAt,
            alreadyImported: alreadyImportedSites?.has(site) ?? false,
          });
        }

        sites.sort((a, b) => {
          if (b.lastUsedAt !== a.lastUsedAt) {
            return b.lastUsedAt - a.lastUsedAt;
          }
          return a.site.localeCompare(b.site);
        });

        return {
          sites,
          skippedGoogleCount: skippedGoogleSites.size,
        };
      } finally {
        db.close();
      }
    },
    tempRootDir,
  );
}

/**
 * Fast plaintext check for whether a Chromium Cookies database contains at least one
 * unexpired, non-partitioned cookie matching `targetSites`. Used to avoid prompting
 * macOS Keychain when nothing in the database matches the requested sites.
 */
export function hasMatchingChromiumCookies(
  dbPath: string,
  targetSites: readonly string[],
  nowMs: number = Date.now(),
  tempRootDir?: string,
): boolean {
  const targetSet = new Set<string>();
  for (const raw of targetSites) {
    const normalized = registrableSite(raw) ?? raw.trim().toLowerCase();
    if (normalized && !isBlockedGoogleSite(normalized)) {
      targetSet.add(normalized);
    }
  }
  if (targetSet.size === 0) {
    return false;
  }

  const nowSec = Math.floor(nowMs / 1000);
  return withTempSqliteCopy(
    dbPath,
    (copiedPath) => {
      const db = new DatabaseSync(copiedPath);
      try {
        const cols = getCookieTableColumns(db);
        if (!cols.has("host_key") || !cols.has("name")) {
          return false;
        }
        const selectParts = [
          "host_key",
          "name",
          cols.has("expires_utc") ? "expires_utc" : "0 AS expires_utc",
          cols.has("top_frame_site_key") ? "top_frame_site_key" : "'' AS top_frame_site_key",
        ];
        const stmt = db.prepare(`SELECT ${selectParts.join(", ")} FROM cookies`);
        stmt.setReadBigInts(true);
        const rows = stmt.all() as Array<Record<string, unknown>>;
        for (const row of rows) {
          if (typeof row.top_frame_site_key === "string" && row.top_frame_site_key.length > 0) {
            continue;
          }
          if (isExpiredChromiumCookie(row.expires_utc, nowSec).expired) {
            continue;
          }
          const hostKey = typeof row.host_key === "string" ? row.host_key : "";
          const name = typeof row.name === "string" ? row.name : "";
          const site = registrableSite(hostKey);
          if (name.length > 0 && site && targetSet.has(site)) {
            return true;
          }
        }
        return false;
      } finally {
        db.close();
      }
    },
    tempRootDir,
  );
}

/**
 * Decrypts and extracts unexpired, non-partitioned Chromium cookies belonging to `targetSites`.
 */
export function readChromiumCookiesForSites(
  dbPath: string,
  targetSites: readonly string[],
  safeStoragePassword: string,
  nowMs: number = Date.now(),
  tempRootDir?: string,
): CookieExtractionResult {
  const targetSet = new Set<string>();
  for (const raw of targetSites) {
    const normalized = registrableSite(raw) ?? raw.trim().toLowerCase();
    if (normalized && !isBlockedGoogleSite(normalized)) {
      targetSet.add(normalized);
    }
  }
  if (targetSet.size === 0) {
    return { cookies: [], skippedCookieCount: 0 };
  }

  const nowSec = Math.floor(nowMs / 1000);
  const key = deriveChromiumMacosKey(safeStoragePassword);

  return withTempSqliteCopy(
    dbPath,
    (copiedPath) => {
      const db = new DatabaseSync(copiedPath);
      try {
        const cols = getCookieTableColumns(db);
        if (!cols.has("host_key") || !cols.has("name")) {
          return { cookies: [], skippedCookieCount: 0 };
        }

        const dbVersion = readChromiumDbVersion(db);
        const selectParts = [
          "host_key",
          "name",
          cols.has("value") ? "value" : "'' AS value",
          cols.has("encrypted_value") ? "encrypted_value" : "NULL AS encrypted_value",
          cols.has("path") ? "path" : "'/' AS path",
          cols.has("expires_utc") ? "expires_utc" : "0 AS expires_utc",
          cols.has("is_secure") ? "is_secure" : "0 AS is_secure",
          cols.has("is_httponly") ? "is_httponly" : "0 AS is_httponly",
          cols.has("samesite") ? "samesite" : "-1 AS samesite",
          cols.has("top_frame_site_key") ? "top_frame_site_key" : "'' AS top_frame_site_key",
        ];

        const stmt = db.prepare(`SELECT ${selectParts.join(", ")} FROM cookies`);
        stmt.setReadBigInts(true);
        const rows = stmt.all() as Array<Record<string, unknown>>;

        const cookies: ExtractedCookie[] = [];
        let skippedCookieCount = 0;

        for (const row of rows) {
          if (typeof row.top_frame_site_key === "string" && row.top_frame_site_key.length > 0) {
            continue;
          }
          const expiry = isExpiredChromiumCookie(row.expires_utc, nowSec);
          if (expiry.expired) {
            continue;
          }

          const hostKey = typeof row.host_key === "string" ? row.host_key : "";
          const site = registrableSite(hostKey);
          if (!site || !targetSet.has(site)) {
            continue;
          }

          const name = typeof row.name === "string" ? row.name : "";
          if (name.length === 0) {
            skippedCookieCount += 1;
            continue;
          }

          const encryptedBuf = toBuffer(row.encrypted_value);
          let value: string | null = null;
          if (encryptedBuf && encryptedBuf.length > 0) {
            value = decryptChromiumValue(encryptedBuf, key, hostKey, dbVersion);
            if (value === null) {
              skippedCookieCount += 1;
              continue;
            }
          } else if (typeof row.value === "string") {
            if (C0_CONTROL_RE.test(row.value)) {
              skippedCookieCount += 1;
              continue;
            }
            value = row.value;
          } else {
            skippedCookieCount += 1;
            continue;
          }

          const secure = Number(row.is_secure ?? 0) === 1;
          const httpOnly = Number(row.is_httponly ?? 0) === 1;
          const cookiePath =
            typeof row.path === "string" && row.path.startsWith("/") ? row.path : "/";
          const sameSite = mapChromiumSameSite(row.samesite, secure);

          cookies.push({
            site,
            hostKey,
            name,
            value,
            path: cookiePath,
            secure,
            httpOnly,
            sameSite,
            ...(expiry.expirySec !== undefined ? { expirationDate: expiry.expirySec } : {}),
          });
        }

        return { cookies, skippedCookieCount };
      } finally {
        db.close();
      }
    },
    tempRootDir,
  );
}
