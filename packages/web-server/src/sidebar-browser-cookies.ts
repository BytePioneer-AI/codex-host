/**
 * Local-only HTTP endpoint synchronizing imported site cookies into `SidebarBrowser`.
 *
 * Strictly restricted to direct loopback callers holding the local credential (no browser `Origin`,
 * no relay sockets, no forwarded headers, and never exposed to remote devices or peers).
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import {
  parseSidebarBrowserCookieSyncRequest,
  type SidebarBrowserCookieInput,
} from "@codexhost/shared-contracts/sidebar-browser";

import { LOCAL_CREDENTIAL, type RequestAuth } from "./auth.ts";
import { isLocalConnection, type RequestTrust } from "./request-trust.ts";
import type { SidebarBrowser } from "./sidebar-browser.ts";

const MAX_COOKIE_SYNC_BODY_BYTES = 2 * 1024 * 1024;
/** Playwright's upper bound for cookie `expires` (Unix seconds, 9999-12-31T23:59:59Z). */
const MAX_COOKIE_EXPIRES_SECONDS = 253_402_300_799;

export type PlaywrightCookieInput = {
  name: string;
  value: string;
  url?: string;
  domain?: string;
  path?: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: "Strict" | "Lax" | "None";
};

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  if (response.destroyed || response.writableEnded || response.headersSent) return;
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(JSON.stringify(body));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

export function normalizeCookieSite(site: string): string {
  return site
    .trim()
    .toLowerCase()
    .replace(/^\.+|\.+$/g, "");
}

export function hostMatchesSite(rawHost: string, site: string): boolean {
  const host = normalizeCookieSite(rawHost);
  const target = normalizeCookieSite(site);
  if (!host || !target) return false;
  return host === target || host.endsWith(`.${target}`);
}

/** Matches `site`, `.site`, and any subdomain thereof without matching suffix collisions. */
export function domainRegExpForSite(site: string): RegExp {
  const target = normalizeCookieSite(site);
  return new RegExp(`^\\.?(.+\\.)?${escapeRegExp(target)}$`, "iu");
}

/**
 * Converts one synced cookie payload into Playwright's `context.addCookies(...)` format.
 * Preserves host-only vs dot-domain semantics (`__Host-` cookies are always host-only, secure,
 * and rooted at `/`) and omits `expires` for session cookies.
 */
