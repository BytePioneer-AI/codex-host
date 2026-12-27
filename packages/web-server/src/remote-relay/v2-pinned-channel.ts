/**
 * Secondary SPKI-pinned bare-IP control channel for official Relay v2 hosts.
 *
 * Runs alongside the primary public-CA official channel in strict isolation:
 * - Any failure, quota drain, or empty `pinnedNodes[]` catalog never affects the primary
 *   channel's status or pairing links.
 * - Token revocations, mode switches, and shutdown propagate immediately to both active
 *   and draining pinned bridges.
 */
import type { AccessTokenStore } from "../access-tokens.ts";
import type { AccountConnectPairHandler } from "../account-connect-pair.ts";
import type {
  RelayV2AccountPresenceHooks,
  RelayV2AccountProfile,
} from "../relay-account-pairing.ts";
import type { WebRelayKind, WebRelayProtocol, WebRelayState } from "@codexhost/shared-contracts";
import type { relayIdentity } from "./identity.ts";
import { OFFICIAL_RELAY_V2_URL, OFFICIAL_RELAY_V2_WEB_ENTRY_URL } from "./settings.ts";
import type { connectRelayV2, RelayV2ClientHandle } from "../remote-relay-v2/client.ts";
import {
  formatRelayV2AccessUrl,
  type RelayV2TransportMode,
  type triggerRelayV2RemoteSelfUpdate,
} from "../remote-relay-v2/links.ts";
import {
  normalizeRelayV2NodeUrl,
  probeRelayV2Node,
  probeRelayV2Nodes,
  sortProbedRelayV2Nodes,
  type RelayV2DirectoryNode,
  type RelayV2NodeFetcher,
  type RelayV2NodeProber,
  type RelayV2NodesFetchResult,
  type RelayV2PinnedDirectoryNode,
  type RelayV2RankedNode,
} from "../remote-relay-v2/nodes.ts";

export interface RemoteRelayV2Options {
  localPort?: (() => number | undefined) | undefined;
  appVersion?: string | undefined;
  peerId?: string | undefined;
  accessTokens?: AccessTokenStore | undefined;
  getPskCandidates?: (() => readonly string[]) | undefined;
  getRelayToken?: (() => string | undefined) | undefined;
  ensureRelayToken?: (() => Promise<string | undefined>) | undefined;
  accountPresence?: RelayV2AccountPresenceHooks | undefined;
  handleAccountPairHello?: AccountConnectPairHandler | undefined;
  connectV2?: typeof connectRelayV2 | undefined;
  fetchNodes?: RelayV2NodeFetcher | undefined;
  probeNode?: RelayV2NodeProber | undefined;
  failoverCooldownMs?: number | undefined;
  failoverFailureThreshold?: number | undefined;
  cutoverTimeoutMs?: number | undefined;
  allDrainingRetryMs?: number | undefined;
  optimizeIntervalMs?: number | undefined;
  optimizeCooldownMs?: number | undefined;
  fetchLatestVersion?: (() => Promise<string | undefined>) | undefined;
  latestVersionNow?: (() => number) | undefined;
  latestVersionTtlMs?: number | undefined;
  triggerSelfHostedUpdate?: typeof triggerRelayV2RemoteSelfUpdate | undefined;
  onStateChanged?: (() => void) | undefined;
  auxiliaryExcludeTtlMs?: number | undefined;
  probeCacheTtlMs?: number | undefined;
  probeNow?: (() => number) | undefined;
}

export interface RelaySetConfiguration {
  kind?: WebRelayKind | undefined;
  host?: string | undefined;
  protocol?: WebRelayProtocol | undefined;
  relayUrl?: string | undefined;
  accessKey?: string | undefined;
  pin?: string | undefined;
  webEntryUrl?: string | undefined;
}

export interface RelayV2MigrationTarget {
  kind?: WebRelayKind | undefined;
  relayUrl?: string | undefined;
  accessKey?: string | undefined;
  pin?: string | undefined;
  webEntryUrl?: string | undefined;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
}

