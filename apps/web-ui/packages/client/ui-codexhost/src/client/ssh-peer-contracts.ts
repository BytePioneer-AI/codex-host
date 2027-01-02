/**
 * SSH remote peer RPC / event contracts and display helpers for the Web UI.
 */
import {
  REMOTE_PEER_COLORS,
  REMOTE_PEER_ID_PATTERN,
  REMOTE_PEER_UPGRADE_PHASES,
  REMOTE_PEERS_METHODS,
  REMOTE_PEERS_SSH_AUTH_PROMPT_EVENT,
  type RemotePeerColor,
  type RemotePeerUpgradePhase,
} from "@codexhost/shared-contracts/remote-peers";
import type {
  RemotePeerEditableResult,
  RemotePeerEditableSsh,
  RemotePeerRelayV2Config,
  RemotePeerRelayV2TrustDomain,
  RemotePeerShareOrigin,
  RemotePeerShareOriginKind,
  RemotePeerSshAuthMode,
  RemotePeerSshAuthPrompt,
  RemotePeerSshConnectParams,
  RemotePeerSshInstallResult,
  RemotePeerSshRespondAuthParams,
  RemotePeerSshSummary,
  RemotePeerSshTestResult,
  RemotePeerState,
  RemotePeerSummary,
  RemotePeerTransportKind,
  RemotePeerUpgradePath,
  RemotePeerUpgradeState,
  SshConfigHostEntry,
} from "@codexhost/shared-contracts";
import { isOfficialRelayV2Host } from "./relay-v2-link.ts";

export const REMOTE_PEER_SSH_METHODS = {
  listConfigHosts: REMOTE_PEERS_METHODS.listSshConfigHosts,
  test: REMOTE_PEERS_METHODS.testSsh,
  add: REMOTE_PEERS_METHODS.addSsh,
  install: REMOTE_PEERS_METHODS.installSsh,
  respondAuth: REMOTE_PEERS_METHODS.respondSshAuth,
} as const;

export const REMOTE_PEER_SSH_AUTH_PROMPT_EVENT = REMOTE_PEERS_SSH_AUTH_PROMPT_EVENT;

export const REMOTE_PEER_SSH_ERROR_CODES = {
  codexhostMissing: "remote/ssh-codexhost-missing",
  codexhostOutdated: "remote/ssh-codexhost-outdated",
} as const;

export type {
  RemotePeerEditableResult,
  RemotePeerEditableSsh,
  RemotePeerSshAuthMode,
  RemotePeerSshConnectParams,
  RemotePeerSshInstallResult,
  RemotePeerSshRespondAuthParams,
  RemotePeerSshSummary,
  RemotePeerSshTestResult,
};

export type RemotePeerSshAuthPromptKind = RemotePeerSshAuthPrompt["kind"];
export type RemotePeerSshConfigHost = SshConfigHostEntry;
export type RemotePeerSshAuthPromptEvent = RemotePeerSshAuthPrompt;

export interface RemotePeerSshListConfigHostsResult {
  hosts: RemotePeerSshConfigHost[];
}

export type RemotePeerTransportKindWithSsh = RemotePeerTransportKind;
export type RemotePeerSummaryWithSsh = RemotePeerSummary;

export interface RemotePeerListResultWithSsh {
  localNodeId?: string;
  localHostname?: string;
  localDefaultHostname?: string;
  localCustomName?: string | null;
  localPlatform?: string;
  localVersion?: string;
  latestVersion?: string | null;
  localClient?: boolean;
  peers: RemotePeerSummaryWithSsh[];
}

export function isSshPeer(peer: Pick<RemotePeerSummaryWithSsh, "transportKind">): boolean {
  return peer.transportKind === "ssh";
}

export function isSshCodexhostMissingCode(code: string | undefined): boolean {
  return code === REMOTE_PEER_SSH_ERROR_CODES.codexhostMissing;
}

export function isSshCodexhostOutdatedCode(code: string | undefined): boolean {
  return code === REMOTE_PEER_SSH_ERROR_CODES.codexhostOutdated;
}

