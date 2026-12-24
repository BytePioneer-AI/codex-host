import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import * as c from "@codexhost/shared-contracts";
import type { ChHostClient } from "./ch-host-client.ts";
import type { RemoteGroupPeer } from "./groups.ts";
import {
  buildGroupPeer,
  buildMemberHostMeta,
  buildSchedulePeer,
  PeerEventChannel,
} from "./peer-host-views.ts";
import type { RemoteSchedulePeer } from "./schedules.ts";
import { PeerChHostClient } from "./peer-ch-host-client.ts";
import { buildEditablePeerResult, executeSshPeerUpdate } from "./peer-host-editable.ts";
import { PeerHostClient } from "./peer-host-client.ts";
import {
  classifyPeerTransport,
  formatRelayV2PeerOrigin,
  formatSshPeerOrigin,
  isOfficialRelayV2Config,
  isRelayV2PeerRecord,
  isSameOfficialRelayV2Binding,
  isSshPeerRecord,
  matchesLocalRelayV2Origin,
  normalizedPeerOrigin,
  parseConnectionLink,
  PeerHostPolicyError,
  resolveAndValidatePeerHost,
  sameRelayV2Identity,
  validateRelayV2UrlPolicy,
  withRelayV2Url,
  type PeerDnsLookup,
  type PeerHostStore,
  type PeerRecord,
} from "./peer-host-store.ts";
import { PeerRelayV2Tunnel } from "./peer-relay-v2-tunnel.ts";
import { OFFICIAL_RELAY_V2_WEB_ENTRY_URL } from "./remote-relay-v2/links.ts";
import {
  fetchRelayV2NodesResult,
  findRelayV2PeerFallbackNodes,
  type RelayV2DirectoryNode,
} from "./remote-relay-v2/nodes.ts";
import { PeerEndpointError } from "./peer-manifest.ts";
import { sanitizePairingError, syncPeerMesh, type ResolvePeerSelfShare } from "./peer-pairing.ts";
import { PendingSshPeerKeys } from "./peer-ssh-pending-keys.ts";
import { SshAskpassBroker } from "./peer-ssh-askpass.ts";
import { readSshConfigHosts, type ReadSshConfigOptions } from "./peer-ssh-config.ts";
import {
  appendRemoteSshAuthorizedKey,
  installRemoteCodexhost,
  normalizeIntroducedSshTarget,
  resolveEffectiveSshTarget,
  installSshAuthorizedKey,
  removeSshKeyFiles,
  runSshHandshake,
  SshTunnel,
  upgradeRemoteCodexhost,
  validateSshConfig,
  type SshHandshakePayload,
  type SshRuntimeOverrides,
} from "./peer-ssh-tunnel.ts";
import type { PeerLatestReleaseCache } from "./peer-latest-release.ts";
import { PeerUpgradeCoordinator } from "./peer-upgrade-coordinator.ts";
import { resolvePeerSwitchTarget } from "./peer-switch-target.ts";
import {
  resolveLocalComputerNameState,
  type LocalComputerNameStore,
} from "./local-computer-name.ts";
import { PeerThreadSource, type PeerThreadProjector } from "./peer-thread-source.ts";
import { translateContentTextParts, translateThreadLinksFromPeer } from "./peer-thread-links.ts";
import { RpcError, type EventHub, type RpcRegistry } from "./transport.ts";
import { requestOf } from "./store.ts";
import type { RemoteSessionCall } from "./remote-session-delivery.ts";

export interface PeerHostManagerOptions {
  /** Allow loopback peer origins (used for local integration tests / explicit dev opt-in). */
  allowLoopback?: boolean;
  /** Persistent stable nodeId identifying this web-server instance across restarts. */
  localNodeId?: string;
  /** Override NDJSON event stream idle timeout in milliseconds. */
  streamIdleTimeoutMs?: number;
  /** Override periodic background manifest refresh interval in milliseconds. */
  manifestRefreshIntervalMs?: number;
  /** Override reconnect grace window before marking a previously connected peer offline. */
  reconnectGraceMs?: number;
  /** Optional placeholder attachment/image projector for Peer thread views. */
  projector?: (threadId: string) => PeerThreadProjector;
  resolveSelfShare?: ResolvePeerSelfShare;
  /** Optional DNS resolver override for peer probe host validation (used in tests). */
  dnsLookup?: PeerDnsLookup;
  /** Optional path to native `codexhost` launcher for `internal ssh-askpass`. */
  launcherPath?: string;
  /** Optional override for `~/.ssh/config` host discovery (used in tests). */
  sshConfigOptions?: ReadSshConfigOptions;
  /** Optional SSH runtime overrides for hermetic tests. */
  sshRuntime?: SshRuntimeOverrides & {
    handshakeImpl?: typeof runSshHandshake;
    installKeyImpl?: typeof installSshAuthorizedKey;
    installRemoteImpl?: typeof installRemoteCodexhost;
    upgradeRemoteImpl?: typeof upgradeRemoteCodexhost;
    allocatePortImpl?: () => Promise<number>;
    waitForReadyImpl?: (port: number, signal: AbortSignal) => Promise<boolean>;
    promptTimeoutMs?: number;
  };
  /** Optional hook attaching to each enabled Peer's realtime channel; returns a cleanup callback. */
  onPeerRealtime?: (hostId: string, realtime: NonNullable<ChHostClient["realtime"]>) => () => void;
  relayPoll?: { intervalMs: number; timeoutMs: number };
  /** Optional cached latest stable release resolver shared across all configured peers. */
  latestRelease?: PeerLatestReleaseCache;
  /** Optional local server version exposed alongside `remote-peers/list`. */
  localVersion?: string;
  /** Override upgrade progress polling timings (used in tests). */
  upgradePoll?: { intervalMs?: number; timeoutMs?: number; terminalClearMs?: number };
  /** Optional official Relay v2 node directory fetcher override (used in tests). */
  fetchRelayV2Nodes?: (
    webEntryUrl: string,
  ) => Promise<{ ok: boolean; nodes: readonly RelayV2DirectoryNode[] }>;
}

const MAX_LINKED_PEER_IDS = 128;

const peerNodeId = (client: PeerHostClient) =>
  client.manifest ? client.manifest.nodeId : client.record.nodeId;

export interface PeerHostRegisterOptions {
  localHostname?: string;
  localNameStore?: LocalComputerNameStore;
  localDelegationAvailable?: () => boolean;
  localHarnesses?: () => Promise<c.DelegationHostHarnessOption[]>;
}

const peerManagersByRpc = new WeakMap<RpcRegistry, PeerHostManager>();

/** Look up the `PeerHostManager` registered on a given `RpcRegistry`, if any. */
export function peerManagerForRpc(rpc: RpcRegistry): PeerHostManager | undefined {
  return peerManagersByRpc.get(rpc);
}

export class PeerHostManager {
  private clients = new Map<string, PeerHostClient>();
  private tunnels = new Map<string, SshTunnel>();
  private relayV2Tunnels = new Map<string, PeerRelayV2Tunnel>();
  private relayV2NodesCache: {
    fetchedAt: number;
    hasSuccess: boolean;
    nodes: readonly RelayV2DirectoryNode[];
  } = {
    fetchedAt: 0,
    hasSuccess: false,
    nodes: [],
  };
  private readonly fetchRelayV2NodesOverride:
    PeerHostManagerOptions["fetchRelayV2Nodes"] | undefined;
  private peerGenerations = new Map<string, number>();
  private reconnectInFlight = new Map<
    string,
    { abort: AbortController; tunnel: SshTunnel; client: PeerHostClient }
  >();
  private sources = new Map<string, PeerThreadSource>();
  private peerHosts = new Map<string, PeerChHostClient>();
  private peerRealtimeCleanups = new Map<string, () => void>();
  private peerGroupCleanups = new Map<string, () => void>();
  private groupChangeListeners = new PeerEventChannel<{ hostId: string; roomId?: string }>();
  private scheduleChangeListeners = new PeerEventChannel<{ hostId: string; scheduleId?: string }>();
  private roleChangeListeners = new PeerEventChannel<{ hostId: string }>();
  private readonly allowLoopback: boolean;
  private readonly localNodeId: string | undefined;
  private readonly streamIdleTimeoutMs: number | undefined;
  private readonly manifestRefreshIntervalMs: number | undefined;
  private readonly reconnectGraceMs: number | undefined;
  private readonly projector: ((threadId: string) => PeerThreadProjector) | undefined;
  private readonly resolveSelfShare: ResolvePeerSelfShare | undefined;
  private readonly dnsLookup: PeerDnsLookup | undefined;
  private readonly sshConfigOptions: ReadSshConfigOptions | undefined;
  private readonly sshRuntime: PeerHostManagerOptions["sshRuntime"];
  private readonly askpass: SshAskpassBroker;
  private readonly pendingSshKeys: PendingSshPeerKeys;
  private readonly relayPoll: NonNullable<PeerHostManagerOptions["relayPoll"]>;
  private readonly onPeerRealtime: PeerHostManagerOptions["onPeerRealtime"];
  private readonly latestRelease: PeerLatestReleaseCache | undefined;
  private readonly localVersion: string | undefined;
  private readonly upgrades: PeerUpgradeCoordinator;
  onChange?: (hostId?: string) => void;
  onPeerRemoved?: (hostId: string) => void;
  onThreadChanged?: (hostId: string, threadId: string) => unknown;
  onThreadInteraction?: (hostId: string, threadId: string) => unknown;
  onThreadStatusChanged?: (hostId: string, threadId: string) => unknown;
  onThreadConfigurationChanged?: (hostId: string, threadId: string) => void;
  onUsageChanged?: (hostId: string, threadId: string) => void;
  onCatalogInspectionChanged?: (hostId: string) => void;
  onSkillsChanged?: (hostId: string) => void;
  onConnection?: (hostId: string, online: boolean) => void;
  onReset?: (hostId: string, epoch: string, full: boolean) => void;

