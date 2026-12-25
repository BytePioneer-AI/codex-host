import type { WebRelayKind, WebRelayProtocol } from "@codexhost/shared-contracts";

const RELAY_V2_PIN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const OFFICIAL_RELAY_V2_URL = "https://ws.chost.dev";
const OFFICIAL_RELAY_V2_HOSTS = new Set(["ws.chost.dev"]);
const OFFICIAL_RELAY_V2_DIRECTORY_SUFFIX = ".n.chost.dev";
const OFFICIAL_WEB_ENTRY_HOST = "app.chost.dev";
const HOST_ID_PATTERN = /^[a-z2-7]{26}$/;
const CANONICAL_KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const COMPACT_BLOB_PATTERN = /^[A-Za-z0-9_-]{64}$/;
const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const BASE64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const BASE32_DECODE = new Map<string, number>([...BASE32_ALPHABET].map((ch, idx) => [ch, idx]));
const BASE64URL_DECODE = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE64URL_ALPHABET.length; i += 1) {
    table[BASE64URL_ALPHABET.charCodeAt(i)] = i;
  }
  return table;
})();

function encodeBase32HostId(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    value = (value << 8) | bytes[i]!;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(value >>> bits) & 31]!;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31]!;
  return out;
}

function decodeBase32HostId(hostId: string): Uint8Array | null {
  if (!HOST_ID_PATTERN.test(hostId)) return null;
  const out = new Uint8Array(16);
  let bits = 0;
  let value = 0;
  let offset = 0;
  for (let i = 0; i < hostId.length; i += 1) {
    const idx = BASE32_DECODE.get(hostId[i]!);
    if (idx === undefined) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      if (offset >= 16) return null;
      out[offset] = (value >>> bits) & 0xff;
      offset += 1;
    }
  }
  if (offset !== 16 || bits !== 2 || (value & 0x3) !== 0) return null;
  return encodeBase32HostId(out) === hostId ? out : null;
}

function encodeBase64UrlBytes(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? bytes[i + 1]! : 0;
    const b2 = has2 ? bytes[i + 2]! : 0;
    out += BASE64URL_ALPHABET[b0 >>> 2]!;
    out += BASE64URL_ALPHABET[((b0 & 0x03) << 4) | (b1 >>> 4)]!;
    if (has1) out += BASE64URL_ALPHABET[((b1 & 0x0f) << 2) | (b2 >>> 6)]!;
    if (has2) out += BASE64URL_ALPHABET[b2 & 0x3f]!;
  }
  return out;
}

function decodeBase64UrlBytes(str: string): Uint8Array | null {
  if (str.length === 0 || str.length % 4 === 1) return null;
  const out = new Uint8Array(Math.floor((str.length * 3) / 4));
  let offset = 0;
  for (let i = 0; i < str.length; i += 4) {
    const code0 = str.charCodeAt(i);
    const code1 = str.charCodeAt(i + 1);
    const c0 = code0 < 128 ? BASE64URL_DECODE[code0]! : -1;
    const c1 = code1 < 128 ? BASE64URL_DECODE[code1]! : -1;
    const has2 = i + 2 < str.length;
    const has3 = i + 3 < str.length;
    const code2 = has2 ? str.charCodeAt(i + 2) : -1;
    const code3 = has3 ? str.charCodeAt(i + 3) : -1;
    const c2 = has2 ? (code2 < 128 ? BASE64URL_DECODE[code2]! : -1) : -2;
    const c3 = has3 ? (code3 < 128 ? BASE64URL_DECODE[code3]! : -1) : -2;
    if (c0 < 0 || c1 < 0 || c2 === -1 || c3 === -1) return null;
    out[offset++] = (c0 << 2) | (c1 >>> 4);
    if (c2 >= 0) out[offset++] = ((c1 & 0x0f) << 4) | (c2 >>> 2);
    if (c3 >= 0) out[offset++] = ((c2 & 0x03) << 6) | c3;
  }
  return encodeBase64UrlBytes(out) === str ? out : null;
}

function normalizeHttpBaseUrl(rawUrl: string): string | null {
  const valid = parseRelayV2Url(rawUrl);
  if (!valid) return null;
  const parsed = new URL(valid);
  if (parsed.protocol === "wss:") parsed.protocol = "https:";
  else if (parsed.protocol === "ws:") parsed.protocol = "http:";
  parsed.search = "";
  parsed.hash = "";
  const basePath = parsed.pathname.replace(/\/index\.html$/iu, "").replace(/\/+$/u, "");
  return `${parsed.origin}${basePath}`;
}

