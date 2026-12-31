import type * as c from "@codexhost/shared-contracts";
import type { PeerHostClient } from "./peer-host-client.ts";
import {
  classifyPeerTransport,
  isRelayV2PeerRecord,
  isSshPeerRecord,
  type PeerRecord,
} from "./peer-host-store.ts";
import type { PeerRelayV2Tunnel } from "./peer-relay-v2-tunnel.ts";
import type { SshTunnel } from "./peer-ssh-tunnel.ts";
import { RpcError } from "./transport.ts";
import {
  formatRelayV2AccessUrl,
  normalizeRelayV2BaseUrl,
  OFFICIAL_RELAY_V2_URL,
  OFFICIAL_RELAY_V2_WEB_ENTRY_URL,
  toNavigableRelayWebEntryUrl,
} from "./remote-relay-v2/links.ts";

const EXTERNAL_SHARE_ORIGIN_KINDS: ReadonlySet<c.RemotePeerShareOriginKind> = new Set([
  "public",
  "relay",
  "tailscale-funnel",
  "tailscale-https",
]);

function buildDirectTokenTarget(
  rawOrigin: string,
  token: string,
): { url: string; origin: string } | undefined {
  let parsed: URL;
  try {
    parsed = new URL(rawOrigin);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  if (parsed.username !== "" || parsed.password !== "") return undefined;
  return {
    origin: parsed.origin,
    url: `${parsed.origin}/#token=${encodeURIComponent(token)}`,
  };
}

function buildRelayV2Target(
  relayV2: c.RemotePeerRelayV2Config,
  token: string,
  name: string,
  preferredWebEntryUrl?: string,
): { url: string; origin: string; transportKind: "relay-v2" } {
  const normalizedRelay = normalizeRelayV2BaseUrl(relayV2.relayUrl);
  const navigableRelayUrl = toNavigableRelayWebEntryUrl(relayV2.relayUrl);
  const navigableRelayBase = toNavigableRelayWebEntryUrl(normalizedRelay);
  let webEntryUrl: string;
  if (preferredWebEntryUrl !== undefined) {
    try {
      webEntryUrl = toNavigableRelayWebEntryUrl(preferredWebEntryUrl);
    } catch {
      webEntryUrl =
        navigableRelayBase.toLowerCase() === OFFICIAL_RELAY_V2_URL
          ? OFFICIAL_RELAY_V2_WEB_ENTRY_URL
          : navigableRelayUrl;
    }
  } else if (navigableRelayBase.toLowerCase() === OFFICIAL_RELAY_V2_URL) {
    const search = new URL(navigableRelayUrl).search;
    webEntryUrl = `${OFFICIAL_RELAY_V2_WEB_ENTRY_URL}${search}`;
  } else {
    webEntryUrl = navigableRelayUrl;
  }
  const url = formatRelayV2AccessUrl({
    webEntryUrl,
    relayUrl: normalizedRelay,
    hostId: relayV2.hostId,
    key: token,
    pin: relayV2.pin,
    name,
  });
  return {
    url,
    origin: new URL(url).origin,
    transportKind: "relay-v2",
  };
}

function transportKindForShareOrigin(kind: c.RemotePeerShareOriginKind): c.RemotePeerTransportKind {
  switch (kind) {
    case "lan":
      return "lan";
    case "relay":
      return "relay";
    case "tailscale-funnel":
    case "tailscale-https":
      return "tailscale";
    case "public":
      return "custom";
  }
}

function resolveShareOriginTarget(
  shareOrigins: readonly c.RemotePeerShareOrigin[] | undefined,
  record: PeerRecord,
  allowedKinds?: ReadonlySet<c.RemotePeerShareOriginKind>,
): { url: string; origin: string; transportKind: c.RemotePeerTransportKind } | undefined {
  for (const entry of shareOrigins ?? []) {
    if (allowedKinds !== undefined && !allowedKinds.has(entry.kind)) continue;
    if (entry.relayV2 !== undefined) {
      return buildRelayV2Target(entry.relayV2, record.token, record.name, entry.origin);
    }
    const direct = buildDirectTokenTarget(entry.origin, record.token);
    if (direct !== undefined) {
      return {
        ...direct,
        transportKind: transportKindForShareOrigin(entry.kind),
      };
    }
  }
  return undefined;
}

async function ensureConnectedForSwitch(
  client: PeerHostClient,
  signal?: AbortSignal,
): Promise<"ready" | "auth-error" | "offline"> {
  if (client.isHttpReady) return "ready";
  try {
    await client.probe(signal);
  } catch {
    // probe() updates client.state and client.lastError.
  }
  if (client.state === "auth-error") return "auth-error";
  return client.isHttpReady ? "ready" : "offline";
}

export interface ResolvePeerSwitchTargetOptions {
  readonly client: PeerHostClient;
  readonly tunnel?: SshTunnel | undefined;
  readonly relayV2Tunnel?: PeerRelayV2Tunnel | undefined;
  readonly isLocalClient: boolean;
  readonly signal?: AbortSignal | undefined;
}

/**
 * Resolve a navigable Web URL for switching directly to a paired remote peer.
 *
 * Access tokens are placed only in URL fragments (`#token=` or Relay v2 `#2.<blob>` / `#v=2&...`),
 * and loopback tunnel targets (SSH or Relay v2) are returned only when the caller itself is
 * connected locally.
 */
export async function resolvePeerSwitchTarget({
  client,
  tunnel,
  relayV2Tunnel,
  isLocalClient,
  signal,
}: ResolvePeerSwitchTargetOptions): Promise<c.RemotePeerSwitchTargetResult> {
  const { record } = client;
  if (!record.enabled) {
    return {
      ok: false,
      reason: "disabled",
      error: "Remote computer is disabled",
    };
  }
  if (client.state === "auth-error") {
    return {
      ok: false,
      reason: "auth-error",
      error: client.lastError ?? "Remote computer rejected the access token",
    };
  }

  if (isSshPeerRecord(record)) {
    if (isLocalClient) {
      let tunnelError: string | undefined;
      let port = tunnel?.livePort();
      if (port === undefined && tunnel !== undefined) {
        try {
          await tunnel.ensureConnected(signal, { interactive: false });
        } catch (error) {
          tunnelError = error instanceof Error ? error.message : String(error);
        }
        port = tunnel.livePort();
      }
      if (port !== undefined) {
        const nextState = await ensureConnectedForSwitch(client, signal);
        if (nextState === "auth-error") {
          return {
            ok: false,
            reason: "auth-error",
            error: client.lastError ?? "Remote computer rejected the access token",
          };
        }
        const livePort = tunnel?.livePort() ?? port;
        if (nextState === "ready" && livePort !== undefined) {
          const latestRecord = client.record;
          const localOrigin = `http://127.0.0.1:${String(livePort)}`;
          return {
            ok: true,
            url: `${localOrigin}/#token=${encodeURIComponent(latestRecord.token)}`,
            origin: localOrigin,
            transportKind: "ssh",
            viaLocalTunnel: true,
          };
        }
      }
      if (client.isHttpReady) {
        const external = resolveShareOriginTarget(
          client.manifest?.shareOrigins,
          client.record,
          EXTERNAL_SHARE_ORIGIN_KINDS,
        );
        if (external !== undefined) {
          return {
            ok: true,
            ...external,
            viaLocalTunnel: false,
          };
        }
      }
      return {
        ok: false,
        reason: tunnel !== undefined ? "tunnel-unavailable" : "offline",
        error: tunnelError ?? client.lastError ?? "SSH tunnel is not connected",
      };
    }

    const sshRemoteState = await ensureConnectedForSwitch(client, signal);
    if (sshRemoteState === "auth-error") {
      return {
        ok: false,
        reason: "auth-error",
        error: client.lastError ?? "Remote computer rejected the access token",
      };
    }
    if (sshRemoteState !== "ready") {
      return {
        ok: false,
        reason: "offline",
        error: client.lastError ?? "Remote computer is offline",
      };
    }
    const shareTarget = resolveShareOriginTarget(client.manifest?.shareOrigins, client.record);
    if (shareTarget !== undefined) {
      return {
        ok: true,
        ...shareTarget,
        viaLocalTunnel: false,
      };
    }
    return {
      ok: false,
      reason: "requires-remote-access",
      error: "Enable remote access on this computer to open it from another device",
    };
  }

  if (isRelayV2PeerRecord(record)) {
    if (record.relayV2 === undefined) {
      return {
        ok: false,
        reason: "unsupported",
        error: "Relay v2 peer configuration is missing",
      };
    }
    if (isLocalClient && relayV2Tunnel !== undefined) {
      let port = relayV2Tunnel.livePort();
      if (port === undefined) {
        try {
          await relayV2Tunnel.ensureConnected(signal);
        } catch (error) {
          const isAuthError = error instanceof RpcError && error.code === "remote/auth-error";
          return {
            ok: false,
            reason: isAuthError ? "auth-error" : "offline",
            error:
              error instanceof Error
                ? error.message
                : (client.lastError ?? "Relay v2 tunnel is not connected"),
          };
        }
        port = relayV2Tunnel.livePort();
      }
      if (port !== undefined) {
        const nextState = await ensureConnectedForSwitch(client, signal);
        if (nextState === "auth-error") {
          return {
            ok: false,
            reason: "auth-error",
            error: client.lastError ?? "Remote computer rejected the access token",
          };
        }
        const livePort = relayV2Tunnel.livePort() ?? port;
        if (nextState === "ready" && livePort !== undefined) {
          const latestRecord = client.record;
          const localOrigin = `http://127.0.0.1:${String(livePort)}`;
          return {
            ok: true,
            url: `${localOrigin}/#token=${encodeURIComponent(latestRecord.token)}`,
            origin: localOrigin,
            transportKind: "relay-v2",
            viaLocalTunnel: true,
          };
        }
        return {
          ok: false,
          reason: "offline",
          error: client.lastError ?? "Remote computer is offline",
        };
      }
      return {
        ok: false,
        reason: "offline",
        error: client.lastError ?? "Relay v2 tunnel is not connected",
      };
    }

    const nextState = await ensureConnectedForSwitch(client, signal);
    if (nextState === "auth-error") {
      return {
        ok: false,
        reason: "auth-error",
        error: client.lastError ?? "Remote computer rejected the access token",
      };
    }
    if (nextState !== "ready") {
      return {
        ok: false,
        reason: "offline",
        error: client.lastError ?? "Remote computer is offline",
      };
    }
    return {
      ok: true,
      ...buildRelayV2Target(record.relayV2, record.token, record.name),
      viaLocalTunnel: false,
    };
  }

  const nextState = await ensureConnectedForSwitch(client, signal);
  if (nextState === "auth-error") {
    return {
      ok: false,
      reason: "auth-error",
      error: client.lastError ?? "Remote computer rejected the access token",
    };
  }
  if (nextState !== "ready") {
    return {
      ok: false,
      reason: "offline",
      error: client.lastError ?? "Remote computer is offline",
    };
  }

  const direct = buildDirectTokenTarget(record.origin, record.token);
  if (direct === undefined) {
    return {
      ok: false,
      reason: "unsupported",
      error: "Remote computer address cannot be opened directly",
    };
  }
  return {
    ok: true,
    ...direct,
    transportKind: classifyPeerTransport(record.origin).transportKind,
    viaLocalTunnel: false,
  };
}