export interface RelayV2MigrationReady {
  alreadyV2: boolean;
  kind: WebRelayKind;
  relayUrl: string;
  webEntryUrl: string;
  hostId: string;
  /** Keyless Relay v2 entry link (`#v=2&relay=...&host=...[&pin=...]`). */
  url: string;
  pin?: string | undefined;
}

export interface PendingRelayV2Migration {
  alreadyV2: boolean;
  kind: WebRelayKind;
  relayUrl: string;
  webEntryUrl: string;
  node?: RelayV2DirectoryNode | undefined;
  transport?: RelayV2TransportMode | undefined;
  hostId?: string | undefined;
  url?: string | undefined;
  accessKey?: string | undefined;
  pin?: string | undefined;
  accessKeyProvided: boolean;
  pinProvided: boolean;
  webEntryUrlProvided: boolean;
  handle?: RelayV2ClientHandle | undefined;
  supportsCompactLink?: boolean | undefined;
  serverVersion?: string | undefined;
  remoteSelfUpdateSupported?: boolean | undefined;
  state: WebRelayState;
  promotedSession?: number | undefined;
  detachCallbacks?: (() => void) | undefined;
}

export interface ActiveV2Slot {
  readonly handle: RelayV2ClientHandle;
  readonly relayUrl: string;
  readonly node?: RelayV2DirectoryNode | undefined;
  readonly transport?: RelayV2TransportMode | undefined;
  lastProbeScore?: number | undefined;
  detach(): void;
}

export interface OfficialV2PinnedSlotInfo {
  readonly nodeId: string;
  readonly relayUrl: string;
  readonly pin: string;
  readonly status: "connecting" | "connected";
  readonly transport?: RelayV2TransportMode | undefined;
}

interface ActivePinnedV2Slot {
  readonly handle: RelayV2ClientHandle;
  readonly node: RelayV2PinnedDirectoryNode;
  readonly transport?: RelayV2TransportMode | undefined;
  status: "connecting" | "connected";
  detach(): void;
}

export interface OfficialV2PinnedChannelDeps {
  readonly getIdentity: () => ReturnType<typeof relayIdentity>;
  readonly getAppVersion: () => string;
  readonly getPeerId: () => string | undefined;
  readonly resolveLocalPort: () => number | undefined;
  readonly resolvePskCandidates: () => readonly string[];
  readonly getRelayToken?: (() => string | undefined) | undefined;
  readonly accountPresence?: RelayV2AccountPresenceHooks | undefined;
  readonly handleAccountPairHello?: AccountConnectPairHandler | undefined;
  readonly isOfficialActive: () => boolean;
  readonly getConnectV2: () => typeof connectRelayV2;
  readonly getProbeNode: () => RelayV2NodeProber;
  readonly hasMockedConnectWithoutProbe: () => boolean;
  readonly getFailoverCooldownMs: () => number;
  readonly getFailoverFailureThreshold: () => number;
  readonly getAllDrainingRetryMs: () => number;
}

export function isFetchResultEnvelope(
  value: readonly RelayV2DirectoryNode[] | RelayV2NodesFetchResult,
): value is RelayV2NodesFetchResult {
  return !Array.isArray(value) && typeof value === "object" && value !== null && "ok" in value;
}

export function normalizeNodeUrlKey(rawUrl: string): string {
  return (
    normalizeRelayV2NodeUrl(rawUrl, { allowInsecureHttp: true })?.toLowerCase() ??
    rawUrl.toLowerCase()
  );
}

export function pickOfficialV2FallbackNode(
  candidates: readonly RelayV2DirectoryNode[],
): RelayV2DirectoryNode | undefined {
  if (candidates.length === 0) return undefined;
  const defaultKey = OFFICIAL_RELAY_V2_URL.toLowerCase();
  return candidates.find((node) => node.url.toLowerCase() === defaultKey) ?? candidates[0];
}