  constructor(
    private store: PeerHostStore,
    private origins: () => Promise<string[]>,
    private events: EventHub,
    options: PeerHostManagerOptions = {},
  ) {
    this.allowLoopback = options.allowLoopback === true;
    this.localNodeId = options.localNodeId;
    this.streamIdleTimeoutMs = options.streamIdleTimeoutMs;
    this.manifestRefreshIntervalMs = options.manifestRefreshIntervalMs;
    this.reconnectGraceMs = options.reconnectGraceMs;
    this.projector = options.projector;
    this.resolveSelfShare = options.resolveSelfShare;
    this.dnsLookup = options.dnsLookup;
    this.sshConfigOptions = options.sshConfigOptions;
    this.sshRuntime = options.sshRuntime;
    this.pendingSshKeys = new PendingSshPeerKeys(store.dataDir.path("ssh-keys"), this.sshRuntime);
    this.relayPoll = options.relayPoll ?? { intervalMs: 500, timeoutMs: 20_000 };
    this.askpass = new SshAskpassBroker(events, {
      launcherPath: options.launcherPath,
      promptTimeoutMs: options.sshRuntime?.promptTimeoutMs,
    });
    this.onPeerRealtime = options.onPeerRealtime;
    this.latestRelease = options.latestRelease;
    this.localVersion = options.localVersion;
    this.fetchRelayV2NodesOverride = options.fetchRelayV2Nodes;
    this.upgrades = new PeerUpgradeCoordinator({
      getClient: (peerId) => this.clients.get(peerId),
      summarize: (client) => this.summarize(client),
      changed: (hostId) => this.changed(hostId),
      peerTokens: () => this.peerTokens(),
      latestVersion: () => this.latestRelease?.peek() ?? null,
      upgradeSshRemote: (client, opts) => {
        if (!client.record.ssh) {
          throw new RpcError("remote/ssh-invalid-config", "SSH peer is missing SSH configuration");
        }
        const upgradeFn = this.sshRuntime?.upgradeRemoteImpl ?? upgradeRemoteCodexhost;
        return upgradeFn(client.record.ssh, {
          ...this.sshRuntime,
          ...this.introducedSshRuntime(client.record),
          askpass: this.askpass,
          peerId: client.record.peerId,
          sessionId: opts.sessionId,
          version: opts.version,
          signal: opts.signal,
        });
      },
      reconnectSshPeer: (peerId, client, opts) =>
        this.reconnectSshPeerClient(peerId, client, {
          interactive: !client.record.sshIntroduced,
          sessionId: opts.sessionId,
          signal: opts.signal,
        }),
      pollIntervalMs: options.upgradePoll?.intervalMs,
      pollTimeoutMs: options.upgradePoll?.timeoutMs,
      terminalClearMs: options.upgradePoll?.terminalClearMs,
    });
    for (const record of store.load()) this.install(record);
  }

  private changed = (hostId?: string) => {
    this.events.emit(c.REMOTE_PEERS_CHANGED_EVENT);
    this.onChange?.(hostId);
  };

  private bumpPeerGeneration(peerId: string): number {
    const next = (this.peerGenerations.get(peerId) ?? 0) + 1;
    this.peerGenerations.set(peerId, next);
    return next;
  }

  private cancelInFlightReconnect(peerId: string): void {
    const active = this.reconnectInFlight.get(peerId);
    if (!active) return;
    this.reconnectInFlight.delete(peerId);
    active.abort.abort();
    active.client.close();
    active.tunnel.close();
  }

  private applySshHandshakeToPeer(
    peerId: string,
    handshake: SshHandshakePayload,
    expectedTunnel?: SshTunnel,
  ): void {
    if (expectedTunnel !== undefined && this.tunnels.get(peerId) !== expectedTunnel) {
      return;
    }
    const active = this.clients.get(peerId);
    if (!active) return;
    const tokenChanged = active.record.token !== handshake.token;
    const nodeChanged = handshake.nodeId !== undefined && active.record.nodeId !== handshake.nodeId;
    if (
      active.record.sshIntroduced &&
      active.record.nodeId !== undefined &&
      handshake.nodeId !== undefined &&
      nodeChanged
    ) {
      throw new RpcError(
        "remote/ssh-identity-changed",
        "Introduced SSH peer did not match the expected nodeId",
      );
    }
    if (!tokenChanged && !nodeChanged) return;
    active.record = {
      ...active.record,
      token: handshake.token,
      ...(handshake.nodeId !== undefined ? { nodeId: handshake.nodeId } : {}),
      updatedAt: new Date().toISOString(),
    };
    this.store.save(this.records());
  }

  private resolveDirectSshHost = async (host: string): Promise<string> => {
    const url = new URL(`http://${host.includes(":") ? `[${host}]` : host}`);
    const [verified] = await resolveAndValidatePeerHost(url, {
      allowLoopback: this.allowLoopback,
      dnsLookup: this.dnsLookup,
    });
    if (!verified) throw new PeerHostPolicyError("SSH host address could not be resolved");
    return verified.address;
  };

  private introducedSshRuntime(record: PeerRecord): SshRuntimeOverrides {
    return record.sshIntroduced
      ? { directIdentity: true, resolveDirectHost: this.resolveDirectSshHost }
      : {};
  }

  private createTunnel(record: PeerRecord): SshTunnel {
    if (!record.ssh) {
      throw new RpcError("remote/ssh-invalid-config", "SSH peer is missing SSH configuration");
    }
    const created: SshTunnel = new SshTunnel({
      peerId: record.peerId,
      config: record.ssh,
      askpass: this.askpass,
      onHandshake: (handshake) => this.applySshHandshakeToPeer(record.peerId, handshake, created),
      ...this.sshRuntime,
      ...this.introducedSshRuntime(record),
    });
    return created;
  }

  private isOfficialRelayV2Peer(config: c.RemotePeerRelayV2Config): boolean {
    return isOfficialRelayV2Config(config, this.relayV2NodesCache.nodes);
  }

  private async resolveRelayV2FallbackUrls(
    failedRelayUrl: string,
    options?: {
      readonly pin?: string | undefined;
      readonly trustDomain?: "official" | "self-hosted" | undefined;
    },
  ): Promise<readonly string[]> {
    const now = Date.now();
    if (!this.relayV2NodesCache.hasSuccess || now - this.relayV2NodesCache.fetchedAt > 60_000) {
      const fetcher = this.fetchRelayV2NodesOverride ?? fetchRelayV2NodesResult;
      const result = await fetcher(OFFICIAL_RELAY_V2_WEB_ENTRY_URL);
      if (result.ok) {
        this.relayV2NodesCache = {
          fetchedAt: Date.now(),
          hasSuccess: true,
          nodes: result.nodes,
        };
      } else if (now - this.relayV2NodesCache.fetchedAt > 120_000) {
        this.relayV2NodesCache = {
          fetchedAt: 0,
          hasSuccess: false,
          nodes: [],
        };
      }
    }
    return findRelayV2PeerFallbackNodes(failedRelayUrl, this.relayV2NodesCache.nodes, options);
  }

  private createRelayV2Tunnel(record: PeerRecord): PeerRelayV2Tunnel {
    if (!record.relayV2) {
      throw new RpcError(
        "remote/invalid-config",
        "Relay v2 peer is missing Relay v2 configuration",
      );
    }
    const isOfficialPeer = this.isOfficialRelayV2Peer(record.relayV2);
    const createdTunnel = new PeerRelayV2Tunnel({
      relayUrl: record.relayV2.relayUrl,
      hostId: record.relayV2.hostId,
      token: record.token,
      pin: record.relayV2.pin,
      allowLoopback: this.allowLoopback,
      dnsLookup: this.dnsLookup,
      onConnectionStateChanged: () => {
        const ownerPeerId = this.findRelayV2TunnelOwner(createdTunnel);
        if (ownerPeerId === undefined) return;
        const client = this.clients.get(ownerPeerId);
        if (!client || client.state !== "connected") return;
        this.changed(client.hostId);
      },
      ...(isOfficialPeer
        ? {
            resolveFallbackRelayUrls: (failedUrl) =>
              this.resolveRelayV2FallbackUrls(failedUrl, {
                pin: record.relayV2?.pin,
                trustDomain: record.relayV2?.trustDomain,
              }),
            onRelayUrlChanged: (nextRelayUrl) => {
              // Verify ownership against the currently installed tunnel instance before mutating
              // in-memory state and persisting atomically from live client records.
              const ownerPeerId = this.findRelayV2TunnelOwner(createdTunnel);
              if (ownerPeerId === undefined) return;
              const client = this.clients.get(ownerPeerId);
              if (!client || !client.record.relayV2) return;
              if (client.record.relayV2.relayUrl === nextRelayUrl) return;
              client.record = withRelayV2Url(client.record, nextRelayUrl, "official");
              this.store.save(this.records());
              this.changed(client.hostId);
            },
          }
        : {}),
    });
    return createdTunnel;
  }

  private findRelayV2TunnelOwner(target: PeerRelayV2Tunnel): string | undefined {
    for (const [peerId, tunnel] of this.relayV2Tunnels) {
      if (tunnel === target) return peerId;
    }
    return undefined;
  }

  private createClient(
    record: PeerRecord,
    initialManifest?: c.RemotePeerManifest,
    tunnel?: SshTunnel,
    relayV2Tunnel?: PeerRelayV2Tunnel,
  ) {
    const activeTunnel = tunnel ?? relayV2Tunnel;
    return new PeerHostClient(record, this.changed, {
      allowLoopback: activeTunnel ? false : this.allowLoopback,
      allowLoopbackShareOrigins: this.allowLoopback,
      ...(tunnel
        ? {
            managedLoopbackPort: () => tunnel.livePort(),
            prepareConnection: async (signal) => {
              await tunnel.ensureConnected(signal, { interactive: false });
            },
            stopOnAuthError: true,
          }
        : relayV2Tunnel
          ? {
              managedLoopbackPort: () => relayV2Tunnel.livePort(),
              isTransportConnected: () => relayV2Tunnel.connected,
              prepareConnection: (signal) => relayV2Tunnel.ensureConnected(signal),
              stopOnAuthError: true,
            }
          : {}),
      ...(this.dnsLookup === undefined ? {} : { dnsLookup: this.dnsLookup }),
      ...(this.streamIdleTimeoutMs === undefined
        ? {}
        : { streamIdleTimeoutMs: this.streamIdleTimeoutMs }),
      ...(this.manifestRefreshIntervalMs === undefined
        ? {}
        : { manifestRefreshIntervalMs: this.manifestRefreshIntervalMs }),
      ...(this.reconnectGraceMs === undefined ? {} : { reconnectGraceMs: this.reconnectGraceMs }),
      ...(initialManifest === undefined ? {} : { initialManifest }),
      ...(this.localNodeId === undefined ? {} : { rejectNodeId: this.localNodeId }),
    });
  }