function defaultRelayUrlFromEntry(entryUrl?: string): string {
  if (!entryUrl) return OFFICIAL_RELAY_V2_URL;
  const normalized = normalizeHttpBaseUrl(entryUrl);
  if (!normalized) return OFFICIAL_RELAY_V2_URL;
  try {
    if (new URL(normalized).hostname.toLowerCase() === OFFICIAL_WEB_ENTRY_HOST) {
      return OFFICIAL_RELAY_V2_URL;
    }
    return normalized;
  } catch {
    return OFFICIAL_RELAY_V2_URL;
  }
}

function normalizeCompactRelayParam(rawRelay: string): string | null {
  const trimmed = rawRelay.trim();
  if (!trimmed) return null;
  const withScheme = /^(?:https?|wss?):\/\//iu.test(trimmed) ? trimmed : `https://${trimmed}`;
  return normalizeHttpBaseUrl(withScheme);
}

function isIpLiteralHostname(hostname: string): boolean {
  const bare =
    hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  if (!bare) return true;
  if (bare.includes(":")) return true;
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(bare);
}

function isOfficialEntryBaseUrl(normalizedEntry: string): boolean {
  try {
    const parsed = new URL(normalizedEntry);
    return (
      parsed.protocol === "https:" &&
      parsed.port === "" &&
      (parsed.pathname === "" || parsed.pathname === "/") &&
      parsed.hostname.toLowerCase() === OFFICIAL_WEB_ENTRY_HOST
    );
  } catch {
    return false;
  }
}

function isPublicOfficialDomainUrl(
  rawUrl: string,
  officialNodeUrls?: readonly string[] | undefined,
): boolean {
  const normalized = normalizeHttpBaseUrl(rawUrl);
  if (!normalized) return false;
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" || parsed.port !== "") return false;
  if (parsed.pathname !== "" && parsed.pathname !== "/") return false;
  const hostname = parsed.hostname.toLowerCase();
  if (
    !hostname ||
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    isIpLiteralHostname(hostname)
  ) {
    return false;
  }
  if (OFFICIAL_RELAY_V2_HOSTS.has(hostname)) return true;
  if (
    hostname.endsWith(OFFICIAL_RELAY_V2_DIRECTORY_SUFFIX) &&
    hostname.length > OFFICIAL_RELAY_V2_DIRECTORY_SUFFIX.length
  ) {
    return true;
  }
  if (officialNodeUrls && officialNodeUrls.length > 0) {
    const targetLower = normalized.toLowerCase();
    for (const candidate of officialNodeUrls) {
      const candidateNormalized = normalizeHttpBaseUrl(candidate);
      if (candidateNormalized && candidateNormalized.toLowerCase() === targetLower) {
        return true;
      }
    }
  }
  return false;
}

