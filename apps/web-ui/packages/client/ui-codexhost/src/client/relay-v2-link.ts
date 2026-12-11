import type { WebRelayKind, WebRelayProtocol } from "@codexhost/shared-contracts";

const RELAY_V2_PIN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const OFFICIAL_RELAY_V2_HOSTS = new Set(["ws.chost.dev"]);

/** Check whether a Relay v2 host or URL belongs to the official relay. */
export function isOfficialRelayV2Host(hostOrUrl: string): boolean {
  const trimmed = hostOrUrl.trim().toLowerCase();
  if (!trimmed) return false;
  if (OFFICIAL_RELAY_V2_HOSTS.has(trimmed)) return true;
  try {
    return OFFICIAL_RELAY_V2_HOSTS.has(new URL(trimmed).host.toLowerCase());
  } catch {
    return false;
  }
}

function parseRelayV2Url(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 1024) return null;
  try {
    const parsed = new URL(trimmed);
    const validProtocol =
      parsed.protocol === "https:" ||
      parsed.protocol === "http:" ||
      parsed.protocol === "wss:" ||
      parsed.protocol === "ws:";
    if (!validProtocol || parsed.hostname.length === 0 || parsed.username || parsed.password) {
      return null;
    }
    return trimmed;
  } catch {
    return null;
  }
}

export interface WebRelaySetSettings {
  protocol?: WebRelayProtocol;
  kind?: WebRelayKind;
  host?: string;
  name?: string;
  invite?: string;
  relayUrl?: string;
  accessKey?: string;
  pin?: string;
}

export function compactRelaySettings(settings?: WebRelaySetSettings): Record<string, unknown> {
  if (!settings) return {};
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(settings)) {
    if (value !== undefined) clean[key] = value;
  }
  return clean;
}

export interface ParsedRelayV2Link {
  relayUrl: string;
  accessKey?: string;
  pin?: string;
  parsedFromFragment: boolean;
}

/**
 * Parse either a plain Relay v2 URL (`https://host[:port][/prefix]`) or the full
 * pairing link printed by `codexhost-relay-v2 link` (`https://...#accessKey=...[&pin=...]`).
 */
export function parseRelayV2Input(raw: string): ParsedRelayV2Link | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const hashIndex = trimmed.indexOf("#");
  const basePart = (hashIndex >= 0 ? trimmed.slice(0, hashIndex) : trimmed).trim();
  const fragmentPart = hashIndex >= 0 ? trimmed.slice(hashIndex + 1).trim() : "";

  const validUrl = parseRelayV2Url(basePart);
  if (validUrl === null) return null;

  let accessKey: string | undefined;
  let pin: string | undefined;
  let parsedFromFragment = false;

  if (fragmentPart.length > 0) {
    const params = new URLSearchParams(fragmentPart);
    const rawKey = (params.get("accessKey") ?? params.get("key") ?? "").trim();
    const rawPin = (params.get("pin") ?? "").trim();
    if (rawKey.length > 0) {
      accessKey = rawKey;
      parsedFromFragment = true;
    }
    if (rawPin.length > 0 && RELAY_V2_PIN_PATTERN.test(rawPin)) {
      pin = rawPin;
      parsedFromFragment = true;
    }
  }

  return {
    relayUrl: validUrl.replace(/\/+$/, ""),
    ...(accessKey !== undefined ? { accessKey } : {}),
    ...(pin !== undefined ? { pin } : {}),
    parsedFromFragment,
  };
}

/** Check whether a Relay v2 URL points at an IP literal (which may use a self-signed certificate pin). */
export function isIpLiteralUrl(rawUrl: string): boolean {
  try {
    const { hostname } = new URL(rawUrl);
    if (hostname.startsWith("[") && hostname.endsWith("]")) return true;
    return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname);
  } catch {
    return false;
  }
}

/**
 * Build the browser-openable Relay v2 remote access link (`#v=2&relay=...&host=...&key=...[&pin=...]`).
 * Handles both a base entry URL and a URL that already carries `#v=2&...` parameters without `key`.
 */
export function buildRelayV2AccessLink(options: {
  entryUrl: string;
  relayUrl?: string | undefined;
  hostId?: string | undefined;
  secret: string;
  pin?: string | undefined;
}): string {
  const { entryUrl, relayUrl, hostId, secret, pin } = options;
  const hashIndex = entryUrl.indexOf("#");
  const baseRaw = hashIndex >= 0 ? entryUrl.slice(0, hashIndex) : entryUrl;
  const existingHash = hashIndex >= 0 ? entryUrl.slice(hashIndex + 1) : "";

  const normalizedBase = baseRaw.endsWith("/") ? baseRaw : `${baseRaw}/`;
  const params = new URLSearchParams(existingHash);
  params.set("v", "2");
  if (!params.get("relay") && relayUrl) params.set("relay", relayUrl);
  if (!params.get("host") && hostId) params.set("host", hostId);
  if (!params.get("key")) params.set("key", secret);
  if (!params.get("pin") && pin) params.set("pin", pin);

  return `${normalizedBase}#${params.toString()}`;
}

/**
 * Compact display form for a Relay v2 link that keeps `#v=2&...` structure readable
 * without exposing the raw secret token on screen.
 */
export function formatRelayV2LinkDisplay(link: string): string {
  try {
    const parsed = new URL(link);
    const params = new URLSearchParams(parsed.hash.replace(/^#/, ""));
    const host = params.get("host") ?? "";
    const relay = params.get("relay") ?? "";
    const relayHost = relay
      ? (() => {
          try {
            return new URL(relay).host;
          } catch {
            return relay;
          }
        })()
      : "";
    const shortHost = host.length > 10 ? `${host.slice(0, 10)}…` : host;
    const parts = ["v=2"];
    if (relayHost && !isOfficialRelayV2Host(relayHost)) parts.push(`relay=${relayHost}`);
    if (shortHost) parts.push(`host=${shortHost}`);
    return `${parsed.origin}/#${parts.join("&")}`;
  } catch {
    return link;
  }
}