  private install(
    record: PeerRecord,
    client?: PeerHostClient,
    tunnel?: SshTunnel,
    relayV2Tunnel?: PeerRelayV2Tunnel,
  ) {
    this.bumpPeerGeneration(record.peerId);
    this.cancelInFlightReconnect(record.peerId);
    const previous = this.clients.get(record.peerId);
    const previousTunnel = this.tunnels.get(record.peerId);
    const previousRelayV2Tunnel = this.relayV2Tunnels.get(record.peerId);
    const inheritedManifest =
      !client && record.enabled && previous && previous.record.origin === record.origin
        ? previous.manifest
        : undefined;
    const isSsh = isSshPeerRecord(record);
    const isRelayV2 = isRelayV2PeerRecord(record);
    const nextTunnel =
      isSsh && record.enabled && record.ssh ? (tunnel ?? this.createTunnel(record)) : undefined;
    const nextRelayV2Tunnel =
      isRelayV2 && record.enabled && record.relayV2
        ? (relayV2Tunnel ?? this.createRelayV2Tunnel(record))
        : undefined;
    const next =
      client ?? this.createClient(record, inheritedManifest, nextTunnel, nextRelayV2Tunnel);
    this.peerRealtimeCleanups.get(record.peerId)?.();
    this.peerRealtimeCleanups.delete(record.peerId);
    this.peerGroupCleanups.get(record.peerId)?.();
    this.peerGroupCleanups.delete(record.peerId);
    this.sources.get(record.peerId)?.close();
    this.sources.delete(record.peerId);
    this.peerHosts.delete(record.peerId);
    previous?.close();
    if (previousTunnel && previousTunnel !== nextTunnel) {
      previousTunnel.close();
    }
    if (previousRelayV2Tunnel && previousRelayV2Tunnel !== nextRelayV2Tunnel) {
      previousRelayV2Tunnel.close();
    }
    if (nextTunnel) {
      this.tunnels.set(record.peerId, nextTunnel);
    } else {
      this.tunnels.delete(record.peerId);
    }
    if (nextRelayV2Tunnel) {
      this.relayV2Tunnels.set(record.peerId, nextRelayV2Tunnel);
    } else {
      this.relayV2Tunnels.delete(record.peerId);
    }
    this.clients.set(record.peerId, next);
    if (record.enabled) {
      const host = new PeerChHostClient(next.chTransport());
      this.peerHosts.set(record.peerId, host);
      const translateInbound = (text: string) =>
        translateThreadLinksFromPeer(text, {
          sourceHostId: next.hostId,
          sourcePeerNodes: next.manifest?.peerNodes,
          hostIdForNodeId: (nodeId) => this.hostIdForNodeId(nodeId),
        });
      const source = new PeerThreadSource({
        hostId: next.hostId,
        host,
        onCatalogChanged: () => this.onChange?.(next.hostId),
        onThreadChanged: (threadId) => this.onThreadChanged?.(next.hostId, threadId),
        onThreadInteraction: (threadId) => this.onThreadInteraction?.(next.hostId, threadId),
        onThreadStatusChanged: (threadId) => this.onThreadStatusChanged?.(next.hostId, threadId),
        onThreadConfigurationChanged: (threadId) =>
          this.onThreadConfigurationChanged?.(next.hostId, threadId),
        onUsageChanged: (threadId) => this.onUsageChanged?.(next.hostId, threadId),
        onCatalogInspectionChanged: () => this.onCatalogInspectionChanged?.(next.hostId),
        onSkillsChanged: () => this.onSkillsChanged?.(next.hostId),
        onConnection: (online) => {
          this.emitGroupChange({ hostId: next.hostId });
          this.emitScheduleChange({ hostId: next.hostId });
          this.onConnection?.(next.hostId, online);
        },
        onReset: (epoch, full) => this.onReset?.(next.hostId, epoch, full),
        projector: (threadId) => {
          const base = this.projector?.(threadId);
          return {
            projectInput: (content: unknown[]) =>
              translateContentTextParts(
                base ? base.projectInput(content) : content,
                translateInbound,
              ),
            projectImage: (path: string, projectionKey: string) =>
              base ? base.projectImage(path, projectionKey) : undefined,
            projectText: (text: string) =>
              translateInbound(base?.projectText ? base.projectText(text) : text),
          };
        },
      });
      this.sources.set(record.peerId, source);
      this.peerGroupCleanups.set(
        record.peerId,
        host.realtime.subscribe((event) => {
          if (event.type === "groups-changed") {
            this.emitGroupChange({
              hostId: next.hostId,
              ...(event.roomId !== undefined ? { roomId: event.roomId } : {}),
            });
          } else if (event.type === "schedules-changed") {
            this.emitScheduleChange({
              hostId: next.hostId,
              ...(event.scheduleId !== undefined ? { scheduleId: event.scheduleId } : {}),
            });
          } else if (event.type === "roles-changed") {
            this.emitRoleChange({ hostId: next.hostId });
          } else if (event.type === "hello") {
            this.emitGroupChange({ hostId: next.hostId });
            this.emitScheduleChange({ hostId: next.hostId });
            this.emitRoleChange({ hostId: next.hostId });
          }
        }),
      );
      if (this.onPeerRealtime) {
        this.peerRealtimeCleanups.set(
          record.peerId,
          this.onPeerRealtime(next.hostId, host.realtime),
        );
      }
    }
    this.emitGroupChange({ hostId: next.hostId });
    this.emitScheduleChange({ hostId: next.hostId });
    void next.start();
    return next;
  }

  private emitGroupChange(event: { hostId: string; roomId?: string }): void {
    this.groupChangeListeners.emit(event);
  }
  onGroupChange(listener: (event: { hostId: string; roomId?: string }) => void): () => void {
    return this.groupChangeListeners.subscribe(listener);
  }
  private emitScheduleChange(event: { hostId: string; scheduleId?: string }): void {
    this.scheduleChangeListeners.emit(event);
  }
  onScheduleChange(listener: (event: { hostId: string; scheduleId?: string }) => void): () => void {
    return this.scheduleChangeListeners.subscribe(listener);
  }
  private emitRoleChange(event: { hostId: string }): void {
    this.roleChangeListeners.emit(event);
  }
  onRolesChange(listener: (event: { hostId: string }) => void): () => void {
    return this.roleChangeListeners.subscribe(listener);
  }

  groupPeers(): RemoteGroupPeer[] {
    const peers: RemoteGroupPeer[] = [];
    for (const client of this.clients.values()) {
      const peer = buildGroupPeer(client, this.peerHosts.get(client.record.peerId));
      if (peer !== undefined) peers.push(peer);
    }
    return peers;
  }

  groupPeer(hostId: string): RemoteGroupPeer | undefined {
    const client = this.client(hostId);
    return client === undefined
      ? undefined
      : buildGroupPeer(client, this.peerHosts.get(client.record.peerId));
  }

  schedulePeers(): RemoteSchedulePeer[] {
    const peers: RemoteSchedulePeer[] = [];
    for (const client of this.clients.values()) {
      const peer = buildSchedulePeer(client, this.peerHosts.get(client.record.peerId));
      if (peer !== undefined) peers.push(peer);
    }
    return peers;
  }

  schedulePeer(hostId: string): RemoteSchedulePeer | undefined {
    const client = this.client(hostId);
    return client === undefined
      ? undefined
      : buildSchedulePeer(client, this.peerHosts.get(client.record.peerId));
  }

  peerHost(hostId: string): PeerChHostClient | undefined {
    const peerId = c.peerIdFromRemoteHostId(hostId);
    return peerId === undefined ? undefined : this.peerHosts.get(peerId);
  }

  /**
   * Live display metadata for a configured remote Peer — including offline, connecting,
   * auth-error, or disabled states — used to annotate remote members inside local mixed rooms.
   */
  memberHostMeta(hostId: string): c.GroupMemberRemoteHost | undefined {
    const client = this.client(hostId);
    return client ? buildMemberHostMeta(client) : undefined;
  }

  selfNodeId(): string | undefined {
    return this.localNodeId;
  }

  get eventHub(): EventHub {
    return this.events;
  }

  enabledPeerClients(): PeerHostClient[] {
    return [...this.clients.values()].filter((client) => client.record.enabled);
  }

  peerUpgradeState(peerId: string): c.RemotePeerUpgradeState | undefined {
    return this.upgrades.stateOf(peerId);
  }

  upgradePeer(
    params: c.RemotePeerUpgradeParams,
    signal?: AbortSignal,
  ): Promise<c.RemotePeerUpgradeResult> {
    return this.upgrades.upgrade(params, signal);
  }

  /**
   * Switch an existing enabled peer record to a live-verified Relay v2 tunnel in place, preserving
   * `peerId`, display metadata, and saved configuration if the new Relay v2 probe fails.
   */
  async switchPeerRecordToRelayV2(
    peerId: string,
    rawRelayV2: c.RemotePeerRelayV2Config,
    signal?: AbortSignal,
  ): Promise<PeerHostClient> {
    const client = this.get(peerId);
    const old = client.record;
    if (!old.enabled) {
      throw new RpcError("remote/offline", "Remote peer is disabled");
    }
    const relayV2 = c.remotePeerRelayV2ConfigSchema.parse(rawRelayV2);
    validateRelayV2UrlPolicy(relayV2.relayUrl, { allowLoopback: this.allowLoopback });
    const nextOrigin = formatRelayV2PeerOrigin(relayV2);
    await this.check(nextOrigin, relayV2);
    if (this.clients.get(peerId) !== client) {
      throw new RpcError("remote/offline", "Remote peer changed during Relay v2 switch");
    }
    const expectedNodeId = peerNodeId(client);
    const now = new Date().toISOString();
    const nextRecord: PeerRecord = {
      ...old,
      origin: nextOrigin,
      transportKind: "relay-v2",
      relayV2,
      updatedAt: now,
    };
    delete nextRecord.ssh;
    delete nextRecord.sshKeyPath;
    delete nextRecord.sshIntroduced;

    const candidateTunnel = this.createRelayV2Tunnel(nextRecord);
    const candidateClient = this.createClient(nextRecord, undefined, undefined, candidateTunnel);
    let installedClient: PeerHostClient | undefined;
    try {
      await candidateTunnel.ensureConnected(signal);
      await candidateClient.probe(signal);
      if (nextRecord.relayV2 && candidateTunnel.currentRelayUrl !== nextRecord.relayV2.relayUrl) {
        nextRecord.relayV2 = {
          ...nextRecord.relayV2,
          relayUrl: candidateTunnel.currentRelayUrl,
        };
        nextRecord.origin = formatRelayV2PeerOrigin(nextRecord.relayV2);
      }
      const verifiedNodeId = candidateClient.manifest?.nodeId;
      if (
        expectedNodeId !== undefined &&
        verifiedNodeId !== undefined &&
        verifiedNodeId !== expectedNodeId
      ) {
        throw new RpcError(
          "remote/identity-mismatch",
          "Relay v2 tunnel did not match the expected remote peer identity",
        );
      }
      if (verifiedNodeId !== undefined) {
        nextRecord.nodeId = verifiedNodeId;
      }
      if (this.clients.get(peerId) !== client) {
        throw new RpcError("remote/offline", "Remote peer changed during Relay v2 switch");
      }
      this.assertUniquePeer(nextRecord.origin, peerId, nextRecord.nodeId, nextRecord.relayV2);
      this.store.save(this.records().map((r) => (r.peerId === peerId ? nextRecord : r)));
      installedClient = this.install(nextRecord, candidateClient, undefined, candidateTunnel);
      this.upgrades.clearPeer(peerId);
      this.changed(installedClient.hostId);
      return installedClient;
    } finally {
      if (installedClient === undefined) {
        candidateClient.close();
        candidateTunnel.close();
      }
    }
  }

  /** Anonymous `remote-peer:<peerId> -> nodeId` map for enabled Peers, preferring connected entries. */
  peerNodes(): Record<string, string> {
    const connected: Array<[string, string]> = [];
    const other: Array<[string, string]> = [];
    for (const client of this.clients.values()) {
      if (!client.record.enabled || !client.manifest?.nodeId) continue;
      const entry: [string, string] = [client.hostId, client.manifest.nodeId];
      if (client.state === "connected") connected.push(entry);
      else other.push(entry);
    }
    return Object.fromEntries([...connected, ...other].slice(0, 128));
  }

  nodeIdForHostId(hostId: string): string | undefined {
    if (hostId === "local") return this.localNodeId;
    const client = this.client(hostId);
    return client?.record.enabled ? client.manifest?.nodeId : undefined;
  }

