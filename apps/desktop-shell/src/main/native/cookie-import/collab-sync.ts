/**
 * Best-effort loopback sync of imported sidebar cookies into the local Web server's collaborative
 * browser context. Never sends cookies or tokens to non-loopback hosts, and never logs cookie
 * values, cookie names, or access tokens.
 */

import http from "node:http";
import https from "node:https";

import {
  SIDEBAR_BROWSER_COOKIES_PATH,
  type SidebarBrowserCookieInput,
  type SidebarBrowserCookieSameSite,
} from "@codexhost/shared-contracts/sidebar-browser";

import type { ExtractedCookie } from "./types.js";

const DEFAULT_SYNC_TIMEOUT_MS = 5_000;

export interface CollabCookieSyncOptions {
  readonly replace?: boolean;
}

export interface CollabCookieSyncClient {
  syncImportedCookies(
    sites: readonly string[],
    cookies: readonly ExtractedCookie[],
    options?: CollabCookieSyncOptions,
  ): Promise<boolean>;
  clearImportedSite(site: string): Promise<boolean>;
}

export interface CollabCookieSyncClientOptions {
  getHomeLogin: () => string | null;
  requestImpl?: typeof http.request;
  timeoutMs?: number;
  logger?: Pick<Console, "warn">;
}

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "127.0.0.1" || lower === "localhost" || lower === "[::1]";
}

function resolveLoopbackTarget(rawHomeLogin: string | null): { url: URL; token: string } | null {
  if (!rawHomeLogin) return null;
  let parsed: URL;
  try {
    parsed = new URL(rawHomeLogin);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (!isLoopbackHostname(parsed.hostname)) return null;
  const token = parsed.searchParams.get("token")?.trim();
  if (!token) return null;
  return { url: new URL(SIDEBAR_BROWSER_COOKIES_PATH, parsed.origin), token };
}

function mapElectronSameSite(
  sameSite: ExtractedCookie["sameSite"],
  secure: boolean,
): SidebarBrowserCookieSameSite | undefined {
  if (sameSite === "strict") return "Strict";
  if (sameSite === "lax") return "Lax";
  if (sameSite === "no_restriction" && secure) return "None";
  return undefined;
}

/**
 * Maps an extracted browser cookie into the collaborative browser sync payload.
 * Preserves host-only vs dot-domain semantics (`__Host-` cookies are always host-only, secure,
 * and rooted at `/`) and omits `expires` for session cookies.
 */
export function extractedCookieToCollabInput(
  cookie: ExtractedCookie,
): SidebarBrowserCookieInput | null {
  const cleanHost = cookie.hostKey.replace(/^\.+|\.+$/g, "").trim();
  if (!cleanHost || !cookie.name) return null;
  const isHostPrefix = cookie.name.startsWith("__Host-");
  const isSecurePrefix = cookie.name.startsWith("__Secure-");
  const secure = cookie.secure || isHostPrefix || isSecurePrefix;
  const path = isHostPrefix ? "/" : cookie.path && cookie.path.startsWith("/") ? cookie.path : "/";
  const hostOnly = isHostPrefix || !cookie.hostKey.startsWith(".");
  const sameSite = mapElectronSameSite(cookie.sameSite, secure);
  const expires =
    cookie.expirationDate !== undefined &&
    Number.isFinite(cookie.expirationDate) &&
    cookie.expirationDate > 0
      ? Math.floor(cookie.expirationDate)
      : undefined;

  return {
    site: cookie.site,
    name: cookie.name,
    value: cookie.value,
    domain: hostOnly ? cleanHost : cookie.hostKey,
    hostOnly,
    path,
    secure,
    httpOnly: cookie.httpOnly,
    ...(sameSite === undefined ? {} : { sameSite }),
    ...(expires === undefined ? {} : { expires }),
  };
}

function postJson(
  url: URL,
  token: string,
  payload: unknown,
  timeoutMs: number,
  requestImpl: typeof http.request,
): Promise<{ statusCode: number }> {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  const sender =
    requestImpl !== http.request
      ? requestImpl
      : url.protocol === "https:"
        ? https.request
        : http.request;
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };
    const req = sender(
      url,
      {
        method: "POST",
        headers: {
          "content-type": "application/json; charset=utf-8",
          "content-length": String(body.byteLength),
          authorization: `Bearer ${token}`,
        },
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        res.once("end", () => done(() => resolve({ statusCode: res.statusCode ?? 0 })));
        res.once("error", (err) => done(() => reject(err)));
      },
    );
    req.once("timeout", () => {
      req.destroy(new Error("Request timed out"));
    });
    req.once("error", (err) => done(() => reject(err)));
    req.end(body);
  });
}

export function createCollabCookieSyncClient(
  options: CollabCookieSyncClientOptions,
): CollabCookieSyncClient {
  const requestImpl = options.requestImpl ?? http.request;
  const timeoutMs = options.timeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS;
  const warn = (message: string) => {
    try {
      (options.logger ?? console).warn(message);
    } catch {
      // Never propagate logging failures.
    }
  };

  const send = async (payload: unknown, contextLabel: string): Promise<boolean> => {
    const target = resolveLoopbackTarget(options.getHomeLogin());
    if (!target) {
      warn(`[cookie-import] collab browser ${contextLabel} skipped: local Web service unavailable`);
      return false;
    }
    try {
      const { statusCode } = await postJson(
        target.url,
        target.token,
        payload,
        timeoutMs,
        requestImpl,
      );
      if (statusCode >= 200 && statusCode < 300) {
        return true;
      }
      warn(`[cookie-import] collab browser ${contextLabel} rejected (HTTP ${String(statusCode)})`);
      return false;
    } catch (error) {
      const code =
        error && typeof error === "object" && "code" in error && typeof error.code === "string"
          ? error.code
          : "unreachable";
      warn(`[cookie-import] collab browser ${contextLabel} failed (${code})`);
      return false;
    }
  };

  return {
    async syncImportedCookies(sites, cookies, options) {
      if (sites.length === 0) return true;
      const mapped = cookies
        .map(extractedCookieToCollabInput)
        .filter((item): item is SidebarBrowserCookieInput => item !== null);
      if (mapped.length === 0) return true;
      const replace = options?.replace === true;
      return send(
        {
          action: "sync",
          sites: [...sites],
          cookies: mapped,
          ...(replace ? { replace: true } : {}),
        },
        `sync (${String(sites.length)} sites, ${String(mapped.length)} cookies)`,
      );
    },
    async clearImportedSite(site) {
      if (!site) return true;
      return send({ action: "clear", site }, "clear");
    },
  };
}
