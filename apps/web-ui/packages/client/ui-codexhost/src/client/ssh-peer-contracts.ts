/**
 * SSH remote peer RPC / event contracts and display helpers for the Web UI.
 */
import {
  REMOTE_PEERS_METHODS,
  REMOTE_PEERS_SSH_AUTH_PROMPT_EVENT,
  type RemotePeerColor,
} from "@codexhost/shared-contracts/remote-peers";
import {
  remotePeerSummarySchema,
  type RemotePeerSshAuthMode,
  type RemotePeerSshAuthPrompt,
  type RemotePeerSshConnectParams,
  type RemotePeerSshInstallResult,
  type RemotePeerSshRespondAuthParams,
  type RemotePeerSshSummary,
  type RemotePeerSshTestResult,
  type RemotePeerSummary,
  type RemotePeerTransportKind,
  type SshConfigHostEntry,
} from "@codexhost/shared-contracts";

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
  localPlatform?: string;
  localVersion?: string;
  latestVersion?: string | null;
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

export function formatPeerEndpointDisplay(
  peer: Pick<RemotePeerSummaryWithSsh, "origin" | "transportKind" | "ssh">,
): string {
  if (peer.ssh?.host) {
    return formatSshEndpoint(peer.ssh);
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSshAuthMode(value: unknown): value is RemotePeerSshAuthMode {
  return value === "auto" || value === "key" || value === "password";
}

function parseSshSummary(value: unknown): RemotePeerSshSummary | undefined {
  if (!isRecord(value) || typeof value.host !== "string" || value.host === "") {
    return undefined;
  }
  const authMode: RemotePeerSshAuthMode = isSshAuthMode(value.authMode) ? value.authMode : "auto";
  const result: RemotePeerSshSummary = {
    host: value.host,
    authMode,
  };
  if (typeof value.port === "number" && Number.isInteger(value.port)) {
    result.port = value.port;
  }
  if (typeof value.user === "string" && value.user !== "") {
    result.user = value.user;
  }
  if (typeof value.keyInstalled === "boolean") {
    result.keyInstalled = value.keyInstalled;
  }
  return result;
}

/**
 * Parse a `RemotePeerSummary` while gracefully tolerating `transportKind: "ssh"` and optional `ssh`
 * metadata even before `@codexhost/shared-contracts` adds the SSH enum value.
 */
export function parseRemotePeerSummaryWithSsh(value: unknown): RemotePeerSummaryWithSsh {
  if (!isRecord(value)) {
    throw new TypeError("Invalid remote peer summary");
  }
  const isSsh = value.transportKind === "ssh";
  const ssh = parseSshSummary(value.ssh);
  const baseCandidate = isSsh ? { ...value, transportKind: "custom" } : value;
  const parsed = remotePeerSummarySchema.parse(baseCandidate);
  return {
    ...parsed,
    transportKind: isSsh ? "ssh" : parsed.transportKind,
    ...(ssh !== undefined ? { ssh } : {}),
  };
}

export function parseRemotePeerListResultWithSsh(value: unknown): RemotePeerListResultWithSsh {
  if (!isRecord(value) || !Array.isArray(value.peers)) {
    throw new TypeError("Invalid remote peer list result");
  }
  const peers = value.peers.map((item) => parseRemotePeerSummaryWithSsh(item));
  return {
    peers,
    ...(typeof value.localPlatform === "string" ? { localPlatform: value.localPlatform } : {}),
    ...(typeof value.localVersion === "string" ? { localVersion: value.localVersion } : {}),
    ...(typeof value.latestVersion === "string" || value.latestVersion === null
      ? { latestVersion: value.latestVersion }
      : {}),
  };
}

export function parseSshListConfigHostsResult(value: unknown): RemotePeerSshListConfigHostsResult {
  if (!isRecord(value) || !Array.isArray(value.hosts)) {
    return { hosts: [] };
  }
  const hosts: RemotePeerSshConfigHost[] = [];
  for (const item of value.hosts) {
    if (!isRecord(item) || typeof item.alias !== "string" || item.alias.trim() === "") continue;
    const entry: RemotePeerSshConfigHost = { alias: item.alias };
    if (typeof item.hostName === "string" && item.hostName !== "") entry.hostName = item.hostName;
    if (typeof item.user === "string" && item.user !== "") entry.user = item.user;
    if (typeof item.port === "number" && Number.isInteger(item.port)) entry.port = item.port;
    if (typeof item.identityFile === "string" && item.identityFile !== "") {
      entry.identityFile = item.identityFile;
    }
    hosts.push(entry);
  }
  return { hosts };
}

export function parseSshTestResult(value: unknown): RemotePeerSshTestResult {
  if (!isRecord(value)) {
    throw new TypeError("Invalid SSH test result");
  }
  return {
    ok: value.ok === true,
    codexhostInstalled: value.codexhostInstalled === true,
    ...(typeof value.version === "string" ? { version: value.version } : {}),
    ...(typeof value.nodeId === "string" ? { nodeId: value.nodeId } : {}),
    ...(typeof value.platform === "string" ? { platform: value.platform } : {}),
    ...(typeof value.hostname === "string" ? { hostname: value.hostname } : {}),
    ...(typeof value.latencyMs === "number" ? { latencyMs: value.latencyMs } : {}),
    ...(typeof value.errorCode === "string" ? { errorCode: value.errorCode } : {}),
    ...(typeof value.error === "string" ? { error: value.error } : {}),
  };
}

export function parseSshInstallResult(value: unknown): RemotePeerSshInstallResult {
  if (!isRecord(value)) {
    throw new TypeError("Invalid SSH install result");
  }
  return {
    ok: value.ok === true,
    ...(typeof value.version === "string" ? { version: value.version } : {}),
    ...(typeof value.message === "string" ? { message: value.message } : {}),
  };
}

export function parseSshAuthPromptEvent(value: unknown): RemotePeerSshAuthPromptEvent | null {
  if (!isRecord(value)) return null;
  if (typeof value.promptId !== "string" || value.promptId.trim() === "") return null;
  if (typeof value.host !== "string" || typeof value.prompt !== "string") return null;
  const kind: RemotePeerSshAuthPromptKind =
    value.kind === "host-key" ||
    value.kind === "password" ||
    value.kind === "passphrase" ||
    value.kind === "otp" ||
    value.kind === "generic"
      ? value.kind
      : "generic";
  return {
    promptId: value.promptId,
    host: value.host,
    kind,
    prompt: value.prompt,
    echo: value.echo === true,
    ...(typeof value.sessionId === "string" ? { sessionId: value.sessionId } : {}),
    ...(typeof value.peerId === "string" ? { peerId: value.peerId } : {}),
  };
}