  hostIdForNodeId(nodeId: string): string | undefined {
    if (!nodeId) return undefined;
    if (this.localNodeId !== undefined && nodeId === this.localNodeId) return "local";
    let fallback: string | undefined;
    for (const client of this.clients.values()) {
      if (!client.record.enabled || client.manifest?.nodeId !== nodeId) continue;
      if (client.state === "connected") return client.hostId;
      fallback ??= client.hostId;
    }
    return fallback;
  }

  client(hostId: string): PeerHostClient | undefined {
    const peerId = c.peerIdFromRemoteHostId(hostId);
    return peerId === undefined ? undefined : this.clients.get(peerId);
  }

  async waitForInitialConnection(hostId: string): Promise<void> {
    await this.client(hostId)?.waitForInitialConnection();
  }

  /** Server-internal list of configured peer access tokens for error-envelope scrubbing. */
  peerTokens(): string[] {
    const tokens = new Set<string>();
    for (const client of this.clients.values()) {
      if (typeof client.record.token === "string" && client.record.token.length > 0) {
        tokens.add(client.record.token);
      }
    }
    return [...tokens];
  }

  /** Active local loopback ports owned by managed SSH tunnels (including in-flight reconnects). */
  managedLoopbackPorts(): number[] {
    const ports = new Set<number>();
    const addPort = (port: number | undefined): void => {
      if (typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535) {
        ports.add(port);
      }
    };
    for (const tunnel of this.tunnels.values()) {
      addPort(tunnel.livePort());
    }
    for (const tunnel of this.relayV2Tunnels.values()) {
      addPort(tunnel.livePort());
    }
    for (const entry of this.reconnectInFlight.values()) {
      addPort(entry.tunnel.livePort());
    }
    return [...ports];
  }

  source(hostId: string): PeerThreadSource | undefined {
    const peerId = c.peerIdFromRemoteHostId(hostId);
    return peerId === undefined ? undefined : this.sources.get(peerId);
  }

  private summarize(client: PeerHostClient): c.RemotePeerSummary {
    const base = client.summary();
    const upgrade = this.upgrades.stateOf(client.record.peerId);
    const peerNodes = client.manifest?.peerNodes;
    if (peerNodes === undefined) {
      return upgrade === undefined ? base : { ...base, upgrade };
    }
    const remoteNodeIds = new Set(Object.values(peerNodes));
    const linkedPeerIds: string[] = [];
    for (const other of this.clients.values()) {
      if (linkedPeerIds.length >= MAX_LINKED_PEER_IDS) break;
      if (other.record.peerId === client.record.peerId) continue;
      const otherNodeId = other.manifest?.nodeId ?? other.record.nodeId;
      if (otherNodeId !== undefined && remoteNodeIds.has(otherNodeId)) {
        linkedPeerIds.push(other.record.peerId);
      }
    }
    return {
      ...base,
      linkedPeerIds,
      ...(upgrade === undefined ? {} : { upgrade }),
    };
  }

  private async reconnectSshPeerClient(
    peerId: string,
    client: PeerHostClient,
    options: {
      interactive: boolean;
      password?: string | undefined;
      sessionId?: string | undefined;
      signal?: AbortSignal | undefined;
    },
  ): Promise<PeerHostClient> {
    this.cancelInFlightReconnect(peerId);
    const reconnectGen = this.bumpPeerGeneration(peerId);
    const reconnectAbort = new AbortController();
    const reconnectSignal = options.signal
      ? AbortSignal.any([options.signal, reconnectAbort.signal])
      : reconnectAbort.signal;
    const nextRecord: PeerRecord = { ...client.record };
    const nextTunnel: SshTunnel = new SshTunnel({
      peerId: nextRecord.peerId,
      config: nextRecord.ssh!,
      askpass: this.askpass,
      onHandshake: (handshake) => {
        if (this.tunnels.get(peerId) === nextTunnel) {
          this.applySshHandshakeToPeer(nextRecord.peerId, handshake, nextTunnel);
          return;
        }
        const isActiveInFlight =
          !reconnectSignal.aborted &&
          this.reconnectInFlight.get(peerId)?.tunnel === nextTunnel &&
          this.peerGenerations.get(peerId) === reconnectGen &&
          this.clients.get(peerId) === client;
        if (!isActiveInFlight) {
          return;
        }
        // Stage candidate credentials on nextRecord only; never mutate or persist the active peer before tunnel + probe succeed.
        nextRecord.token = handshake.token;
        if (handshake.nodeId !== undefined) nextRecord.nodeId = handshake.nodeId;
        nextRecord.updatedAt = new Date().toISOString();
      },
      ...this.sshRuntime,
      ...this.introducedSshRuntime(nextRecord),
    });
    const nextClient = this.createClient(nextRecord, undefined, nextTunnel);
    const inFlightEntry = {
      abort: reconnectAbort,
      tunnel: nextTunnel,
      client: nextClient,
    };
    this.reconnectInFlight.set(peerId, inFlightEntry);
    try {
      await nextTunnel.ensureConnected(reconnectSignal, {
        interactive: options.interactive,
        password: options.password,
        sessionId: options.sessionId,
      });
      if (
        reconnectSignal.aborted ||
        this.peerGenerations.get(peerId) !== reconnectGen ||
        this.clients.get(peerId) !== client
      ) {
        throw new RpcError("remote/offline", "Peer changed during SSH reconnect");
      }
      await nextClient.probe();
      if (
        nextRecord.sshIntroduced &&
        client.record.nodeId !== undefined &&
        nextClient.manifest?.nodeId !== client.record.nodeId
      ) {
        throw new RpcError(
          "remote/ssh-identity-changed",
          "Introduced SSH peer did not match the expected nodeId",
        );
      }
      if (nextClient.manifest?.nodeId !== undefined) {
        nextRecord.nodeId = nextClient.manifest.nodeId;
      }
      if (
        reconnectSignal.aborted ||
        this.peerGenerations.get(peerId) !== reconnectGen ||
        this.clients.get(peerId) !== client
      ) {
        throw new RpcError("remote/offline", "Peer changed during SSH reconnect");
      }
      if (this.reconnectInFlight.get(peerId) === inFlightEntry) {
        this.reconnectInFlight.delete(peerId);
      }
      this.store.save(this.records().map((r) => (r.peerId === peerId ? nextRecord : r)));
      const installed = this.install(nextRecord, nextClient, nextTunnel);
      this.changed(installed.hostId);
      return installed;
    } catch (error) {
      if (this.reconnectInFlight.get(peerId) === inFlightEntry) {
        this.reconnectInFlight.delete(peerId);
      }
      nextClient.close();
      nextTunnel.close();
      if (
        this.clients.get(peerId) === client &&
        this.peerGenerations.get(peerId) === reconnectGen
      ) {
        client.state =
          error instanceof RpcError && error.code === "remote/auth-error"
            ? "auth-error"
            : "offline";
        client.lastError = error instanceof Error ? error.message : "SSH reconnect failed";
        this.changed(client.hostId);
      }
      throw error;
    }
  }

  private get(id: string) {
    const client = this.clients.get(id);
    if (!client) throw Error("Unknown remote peer");
    return client;
  }

  private records() {
    return [...this.clients.values()].map((p) => p.record);
  }

  private async check(origin: string, relayV2?: c.RemotePeerRelayV2Config) {
    const localOrigins = await this.origins();
    if (
      localOrigins.some((s) => URL.parse(s)?.origin === origin) ||
      (relayV2 !== undefined &&
        matchesLocalRelayV2Origin(localOrigins, relayV2, this.relayV2NodesCache.nodes))
    ) {
      throw new PeerEndpointError(400, "Cannot pair this server with itself");
    }
  }

  private assertUniquePeer(
    origin: string,
    peerId?: string,
    nodeId?: string,
    relayV2?: c.RemotePeerRelayV2Config,
  ) {
    const normalizedOrigin = normalizedPeerOrigin(origin);
    for (const client of this.clients.values()) {
      if (client.record.peerId === peerId) continue;
      if (
        normalizedPeerOrigin(client.record.origin) === normalizedOrigin ||
        (relayV2 &&
          client.record.relayV2 &&
          sameRelayV2Identity(client.record.relayV2, relayV2, this.relayV2NodesCache.nodes))
      ) {
        throw new RpcError("remote/duplicate-peer", "A remote peer already uses this origin");
      }
      if (nodeId !== undefined && peerNodeId(client) === nodeId) {
        throw new RpcError("remote/duplicate-peer", "A remote peer already uses this nodeId");
      }
    }
  }

  private sshPreparation(input: c.RemotePeerSshPrepareParams): c.RemotePeerSshPrepareParams {
    if (input.expectedNodeId !== undefined && input.expectedNodeId === this.localNodeId) {
      throw new PeerEndpointError(400, "Cannot pair this server with itself");
    }
    try {
      return {
        ssh: normalizeIntroducedSshTarget(input.ssh, this.allowLoopback),
        expectedNodeId: input.expectedNodeId,
      };
    } catch (error) {
      throw new PeerEndpointError(
        400,
        error instanceof PeerHostPolicyError ? error.message : "Invalid direct SSH target",
      );
    }
  }

  private matchingSshPeer(origin: string, expectedNodeId: string | undefined) {
    const matches = [...this.clients.values()].filter(
      (client) =>
        normalizedPeerOrigin(client.record.origin) === origin ||
        (expectedNodeId !== undefined && peerNodeId(client) === expectedNodeId),
    );
    if (matches.length === 0) return undefined;
    const existing = matches[0];
    if (
      matches.length === 1 &&
      existing?.record.enabled &&
      isSshPeerRecord(existing.record) &&
      normalizedPeerOrigin(existing.record.origin) === origin &&
      expectedNodeId !== undefined &&
      peerNodeId(existing) === expectedNodeId
    ) {
      return { peerId: existing.record.peerId, hostId: existing.hostId, nodeId: expectedNodeId };
    }
    throw new PeerEndpointError(
      409,
      "An existing peer uses this SSH origin or identity; update it locally instead",
    );
  }

  async prepareSshPeer(
    rawInput: unknown,
    signal?: AbortSignal,
    credential?: string,
  ): Promise<c.RemotePeerSshPrepareResult> {
    const parsed = c.remotePeerSshPrepareParamsSchema.safeParse(rawInput);
    if (!parsed.success) throw new PeerEndpointError(400, "Invalid SSH preparation parameters");
    const input = this.sshPreparation(parsed.data);
    const existing = this.matchingSshPeer(formatSshPeerOrigin(input.ssh), input.expectedNodeId);
    return existing
      ? { status: "existing", ...existing }
      : this.pendingSshKeys.prepare(input, signal, credential);
  }

