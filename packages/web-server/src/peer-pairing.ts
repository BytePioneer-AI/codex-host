import type * as c from "@codexhost/shared-contracts";
import type { PeerHostClient } from "./peer-host-client.ts";
import { isRelayV2PeerRecord, isSshPeerRecord, parsePeerUrl } from "./peer-host-store.ts";

type PeerShare = { origin: string; token: string; name: string };
type PairingIssue = { error: string; status?: "failed" | "skipped" };

export type ResolvePeerSelfShare = (preferredOrigin?: string) => Promise<PeerShare | PairingIssue>;

const SELF_ORIGIN_KINDS = [
  "public",
  "relay",
  "tailscale-funnel",
  "tailscale-https",
  "lan",
] as const;

export function collectPeerShareOrigins(
  urls: readonly c.WebNetworkAccessUrl[],
): c.RemotePeerShareOrigin[] {
  const origins = new Map<string, c.RemotePeerShareOrigin>();
  for (const kind of SELF_ORIGIN_KINDS) {
    for (const entry of urls) {
      if (entry.kind !== kind) continue;
      if (entry.kind === "relay" && entry.url.includes("#v=2&")) continue;
      try {
        const { origin } = parsePeerUrl(entry.url);
        if (!origins.has(origin)) origins.set(origin, { origin, kind });
      } catch {
        // Ignore invalid or non-shareable URLs.
      }
    }
  }
  return [...origins.values()];
}

export function resolvePeerSelfOrigin(
  urls: readonly c.WebNetworkAccessUrl[],
  preferredOrigin: string | undefined,
  loopbackFallback?: string,
): { origin: string } | { error: string } {
  const origins = collectPeerShareOrigins(urls).map(({ origin }) => origin);
  if (origins.length === 0 && loopbackFallback !== undefined) origins.push(loopbackFallback);
  if (preferredOrigin !== undefined) {
    try {
      const origin = parsePeerUrl(preferredOrigin, { allowLoopback: true }).origin;
      if (origins.includes(origin)) return { origin };
    } catch {
      // Reject invalid or unadvertised origins without echoing them.
    }
    return { error: "The requested address is not a shareable address of this Host" };
  }
  const origin = origins[0];
  return origin === undefined
    ? { error: "This Host has no shareable network address" }
    : { origin };
}

function resolveIntroducedPeerShare(
  peer: PeerHostClient,
  preferredOrigin: string | undefined,
): PeerShare | PairingIssue {
  const { origin, token, name } = peer.record;
  const candidates = peer.manifest?.shareOrigins ?? [];
  const tunneled = isSshPeerRecord(peer.record) || isRelayV2PeerRecord(peer.record);
  if (preferredOrigin !== undefined) {
    if (
      (!tunneled && preferredOrigin === origin) ||
      candidates.some((c) => c.origin === preferredOrigin)
    ) {
      return { origin: preferredOrigin, token, name };
    }
    return {
      error: "The requested address is not a shareable address of the introduced Host",
    };
  }
  if (!tunneled) return { origin, token, name };
  const advertised = candidates[0];
  return advertised
    ? { origin: advertised.origin, token, name }
    : {
        status: "skipped",
        error:
          "SSH host has no shareable network address (enable Relay, Tailscale, Public URL, or LAN access on that host to allow incoming connections)",
      };
}

const PAIRING_CONCURRENCY = 8;
type PairingJob = {
  targetPeerId: string;
  target: PeerHostClient | undefined;
  introducedHost: "local" | string;
  introduced: PeerHostClient | "local" | undefined;
  mode?: c.RemotePeerSyncLinkMode | undefined;
  origin?: string | undefined;
};

async function inBatches<T>(items: readonly T[], run: (item: T) => Promise<unknown>) {
  for (let i = 0; i < items.length; i += PAIRING_CONCURRENCY) {
    await Promise.all(items.slice(i, i + PAIRING_CONCURRENCY).map(run));
  }
}