export function isSshCodexhostInstallRequired(errorCode: string | undefined): boolean {
  return isSshCodexhostMissingCode(errorCode) || isSshCodexhostOutdatedCode(errorCode);
}

export const DEFAULT_SSH_USER = "root";

export function sshConfigHostFields(entry: RemotePeerSshConfigHost) {
  return {
    host: entry.alias,
    user: entry.user ?? "",
    port: String(entry.port ?? 22),
    identityFile: entry.identityFile ?? "",
    // A password from the previous target would override the selected identity file.
    password: "",
  };
}

/**
 * Resolve the effective SSH username from the form input and any `user@host` prefix
 * parsed out of the host field. A `user@host` prefix overrides an empty or untouched
 * default (`root`) input; clearing the input leaves `user` omitted so OpenSSH falls
 * back to `~/.ssh/config` or the local system user.
 */
export function resolveSshUser(
  inputUser: string,
  parsedUser: string | undefined,
): string | undefined {
  const trimmed = inputUser.trim();
  if (parsedUser !== undefined && (trimmed === "" || trimmed === DEFAULT_SSH_USER)) {
    return parsedUser;
  }
  return trimmed || undefined;
}

/**
 * Parse a user-entered SSH destination such as `user@host`, `user@host:2222`,
 * `host:2222`, or `user@[2001:db8::1]:2222`.
 */
export function parseSshHostInput(raw: string): {
  host: string;
  user?: string;
  port?: number;
} {
  let value = raw.trim();
  if (value.toLowerCase().startsWith("ssh://")) {
    value = value.slice(6);
  }
  const slashIdx = value.indexOf("/");
  if (slashIdx >= 0) {
    value = value.slice(0, slashIdx);
  }

  let user: string | undefined;
  const atIdx = value.lastIndexOf("@");
  if (atIdx > 0) {
    const candidateUser = value.slice(0, atIdx).trim();
    const rest = value.slice(atIdx + 1).trim();
    if (candidateUser && rest) {
      user = candidateUser;
      value = rest;
    }
  }

  let host = value;
  let port: number | undefined;
  if (value.startsWith("[")) {
    const closeIdx = value.indexOf("]");
    if (closeIdx > 1) {
      const innerHost = value.slice(1, closeIdx);
      const after = value.slice(closeIdx + 1);
      if (after === "") {
        host = innerHost;
      } else if (after.startsWith(":")) {
        const parsedPort = parseValidPort(after.slice(1));
        if (parsedPort !== undefined) {
          host = innerHost;
          port = parsedPort;
        }
      }
    }
  } else {
    const firstColon = value.indexOf(":");
    const lastColon = value.lastIndexOf(":");
    if (firstColon > 0 && firstColon === lastColon) {
      const parsedPort = parseValidPort(value.slice(lastColon + 1));
      if (parsedPort !== undefined) {
        host = value.slice(0, lastColon).trim();
        port = parsedPort;
      }
    }
  }

  return {
    host,
    ...(user !== undefined ? { user } : {}),
    ...(port !== undefined ? { port } : {}),
  };
}

function parseValidPort(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!/^\d{1,5}$/u.test(trimmed)) return undefined;
  const num = Number(trimmed);
  return Number.isInteger(num) && num >= 1 && num <= 65535 ? num : undefined;
}

export function formatSshEndpoint(
  ssh: Pick<RemotePeerSshSummary, "host" | "user" | "port">,
): string {
  const hostPart = ssh.host.includes(":") && !ssh.host.startsWith("[") ? `[${ssh.host}]` : ssh.host;
  const userPrefix = ssh.user ? `${ssh.user}@` : "";
  const portSuffix = ssh.port !== undefined && ssh.port !== 22 ? `:${String(ssh.port)}` : "";
  return `${userPrefix}${hostPart}${portSuffix}`;
}

function extractRelayV2Host(
  peer: Pick<RemotePeerSummaryWithSsh, "origin" | "relayV2">,
): string | undefined {
  if (peer.relayV2?.relayUrl) {
    try {
      return new URL(peer.relayV2.relayUrl.trim()).host;
    } catch {
      return peer.relayV2.relayUrl.trim();
    }
  }
  const trimmed = peer.origin.trim();
  try {
    const parsed = new URL(trimmed);
    if (parsed.hash.length > 1) {
      const relayParam = new URLSearchParams(parsed.hash.slice(1)).get("relay")?.trim();
      if (relayParam) {
        try {
          return new URL(relayParam).host;
        } catch {
          return relayParam;
        }
      }
    }
    if (parsed.host) return parsed.host;
  } catch {
    // Fall through to raw check below.
  }
  return undefined;
}

