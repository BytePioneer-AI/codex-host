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

const RECENT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
// eslint-disable-next-line no-control-regex
const C0_CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

function getMozCookiesColumns(db: DatabaseSync): Set<string> {
  const rows = db.prepare("PRAGMA table_info(moz_cookies)").all() as Array<{ name?: unknown }>;
  const cols = new Set<string>();
  for (const row of rows) {
    if (typeof row.name === "string") {
      cols.add(row.name);
    }
  }
  return cols;
}

function normalizeFirefoxExpirySec(raw: unknown): number {
  if (typeof raw === "bigint") {
    if (raw <= 0n) {
      return 0;
    }
    const sec = raw > 1_000_000_000_000n ? raw / 1000n : raw;
    return sec > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(sec);
  }
  const value = Number(raw ?? 0);
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  // Older Firefox stores Unix seconds; newer builds may store Unix milliseconds.
  return value > 1e12 ? Math.floor(value / 1000) : Math.floor(value);
}

function normalizeFirefoxTimeMs(raw: unknown): number {
  if (typeof raw === "bigint") {
    if (raw <= 0n) {
      return 0;
    }
    const ms =
      raw > 100_000_000_000_000n ? raw / 1000n : raw > 100_000_000_000n ? raw : raw * 1000n;
    return ms > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(ms);
  }
  const value = Number(raw ?? 0);
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  if (value > 1e14) {
    return Math.floor(value / 1000);
  }
  if (value > 1e11) {
    return Math.floor(value);
  }
  return Math.floor(value * 1000);
}

function mapFirefoxSameSite(raw: unknown, secure: boolean): ElectronSameSite {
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

export function scanFirefoxSites(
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
        const cols = getMozCookiesColumns(db);
        if (!cols.has("host")) {
          return { sites: [], skippedGoogleCount: 0 };
        }

        const selectParts = [
          "host",
          cols.has("expiry") ? "expiry" : "0 AS expiry",
          cols.has("isHttpOnly") ? "isHttpOnly" : "0 AS isHttpOnly",
          cols.has("sameSite") ? "sameSite" : "-1 AS sameSite",
          cols.has("lastAccessed") ? "lastAccessed" : "0 AS lastAccessed",
          cols.has("creationTime") ? "creationTime" : "0 AS creationTime",
          cols.has("originAttributes") ? "originAttributes" : "'' AS originAttributes",
        ];

        const stmt = db.prepare(`SELECT ${selectParts.join(", ")} FROM moz_cookies`);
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
          if (typeof row.originAttributes === "string" && row.originAttributes.length > 0) {
            continue;
          }
          const expirySec = normalizeFirefoxExpirySec(row.expiry);
          if (expirySec > 0 && expirySec <= nowSec) {
            continue;
          }

          const host = typeof row.host === "string" ? row.host : "";
          const site = registrableSite(host);
          if (!site) {
            continue;
          }
          if (isBlockedGoogleSite(site)) {
            skippedGoogleSites.add(site);
            continue;
          }

          const isHttpOnly = Number(row.isHttpOnly ?? 0) === 1;
          const sameSite = Number(row.sameSite ?? -1);
          const lastUsedAt =
            normalizeFirefoxTimeMs(row.lastAccessed) || normalizeFirefoxTimeMs(row.creationTime);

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

export function readFirefoxCookiesForSites(
  dbPath: string,
  targetSites: readonly string[],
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

  return withTempSqliteCopy(
    dbPath,
    (copiedPath) => {
      const db = new DatabaseSync(copiedPath);
      try {
        const cols = getMozCookiesColumns(db);
        if (!cols.has("host") || !cols.has("name")) {
          return { cookies: [], skippedCookieCount: 0 };
        }

        const selectParts = [
          "host",
          "name",
          cols.has("value") ? "value" : "'' AS value",
          cols.has("path") ? "path" : "'/' AS path",
          cols.has("expiry") ? "expiry" : "0 AS expiry",
          cols.has("isSecure") ? "isSecure" : "0 AS isSecure",
          cols.has("isHttpOnly") ? "isHttpOnly" : "0 AS isHttpOnly",
          cols.has("sameSite") ? "sameSite" : "-1 AS sameSite",
          cols.has("originAttributes") ? "originAttributes" : "'' AS originAttributes",
        ];

        const stmt = db.prepare(`SELECT ${selectParts.join(", ")} FROM moz_cookies`);
        stmt.setReadBigInts(true);
        const rows = stmt.all() as Array<Record<string, unknown>>;

        const cookies: ExtractedCookie[] = [];
        let skippedCookieCount = 0;

        for (const row of rows) {
          if (typeof row.originAttributes === "string" && row.originAttributes.length > 0) {
            continue;
          }
          const expirySec = normalizeFirefoxExpirySec(row.expiry);
          if (expirySec > 0 && expirySec <= nowSec) {
            continue;
          }

          const host = typeof row.host === "string" ? row.host : "";
          const site = registrableSite(host);
          if (!site || !targetSet.has(site)) {
            continue;
          }

          const name = typeof row.name === "string" ? row.name : "";
          const value = typeof row.value === "string" ? row.value : "";
          if (name.length === 0 || C0_CONTROL_RE.test(value)) {
            skippedCookieCount += 1;
            continue;
          }

          const secure = Number(row.isSecure ?? 0) === 1;
          const httpOnly = Number(row.isHttpOnly ?? 0) === 1;
          const cookiePath =
            typeof row.path === "string" && row.path.startsWith("/") ? row.path : "/";
          const sameSite = mapFirefoxSameSite(row.sameSite, secure);

          cookies.push({
            site,
            hostKey: host,
            name,
            value,
            path: cookiePath,
            secure,
            httpOnly,
            sameSite,
            ...(expirySec > 0 ? { expirationDate: expirySec } : {}),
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