export function buildOfficialConnectedV2State(params: {
  relayUrl: string;
  hostId: string;
  officialNodeUrls: readonly string[];
  nodeId?: string | undefined;
  nodeLabel?: string | undefined;
}): WebRelayState {
  return {
    status: "connected",
    protocol: "v2",
    url: formatRelayV2AccessUrl({
      webEntryUrl: OFFICIAL_RELAY_V2_WEB_ENTRY_URL,
      relayUrl: params.relayUrl,
      hostId: params.hostId,
      officialNodeUrls: params.officialNodeUrls,
    }),
    hostId: params.hostId,
    relayUrl: params.relayUrl,
    ...(params.nodeId && params.nodeId !== "default" ? { nodeId: params.nodeId } : {}),
    ...(params.nodeLabel ? { nodeLabel: params.nodeLabel } : {}),
  };
}

export class OfficialV2PinnedChannel {
  private generation = 0;
  private session = 0;
  private catalog: readonly RelayV2PinnedDirectoryNode[] = [];
  private activeSlot: ActivePinnedV2Slot | undefined;
  private readonly drainingHandles = new Set<RelayV2ClientHandle>();
  private readonly failedUrls = new Set<string>();
  private failoverInFlight = false;
  private lastFailoverAt = 0;
  private deferredFailoverTimer: NodeJS.Timeout | undefined;
  private retryTimer: NodeJS.Timeout | undefined;
  private syncEpoch = 0;

  constructor(private readonly deps: OfficialV2PinnedChannelDeps) {}

  get activeInfo(): OfficialV2PinnedSlotInfo | undefined {
    const slot = this.activeSlot;
    if (!slot) return undefined;
    return {
      nodeId: slot.node.id,
      relayUrl: slot.node.url,
      pin: slot.node.pin,
      status: slot.status,
      ...(slot.transport !== undefined ? { transport: slot.transport } : {}),
    };
  }

  revokeInvalidSessions(): void {
    this.activeSlot?.handle.revokeInvalidSessions();
    for (const handle of [...this.drainingHandles]) {
      handle.revokeInvalidSessions();
    }
  }

  refreshAuth(relayToken: string): void {
    if (!this.deps.isOfficialActive()) return;
    this.activeSlot?.handle.refreshAuth?.(relayToken);
  }

  updateProfile(profile: RelayV2AccountProfile): void {
    if (!this.deps.isOfficialActive()) return;
    this.activeSlot?.handle.updateProfile?.(profile);
  }

  stop(): void {
    this.generation += 1;
    this.syncEpoch += 1;
    this.failoverInFlight = false;
    this.lastFailoverAt = 0;
    this.failedUrls.clear();
    this.catalog = [];
    this.clearTimers();
    if (this.activeSlot) {
      this.activeSlot.detach();
      this.activeSlot.handle.close();
      this.activeSlot = undefined;
    }
    for (const handle of [...this.drainingHandles]) {
      this.drainingHandles.delete(handle);
      handle.close();
    }
  }

  async syncCatalog(
    session: number,
    pinnedNodes: readonly RelayV2PinnedDirectoryNode[],
  ): Promise<void> {
    if (!this.deps.isOfficialActive()) {
      this.stop();
      return;
    }
    if (session !== this.session) {
      this.session = session;
      this.lastFailoverAt = 0;
      this.failedUrls.clear();
      this.failoverInFlight = false;
      this.clearTimers();
    }
    const gen = this.generation;
    const epoch = ++this.syncEpoch;
    this.catalog = pinnedNodes.filter((n) => n.tier === "official");
    const healthy = this.catalog.filter((n) => n.healthy);

    if (healthy.length === 0) {
      this.clearTimers();
      this.drainCurrentSlot();
      return;
    }

    const current = this.activeSlot;
    if (
      current &&
      healthy.some(
        (n) =>
          normalizeNodeUrlKey(n.url) === normalizeNodeUrlKey(current.node.url) &&
          n.pin === current.node.pin,
      )
    ) {
      return;
    }

    // Stop new registrations on a removed address or pin while probing its replacement.
    this.clearTimers();
    this.drainCurrentSlot();
    const selected = await this.selectBestPinnedNode(healthy);
    if (gen !== this.generation || session !== this.session || epoch !== this.syncEpoch) return;
    if (!this.deps.isOfficialActive()) return;

    if (!selected) {
      this.scheduleRetry(gen, session);
      return;
    }

    this.attachSlot(gen, session, selected.node, selected.transport);
  }

