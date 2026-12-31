import { createHash, timingSafeEqual, X509Certificate } from "node:crypto";
import { globalAgent as httpGlobalAgent, request as httpRequest } from "node:http";
import { globalAgent as httpsGlobalAgent, request as httpsRequest } from "node:https";
import { connect as netConnect, isIP } from "node:net";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import type { ClientOptions } from "ws";
import {
  webRelayPinSchema,
  webRelaySelfUpdateResultSchema,
  webRelayUrlSchema,
  type WebRelaySelfUpdateResult,
} from "@codexhost/shared-contracts";
import { RpcError } from "../transport.ts";

export type RelayV2TransportMode = "direct" | "proxy";

function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

function matchesNoProxy(parsed: URL, noProxyRaw: string): boolean {
  if (!noProxyRaw.trim()) return false;
  const host = stripIpv6Brackets(parsed.hostname.toLowerCase());
  const isSecure = parsed.protocol === "https:" || parsed.protocol === "wss:";
  const port = parsed.port || (isSecure ? "443" : "80");
  const hostIsIp = isIP(host) !== 0;

  for (const rawEntry of noProxyRaw.split(",")) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === "*") return true;

    let patternHost = entry;
    let patternPort: string | undefined;
    if (entry.startsWith("[")) {
      const match = /^\[([^\]]+)\](?::(\d+))?$/u.exec(entry);
      if (!match) continue;
      patternHost = match[1]!;
      patternPort = match[2];
    } else {
      const colonIdx = entry.lastIndexOf(":");
      if (colonIdx > 0 && entry.indexOf(":") === colonIdx) {
        const candidatePort = entry.slice(colonIdx + 1);
        if (/^\d+$/u.test(candidatePort)) {
          patternHost = entry.slice(0, colonIdx);
          patternPort = candidatePort;
        }
      }
    }

    if (patternPort !== undefined && patternPort !== port) continue;
    const barePattern = patternHost.replace(/^\.+/u, "");
    if (!barePattern) continue;
    if (host === barePattern) return true;
    if (!hostIsIp && isIP(barePattern) === 0 && host.endsWith(`.${barePattern}`)) {
      return true;
    }
  }
  return false;
}

/**
 * Returns `true` only when Node's built-in env proxy mode (`NODE_USE_ENV_PROXY=1`) is enabled,
 * a non-empty proxy URL is configured for the target scheme, and the target host is not excluded
 * by `no_proxy`/`NO_PROXY`. Never mutates `process.env`.
 */
export function isEnvProxyActiveForUrl(
  rawUrl: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  if (env.NODE_USE_ENV_PROXY !== "1") return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }

  let proxyUrl: string | undefined;
  if (parsed.protocol === "https:" || parsed.protocol === "wss:") {
    proxyUrl = env.https_proxy || env.HTTPS_PROXY;
  } else if (parsed.protocol === "http:" || parsed.protocol === "ws:") {
    proxyUrl = env.http_proxy || env.HTTP_PROXY;
  } else {
    return false;
  }
  if (!proxyUrl || proxyUrl.trim().length === 0) return false;

  const noProxy = env.no_proxy || env.NO_PROXY || "";
  if (matchesNoProxy(parsed, noProxy)) return false;
  return true;
}

/**
 * Direct socket options that bypass Node's env proxy agent without mutating `process.env`,
 * preserving full default TLS certificate verification (`rejectUnauthorized: true`).
 */
export function createDirectConnectionOptions(parsed: URL): {
  agent: false;
  createConnection: () => ReturnType<typeof tlsConnect> | ReturnType<typeof netConnect>;
} {
  const bareHost = stripIpv6Brackets(parsed.hostname);
  const isSecure = parsed.protocol === "https:" || parsed.protocol === "wss:";
  const port = Number(parsed.port || (isSecure ? "443" : "80"));
  return {
    agent: false,
    createConnection: isSecure
      ? () =>
          tlsConnect({
            host: bareHost,
            port,
            servername: isIP(bareHost) === 0 ? bareHost : undefined,
            ALPNProtocols: ["http/1.1"],
          })
      : () => netConnect({ host: bareHost, port }),
  };
}