  private async introduceSshPeer(
    input: Extract<c.RemotePeerIntroduceParams, { transportKind: "ssh" }>,
    signal?: AbortSignal,
    credential?: string,
  ): Promise<c.RemotePeerIntroduceResult> {
    const preparation = this.sshPreparation(input);
    const keyPath = this.pendingSshKeys.consume(input.keyId, preparation, credential);
    const operation = AbortSignal.any([this.pendingSshKeys.signal, ...(signal ? [signal] : [])]);
    const ssh = { ...preparation.ssh, authMode: "key" as const, identityFile: keyPath };
    const origin = formatSshPeerOrigin(ssh);
    let tunnel: SshTunnel | undefined;
    let client: PeerHostClient | undefined;
    let installed = false;
    try {
      const existing = this.matchingSshPeer(origin, input.expectedNodeId);
      if (existing) return { status: "existing", ...existing };
      const address = await this.resolveDirectSshHost(ssh.host);
      operation.throwIfAborted();
      const handshake = await (this.sshRuntime?.handshakeImpl ?? runSshHandshake)(ssh, {
        ...this.sshRuntime,
        directIdentity: true,
        resolveDirectHost: async () => address,
        interactive: false,
        signal: operation,
      });
      if (!handshake.ok)
        throw new PeerEndpointError(
          422,
          "Could not connect to the SSH host. Check SSH reachability and host-key trust, or use an address or Relay.",
        );
      if (this.localNodeId !== undefined && handshake.handshake.nodeId === this.localNodeId) {
        throw new PeerEndpointError(400, "Cannot pair this server with itself");
      }
      const now = new Date().toISOString();
      const record: PeerRecord = {
        peerId: input.keyId,
        name:
          input.name ??
          (handshake.handshake.hostname?.trim().slice(0, 120) || ssh.host.slice(0, 120)),
        color: input.color,
        origin,
        token: handshake.handshake.token,
        enabled: true,
        transportKind: "ssh",
        ssh,
        sshKeyPath: keyPath,
        sshIntroduced: true,
        createdAt: now,
        updatedAt: now,
      };
      tunnel = this.createTunnel(record);
      await tunnel.open({
        remotePort: handshake.handshake.port,
        interactive: false,
        signal: operation,
      });
      client = this.createClient(record, undefined, tunnel);
      await client.probe(operation);
      operation.throwIfAborted();
      const nodeId = client.manifest?.nodeId;
      if (
        (input.expectedNodeId !== undefined && nodeId !== input.expectedNodeId) ||
        (handshake.handshake.nodeId !== undefined && nodeId !== handshake.handshake.nodeId)
      ) {
        throw new PeerEndpointError(409, "Introduced SSH peer did not match the expected nodeId");
      }
      const duplicate = this.matchingSshPeer(origin, nodeId);
      if (duplicate) return { status: "existing", ...duplicate };
      record.nodeId = nodeId;
      this.store.save([...this.records(), record]);
      this.install(record, client, tunnel);
      installed = true;
      this.changed(client.hostId);
      return {
        status: "added",
        peerId: record.peerId,
        hostId: client.hostId,
        ...(nodeId === undefined ? {} : { nodeId }),
      };
    } catch (error) {
      if (error instanceof PeerEndpointError) throw error;
      if (
        error instanceof PeerHostPolicyError ||
        (error instanceof Error && error.message === "Cannot pair this server with itself")
      ) {
        throw new PeerEndpointError(400, error.message);
      }
      throw new PeerEndpointError(
        422,
        "Could not verify the SSH connection. Check SSH reachability and host-key trust, or use an address or Relay.",
      );
    } finally {
      if (!installed) {
        client?.close();
        tunnel?.close();
        removeSshKeyFiles(keyPath);
      }
    }
  }

  async introducePeer(
    rawInput: unknown,
    signal?: AbortSignal,
    credential?: string,
  ): Promise<c.RemotePeerIntroduceResult> {
    const parsed = c.remotePeerIntroduceParamsSchema.safeParse(rawInput);
    if (!parsed.success) throw new PeerEndpointError(400, "Invalid peer introduction parameters");
    const input = parsed.data;
    if ("transportKind" in input) return this.introduceSshPeer(input, signal, credential);
    let conn: ReturnType<typeof parseConnectionLink>;
    try {
      conn = parseConnectionLink(
        {
          origin: input.origin,
          token: input.token,
          ...(input.relayV2 !== undefined ? { relayV2: input.relayV2 } : {}),
        },
        { allowLoopback: this.allowLoopback },
      );
    } catch (error) {
      // The connection parser uses fixed messages that do not include the supplied URL or token.
      throw new PeerEndpointError(
        400,
        error instanceof Error ? error.message : "Invalid peer connection",
      );
    }
    await this.check(conn.origin, conn.relayV2);
    const now = new Date().toISOString();
    const defaultName = conn.relayV2
      ? conn.relayV2.hostId.slice(0, 12)
      : new URL(conn.origin).hostname.slice(0, 120);
    const record: PeerRecord = {
      peerId: randomUUID(),
      name: input.name ?? defaultName,
      color: input.color,
      origin: conn.origin,
      token: conn.token,
      enabled: true,
      ...(conn.relayV2 !== undefined
        ? { transportKind: "relay-v2" as const, relayV2: conn.relayV2 }
        : {}),
      createdAt: now,
      updatedAt: now,
    };
    const relayV2Tunnel = record.relayV2 ? this.createRelayV2Tunnel(record) : undefined;
    const candidate = this.createClient(record, undefined, undefined, relayV2Tunnel);
    try {
      try {
        if (relayV2Tunnel) await relayV2Tunnel.ensureConnected(signal);
        await candidate.probe(signal);
      } catch (error) {
        if (
          error instanceof PeerHostPolicyError ||
          (error instanceof Error && error.message === "Cannot pair this server with itself")
        ) {
          throw new PeerEndpointError(400, error.message);
        }
        throw new PeerEndpointError(422, "Could not verify the introduced peer connection");
      }
      const manifest = candidate.manifest;
      const nodeId = manifest?.nodeId;
      if (input.expectedNodeId !== undefined && nodeId !== input.expectedNodeId) {
        throw new PeerEndpointError(409, "Introduced peer did not match the expected nodeId");
      }
      const clients = [...this.clients.values()];
      const exactMatch = clients.find(
        (client) =>
          normalizedPeerOrigin(client.record.origin) === conn.origin &&
          client.record.token === conn.token &&
          client.record.relayV2?.pin === conn.relayV2?.pin &&
          (nodeId === undefined ||
            peerNodeId(client) === undefined ||
            peerNodeId(client) === nodeId),
      );
      const existingByNodeId =
        nodeId === undefined ? undefined : clients.find((client) => peerNodeId(client) === nodeId);
      const existingByOfficialHost =
        conn.relayV2 && this.isOfficialRelayV2Peer(conn.relayV2)
          ? clients.find((c0) =>
              isSameOfficialRelayV2Binding(c0.record, record, this.relayV2NodesCache.nodes),
            )
          : undefined;
      const existingByOrigin = clients.find(
        (client) => normalizedPeerOrigin(client.record.origin) === conn.origin,
      );
      const existing = exactMatch ?? existingByNodeId ?? existingByOfficialHost ?? existingByOrigin;
      const old = existing?.record;
      const result = {
        peerId: old?.peerId ?? record.peerId,
        hostId: c.remotePeerHostId(old?.peerId ?? record.peerId),
        ...(nodeId === undefined ? {} : { nodeId }),
      };
      if (existing && old) {
        const existingNodeId = peerNodeId(existing);
        const sameBinding =
          normalizedPeerOrigin(old.origin) === conn.origin &&
          old.token === conn.token &&
          old.relayV2?.pin === conn.relayV2?.pin &&
          (nodeId === undefined || existingNodeId === undefined || existingNodeId === nodeId);
        const sameOfficialDrift =
          conn.relayV2 !== undefined &&
          isSameOfficialRelayV2Binding(old, record, this.relayV2NodesCache.nodes) &&
          old.token === conn.token &&
          (nodeId === undefined || existingNodeId === undefined || existingNodeId === nodeId);
        const isAuthorizedRelayV2Upgrade =
          !sameBinding &&
          conn.relayV2 !== undefined &&
          (sameOfficialDrift ||
            (old.enabled &&
              !isSshPeerRecord(old) &&
              old.token === conn.token &&
              nodeId !== undefined &&
              existingNodeId !== undefined &&
              existingNodeId === nodeId &&
              (input.replaceTransport === "relay-v2" ||
                classifyPeerTransport(old.origin).transportKind === "relay" ||
                isRelayV2PeerRecord(old))));
        if (!sameBinding && !isAuthorizedRelayV2Upgrade) {
          throw new PeerEndpointError(
            409,
            "An existing peer already uses this identity or origin with different connection details; update it locally instead",
          );
        }
        if (isAuthorizedRelayV2Upgrade) {
          const upgradedRecord: PeerRecord = {
            ...old,
            origin: conn.origin,
            token: conn.token,
            transportKind: "relay-v2",
            relayV2: conn.relayV2,
            enabled: true,
            updatedAt: now,
            nodeId,
          };
          candidate.record = upgradedRecord;
          this.store.save(
            this.records().map((r) => (r.peerId === old.peerId ? candidate.record : r)),
          );
          this.install(candidate.record, candidate, undefined, relayV2Tunnel);
          this.changed(candidate.hostId);
          return { status: "updated", ...result };
        }
        if (old.enabled) {
          // Keep the running client, but publish a freshly verified identity if it was not known.
          if (manifest && existing.manifest?.nodeId !== nodeId) {
            existing.manifest = manifest;
            this.changed(existing.hostId);
          }
          return { status: "existing", ...result };
        }
        candidate.record = {
          ...old,
          enabled: true,
          updatedAt: now,
          ...(nodeId === undefined ? {} : { nodeId }),
        };
        const records = this.records();
        this.store.save(records.map((r) => (r.peerId === old.peerId ? candidate.record : r)));
        this.install(candidate.record, candidate, undefined, relayV2Tunnel);
        this.changed(candidate.hostId);
        return { status: "updated", ...result };
      }
      candidate.record = {
        ...record,
        name: input.name ?? (manifest?.hostname.trim().slice(0, 120) || record.name),
        nodeId,
      };
      this.store.save([...this.records(), candidate.record]);
      this.install(candidate.record, candidate, undefined, relayV2Tunnel);
      this.changed(candidate.hostId);
      return { status: "added", ...result };
    } finally {
      if (this.clients.get(candidate.record.peerId) !== candidate) candidate.close();
      if (relayV2Tunnel && this.relayV2Tunnels.get(candidate.record.peerId) !== relayV2Tunnel) {
        relayV2Tunnel.close();
      }
    }
  }

  private async enableRelay(
    peerId: string,
    signal?: AbortSignal,
  ): Promise<c.RemotePeerEnableRelayResult> {
    const client = this.get(peerId);
    const timeout = AbortSignal.timeout(this.relayPoll.timeoutMs);
    const operation = AbortSignal.any([
      timeout,
      this.pendingSshKeys.signal,
      ...(signal ? [signal] : []),
    ]);
    try {
      if (!client.record.enabled || client.state !== "connected")
        throw new Error("Remote peer is not connected");
      if (client.manifest?.shareOrigins === undefined)
        throw new Error("Remote peer needs an update to advertise Relay addresses automatically.");
      await client.enableRemoteRelay(operation);
      for (;;) {
        operation.throwIfAborted();
        if (this.clients.get(peerId) !== client)
          throw new Error("Remote peer is no longer available");
        await client.probe(operation).catch(() => undefined);
        operation.throwIfAborted();
        if (this.clients.get(peerId) !== client)
          throw new Error("Remote peer is no longer available");
        const relayOrigin = client.isHttpReady
          ? client.manifest?.shareOrigins?.find(({ kind }) => kind === "relay")?.origin
          : undefined;
        if (relayOrigin !== undefined) {
          this.changed(client.hostId);
          return { ok: true, peer: this.summarize(client), relayOrigin };
        }
        await delay(this.relayPoll.intervalMs, undefined, { signal: operation });
      }
    } catch (error) {
      const message = signal?.aborted
        ? "Relay setup was canceled"
        : timeout.aborted
          ? "Official Relay did not become ready. Check remote Relay settings and try again."
          : error instanceof Error
            ? error.message
            : "Could not enable official Relay";
      const peer = this.summarize(this.clients.get(peerId) ?? client);
      const secrets = new Set([client.record.token, ...this.peerTokens()]);
      if (peer.lastError !== undefined)
        peer.lastError = sanitizePairingError(peer.lastError, secrets);
      return { ok: false, peer, error: sanitizePairingError(message, secrets) };
    }
  }

