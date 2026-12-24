import type { SidebarCookieSensitiveKind } from "../../../shared/contracts.js";

const DOUBLE_SEGMENT_PUBLIC_SUFFIXES = new Set([
  "co.uk",
  "ac.uk",
  "org.uk",
  "gov.uk",
  "me.uk",
  "ltd.uk",
  "plc.uk",
  "com.cn",
  "net.cn",
  "org.cn",
  "gov.cn",
  "edu.cn",
  "com.hk",
  "org.hk",
  "edu.hk",
  "gov.hk",
  "net.hk",
  "com.tw",
  "org.tw",
  "edu.tw",
  "gov.tw",
  "net.tw",
  "idv.tw",
  "co.jp",
  "ne.jp",
  "or.jp",
  "ac.jp",
  "go.jp",
  "ed.jp",
  "co.kr",
  "or.kr",
  "go.kr",
  "ac.kr",
  "ne.kr",
  "com.au",
  "net.au",
  "org.au",
  "edu.au",
  "gov.au",
  "com.sg",
  "org.sg",
  "edu.sg",
  "gov.sg",
  "com.br",
  "org.br",
  "net.br",
  "gov.br",
  "co.in",
  "org.in",
  "net.in",
  "gov.in",
  "ac.in",
  "com.mx",
  "org.mx",
  "gob.mx",
  "co.nz",
  "org.nz",
  "net.nz",
  "govt.nz",
  "co.za",
  "org.za",
  "gov.za",
  "co.il",
  "org.il",
  "ac.il",
  "gov.il",
  "github.io",
  "gitlab.io",
  "vercel.app",
  "netlify.app",
  "pages.dev",
  "fly.dev",
  "workers.dev",
  "run.app",
  "appspot.com",
  "herokuapp.com",
  "railway.app",
  "supabase.co",
  "azurewebsites.net",
  "amazonaws.com",
  "cloudfront.net",
  "onrender.com",
  "web.app",
  "firebaseapp.com",
]);

const BLOCKED_GOOGLE_SITES = new Set([
  "google.com",
  "gmail.com",
  "youtube.com",
  "youtu.be",
  "googleusercontent.com",
  "gstatic.com",
  "googleapis.com",
  "googlemail.com",
  "googlevideo.com",
  "googleadservices.com",
  "googlesyndication.com",
  "googletagmanager.com",
  "doubleclick.net",
  "withgoogle.com",
  "google.cn",
  "google.de",
  "google.fr",
  "google.ca",
  "google.ru",
  "google.it",
  "google.es",
  "google.nl",
  "google.pl",
  "google.se",
  "google.ch",
  "google.be",
  "google.at",
  "google.dk",
  "google.no",
  "google.fi",
  "google.ie",
  "google.pt",
]);

const EMAIL_SITES = new Set([
  "outlook.com",
  "live.com",
  "office.com",
  "office365.com",
  "icloud.com",
  "yahoo.com",
  "yahoo.co.jp",
  "proton.me",
  "protonmail.com",
  "fastmail.com",
  "qq.com",
  "163.com",
  "126.com",
  "sina.com",
  "sina.com.cn",
  "foxmail.com",
]);

const SSO_SITES = new Set([
  "microsoftonline.com",
  "1password.com",
  "1password.eu",
  "1password.ca",
  "bitwarden.com",
  "bitwarden.eu",
  "dashlane.com",
  "lastpass.com",
  "okta.com",
  "auth0.com",
  "duosecurity.com",
]);

const BANKING_SITES = new Set([
  "paypal.com",
  "stripe.com",
  "chase.com",
  "bankofamerica.com",
  "wellsfargo.com",
  "citibank.com",
  "citi.com",
  "capitalone.com",
  "americanexpress.com",
  "alipay.com",
  "icbc.com.cn",
  "ccb.com",
  "cmbchina.com",
  "boc.cn",
  "abchina.com",
  "abchina.com.cn",
]);

const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const GOOGLE_CCTLD_RE = /^google\.(?:co|com)\.[a-z]{2,3}$/;

/**
 * Normalizes a cookie host (`host_key` / `host`) into a registrable site (eTLD+1).
 * Returns `null` for empty strings, localhost, `.local` hosts, IP addresses, or bare public suffixes.
 */
export function registrableSite(rawHost: string): string | null {
  if (typeof rawHost !== "string") {
    return null;
  }
  const normalized = rawHost
    .trim()
    .toLowerCase()
    .replace(/^\.+|\.+$/g, "");
  if (normalized.length === 0 || normalized.length > 255) {
    return null;
  }
  if (
    normalized.includes(":") ||
    normalized.includes("[") ||
    normalized.includes("]") ||
    normalized.includes("/") ||
    normalized.includes("\\") ||
    normalized.includes("..") ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u0020\u007f]/.test(normalized)
  ) {
    return null;
  }
  if (
    normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    normalized.endsWith(".local") ||
    normalized.endsWith(".internal") ||
    normalized.endsWith(".lan") ||
    normalized.endsWith(".home.arpa")
  ) {
    return null;
  }
  if (IPV4_RE.test(normalized)) {
    return null;
  }

  const labels = normalized.split(".");
  if (labels.length < 2) {
    return null;
  }
  const tld = labels[labels.length - 1]!;
  if (/^\d+$/.test(tld)) {
    return null;
  }
  for (const label of labels) {
    if (!LABEL_RE.test(label)) {
      return null;
    }
  }

  const lastTwo = `${labels[labels.length - 2]}.${tld}`;
  if (DOUBLE_SEGMENT_PUBLIC_SUFFIXES.has(lastTwo)) {
    if (labels.length < 3) {
      return null;
    }
    return `${labels[labels.length - 3]}.${lastTwo}`;
  }
  return lastTwo;
}

export function isBlockedGoogleSite(site: string): boolean {
  const normalized =
    registrableSite(site) ??
    site
      .trim()
      .toLowerCase()
      .replace(/^\.+|\.+$/g, "");
  if (!normalized) {
    return false;
  }
  return BLOCKED_GOOGLE_SITES.has(normalized) || GOOGLE_CCTLD_RE.test(normalized);
}

export function sensitiveSiteKind(site: string): SidebarCookieSensitiveKind | undefined {
  const normalized =
    registrableSite(site) ??
    site
      .trim()
      .toLowerCase()
      .replace(/^\.+|\.+$/g, "");
  if (!normalized) {
    return undefined;
  }
  if (EMAIL_SITES.has(normalized)) {
    return "email";
  }
  if (SSO_SITES.has(normalized)) {
    return "sso";
  }
  if (BANKING_SITES.has(normalized)) {
    return "banking";
  }
  return undefined;
}

export function isSensitiveSite(site: string): boolean {
  return sensitiveSiteKind(site) !== undefined;
}