/** Check whether a Relay v2 host or URL belongs to the official relay. */
export function isOfficialRelayV2Host(
  hostOrUrl: string,
  officialNodeUrls?: readonly string[] | undefined,
): boolean {
  const trimmed = hostOrUrl.trim().toLowerCase();
  if (!trimmed) return false;
  if (OFFICIAL_RELAY_V2_HOSTS.has(trimmed)) return true;
  if (
    !trimmed.includes("://") &&
    !trimmed.includes("/") &&
    trimmed.endsWith(OFFICIAL_RELAY_V2_DIRECTORY_SUFFIX) &&
    trimmed.length > OFFICIAL_RELAY_V2_DIRECTORY_SUFFIX.length
  ) {
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    const host = parsed.host.toLowerCase();
    if (OFFICIAL_RELAY_V2_HOSTS.has(host)) return true;
    const hostname = parsed.hostname.toLowerCase();
    if (
      parsed.port === "" &&
      hostname.endsWith(OFFICIAL_RELAY_V2_DIRECTORY_SUFFIX) &&
      hostname.length > OFFICIAL_RELAY_V2_DIRECTORY_SUFFIX.length
    ) {
      return true;
    }
  } catch {
    // Fall through to officialNodeUrls check.
  }
  if (officialNodeUrls && officialNodeUrls.length > 0) {
    return isOfficialDirectoryDisplayHost(hostOrUrl, officialNodeUrls);
  }
  return false;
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

export interface CompactRelayV2FragmentOptions {
  hostId: string;
  key: string;
  relayUrl?: string | undefined;
  webEntryUrl?: string | undefined;
  pin?: string | undefined;
  name?: string | undefined;
  officialNodeUrls?: readonly string[] | undefined;
}

/**
 * Encode a Relay v2 fragment into compact `2.<64c>[&r=...][&p=...][&n=...]` form (without `#`).
 * Returns `null` when `hostId` or `key` is non-canonical.
 */
export function encodeCompactRelayV2Fragment(
  options: CompactRelayV2FragmentOptions,
): string | null {
  const hostBytes = decodeBase32HostId(options.hostId);
  const keyBytes = CANONICAL_KEY_PATTERN.test(options.key)
    ? decodeBase64UrlBytes(options.key)
    : null;
  if (!hostBytes || !keyBytes || keyBytes.byteLength !== 32) return null;

  const combined = new Uint8Array(48);
  combined.set(hostBytes, 0);
  combined.set(keyBytes, 16);
  const blob = encodeBase64UrlBytes(combined);
  if (!COMPACT_BLOB_PATTERN.test(blob)) return null;

  const verify = decodeBase64UrlBytes(blob);
  if (
    !verify ||
    verify.byteLength !== 48 ||
    encodeBase32HostId(verify.subarray(0, 16)) !== options.hostId ||
    encodeBase64UrlBytes(verify.subarray(16, 48)) !== options.key
  ) {
    return null;
  }

  const cleanPin = options.pin?.trim();
  const parts = [`2.${blob}`];
  if (options.relayUrl) {
    const normalizedRelay = normalizeHttpBaseUrl(options.relayUrl);
    if (!normalizedRelay) return null;
    const normalizedEntry = options.webEntryUrl ? normalizeHttpBaseUrl(options.webEntryUrl) : null;
    const isOfficial =
      !cleanPin && isPublicOfficialDomainUrl(normalizedRelay, options.officialNodeUrls);
    const entryIsOfficial = !normalizedEntry || isOfficialEntryBaseUrl(normalizedEntry);
    const sameAsEntry = normalizedEntry !== null && normalizedRelay === normalizedEntry;
    if (!((isOfficial && entryIsOfficial) || sameAsEntry)) {
      const shortVal = normalizedRelay.startsWith("https://")
        ? normalizedRelay.slice("https://".length)
        : normalizedRelay;
      const encodedRelay = encodeURIComponent(shortVal).replace(/%3A/gi, ":").replace(/%2F/gi, "/");
      parts.push(`r=${encodedRelay}`);
    }
  }
  if (cleanPin) {
    if (!RELAY_V2_PIN_PATTERN.test(cleanPin)) return null;
    parts.push(`p=${encodeURIComponent(cleanPin)}`);
  }
  const cleanName = options.name?.trim();
  if (cleanName) {
    parts.push(`n=${encodeURIComponent(cleanName)}`);
  }
  return parts.join("&");
}

export interface ParsedRelayV2AccessLink {
  entryOrigin: string;
  entryBaseUrl: string;
  relayUrl: string;
  relayHost: string;
  hostId: string;
  key?: string | undefined;
  pin?: string | undefined;
  name?: string | undefined;
  compact: boolean;
}

/**
 * Decode a compact `2.<64c>[&r=...][&p=...][&n=...]` fragment (with or without leading `#`).
 */
export function decodeCompactRelayV2Fragment(
  rawFragment: string,
  options: { entryUrl?: string | undefined } = {},
): Omit<ParsedRelayV2AccessLink, "entryOrigin" | "entryBaseUrl"> | null {
  const fragment = rawFragment.trim().replace(/^#/, "");
  if (!fragment.startsWith("2.")) return null;

  const ampIndex = fragment.indexOf("&");
  const blob = ampIndex >= 0 ? fragment.slice(2, ampIndex) : fragment.slice(2);
  const rest = ampIndex >= 0 ? fragment.slice(ampIndex + 1) : "";
  if (!COMPACT_BLOB_PATTERN.test(blob)) return null;

  const bytes = decodeBase64UrlBytes(blob);
  if (!bytes || bytes.byteLength !== 48) return null;
  const hostId = encodeBase32HostId(bytes.subarray(0, 16));
  const key = encodeBase64UrlBytes(bytes.subarray(16, 48));
  if (!HOST_ID_PATTERN.test(hostId) || !CANONICAL_KEY_PATTERN.test(key)) return null;

  const params = rest ? new URLSearchParams(rest) : new URLSearchParams();
  const rawRelay = (params.get("r") ?? params.get("relay") ?? "").trim();
  const rawPin = (params.get("p") ?? params.get("pin") ?? "").trim();
  const rawName = (params.get("n") ?? params.get("name") ?? "").trim();

  const relayUrl = rawRelay
    ? normalizeCompactRelayParam(rawRelay)
    : defaultRelayUrlFromEntry(options.entryUrl);
  if (!relayUrl) return null;
  if (rawPin && !RELAY_V2_PIN_PATTERN.test(rawPin)) return null;
  let relayHost: string;
  try {
    relayHost = new URL(relayUrl).host;
  } catch {
    return null;
  }
  return {
    relayUrl,
    relayHost,
    hostId,
    key,
    ...(rawPin ? { pin: rawPin } : {}),
    ...(rawName ? { name: rawName } : {}),
    compact: true,
  };
}

/**
 * Parse a Relay v2 access or share link in either compact (`#2.<64c>[&r=...][&p=...][&n=...]`)
 * or legacy (`#v=2&[relay=...]&host=...[&key=...][&pin=...][&name=...]`) format.
 */
export function parseRelayV2AccessLink(raw: string): ParsedRelayV2AccessLink | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (!parsed.hash || parsed.hash.length <= 1) return null;
  const rawFragment = parsed.hash.slice(1);
  const basePath = parsed.pathname.replace(/\/index\.html$/iu, "").replace(/\/+$/u, "");
  const entryBaseUrl = `${parsed.origin}${basePath}`;

  if (rawFragment.startsWith("2.")) {
    const decoded = decodeCompactRelayV2Fragment(rawFragment, { entryUrl: entryBaseUrl });
    if (!decoded) return null;
    return {
      entryOrigin: parsed.origin,
      entryBaseUrl,
      ...decoded,
    };
  }

  const params = new URLSearchParams(rawFragment);
  if (params.get("v") !== "2") return null;
  const hostId = (params.get("host") ?? "").trim();
  if (!hostId) return null;
  const rawRelay = (params.get("relay") ?? "").trim();
  const relayUrl = rawRelay
    ? normalizeHttpBaseUrl(rawRelay)
    : defaultRelayUrlFromEntry(entryBaseUrl);
  if (!relayUrl) return null;
  let relayHost: string;
  try {
    relayHost = new URL(relayUrl).host;
  } catch {
    return null;
  }
  const key = (params.get("key") ?? params.get("token") ?? "").trim() || undefined;
  const pin = (params.get("pin") ?? "").trim() || undefined;
  const name = (params.get("name") ?? "").trim() || undefined;
  return {
    entryOrigin: parsed.origin,
    entryBaseUrl,
    relayUrl,
    relayHost,
    hostId,
    ...(key !== undefined ? { key } : {}),
    ...(pin !== undefined ? { pin } : {}),
    ...(name !== undefined ? { name } : {}),
    compact: false,
  };
}

/**
 * Build the browser-openable Relay v2 remote access link.
 * Emits compact `#2.<64c>` for official Relay v2 (omitting `ws.chost.dev` completely) and when
 * `compact: true` is passed for self-hosted relays, falling back cleanly to `#v=2&...` for
 * non-canonical keys or legacy self-hosted servers.
 */
export function buildRelayV2AccessLink(options: {
  entryUrl: string;
  relayUrl?: string | undefined;
  hostId?: string | undefined;
  secret: string;
  pin?: string | undefined;
  name?: string | undefined;
  compact?: boolean | undefined;
  officialNodeUrls?: readonly string[] | undefined;
}): string {
  const { entryUrl, relayUrl, hostId, secret, pin, name, compact, officialNodeUrls } = options;
  const hashIndex = entryUrl.indexOf("#");
  const baseRaw = hashIndex >= 0 ? entryUrl.slice(0, hashIndex) : entryUrl;
  const existingHash = hashIndex >= 0 ? entryUrl.slice(hashIndex + 1) : "";
  const normalizedBase = baseRaw.endsWith("/") ? baseRaw : `${baseRaw}/`;

  const existingParsed = parseRelayV2AccessLink(entryUrl);
  const existingParams = new URLSearchParams(existingHash.startsWith("2.") ? "" : existingHash);
  const resolvedRelayUrl =
    existingParsed?.relayUrl ?? existingParams.get("relay")?.trim() ?? relayUrl?.trim();
  const resolvedHostId =
    existingParsed?.hostId ?? existingParams.get("host")?.trim() ?? hostId?.trim();
  const resolvedKey = existingParsed?.key ?? existingParams.get("key")?.trim() ?? secret;
  const resolvedPin = existingParsed?.pin ?? existingParams.get("pin")?.trim() ?? pin?.trim();
  const resolvedName = existingParsed?.name ?? existingParams.get("name")?.trim() ?? name?.trim();

  const entryIsOfficial = isOfficialEntryBaseUrl(normalizeHttpBaseUrl(normalizedBase) ?? "");
  const useCompact =
    compact ??
    (resolvedRelayUrl !== undefined &&
      ((!resolvedPin && isPublicOfficialDomainUrl(resolvedRelayUrl, officialNodeUrls)) ||
        entryIsOfficial));
  if (useCompact && resolvedHostId && resolvedKey) {
    const compactFragment = encodeCompactRelayV2Fragment({
      webEntryUrl: baseRaw,
      relayUrl: resolvedRelayUrl,
      hostId: resolvedHostId,
      key: resolvedKey,
      pin: resolvedPin,
      name: resolvedName,
      officialNodeUrls,
    });
    if (compactFragment !== null) {
      return `${normalizedBase}#${compactFragment}`;
    }
  }

  const params = new URLSearchParams(existingHash.startsWith("2.") ? "" : existingHash);
  params.set("v", "2");
  if (!params.get("relay") && resolvedRelayUrl) params.set("relay", resolvedRelayUrl);
  if (!params.get("host") && resolvedHostId) params.set("host", resolvedHostId);
  if (!params.get("key") && resolvedKey) params.set("key", resolvedKey);
  if (!params.get("pin") && resolvedPin) params.set("pin", resolvedPin);
  if (!params.get("name") && resolvedName) params.set("name", resolvedName);

  return `${normalizedBase}#${params.toString()}`;
}

function normalizeHostForDisplayCheck(
  hostOrUrl: string,
): { host: string; hostname: string } | null {
  const trimmed = hostOrUrl.trim().toLowerCase();
  if (!trimmed) return null;
  try {
    const parsed = new URL(
      /^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed) ? trimmed : `https://${trimmed}`,
    );
    return { host: parsed.host.toLowerCase(), hostname: parsed.hostname.toLowerCase() };
  } catch {
    return { host: trimmed, hostname: trimmed };
  }
}