  private syncMesh(
    params: c.RemotePeerSyncMeshParams & { links?: readonly c.RemotePeerSyncLink[] | undefined },
    anchor?: PeerHostClient,
    signal?: AbortSignal,
  ) {
    const ids = params.peerIds === undefined ? undefined : new Set(params.peerIds);
    const operation = signal
      ? AbortSignal.any([signal, this.pendingSshKeys.signal])
      : this.pendingSshKeys.signal;
    return syncPeerMesh({
      signal: operation,
      targets: [...this.clients.values()].filter(
        (client) =>
          client !== anchor &&
          client.record.enabled &&
          (ids === undefined || ids.has(client.record.peerId)),
      ),
      anchor,
      links: params.links,
      peerById: (peerId) => this.clients.get(peerId),
      includeSelf: params.includeSelf !== false,
      includeMesh: params.includeMesh !== false,
      selfOrigin: params.selfOrigin,
      peerOrigins: params.peerOrigins,
      peerModes: params.peerModes,
      resolveSshTarget: (peer, ssh) =>
        resolveEffectiveSshTarget(ssh, {
          ...this.sshRuntime,
          directIdentity: peer.record.sshIntroduced === true,
          allowLoopback: this.allowLoopback,
          signal: operation,
        }),
      authorizeSshKey: (peer, ssh, publicKey) =>
        appendRemoteSshAuthorizedKey(ssh, publicKey, {
          ...this.sshRuntime,
          ...this.introducedSshRuntime(peer.record),
          signal: operation,
        }),
      localNodeId: this.localNodeId,
      resolveSelfShare: this.resolveSelfShare,
      isActivePeer: (client) =>
        this.clients.get(client.record.peerId) === client &&
        client.record.enabled &&
        !client.closed,
      peerTokens: () => this.peerTokens(),
      changed: (client) => {
        if (this.clients.get(client.record.peerId) === client) this.changed(client.hostId);
      },
    });
  }

  hosts() {
    return [...this.clients.values()]
      .filter((p) => p.record.enabled)
      .map((p) => ({
        hostId: c.remotePeerHostId(p.record.peerId),
        online: p.state === "connected" && p.isStreamOnline,
        displayName: p.record.name,
        ...(p.record.color !== undefined ? { color: p.record.color } : {}),
        state: p.state,
        projects: p.manifest?.projects,
        epoch: p.manifest?.epoch,
      }));
  }

  /** Agent-safe summaries of enabled peers for cross-host delegation discovery (no tokens or URLs). */
  delegationHosts(): c.PeerDelegationHostSummary[] {
    return [...this.clients.values()]
      .filter((p) => p.record.enabled)
      .map((p) => {
        const online = p.state === "connected" && p.isStreamOnline;
        return {
          hostId: c.remotePeerHostId(p.record.peerId),
          ...(p.manifest?.nodeId !== undefined ? { nodeId: p.manifest.nodeId } : {}),
          displayName: p.record.name,
          online,
          state: p.state === "connected" && !online ? "connecting" : p.state,
          delegation: online && p.manifest?.capabilities?.delegation === 1,
          projects: (p.manifest?.projects ?? []).map(({ id, name, path }) => ({ id, name, path })),
          ...(p.manifest?.platform !== undefined ? { platform: p.manifest.platform } : {}),
          ...(p.manifest?.hostname !== undefined ? { hostname: p.manifest.hostname } : {}),
          ...(p.manifest?.homeDir !== undefined ? { homeDir: p.manifest.homeDir } : {}),
        };
      });
  }

  /** Browser-safe reachable delegation hosts from the perspective of `sessionHostId` (Hub A hostId space). */
  delegationRemoteHosts(
    sessionHostId = "local",
    localHost?: { hostname?: string; delegationAvailable?: boolean },
  ): c.DelegationRemoteHostOption[] {
    if (sessionHostId === "local") {
      return [...this.clients.values()]
        .filter(
          (p) =>
            p.record.enabled &&
            p.state === "connected" &&
            p.manifest?.capabilities?.delegation === 1,
        )
        .map((p) => ({
          hostId: c.remotePeerHostId(p.record.peerId),
          name: p.record.name,
          ...(p.record.color !== undefined ? { color: p.record.color } : {}),
          ...(p.manifest?.hostname ? { hostname: p.manifest.hostname } : {}),
        }));
    }
    if (c.peerIdFromRemoteHostId(sessionHostId) === undefined) return [];
    const sourceClient = this.client(sessionHostId);
    if (!sourceClient || !sourceClient.record.enabled || sourceClient.state !== "connected") {
      return [];
    }
    const peerNodes = sourceClient.manifest?.peerNodes;
    if (!peerNodes) return [];
    const reachableNodeIds = new Set<string>();
    for (const [peerHostId, nodeId] of Object.entries(peerNodes)) {
      if (c.peerIdFromRemoteHostId(peerHostId) !== undefined && nodeId) {
        reachableNodeIds.add(nodeId);
      }
    }
    const results: c.DelegationRemoteHostOption[] = [];
    if (
      this.localNodeId !== undefined &&
      reachableNodeIds.has(this.localNodeId) &&
      localHost?.delegationAvailable !== false
    ) {
      const localName = localHost?.hostname?.trim() || "local";
      results.push({
        hostId: "local",
        name: localName,
        isLocal: true,
        ...(localHost?.hostname ? { hostname: localHost.hostname } : {}),
      });
    }
    const seenNodeIds = new Set<string>();
    if (sourceClient.manifest?.nodeId) seenNodeIds.add(sourceClient.manifest.nodeId);
    if (this.localNodeId) seenNodeIds.add(this.localNodeId);
    for (const p of this.clients.values()) {
      if (
        !p.record.enabled ||
        p.state !== "connected" ||
        p.hostId === sessionHostId ||
        p.manifest?.capabilities?.delegation !== 1
      ) {
        continue;
      }
      const nodeId = p.manifest?.nodeId;
      if (!nodeId || !reachableNodeIds.has(nodeId) || seenNodeIds.has(nodeId)) continue;
      seenNodeIds.add(nodeId);
      results.push({
        hostId: c.remotePeerHostId(p.record.peerId),
        name: p.record.name,
        ...(p.record.color !== undefined ? { color: p.record.color } : {}),
        ...(p.manifest?.hostname ? { hostname: p.manifest.hostname } : {}),
      });
    }
    return results;
  }

  /** Ready Harness options for a delegation target host (`local` or a connected `remote-peer:*`). */
  async delegationHostHarnesses(
    hostId: string,
    localHarnesses?: () => Promise<c.DelegationHostHarnessOption[]>,
  ): Promise<c.DelegationHostHarnessOption[]> {
    if (hostId === "local") {
      return localHarnesses ? await localHarnesses() : [];
    }
    const client = this.client(hostId);
    if (!client || !client.record.enabled || client.state !== "connected") return [];
    const source = this.source(hostId);
    if (!source) return [];
    const catalog = await source.catalog.models().catch(() => undefined);
    if (!catalog) return [];
    return catalog.groups.map((group) => ({ id: group.id, name: group.name }));
  }

  call(op: c.RemoteSessionOperation) {
    if (op.kind === "hosts") return Promise.resolve(this.hosts());
    return this.get(c.peerIdFromRemoteHostId(op.hostId) ?? "").call(op);
  }