export const OFFICIAL_RELAY_V2_URL = "https://ws.chost.dev";
export const OFFICIAL_RELAY_V2_WEB_ENTRY_URL = "https://app.chost.dev";
const OFFICIAL_RELAY_V2_ENTRY_HOST = "app.chost.dev";
const OFFICIAL_RELAY_V2_DIRECTORY_SUFFIX = ".n.chost.dev";

const HOST_ID_PATTERN = /^[a-z2-7]{26}$/;
const CANONICAL_KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const COMPACT_BLOB_PATTERN = /^[A-Za-z0-9_-]{64}$/;
const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const BASE32_DECODE = new Map<string, number>([...BASE32_ALPHABET].map((ch, idx) => [ch, idx]));

function encodeBase32HostId(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(value >>> bits) & 31];
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function decodeBase32HostId(hostId: string): Buffer | undefined {
  if (!HOST_ID_PATTERN.test(hostId)) return undefined;
  const out = Buffer.alloc(16);
  let bits = 0;
  let value = 0;
  let offset = 0;
  for (let i = 0; i < hostId.length; i += 1) {
    const idx = BASE32_DECODE.get(hostId[i]!);
    if (idx === undefined) return undefined;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      if (offset >= 16) return undefined;
      out[offset] = (value >>> bits) & 0xff;
      offset += 1;
    }
  }
  if (offset !== 16 || bits !== 2 || (value & 0x3) !== 0) return undefined;
  return encodeBase32HostId(out) === hostId ? out : undefined;
}

function decodeCanonicalBase64UrlKey(key: string): Buffer | undefined {
  if (!CANONICAL_KEY_PATTERN.test(key)) return undefined;
  const bytes = Buffer.from(key, "base64url");
  if (bytes.length !== 32) return undefined;
  return bytes.toString("base64url") === key ? bytes : undefined;
}

function toHttpRelayUrl(raw: string): string {
  const normalized = normalizeRelayV2BaseUrl(raw);
  return normalized.replace(/^wss:/iu, "https:").replace(/^ws:/iu, "http:");
}

function isOfficialEntryUrl(rawEntryUrl: string): boolean {
  try {
    return toHttpRelayUrl(rawEntryUrl).toLowerCase() === OFFICIAL_RELAY_V2_WEB_ENTRY_URL;
  } catch {
    return false;
  }
}