export function formatPeerEndpointDisplay(
  peer: Pick<RemotePeerSummaryWithSsh, "origin" | "transportKind" | "ssh" | "relayV2">,
  options?: { readonly officialRelayLabel?: string | undefined },
): string {
  if (peer.ssh?.host) {
    return formatSshEndpoint(peer.ssh);
  }
  if (peer.transportKind === "relay-v2") {
    const relayHost = extractRelayV2Host(peer);
    if (relayHost !== undefined) {
      if (isOfficialRelayV2Host(relayHost)) {
        return options?.officialRelayLabel ?? "";
      }
      return relayHost;
    }
  }
  const trimmed = peer.origin.trim();
  if (peer.transportKind === "ssh" && trimmed.toLowerCase().startsWith("ssh://")) {
    return trimmed.slice(6).replace(/\/+$/u, "");
  }
  try {
    const url = new URL(trimmed);
    const pathname = url.pathname && url.pathname !== "/" ? url.pathname.replace(/\/+$/u, "") : "";
    return `${url.host}${pathname}`;
  } catch {
    return trimmed.replace(/^https?:\/\//iu, "").replace(/\/+$/u, "");
  }
}

const REMOTE_PEER_HOST_ID_PATTERN = /^remote-peer:[a-zA-Z0-9_-]{1,64}$/u;
const RELAY_V2_HOST_ID_PATTERN = /^[a-z2-7]{26}$/;
const RELAY_V2_PIN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

const REMOTE_PEER_COLOR_SET: ReadonlySet<string> = new Set(REMOTE_PEER_COLORS);
const REMOTE_PEER_TRANSPORT_KINDS: ReadonlySet<string> = new Set([
  "relay",
  "relay-v2",
  "tailscale",
  "lan",
  "ssh",
  "custom",
]);
const REMOTE_PEER_STATES: ReadonlySet<string> = new Set([
  "connected",
  "connecting",
  "auth-error",
  "offline",
  "disabled",
]);
const REMOTE_PEER_SHARE_ORIGIN_KINDS: ReadonlySet<string> = new Set([
  "public",
  "relay",
  "tailscale-funnel",
  "tailscale-https",
  "lan",
]);
const REMOTE_PEER_UPGRADE_PHASE_SET: ReadonlySet<string> = new Set(REMOTE_PEER_UPGRADE_PHASES);
const REMOTE_PEER_UPGRADE_PATHS: ReadonlySet<string> = new Set(["peer-api", "ssh"]);
const REMOTE_PEER_SSH_AUTH_PROMPT_KINDS: ReadonlySet<string> = new Set([
  "host-key",
  "password",
  "passphrase",
  "otp",
  "generic",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

function isStringWithLength(value: unknown, min: number, max: number): value is string {
  return typeof value === "string" && value.length >= min && value.length <= max;
}

function isStringMax(max: number): (value: unknown) => value is string {
  return (value: unknown): value is string => isStringWithLength(value, 0, max);
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isValidPortNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;
}

function isRemotePeerId(value: unknown): value is string {
  return typeof value === "string" && REMOTE_PEER_ID_PATTERN.test(value);
}

function isRemotePeerColor(value: unknown): value is RemotePeerColor {
  return typeof value === "string" && REMOTE_PEER_COLOR_SET.has(value);
}

function isRemotePeerTransportKind(value: unknown): value is RemotePeerTransportKind {
  return typeof value === "string" && REMOTE_PEER_TRANSPORT_KINDS.has(value);
}

function isRemotePeerState(value: unknown): value is RemotePeerState {
  return typeof value === "string" && REMOTE_PEER_STATES.has(value);
}

function isRemotePeerShareOriginKind(value: unknown): value is RemotePeerShareOriginKind {
  return typeof value === "string" && REMOTE_PEER_SHARE_ORIGIN_KINDS.has(value);
}

function isRemotePeerUpgradePhase(value: unknown): value is RemotePeerUpgradePhase {
  return typeof value === "string" && REMOTE_PEER_UPGRADE_PHASE_SET.has(value);
}

function isRemotePeerUpgradePath(value: unknown): value is RemotePeerUpgradePath {
  return typeof value === "string" && REMOTE_PEER_UPGRADE_PATHS.has(value);
}

function isSshAuthMode(value: unknown): value is RemotePeerSshAuthMode {
  return value === "auto" || value === "key" || value === "password";
}

function isSshAuthPromptKind(value: unknown): value is RemotePeerSshAuthPromptKind {
  return typeof value === "string" && REMOTE_PEER_SSH_AUTH_PROMPT_KINDS.has(value);
}

function copyOptional<T extends object, K extends keyof T & string>(
  target: T,
  raw: Record<string, unknown>,
  key: K,
  guard: (value: unknown) => value is Exclude<T[K], undefined>,
  fail: () => never,
): void {
  const value = raw[key];
  if (value === undefined) return;
  if (!guard(value)) fail();
  target[key] = value;
}

function parseRelayV2Config(value: unknown): RemotePeerRelayV2Config | undefined {
  if (!isRecord(value) || typeof value.relayUrl !== "string") {
    return undefined;
  }
  const relayUrl = value.relayUrl.trim();
  if (relayUrl.length < 1 || relayUrl.length > 1024) {
    return undefined;
  }
  if (typeof value.hostId !== "string" || !RELAY_V2_HOST_ID_PATTERN.test(value.hostId)) {
    return undefined;
  }
  if (
    value.pin !== undefined &&
    (typeof value.pin !== "string" || !RELAY_V2_PIN_PATTERN.test(value.pin))
  ) {
    return undefined;
  }
  if (
    value.trustDomain !== undefined &&
    value.trustDomain !== "official" &&
    value.trustDomain !== "self-hosted"
  ) {
    return undefined;
  }
  return {
    relayUrl,
    hostId: value.hostId,
    ...(value.pin !== undefined ? { pin: value.pin } : {}),
    ...(value.trustDomain !== undefined
      ? { trustDomain: value.trustDomain as RemotePeerRelayV2TrustDomain }
      : {}),
  };
}

function parseShareOrigin(value: unknown): RemotePeerShareOrigin | undefined {
  if (
    !isRecord(value) ||
    !isStringWithLength(value.origin, 1, 2048) ||
    !isRemotePeerShareOriginKind(value.kind)
  ) {
    return undefined;
  }
  let relayV2: RemotePeerRelayV2Config | undefined;
  if (value.relayV2 !== undefined) {
    relayV2 = parseRelayV2Config(value.relayV2);
    if (relayV2 === undefined) return undefined;
  }
  return {
    origin: value.origin,
    kind: value.kind,
    ...(relayV2 !== undefined ? { relayV2 } : {}),
  };
}

function parseSshSummary(value: unknown): RemotePeerSshSummary | undefined {
  if (
    !isRecord(value) ||
    !isStringWithLength(value.host, 1, 255) ||
    !isSshAuthMode(value.authMode)
  ) {
    return undefined;
  }
  if (value.port !== undefined && !isValidPortNumber(value.port)) {
    return undefined;
  }
  if (value.user !== undefined && !isStringWithLength(value.user, 1, 128)) {
    return undefined;
  }
  if (value.keyInstalled !== undefined && typeof value.keyInstalled !== "boolean") {
    return undefined;
  }
  return {
    host: value.host,
    authMode: value.authMode,
    ...(value.port !== undefined ? { port: value.port } : {}),
    ...(value.user !== undefined ? { user: value.user } : {}),
    ...(value.keyInstalled !== undefined ? { keyInstalled: value.keyInstalled } : {}),
  };
}

function parseUpgradeState(value: unknown): RemotePeerUpgradeState | undefined {
  if (
    !isRecord(value) ||
    !isRemotePeerUpgradePhase(value.phase) ||
    !isRemotePeerUpgradePath(value.path) ||
    !isNonNegativeInt(value.updatedAt)
  ) {
    return undefined;
  }
  const result: RemotePeerUpgradeState = {
    phase: value.phase,
    path: value.path,
    updatedAt: value.updatedAt,
  };
  if (value.targetVersion !== undefined) {
    if (!isStringWithLength(value.targetVersion, 0, 128)) return undefined;
    result.targetVersion = value.targetVersion;
  }
  if (value.previousVersion !== undefined) {
    if (!isStringWithLength(value.previousVersion, 0, 128)) return undefined;
    result.previousVersion = value.previousVersion;
  }
  if (value.updatedVersion !== undefined) {
    if (!isStringWithLength(value.updatedVersion, 0, 128)) return undefined;
    result.updatedVersion = value.updatedVersion;
  }
  if (value.installation !== undefined) {
    if (!isStringWithLength(value.installation, 0, 64)) return undefined;
    result.installation = value.installation;
  }
  if (value.downloadedBytes !== undefined) {
    if (!isNonNegativeInt(value.downloadedBytes)) return undefined;
    result.downloadedBytes = value.downloadedBytes;
  }
  if (value.totalBytes !== undefined) {
    if (!isPositiveInt(value.totalBytes)) return undefined;
    result.totalBytes = value.totalBytes;
  }
  if (value.npmDownload !== undefined) {
    if (
      !isRecord(value.npmDownload) ||
      !isNonNegativeInt(value.npmDownload.completed) ||
      !isPositiveInt(value.npmDownload.total)
    ) {
      return undefined;
    }
    result.npmDownload = {
      completed: value.npmDownload.completed,
      total: value.npmDownload.total,
    };
  }
  if (value.error !== undefined) {
    if (!isStringWithLength(value.error, 0, 1000)) return undefined;
    result.error = value.error;
  }
  return result;
}

/** Validate and normalize a `RemotePeerSummary` payload matching `remotePeerSummarySchema` without Zod. */
export function parseRemotePeerSummaryWithSsh(value: unknown): RemotePeerSummaryWithSsh {
  const fail = (): never => {
    throw new TypeError("Invalid remote peer summary");
  };
  if (
    !isRecord(value) ||
    !isRemotePeerId(value.peerId) ||
    typeof value.hostId !== "string" ||
    !REMOTE_PEER_HOST_ID_PATTERN.test(value.hostId) ||
    !isStringWithLength(value.name, 1, 120) ||
    !isStringWithLength(value.origin, 1, 2048) ||
    !isRemotePeerTransportKind(value.transportKind) ||
    typeof value.encrypted !== "boolean" ||
    typeof value.enabled !== "boolean" ||
    !isRemotePeerState(value.state) ||
    !isNonNegativeInt(value.projectCount) ||
    typeof value.createdAt !== "string" ||
    typeof value.updatedAt !== "string"
  ) {
    fail();
  }
  const raw = value as Record<string, unknown>;
  const result: RemotePeerSummary = {
    peerId: raw.peerId as string,
    hostId: raw.hostId as string,
    name: raw.name as string,
    origin: raw.origin as string,
    transportKind: raw.transportKind as RemotePeerTransportKind,
    encrypted: raw.encrypted as boolean,
    enabled: raw.enabled as boolean,
    state: raw.state as RemotePeerState,
    projectCount: raw.projectCount as number,
    createdAt: raw.createdAt as string,
    updatedAt: raw.updatedAt as string,
  };
  copyOptional(result, raw, "nodeId", isRemotePeerId, fail);
  copyOptional(result, raw, "color", isRemotePeerColor, fail);
  copyOptional(result, raw, "extensionNotifications", isBoolean, fail);
  copyOptional(result, raw, "preferLan", isBoolean, fail);
  if (raw.route !== undefined) {
    const route = raw.route;
    if (
      !isRecord(route) ||
      (route.current !== "lan" && route.current !== "relay" && route.current !== "offline") ||
      !isBoolean(route.oldRelayStreams) ||
      !isNonNegativeInt(route.lanBytes) ||
      !isNonNegativeInt(route.relayBytes)
    )
      return fail();
    result.route = {
      current: route.current,
      oldRelayStreams: route.oldRelayStreams,
      lanBytes: route.lanBytes,
      relayBytes: route.relayBytes,
    };
  }
  if (raw.shareOrigins !== undefined) {
    if (!Array.isArray(raw.shareOrigins) || raw.shareOrigins.length > 16) fail();
    const shareOrigins: RemotePeerShareOrigin[] = [];
    for (const item of raw.shareOrigins as unknown[]) {
      const parsedOrigin = parseShareOrigin(item);
      if (parsedOrigin === undefined) fail();
      shareOrigins.push(parsedOrigin as RemotePeerShareOrigin);
    }
    result.shareOrigins = shareOrigins;
  }
  if (raw.ssh !== undefined) {
    const ssh = parseSshSummary(raw.ssh);
    if (ssh === undefined) fail();
    result.ssh = ssh as RemotePeerSshSummary;
  }
  if (raw.relayV2 !== undefined) {
    const relayV2 = parseRelayV2Config(raw.relayV2);
    if (relayV2 === undefined) fail();
    result.relayV2 = relayV2 as RemotePeerRelayV2Config;
  }
  copyOptional(result, raw, "supportsPeerPairing", isBoolean, fail);
  copyOptional(result, raw, "supportsSshPeerPairing", isBoolean, fail);
  copyOptional(result, raw, "supportsSelfUpdate", isBoolean, fail);
  copyOptional(result, raw, "supportsProjectlessWorkspaces", isBoolean, fail);
  copyOptional(result, raw, "supportsRelayV2", isBoolean, fail);
  copyOptional(result, raw, "pairedBack", isBoolean, fail);
  if (raw.linkedPeerIds !== undefined) {
    if (!Array.isArray(raw.linkedPeerIds) || raw.linkedPeerIds.length > 128) fail();
    const linkedPeerIds: string[] = [];
    for (const item of raw.linkedPeerIds as unknown[]) {
      if (!isRemotePeerId(item)) fail();
      linkedPeerIds.push(item as string);
    }
    result.linkedPeerIds = linkedPeerIds;
  }
  copyOptional(result, raw, "latencyMs", isNonNegativeInt, fail);
  copyOptional(result, raw, "version", isStringMax(128), fail);
  copyOptional(result, raw, "platform", isStringMax(64), fail);
  copyOptional(result, raw, "hostname", isStringMax(255), fail);
  copyOptional(result, raw, "homeDir", isStringMax(4096), fail);
  copyOptional(result, raw, "lastError", isStringMax(1000), fail);
  if (raw.upgrade !== undefined) {
    const upgrade = parseUpgradeState(raw.upgrade);
    if (upgrade === undefined) fail();
    result.upgrade = upgrade as RemotePeerUpgradeState;
  }
  return result;
}

export function parseRemotePeerListResultWithSsh(value: unknown): RemotePeerListResultWithSsh {
  if (!isRecord(value) || !Array.isArray(value.peers)) {
    throw new TypeError("Invalid remote peer list result");
  }
  if (value.localNodeId !== undefined && !isRemotePeerId(value.localNodeId)) {
    throw new TypeError("Invalid remote peer list result");
  }
  if (value.localHostname !== undefined && !isStringWithLength(value.localHostname, 0, 255)) {
    throw new TypeError("Invalid remote peer list result");
  }
  if (
    value.localDefaultHostname !== undefined &&
    !isStringWithLength(value.localDefaultHostname, 0, 255)
  ) {
    throw new TypeError("Invalid remote peer list result");
  }
  if (
    value.localCustomName !== undefined &&
    value.localCustomName !== null &&
    !isStringWithLength(value.localCustomName, 0, 120)
  ) {
    throw new TypeError("Invalid remote peer list result");
  }
  if (value.localPlatform !== undefined && !isStringWithLength(value.localPlatform, 0, 64)) {
    throw new TypeError("Invalid remote peer list result");
  }
  if (value.localVersion !== undefined && !isStringWithLength(value.localVersion, 0, 128)) {
    throw new TypeError("Invalid remote peer list result");
  }
  if (
    value.latestVersion !== undefined &&
    value.latestVersion !== null &&
    !isStringWithLength(value.latestVersion, 0, 128)
  ) {
    throw new TypeError("Invalid remote peer list result");
  }
  if (value.localClient !== undefined && typeof value.localClient !== "boolean") {
    throw new TypeError("Invalid remote peer list result");
  }
  const peers = value.peers.map((item) => parseRemotePeerSummaryWithSsh(item));
  return {
    peers,
    ...(value.localNodeId !== undefined ? { localNodeId: value.localNodeId } : {}),
    ...(value.localHostname !== undefined ? { localHostname: value.localHostname } : {}),
    ...(value.localDefaultHostname !== undefined
      ? { localDefaultHostname: value.localDefaultHostname }
      : {}),
    ...(value.localCustomName !== undefined ? { localCustomName: value.localCustomName } : {}),
    ...(value.localPlatform !== undefined ? { localPlatform: value.localPlatform } : {}),
    ...(value.localVersion !== undefined ? { localVersion: value.localVersion } : {}),
    ...(value.latestVersion !== undefined ? { latestVersion: value.latestVersion } : {}),
    ...(value.localClient !== undefined ? { localClient: value.localClient } : {}),
  };
}

export function parseSshListConfigHostsResult(value: unknown): RemotePeerSshListConfigHostsResult {
  if (!isRecord(value) || !Array.isArray(value.hosts)) {
    return { hosts: [] };
  }
  const hosts: RemotePeerSshConfigHost[] = [];
  for (const item of value.hosts) {
    if (
      !isRecord(item) ||
      typeof item.alias !== "string" ||
      item.alias.trim() === "" ||
      item.alias.length > 255
    ) {
      continue;
    }
    const entry: RemotePeerSshConfigHost = { alias: item.alias };
    if (isStringWithLength(item.hostName, 1, 255)) entry.hostName = item.hostName;
    if (isStringWithLength(item.user, 1, 128)) entry.user = item.user;
    if (isValidPortNumber(item.port)) entry.port = item.port;
    if (isStringWithLength(item.identityFile, 1, 1024)) {
      entry.identityFile = item.identityFile;
    }
    hosts.push(entry);
  }
  return { hosts };
}

export function parseSshTestResult(value: unknown): RemotePeerSshTestResult {
  const fail = (): never => {
    throw new TypeError("Invalid SSH test result");
  };
  if (
    !isRecord(value) ||
    typeof value.ok !== "boolean" ||
    typeof value.codexhostInstalled !== "boolean"
  ) {
    fail();
  }
  const raw = value as Record<string, unknown>;
  const result: RemotePeerSshTestResult = {
    ok: raw.ok as boolean,
    codexhostInstalled: raw.codexhostInstalled as boolean,
  };
  copyOptional(result, raw, "version", isStringMax(128), fail);
  copyOptional(result, raw, "nodeId", isRemotePeerId, fail);
  copyOptional(result, raw, "platform", isStringMax(64), fail);
  copyOptional(result, raw, "hostname", isStringMax(255), fail);
  copyOptional(result, raw, "latencyMs", isNonNegativeInt, fail);
  copyOptional(result, raw, "errorCode", isStringMax(128), fail);
  copyOptional(result, raw, "error", isStringMax(1000), fail);
  return result;
}

export function parseSshInstallResult(value: unknown): RemotePeerSshInstallResult {
  const fail = (): never => {
    throw new TypeError("Invalid SSH install result");
  };
  if (!isRecord(value) || typeof value.ok !== "boolean") {
    fail();
  }
  const raw = value as Record<string, unknown>;
  const result: RemotePeerSshInstallResult = {
    ok: raw.ok as boolean,
  };
  copyOptional(result, raw, "version", isStringMax(128), fail);
  copyOptional(result, raw, "message", isStringMax(1000), fail);
  return result;
}

function parseEditableSsh(value: unknown): RemotePeerEditableSsh | undefined {
  if (
    !isRecord(value) ||
    !isStringWithLength(value.host, 1, 255) ||
    !isSshAuthMode(value.authMode)
  ) {
    return undefined;
  }
  if (value.port !== undefined && !isValidPortNumber(value.port)) return undefined;
  if (value.user !== undefined && !isStringWithLength(value.user, 1, 128)) return undefined;
  if (value.identityFile !== undefined && !isStringWithLength(value.identityFile, 1, 1024)) {
    return undefined;
  }
  if (value.remoteDataDir !== undefined && !isStringWithLength(value.remoteDataDir, 1, 1024)) {
    return undefined;
  }
  if (value.keyInstalled !== undefined && typeof value.keyInstalled !== "boolean") {
    return undefined;
  }
  if (
    value.managedIdentityFile !== undefined &&
    !isStringWithLength(value.managedIdentityFile, 1, 1024)
  ) {
    return undefined;
  }
  if (value.sshIntroduced !== undefined && typeof value.sshIntroduced !== "boolean") {
    return undefined;
  }
  return {
    host: value.host,
    authMode: value.authMode,
    ...(value.port !== undefined ? { port: value.port } : {}),
    ...(value.user !== undefined ? { user: value.user } : {}),
    ...(value.identityFile !== undefined ? { identityFile: value.identityFile } : {}),
    ...(value.remoteDataDir !== undefined ? { remoteDataDir: value.remoteDataDir } : {}),
    ...(value.keyInstalled !== undefined ? { keyInstalled: value.keyInstalled } : {}),
    ...(value.managedIdentityFile !== undefined
      ? { managedIdentityFile: value.managedIdentityFile }
      : {}),
    ...(value.sshIntroduced !== undefined ? { sshIntroduced: value.sshIntroduced } : {}),
  };
}

/** Validate and normalize a `RemotePeerEditableResult` payload without Zod. */
export function parseRemotePeerEditableResult(value: unknown): RemotePeerEditableResult {
  const fail = (): never => {
    throw new TypeError("Invalid remote peer editable result");
  };
  if (
    !isRecord(value) ||
    !isRemotePeerId(value.peerId) ||
    !isRemotePeerTransportKind(value.transportKind)
  ) {
    fail();
  }
  const raw = value as Record<string, unknown>;
  const result: RemotePeerEditableResult = {
    peerId: raw.peerId as string,
    transportKind: raw.transportKind as RemotePeerTransportKind,
  };
  copyOptional(result, raw, "extensionNotifications", isBoolean, fail);
  if (raw.connectionUrl !== undefined) {
    if (!isStringWithLength(raw.connectionUrl, 1, 4096)) fail();
    result.connectionUrl = raw.connectionUrl;
  }
  if (raw.origin !== undefined) {
    if (!isStringWithLength(raw.origin, 1, 2048)) fail();
    result.origin = raw.origin;
  }
  if (raw.token !== undefined) {
    if (!isStringWithLength(raw.token, 1, 2048)) fail();
    result.token = raw.token;
  }
  if (raw.relayV2 !== undefined) {
    const relayV2 = parseRelayV2Config(raw.relayV2);
    if (relayV2 === undefined) fail();
    result.relayV2 = relayV2;
  }
  if (raw.ssh !== undefined) {
    const ssh = parseEditableSsh(raw.ssh);
    if (ssh === undefined) fail();
    result.ssh = ssh;
  }
  return result;
}

export function parseSshAuthPromptEvent(value: unknown): RemotePeerSshAuthPromptEvent | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.promptId !== "string" ||
    value.promptId.trim() === "" ||
    value.promptId.length > 128
  ) {
    return null;
  }
  if (!isStringWithLength(value.host, 1, 255)) return null;
  if (!isSshAuthPromptKind(value.kind)) return null;
  if (!isStringWithLength(value.prompt, 1, 1000)) return null;
  if (typeof value.echo !== "boolean") return null;
  if (value.sessionId !== undefined && !isStringWithLength(value.sessionId, 1, 128)) return null;
  if (value.peerId !== undefined && !isRemotePeerId(value.peerId)) return null;
  return {
    promptId: value.promptId,
    host: value.host,
    kind: value.kind,
    prompt: value.prompt,
    echo: value.echo,
    ...(value.sessionId !== undefined ? { sessionId: value.sessionId } : {}),
    ...(value.peerId !== undefined ? { peerId: value.peerId } : {}),
  };
}