export function toPlaywrightCookie(
  cookie: SidebarBrowserCookieInput,
  nowSec: number = Math.floor(Date.now() / 1000),
): PlaywrightCookieInput | null {
  if (!cookie.name) return null;
  if (cookie.expires !== undefined && Number.isFinite(cookie.expires) && cookie.expires > 0) {
    if (Math.floor(cookie.expires) <= nowSec) return null;
  }

  let rawDomain = (cookie.domain ?? "").trim();
  let rawPath = cookie.path;
  let explicitSecure = cookie.secure;
  let explicitHostOnly = cookie.hostOnly;
  if (!rawDomain && cookie.url) {
    try {
      const parsed = new URL(cookie.url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
      rawDomain = parsed.hostname;
      if (rawPath === undefined) {
        rawPath = parsed.pathname.substring(0, parsed.pathname.lastIndexOf("/") + 1) || "/";
      }
      if (explicitSecure === undefined) explicitSecure = parsed.protocol === "https:";
      if (explicitHostOnly === undefined) explicitHostOnly = true;
    } catch {
      return null;
    }
  }

  const cleanHost = normalizeCookieSite(rawDomain);
  if (!cleanHost || !hostMatchesSite(cleanHost, cookie.site)) return null;

  const isHostPrefix = cookie.name.startsWith("__Host-");
  const isSecurePrefix = cookie.name.startsWith("__Secure-");
  const secure = explicitSecure === true || isHostPrefix || isSecurePrefix;
  const cookiePath = isHostPrefix ? "/" : rawPath && rawPath.startsWith("/") ? rawPath : "/";
  const hostOnly = isHostPrefix || explicitHostOnly === true || !rawDomain.startsWith(".");

  const sameSite: "Strict" | "Lax" | "None" | undefined =
    cookie.sameSite === "Strict" || cookie.sameSite === "Lax"
      ? cookie.sameSite
      : cookie.sameSite === "None" && secure
        ? "None"
        : undefined;
  const expires =
    cookie.expires !== undefined && Number.isFinite(cookie.expires) && cookie.expires > 0
      ? Math.min(Math.floor(cookie.expires), MAX_COOKIE_EXPIRES_SECONDS)
      : undefined;

  const base = {
    name: cookie.name,
    value: cookie.value,
    ...(cookie.httpOnly === undefined ? {} : { httpOnly: cookie.httpOnly }),
    ...(sameSite === undefined ? {} : { sameSite }),
    ...(expires === undefined ? {} : { expires }),
  };

  if (hostOnly && cookiePath === "/") {
    const scheme = secure ? "https" : "http";
    return { ...base, url: `${scheme}://${cleanHost}/` };
  }

  return {
    ...base,
    domain: hostOnly ? cleanHost : rawDomain.startsWith(".") ? rawDomain : `.${cleanHost}`,
    path: cookiePath,
    secure,
  };
}

export function authorizeLocalCookieSyncRequest(
  request: IncomingMessage,
  trust: Pick<RequestTrust, "isRelay">,
  requestAuth: RequestAuth | undefined,
  hasAuth: boolean,
): { ok: true } | { ok: false; status: 401 | 403; message: string } {
  if (request.headers.origin !== undefined) {
    return { ok: false, status: 403, message: "Browser origin requests are rejected" };
  }
  if (trust.isRelay(request)) {
    return { ok: false, status: 403, message: "Relay requests are rejected" };
  }
  if (!isLocalConnection(request)) {
    return { ok: false, status: 403, message: "Direct local connection required" };
  }
  if (hasAuth) {
    if (requestAuth === undefined) {
      return { ok: false, status: 401, message: "Authentication required" };
    }
    if (requestAuth.credential !== LOCAL_CREDENTIAL || !requestAuth.local) {
      return { ok: false, status: 403, message: "Local credential required" };
    }
  }
  return { ok: true };
}

async function readJsonBody(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<{ ok: true; value: unknown } | { ok: false }> {
  const contentLength = Number(request.headers["content-length"]);
  if (Number.isFinite(contentLength) && contentLength > MAX_COOKIE_SYNC_BODY_BYTES) {
    request.resume();
    sendJson(response, 413, { ok: false, error: "Cookie sync request body is too large" });
    return { ok: false };
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.byteLength;
    if (total > MAX_COOKIE_SYNC_BODY_BYTES) {
      request.resume();
      sendJson(response, 413, { ok: false, error: "Cookie sync request body is too large" });
      return { ok: false };
    }
    chunks.push(buf);
  }
  try {
    return { ok: true, value: JSON.parse(Buffer.concat(chunks, total).toString("utf8")) };
  } catch {
    sendJson(response, 400, { ok: false, error: "Request body must be valid JSON" });
    return { ok: false };
  }
}

export async function serveSidebarBrowserCookies(
  browser: Pick<SidebarBrowser, "syncCookies" | "clearSiteCookies">,
  request: IncomingMessage,
  response: ServerResponse,
  trust: Pick<RequestTrust, "isRelay">,
  requestAuth: RequestAuth | undefined,
  hasAuth: boolean,
): Promise<void> {
  if (request.method !== "POST") {
    request.resume();
    sendJson(response, 405, { ok: false, error: "Method not allowed" });
    return;
  }
  const authResult = authorizeLocalCookieSyncRequest(request, trust, requestAuth, hasAuth);
  if (!authResult.ok) {
    request.resume();
    sendJson(response, authResult.status, { ok: false, error: authResult.message });
    return;
  }
  const bodyResult = await readJsonBody(request, response);
  if (!bodyResult.ok) return;
  const parsed = parseSidebarBrowserCookieSyncRequest(bodyResult.value);
  if (!parsed) {
    sendJson(response, 400, { ok: false, error: "Invalid cookie sync request" });
    return;
  }
  if (parsed.action === "clear") {
    const result = await browser.clearSiteCookies(parsed.site);
    sendJson(response, 200, { ok: true, ...result });
    return;
  }
  const result = await browser.syncCookies(parsed.sites, parsed.cookies);
  sendJson(response, 200, { ok: true, ...result });
}
