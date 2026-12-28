/**
 * Debounced live mirror pushing manual sidebar-browser cookie changes to the local collaborative
 * browser over the existing loopback sync channel. Never logs cookie values, names, or tokens.
 */

import type { Cookie, CookiesGetFilter, Event } from "electron";

import type { CollabCookieSyncClient } from "./collab-sync.js";
import { registrableSite } from "./domain.js";
import type { ElectronSameSite, ExtractedCookie } from "./types.js";

export const LIVE_COOKIE_MIRROR_DEBOUNCE_MS = 1_000;
export const LIVE_COOKIE_MIRROR_MAX_DIRTY_SITES = 64;

export type ElectronCookieChangeCause =
  | "inserted"
  | "inserted-no-change-overwrite"
  | "inserted-no-value-change-overwrite"
  | "explicit"
  | "overwrite"
  | "expired"
  | "evicted"
  | "expired-overwrite";

export type ElectronCookieChangedListener = (
  event: Event,
  cookie: Cookie,
  cause: ElectronCookieChangeCause,
  removed: boolean,
) => void;

export interface LiveCookieMirrorSessionLike {
  readonly cookies: {
    get(filter: CookiesGetFilter): Promise<Cookie[]>;
    on(event: "changed", listener: ElectronCookieChangedListener): unknown;
    removeListener(event: "changed", listener: ElectronCookieChangedListener): unknown;
  };
}

export interface LiveCookieMirrorOptions {
  getSidebarSession(): LiveCookieMirrorSessionLike;
  collabSync: CollabCookieSyncClient;
  getHomeOrigin?: () => string | null;
  debounceMs?: number;
  maxDirtySites?: number;
  now?: () => number;
}

export interface LiveCookieMirror {
  start(): void;
  dispose(): void;
  suppressSites(sites: readonly string[]): () => void;
}

function normalizeCookieHost(rawHost: string | undefined): string {
  if (typeof rawHost !== "string") return "";
  return rawHost
    .trim()
    .toLowerCase()
    .replace(/^\.+|\.+$/g, "");
}

function isLoopbackHost(host: string): boolean {
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "127.0.0.1" ||
    host === "[::1]" ||
    host === "::1"
  );
}