function isPublicOfficialDomainUrl(
  rawRelayUrl: string,
  officialNodeUrls?: readonly string[] | undefined,
): boolean {
  let normalized: string;
  try {
    normalized = toHttpRelayUrl(rawRelayUrl);
  } catch {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" || parsed.port !== "") return false;
  if (parsed.pathname !== "" && parsed.pathname !== "/") return false;
  const hostname = stripIpv6Brackets(parsed.hostname.toLowerCase());
  if (
    !hostname ||
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    isIP(hostname) !== 0
  ) {
    return false;
  }
  if (hostname === "ws.chost.dev") return true;
  if (
    hostname.endsWith(OFFICIAL_RELAY_V2_DIRECTORY_SUFFIX) &&
    hostname.length > OFFICIAL_RELAY_V2_DIRECTORY_SUFFIX.length
  ) {
    return true;
  }
  if (officialNodeUrls && officialNodeUrls.length > 0) {
    const normalizedLower = normalized.toLowerCase();
    for (const candidate of officialNodeUrls) {
      try {
        if (toHttpRelayUrl(candidate).toLowerCase() === normalizedLower) {
          return true;
        }
      } catch {
        // Ignore invalid catalog entry.
      }
    }
  }
  return false;
}

function encodeShortRelayParam(relayUrl: string): string {
  const httpRelay = toHttpRelayUrl(relayUrl);
  const shortVal = httpRelay.startsWith("https://")
    ? httpRelay.slice("https://".length)
    : httpRelay;
  return encodeURIComponent(shortVal).replace(/%3A/gi, ":").replace(/%2F/gi, "/");
}

function decodeShortRelayParam(rawRelay: string): string {
  const trimmed = rawRelay.trim();
  const withScheme = /^(?:https?|wss?):\/\//iu.test(trimmed) ? trimmed : `https://${trimmed}`;
  return normalizeRelayV2BaseUrl(withScheme);
}

function defaultRelayUrlForEntry(entryUrl?: string): string {
  if (!entryUrl) return OFFICIAL_RELAY_V2_URL;
  try {
    const parsed = new URL(entryUrl);
    if (parsed.hostname.toLowerCase() === OFFICIAL_RELAY_V2_ENTRY_HOST) {
      return OFFICIAL_RELAY_V2_URL;
    }
    const basePath = parsed.pathname.replace(/\/index\.html$/iu, "").replace(/\/+$/u, "");
    return `${parsed.origin}${basePath}`;
  } catch {
    return OFFICIAL_RELAY_V2_URL;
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
 * Encode a Relay v2 access fragment into the compact `#2.<64c>[&r=...][&p=...][&n=...]` form
 * (returning the fragment string without leading `#`). Returns `undefined` when `hostId` is not
 * canonical 26-char RFC 4648 Base32 or `key` does not round-trip as canonical 32-byte unpadded Base64url.
 */
export function encodeCompactRelayV2Fragment(
  options: CompactRelayV2FragmentOptions,
): string | undefined {
  const hostBytes = decodeBase32HostId(options.hostId);
  const keyBytes = decodeCanonicalBase64UrlKey(options.key);
  if (!hostBytes || !keyBytes) return undefined;

  const blob = Buffer.concat([hostBytes, keyBytes]).toString("base64url");
  if (!COMPACT_BLOB_PATTERN.test(blob)) return undefined;

  // Strict round-trip verification before emitting compact format.
  const verify = Buffer.from(blob, "base64url");
  if (
    verify.length !== 48 ||
    encodeBase32HostId(verify.subarray(0, 16)) !== options.hostId ||
    verify.subarray(16, 48).toString("base64url") !== options.key
  ) {
    return undefined;
  }

  const cleanPin = options.pin?.trim();
  const parts = [`2.${blob}`];
  if (options.relayUrl) {
    const normalizedRelay = toHttpRelayUrl(options.relayUrl);
    const normalizedEntry = options.webEntryUrl ? toHttpRelayUrl(options.webEntryUrl) : undefined;
    const isOfficial =
      !cleanPin && isPublicOfficialDomainUrl(normalizedRelay, options.officialNodeUrls);
    const entryIsOfficial = normalizedEntry ? isOfficialEntryUrl(normalizedEntry) : true;
    const sameAsEntry = normalizedEntry !== undefined && normalizedRelay === normalizedEntry;
    const omitRelay = (isOfficial && entryIsOfficial) || sameAsEntry;
    if (!omitRelay) {
      parts.push(`r=${encodeShortRelayParam(normalizedRelay)}`);
    }
  }
  if (cleanPin) {
    const validatedPin = webRelayPinSchema.parse(cleanPin);
    parts.push(`p=${encodeURIComponent(validatedPin)}`);
  }
  const trimmedName = options.name?.trim();
  if (trimmedName) {
    parts.push(`n=${encodeURIComponent(trimmedName)}`);
  }
  return parts.join("&");
}

export interface DecodedCompactRelayV2Fragment {
  relayUrl: string;
  hostId: string;
  key: string;
  pin?: string | undefined;
  name?: string | undefined;
}

/**
 * Decode a compact Relay v2 fragment (`2.<64c>[&r=...][&p=...][&n=...]`, with or without leading `#`).
 * Returns `undefined` when the input is not a compact `2.` fragment; throws when `2.` payload or params are malformed.
 */
export function decodeCompactRelayV2Fragment(
  rawFragment: string,
  options: { entryUrl?: string | undefined } = {},
): DecodedCompactRelayV2Fragment | undefined {
  const fragment = rawFragment.trim().replace(/^#/, "");
  if (!fragment.startsWith("2.")) return undefined;

  const ampIndex = fragment.indexOf("&");
  const blob = ampIndex >= 0 ? fragment.slice(2, ampIndex) : fragment.slice(2);
  const rest = ampIndex >= 0 ? fragment.slice(ampIndex + 1) : "";
  if (!COMPACT_BLOB_PATTERN.test(blob)) {
    throw new Error("Invalid compact Relay v2 fragment payload");
  }
  const bytes = Buffer.from(blob, "base64url");
  if (bytes.length !== 48 || bytes.toString("base64url") !== blob) {
    throw new Error("Invalid compact Relay v2 fragment payload");
  }
  const hostId = encodeBase32HostId(bytes.subarray(0, 16));
  const key = bytes.subarray(16, 48).toString("base64url");
  if (!HOST_ID_PATTERN.test(hostId) || !CANONICAL_KEY_PATTERN.test(key)) {
    throw new Error("Invalid compact Relay v2 fragment payload");
  }

  const params = rest ? new URLSearchParams(rest) : new URLSearchParams();
  const rawRelay = (params.get("r") ?? params.get("relay") ?? "").trim();
  const rawPin = (params.get("p") ?? params.get("pin") ?? "").trim();
  const rawName = (params.get("n") ?? params.get("name") ?? "").trim();

  const relayUrl = rawRelay
    ? decodeShortRelayParam(rawRelay)
    : defaultRelayUrlForEntry(options.entryUrl);
  const pin = rawPin ? webRelayPinSchema.parse(rawPin) : undefined;
  return {
    relayUrl,
    hostId,
    key,
    ...(pin !== undefined ? { pin } : {}),
    ...(rawName ? { name: rawName } : {}),
  };
}

export function normalizeRelayV2BaseUrl(raw: string): string {
  const validated = webRelayUrlSchema.parse(raw);
  const url = new URL(validated);
  url.hash = "";
  url.search = "";
  const pathname = url.pathname.replace(/\/+$/u, "");
  return `${url.origin}${pathname}`;
}

export function buildRelayV2WsUrl(baseUrl: string, suffixPath: string): string {
  const normalized = normalizeRelayV2BaseUrl(baseUrl);
  const url = new URL(normalized);
  if (url.protocol === "https:") url.protocol = "wss:";
  else if (url.protocol === "http:") url.protocol = "ws:";
  const basePath = url.pathname.replace(/\/+$/u, "");
  const suffix = suffixPath.startsWith("/") ? suffixPath : `/${suffixPath}`;
  url.pathname = `${basePath}${suffix}`;
  url.search = "";
  url.hash = "";
  return url.href;
}

export interface ParsedRelayV2SetupLink {
  relayUrl: string;
  accessKey?: string | undefined;
  pin?: string | undefined;
}

/**
 * Parse a self-hosted Relay v2 setup URL or `codexhost-relay-v2 link` output:
 * `https://relay.example.com[:port][/prefix]#accessKey=chrv2_...[&pin=<spki-sha256>]`
 */
export function parseRelayV2SetupLink(raw: string): ParsedRelayV2SetupLink {
  const trimmed = raw.trim();
  const validated = webRelayUrlSchema.parse(trimmed);
  const parsed = new URL(validated);
  const hashParams = new URLSearchParams(parsed.hash.startsWith("#") ? parsed.hash.slice(1) : "");
  const rawAccessKey = hashParams.get("accessKey")?.trim();
  const rawPin = hashParams.get("pin")?.trim();
  const pin = rawPin ? webRelayPinSchema.parse(rawPin) : undefined;
  const relayUrl = normalizeRelayV2BaseUrl(validated);
  return {
    relayUrl,
    ...(rawAccessKey ? { accessKey: rawAccessKey } : {}),
    ...(pin ? { pin } : {}),
  };
}

export function toNavigableRelayWebEntryUrl(raw: string): string {
  const validated = webRelayUrlSchema.parse(raw);
  const httpRaw = validated.replace(/^wss:/iu, "https:").replace(/^ws:/iu, "http:");
  const url = new URL(httpRaw);
  url.hash = "";
  const pathname = url.pathname.replace(/\/+$/u, "");
  return `${url.origin}${pathname}${url.search}`;
}

export function formatRelayV2AccessUrl(options: {
  webEntryUrl: string;
  relayUrl: string;
  hostId: string;
  key?: string | undefined;
  pin?: string | undefined;
  name?: string | undefined;
  compact?: boolean | undefined;
  officialNodeUrls?: readonly string[] | undefined;
}): string {
  const entry = new URL(toNavigableRelayWebEntryUrl(options.webEntryUrl));
  const basePath = entry.pathname.replace(/\/+$/u, "");
  const search = entry.search;
  const normalizedRelay = normalizeRelayV2BaseUrl(options.relayUrl);
  const hasPin = Boolean(options.pin?.trim());
  const useCompact =
    options.key !== undefined &&
    (options.compact ??
      (!hasPin && isPublicOfficialDomainUrl(normalizedRelay, options.officialNodeUrls)));
  if (useCompact && options.key !== undefined) {
    const compactFragment = encodeCompactRelayV2Fragment({
      webEntryUrl: `${entry.origin}${basePath}`,
      relayUrl: normalizedRelay,
      hostId: options.hostId,
      key: options.key,
      pin: options.pin,
      name: options.name,
      officialNodeUrls: options.officialNodeUrls,
    });
    if (compactFragment !== undefined) {
      return `${entry.origin}${basePath}/${search}#${compactFragment}`;
    }
  }
  const params = new URLSearchParams();
  params.set("v", "2");
  params.set("relay", normalizedRelay);
  params.set("host", options.hostId);
  if (options.key) params.set("key", options.key);
  if (options.pin) params.set("pin", options.pin);
  if (options.name?.trim()) params.set("name", options.name.trim());
  return `${entry.origin}${basePath}/${search}#${params.toString()}`;
}

export interface ParsedRelayV2PeerLink {
  relayUrl: string;
  hostId: string;
  key?: string | undefined;
  pin?: string | undefined;
  name?: string | undefined;
  webEntryOrigin: string;
}

/**
 * Detect and parse a Relay v2 pairing/access URL in either compact (`#2.<64c>[&r=...][&p=...][&n=...]`)
 * or legacy (`#v=2&relay=<url>&host=<hostId>&key=<secret>[&pin=<spki-sha256>][&name=...]`) format.
 * Returns `undefined` when the input is not a Relay v2 link.
 */
export function parseRelayV2PeerLink(raw: string): ParsedRelayV2PeerLink | undefined {
  const parsed = URL.parse(raw.trim());
  if (!parsed || !parsed.hash || parsed.hash.length <= 1) return undefined;
  const rawFragment = parsed.hash.slice(1);
  const entryUrl = `${parsed.origin}${parsed.pathname.replace(/\/index\.html$/iu, "").replace(/\/+$/u, "")}`;

  if (rawFragment.startsWith("2.")) {
    const compact = decodeCompactRelayV2Fragment(rawFragment, { entryUrl });
    if (!compact) return undefined;
    return {
      relayUrl: compact.relayUrl,
      hostId: compact.hostId,
      key: compact.key,
      ...(compact.pin !== undefined ? { pin: compact.pin } : {}),
      ...(compact.name !== undefined ? { name: compact.name } : {}),
      webEntryOrigin: parsed.origin,
    };
  }

  const hashParams = new URLSearchParams(rawFragment);
  if (hashParams.get("v") !== "2") return undefined;

  const rawRelay = hashParams.get("relay")?.trim();
  const hostId = hashParams.get("host")?.trim();
  const rawPin = hashParams.get("pin")?.trim();
  const rawName = hashParams.get("name")?.trim();
  const key = hashParams.get("key") ?? hashParams.get("token") ?? undefined;
  if (!hostId || !HOST_ID_PATTERN.test(hostId)) {
    throw new Error("Invalid Relay v2 peer link");
  }
  const relayUrl = rawRelay ? normalizeRelayV2BaseUrl(rawRelay) : defaultRelayUrlForEntry(entryUrl);
  const pin = rawPin ? webRelayPinSchema.parse(rawPin) : undefined;
  return {
    relayUrl,
    hostId,
    ...(key !== undefined ? { key } : {}),
    ...(pin !== undefined ? { pin } : {}),
    ...(rawName ? { name: rawName } : {}),
    webEntryOrigin: parsed.origin,
  };
}

export const RELAY_V2_PIN_MISMATCH_CODE = "RELAY_V2_PIN_MISMATCH";
export const RELAY_V2_NO_CERT_CODE = "RELAY_V2_NO_CERT";

function createRelayV2CodedError(code: string, message: string): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

export function computeSpkiPin(cert: X509Certificate | Buffer): string {
  const x509 = cert instanceof X509Certificate ? cert : new X509Certificate(cert);
  const spkiDer = x509.publicKey.export({ type: "spki", format: "der" });
  return createHash("sha256").update(spkiDer).digest("base64url");
}

function verifyPeerSpkiPin(actualPin: string, expectedPin: string): boolean {
  const actualBuf = Buffer.from(actualPin, "utf8");
  const expectedBuf = Buffer.from(expectedPin, "utf8");
  return actualBuf.length === expectedBuf.length && timingSafeEqual(actualBuf, expectedBuf);
}

/**
 * Attaches a one-shot `secureConnect` SPKI SHA-256 verifier to a `TLSSocket`.
 * Destroys the socket immediately before application bytes are exchanged on mismatch or missing cert.
 */
export function attachSpkiPinVerifier(socket: TLSSocket, expectedPin: string): void {
  const validatedPin = webRelayPinSchema.parse(expectedPin);
  socket.once("secureConnect", () => {
    try {
      const peerCert = socket.getPeerCertificate(true);
      if (!peerCert?.raw || peerCert.raw.length === 0) {
        socket.destroy(
          createRelayV2CodedError(
            RELAY_V2_NO_CERT_CODE,
            "Relay v2 peer presented no TLS certificate",
          ),
        );
        return;
      }
      const actualPin = computeSpkiPin(peerCert.raw);
      if (!verifyPeerSpkiPin(actualPin, validatedPin)) {
        socket.destroy(
          createRelayV2CodedError(
            RELAY_V2_PIN_MISMATCH_CODE,
            "Relay v2 TLS certificate SPKI pin mismatch",
          ),
        );
      }
    } catch (error) {
      socket.destroy(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

/**
 * Opens a direct TLS socket that disables CA validation and SNI for bare IP literals
 * (`servername: ""`), enforcing leaf-certificate SPKI SHA-256 pinning on `secureConnect`.
 */
export function createPinnedTlsConnection(parsed: URL, pin: string): TLSSocket {
  const expectedPin = webRelayPinSchema.parse(pin);
  const bareHost = stripIpv6Brackets(parsed.hostname);
  const port = Number(parsed.port || "443");
  const socket = tlsConnect({
    host: bareHost,
    port,
    servername: isIP(bareHost) === 0 ? bareHost : "",
    rejectUnauthorized: false,
    ALPNProtocols: ["http/1.1"],
  });
  attachSpkiPinVerifier(socket, expectedPin);
  return socket;
}

/**
 * Build `ws` client options for Relay v2 WebSocket connections, enforcing SPKI SHA-256 certificate
 * pinning before any HTTP upgrade bytes are transmitted when `pin` is specified for `wss://`.
 */
export function createRelayV2WsOptions(
  wsUrl: string,
  options: {
    pin?: string | undefined;
    maxPayload?: number | undefined;
    transport?: RelayV2TransportMode | undefined;
  } = {},
): ClientOptions {
  const parsed = new URL(wsUrl);
  const baseOptions: ClientOptions = {
    perMessageDeflate: false,
    ...(options.maxPayload !== undefined ? { maxPayload: options.maxPayload } : {}),
  };
  if (!options.pin || parsed.protocol !== "wss:") {
    if (options.transport === "direct") {
      return {
        ...baseOptions,
        createConnection: createDirectConnectionOptions(parsed).createConnection,
      };
    }
    if (options.transport === "proxy") {
      return {
        ...baseOptions,
        agent: parsed.protocol === "wss:" ? httpsGlobalAgent : httpGlobalAgent,
      };
    }
    return baseOptions;
  }

  const expectedPin = webRelayPinSchema.parse(options.pin);

  return {
    ...baseOptions,
    rejectUnauthorized: false,
    createConnection: () => createPinnedTlsConnection(parsed, expectedPin),
  };
}

export interface RelayV2ServerInfo {
  protocol?: number | undefined;
  version?: string | undefined;
  features: string[];
  cdnBaseUrl?: string | undefined;
  remoteSelfUpdateSupported?: boolean | undefined;
}

export function buildRelayV2InfoUrl(baseUrl: string): string {
  return buildRelayV2HttpUrl(baseUrl, "/v2/info");
}

export function buildRelayV2AdminSelfUpdateUrl(baseUrl: string): string {
  return buildRelayV2HttpUrl(baseUrl, "/v2/admin/self-update");
}

function buildRelayV2HttpUrl(baseUrl: string, suffixPath: string): string {
  const normalized = normalizeRelayV2BaseUrl(baseUrl);
  const url = new URL(normalized);
  if (url.protocol === "wss:") url.protocol = "https:";
  else if (url.protocol === "ws:") url.protocol = "http:";
  const basePath = url.pathname.replace(/\/+$/u, "");
  const suffix = suffixPath.startsWith("/") ? suffixPath : `/${suffixPath}`;
  url.pathname = `${basePath}${suffix}`;
  url.search = "";
  url.hash = "";
  return url.href;
}

/**
 * Best-effort HTTP(S) query to `<relayUrl>/v2/info`, enforcing SPKI pin verification when `pin`
 * is provided for self-signed TLS servers. Returns `undefined` on any network/parse error.
 */
export function fetchRelayV2Info(
  relayUrl: string,
  options: {
    pin?: string | undefined;
    timeoutMs?: number | undefined;
    transport?: RelayV2TransportMode | undefined;
  } = {},
): Promise<RelayV2ServerInfo | undefined> {
  let parsed: URL;
  try {
    parsed = new URL(buildRelayV2InfoUrl(relayUrl));
  } catch {
    return Promise.resolve(undefined);
  }
  const timeoutMs = options.timeoutMs ?? 4_000;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: RelayV2ServerInfo | undefined): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };

    let expectedPin: string | undefined;
    if (options.pin && parsed.protocol === "https:") {
      try {
        expectedPin = webRelayPinSchema.parse(options.pin);
      } catch {
        finish(undefined);
        return;
      }
    }

    const directOptions =
      !expectedPin && options.transport === "direct"
        ? createDirectConnectionOptions(parsed)
        : undefined;

    const req =
      parsed.protocol === "https:"
        ? httpsRequest(parsed, {
            method: "GET",
            headers: { accept: "application/json" },
            ...(directOptions ?? {}),
            ...(expectedPin
              ? {
                  rejectUnauthorized: false,
                  createConnection: () => createPinnedTlsConnection(parsed, expectedPin),
                }
              : {}),
          })
        : httpRequest(parsed, {
            method: "GET",
            headers: { accept: "application/json" },
            ...(directOptions ?? {}),
          });

    const timer = setTimeout(() => {
      req.destroy();
      finish(undefined);
    }, timeoutMs);
    timer.unref();

    req.on("error", () => finish(undefined));
    req.on("response", (res) => {
      if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
        res.resume();
        finish(undefined);
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      res.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > 64 * 1024) {
          res.destroy();
          finish(undefined);
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => {
        try {
          const parsedJson = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
            string,
            unknown
          >;
          const features = Array.isArray(parsedJson.features)
            ? parsedJson.features.filter((f): f is string => typeof f === "string")
            : [];
          finish({
            protocol: typeof parsedJson.protocol === "number" ? parsedJson.protocol : undefined,
            version: typeof parsedJson.version === "string" ? parsedJson.version : undefined,
            features,
            cdnBaseUrl:
              typeof parsedJson.cdnBaseUrl === "string" ? parsedJson.cdnBaseUrl : undefined,
            ...(typeof parsedJson.remoteSelfUpdateSupported === "boolean"
              ? { remoteSelfUpdateSupported: parsedJson.remoteSelfUpdateSupported }
              : {}),
          });
        } catch {
          finish(undefined);
        }
      });
      res.on("error", () => finish(undefined));
    });
    req.end();
  });
}

/**
 * Triggers an on-demand self-update on a self-hosted Relay v2 server via
 * `POST <relayUrl>/v2/admin/self-update` using the exact same SPKI-pinned HTTPS
 * transport used for `/v2/info` so bare-IP self-signed relays work seamlessly.
 */
export function triggerRelayV2RemoteSelfUpdate(
  relayUrl: string,
  options: {
    accessKey: string;
    pin?: string | undefined;
    timeoutMs?: number | undefined;
    transport?: RelayV2TransportMode | undefined;
  },
): Promise<WebRelaySelfUpdateResult> {
  let parsed: URL;
  try {
    parsed = new URL(buildRelayV2AdminSelfUpdateUrl(relayUrl));
  } catch {
    return Promise.reject(
      new RpcError("relay/self-update-failed", "Invalid self-hosted Relay v2 URL", {}),
    );
  }
  const normalizedHostname = stripIpv6Brackets(parsed.hostname.toLowerCase());
  const isLoopback =
    normalizedHostname === "localhost" ||
    normalizedHostname === "127.0.0.1" ||
    normalizedHostname === "::1";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
    return Promise.reject(
      new RpcError(
        "relay/self-update-failed",
        "Refusing to send relay access key over unencrypted connection; use https:// or wss://",
        {},
      ),
    );
  }
  const timeoutMs = options.timeoutMs ?? 15_000;

  return new Promise((resolve, reject) => {
    let settled = false;
    const finishOk = (value: WebRelaySelfUpdateResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const finishErr = (error: RpcError): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    };

    let expectedPin: string | undefined;
    if (options.pin && parsed.protocol === "https:") {
      try {
        expectedPin = webRelayPinSchema.parse(options.pin);
      } catch {
        finishErr(
          new RpcError("relay/self-update-failed", "Invalid Relay v2 TLS certificate pin", {}),
        );
        return;
      }
    }

    const directOptions =
      !expectedPin && options.transport === "direct"
        ? createDirectConnectionOptions(parsed)
        : undefined;
    const headers = {
      accept: "application/json",
      authorization: `Bearer ${options.accessKey}`,
    };

    const req =
      parsed.protocol === "https:"
        ? httpsRequest(parsed, {
            method: "POST",
            headers,
            ...(directOptions ?? {}),
            ...(expectedPin
              ? {
                  rejectUnauthorized: false,
                  createConnection: () => createPinnedTlsConnection(parsed, expectedPin),
                }
              : {}),
          })
        : httpRequest(parsed, {
            method: "POST",
            headers,
            ...(directOptions ?? {}),
          });

    const timer = setTimeout(() => {
      req.destroy();
      finishErr(
        new RpcError("relay/self-update-timeout", "Timed out waiting for self-hosted relay", {}),
      );
    }, timeoutMs);
    timer.unref();

    req.on("error", (error) => {
      finishErr(
        new RpcError(
          "relay/self-update-failed",
          error instanceof Error ? error.message : String(error),
          {},
        ),
      );
    });
    req.on("response", (res) => {
      const status = res.statusCode ?? 0;
      const chunks: Buffer[] = [];
      let total = 0;
      res.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > 64 * 1024) {
          res.destroy();
          finishErr(
            new RpcError("relay/self-update-failed", "Relay self-update response too large", {}),
          );
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => {
        const rawText = Buffer.concat(chunks).toString("utf8");
        let parsedJson: unknown;
        try {
          parsedJson = rawText ? JSON.parse(rawText) : undefined;
        } catch {
          parsedJson = undefined;
        }
        const serverError =
          parsedJson &&
          typeof parsedJson === "object" &&
          !Array.isArray(parsedJson) &&
          typeof (parsedJson as { error?: unknown }).error === "string"
            ? (parsedJson as { error: string }).error
            : undefined;

        if (status === 401) {
          finishErr(
            new RpcError("relay/unauthorized", serverError ?? "Relay access key rejected", {}),
          );
          return;
        }
        if (status === 404) {
          finishErr(
            new RpcError(
              "relay/self-update-unsupported",
              serverError ?? "This relay does not support 1-click remote updates",
              {},
            ),
          );
          return;
        }
        if (status === 409) {
          finishErr(
            new RpcError(
              "relay/self-update-in-progress",
              serverError ?? "Update already in progress",
              {},
            ),
          );
          return;
        }
        if (status < 200 || status >= 300) {
          finishErr(
            new RpcError(
              "relay/self-update-failed",
              serverError ?? `Relay self-update failed (HTTP ${String(status)})`,
              { httpStatus: status },
            ),
          );
          return;
        }
        const validated = webRelaySelfUpdateResultSchema.safeParse(parsedJson);
        if (!validated.success) {
          finishErr(
            new RpcError("relay/self-update-failed", "Invalid self-update response from relay", {}),
          );
          return;
        }
        finishOk(validated.data);
      });
      res.on("error", (error) => {
        finishErr(
          new RpcError(
            "relay/self-update-failed",
            error instanceof Error ? error.message : String(error),
            {},
          ),
        );
      });
    });
    req.end();
  });
}
