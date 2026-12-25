import type { Server } from "node:http";
import type { RequestTrust } from "../request-trust.ts";
import { RelayTls } from "./tls.ts";
import type {
  WebAccessState,
  WebRelayKind,
  WebRelaySelfUpdateResult,
  WebRelayState,
  WebRelayV2Node,
} from "@codexhost/shared-contracts";
import { readServiceOptions, writeServiceOptions } from "../background-service.ts";
import type { DataDir } from "../store.ts";
import type { RelayV2AccountProfile } from "../relay-account-pairing.ts";
import { relayIdentity } from "./identity.ts";
import { connectRelay } from "./client.ts";
import { Certificates, migrateLegacyRelayCertFiles } from "./certificates.ts";
import { formatStagedRelayV2PairingUrl } from "./migration.ts";
import {
  OFFICIAL_RELAY_HOST,
  OFFICIAL_RELAY_V2_URL,
  OFFICIAL_RELAY_V2_WEB_ENTRY_URL,
  mergeRelaySetSettings,
  projectRelayAccess,
  relayHost,
  relayKind,
  relayProtocol,
  relayV2DialUrl,
  relayV2Url,
  relayV2WebEntryUrl,
} from "./settings.ts";
import {
  connectRelayV2,
  type RelayV2ClientHandle,
  type RelayV2ConnectingDetail,
  type RelayV2ConnectingReason,
} from "../remote-relay-v2/client.ts";
import { formatRelayV2AccessUrl, type RelayV2TransportMode } from "../remote-relay-v2/links.ts";
import {
  DEFAULT_OFFICIAL_NODE,
  fetchRelayV2NodesResult,
  filterRelayV2CandidateNodes,
  isRelayV2NodePrimaryEligible,
  isRelayV2ProbeUnusableReason,
  probeRelayV2Node,
  probeRelayV2Nodes,
  sortProbedRelayV2Nodes,
  toWebRelayV2Nodes,
  type RelayV2DirectoryNode,
  type RelayV2RankedNode,
} from "../remote-relay-v2/nodes.ts";
import { OfficialV2CatalogCache, previewOfficialV2Nodes } from "./v2-catalog-cache.ts";
import {
  buildOfficialConnectedV2State,
  normalizeNodeUrlKey,
  OfficialV2PinnedChannel,
  pickOfficialV2FallbackNode,
  type ActiveV2Slot,
  type OfficialV2PinnedSlotInfo,
  type PendingRelayV2Migration,
  type RelaySetConfiguration,
  type RelayV2MigrationReady,
  type RelayV2MigrationTarget,
  type RemoteRelayV2Options,
} from "./v2-pinned-channel.ts";
import {
  createV2TokenRevocationHandler,
  DEFAULT_OFFICIAL_AUXILIARY_EXCLUDE_TTL_MS,
  evaluateOfficialV2OptimizeSwitch,
  OfficialV2AuxiliaryPool,
  type OfficialV2AuxiliarySlotInfo,
  type OfficialV2OptimizeStreak,
} from "./v2-official-pool.ts";
import { SelfHostedRelayV2Updater } from "./v2-self-hosted-update.ts";
import { RpcError } from "../transport.ts";

export type {
  OfficialV2AuxiliarySlotInfo,
  OfficialV2PinnedSlotInfo,
  RelaySetConfiguration,
  RelayV2MigrationReady,
  RelayV2MigrationTarget,
  RemoteRelayV2Options,
};

const DEFAULT_V2_MIGRATION_TIMEOUT_MS = 20_000;
const DEFAULT_V2_FAILOVER_COOLDOWN_MS = 15_000;
const DEFAULT_V2_FAILOVER_FAILURE_THRESHOLD = 2;
const DEFAULT_V2_CUTOVER_TIMEOUT_MS = 10_000;
const DEFAULT_V2_ALL_DRAINING_RETRY_MS = 30_000;
const MAX_V2_ALL_DRAINING_RETRY_MS = 60_000;
const DEFAULT_V2_OPTIMIZE_INTERVAL_MS = 15 * 60_000;
const DEFAULT_V2_OPTIMIZE_COOLDOWN_MS = 15 * 60_000;