function unavailable(target: PeerHostClient): string | undefined {
  if (!target.isHttpReady) return "Remote peer is not connected";
  if (target.manifest?.capabilities?.peerPairing !== 1)
    return "Remote peer does not support pairing";
  return undefined;
}

const PAIRING_REDACTED_ERROR = "Peer pairing failed (details redacted)";
const SENSITIVE_ERROR_PATTERNS = [
  /\bbearer\s+\S+/iu,
  /[#?&]token=[^&\s#]+/iu,
  /\bhttps?:\/\/[^/\s@]+:[^/\s@]+@/iu,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/iu,
];

export function sanitizePairingError(error: string, secrets: ReadonlySet<string>): string {
  if (SENSITIVE_ERROR_PATTERNS.some((pattern) => pattern.test(error))) {
    return PAIRING_REDACTED_ERROR;
  }
  for (const token of secrets) {
    if (!token) continue;
    if (
      error.includes(token) ||
      error.includes(encodeURIComponent(token)) ||
      error.includes(new URLSearchParams({ token }).toString().slice(6))
    ) {
      return PAIRING_REDACTED_ERROR;
    }
  }
  return error.slice(0, 1000);
}

type SshPairingOptions = {
  peerModes: c.RemotePeerSyncMeshParams["peerModes"];
  resolveSshTarget: (
    peer: PeerHostClient,
    ssh: c.RemotePeerSshConfig,
  ) => Promise<c.RemotePeerIntroducedSshTarget>;
  authorizeSshKey: (
    peer: PeerHostClient,
    ssh: c.RemotePeerSshConfig,
    publicKey: string,
  ) => Promise<void>;
  signal: AbortSignal | undefined;
};

function sshIntroducer(
  options: SshPairingOptions & {
    isActivePeer: (peer: PeerHostClient) => boolean;
  },
) {
  const resolvedTargets = new Map<PeerHostClient, Promise<c.RemotePeerIntroducedSshTarget>>();
  const authorizations = new Map<PeerHostClient, Promise<void>>();
  return async (
    target: PeerHostClient,
    introduced: PeerHostClient,
  ): Promise<c.RemotePeerPairingStatus> => {
    const record = introduced.record;
    if (!isSshPeerRecord(record) || !record.ssh)
      throw new Error("SSH auto-pairing requires an SSH peer");
    if (target.manifest?.capabilities?.sshPeerPairing !== 1) {
      throw new Error(
        "Remote peer does not support SSH auto-pairing. Upgrade it or use an address connection.",
      );
    }
    const assertActive = () => {
      options.signal?.throwIfAborted();
      if (
        !options.isActivePeer(target) ||
        !options.isActivePeer(introduced) ||
        introduced.record !== record
      ) {
        throw new Error("Remote peer changed during SSH auto-pairing");
      }
    };
    let resolution = resolvedTargets.get(introduced);
    if (!resolution) {
      resolution = options.resolveSshTarget(introduced, record.ssh);
      resolvedTargets.set(introduced, resolution);
    }
    const ssh = await resolution;
    assertActive();
    const expectedNodeId = introduced.manifest?.nodeId ?? record.nodeId;
    const prepared = await target.prepareSshIntroduce({ ssh, expectedNodeId }, options.signal);
    if (prepared.status === "existing") return "existing";
    if (!prepared.publicKey || !prepared.keyId)
      throw new Error("Remote peer returned an invalid SSH preparation result");
    const { ssh: config } = record;
    const { publicKey } = prepared;
    // Serialize writes to each host so two appends cannot race in authorized_keys.
    const authorize = (authorizations.get(introduced) ?? Promise.resolve())
      .catch(() => {})
      .then(() => {
        assertActive();
        return options.authorizeSshKey(introduced, config, publicKey);
      });
    authorizations.set(introduced, authorize);
    await authorize;
    assertActive();
    return (
      await target.introduce(
        {
          transportKind: "ssh",
          ssh,
          keyId: prepared.keyId,
          expectedNodeId,
          name: record.name,
          color: record.color,
        },
        options.signal,
      )
    ).status;
  };
}

export async function syncPeerMesh(
  options: SshPairingOptions & {
    targets: PeerHostClient[];
    /** On add, only form links involving the new peer; never re-pair existing peers to each other. */
    anchor?: PeerHostClient | undefined;
    links?: readonly c.RemotePeerSyncLink[] | undefined;
    peerById?: ((peerId: string) => PeerHostClient | undefined) | undefined;
    includeSelf: boolean;
    includeMesh: boolean;
    selfOrigin: string | undefined;
    peerOrigins: c.RemotePeerSyncMeshParams["peerOrigins"];
    localNodeId: string | undefined;
    resolveSelfShare: ResolvePeerSelfShare | undefined;
    isActivePeer: (peer: PeerHostClient) => boolean;
    peerTokens: () => string[];
    changed: (target: PeerHostClient) => void;
  },
): Promise<c.RemotePeerPairingReport> {
  const { targets, anchor, peerOrigins, peerModes } = options;
  const introduceSsh = sshIntroducer(options);
  const jobs: PairingJob[] = [];
  if (options.links !== undefined && !anchor) {
    const lookupPeer = (peerId: string) =>
      options.peerById?.(peerId) ?? targets.find((client) => client.record.peerId === peerId);
    const seen = new Set<string>();
    for (const link of options.links) {
      if (link.targetPeerId === link.introducedHost) continue;
      const key = `${link.targetPeerId}\0${link.introducedHost}`;
      if (seen.has(key)) continue;
      seen.add(key);
      jobs.push({
        targetPeerId: link.targetPeerId,
        target: lookupPeer(link.targetPeerId),
        introducedHost: link.introducedHost,
        introduced: link.introducedHost === "local" ? "local" : lookupPeer(link.introducedHost),
        mode: link.mode,
        origin: link.origin,
      });
    }
  } else {
    const selfTargets = options.includeSelf ? (anchor ? [anchor] : targets) : [];
    for (const target of selfTargets) {
      jobs.push({
        targetPeerId: target.record.peerId,
        target,
        introducedHost: "local",
        introduced: "local",
      });
    }
    if (options.includeMesh) {
      for (const [i, target] of targets.entries()) {
        const others = anchor ? [anchor] : targets.slice(i + 1);
        for (const other of others) {
          jobs.push(
            {
              targetPeerId: target.record.peerId,
              target,
              introducedHost: other.record.peerId,
              introduced: other,
            },
            {
              targetPeerId: other.record.peerId,
              target: other,
              introducedHost: target.record.peerId,
              introduced: target,
            },
          );
        }
      }
    }
  }

  const secrets = new Set(options.peerTokens());
  const selfShares = new Map<
    string | undefined,
    Awaited<ReturnType<ResolvePeerSelfShare>> | undefined
  >();
  const requestedSelfOrigins = new Set<string | undefined>();
  for (const job of jobs) {
    if (
      job.introduced === "local" &&
      job.target !== undefined &&
      options.isActivePeer(job.target) &&
      unavailable(job.target) === undefined
    ) {
      requestedSelfOrigins.add(job.origin ?? options.selfOrigin);
    }
  }
  for (const requestedOrigin of requestedSelfOrigins) {
    let resolved: Awaited<ReturnType<ResolvePeerSelfShare>> | undefined;
    try {
      resolved = await options.resolveSelfShare?.(requestedOrigin);
    } catch {
      resolved = { error: "Could not resolve this Host's shareable connection" };
    }
    if (resolved && "token" in resolved) secrets.add(resolved.token);
    selfShares.set(requestedOrigin, resolved);
  }

  const results: c.RemotePeerPairingStep[] = [];
  const refreshed = new Set<PeerHostClient>();
  await inBatches(
    jobs.map((job, i) => ({ ...job, i })),
    async ({
      targetPeerId,
      target,
      introducedHost,
      introduced,
      mode: linkMode,
      origin: linkOrigin,
      i,
    }) => {
      const requestedSelfOrigin = linkOrigin ?? options.selfOrigin;
      const selfShare = introduced === "local" ? selfShares.get(requestedSelfOrigin) : undefined;
      const introducedRecord =
        introduced === "local" || introduced === undefined ? undefined : introduced.record;
      const step = {
        targetPeerId,
        targetName: target?.record.name ?? targetPeerId,
        introducedHost,
        introducedName:
          introduced === "local"
            ? selfShare && "name" in selfShare
              ? selfShare.name
              : "Local Host"
            : (introducedRecord?.name ?? introducedHost),
      };
      if (!target || !options.isActivePeer(target)) {
        results[i] = { ...step, status: "skipped", error: "Remote peer is no longer available" };
        return;
      }
      const reason = unavailable(target);
      if (reason !== undefined) {
        results[i] = { ...step, status: "skipped", error: reason };
        return;
      }
      if (introduced !== "local") {
        if (!introduced || !options.isActivePeer(introduced) || !introduced.record.token) {
          results[i] = {
            ...step,
            status: "skipped",
            error: "Introduced peer is no longer available",
          };
          return;
        }
      }
      const peerId = introducedRecord?.peerId;
      const mode =
        linkMode ??
        (peerId !== undefined && peerModes && Object.hasOwn(peerModes, peerId)
          ? peerModes[peerId]
          : undefined);
      if (mode === "outbound-only") {
        results[i] = {
          ...step,
          status: "skipped",
          error: "Host is set to outbound-only for this sync",
        };
        return;
      }
      if (mode === "ssh") {
        if (introduced === "local") {
          results[i] = {
            ...step,
            status: "failed",
            error: "Local host cannot be introduced via SSH mode",
          };
          return;
        }
        try {
          const status = await introduceSsh(target, introduced);
          results[i] = { ...step, status };
          refreshed.add(target);
        } catch (error) {
          results[i] = {
            ...step,
            status: "failed",
            error: sanitizePairingError(
              error instanceof Error ? error.message : "SSH auto-pairing failed",
              secrets,
            ),
          };
        }
        return;
      }
      const preferredPeerOrigin =
        linkOrigin ??
        (introduced !== "local" &&
        peerOrigins &&
        Object.hasOwn(peerOrigins, introduced.record.peerId)
          ? peerOrigins[introduced.record.peerId]
          : undefined);
      const share =
        introduced === "local"
          ? selfShare
          : resolveIntroducedPeerShare(introduced, preferredPeerOrigin);
      if (!share || "error" in share) {
        results[i] = {
          ...step,
          status: share?.status ?? "failed",
          error: sanitizePairingError(
            share?.error ?? "This Host has no shareable connection",
            secrets,
          ),
        };
        return;
      }
      secrets.add(share.token);
      secrets.add(target.record.token);
      const nodeId =
        introduced === "local"
          ? options.localNodeId
          : (introduced.manifest?.nodeId ?? introduced.record.nodeId);
      const color = introduced === "local" ? undefined : introduced.record.color;
      try {
        const { status } = await target.introduce(
          {
            origin: share.origin,
            token: share.token,
            name: share.name,
            ...(color !== undefined ? { color } : {}),
            ...(nodeId !== undefined ? { expectedNodeId: nodeId } : {}),
          },
          options.signal,
        );
        results[i] = { ...step, status };
        refreshed.add(target);
      } catch (error) {
        const message = error instanceof Error ? error.message : "Peer pairing failed";
        results[i] = {
          ...step,
          status: "failed",
          error: sanitizePairingError(message, secrets),
        };
      }
    },
  );

  await inBatches([...refreshed], async (target) => {
    if (!options.isActivePeer(target)) return;
    await target.probe(options.signal).catch(() => undefined);
    if (options.isActivePeer(target)) options.changed(target);
  });

  for (const token of options.peerTokens()) secrets.add(token);
  for (const result of results) {
    if (result.error !== undefined) {
      result.error = sanitizePairingError(result.error, secrets);
    }
  }
  return { results };
}