  register(rpc: RpcRegistry, options: PeerHostRegisterOptions = {}) {
    peerManagersByRpc.set(rpc, this);
    const readLocalName = () => {
      if (options.localNameStore) return options.localNameStore.get();
      const fallback = options.localHostname?.trim().slice(0, 255) ?? "";
      return resolveLocalComputerNameState(null, fallback);
    };
    rpc.register(c.DELEGATION_REMOTE_HOSTS_METHOD, async (args, ctx) => {
      if (!ctx.auth) throw new RpcError("auth/required", "Authentication required");
      const { sessionHostId } = c.delegationRemoteHostsParamsSchema.parse(requestOf(args));
      const effectiveLocalHostname = readLocalName().localHostname;
      return c.delegationRemoteHostsResultSchema.parse({
        hosts: this.delegationRemoteHosts(sessionHostId ?? "local", {
          ...(effectiveLocalHostname ? { hostname: effectiveLocalHostname } : {}),
          ...(options.localDelegationAvailable === undefined
            ? {}
            : { delegationAvailable: options.localDelegationAvailable() }),
        }),
      });
    });
    rpc.register(c.DELEGATION_HOST_HARNESSES_METHOD, async (args, ctx) => {
      if (!ctx.auth) throw new RpcError("auth/required", "Authentication required");
      const { hostId } = c.delegationHostHarnessesParamsSchema.parse(requestOf(args));
      return c.delegationHostHarnessesResultSchema.parse({
        harnesses: await this.delegationHostHarnesses(hostId, options.localHarnesses),
      });
    });
    const linkOptions = { allowLoopback: this.allowLoopback };
    for (const [action, method] of Object.entries(c.REMOTE_PEERS_METHODS))
      rpc.register(method, async (args, ctx) => {
        if (!ctx.auth) throw new RpcError("auth/required", "Authentication required");
        const input = requestOf(args);
        if (action === "list") {
          const forceLatest =
            input !== null &&
            typeof input === "object" &&
            "refreshLatest" in input &&
            (input as { refreshLatest?: unknown }).refreshLatest === true;
          const latestVersion = this.latestRelease
            ? await this.latestRelease.resolve({ waitMs: 1_200, force: forceLatest })
            : undefined;
          const localVersion = c.formatRemotePeerVersion(this.localVersion);
          const nameState = readLocalName();
          const localClient = ctx.loopback === true && !ctx.relay;
          return {
            ...(localClient && this.localNodeId ? { localNodeId: this.localNodeId } : {}),
            ...(nameState.localHostname ? { localHostname: nameState.localHostname } : {}),
            ...(nameState.localDefaultHostname
              ? { localDefaultHostname: nameState.localDefaultHostname }
              : {}),
            localCustomName: nameState.localCustomName,
            localPlatform: process.platform,
            ...(localVersion !== undefined ? { localVersion } : {}),
            ...(latestVersion !== undefined ? { latestVersion } : {}),
            localClient,
            peers: [...this.clients.values()].map((p) => this.summarize(p)),
          };
        }
        if (action === "getEditable") {
          const { peerId } = c.remotePeerIdParamsSchema.parse(input);
          const target = this.clients.get(peerId);
          if (!target) throw new RpcError("remote/not-found", "Remote peer not found");
          return buildEditablePeerResult(target.record, {
            officialNodes: this.relayV2NodesCache.nodes,
            shareOrigins: target.manifest?.shareOrigins,
          });
        }
        if (action === "setLocalName") {
          if (!options.localNameStore) {
            throw new RpcError(
              "remote/unsupported",
              "Local computer name updates are not configured on this server",
            );
          }
          const { name } = c.remotePeerSetLocalNameParamsSchema.parse(input);
          const updated = options.localNameStore.set(name);
          this.changed();
          return c.remotePeerSetLocalNameResultSchema.parse(updated);
        }
        if (action === "switchTarget") {
          const { peerId } = c.remotePeerSwitchTargetParamsSchema.parse(input);
          const client = this.clients.get(peerId);
          if (!client) throw new RpcError("remote/not-found", "Remote peer not found");
          return c.remotePeerSwitchTargetResultSchema.parse(
            await resolvePeerSwitchTarget({
              client,
              tunnel: this.tunnels.get(peerId),
              relayV2Tunnel: this.relayV2Tunnels.get(peerId),
              isLocalClient: ctx.loopback === true && !ctx.relay,
              signal: ctx.signal,
            }),
          );
        }
        if (action === "listSshConfigHosts") {
          return c.remotePeerListSshConfigHostsResultSchema.parse({
            hosts: readSshConfigHosts(this.sshConfigOptions),
          });
        }
        if (action === "respondSshAuth") {
          return this.askpass.respond(c.remotePeerSshRespondAuthParamsSchema.parse(input));
        }
        if (action === "testSsh") {
          const params = c.remotePeerSshConnectParamsSchema.parse(input);
          const sshConfig = validateSshConfig({
            host: params.host,
            port: params.port,
            user: params.user,
            identityFile: params.identityFile,
            authMode: params.authMode,
            remoteDataDir: params.remoteDataDir,
          });
          const handshakeFn = this.sshRuntime?.handshakeImpl ?? runSshHandshake;
          const outcome = await handshakeFn(sshConfig, {
            ...this.sshRuntime,
            askpass: this.askpass,
            interactive: true,
            password: params.password,
            sessionId: params.sessionId,
            signal: ctx.signal,
          });
          if (!outcome.ok) {
            return c.remotePeerSshTestResultSchema.parse({
              ok: false,
              codexhostInstalled: outcome.codexhostInstalled,
              latencyMs: outcome.latencyMs,
              errorCode: outcome.errorCode,
              error: outcome.error,
            });
          }
          if (this.localNodeId !== undefined && outcome.handshake.nodeId === this.localNodeId) {
            return c.remotePeerSshTestResultSchema.parse({
              ok: false,
              codexhostInstalled: true,
              nodeId: outcome.handshake.nodeId,
              version: outcome.handshake.version,
              platform: outcome.handshake.platform,
              hostname: outcome.handshake.hostname,
              latencyMs: outcome.latencyMs,
              errorCode: "remote/self-pair",
              error: "Cannot pair this server with itself",
            });
          }
          return c.remotePeerSshTestResultSchema.parse({
            ok: true,
            codexhostInstalled: true,
            version: outcome.handshake.version,
            nodeId: outcome.handshake.nodeId,
            platform: outcome.handshake.platform,
            hostname: outcome.handshake.hostname,
            latencyMs: outcome.latencyMs,
          });
        }
        if (action === "installSsh") {
          const params = c.remotePeerSshConnectParamsSchema.parse(input);
          const rawVersion =
            input &&
            typeof input === "object" &&
            "version" in input &&
            typeof (input as { version?: unknown }).version === "string"
              ? (input as { version: string }).version
              : undefined;
          const sshConfig = validateSshConfig({
            host: params.host,
            port: params.port,
            user: params.user,
            identityFile: params.identityFile,
            authMode: params.authMode,
            remoteDataDir: params.remoteDataDir,
          });
          const installFn = this.sshRuntime?.installRemoteImpl ?? installRemoteCodexhost;
          const result = await installFn(sshConfig, {
            ...this.sshRuntime,
            askpass: this.askpass,
            password: params.password,
            sessionId: params.sessionId,
            version: rawVersion,
            signal: ctx.signal,
          });
          return c.remotePeerSshInstallResultSchema.parse(result);
        }
        if (action === "addSsh") {
          const params = c.remotePeerSshConnectParamsSchema.parse(input);
          const sshConfig = validateSshConfig({
            host: params.host,
            port: params.port,
            user: params.user,
            identityFile: params.identityFile,
            authMode: params.authMode,
            remoteDataDir: params.remoteDataDir,
          });
          const origin = formatSshPeerOrigin(sshConfig);
          this.assertUniquePeer(origin);

          // Keep any caller-provided or interactively confirmed password strictly in a zeroable memory buffer for this flow.
          let passwordBuf: Buffer | undefined =
            params.password !== undefined && params.password.length > 0
              ? Buffer.from(params.password, "utf8")
              : undefined;
          const updatePasswordBuf = (next: Buffer) => {
            passwordBuf?.fill(0);
            passwordBuf = next;
          };
          let sshKeyPath: string | undefined;
          let tunnel: SshTunnel | undefined;
          let client: PeerHostClient | undefined;
          try {
            const handshakeFn = this.sshRuntime?.handshakeImpl ?? runSshHandshake;
            const outcome = await handshakeFn(sshConfig, {
              ...this.sshRuntime,
              askpass: this.askpass,
              interactive: true,
              password: passwordBuf?.toString("utf8"),
              onPasswordResolved: updatePasswordBuf,
              sessionId: params.sessionId,
              signal: ctx.signal,
            });
            if (!outcome.ok) {
              throw new RpcError(outcome.errorCode, outcome.error, {
                codexhostInstalled: outcome.codexhostInstalled,
              });
            }
            if (this.localNodeId !== undefined && outcome.handshake.nodeId === this.localNodeId) {
              throw new RpcError("remote/self-pair", "Cannot pair this server with itself");
            }
            this.assertUniquePeer(origin, undefined, outcome.handshake.nodeId);

            const peerId = randomUUID();
            let effectiveSshConfig = sshConfig;
            if (params.installAuthorizedKey === true) {
              const installKeyFn = this.sshRuntime?.installKeyImpl ?? installSshAuthorizedKey;
              const installedKey = await installKeyFn(sshConfig, {
                ...this.sshRuntime,
                peerId,
                keysDir: this.store.dataDir.path("ssh-keys"),
                askpass: this.askpass,
                password: passwordBuf?.toString("utf8"),
                sessionId: params.sessionId,
                signal: ctx.signal,
              });
              sshKeyPath = installedKey.keyPath;
              effectiveSshConfig = {
                ...sshConfig,
                identityFile: sshKeyPath,
                authMode: sshConfig.authMode === "password" ? "auto" : sshConfig.authMode,
              };
            }

            const now = new Date().toISOString();
            const record: PeerRecord = {
              peerId,
              ...(outcome.handshake.nodeId !== undefined
                ? { nodeId: outcome.handshake.nodeId }
                : {}),
              name:
                params.name ??
                (outcome.handshake.hostname?.trim().slice(0, 120) ||
                  effectiveSshConfig.host.slice(0, 120)),
              ...(params.color !== undefined ? { color: params.color } : {}),
              origin,
              token: outcome.handshake.token,
              enabled: true,
              transportKind: "ssh",
              ssh: effectiveSshConfig,
              ...(sshKeyPath !== undefined ? { sshKeyPath } : {}),
              createdAt: now,
              updatedAt: now,
            };

            tunnel = this.createTunnel(record);
            const useInstalledKey = sshKeyPath !== undefined;
            await tunnel.open({
              remotePort: outcome.handshake.port,
              interactive: !useInstalledKey,
              password: useInstalledKey ? undefined : passwordBuf?.toString("utf8"),
              sessionId: params.sessionId,
              signal: ctx.signal,
            });

            client = this.createClient(record, undefined, tunnel);
            await client.probe();
            record.name =
              params.name ?? (client.manifest?.hostname.trim().slice(0, 120) || record.name);
            record.nodeId = client.manifest?.nodeId ?? record.nodeId;
            this.assertUniquePeer(record.origin, record.peerId, record.nodeId, record.relayV2);
            this.store.save([...this.records(), record]);

            const installed = this.install(record, client, tunnel);
            client = undefined;
            tunnel = undefined;
            sshKeyPath = undefined;
            this.changed(installed.hostId);
            return { peer: this.summarize(installed) };
          } catch (error) {
            client?.close();
            tunnel?.close();
            removeSshKeyFiles(sshKeyPath);
            throw error;
          } finally {
            passwordBuf?.fill(0);
            passwordBuf = undefined;
          }
        }
        if (action === "syncMesh")
          return this.syncMesh(
            c.remotePeerSyncMeshParamsSchema.parse(input),
            undefined,
            ctx.signal,
          );
        if (action === "syncLinks") {
          const { links } = c.remotePeerSyncLinksParamsSchema.parse(input);
          return this.syncMesh({ links }, undefined, ctx.signal);
        }
        if (action === "enableRelay")
          return this.enableRelay(
            c.remotePeerEnableRelayParamsSchema.parse(input).peerId,
            ctx.signal,
          );
        if (action === "upgrade")
          return this.upgrades.upgrade(c.remotePeerUpgradeParamsSchema.parse(input), ctx.signal);
        if (action === "add" || action === "test") {
          const add = action === "add" ? c.remotePeerAddParamsSchema.parse(input) : undefined;
          const p = add ?? c.remotePeerTestParamsSchema.parse(input);
          const conn = parseConnectionLink(
            "peerId" in p && p.peerId ? this.get(p.peerId).record : p,
            linkOptions,
          );
          await this.check(conn.origin, conn.relayV2);
          if (add) this.assertUniquePeer(conn.origin, undefined, undefined, conn.relayV2);
          const now = new Date().toISOString();
          const defaultName = conn.relayV2
            ? conn.relayV2.hostId.slice(0, 12)
            : new URL(conn.origin).hostname.slice(0, 120);
          const record: PeerRecord = {
            peerId: randomUUID(),
            name: add?.name ?? defaultName,
            color: add?.color,
            origin: conn.origin,
            token: conn.token,
            enabled: true,
            ...(conn.relayV2 !== undefined
              ? { transportKind: "relay-v2" as const, relayV2: conn.relayV2 }
              : {}),
            createdAt: now,
            updatedAt: now,
          };
          const relayV2Tunnel = record.relayV2 ? this.createRelayV2Tunnel(record) : undefined;
          const client = this.createClient(record, undefined, undefined, relayV2Tunnel);
          try {
            if (relayV2Tunnel) await relayV2Tunnel.ensureConnected(ctx.signal);
            await client.probe();
          } catch (e) {
            client.close();
            relayV2Tunnel?.close();
            if (!add) return { ok: false, error: e instanceof Error ? e.message : "Probe failed" };
            throw e;
          }
          if (!add) {
            client.close();
            relayV2Tunnel?.close();
            return c.remotePeerTestResultSchema.parse({
              ...client.summary(),
              projects: client.manifest?.projects.map(({ id, name, path }) => ({
                id,
                name,
                path,
              })),
              ok: true,
            });
          }
          record.name = add.name ?? (client.manifest?.hostname.trim().slice(0, 120) || record.name);
          record.nodeId = client.manifest?.nodeId;
          if (
            relayV2Tunnel &&
            record.relayV2 &&
            relayV2Tunnel.currentRelayUrl !== record.relayV2.relayUrl
          ) {
            record.relayV2 = { ...record.relayV2, relayUrl: relayV2Tunnel.currentRelayUrl };
            record.origin = formatRelayV2PeerOrigin(record.relayV2);
          }
          try {
            this.assertUniquePeer(record.origin, record.peerId, record.nodeId, record.relayV2);
            this.store.save([...this.records(), record]);
          } catch (error) {
            client.close();
            relayV2Tunnel?.close();
            throw error;
          }
          const installed = this.install(record, client, undefined, relayV2Tunnel);
          this.changed(installed.hostId);
          if (add.pairBack === true || add.meshPeerIds?.length) {
            const pairing = await this.syncMesh(
              {
                peerIds: add.meshPeerIds ?? [],
                includeSelf: add.pairBack === true,
                selfOrigin: add.selfOrigin,
              },
              installed,
            );
            return { peer: this.summarize(installed), pairing };
          }
          return { peer: this.summarize(installed) };
        }
        const { peerId } = c.remotePeerIdParamsSchema.parse(input);
        const client = this.get(peerId);
        switch (action) {
          case "remove":
            this.upgrades.clearPeer(peerId);
            this.bumpPeerGeneration(peerId);
            this.cancelInFlightReconnect(peerId);
            this.store.save(this.records().filter((r) => r.peerId !== peerId));
            this.peerRealtimeCleanups.get(peerId)?.();
            this.peerRealtimeCleanups.delete(peerId);
            this.peerGroupCleanups.get(peerId)?.();
            this.peerGroupCleanups.delete(peerId);
            this.sources.get(peerId)?.close();
            this.sources.delete(peerId);
            this.peerHosts.delete(peerId);
            this.tunnels.get(peerId)?.close();
            this.tunnels.delete(peerId);
            this.relayV2Tunnels.get(peerId)?.close();
            this.relayV2Tunnels.delete(peerId);
            client.close();
            removeSshKeyFiles(client.record.sshKeyPath);
            this.clients.delete(peerId);
            this.emitGroupChange({ hostId: client.hostId });
            this.emitScheduleChange({ hostId: client.hostId });
            this.onPeerRemoved?.(client.hostId);
            this.changed(client.hostId);
            return { removed: true };
          case "update": {
            const p = c.remotePeerUpdateParamsSchema.parse(input);
            const old = client.record;
            if (isSshPeerRecord(old)) {
              return executeSshPeerUpdate({
                client,
                params: p,
                signal: ctx.signal,
                localNodeId: this.localNodeId,
                keysDir: this.store.dataDir.path("ssh-keys"),
                askpass: this.askpass,
                sshRuntime: this.sshRuntime,
                peerNodeId,
                isCurrentClient: (id, expected) => this.clients.get(id) === expected,
                assertUniquePeer: (origin, id, nodeId, relayV2) =>
                  this.assertUniquePeer(origin, id, nodeId, relayV2),
                createTunnel: (record) => this.createTunnel(record),
                createClient: (record, tunnel) => this.createClient(record, undefined, tunnel),
                saveRecord: (id, record) =>
                  this.store.save(this.records().map((r) => (r.peerId === id ? record : r))),
                install: (record, nextClient, nextTunnel) =>
                  this.install(record, nextClient, nextTunnel),
                bumpAndCancelReconnect: (id) => {
                  this.bumpPeerGeneration(id);
                  this.cancelInFlightReconnect(id);
                },
                clearUpgrade: (id) => this.upgrades.clearPeer(id),
                emitMetadataChanged: (hostId) => {
                  this.emitGroupChange({ hostId });
                  this.emitScheduleChange({ hostId });
                },
                changed: (hostId) => this.changed(hostId),
                summarize: (nextClient) => this.summarize(nextClient),
              });
            }
            const conn =
              p.connectionUrl || p.origin || p.token
                ? parseConnectionLink(
                    p.connectionUrl
                      ? p
                      : {
                          origin: p.origin ?? old.origin,
                          token: p.token ?? (p.origin ? undefined : old.token),
                          ...(p.origin === undefined && old.relayV2 !== undefined
                            ? { relayV2: old.relayV2 }
                            : {}),
                        },
                    linkOptions,
                  )
                : old;
            if (conn.origin !== old.origin) {
              await this.check(conn.origin, conn.relayV2);
              if (this.get(peerId) !== client) throw Error("Peer changed");
            }
            const nextColor = p.color === undefined ? old.color : (p.color ?? undefined);
            const record: PeerRecord = {
              ...old,
              origin: conn.origin,
              token: conn.token,
              nodeId: conn.origin === old.origin ? peerNodeId(client) : undefined,
              enabled: p.enabled ?? old.enabled,
              name: p.name ?? old.name,
              updatedAt: new Date().toISOString(),
            };
            if (conn.relayV2 !== undefined) {
              record.transportKind = "relay-v2";
              record.relayV2 = conn.relayV2;
            } else {
              delete record.relayV2;
              if (record.transportKind === "relay-v2") delete record.transportKind;
            }
            if (nextColor !== undefined) {
              record.color = nextColor;
            } else {
              delete record.color;
            }
            let probedClient: PeerHostClient | undefined;
            let probedRelayV2Tunnel: PeerRelayV2Tunnel | undefined;
            if (
              record.enabled &&
              (conn.origin !== old.origin || conn.token !== old.token || !old.enabled)
            ) {
              const candidateTunnel = record.relayV2 ? this.createRelayV2Tunnel(record) : undefined;
              const candidate = this.createClient(record, undefined, undefined, candidateTunnel);
              try {
                if (candidateTunnel) await candidateTunnel.ensureConnected(ctx.signal);
                await candidate.probe();
                if (
                  candidateTunnel &&
                  record.relayV2 &&
                  candidateTunnel.currentRelayUrl !== record.relayV2.relayUrl
                ) {
                  record.relayV2 = {
                    ...record.relayV2,
                    relayUrl: candidateTunnel.currentRelayUrl,
                  };
                  record.origin = formatRelayV2PeerOrigin(record.relayV2);
                }
                record.nodeId = candidate.manifest?.nodeId;
                probedClient = candidate;
                probedRelayV2Tunnel = candidateTunnel;
              } catch (e) {
                candidate.close();
                candidateTunnel?.close();
                if (e instanceof Error && e.message === "Cannot pair this server with itself") {
                  throw e;
                }
              }
              if (this.clients.get(peerId) !== client) {
                probedClient?.close();
                probedRelayV2Tunnel?.close();
                throw Error("Peer changed");
              }
            }
            try {
              this.assertUniquePeer(record.origin, peerId, record.nodeId, record.relayV2);
              this.store.save(this.records().map((r) => (r.peerId === peerId ? record : r)));
            } catch (error) {
              probedClient?.close();
              probedRelayV2Tunnel?.close();
              throw error;
            }
            if (
              record.enabled === old.enabled &&
              record.origin === old.origin &&
              record.token === old.token
            ) {
              client.record = record;
              this.emitGroupChange({ hostId: client.hostId });
              this.emitScheduleChange({ hostId: client.hostId });
              this.changed(client.hostId);
              return { peer: this.summarize(client) };
            }
            const next = this.install(record, probedClient, undefined, probedRelayV2Tunnel);
            if (!record.enabled || record.origin !== old.origin) this.upgrades.clearPeer(peerId);
            this.changed(next.hostId);
            return { peer: this.summarize(next) };
          }
          case "reconnect": {
            if (isSshPeerRecord(client.record) && client.record.ssh && client.record.enabled) {
              const sessionId =
                input &&
                typeof input === "object" &&
                "sessionId" in input &&
                typeof (input as { sessionId?: unknown }).sessionId === "string"
                  ? (input as { sessionId: string }).sessionId
                  : undefined;
              const password =
                input &&
                typeof input === "object" &&
                "password" in input &&
                typeof (input as { password?: unknown }).password === "string"
                  ? (input as { password: string }).password
                  : undefined;
              const installed = await this.reconnectSshPeerClient(peerId, client, {
                interactive: true,
                password,
                sessionId,
                signal: ctx.signal,
              });
              return { peer: this.summarize(installed) };
            }
            const next = this.install(client.record);
            this.changed(next.hostId);
            return { peer: this.summarize(next) };
          }
          case "usage": {
            // Only the usage page's own methods reach the Peer's Host; it validates the params.
            const { method, params } = c.remotePeerUsageParamsSchema.parse(input);
            return client.post("rpc", { method, params: params ?? {} }, { timeoutMs: 60_000 });
          }
          case "listDirs":
            return client.listDirs(c.remotePeerListDirsParamsSchema.parse(input).path);
          case "createDir": {
            const p = c.remotePeerCreateDirParamsSchema.parse(input);
            return client.createDir(p.parentPath, p.name);
          }
          case "createWorkspace":
            return client.createWorkspace(c.remotePeerCreateWorkspaceParamsSchema.parse(input));
          case "renameWorkspace":
            return client.renameWorkspace(c.remotePeerRenameWorkspaceParamsSchema.parse(input));
          case "deleteWorkspace":
            return client.deleteWorkspace(
              c.remotePeerDeleteWorkspaceParamsSchema.parse(input).workspaceId,
            );
          default:
            throw Error("Unknown peer method");
        }
      });
  }