function resolveHomeOriginScope(rawHomeOrigin: string | null | undefined): {
  host: string;
  site: string | null;
} | null {
  if (!rawHomeOrigin) return null;
  let parsed: URL;
  try {
    parsed = new URL(rawHomeOrigin);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  const host = normalizeCookieHost(parsed.hostname);
  if (!host) return null;
  return { host, site: registrableSite(host) };
}

function matchesHomeOrigin(
  host: string,
  site: string,
  home: { host: string; site: string | null } | null,
): boolean {
  if (!home) return false;
  if (home.site !== null && site === home.site) return true;
  return host === home.host || host.endsWith(`.${home.host}`) || home.host.endsWith(`.${host}`);
}

function isCookieUnexpired(cookie: Cookie, nowSec: number): boolean {
  if (cookie.expirationDate === undefined || cookie.expirationDate === null) return true;
  if (!Number.isFinite(cookie.expirationDate)) return true;
  if (cookie.session === true && cookie.expirationDate <= 0) return true;
  return cookie.expirationDate > nowSec;
}

function normalizeSameSite(raw: Cookie["sameSite"]): ElectronSameSite {
  if (raw === "strict" || raw === "lax" || raw === "no_restriction") return raw;
  return "unspecified";
}

function electronCookieToExtractedCookie(cookie: Cookie, nowSec: number): ExtractedCookie | null {
  if (!cookie.name || !isCookieUnexpired(cookie, nowSec)) return null;
  const rawDomain = (cookie.domain ?? "").trim();
  const cleanHost = normalizeCookieHost(rawDomain);
  if (!cleanHost || isLoopbackHost(cleanHost)) return null;
  const site = registrableSite(cleanHost);
  if (!site) return null;

  const hostOnly =
    cookie.hostOnly === true || (cookie.hostOnly !== false && !rawDomain.startsWith("."));
  const path = cookie.path && cookie.path.startsWith("/") ? cookie.path : "/";
  const expirationDate =
    cookie.session !== true &&
    cookie.expirationDate !== undefined &&
    Number.isFinite(cookie.expirationDate) &&
    cookie.expirationDate > 0
      ? cookie.expirationDate
      : undefined;

  return {
    site,
    hostKey: hostOnly ? cleanHost : `.${cleanHost}`,
    name: cookie.name,
    value: cookie.value,
    path,
    secure: Boolean(cookie.secure),
    httpOnly: Boolean(cookie.httpOnly),
    sameSite: normalizeSameSite(cookie.sameSite),
    ...(expirationDate === undefined ? {} : { expirationDate }),
  };
}

export function createLiveCookieMirror(options: LiveCookieMirrorOptions): LiveCookieMirror {
  const debounceMs = options.debounceMs ?? LIVE_COOKIE_MIRROR_DEBOUNCE_MS;
  const maxDirtySites = Math.max(1, options.maxDirtySites ?? LIVE_COOKIE_MIRROR_MAX_DIRTY_SITES);
  const now = options.now ?? (() => Date.now());

  const dirtySites = new Set<string>();
  const suppressedCounts = new Map<string, number>();

  let attachedSession: LiveCookieMirrorSessionLike | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let flushing = false;
  let disposed = false;

  const normalizeSiteKey = (raw: string): string | null => {
    const cleanHost = normalizeCookieHost(raw);
    if (!cleanHost || isLoopbackHost(cleanHost)) return null;
    return registrableSite(cleanHost);
  };

  const isSuppressed = (site: string): boolean => (suppressedCounts.get(site) ?? 0) > 0;

  const scheduleFlush = (): void => {
    if (disposed || dirtySites.size === 0) return;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void flush();
    }, debounceMs);
    timer.unref?.();
  };

  const enqueueSite = (site: string): void => {
    if (dirtySites.has(site)) {
      scheduleFlush();
      return;
    }
    while (dirtySites.size >= maxDirtySites) {
      const oldest = dirtySites.values().next().value;
      if (oldest === undefined) break;
      dirtySites.delete(oldest);
    }
    dirtySites.add(site);
    scheduleFlush();
  };

  const flush = async (): Promise<void> => {
    if (disposed || flushing || dirtySites.size === 0) return;
    const session = attachedSession ?? options.getSidebarSession();
    flushing = true;
    try {
      const batch = [...dirtySites];
      dirtySites.clear();

      let allCookies: Cookie[];
      try {
        allCookies = await session.cookies.get({});
      } catch {
        return;
      }
      if (disposed) return;

      const nowSec = Math.floor(now() / 1000);
      const batchSet = new Set(batch);
      const home = resolveHomeOriginScope(options.getHomeOrigin?.());
      const cookiesBySite = new Map<string, ExtractedCookie[]>();

      for (const cookie of allCookies) {
        const extracted = electronCookieToExtractedCookie(cookie, nowSec);
        if (!extracted || !batchSet.has(extracted.site)) continue;
        let list = cookiesBySite.get(extracted.site);
        if (!list) {
          list = [];
          cookiesBySite.set(extracted.site, list);
        }
        list.push(extracted);
      }

      for (const site of batch) {
        if (disposed) return;
        if (isSuppressed(site) || matchesHomeOrigin(site, site, home)) continue;
        const siteCookies = cookiesBySite.get(site) ?? [];
        try {
          if (siteCookies.length > 0) {
            await options.collabSync.syncImportedCookies([site], siteCookies, { replace: true });
          } else {
            await options.collabSync.clearImportedSite(site);
          }
        } catch {
          // Best-effort mirror must never throw into the desktop shell.
        }
      }
    } finally {
      flushing = false;
      if (!disposed && dirtySites.size > 0) {
        scheduleFlush();
      }
    }
  };

  const onCookieChanged: ElectronCookieChangedListener = (_event, cookie, cause, removed) => {
    if (disposed) return;
    if (removed && cause === "overwrite") return;
    const cleanHost = normalizeCookieHost(cookie.domain);
    if (!cleanHost || isLoopbackHost(cleanHost)) return;
    const site = registrableSite(cleanHost);
    if (!site) return;
    const home = resolveHomeOriginScope(options.getHomeOrigin?.());
    if (matchesHomeOrigin(cleanHost, site, home)) return;
    if (isSuppressed(site)) return;
    enqueueSite(site);
  };

  return {
    start(): void {
      if (disposed || attachedSession !== null) return;
      const session = options.getSidebarSession();
      session.cookies.on("changed", onCookieChanged);
      attachedSession = session;
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      dirtySites.clear();
      suppressedCounts.clear();
      if (attachedSession !== null) {
        try {
          attachedSession.cookies.removeListener("changed", onCookieChanged);
        } catch {
          // Ignore teardown listener failures during shutdown.
        }
        attachedSession = null;
      }
    },

    suppressSites(sites: readonly string[]): () => void {
      const uniqueSites = new Set<string>();
      for (const raw of sites) {
        const site = normalizeSiteKey(raw);
        if (site) uniqueSites.add(site);
      }
      if (uniqueSites.size === 0 || disposed) {
        return () => {};
      }
      for (const site of uniqueSites) {
        suppressedCounts.set(site, (suppressedCounts.get(site) ?? 0) + 1);
        dirtySites.delete(site);
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        for (const site of uniqueSites) {
          const next = (suppressedCounts.get(site) ?? 0) - 1;
          if (next <= 0) {
            suppressedCounts.delete(site);
          } else {
            suppressedCounts.set(site, next);
          }
        }
      };
    },
  };
}