function isOfficialDirectoryDisplayHost(
  relayHost: string,
  officialNodeUrls?: readonly string[] | undefined,
): boolean {
  if (isOfficialRelayV2Host(relayHost)) return true;
  const target = normalizeHostForDisplayCheck(relayHost);
  if (!target) return false;
  if (officialNodeUrls && officialNodeUrls.length > 0) {
    for (const rawUrl of officialNodeUrls) {
      const candidate = normalizeHostForDisplayCheck(rawUrl);
      if (candidate && candidate.host === target.host) {
        return true;
      }
    }
    return false;
  }
  return target.hostname.endsWith(OFFICIAL_RELAY_V2_DIRECTORY_SUFFIX);
}

/**
 * Compact display form for a Relay v2 link that stays readable without exposing the raw secret
 * token or internal official relay hostname on screen. Supports both `#2.<64c>` and `#v=2&...`.
 */
export function formatRelayV2LinkDisplay(
  link: string,
  options?: { readonly officialNodeUrls?: readonly string[] | undefined },
): string {
  const parsedV2 = parseRelayV2AccessLink(link);
  if (parsedV2) {
    const shortHost =
      parsedV2.hostId.length > 10 ? `${parsedV2.hostId.slice(0, 10)}…` : parsedV2.hostId;
    const parts = ["v=2"];
    if (
      parsedV2.relayHost &&
      !isOfficialDirectoryDisplayHost(parsedV2.relayHost, options?.officialNodeUrls)
    ) {
      parts.push(`relay=${parsedV2.relayHost}`);
    }
    if (shortHost) parts.push(`host=${shortHost}`);
    return `${parsedV2.entryBaseUrl}/#${parts.join("&")}`;
  }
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
    if (relayHost && !isOfficialDirectoryDisplayHost(relayHost, options?.officialNodeUrls)) {
      parts.push(`relay=${relayHost}`);
    }
    if (shortHost) parts.push(`host=${shortHost}`);
    return `${parsed.origin}/#${parts.join("&")}`;
  } catch {
    return link;
  }
}
