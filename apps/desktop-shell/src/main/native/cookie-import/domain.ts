import { getDomain } from "tldts";

import type {
  SidebarCookieSensitiveKind,
  SidebarCookieSiteSummary,
} from "../../../shared/contracts.js";

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const LOCAL_SUFFIX = /(?:^|\.)(?:localhost|local|internal|lan|home\.arpa)$/;

function normalizeHost(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const host = raw
    .trim()
    .toLowerCase()
    .replace(/^\.+|\.+$/g, "");
  if (host.length > 255 || LOCAL_SUFFIX.test(host) || /\.\d+$/.test(host)) return null;
  const labels = host.split(".");
  return labels.length >= 2 && labels.every((label) => LABEL.test(label)) ? host : null;
}

// Keep private tenants separate for selection, extraction and removal.
export function registrableSite(rawHost: string): string | null {
  const host = normalizeHost(rawHost);
  return host && getDomain(host, { allowPrivateDomains: true });
}

// Protection applies to the provider even when a tenant has a private PSL entry.
function providerDomain(raw: string): string | null {
  const host = normalizeHost(raw);
  return host && getDomain(host, { allowPrivateDomains: false });
}

const GOOGLE_SERVICE =
  /^(?:google(?:adservices|apis|mail|syndication|tagmanager|usercontent|video)|gmail|gstatic|withgoogle|youtube|youtube-nocookie)\.com$/;

export function isBlockedGoogleSite(site: string): boolean {
  const domain = providerDomain(site);
  if (!domain) return false;
  const suffix = domain.slice(domain.indexOf(".") + 1);
  return (
    (domain.startsWith("google.") && (suffix === "com" || /(?:^|\.)[a-z]{2}$/.test(suffix))) ||
    domain.endsWith(".google") ||
    GOOGLE_SERVICE.test(domain) ||
    domain === "youtu.be" ||
    domain === "doubleclick.net"
  );
}

export function importTargets(sites: readonly string[]): Set<string> {
  const allowed = new Set<string>();
  for (const raw of sites) {
    const site = registrableSite(raw);
    if (site && !isBlockedGoogleSite(site)) allowed.add(site);
  }
  return allowed;
}

// Match whole provider labels, never substrings in a subdomain or lookalike brand.
const ACCOUNT_RULES: readonly [SidebarCookieSensitiveKind, RegExp][] = [
  ["sso", /^(?:1password|bitwarden|dashlane|keepersecurity|lastpass|nordpass)$/],
  ["sso", /^(?:auth0|duosecurity|microsoftonline|okta|okta-emea|onelogin|pingidentity)$/],
  ["email", /^(?:hotmail|icloud|live|office(?:365)?|outlook|yahoo)$/],
  ["email", /^(?:fastmail|proton(?:mail)?|tuta|tutanota|zoho)$/],
  ["email", /^(?:126|163|189|foxmail|qq|sina|yeah)$/],
  ["banking", /^(?:alipay|payoneer|paypal|stripe|venmo|wise|wepay)$/],
  ["banking", /^(?:americanexpress|bankofamerica|capitalone|chase|citi(?:bank)?|hsbc|wellsfargo)$/],
  ["banking", /^(?:abchina|bankcomm|boc|ccb|cmbchina|icbc|psbc|spdb)$/],
];

export function sensitiveSiteKind(site: string): SidebarCookieSensitiveKind | undefined {
  const domain = providerDomain(site);
  if (!domain) return undefined;
  const brand = domain.slice(0, domain.indexOf("."));
  return ACCOUNT_RULES.find(([, pattern]) => pattern.test(brand))?.[0];
}

export function isSensitiveSite(site: string): boolean {
  return sensitiveSiteKind(site) !== undefined;
}

const RECENT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

export function siteGroup(
  site: string,
  activity: { lastUsedAt: number; hasRecentHttpOnly: boolean },
  nowMs: number,
): Pick<SidebarCookieSiteSummary, "group" | "sensitiveKind"> {
  const sensitiveKind = sensitiveSiteKind(site);
  if (sensitiveKind) return { group: "sensitive", sensitiveKind };
  const recent =
    activity.hasRecentHttpOnly &&
    activity.lastUsedAt > 0 &&
    nowMs - activity.lastUsedAt <= RECENT_WINDOW_MS;
  return { group: recent ? "recent" : "older" };
}
