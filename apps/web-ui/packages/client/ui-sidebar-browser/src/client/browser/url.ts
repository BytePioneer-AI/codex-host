/** Address parsing for the Sidebar browser's HTTP(S) allowlist. */

import {
  BROWSER_SEARCH_ENGINES,
  DEFAULT_BROWSER_SEARCH_ENGINE,
  type BrowserSearchEngine,
} from "../../browser-settings.ts";

/** Maximum accepted address length; this bounds persisted navigation state. */
export const MAX_BROWSER_URL_LENGTH = 16 * 1024;

/** Loopback and mDNS hosts and IPv6 literals, which Chrome does not upgrade to HTTPS. */
const PLAIN_HTTP_HOST = /^(?:localhost|.+\.localhost|.+\.local|\[.+\])$/u;

/** An IPv4 address as typed; the URL parser also accepts `404`, `0x10` and `1.2` as addresses. */
const DOTTED_QUAD = /^\d{1,3}(?:\.\d{1,3}){3}$/u;

/** Where an HTTP(S) URL's authority ends; the URL parser treats `\` as `/`. */
const AUTHORITY_END = /[/\\?#]/u;

/** Schemes refused even when the rest of the input reads as a phrase. */
const REFUSED_SCHEMES = new Set([
  "about",
  "blob",
  "chrome",
  "data",
  "file",
  "filesystem",
  "javascript",
  "vbscript",
  "view-source",
]);

/** A normalized Browser navigation target. */
export type BrowserTarget =
  | { readonly kind: "https"; readonly url: string; readonly title: string }
  | { readonly kind: "http"; readonly url: string; readonly title: string };

/** Why an address was refused before navigation. */
export type BrowserAddressFailure =
  "empty" | "invalid" | "protocol" | "credentials" | "application-origin";

/** Result of parsing an address-bar value. */
export type BrowserAddressResult =
  | { readonly ok: true; readonly target: BrowserTarget }
  | { readonly ok: false; readonly reason: BrowserAddressFailure };

/**
 * Parse one address-bar value into the fixed protocol allowlist; a phrase, or scheme-less text
 * that names no host, becomes a search.
 * @param input - user or typed-open input.
 * @param applicationOrigin - current DSH document origin, blocked for HTTPS.
 * @param searchEngine - engine for text that names no host.
 * @returns a canonical target or the refusal reason.
 */
export function parseBrowserAddress(
  input: string,
  applicationOrigin?: string,
  searchEngine: BrowserSearchEngine = DEFAULT_BROWSER_SEARCH_ENGINE,
): BrowserAddressResult {
  const trimmed = input.trim();
  if (trimmed === "") return { ok: false, reason: "empty" };
  if (trimmed.length > MAX_BROWSER_URL_LENGTH) return { ok: false, reason: "invalid" };
  const scheme = /^([A-Za-z][A-Za-z\d+.-]*):(?!\d+(?:[/?#]|$))/u.exec(trimmed)?.[1]?.toLowerCase();
  let candidate: string;
  if (/\s/u.test(trimmed) && scheme !== "http" && scheme !== "https") {
    // A phrase such as "npm install @types/node" or "Error: ENOENT" is a search.
    if (scheme !== undefined && REFUSED_SCHEMES.has(scheme))
      return { ok: false, reason: "protocol" };
    if (namesCredentials(trimmed, scheme)) return { ok: false, reason: "credentials" };
    candidate = searchAddress(trimmed, searchEngine);
  } else if (scheme !== undefined) {
    candidate = trimmed;
  } else {
    if (namesCredentials(trimmed)) return { ok: false, reason: "credentials" };
    candidate = typedAddress(trimmed, searchEngine);
  }
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return { ok: false, reason: "invalid" };
  }
  if (url.href.length > MAX_BROWSER_URL_LENGTH) return { ok: false, reason: "invalid" };
  if (url.username !== "" || url.password !== "") return { ok: false, reason: "credentials" };
  if (url.protocol === "https:" || url.protocol === "http:") {
    if (applicationOrigin !== undefined && applicationOrigin !== "null") {
      try {
        if (url.origin === new URL(applicationOrigin).origin)
          return { ok: false, reason: "application-origin" };
      } catch {
        // An unavailable application origin cannot grant access to a target.
      }
    }
    return {
      ok: true,
      target: {
        kind: url.protocol === "https:" ? "https" : "http",
        url: url.href,
        title: url.hostname,
      },
    };
  }
  return { ok: false, reason: "protocol" };
}

/**
 * Resolve scheme-less, credential-free text as Chrome's address bar does: text that names no host
 * is searched, local hosts, typed IPv4 addresses and single-label hosts with a port use HTTP, and
 * other hosts keep the HTTPS default.
 */
function typedAddress(text: string, searchEngine: BrowserSearchEngine): string {
  let url: URL;
  try {
    url = new URL(`http://${text}`);
  } catch {
    return searchAddress(text, searchEngine);
  }
  const authority = authorityOf(text);
  const port = /:\d+$/u.test(authority);
  // Classify the host without one trailing root dot, as in "printer.local."; the URL keeps it.
  const host = url.hostname.replace(/\.$/u, "");
  if (/^\d+\.\d+\.\d+\.\d+$/u.test(host))
    return DOTTED_QUAD.test(authority.replace(/:\d+$/u, "").replace(/\.$/u, ""))
      ? url.href
      : searchAddress(text, searchEngine);
  const singleLabel = !url.hostname.includes(".");
  if (PLAIN_HTTP_HOST.test(host) || (singleLabel && port)) return url.href;
  if (singleLabel) return searchAddress(text, searchEngine);
  return `https://${text}`;
}

/**
 * Whether text that may become a search names a username or password in its host part; refuse it
 * before any search, also when the host or port is invalid. A phrase's host part ends at its first
 * space, so "npm install @types/node" names none. The userinfo ends at the last "@", so
 * "@user:secret@host" names one; a lone leading "@" does not.
 */
function namesCredentials(text: string, scheme?: string): boolean {
  const word = text.split(/\s/u, 1)[0] ?? "";
  // "user:secret@host" reads as scheme "user", and "ftp://user:secret@host" has the userinfo after
  // its scheme, so check the word with and without the scheme.
  const readings = scheme === undefined ? [word] : [word, word.slice(scheme.length + 1)];
  return readings.some((reading) => authorityOf(reading).lastIndexOf("@") > 0);
}

/** The authority of scheme-less text as the URL parser reads it: leading slashes are skipped. */
function authorityOf(text: string): string {
  return text.replace(/^[/\\]+/u, "").split(AUTHORITY_END, 1)[0] ?? "";
}

function searchAddress(text: string, searchEngine: BrowserSearchEngine): string {
  const engine = Object.hasOwn(BROWSER_SEARCH_ENGINES, searchEngine)
    ? BROWSER_SEARCH_ENGINES[searchEngine]
    : BROWSER_SEARCH_ENGINES[DEFAULT_BROWSER_SEARCH_ENGINE];
  const url = new URL(engine.url);
  url.searchParams.set(engine.param, text);
  return url.href;
}