/** Owns the saved switch and the lifetime of this Web process's relay connection. */
export class RemoteRelay {
  state: WebRelayState = { status: "off" };
  private disconnect: (() => void) | undefined;
  private v2Handle: RelayV2ClientHandle | undefined;
  private v2ActiveSlot: ActiveV2Slot | undefined;
  private v2PrimaryConnected = false;
  private v2FallbackConnectingReason: "quota-draining" | "unreachable" = "unreachable";
  private readonly v2PinnedChannel: OfficialV2PinnedChannel;
  private readonly v2AuxiliaryPool: OfficialV2AuxiliaryPool;
  private readonly v2CatalogCache: OfficialV2CatalogCache;
  private readonly drainingV2Handles = new Set<RelayV2ClientHandle>();
  private v2SupportsCompactLink = false;
  private readonly selfHostedUpdater: SelfHostedRelayV2Updater;
  private v2Session = 0;
  private readonly v2FailedFallbackUrls = new Set<string>();
  private v2LastFailoverAt = 0;
  private v2FailoverInFlight = false;
  private v2DeferredFailoverTimer: NodeJS.Timeout | undefined;
  private v2AllDrainingRetryTimer: NodeJS.Timeout | undefined;
  private v2OptimizeTimer: NodeJS.Timeout | undefined;
  private v2OptimizeInFlight = false;
  private v2LastOptimizeAt = 0;
  private v2OptimizeCandidateStreak: OfficialV2OptimizeStreak | undefined;
  private pendingV2Migration: PendingRelayV2Migration | undefined;
  private drainingV1: { disconnect: () => void; timer: NodeJS.Timeout } | undefined;
  private readonly v2RevocationTimers = new Set<NodeJS.Timeout>();
  private v1Session = 0;
  private readonly server: Server;
  private readonly tls: RelayTls;
  private readonly certificates: Certificates;
  private hostname: string | undefined;
  private quotaUntil: string | undefined;
  private quotaTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly data: DataDir,
    private readonly authenticated: boolean,
    server: Server,
    trust: RequestTrust,
    private readonly connect = connectRelay,
    private readonly v2Options?: RemoteRelayV2Options,
  ) {
    this.server = server;
    // Legacy files belong to the legacy assignment, which migrated to its own endpoint; after
    // a control address change they have no owner and must not reach another endpoint.
    const saved = readServiceOptions(data);
    const host = relayHost(saved);
    const owner = host && saved.relayRegistrations[host]?.hostname ? host : undefined;
    migrateLegacyRelayCertFiles(data, owner);
    this.tls = new RelayTls(server, trust);
    this.certificates = new Certificates(data, this.tls, () => this.updateCertificateState());
    const sharedChannelDeps = {
      getIdentity: () => relayIdentity(this.data),
      getAppVersion: () => this.v2Options?.appVersion ?? "0.0.0",
      getPeerId: () => this.v2Options?.peerId,
      resolveLocalPort: this.resolveLocalPort,
      resolvePskCandidates: this.resolvePskCandidates,
      ...this.officialAccountConnectOpts(),
      isOfficialActive: () => this.authenticated && this.isOfficialV2DirectoryAllowed(),
      getConnectV2: () => this.v2Options?.connectV2 ?? connectRelayV2,
    };
    this.v2PinnedChannel = new OfficialV2PinnedChannel({
      ...sharedChannelDeps,
      getProbeNode: () => this.v2Options?.probeNode ?? probeRelayV2Node,
      hasMockedConnectWithoutProbe: () =>
        this.v2Options?.connectV2 !== undefined && this.v2Options.probeNode === undefined,
      getFailoverCooldownMs: () =>
        this.v2Options?.failoverCooldownMs ?? DEFAULT_V2_FAILOVER_COOLDOWN_MS,
      getFailoverFailureThreshold: () =>
        this.v2Options?.failoverFailureThreshold ?? DEFAULT_V2_FAILOVER_FAILURE_THRESHOLD,
      getAllDrainingRetryMs: () =>
        this.v2Options?.allDrainingRetryMs ?? DEFAULT_V2_ALL_DRAINING_RETRY_MS,
    });
    this.v2CatalogCache = new OfficialV2CatalogCache(data);
    this.v2AuxiliaryPool = new OfficialV2AuxiliaryPool({
      ...sharedChannelDeps,
      getProbeResults: () => this.v2CatalogCache.probes,
      getExcludeTtlMs: () =>
        this.v2Options?.auxiliaryExcludeTtlMs ?? DEFAULT_OFFICIAL_AUXILIARY_EXCLUDE_TTL_MS,
      onStatusChanged: () => this.reconcileOfficialV2StateFromAux(),
    });
    this.selfHostedUpdater = new SelfHostedRelayV2Updater({
      ...v2Options,
      readSaved: () => readServiceOptions(this.data),
      isAuthenticated: () => this.authenticated,
    });
    this.v2Options?.accessTokens?.onRevoked(
      createV2TokenRevocationHandler(this.v2RevocationTimers, () => {
        this.v2Handle?.revokeInvalidSessions();
        this.v2PinnedChannel.revokeInvalidSessions();
        this.v2AuxiliaryPool.revokeInvalidSessions();
        this.pendingV2Migration?.handle?.revokeInvalidSessions();
        for (const draining of [...this.drainingV2Handles]) {
          draining.revokeInvalidSessions();
        }
      }),
    );
  }

  /** True while a v1 connection remains active alongside a staged Relay v2 bridge. */
  get dualActive(): boolean {
    return this.pendingV2Migration !== undefined && !this.pendingV2Migration.alreadyV2;
  }

  /** Live state of the staged Relay v2 bridge during migration, if any. */
  get pendingV2State(): WebRelayState | undefined {
    return this.pendingV2Migration?.state;
  }

  /** Optional secondary SPKI-pinned bare-IP control channel state in official v2 mode. */
  get activePinnedV2Slot(): OfficialV2PinnedSlotInfo | undefined {
    return this.v2PinnedChannel.activeInfo;
  }

  /** Lightweight auxiliary control-plane slots maintained on sibling official nodes. */
  get activeAuxiliaryV2Slots(): readonly OfficialV2AuxiliarySlotInfo[] {
    return this.v2AuxiliaryPool.activeSlots;
  }

  /**
   * True only when this Host is configured for official Relay v2 (or unconfigured new setup).
   * Self-hosted relays and legacy v1 configurations must never query the official directory.
   */
  isOfficialV2DirectoryAllowed(): boolean {
    const saved = readServiceOptions(this.data);
    if (relayKind(saved) !== "official") return false;
    if (saved.relayProtocol === "v1") return false;
    if (saved.relayProtocol === "v2") return true;
    // Unconfigured default setup (no saved v1 hostname/custom host) defaults to official v2.
    return saved.relayRegistrations[OFFICIAL_RELAY_HOST]?.hostname === undefined;
  }

  get access(): NonNullable<WebAccessState["relay"]> {
    const saved = readServiceOptions(this.data);
    const connectedRelayUrl =
      this.state.status === "connected" && this.state.protocol === "v2"
        ? this.state.relayUrl
        : undefined;
    const v2Nodes: WebRelayV2Node[] | undefined = this.isOfficialV2DirectoryAllowed()
      ? this.v2CatalogCache.toWebNodes(connectedRelayUrl)
      : undefined;
    return projectRelayAccess({
      saved,
      authenticated: this.authenticated,
      state: this.state,
      v2Nodes,
      ...this.selfHostedUpdater.projection(saved, this.state),
      quotaUntil: this.quotaUntil,
    });
  }

  ensureLatestRelayV2Version(): Promise<string | undefined> {
    return this.selfHostedUpdater.ensureLatestVersion();
  }
  updateSelfHostedV2(): Promise<WebRelaySelfUpdateResult> {
    return this.selfHostedUpdater.triggerUpdate();
  }

  private resolveLocalPort = (): number | undefined => {
    const explicit = this.v2Options?.localPort?.();
    if (explicit !== undefined && explicit > 0) return explicit;
    const address = this.server.address();
    return typeof address === "object" && address !== null ? address.port : undefined;
  };

  private resolvePskCandidates = (): readonly string[] => {
    if (this.v2Options?.getPskCandidates) return this.v2Options.getPskCandidates();
    const secret = this.v2Options?.accessTokens?.current().secret;
    return secret ? [secret] : [];
  };

  private resolveOfficialRelayToken = (): string | undefined =>
    relayKind(readServiceOptions(this.data)) === "official"
      ? this.v2Options?.getRelayToken?.()
      : undefined;

  private officialAccountConnectOpts = () => ({
    getRelayToken: this.resolveOfficialRelayToken,
    ...(this.v2Options?.accountPresence ? { accountPresence: this.v2Options.accountPresence } : {}),
  });
  private isOfficialV2Saved = () => {
    const s = readServiceOptions(this.data);
    return relayKind(s) === "official" && relayProtocol(s) === "v2";
  };
  refreshRelayAuth(t: string): void {
    if (this.isOfficialV2Saved()) {
      this.v2Handle?.refreshAuth?.(t);
      this.v2PinnedChannel.refreshAuth(t);
      this.v2AuxiliaryPool.refreshAuth(t);
    }
    if (this.pendingV2Migration?.kind === "official")
      this.pendingV2Migration.handle?.refreshAuth?.(t);
  }
  updateAccountProfile(p: RelayV2AccountProfile): void {
    if (this.isOfficialV2Saved()) {
      this.v2Handle?.updateProfile?.(p);
      this.v2PinnedChannel.updateProfile(p);
      this.v2AuxiliaryPool.updateProfile(p);
    }
    if (this.pendingV2Migration?.kind === "official")
      this.pendingV2Migration.handle?.updateProfile?.(p);
  }
  private setOfficialV2State(next: WebRelayState): void {
    const prev = this.state;
    this.state = next;
    const prevUrl =
      prev.status === "connected" && prev.protocol === "v2" ? prev.relayUrl : undefined;
    const nextUrl =
      next.status === "connected" && next.protocol === "v2" ? next.relayUrl : undefined;
    const prevReason = "reason" in prev ? prev.reason : undefined;
    const nextReason = "reason" in next ? next.reason : undefined;
    if (prev.status !== next.status || prevUrl !== nextUrl || prevReason !== nextReason) {
      this.v2Options?.onStateChanged?.();
    }
  }
  private clearV2OptimizeTimer(): void {
    clearTimeout(this.v2OptimizeTimer);
    this.v2OptimizeTimer = undefined;
    this.v2OptimizeCandidateStreak = undefined;
  }
  private clearV2FailoverTimers(): void {
    clearTimeout(this.v2DeferredFailoverTimer);
    clearTimeout(this.v2AllDrainingRetryTimer);
    this.v2DeferredFailoverTimer = this.v2AllDrainingRetryTimer = undefined;
    this.clearV2OptimizeTimer();
  }

  private isV2SlotIdle(slot: ActiveV2Slot): boolean {
    return slot.handle.hasActiveTunnels
      ? !slot.handle.hasActiveTunnels()
      : (slot.handle.activeBridgeCount?.() ?? 0) === 0;
  }

  private scheduleOfficialV2Optimize(session: number): void {
    if (session !== this.v2Session) return;
    if (!this.isOfficialV2DirectoryAllowed()) return;
    // Keep offline deterministic unit tests (that mock only connectV2 without fetchNodes/probeNode)
    // free of background network probes.
    if (
      this.v2Options?.connectV2 !== undefined &&
      this.v2Options.fetchNodes === undefined &&
      this.v2Options.probeNode === undefined
    ) {
      return;
    }
    const intervalMs = this.v2Options?.optimizeIntervalMs ?? DEFAULT_V2_OPTIMIZE_INTERVAL_MS;
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) return;

    if (this.v2OptimizeTimer !== undefined) {
      clearTimeout(this.v2OptimizeTimer);
    }
    this.v2OptimizeTimer = setTimeout(
      () => {
        this.v2OptimizeTimer = undefined;
        void this.runOfficialV2OptimizeCheck(session);
      },
      Math.max(10, intervalMs),
    );
    this.v2OptimizeTimer.unref();
  }

  private async runOfficialV2OptimizeCheck(session: number): Promise<void> {
    if (session !== this.v2Session) return;
    if (!this.isOfficialV2DirectoryAllowed()) return;
    if (this.state.status !== "connected" || this.state.protocol !== "v2") return;
    if (
      this.v2FailoverInFlight ||
      this.v2OptimizeInFlight ||
      this.pendingV2Migration !== undefined
    ) {
      this.scheduleOfficialV2Optimize(session);
      return;
    }

    const activeSlot = this.v2ActiveSlot;
    if (!activeSlot) return;

    const cooldownMs = this.v2Options?.optimizeCooldownMs ?? DEFAULT_V2_OPTIMIZE_COOLDOWN_MS;
    if (
      !this.isV2SlotIdle(activeSlot) ||
      (this.v2LastOptimizeAt > 0 && Date.now() - this.v2LastOptimizeAt < cooldownMs)
    ) {
      this.scheduleOfficialV2Optimize(session);
      return;
    }

    this.v2OptimizeInFlight = true;
    try {
      const catalog = await this.refreshV2Nodes(false);
      if (session !== this.v2Session) return;
      const candidates = filterRelayV2CandidateNodes(catalog);
      if (candidates.length === 0) {
        this.v2OptimizeCandidateStreak = undefined;
        return;
      }

      const probeFn = this.v2Options?.probeNode ?? probeRelayV2Node;
      const probed = await probeRelayV2Nodes(candidates, probeFn);
      if (session !== this.v2Session) return;
      for (const item of probed) {
        if (item.probe) {
          this.v2CatalogCache.probes.set(item.url, item.probe);
          if (item.probe.reachable && isRelayV2ProbeUnusableReason(item.probe.reason)) {
            this.v2AuxiliaryPool.markNodeExcluded(item.url);
          } else if (item.probe.reachable && !isRelayV2ProbeUnusableReason(item.probe.reason)) {
            this.v2AuxiliaryPool.clearNodeExclusion(item.url);
          }
        }
      }
      if (this.v2ActiveSlot === activeSlot && this.v2AuxiliaryPool.isActiveForSession(session)) {
        this.v2AuxiliaryPool.sync(session, activeSlot.relayUrl, this.v2CatalogCache.nodes);
      }

      if (
        this.state.status !== "connected" ||
        this.v2ActiveSlot !== activeSlot ||
        this.v2FailoverInFlight ||
        this.pendingV2Migration !== undefined
      ) {
        return;
      }

      const evaluation = evaluateOfficialV2OptimizeSwitch({
        probed,
        activeSlot,
        hostId: relayIdentity(this.data).id,
        streak: this.v2OptimizeCandidateStreak,
      });
      this.v2OptimizeCandidateStreak = evaluation.nextStreak;
      if (!evaluation.switchTo || !this.isV2SlotIdle(activeSlot)) {
        return;
      }

      const promoted = await this.stageAndPromoteOfficialV2Candidate(
        session,
        evaluation.switchTo.best,
        activeSlot,
        evaluation.switchTo.transport,
        evaluation.switchTo.score,
      );
      if (session !== this.v2Session) return;
      this.v2OptimizeCandidateStreak = undefined;
      if (promoted) {
        this.v2LastOptimizeAt = Date.now();
      }
    } finally {
      if (session === this.v2Session) {
        this.v2OptimizeInFlight = false;
        if (this.state.status === "connected" && this.v2ActiveSlot !== undefined) {
          this.scheduleOfficialV2Optimize(session);
        }
      }
    }
  }

  private closeAllDrainingV2Handles(): void {
    for (const handle of [...this.drainingV2Handles]) {
      this.drainingV2Handles.delete(handle);
      handle.close();
    }
  }

  private drainHandleForCutover(handle: RelayV2ClientHandle): void {
    if (handle.drainForCutover) {
      this.drainingV2Handles.add(handle);
      handle.drainForCutover();
      if ((handle.activeBridgeCount?.() ?? 0) === 0) {
        this.drainingV2Handles.delete(handle);
      }
      return;
    }
    handle.close();
  }

  start(): void {
    if (!this.authenticated) return;
    const saved = readServiceOptions(this.data);
    if (relayProtocol(saved) === "v2") {
      this.startV2(saved);
      return;
    }
    const host = relayHost(saved);
    if (!host) return;
    const official = relayKind(saved) === "official";
    const registration = saved.relayRegistrations[host];
    const session = ++this.v1Session;
    this.disconnect = this.connect({
      host,
      identity: relayIdentity(this.data),
      name: registration?.name ?? "",
      invite: official ? (registration?.invite ?? "") : "",
      connecting: (reason) => {
        if (session !== this.v1Session) return;
        this.certificates.stop();
        this.hostname = undefined;
        this.state = { status: "connecting", ...(reason ? { reason } : {}) };
      },
      registered: (registration) => {
        if (session !== this.v1Session) return;
        const { hostname } = registration;
        this.hostname = hostname;
        const saved = readServiceOptions(this.data);
        if (saved.relayRegistrations[host]?.hostname !== hostname) {
          saved.relayRegistrations[host] = { ...saved.relayRegistrations[host], hostname };
          writeServiceOptions(this.data, saved);
        }
        this.certificates.start(hostname, host, registration);
      },
      certificateAuthority: (authority) => {
        if (session !== this.v1Session) return;
        this.certificates.certificateAuthority(authority);
      },
      stopped: (reason) => {
        if (session !== this.v1Session) return;
        this.certificates.stop();
        this.hostname = undefined;
        if (
          reason === "invite" ||
          reason === "name-taken" ||
          reason === "banned" ||
          reason === "unauthorized"
        ) {
          this.setEnabled(false);
          if (reason === "invite" || reason === "name-taken") {
            const saved = readServiceOptions(this.data);
            const registration = saved.relayRegistrations[host];
            if (registration) delete registration.hostname;
            writeServiceOptions(this.data, saved);
          }
          this.state = { status: "off", reason };
        } else {
          this.state = { status: "stopped", reason };
        }
      },
      notice: (until) => {
        if (session !== this.v1Session) return;
        clearTimeout(this.quotaTimer);
        this.quotaUntil = until;
        this.quotaTimer = setTimeout(
          () => {
            this.quotaUntil = undefined;
          },
          Date.parse(until) - Date.now(),
        );
        this.quotaTimer.unref();
      },
      tcp: (stream, request) => {
        if (this.hostname === undefined) return;
        this.tls.accept(stream, request, this.hostname);
      },
    });
  }

  /**
   * Refreshes the pinned official Relay v2 node directory (`https://app.chost.dev/v2/nodes.json`).
   * Preserves the last trusted directory on network/parse/empty failures and persists trusted
   * snapshots locally for restart fallback. Self-hosted hosts never query the official directory.
   */
  async refreshV2Nodes(force = false): Promise<readonly RelayV2DirectoryNode[]> {
    if (!this.isOfficialV2DirectoryAllowed()) return [];
    const session = this.v2Session;
    const fetcher =
      this.v2Options?.fetchNodes ??
      (this.v2Options?.connectV2 !== undefined ? undefined : fetchRelayV2NodesResult);
    const catalog = await this.v2CatalogCache.load(force, fetcher);
    const { protocol, status } = this.state;
    const active = protocol === "v2" && (status === "connecting" || status === "connected");
    if (active && session === this.v2Session) {
      void this.v2PinnedChannel.syncCatalog(session, this.v2CatalogCache.pinnedNodes);
      if (this.v2ActiveSlot !== undefined || this.v2AuxiliaryPool.isActiveForSession(session)) {
        this.v2AuxiliaryPool.sync(session, this.v2ActiveSlot?.relayUrl, this.v2CatalogCache.nodes);
      }
    }
    return catalog;
  }

  /**
   * On-demand probe of all official directory nodes for the Layer 2 read-only UI ("Re-test").
   * Never migrates or interrupts an active healthy connection; when an official v2 session is
   * stuck waiting on the retry timer with no active primary handle, immediately attaches to the
   * best usable node discovered by the probe.
   */
  async probeV2Nodes(): Promise<WebRelayV2Node[]> {
    if (!this.isOfficialV2DirectoryAllowed()) return previewOfficialV2Nodes(this.v2Options);
    const session = this.v2Session;
    const catalog = await this.refreshV2Nodes(true);
    const healthyNodes = catalog.filter((node) => isRelayV2NodePrimaryEligible(node));
    let probed: RelayV2RankedNode[] = [];
    if (healthyNodes.length > 0) {
      const probeFn = this.v2Options?.probeNode ?? probeRelayV2Node;
      probed = await probeRelayV2Nodes(healthyNodes, probeFn);
      if (session === this.v2Session) {
        for (const item of probed) {
          if (item.probe) {
            this.v2CatalogCache.probes.set(item.url, item.probe);
            if (item.probe.reachable && isRelayV2ProbeUnusableReason(item.probe.reason)) {
              this.v2AuxiliaryPool.markNodeExcluded(item.url);
            } else if (item.probe.reachable && !isRelayV2ProbeUnusableReason(item.probe.reason)) {
              this.v2AuxiliaryPool.clearNodeExclusion(item.url);
            }
          }
        }
        if (this.v2AuxiliaryPool.isActiveForSession(session)) {
          this.v2AuxiliaryPool.sync(
            session,
            this.v2ActiveSlot?.relayUrl,
            this.v2CatalogCache.nodes,
          );
        }
      }
    }

    if (
      probed.length > 0 &&
      this.authenticated &&
      readServiceOptions(this.data).relayEnabled &&
      this.isOfficialV2DirectoryAllowed() &&
      session === this.v2Session &&
      !this.v2Handle &&
      !this.v2ActiveSlot &&
      !this.v2FailoverInFlight &&
      this.pendingV2Migration === undefined &&
      this.v2AllDrainingRetryTimer !== undefined &&
      (this.state.status === "connecting" ||
        (this.state.status === "connected" && this.v2AuxiliaryPool.hasConnectedSlot()))
    ) {
      const ranked = sortProbedRelayV2Nodes(probed, {
        hostId: relayIdentity(this.data).id,
      });
      if (ranked.length > 0) {
        clearTimeout(this.v2AllDrainingRetryTimer);
        this.v2AllDrainingRetryTimer = undefined;
        this.v2FailedFallbackUrls.clear();
        const best = ranked[0]!;
        this.attachOfficialV2Slot(session, best, best.probe?.transport, best.probe?.score);
      }
    }

    const connectedRelayUrl =
      this.state.status === "connected" && this.state.protocol === "v2"
        ? this.state.relayUrl
        : undefined;
    return toWebRelayV2Nodes(this.v2CatalogCache.nodes, this.v2CatalogCache.probes, {
      connectedRelayUrl,
    });
  }

  /**
   * Unified official Relay v2 node selection pipeline used by initial enable, v1->v2 upgrade,
   * and failover. Always refreshes (when requested), probes health/capacity, updates cached UI
   * telemetry, and ranks candidates with 30ms speed tier + activeConns/capacity + hostId tie-break.
   */
  private async selectOfficialV2Nodes(
    options: {
      readonly forceRefresh?: boolean | undefined;
      readonly excludeUrls?: ReadonlySet<string> | undefined;
    } = {},
  ): Promise<{
    readonly ranked: readonly RelayV2RankedNode[];
    readonly fallbackCandidates: readonly RelayV2DirectoryNode[];
    readonly allQuotaDraining: boolean;
  }> {
    const session = this.v2Session;
    const catalog = await this.refreshV2Nodes(options.forceRefresh === true);
    const candidates = filterRelayV2CandidateNodes(catalog);
    if (candidates.length === 0) {
      return { ranked: [], fallbackCandidates: [], allQuotaDraining: false };
    }

    const excluded = options.excludeUrls
      ? new Set([...options.excludeUrls].map((u) => normalizeNodeUrlKey(u)))
      : undefined;

    // When a test mocks `connectV2` + `fetchNodes` returning a single node without supplying
    // `probeNode`, avoid making real outbound HTTPS /healthz requests to synthetic URLs.
    if (
      candidates.length === 1 &&
      this.v2Options?.connectV2 !== undefined &&
      this.v2Options.probeNode === undefined
    ) {
      const only = candidates[0]!;
      const isExcluded = excluded?.has(normalizeNodeUrlKey(only.url)) === true;
      return {
        ranked: isExcluded ? [] : [{ ...only }],
        fallbackCandidates: [],
        allQuotaDraining: false,
      };
    }

    const probeFn = this.v2Options?.probeNode ?? probeRelayV2Node;
    const probed = await probeRelayV2Nodes(candidates, probeFn);
    if (session === this.v2Session) {
      for (const item of probed) {
        if (item.probe) {
          this.v2CatalogCache.probes.set(item.url, item.probe);
          if (item.probe.reachable && isRelayV2ProbeUnusableReason(item.probe.reason)) {
            this.v2AuxiliaryPool.markNodeExcluded(item.url);
          } else if (
            item.probe.reachable &&
            !isRelayV2ProbeUnusableReason(item.probe.reason) &&
            !excluded?.has(normalizeNodeUrlKey(item.url))
          ) {
            this.v2AuxiliaryPool.clearNodeExclusion(item.url);
          }
        }
      }
    }

    const ranked = sortProbedRelayV2Nodes(probed, {
      hostId: relayIdentity(this.data).id,
      excludeUrls: options.excludeUrls,
    });

    const eligibleProbed = probed.filter((item) => !excluded?.has(normalizeNodeUrlKey(item.url)));

    const allQuotaDraining =
      ranked.length === 0 &&
      eligibleProbed.length > 0 &&
      eligibleProbed.every(
        (item) => item.probe?.reachable === true && isRelayV2ProbeUnusableReason(item.probe.reason),
      );

    // Only unreachable candidates (probe failed/timed out) are eligible for fallback WS connect;
    // nodes that explicitly responded with quota_draining/quota_exceeded/draining are skipped.
    const fallbackCandidates =
      ranked.length === 0 && !allQuotaDraining
        ? eligibleProbed.filter((item) => !item.probe?.reachable)
        : [];

    return { ranked, fallbackCandidates, allQuotaDraining };
  }

  private startV2(saved: ReturnType<typeof readServiceOptions>): void {
    const selfHosted = relayKind(saved) === "self-hosted";
    const webEntryUrl = relayV2WebEntryUrl(saved);
    const session = ++this.v2Session;
    this.v2PrimaryConnected = false;
    this.v2FallbackConnectingReason = "unreachable";
    this.v2FailoverInFlight = false;
    this.v2OptimizeInFlight = false;
    this.v2LastOptimizeAt = 0;
    this.v2FailedFallbackUrls.clear();
    this.clearV2FailoverTimers();

    if (selfHosted) {
      this.v2PinnedChannel.stop();
      this.v2AuxiliaryPool.stop();
      const url = relayV2Url(saved);
      if (!url) return;
      const dialUrl = relayV2DialUrl(saved);
      this.attachV2NodeConnection({
        session,
        relayUrl: url,
        ...(dialUrl && dialUrl !== url ? { dialUrl } : {}),
        webEntryUrl,
        accessKey: saved.relayV2AccessKey,
        pin: saved.relayV2Pin,
      });
      return;
    }

    // Official Relay v2: when a test mocks connectV2 without supplying fetchNodes or probeNode,
    // connect synchronously to the built-in official endpoint to keep deterministic unit tests offline.
    if (
      this.v2Options?.connectV2 !== undefined &&
      this.v2Options.fetchNodes === undefined &&
      this.v2Options.probeNode === undefined
    ) {
      this.attachV2NodeConnection({
        session,
        relayUrl: OFFICIAL_RELAY_V2_URL,
        webEntryUrl: OFFICIAL_RELAY_V2_WEB_ENTRY_URL,
        node: DEFAULT_OFFICIAL_NODE,
        isOfficial: true,
      });
      return;
    }

    this.state = { status: "connecting", protocol: "v2" };
    void this.startOfficialV2(session, { forceRefresh: false });
  }

  private scheduleAllDrainingRetry(session: number, retryAfterMs?: number): void {
    if (session !== this.v2Session) return;
    if (this.v2AllDrainingRetryTimer !== undefined) {
      clearTimeout(this.v2AllDrainingRetryTimer);
    }
    const baseDelay =
      this.v2Options?.allDrainingRetryMs ??
      (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0
        ? Math.min(retryAfterMs, MAX_V2_ALL_DRAINING_RETRY_MS)
        : DEFAULT_V2_ALL_DRAINING_RETRY_MS);
    const delayMs = Math.max(50, baseDelay);
    this.v2AllDrainingRetryTimer = setTimeout(() => {
      this.v2AllDrainingRetryTimer = undefined;
      if (session !== this.v2Session) return;
      void this.startOfficialV2(session, { forceRefresh: true });
    }, delayMs);
    this.v2AllDrainingRetryTimer.unref();
  }

  private reconcileOfficialV2StateFromAux(): void {
    if (!this.isOfficialV2DirectoryAllowed()) return;
    if (this.state.status === "off" || this.state.status === "stopped") return;
    if (this.v2PrimaryConnected) return;
    const aux = this.v2AuxiliaryPool.firstConnectedSlot();
    if (aux) {
      this.setOfficialV2State(
        buildOfficialConnectedV2State({
          relayUrl: aux.relayUrl,
          hostId: relayIdentity(this.data).id,
          officialNodeUrls: this.v2CatalogCache.urls(),
          nodeId: aux.nodeId,
          nodeLabel: aux.nodeLabel,
        }),
      );
      return;
    }
    this.setOfficialV2State({
      status: "connecting",
      protocol: "v2",
      reason: this.v2FallbackConnectingReason,
    });
  }

  private applyOfficialV2NoPrimaryState(
    session: number,
    reason: "quota-draining" | "unreachable",
  ): void {
    if (session !== this.v2Session) return;
    this.v2PrimaryConnected = false;
    this.v2FallbackConnectingReason = reason;
    this.v2AuxiliaryPool.sync(session, undefined, this.v2CatalogCache.nodes);
    this.reconcileOfficialV2StateFromAux();
  }

  private detachAndDrainActiveV2Slot(expectedSlot?: ActiveV2Slot): void {
    const slot = expectedSlot ?? this.v2ActiveSlot;
    if (!slot || this.v2ActiveSlot !== slot) return;
    slot.detach();
    this.v2ActiveSlot = undefined;
    this.v2Handle = undefined;
    this.disconnect = undefined;
    this.v2PrimaryConnected = false;
    this.drainHandleForCutover(slot.handle);
  }

  private async startOfficialV2(
    session: number,
    options: { readonly forceRefresh?: boolean | undefined } = {},
  ): Promise<void> {
    this.v2FailedFallbackUrls.clear();
    const { ranked, fallbackCandidates, allQuotaDraining } = await this.selectOfficialV2Nodes({
      forceRefresh: options.forceRefresh,
    });
    if (session !== this.v2Session) return;

    const target = ranked[0] ?? pickOfficialV2FallbackNode(fallbackCandidates);
    if (!target) {
      this.applyOfficialV2NoPrimaryState(
        session,
        allQuotaDraining ? "quota-draining" : "unreachable",
      );
      this.scheduleAllDrainingRetry(session);
      return;
    }

    const transport = ranked[0]?.probe?.transport;
    const probeScore = ranked[0]?.probe?.score;
    this.attachOfficialV2Slot(session, target, transport, probeScore);
  }

  private attachOfficialV2Slot(
    session: number,
    target: RelayV2DirectoryNode,
    transport?: RelayV2TransportMode,
    initialProbeScore?: number,
  ): void {
    if (session !== this.v2Session) return;
    const failureThreshold =
      this.v2Options?.failoverFailureThreshold ?? DEFAULT_V2_FAILOVER_FAILURE_THRESHOLD;

    this.attachV2NodeConnection({
      session,
      relayUrl: target.url,
      webEntryUrl: OFFICIAL_RELAY_V2_WEB_ENTRY_URL,
      node: target,
      isOfficial: true,
      transport,
      initialProbeScore,
      onRegisteredConnected: () => {
        this.scheduleOfficialV2Optimize(session);
      },
      onQuotaWarning: ({ retryAfterMs }) => {
        this.requestOfficialV2Failover(session, {
          failedUrl: target.url,
          gracefulCutover: true,
          retryAfterMs,
        });
      },
      onRegisteredQuotaDraining: () => {
        this.requestOfficialV2Failover(session, {
          failedUrl: target.url,
          gracefulCutover: true,
        });
      },
      onAttemptFailed: ({ consecutiveFailures, reason }) => {
        if (reason === "draining" || consecutiveFailures >= failureThreshold) {
          this.requestOfficialV2Failover(session, {
            failedUrl: target.url,
            gracefulCutover: false,
          });
        }
      },
    });
    this.v2AuxiliaryPool.sync(session, target.url, this.v2CatalogCache.nodes);
  }

  private requestOfficialV2Failover(
    session: number,
    params: {
      readonly failedUrl: string;
      readonly gracefulCutover: boolean;
      readonly retryAfterMs?: number | undefined;
    },
  ): void {
    if (session !== this.v2Session) return;
    if (this.v2FailoverInFlight) return;
    const cooldownMs = this.v2Options?.failoverCooldownMs ?? DEFAULT_V2_FAILOVER_COOLDOWN_MS;
    const now = Date.now();
    const elapsed = this.v2LastFailoverAt > 0 ? now - this.v2LastFailoverAt : cooldownMs;
    if (this.v2LastFailoverAt > 0 && elapsed < cooldownMs) {
      // Defer failover arriving during cooldown instead of dropping it.
      if (this.v2DeferredFailoverTimer === undefined) {
        const waitMs = Math.max(10, cooldownMs - elapsed);
        this.v2DeferredFailoverTimer = setTimeout(() => {
          this.v2DeferredFailoverTimer = undefined;
          if (session !== this.v2Session) return;
          if (this.v2ActiveSlot?.relayUrl !== params.failedUrl) return;
          this.requestOfficialV2Failover(session, params);
        }, waitMs);
        this.v2DeferredFailoverTimer.unref();
      }
      return;
    }

    if (this.v2DeferredFailoverTimer !== undefined) {
      clearTimeout(this.v2DeferredFailoverTimer);
      this.v2DeferredFailoverTimer = undefined;
    }
    this.v2LastFailoverAt = now;
    this.v2FailoverInFlight = true;
    void this.performOfficialV2Failover(session, params).finally(() => {
      if (session === this.v2Session) {
        this.v2FailoverInFlight = false;
      }
    });
  }

  private async performOfficialV2Failover(
    session: number,
    params: {
      readonly failedUrl: string;
      readonly gracefulCutover: boolean;
      readonly retryAfterMs?: number | undefined;
    },
  ): Promise<void> {
    if (!params.gracefulCutover) {
      this.v2FailedFallbackUrls.add(normalizeNodeUrlKey(params.failedUrl));
    }
    this.v2AuxiliaryPool.markNodeExcluded(params.failedUrl);
    const excludeUrls = new Set<string>([params.failedUrl]);
    const { ranked, fallbackCandidates, allQuotaDraining } = await this.selectOfficialV2Nodes({
      forceRefresh: true,
      excludeUrls,
    });
    if (session !== this.v2Session) return;

    const untriedFallbacks = fallbackCandidates.filter(
      (node) => !this.v2FailedFallbackUrls.has(normalizeNodeUrlKey(node.url)),
    );
    const oldSlot = this.v2ActiveSlot;

    if (params.gracefulCutover && oldSlot) {
      // Graceful cutover: establish registration on a healthy new node FIRST, then stop new
      // sessions on the old node while keeping existing active data bridges alive until completion.
      const preferredFallback = pickOfficialV2FallbackNode(untriedFallbacks);
      const candidatesToStage: readonly RelayV2DirectoryNode[] =
        ranked.length > 0
          ? ranked
          : preferredFallback
            ? [preferredFallback, ...untriedFallbacks.filter((n) => n !== preferredFallback)]
            : [];
      for (const candidate of candidatesToStage) {
        if (session !== this.v2Session) return;
        const candidateProbe =
          "probe" in candidate ? (candidate as RelayV2RankedNode).probe : undefined;
        const promoted = await this.stageAndPromoteOfficialV2Candidate(
          session,
          candidate,
          oldSlot,
          candidateProbe?.transport,
          candidateProbe?.score,
        );
        if (promoted) return;
      }

      if (session !== this.v2Session) return;
      // No healthy primary replacement exists: quota_draining nodes were already excluded above, so
      // syncing drains only unusable nodes while preserving healthy compatibility anchors (e.g. ws.chost.dev).
      this.detachAndDrainActiveV2Slot(oldSlot);
      this.clearV2OptimizeTimer();
      this.applyOfficialV2NoPrimaryState(session, "quota-draining");
      this.scheduleAllDrainingRetry(session, params.retryAfterMs);
      return;
    }

    const nextTarget = ranked[0] ?? pickOfficialV2FallbackNode(untriedFallbacks);
    if (!nextTarget) {
      this.detachAndDrainActiveV2Slot(oldSlot);
      this.clearV2OptimizeTimer();
      this.applyOfficialV2NoPrimaryState(
        session,
        allQuotaDraining ? "quota-draining" : "unreachable",
      );
      this.scheduleAllDrainingRetry(session, params.retryAfterMs);
      return;
    }

    this.detachAndDrainActiveV2Slot(oldSlot);
    this.clearV2OptimizeTimer();
    this.attachOfficialV2Slot(
      session,
      nextTarget,
      ranked[0]?.probe?.transport,
      ranked[0]?.probe?.score,
    );
  }

  /**
   * Attempts to register on `candidate` while `oldSlot` remains active. If `candidate` registers
   * cleanly (and is not itself quota-draining/exceeded), promotes it to primary and gracefully
   * drains `oldSlot` (preserving active data bridges).
   */
  private stageAndPromoteOfficialV2Candidate(
    session: number,
    candidate: RelayV2DirectoryNode,
    oldSlot: ActiveV2Slot,
    transport?: RelayV2TransportMode,
    initialProbeScore?: number,
  ): Promise<boolean> {
    const connectV2 = this.v2Options?.connectV2 ?? connectRelayV2;
    const cutoverTimeoutMs = this.v2Options?.cutoverTimeoutMs ?? DEFAULT_V2_CUTOVER_TIMEOUT_MS;
    const failureThreshold =
      this.v2Options?.failoverFailureThreshold ?? DEFAULT_V2_FAILOVER_FAILURE_THRESHOLD;

    return new Promise<boolean>((resolve) => {
      let settled = false;
      let promoted = false;
      let detached = false;
      let stagedSupportsCompactLink = false;
      const handleRef: { current?: RelayV2ClientHandle } = {};

      const isActive = (): boolean => promoted && !detached && session === this.v2Session;

      const finish = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!ok) {
          detached = true;
          handleRef.current?.close();
        }
        resolve(ok);
      };

      const timer = setTimeout(() => finish(false), cutoverTimeoutMs);
      timer.unref();

      const slot: ActiveV2Slot = {
        get handle(): RelayV2ClientHandle {
          return handleRef.current!;
        },
        relayUrl: candidate.url,
        node: candidate,
        ...(transport !== undefined ? { transport } : {}),
        ...(initialProbeScore !== undefined ? { lastProbeScore: initialProbeScore } : {}),
        detach: () => {
          detached = true;
        },
      };

      const handle = connectV2({
        relayUrl: candidate.url,
        identity: relayIdentity(this.data),
        appVersion: this.v2Options?.appVersion ?? "0.0.0",
        region: candidate.region,
        peerId: this.v2Options?.peerId,
        ...(transport !== undefined ? { transport } : {}),
        localPort: this.resolveLocalPort,
        getPskCandidates: this.resolvePskCandidates,
        ...this.officialAccountConnectOpts(),
        onDrained: () => {
          if (handleRef.current) this.drainingV2Handles.delete(handleRef.current);
        },
        featuresUpdated: (features) => {
          const compact = features.includes("compact-link");
          if (isActive()) {
            this.v2SupportsCompactLink = compact;
          } else if (!settled) {
            stagedSupportsCompactLink = compact;
          }
        },
        quotaWarning: ({ retryAfterMs }) => {
          if (!promoted) {
            finish(false);
            return;
          }
          if (isActive()) {
            this.requestOfficialV2Failover(session, {
              failedUrl: candidate.url,
              gracefulCutover: true,
              retryAfterMs,
            });
          }
        },
        attemptFailed: (info) => {
          if (!promoted) {
            finish(false);
            return;
          }
          if (
            isActive() &&
            (info.reason === "draining" || info.consecutiveFailures >= failureThreshold)
          ) {
            this.requestOfficialV2Failover(session, {
              failedUrl: candidate.url,
              gracefulCutover: false,
            });
          }
        },
        connecting: (reason, detail) => {
          if (!isActive()) return;
          this.v2PrimaryConnected = false;
          this.v2FallbackConnectingReason = "unreachable";
          if (this.isOfficialV2DirectoryAllowed() && this.v2AuxiliaryPool.hasConnectedSlot()) {
            this.reconcileOfficialV2StateFromAux();
            return;
          }
          this.setOfficialV2State({
            status: "connecting",
            protocol: "v2",
            ...(reason ? { reason } : {}),
            ...(detail?.errorCode ? { errorCode: detail.errorCode } : {}),
            ...(detail?.httpStatus !== undefined ? { httpStatus: detail.httpStatus } : {}),
          });
        },
        registered: ({ hostId, quotaDraining, quotaExceeded }) => {
          if (
            session !== this.v2Session ||
            detached ||
            this.state.status === "stopped" ||
            (!promoted && this.v2ActiveSlot !== oldSlot)
          ) {
            finish(false);
            return;
          }
          if (quotaDraining || quotaExceeded) {
            if (!promoted) {
              finish(false);
            } else if (isActive()) {
              this.v2PrimaryConnected = false;
              this.requestOfficialV2Failover(session, {
                failedUrl: candidate.url,
                gracefulCutover: true,
              });
            }
            return;
          }
          const buildConnectedState = (): WebRelayState =>
            buildOfficialConnectedV2State({
              relayUrl: candidate.url,
              hostId,
              officialNodeUrls: this.v2CatalogCache.urls(),
              nodeId: candidate.id,
              nodeLabel: candidate.label,
            });
          if (!promoted) {
            promoted = true;
            this.v2FailedFallbackUrls.clear();
            // Promote new healthy node first, then stop accepting new sessions on old node
            // while keeping existing active bridges on old node alive.
            if (this.v2ActiveSlot === oldSlot) {
              oldSlot.detach();
              this.drainHandleForCutover(oldSlot.handle);
            }
            this.v2ActiveSlot = slot;
            this.v2Handle = handleRef.current;
            this.v2PrimaryConnected = true;
            this.v2SupportsCompactLink = stagedSupportsCompactLink;
            this.disconnect = () => {
              slot.detach();
              handleRef.current?.close();
              if (this.v2Handle === handleRef.current) this.v2Handle = undefined;
              if (this.v2ActiveSlot === slot) this.v2ActiveSlot = undefined;
            };
            this.setOfficialV2State(buildConnectedState());
            this.v2AuxiliaryPool.recordRegisteredOfficialNode(candidate.url);
            this.v2AuxiliaryPool.sync(session, candidate.url, this.v2CatalogCache.nodes);
            this.scheduleOfficialV2Optimize(session);
            finish(true);
            return;
          }
          if (isActive()) {
            this.v2PrimaryConnected = true;
            this.v2AuxiliaryPool.recordRegisteredOfficialNode(candidate.url);
            this.setOfficialV2State(buildConnectedState());
          }
        },
        stopped: (reason) => {
          if (!promoted) {
            if (reason === "banned" && session === this.v2Session) {
              this.setEnabled(false);
              this.setOfficialV2State({ status: "off", protocol: "v2", reason: "banned" });
            }
            finish(false);
            return;
          }
          if (!isActive()) return;
          this.handleV2Stopped(reason);
        },
      });
      handleRef.current = handle;
      if (promoted && this.v2ActiveSlot === slot) {
        this.v2Handle = handle;
      }

      if (settled && !promoted) {
        handle.close();
      }
    });
  }

  private handleV2Stopped(
    reason: "unauthorized" | "banned" | "replaced" | "unsupported-version",
  ): void {
    const isOfficial = this.isOfficialV2DirectoryAllowed();
    this.v2PrimaryConnected = false;
    this.clearV2OptimizeTimer();
    this.selfHostedUpdater.clearLiveInfo();
    this.v2PinnedChannel.stop();
    this.v2AuxiliaryPool.stop();
    if (reason === "unauthorized" || reason === "banned") {
      this.setEnabled(false);
      const next: WebRelayState = { status: "off", protocol: "v2", reason };
      if (isOfficial) this.setOfficialV2State(next);
      else this.state = next;
    } else {
      const next: WebRelayState = { status: "stopped", protocol: "v2", reason };
      if (isOfficial) this.setOfficialV2State(next);
      else this.state = next;
    }
  }

  private attachV2NodeConnection(params: {
    session: number;
    relayUrl: string;
    dialUrl?: string | undefined;
    webEntryUrl: string;
    node?: RelayV2DirectoryNode | undefined;
    isOfficial?: boolean | undefined;
    transport?: RelayV2TransportMode | undefined;
    initialProbeScore?: number | undefined;
    accessKey?: string | undefined;
    pin?: string | undefined;
    onRegisteredConnected?: (() => void) | undefined;
    onQuotaWarning?:
      ((info: { retryAfterMs: number; reason?: string | undefined }) => void) | undefined;
    onRegisteredQuotaDraining?: (() => void) | undefined;
    onAttemptFailed?:
      | ((info: { consecutiveFailures: number; reason: RelayV2ConnectingReason }) => void)
      | undefined;
  }): void {
    const {
      session,
      relayUrl,
      dialUrl,
      webEntryUrl,
      node,
      isOfficial,
      transport,
      initialProbeScore,
      accessKey,
      pin,
      onRegisteredConnected,
      onQuotaWarning,
      onRegisteredQuotaDraining,
      onAttemptFailed,
    } = params;
    const connectV2 = this.v2Options?.connectV2 ?? connectRelayV2;
    this.v2SupportsCompactLink = false;
    this.selfHostedUpdater.clearLiveInfo();
    let detached = false;
    const isCurrent = (): boolean => !detached && session === this.v2Session;
    const handleRef: { current?: RelayV2ClientHandle } = {};
    const slot: ActiveV2Slot = {
      get handle(): RelayV2ClientHandle {
        return handleRef.current!;
      },
      relayUrl,
      node,
      ...(transport !== undefined ? { transport } : {}),
      ...(initialProbeScore !== undefined ? { lastProbeScore: initialProbeScore } : {}),
      detach: () => {
        detached = true;
      },
    };

    const handle = connectV2({
      relayUrl,
      ...(dialUrl && dialUrl !== relayUrl ? { dialUrl } : {}),
      identity: relayIdentity(this.data),
      accessKey,
      pin,
      appVersion: this.v2Options?.appVersion ?? "0.0.0",
      region: node?.region,
      peerId: this.v2Options?.peerId,
      ...(transport !== undefined ? { transport } : {}),
      localPort: this.resolveLocalPort,
      getPskCandidates: this.resolvePskCandidates,
      ...(isOfficial ? this.officialAccountConnectOpts() : {}),
      onDrained: () => {
        this.drainingV2Handles.delete(handle);
      },
      featuresUpdated: (features) => {
        if (isCurrent()) {
          this.v2SupportsCompactLink = features.includes("compact-link");
        }
      },
      ...this.selfHostedUpdater.infoCallbacks(() => isCurrent() && node === undefined),
      quotaWarning: (info) => {
        if (isCurrent()) {
          onQuotaWarning?.(info);
        }
      },
      attemptFailed: (info) => {
        if (isCurrent()) {
          onAttemptFailed?.(info);
        }
      },
      connecting: (
        reason: RelayV2ConnectingReason | undefined,
        detail?: RelayV2ConnectingDetail,
      ) => {
        if (!isCurrent()) return;
        this.v2PrimaryConnected = false;
        this.clearV2OptimizeTimer();
        this.selfHostedUpdater.onConnecting();
        this.v2FallbackConnectingReason = "unreachable";
        if (this.isOfficialV2DirectoryAllowed() && this.v2AuxiliaryPool.hasConnectedSlot()) {
          this.reconcileOfficialV2StateFromAux();
          return;
        }
        const nextState: WebRelayState = {
          status: "connecting",
          protocol: "v2",
          ...(reason ? { reason } : {}),
          ...(detail?.errorCode ? { errorCode: detail.errorCode } : {}),
          ...(detail?.httpStatus !== undefined ? { httpStatus: detail.httpStatus } : {}),
        };
        if (isOfficial) this.setOfficialV2State(nextState);
        else this.state = nextState;
      },
      registered: ({ hostId, quotaDraining, quotaExceeded }) => {
        if (!isCurrent()) return;
        if (quotaDraining || quotaExceeded) {
          this.v2PrimaryConnected = false;
          this.v2FallbackConnectingReason = "quota-draining";
          if (this.isOfficialV2DirectoryAllowed() && this.v2AuxiliaryPool.hasConnectedSlot()) {
            this.reconcileOfficialV2StateFromAux();
          } else {
            const nextState: WebRelayState = {
              status: "connecting",
              protocol: "v2",
              reason: "quota-draining",
            };
            if (isOfficial) this.setOfficialV2State(nextState);
            else this.state = nextState;
          }
          onRegisteredQuotaDraining?.();
          return;
        }
        this.v2FailedFallbackUrls.clear();
        this.v2PrimaryConnected = true;
        if (this.isOfficialV2DirectoryAllowed()) {
          this.v2AuxiliaryPool.recordRegisteredOfficialNode(relayUrl);
        }
        const nextState: WebRelayState = {
          status: "connected",
          protocol: "v2",
          url: formatRelayV2AccessUrl({ webEntryUrl, relayUrl, hostId, pin }),
          hostId,
          relayUrl,
          ...(node && node.id !== "default" ? { nodeId: node.id } : {}),
          ...(node?.label ? { nodeLabel: node.label } : {}),
        };
        if (isOfficial) this.setOfficialV2State(nextState);
        else this.state = nextState;
        onRegisteredConnected?.();
      },
      stopped: (reason) => {
        if (!isCurrent()) return;
        this.handleV2Stopped(reason);
      },
    });
    handleRef.current = handle;
    this.v2Handle = handle;
    this.v2ActiveSlot = slot;
    this.disconnect = () => {
      slot.detach();
      handle?.close();
      if (this.v2Handle === handle) {
        this.v2Handle = undefined;
        this.selfHostedUpdater.clearLiveInfo();
      }
      if (this.v2ActiveSlot === slot) this.v2ActiveSlot = undefined;
    };
  }

  private clearDrainingV1(): void {
    if (!this.drainingV1) return;
    const draining = this.drainingV1;
    this.drainingV1 = undefined;
    clearTimeout(draining.timer);
    draining.disconnect();
  }

  /**
   * Start a Relay v2 bridge in parallel while keeping any active Relay v1 connection uninterrupted.
   * Resolves only once the v2 bridge reaches `connected` and produces its `#v=2&...` access link.
   * Automatically rolls back (closes v2, keeps v1 live) on connection failure, stop, timeout, or abort.
   */
  async beginV2Migration(options: RelayV2MigrationTarget = {}): Promise<RelayV2MigrationReady> {
    if (!this.authenticated) {
      throw new RpcError("auth/disabled", "Remote access tokens are disabled", {});
    }
    if (this.pendingV2Migration !== undefined) {
      throw new RpcError(
        "relay/migration-in-progress",
        "A Relay v2 migration is already in progress",
        {},
      );
    }

    const saved = readServiceOptions(this.data);
    const kind: WebRelayKind =
      options.kind ?? (options.relayUrl !== undefined ? "self-hosted" : "official");

    let selectedOfficialNode: RelayV2DirectoryNode | undefined;
    let selectedOfficialTransport: RelayV2TransportMode | undefined;
    let targetRelayUrl: string | undefined;
    if (kind === "official") {
      if (
        this.v2Options?.connectV2 !== undefined &&
        this.v2Options.fetchNodes === undefined &&
        this.v2Options.probeNode === undefined
      ) {
        selectedOfficialNode = DEFAULT_OFFICIAL_NODE;
        targetRelayUrl = OFFICIAL_RELAY_V2_URL;
      } else {
        const { ranked, fallbackCandidates, allQuotaDraining } = await this.selectOfficialV2Nodes({
          forceRefresh: false,
        });
        selectedOfficialNode = ranked[0] ?? pickOfficialV2FallbackNode(fallbackCandidates);
        selectedOfficialTransport = ranked[0]?.probe?.transport;
        if (!selectedOfficialNode) {
          throw new RpcError(
            "relay/v2-connect-failed",
            allQuotaDraining
              ? "All official Relay v2 nodes are currently at monthly quota"
              : "No healthy official Relay v2 node is currently available",
            {},
          );
        }
        targetRelayUrl = selectedOfficialNode.url;
      }
    } else {
      targetRelayUrl = options.relayUrl ?? saved.relayV2Url;
    }

    if (!targetRelayUrl) {
      throw new RpcError("relay/not-configured", "Enter a self-hosted Relay v2 URL first", {});
    }
    const targetPin =
      kind === "self-hosted"
        ? options.pin !== undefined
          ? options.pin === ""
            ? undefined
            : options.pin
          : saved.relayV2Pin
        : undefined;
    const targetAccessKey =
      kind === "self-hosted"
        ? options.accessKey !== undefined
          ? options.accessKey === ""
            ? undefined
            : options.accessKey
          : saved.relayV2AccessKey
        : undefined;
    const targetWebEntryUrl =
      kind === "official"
        ? OFFICIAL_RELAY_V2_WEB_ENTRY_URL
        : (options.webEntryUrl ??
          relayV2WebEntryUrl({
            ...saved,
            relayKind: kind,
            relayV2Url: targetRelayUrl,
          }));

    // Idempotent path when already connected on the exact target Relay v2 endpoint.
    if (
      this.state.status === "connected" &&
      this.state.protocol === "v2" &&
      relayKind(saved) === kind &&
      (kind === "official" ||
        ((this.state.relayUrl ?? relayV2Url(saved)) === targetRelayUrl &&
          saved.relayV2Pin === targetPin &&
          (options.accessKey === undefined || saved.relayV2AccessKey === targetAccessKey)))
    ) {
      const hostId = this.state.hostId ?? relayIdentity(this.data).id;
      const activeRelayUrl = this.state.relayUrl ?? targetRelayUrl;
      const url = this.state.url;
      this.pendingV2Migration = {
        alreadyV2: true,
        kind,
        relayUrl: activeRelayUrl,
        webEntryUrl: targetWebEntryUrl,
        hostId,
        url,
        accessKey: targetAccessKey,
        pin: targetPin,
        accessKeyProvided: options.accessKey !== undefined,
        pinProvided: options.pin !== undefined,
        webEntryUrlProvided: kind === "self-hosted" && options.webEntryUrl !== undefined,
        handle: this.v2Handle,
        state: this.state,
      };
      return {
        alreadyV2: true,
        kind,
        relayUrl: activeRelayUrl,
        webEntryUrl: targetWebEntryUrl,
        hostId,
        url,
        ...(targetPin !== undefined ? { pin: targetPin } : {}),
      };
    }

    const pending: PendingRelayV2Migration = {
      alreadyV2: false,
      kind,
      relayUrl: targetRelayUrl,
      webEntryUrl: targetWebEntryUrl,
      node: selectedOfficialNode,
      ...(selectedOfficialTransport !== undefined ? { transport: selectedOfficialTransport } : {}),
      accessKey: targetAccessKey,
      pin: targetPin,
      accessKeyProvided: options.accessKey !== undefined,
      pinProvided: options.pin !== undefined,
      webEntryUrlProvided: kind === "self-hosted" && options.webEntryUrl !== undefined,
      state: { status: "connecting", protocol: "v2" },
    };
    this.pendingV2Migration = pending;

    const connectV2 = this.v2Options?.connectV2 ?? connectRelayV2;
    const timeoutMs = options.timeoutMs ?? DEFAULT_V2_MIGRATION_TIMEOUT_MS;
    const failureThreshold =
      this.v2Options?.failoverFailureThreshold ?? DEFAULT_V2_FAILOVER_FAILURE_THRESHOLD;
    const ready = Promise.withResolvers<RelayV2MigrationReady>();
    let settled = false;
    let promotedDetached = false;
    const settleResolve = (value: RelayV2MigrationReady): void => {
      if (settled) return;
      settled = true;
      ready.resolve(value);
    };
    const settleReject = (error: unknown): void => {
      if (settled) return;
      settled = true;
      ready.reject(error);
    };

    const targetDialUrl =
      kind === "self-hosted" &&
      relayKind(saved) === "self-hosted" &&
      saved.relayV2Url === targetRelayUrl
        ? saved.relayV2DialUrl
        : undefined;
    const isPromotedActive = (): boolean =>
      !promotedDetached &&
      pending.promotedSession !== undefined &&
      pending.promotedSession === this.v2Session &&
      this.v2Handle === handleRef.current;

    const handleRef: { current?: RelayV2ClientHandle } = {};
    const handle = connectV2({
      relayUrl: targetRelayUrl,
      ...(targetDialUrl && targetDialUrl !== targetRelayUrl ? { dialUrl: targetDialUrl } : {}),
      identity: relayIdentity(this.data),
      accessKey: targetAccessKey,
      pin: targetPin,
      appVersion: this.v2Options?.appVersion ?? "0.0.0",
      region: selectedOfficialNode?.region,
      peerId: this.v2Options?.peerId,
      ...(selectedOfficialTransport !== undefined ? { transport: selectedOfficialTransport } : {}),
      localPort: this.resolveLocalPort,
      getPskCandidates: this.resolvePskCandidates,
      ...(kind === "official" ? this.officialAccountConnectOpts() : {}),
      onDrained: () => {
        if (handleRef.current) this.drainingV2Handles.delete(handleRef.current);
      },
      featuresUpdated: (features) => {
        const supports = features.includes("compact-link");
        if (this.pendingV2Migration === pending) {
          pending.supportsCompactLink = supports;
        } else if (isPromotedActive()) {
          this.v2SupportsCompactLink = supports;
        }
      },
      ...this.selfHostedUpdater.migrationInfoCallbacks(
        kind,
        pending,
        () => this.pendingV2Migration === pending,
        isPromotedActive,
      ),
      quotaWarning: ({ retryAfterMs }) => {
        if (kind !== "official") return;
        if (this.pendingV2Migration === pending) {
          settleReject(
            new RpcError(
              "relay/v2-connect-failed",
              "Selected official Relay v2 node is draining monthly quota",
              { reason: "quota-draining" },
            ),
          );
          return;
        }
        if (isPromotedActive() && pending.promotedSession !== undefined) {
          this.requestOfficialV2Failover(pending.promotedSession, {
            failedUrl: targetRelayUrl,
            gracefulCutover: true,
            retryAfterMs,
          });
        }
      },
      attemptFailed: (info) => {
        if (kind !== "official") return;
        if (
          isPromotedActive() &&
          pending.promotedSession !== undefined &&
          (info.reason === "draining" || info.consecutiveFailures >= failureThreshold)
        ) {
          this.requestOfficialV2Failover(pending.promotedSession, {
            failedUrl: targetRelayUrl,
            gracefulCutover: false,
          });
        }
      },
      connecting: (reason, detail) => {
        const nextState: WebRelayState = {
          status: "connecting",
          protocol: "v2",
          ...(reason ? { reason } : {}),
          ...(detail?.errorCode ? { errorCode: detail.errorCode } : {}),
          ...(detail?.httpStatus !== undefined ? { httpStatus: detail.httpStatus } : {}),
        };
        const isPending = this.pendingV2Migration === pending;
        const isPromoted = !isPending && isPromotedActive();
        this.selfHostedUpdater.onMigrationConnecting(pending, isPending, isPromoted);
        if (isPending) {
          pending.state = nextState;
        } else if (isPromoted) {
          this.v2PrimaryConnected = false;
          this.v2FallbackConnectingReason = "unreachable";
          if (kind === "official" && this.v2AuxiliaryPool.hasConnectedSlot())
            this.reconcileOfficialV2StateFromAux();
          else if (kind === "official") this.setOfficialV2State(nextState);
          else this.state = nextState;
        }
      },
      registered: ({ hostId, quotaDraining, quotaExceeded }) => {
        if (quotaDraining || quotaExceeded) {
          if (this.pendingV2Migration === pending) {
            settleReject(
              new RpcError(
                "relay/v2-connect-failed",
                "Selected Relay v2 node is at monthly quota",
                { reason: "quota-draining" },
              ),
            );
            return;
          }
          if (kind === "official" && isPromotedActive() && pending.promotedSession !== undefined) {
            this.v2PrimaryConnected = false;
            this.v2FallbackConnectingReason = "quota-draining";
            if (this.v2AuxiliaryPool.hasConnectedSlot()) {
              this.reconcileOfficialV2StateFromAux();
            } else {
              this.setOfficialV2State({
                status: "connecting",
                protocol: "v2",
                reason: "quota-draining",
              });
            }
            this.requestOfficialV2Failover(pending.promotedSession, {
              failedUrl: targetRelayUrl,
              gracefulCutover: true,
            });
          }
          return;
        }
        const url = formatRelayV2AccessUrl({
          webEntryUrl: targetWebEntryUrl,
          relayUrl: targetRelayUrl,
          hostId,
          pin: targetPin,
        });
        const nextState: WebRelayState = {
          status: "connected",
          protocol: "v2",
          url,
          hostId,
          relayUrl: targetRelayUrl,
          ...(selectedOfficialNode && selectedOfficialNode.id !== "default"
            ? { nodeId: selectedOfficialNode.id }
            : {}),
          ...(selectedOfficialNode?.label ? { nodeLabel: selectedOfficialNode.label } : {}),
        };
        if (this.pendingV2Migration === pending) {
          pending.hostId = hostId;
          pending.url = url;
          pending.state = nextState;
          settleResolve({
            alreadyV2: false,
            kind,
            relayUrl: targetRelayUrl,
            webEntryUrl: targetWebEntryUrl,
            hostId,
            url,
            ...(targetPin !== undefined ? { pin: targetPin } : {}),
          });
        } else if (isPromotedActive()) {
          this.v2PrimaryConnected = true;
          if (kind === "official") {
            this.v2AuxiliaryPool.recordRegisteredOfficialNode(targetRelayUrl);
            this.setOfficialV2State(nextState);
          } else {
            this.state = nextState;
          }
        }
      },
      stopped: (reason) => {
        if (this.pendingV2Migration === pending) {
          pending.state =
            reason === "unauthorized" || reason === "banned"
              ? { status: "off", protocol: "v2", reason }
              : { status: "stopped", protocol: "v2", reason };
          settleReject(
            new RpcError(
              "relay/v2-connect-failed",
              `Relay v2 stopped before connecting (${reason})`,
              { reason },
            ),
          );
          return;
        }
        if (isPromotedActive()) {
          this.handleV2Stopped(reason);
        }
      },
    });
    handleRef.current = handle;
    pending.handle = handle;
    pending.detachCallbacks = () => {
      promotedDetached = true;
    };

    const timer = setTimeout(() => {
      settleReject(
        new RpcError(
          "relay/v2-timeout",
          `Relay v2 did not connect within ${String(Math.round(timeoutMs / 1000))} seconds; kept existing Relay active`,
          {},
        ),
      );
    }, timeoutMs);
    timer.unref();

    const onAbort = (): void => {
      settleReject(new RpcError("relay/v2-aborted", "Relay v2 migration was canceled", {}));
    };
    if (options.signal) {
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      return await ready.promise;
    } catch (error) {
      if (this.pendingV2Migration === pending) {
        this.abortV2Migration();
      } else {
        handle.close();
      }
      throw error;
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    }
  }

  /**
   * Promote the healthy staged Relay v2 bridge to primary, persist `service.json`, and tear down
   * Relay v1 (optionally after a brief `graceMs` window so active v1 clients receive the final reply).
   */
  commitV2Migration(options: { graceMs?: number | undefined } = {}): WebRelayState {
    const pending = this.pendingV2Migration;
    if (!pending) {
      throw new RpcError("relay/migration-not-active", "No Relay v2 migration is in progress", {});
    }
    if (pending.state.status !== "connected") {
      throw new RpcError(
        "relay/migration-not-ready",
        "Relay v2 bridge is not connected; aborting commit to preserve Relay v1",
        { status: pending.state.status },
      );
    }
    this.pendingV2Migration = undefined;
    if (pending.alreadyV2) {
      return this.state;
    }

    const handle = pending.handle;
    if (!handle) {
      throw new RpcError("relay/migration-not-ready", "Relay v2 handle is missing", {});
    }

    const saved = readServiceOptions(this.data);
    const next: ReturnType<typeof readServiceOptions> = {
      ...saved,
      relayEnabled: true,
      relayKind: pending.kind,
      relayProtocol: "v2",
      ...(pending.kind === "self-hosted" ? { relayV2Url: pending.relayUrl } : {}),
      ...(pending.kind === "self-hosted" && pending.webEntryUrlProvided
        ? { relayV2WebEntryUrl: pending.webEntryUrl }
        : {}),
    };
    if (pending.kind === "self-hosted") {
      if (saved.relayV2Url !== pending.relayUrl) {
        delete next.relayV2DialUrl;
      }
      if (pending.accessKeyProvided) {
        if (pending.accessKey === undefined) delete next.relayV2AccessKey;
        else next.relayV2AccessKey = pending.accessKey;
      }
      if (pending.pinProvided) {
        if (pending.pin === undefined) delete next.relayV2Pin;
        else next.relayV2Pin = pending.pin;
      }
    }
    writeServiceOptions(this.data, next);

    // Detach v1 callbacks immediately so late v1 teardown events can never overwrite v2 state.
    this.v1Session += 1;
    const promotedSession = ++this.v2Session;
    pending.promotedSession = promotedSession;
    this.v2FailoverInFlight = false;
    this.v2FailedFallbackUrls.clear();
    this.clearV2FailoverTimers();
    clearTimeout(this.quotaTimer);
    this.quotaUntil = undefined;
    const previousDisconnect = this.disconnect;
    const previousV2Handle = this.v2Handle;
    const graceMs = Math.max(0, options.graceMs ?? 0);

    const slot: ActiveV2Slot = {
      handle,
      relayUrl: pending.relayUrl,
      node: pending.node,
      ...(pending.transport !== undefined ? { transport: pending.transport } : {}),
      detach: () => {
        pending.detachCallbacks?.();
      },
    };

    // Promote the already-connected v2 handle immediately.
    this.v2Handle = handle;
    this.v2ActiveSlot = slot;
    this.v2PrimaryConnected = true;
    this.v2SupportsCompactLink = Boolean(pending.supportsCompactLink);
    this.selfHostedUpdater.promoteFromPending(pending);
    this.disconnect = () => {
      slot.detach();
      handle.close();
      if (this.v2Handle === handle) {
        this.v2Handle = undefined;
        this.v2SupportsCompactLink = false;
        this.selfHostedUpdater.clearLiveInfo();
      }
      if (this.v2ActiveSlot === slot) {
        this.v2ActiveSlot = undefined;
      }
    };
    if (pending.kind === "official") {
      this.setOfficialV2State(pending.state);
      this.scheduleOfficialV2Optimize(promotedSession);
      void this.v2PinnedChannel.syncCatalog(promotedSession, this.v2CatalogCache.pinnedNodes);
      this.v2AuxiliaryPool.sync(promotedSession, pending.relayUrl, this.v2CatalogCache.nodes);
      this.v2AuxiliaryPool.recordRegisteredOfficialNode(pending.relayUrl);
    } else {
      this.state = pending.state;
      this.v2PinnedChannel.stop();
      this.v2AuxiliaryPool.stop();
    }

    if (previousV2Handle && previousV2Handle !== handle) {
      previousV2Handle.close();
    }

    if (previousDisconnect) {
      this.clearDrainingV1();
      if (graceMs > 0) {
        const teardownV1 = (): void => {
          this.certificates.stop();
          this.hostname = undefined;
          previousDisconnect();
        };
        const timer = setTimeout(() => {
          if (this.drainingV1?.timer === timer) {
            this.drainingV1 = undefined;
          }
          teardownV1();
        }, graceMs);
        timer.unref();
        this.drainingV1 = { disconnect: teardownV1, timer };
      } else {
        this.certificates.stop();
        this.hostname = undefined;
        previousDisconnect();
      }
    } else {
      this.certificates.stop();
      this.hostname = undefined;
    }

    return this.state;
  }

  /** Roll back a staged Relay v2 migration by stopping v2 while leaving v1 completely uninterrupted. */
  abortV2Migration(): void {
    const pending = this.pendingV2Migration;
    if (!pending) return;
    this.pendingV2Migration = undefined;
    if (!pending.alreadyV2) {
      pending.detachCallbacks?.();
      pending.handle?.close();
    }
  }

  /** Authenticated Relay v2 pairing URL for either the staged migration bridge or active v2 relay. */
  migrationPairingUrl(secret: string): string | undefined {
    const pending = this.pendingV2Migration;
    if (pending && pending.state.status === "connected" && pending.hostId) {
      return formatStagedRelayV2PairingUrl(
        { ...pending, hostId: pending.hostId },
        secret,
        this.v2CatalogCache.urls(),
      );
    }
    if (this.state.status === "connected" && this.state.protocol === "v2") {
      return this.pairingUrl(secret);
    }
    return undefined;
  }

  close(): void {
    this.v1Session += 1;
    this.v2Session += 1;
    this.v2PrimaryConnected = false;
    this.v2FallbackConnectingReason = "unreachable";
    this.v2FailoverInFlight = false;
    this.v2OptimizeInFlight = false;
    this.v2LastOptimizeAt = 0;
    this.v2FailedFallbackUrls.clear();
    this.clearV2FailoverTimers();
    clearTimeout(this.quotaTimer);
    this.quotaUntil = undefined;
    for (const timer of this.v2RevocationTimers) clearTimeout(timer);
    this.v2RevocationTimers.clear();
    this.clearDrainingV1();
    this.abortV2Migration();
    this.certificates.stop();
    this.disconnect?.();
    this.disconnect = undefined;
    this.v2ActiveSlot?.detach();
    this.v2ActiveSlot = undefined;
    this.v2Handle?.close();
    this.v2Handle = undefined;
    this.selfHostedUpdater.clearLiveInfo();
    this.v2PinnedChannel.stop();
    this.v2AuxiliaryPool.stop();
    this.closeAllDrainingV2Handles();
    this.hostname = undefined;
    this.state = { status: "off" };
  }

  private updateCertificateState(): void {
    if (this.hostname === undefined || this.v2Handle !== undefined) return;
    this.state = {
      status: this.tls.available ? "connected" : "missing-certificate",
      url: `https://${this.hostname}/`,
      certificate: this.certificates.state,
    };
  }

  /** Pairing can fill an unset control address and can reuse any existing selection. */
  ensureForPairing(controlHost: string | undefined): string {
    const saved = readServiceOptions(this.data);
    const current = relayHost(saved);
    if (controlHost !== undefined && controlHost !== current?.toLowerCase()) {
      if (
        saved.relayEnabled ||
        saved.relayHost ||
        saved.relayKind === "official" ||
        (current !== undefined && saved.relayRegistrations[current] !== undefined)
      )
        throw new RpcError(
          "relay/configured",
          "A different relay is configured. Omit --relay to use it, or change it in Connect Devices.",
          {},
        );
      this.setEnabled(true, undefined, { kind: "self-hosted", host: controlHost, protocol: "v1" });
      return controlHost;
    }
    if (current === undefined)
      throw new RpcError(
        "relay/not-configured",
        "Provide a self-hosted relay hostname with --relay.",
        {},
      );
    if (!saved.relayEnabled || this.state.status === "stopped") this.setEnabled(true);
    return current;
  }

  /** Pairing helper for Relay v2: reuses active v2 or enables a newly supplied v2 relay target. */
  ensureForPairingV2(options: {
    relayUrl?: string | undefined;
    accessKey?: string | undefined;
    pin?: string | undefined;
  }): string {
    const saved = readServiceOptions(this.data);
    const currentProtocol = relayProtocol(saved);
    const currentUrl = relayV2Url(saved);
    if (options.relayUrl !== undefined) {
      if (
        saved.relayEnabled &&
        (currentProtocol !== "v2" ||
          relayKind(saved) !== "self-hosted" ||
          currentUrl !== options.relayUrl)
      ) {
        throw new RpcError(
          "relay/configured",
          "A different relay is configured. Turn it off before switching Relay v2 address.",
          {},
        );
      }
      if (!saved.relayEnabled || this.state.status === "stopped") {
        this.setEnabled(true, undefined, {
          protocol: "v2",
          kind: "self-hosted",
          relayUrl: options.relayUrl,
          ...(options.accessKey !== undefined ? { accessKey: options.accessKey } : {}),
          ...(options.pin !== undefined ? { pin: options.pin } : {}),
        });
      }
      return options.relayUrl;
    }
    if (currentProtocol !== "v2") {
      if (saved.relayEnabled) {
        throw new RpcError(
          "relay/configured",
          "Relay v1 is currently active. Turn it off before switching to Relay v2.",
          {},
        );
      }
      this.setEnabled(true, undefined, { protocol: "v2", kind: "official" });
      return OFFICIAL_RELAY_V2_URL;
    }
    if (currentUrl === undefined) {
      throw new RpcError("relay/not-configured", "Enter a self-hosted Relay v2 URL first.", {});
    }
    if (!saved.relayEnabled || this.state.status === "stopped") {
      this.setEnabled(true);
    }
    return currentUrl;
  }

  pairingUrl(secret: string): string | undefined {
    if (this.state.status !== "connected") return undefined;
    if (this.state.protocol === "v2") {
      const saved = readServiceOptions(this.data);
      const relayUrl = this.state.relayUrl ?? relayV2Url(saved);
      const hostId = this.state.hostId ?? relayIdentity(this.data).id;
      if (!relayUrl) return this.state.url;
      const pin = relayKind(saved) === "self-hosted" ? saved.relayV2Pin : undefined;
      return formatRelayV2AccessUrl({
        webEntryUrl: relayV2WebEntryUrl(saved),
        relayUrl,
        hostId,
        key: secret,
        pin,
        ...(relayKind(saved) === "official"
          ? { officialNodeUrls: this.v2CatalogCache.urls() }
          : {}),
        ...(this.v2SupportsCompactLink ? { compact: true } : {}),
      });
    }
    return this.state.url;
  }

  setEnabled(
    enabled: boolean,
    registration?: { name?: string; invite?: string },
    configuration: RelaySetConfiguration = {},
  ): void {
    if (this.pendingV2Migration !== undefined) {
      throw new RpcError(
        "relay/migration-in-progress",
        "A Relay v2 migration is currently in progress",
        {},
      );
    }
    const saved = readServiceOptions(this.data);
    const { next, nextProtocol, configChanged } = mergeRelaySetSettings(
      saved,
      enabled,
      configuration,
    );
    if (saved.relayEnabled && configChanged)
      throw new RpcError(
        "relay/enabled",
        "Turn off the active relay before switching or changing its address",
        {},
      );
    if (enabled && nextProtocol === "v2") {
      if (!relayV2Url(next))
        throw new RpcError("relay/not-configured", "Enter a self-hosted Relay v2 URL first", {});
    } else if (enabled && !relayHost(next)) {
      throw new RpcError("relay/not-configured", "Enter a self-hosted relay hostname first", {});
    }
    if (enabled && nextProtocol === "v1" && registration !== undefined) {
      const host = relayHost(next) as string;
      next.relayRegistrations[host] = {
        ...next.relayRegistrations[host],
        name: registration.name ?? "",
        ...(next.relayKind === "official" ? { invite: registration.invite ?? "" } : {}),
      };
    }
    writeServiceOptions(this.data, next);
    this.close();
    if (enabled) {
      if (nextProtocol === "v1") this.certificates.enable();
      this.start();
    }
  }
}
