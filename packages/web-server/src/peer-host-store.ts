import { randomUUID } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { readFileSync } from "node:fs";
import { isIP, isIPv4 } from "node:net";
import { z } from "zod";
import { RpcError } from "./transport.ts";
import type { DataDir } from "./store.ts";
import {
  remotePeerColorSchema,
  remotePeerIdSchema,
  remotePeerNodeIdSchema,
  remotePeerRelayV2ConfigSchema,
  remotePeerSshConfigSchema,
  remotePeerTransportKindSchema,
  type RemotePeerAddParams,
  type RemotePeerColor,
  type RemotePeerRelayV2Config,
  type RemotePeerShareOrigin,
  type RemotePeerSshConfig,
  type RemotePeerTransportKind,
} from "@codexhost/shared-contracts";
import {
  formatRelayV2AccessUrl,
  normalizeRelayV2BaseUrl,
  OFFICIAL_RELAY_V2_WEB_ENTRY_URL,
  parseRelayV2PeerLink,
} from "./remote-relay-v2/links.ts";
import { isKnownOfficialRelayV2Url, type RelayV2DirectoryNode } from "./remote-relay-v2/nodes.ts";

export interface PeerRecord {
  peerId: string;
  /** Last verified identity, for matching an introduction while this record is disabled or offline. */
  nodeId?: string | undefined;
  name: string;
  /** True when tracking the remote advertised name, false when locked to a local alias, undefined for unmigrated legacy records. */
  followsRemoteName?: boolean | undefined;
  color?: RemotePeerColor | undefined;
  origin: string;
  token: string;
  enabled: boolean;
  preferLan?: boolean | undefined;
  /** Local permission for the verified node to notify subscribed Desktop extensions. */
  extensionNotifications?: boolean | undefined;
  transportKind?: RemotePeerTransportKind | undefined;
  ssh?: RemotePeerSshConfig | undefined;
  sshKeyPath?: string | undefined;
  sshIntroduced?: true | undefined;
  relayV2?: RemotePeerRelayV2Config | undefined;
  createdAt: string;
  updatedAt: string;
}