  private clearTimers(): void {
    if (this.deferredFailoverTimer !== undefined) {
      clearTimeout(this.deferredFailoverTimer);
      this.deferredFailoverTimer = undefined;
    }
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
  }

  private drainHandle(handle: RelayV2ClientHandle): void {
    if (handle.drainForCutover) {
      this.drainingHandles.add(handle);
      handle.drainForCutover();
      if ((handle.activeBridgeCount?.() ?? 0) === 0) {
        this.drainingHandles.delete(handle);
      }
      return;
    }
    handle.close();
  }

  private drainCurrentSlot(): void {
    const slot = this.activeSlot;
    if (!slot) return;
    this.activeSlot = undefined;
    slot.detach();
    this.drainHandle(slot.handle);
  }

  private scheduleRetry(gen: number, session: number, explicitDelayMs?: number): void {
    if (gen !== this.generation || session !== this.session) return;
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer);
    }
    const baseDelay = explicitDelayMs ?? this.deps.getAllDrainingRetryMs();
    const delayMs = Math.max(50, Math.min(baseDelay, 60_000));
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      if (gen !== this.generation || session !== this.session) return;
      this.failedUrls.clear();
      void this.syncCatalog(session, this.catalog);
    }, delayMs);
    this.retryTimer.unref();
  }

  private async selectBestPinnedNode(
    healthy: readonly RelayV2PinnedDirectoryNode[],
    excludeUrls?: ReadonlySet<string>,
  ): Promise<
    | {
        readonly node: RelayV2PinnedDirectoryNode;
        readonly transport?: RelayV2TransportMode | undefined;
      }
    | undefined
  > {
    const excluded = excludeUrls
      ? new Set([...excludeUrls].map((u) => normalizeNodeUrlKey(u)))
      : undefined;
    const eligible = healthy.filter((n) => !excluded?.has(normalizeNodeUrlKey(n.url)));
    if (eligible.length === 0) return undefined;

    if (eligible.length === 1 && this.deps.hasMockedConnectWithoutProbe()) {
      return { node: eligible[0]! };
    }

    const probeFn = this.deps.getProbeNode() ?? probeRelayV2Node;
    const probed = await probeRelayV2Nodes(eligible, probeFn);
    const ranked: RelayV2RankedNode[] = sortProbedRelayV2Nodes(probed, {
      hostId: this.deps.getIdentity().id,
      excludeUrls,
    });
    const best = ranked[0];
    if (!best) return undefined;
    const matched = eligible.find(
      (n) => normalizeNodeUrlKey(n.url) === normalizeNodeUrlKey(best.url) && n.id === best.id,
    );
    if (!matched) return undefined;
    return {
      node: matched,
      ...(best.probe?.transport !== undefined ? { transport: best.probe.transport } : {}),
    };
  }

  private attachSlot(
    gen: number,
    session: number,
    node: RelayV2PinnedDirectoryNode,
    transport?: RelayV2TransportMode,
  ): void {
    if (gen !== this.generation || session !== this.session) return;
    const connectV2 = this.deps.getConnectV2();
    const failureThreshold = this.deps.getFailoverFailureThreshold();
    let detached = false;
    // A retained slot follows the promoted session. Detached slots never receive new work.
    const isCurrent = (): boolean => !detached && gen === this.generation;
    const handleRef: { current?: RelayV2ClientHandle } = {};

    const slot: ActivePinnedV2Slot = {
      get handle(): RelayV2ClientHandle {
        return handleRef.current!;
      },
      node,
      ...(transport !== undefined ? { transport } : {}),
      status: "connecting",
      detach: () => {
        detached = true;
      },
    };

    const handle = connectV2({
      relayUrl: node.url,
      pin: node.pin,
      identity: this.deps.getIdentity(),
      appVersion: this.deps.getAppVersion(),
      region: node.region,
      peerId: this.deps.getPeerId(),
      ...(transport !== undefined ? { transport } : {}),
      localPort: this.deps.resolveLocalPort,
      getPskCandidates: this.deps.resolvePskCandidates,
      ...(this.deps.getRelayToken ? { getRelayToken: this.deps.getRelayToken } : {}),
      ...(this.deps.accountPresence ? { accountPresence: this.deps.accountPresence } : {}),
      ...(this.deps.handleAccountPairHello
        ? { handleAccountPairHello: this.deps.handleAccountPairHello }
        : {}),
      onDrained: () => {
        if (handleRef.current) this.drainingHandles.delete(handleRef.current);
      },
      quotaWarning: ({ retryAfterMs }) => {
        if (isCurrent()) {
          this.requestFailover(gen, this.session, node.url, retryAfterMs);
        }
      },
      attemptFailed: ({ consecutiveFailures, reason }) => {
        if (isCurrent() && (reason === "draining" || consecutiveFailures >= failureThreshold)) {
          this.requestFailover(gen, this.session, node.url);
        }
      },
      connecting: () => {
        if (!isCurrent()) return;
        slot.status = "connecting";
      },
      registered: ({ quotaDraining, quotaExceeded }) => {
        if (!isCurrent()) return;
        if (quotaDraining || quotaExceeded) {
          slot.status = "connecting";
          this.requestFailover(gen, this.session, node.url);
          return;
        }
        this.failedUrls.clear();
        slot.status = "connected";
      },
      stopped: () => {
        if (!isCurrent()) return;
        // Strict isolation: never disable or stop the primary public channel.
        if (this.activeSlot === slot) {
          this.activeSlot = undefined;
          slot.detach();
          handleRef.current?.close();
        }
      },
    });

    handleRef.current = handle;
    if (detached || gen !== this.generation || session !== this.session) {
      handle.close();
      return;
    }
    this.activeSlot = slot;
  }

  private requestFailover(
    gen: number,
    session: number,
    failedUrl: string,
    retryAfterMs?: number,
  ): void {
    if (gen !== this.generation || session !== this.session) return;
    if (this.failoverInFlight) return;
    const cooldownMs = this.deps.getFailoverCooldownMs();
    const now = Date.now();
    const elapsed = this.lastFailoverAt > 0 ? now - this.lastFailoverAt : cooldownMs;
    if (this.lastFailoverAt > 0 && elapsed < cooldownMs) {
      if (this.deferredFailoverTimer === undefined) {
        const waitMs = Math.max(10, cooldownMs - elapsed);
        this.deferredFailoverTimer = setTimeout(() => {
          this.deferredFailoverTimer = undefined;
          if (gen !== this.generation || session !== this.session) return;
          if (this.activeSlot?.node.url !== failedUrl) return;
          this.requestFailover(gen, session, failedUrl, retryAfterMs);
        }, waitMs);
        this.deferredFailoverTimer.unref();
      }
      return;
    }

    if (this.deferredFailoverTimer !== undefined) {
      clearTimeout(this.deferredFailoverTimer);
      this.deferredFailoverTimer = undefined;
    }
    this.lastFailoverAt = now;
    this.failoverInFlight = true;
    void this.performFailover(gen, session, failedUrl, retryAfterMs).finally(() => {
      if (gen === this.generation && session === this.session) {
        this.failoverInFlight = false;
      }
    });
  }

  private async performFailover(
    gen: number,
    session: number,
    failedUrl: string,
    retryAfterMs?: number,
  ): Promise<void> {
    this.failedUrls.add(normalizeNodeUrlKey(failedUrl));
    const slot = this.activeSlot;
    if (!slot || slot.node.url !== failedUrl) return;
    const epoch = this.syncEpoch;
    const healthy = this.catalog.filter((n) => n.healthy);
    const next = await this.selectBestPinnedNode(healthy, this.failedUrls);
    if (gen !== this.generation || session !== this.session || slot !== this.activeSlot) return;
    if (epoch !== this.syncEpoch) {
      return this.performFailover(gen, session, failedUrl, retryAfterMs);
    }

    this.drainCurrentSlot();
    if (!next) {
      this.scheduleRetry(gen, session, retryAfterMs);
      return;
    }
    this.attachSlot(gen, session, next.node, next.transport);
  }
}