  close() {
    this.upgrades.close();
    this.latestRelease?.close();
    this.pendingSshKeys.close();
    for (const peerId of [...this.reconnectInFlight.keys()]) {
      this.bumpPeerGeneration(peerId);
      this.cancelInFlightReconnect(peerId);
    }
    for (const stop of this.peerRealtimeCleanups.values()) stop();
    this.peerRealtimeCleanups.clear();
    for (const stop of this.peerGroupCleanups.values()) stop();
    this.peerGroupCleanups.clear();
    this.groupChangeListeners.clear();
    this.scheduleChangeListeners.clear();
    this.roleChangeListeners.clear();
    for (const s of this.sources.values()) s.close();
    this.sources.clear();
    this.peerHosts.clear();
    for (const p of this.clients.values()) p.close();
    for (const t of this.tunnels.values()) t.close();
    this.tunnels.clear();
    for (const t of this.relayV2Tunnels.values()) t.close();
    this.relayV2Tunnels.clear();
    this.askpass.close();
  }
}

export function createCompositeRemoteCall(
  manager: PeerHostManager,
  desktop: RemoteSessionCall,
): RemoteSessionCall {
  return async (op) => {
    if (op.kind === "hosts") {
      const [peers, others] = await Promise.all([
        manager.hosts(),
        Promise.resolve()
          .then(() => desktop(op))
          .catch(() => []),
      ]);
      return [...peers, ...(Array.isArray(others) ? others : [])];
    }
    return op.hostId.startsWith("remote-peer:") ? manager.call(op) : desktop(op);
  };
}