const peerRecordSchema = z.object({
  peerId: remotePeerIdSchema,
  nodeId: remotePeerNodeIdSchema.optional(),
  name: z.string().min(1).max(120),
  followsRemoteName: z.boolean().optional(),
  color: remotePeerColorSchema.optional(),
  origin: z.string().min(1).max(2048),
  token: z.string().min(1).max(2048),
  enabled: z.boolean(),
  preferLan: z.boolean().optional(),
  extensionNotifications: z.boolean().optional(),
  transportKind: remotePeerTransportKindSchema.optional(),
  ssh: remotePeerSshConfigSchema.optional(),
  sshKeyPath: z.string().min(1).max(1024).optional(),
  sshIntroduced: z.literal(true).optional(),
  relayV2: remotePeerRelayV2ConfigSchema.optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export function isSshPeerRecord(
  record: Pick<PeerRecord, "transportKind" | "ssh" | "origin">,
): boolean {
  return (
    record.transportKind === "ssh" ||
    record.ssh !== undefined ||
    record.origin.toLowerCase().startsWith("ssh://")
  );
}

export function isRelayV2PeerRecord(
  record: Pick<PeerRecord, "transportKind" | "relayV2" | "origin">,
): boolean {
  return (
    record.transportKind === "relay-v2" ||
    record.relayV2 !== undefined ||
    record.origin.toLowerCase().startsWith("relay-v2://")
  );
}

export function formatRelayV2PeerOrigin(config: RemotePeerRelayV2Config): string {
  const normalized = normalizeRelayV2BaseUrl(config.relayUrl);
  const url = new URL(normalized);
  const hostPort = url.port ? `${url.hostname}:${url.port}` : url.hostname;
  const basePath = url.pathname.replace(/\/+$/u, "");
  return `relay-v2://${config.hostId}@${hostPort}${basePath}`;
}

export function isOfficialRelayV2Config(
  config: Pick<RemotePeerRelayV2Config, "relayUrl" | "pin" | "trustDomain"> | undefined,
  catalog?: readonly RelayV2DirectoryNode[],
): boolean {
  if (!config || config.pin) return false;
  if (config.trustDomain === "self-hosted") return false;
  if (config.trustDomain === "official") return true;
  return isKnownOfficialRelayV2Url(config.relayUrl, catalog);
}

export function sameRelayV2Identity(
  a: Pick<RemotePeerRelayV2Config, "hostId" | "relayUrl" | "pin" | "trustDomain"> | undefined,
  b: Pick<RemotePeerRelayV2Config, "hostId" | "relayUrl" | "pin" | "trustDomain"> | undefined,
  catalog?: readonly RelayV2DirectoryNode[],
): boolean {
  if (!a || !b) return false;
  const aOfficial = isOfficialRelayV2Config(a, catalog);
  const bOfficial = isOfficialRelayV2Config(b, catalog);
  if (aOfficial && bOfficial) return a.hostId === b.hostId;
  if (aOfficial !== bOfficial) return false;
  return (
    formatRelayV2PeerOrigin(a) === formatRelayV2PeerOrigin(b) && (a.pin ?? "") === (b.pin ?? "")
  );
}

export function updateLanPreference(
  old: PeerRecord,
  record: PeerRecord,
  requested: boolean | undefined,
) {
  if (requested !== undefined && !record.relayV2)
    throw new RpcError("remote/invalid-config", "LAN preference requires Relay v2");
  const unchanged =
    old.token === record.token &&
    old.nodeId === record.nodeId &&
    sameRelayV2Identity(old.relayV2, record.relayV2);
  record.preferLan = requested ?? (unchanged && old.preferLan);
}

export function isSameOfficialRelayV2Binding(
  existing: Pick<PeerRecord, "relayV2">,
  incoming: Pick<PeerRecord, "relayV2">,
  catalog?: readonly RelayV2DirectoryNode[],
): boolean {
  return (
    existing.relayV2 !== undefined &&
    incoming.relayV2 !== undefined &&
    isOfficialRelayV2Config(existing.relayV2, catalog) &&
    isOfficialRelayV2Config(incoming.relayV2, catalog) &&
    existing.relayV2.hostId === incoming.relayV2.hostId
  );
}

export function matchesLocalRelayV2Origin(
  localOrigins: readonly string[],
  relayV2: RemotePeerRelayV2Config,
  catalog?: readonly RelayV2DirectoryNode[],
): boolean {
  for (const localUrl of localOrigins) {
    try {
      const parsed = parseRelayV2PeerLink(localUrl);
      if (parsed === undefined) continue;
      const trustDomain = inferRelayV2TrustDomain({
        relayUrl: parsed.relayUrl,
        pin: parsed.pin,
        webEntryOrigin: parsed.webEntryOrigin,
        catalog,
      });
      if (
        sameRelayV2Identity(
          {
            relayUrl: parsed.relayUrl,
            hostId: parsed.hostId,
            ...(parsed.pin !== undefined ? { pin: parsed.pin } : {}),
            ...(trustDomain !== undefined ? { trustDomain } : {}),
          },
          relayV2,
          catalog,
        )
      ) {
        return true;
      }
    } catch {
      // ignore malformed local origin strings
    }
  }
  return false;
}

export function withRelayV2Url(
  record: PeerRecord,
  relayUrl: string,
  trustDomain?: RemotePeerRelayV2Config["trustDomain"],
): PeerRecord {
  if (!record.relayV2) return record;
  const nextRelayV2: RemotePeerRelayV2Config = {
    ...record.relayV2,
    relayUrl,
    ...(trustDomain !== undefined ? { trustDomain } : {}),
  };
  return {
    ...record,
    relayV2: nextRelayV2,
    origin: formatRelayV2PeerOrigin(nextRelayV2),
    updatedAt: new Date().toISOString(),
  };
}

export function formatSshPeerOrigin(
  ssh: Pick<RemotePeerSshConfig, "host" | "port" | "user">,
): string {
  const host = ssh.host.trim();
  const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const userPrefix = ssh.user?.trim() ? `${encodeURIComponent(ssh.user.trim())}@` : "";
  const port = ssh.port ?? 22;
  return `ssh://${userPrefix}${formattedHost}:${String(port)}`;
}

export function normalizedPeerOrigin(origin: string): string {
  const trimmed = origin.trim();
  const parsed = URL.parse(trimmed);
  if (parsed === null) return trimmed;
  if (parsed.protocol === "ssh:") {
    let user: string | undefined;
    if (parsed.username) {
      try {
        user = decodeURIComponent(parsed.username);
      } catch {
        user = parsed.username;
      }
    }
    const rawHost =
      parsed.hostname.startsWith("[") && parsed.hostname.endsWith("]")
        ? parsed.hostname.slice(1, -1)
        : parsed.hostname;
    const port = parsed.port ? Number.parseInt(parsed.port, 10) : 22;
    return formatSshPeerOrigin({
      host: rawHost.toLowerCase(),
      port: Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 22,
      ...(user ? { user } : {}),
    });
  }
  return parsed.origin !== "null" ? parsed.origin : trimmed;
}

function sanitizePeerRecordForPersistence(record: PeerRecord): PeerRecord {
  const persisted: PeerRecord = {
    peerId: record.peerId,
    name: record.name,
    origin: record.origin,
    token: record.token,
    enabled: record.enabled,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
  if (record.nodeId !== undefined) persisted.nodeId = record.nodeId;
  if (record.relayV2 && record.preferLan) persisted.preferLan = true;
  if (record.extensionNotifications !== undefined) {
    persisted.extensionNotifications = record.extensionNotifications;
  }
  if (typeof record.followsRemoteName === "boolean") {
    persisted.followsRemoteName = record.followsRemoteName;
  }
  if (record.color !== undefined) persisted.color = record.color;
  if (record.transportKind !== undefined) persisted.transportKind = record.transportKind;
  if (record.ssh !== undefined) {
    persisted.ssh = {
      host: record.ssh.host,
      authMode: record.ssh.authMode,
      ...(record.ssh.port !== undefined ? { port: record.ssh.port } : {}),
      ...(record.ssh.user !== undefined ? { user: record.ssh.user } : {}),
      ...(record.ssh.identityFile !== undefined ? { identityFile: record.ssh.identityFile } : {}),
      ...(record.ssh.remoteDataDir !== undefined
        ? { remoteDataDir: record.ssh.remoteDataDir }
        : {}),
    };
  }
  if (record.sshKeyPath !== undefined) persisted.sshKeyPath = record.sshKeyPath;
  if (record.sshIntroduced) persisted.sshIntroduced = true;
  if (record.relayV2 !== undefined) {
    persisted.relayV2 = {
      relayUrl: record.relayV2.relayUrl,
      hostId: record.relayV2.hostId,
      ...(record.relayV2.pin !== undefined ? { pin: record.relayV2.pin } : {}),
      ...(record.relayV2.trustDomain !== undefined
        ? { trustDomain: record.relayV2.trustDomain }
        : {}),
    };
  }
  return persisted;
}

export interface ParseConnectionLinkOptions {
  /** Allow loopback origins (`localhost`, `127.0.0.0/8`, `[::1]`). Disabled by default to block SSRF. */
  allowLoopback?: boolean;
  /** Skip SSRF host validation (used only for classifying already-persisted peer summaries). */
  skipHostPolicy?: boolean;
}

export interface PeerResolvedAddress {
  address: string;
  family: 4 | 6;
}

export type PeerDnsLookup = (hostname: string) => Promise<readonly PeerResolvedAddress[]>;

/** Raised when a peer URL or its DNS-resolved IP violates SSRF / loopback policy. */
export class PeerHostPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PeerHostPolicyError";
  }
}

function unbracket(hostname: string): string {
  const raw =
    hostname.startsWith("[") && hostname.endsWith("]")
      ? hostname.slice(1, -1)
      : hostname.replace(/\.$/u, "");
  const zoneIndex = raw.indexOf("%");
  return (zoneIndex >= 0 ? raw.slice(0, zoneIndex) : raw).toLowerCase();
}

function decodeIpv4MappedIpv6(bare: string): string | undefined {
  if (!bare.startsWith("::ffff:")) return undefined;
  const suffix = bare.slice("::ffff:".length);
  if (isIPv4(suffix)) return suffix;
  const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u.exec(suffix);
  const hiHex = hex?.[1];
  const loHex = hex?.[2];
  if (!hiHex || !loHex) return undefined;
  const hi = Number.parseInt(hiHex, 16);
  const lo = Number.parseInt(loHex, 16);
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

function isLoopbackHost(hostname: string): boolean {
  const bare = unbracket(hostname);
  if (
    bare === "localhost" ||
    bare.endsWith(".localhost") ||
    bare === "::1" ||
    bare === "0:0:0:0:0:0:0:1"
  ) {
    return true;
  }
  const ipv4 = decodeIpv4MappedIpv6(bare) ?? (isIPv4(bare) ? bare : undefined);
  return ipv4 !== undefined && ipv4.startsWith("127.");
}

function isBlockedMetadataOrUnspecifiedHost(hostname: string): boolean {
  const bare = unbracket(hostname);
  if (
    bare === "metadata.google.internal" ||
    bare === "metadata.goog" ||
    bare === "instance-data" ||
    bare === "fd00:ec2::254" ||
    bare === "::" ||
    bare === "0:0:0:0:0:0:0:0"
  ) {
    return true;
  }
  // IPv6 link-local (fe80::/10)
  if (/^fe[89ab][0-9a-f]:/iu.test(bare)) return true;
  const ipv4 = decodeIpv4MappedIpv6(bare) ?? (isIPv4(bare) ? bare : undefined);
  if (ipv4 !== undefined) {
    // 0.0.0.0/8 (unspecified) and 169.254.0.0/16 (link-local & cloud metadata)
    if (ipv4.startsWith("0.") || ipv4.startsWith("169.254.")) return true;
  }
  return false;
}

export function assertAllowedPeerHost(
  hostname: string,
  options: Pick<ParseConnectionLinkOptions, "allowLoopback"> = {},
): void {
  if (isBlockedMetadataOrUnspecifiedHost(hostname))
    throw new PeerHostPolicyError("Peer host address is not allowed");
  if (!options.allowLoopback && isLoopbackHost(hostname))
    throw new PeerHostPolicyError("Loopback peer addresses are not allowed");
}

/** Resolve non-IP hostnames via DNS and validate every returned address against the host policy. */
export async function resolveAndValidatePeerHost(
  url: URL,
  options: Pick<ParseConnectionLinkOptions, "allowLoopback"> & {
    dnsLookup?: PeerDnsLookup | undefined;
  } = {},
): Promise<PeerResolvedAddress[]> {
  assertAllowedPeerHost(url.hostname, options);
  const bare = unbracket(url.hostname);
  const literalFamily = isIP(bare);
  if (literalFamily === 4 || literalFamily === 6) {
    return [{ address: bare, family: literalFamily }];
  }
  const lookup =
    options.dnsLookup ??
    (async (host: string) => {
      const entries = await dnsLookup(host, { all: true, verbatim: true });
      return entries.map((entry) => ({
        address: entry.address,
        family: entry.family === 6 ? (6 as const) : (4 as const),
      }));
    });
  const resolved = await lookup(bare);
  if (resolved.length === 0) {
    throw Error("Peer host address could not be resolved");
  }
  const verified: PeerResolvedAddress[] = [];
  for (const entry of resolved) {
    const family = typeof entry?.address === "string" ? isIP(entry.address) : 0;
    if (family !== 4 && family !== 6) {
      throw new PeerHostPolicyError("Peer host address is not allowed");
    }
    assertAllowedPeerHost(entry.address, options);
    verified.push({ address: entry.address, family });
  }
  return verified;
}

export function classifyPeerTransport(origin: string): {
  transportKind: RemotePeerTransportKind;
  encrypted: boolean;
} {
  if (origin.toLowerCase().startsWith("ssh://")) {
    return { transportKind: "ssh", encrypted: true };
  }
  if (origin.toLowerCase().startsWith("relay-v2://")) {
    return { transportKind: "relay-v2", encrypted: true };
  }
  const url = URL.parse(origin);
  if (!url) return { transportKind: "custom", encrypted: false };
  const h = url.hostname.toLowerCase();
  let transportKind: RemotePeerTransportKind = "custom";
  if (h.endsWith(".r.chost.dev")) transportKind = "relay";
  else if (
    h.endsWith(".ts.net") ||
    (isIPv4(h) && /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./u.test(h))
  )
    transportKind = "tailscale";
  else if (
    ["localhost", "[::1]"].includes(h) ||
    h.endsWith(".local") ||
    (isIPv4(h) && /^(?:127|10|192\.168|172\.(?:1[6-9]|2\d|3[01]))\./u.test(h))
  )
    transportKind = "lan";
  return { transportKind, encrypted: url.protocol === "https:" };
}

export function parsePeerUrl(raw: string, options: ParseConnectionLinkOptions = {}): URL {
  const url = URL.parse(raw);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password)
    throw Error("Invalid peer URL");
  if (!options.skipHostPolicy) {
    assertAllowedPeerHost(url.hostname, options);
  }
  return url;
}

export function validateRelayV2UrlPolicy(
  relayUrl: string,
  options: ParseConnectionLinkOptions = {},
): void {
  const normalized = new URL(normalizeRelayV2BaseUrl(relayUrl));
  if (normalized.protocol === "wss:") normalized.protocol = "https:";
  else if (normalized.protocol === "ws:") normalized.protocol = "http:";
  parsePeerUrl(normalized.href, options);
}

/**
 * Normalize a Relay v2 URL (`#v=2&relay=...&host=...[&pin=...]`) into a secret-free
 * `RemotePeerShareOrigin` while enforcing SSRF/loopback host policies on both relay and entry URLs.
 * Returns `undefined` when `rawUrl` is not a Relay v2 link.
 */
function inferRelayV2TrustDomain(params: {
  relayUrl: string;
  pin?: string | undefined;
  webEntryOrigin?: string | undefined;
  explicit?: "official" | "self-hosted" | undefined;
  catalog?: readonly RelayV2DirectoryNode[] | undefined;
}): "official" | "self-hosted" | undefined {
  if (params.pin) return "self-hosted";
  if (params.explicit !== undefined) return params.explicit;
  if (params.webEntryOrigin !== undefined) {
    if (params.webEntryOrigin.toLowerCase() === OFFICIAL_RELAY_V2_WEB_ENTRY_URL.toLowerCase()) {
      return "official";
    }
    return isKnownOfficialRelayV2Url(params.relayUrl, params.catalog) ? "official" : "self-hosted";
  }
  return isKnownOfficialRelayV2Url(params.relayUrl, params.catalog) ? "official" : undefined;
}

export function normalizeRelayV2ShareOrigin(
  rawUrl: string,
  options: ParseConnectionLinkOptions = {},
): RemotePeerShareOrigin | undefined {
  const parsed = parseRelayV2PeerLink(rawUrl);
  if (parsed === undefined) return undefined;
  validateRelayV2UrlPolicy(parsed.relayUrl, options);
  parsePeerUrl(parsed.webEntryOrigin, options);
  const trustDomain = inferRelayV2TrustDomain({
    relayUrl: parsed.relayUrl,
    pin: parsed.pin,
    webEntryOrigin: parsed.webEntryOrigin,
  });
  const relayV2 = remotePeerRelayV2ConfigSchema.parse({
    relayUrl: parsed.relayUrl,
    hostId: parsed.hostId,
    ...(parsed.pin !== undefined ? { pin: parsed.pin } : {}),
    trustDomain,
  });
  const origin = formatRelayV2AccessUrl({
    webEntryUrl: parsed.webEntryOrigin,
    relayUrl: relayV2.relayUrl,
    hostId: relayV2.hostId,
    pin: relayV2.pin,
  });
  return { origin, kind: "relay", relayV2 };
}

/**
 * Validate a Relay v2 `RemotePeerShareOrigin` advertised by a remote peer manifest.
 * Rejects any entry carrying embedded access keys or failing SSRF/host policy checks.
 */
export function validateRelayV2ShareOrigin(
  entry: RemotePeerShareOrigin,
  options: ParseConnectionLinkOptions = {},
): RemotePeerShareOrigin | undefined {
  if (entry.kind !== "relay") return undefined;
  const parsed = parseRelayV2PeerLink(entry.origin);
  if (parsed !== undefined) {
    if (parsed.key !== undefined) return undefined;
    validateRelayV2UrlPolicy(parsed.relayUrl, options);
    parsePeerUrl(parsed.webEntryOrigin, options);
    const trustDomain = inferRelayV2TrustDomain({
      relayUrl: parsed.relayUrl,
      pin: parsed.pin,
      webEntryOrigin: parsed.webEntryOrigin,
      explicit: entry.relayV2?.trustDomain,
    });
    const relayV2 = remotePeerRelayV2ConfigSchema.parse({
      relayUrl: parsed.relayUrl,
      hostId: parsed.hostId,
      ...(parsed.pin !== undefined ? { pin: parsed.pin } : {}),
      ...(trustDomain !== undefined ? { trustDomain } : {}),
    });
    if (entry.relayV2 !== undefined) {
      const advertised = remotePeerRelayV2ConfigSchema.parse(entry.relayV2);
      if (
        normalizeRelayV2BaseUrl(advertised.relayUrl) !== relayV2.relayUrl ||
        advertised.hostId !== relayV2.hostId ||
        advertised.pin !== relayV2.pin
      ) {
        return undefined;
      }
    }
    return {
      origin: formatRelayV2AccessUrl({
        webEntryUrl: parsed.webEntryOrigin,
        relayUrl: relayV2.relayUrl,
        hostId: relayV2.hostId,
        pin: relayV2.pin,
      }),
      kind: "relay",
      relayV2,
    };
  }
  if (entry.relayV2 !== undefined) {
    const normalizedRelayUrl = normalizeRelayV2BaseUrl(entry.relayV2.relayUrl);
    const trustDomain = inferRelayV2TrustDomain({
      relayUrl: normalizedRelayUrl,
      pin: entry.relayV2.pin,
      explicit: entry.relayV2.trustDomain,
    });
    const relayV2 = remotePeerRelayV2ConfigSchema.parse({
      relayUrl: normalizedRelayUrl,
      hostId: entry.relayV2.hostId,
      ...(entry.relayV2.pin !== undefined ? { pin: entry.relayV2.pin } : {}),
      ...(trustDomain !== undefined ? { trustDomain } : {}),
    });
    validateRelayV2UrlPolicy(relayV2.relayUrl, options);
    return {
      origin: formatRelayV2AccessUrl({
        webEntryUrl: OFFICIAL_RELAY_V2_WEB_ENTRY_URL,
        relayUrl: relayV2.relayUrl,
        hostId: relayV2.hostId,
        pin: relayV2.pin,
      }),
      kind: "relay",
      relayV2,
    };
  }
  return undefined;
}

export function parseConnectionLink(
  input:
    | string
    | (Pick<RemotePeerAddParams, "connectionUrl" | "origin" | "token"> & {
        relayV2?: RemotePeerRelayV2Config | undefined;
      }),
  options: ParseConnectionLinkOptions = {},
): {
  origin: string;
  token: string;
  transportKind: RemotePeerTransportKind;
  encrypted: boolean;
  relayV2?: RemotePeerRelayV2Config | undefined;
} {
  const p = typeof input === "string" ? { connectionUrl: input } : input;
  if (p.relayV2 !== undefined) {
    validateRelayV2UrlPolicy(p.relayV2.relayUrl, options);
    const token = p.token;
    if (!token || token.length > 2048 || /\s/u.test(token)) throw Error("Invalid peer token");
    const trustDomain = inferRelayV2TrustDomain({
      relayUrl: p.relayV2.relayUrl,
      pin: p.relayV2.pin,
      explicit: p.relayV2.trustDomain,
    });
    const { trustDomain: _prevTrustDomain, ...relayV2Base } = p.relayV2;
    const relayV2 = remotePeerRelayV2ConfigSchema.parse({
      ...relayV2Base,
      ...(trustDomain !== undefined ? { trustDomain } : {}),
    });
    return {
      origin: formatRelayV2PeerOrigin(relayV2),
      token,
      transportKind: "relay-v2",
      encrypted: true,
      relayV2,
    };
  }
  const rawLink = p.connectionUrl ?? p.origin ?? "";
  const parsedRelayV2 = parseRelayV2PeerLink(rawLink);
  if (parsedRelayV2 !== undefined) {
    validateRelayV2UrlPolicy(parsedRelayV2.relayUrl, options);
    const token = p.token ?? parsedRelayV2.key;
    if (!token || token.length > 2048 || /\s/u.test(token)) throw Error("Invalid peer token");
    const parsedTrustDomain = inferRelayV2TrustDomain({
      relayUrl: parsedRelayV2.relayUrl,
      pin: parsedRelayV2.pin,
      webEntryOrigin: parsedRelayV2.webEntryOrigin,
    });
    const relayV2: RemotePeerRelayV2Config = remotePeerRelayV2ConfigSchema.parse({
      relayUrl: parsedRelayV2.relayUrl,
      hostId: parsedRelayV2.hostId,
      ...(parsedRelayV2.pin !== undefined ? { pin: parsedRelayV2.pin } : {}),
      ...(parsedTrustDomain !== undefined ? { trustDomain: parsedTrustDomain } : {}),
    });
    return {
      origin: formatRelayV2PeerOrigin(relayV2),
      token,
      transportKind: "relay-v2",
      encrypted: true,
      relayV2,
    };
  }
  const url = parsePeerUrl(rawLink, options);
  const token =
    p.token ?? new URLSearchParams(url.hash.slice(1)).get("token") ?? url.searchParams.get("token");
  if (!token || token.length > 2048 || /\s/u.test(token)) throw Error("Invalid peer token");
  const { transportKind, encrypted } = classifyPeerTransport(url.origin);
  return { origin: url.origin, token, transportKind, encrypted };
}

const file = "remote-peers-v1.json";
const NODE_IDENTITY_FILE = "node-identity-v1.json";

const nodeIdentitySchema = z.object({
  version: z.literal(1),
  nodeId: remotePeerNodeIdSchema,
});

/** Load or generate a persistent, restart-stable nodeId stored under the web data directory. */
export function loadOrCreatePeerNodeId(data: DataDir): string {
  try {
    const raw = readFileSync(data.path(NODE_IDENTITY_FILE), "utf8");
    const parsed = nodeIdentitySchema.safeParse(JSON.parse(raw));
    if (parsed.success) return parsed.data.nodeId;
    console.warn("[remote-peers] invalid node-identity-v1.json; regenerating nodeId");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn("[remote-peers] unreadable node-identity-v1.json; regenerating nodeId");
    }
  }
  const nodeId = randomUUID();
  data.writeJson(NODE_IDENTITY_FILE, { version: 1, nodeId }, { mode: 0o600 });
  return nodeId;
}

export class PeerHostStore {
  constructor(private data: DataDir) {}

  get dataDir(): DataDir {
    return this.data;
  }

  load(): PeerRecord[] {
    let raw: string;
    try {
      raw = readFileSync(this.data.path(file), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      console.warn("[remote-peers] failed to read remote-peers-v1.json; starting with empty list");
      return [];
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        console.warn("[remote-peers] invalid remote-peers-v1.json structure; ignoring");
        return [];
      }
      const records: PeerRecord[] = [];
      for (const entry of parsed) {
        const checked = peerRecordSchema.safeParse(entry);
        if (checked.success) records.push(checked.data);
        else console.warn("[remote-peers] skipping invalid peer record in remote-peers-v1.json");
      }
      return records;
    } catch {
      console.warn("[remote-peers] corrupt remote-peers-v1.json; starting with empty list");
      return [];
    }
  }

  save(records: PeerRecord[]) {
    this.data.writeJson(
      file,
      records.map((record) => sanitizePeerRecordForPersistence(record)),
      { mode: 0o600 },
    );
  }
}
