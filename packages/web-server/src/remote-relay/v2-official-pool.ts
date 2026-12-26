/**
 * Lightweight auxiliary control-connection pool for official Relay v2 hosts.
 *
 * Alongside the primary optimal official node (which maintains pre-warmed `/v2/standby`
 * sockets for fast first-byte delivery), the Host keeps 1 lightweight `/v2/host` control
 * connection (`standbyPoolSize: 0`, `enableStandby: false`) to sibling official nodes by
 * priority (up to `maxNodes`):
 * 1. All `primaryEligible ?? healthy` official public-domain nodes (excluding the primary).
 * 2. The official compatibility anchor (`https://ws.chost.dev`), unless `legacyConnect === false`.
 * 3. Any official node with `legacyConnect === true`, or a previously registered official node
 *    that became `healthy: false` in the directory without declaring `legacyConnect === false`.
 *
 * Guarantees:
 * - Zero standby pool overhead and zero idle data traffic on auxiliary nodes; `/v2/accept`
 *   bridges are opened on demand only when an `incoming` client arrives.
 * - Auxiliary failures, 403/unreachable backoffs, or replacement closes never degrade a
 *   connected primary channel's reported `RemoteRelay.state`.
 * - Failed/draining node exclusions use a short timed backoff (default 120s) and can be
 *   cleared immediately when background probing confirms recovery.
 * - Smooth cutovers, directory additions/removals (capped at 8), token revocations, and full
 *   teardown preserve active data bridges and leak no sockets or timers.
 */
import type { TokenRevocationContext } from "../access-tokens.ts";
import type { AccountConnectPairHandler } from "../account-connect-pair.ts";
import type {
  RelayV2AccountPresenceHooks,
  RelayV2AccountProfile,
} from "../relay-account-pairing.ts";
import type { relayIdentity } from "./identity.ts";
import { OFFICIAL_RELAY_V2_URL } from "./settings.ts";
import type { ActiveV2Slot } from "./v2-pinned-channel.ts";
import { normalizeNodeUrlKey } from "./v2-pinned-channel.ts";
import type { connectRelayV2, RelayV2ClientHandle } from "../remote-relay-v2/client.ts";
import type { RelayV2TransportMode } from "../remote-relay-v2/links.ts";
import {
  DEFAULT_OFFICIAL_NODE,
  isRelayV2NodePrimaryEligible,
  isRelayV2ProbeUnusableReason,
  sortProbedRelayV2Nodes,
  type RelayV2DirectoryNode,
  type RelayV2NodeProbeResult,
  type RelayV2RankedNode,
} from "../remote-relay-v2/nodes.ts";

export const DEFAULT_MAX_OFFICIAL_AUXILIARY_NODES = 8;
export const DEFAULT_OFFICIAL_AUXILIARY_EXCLUDE_TTL_MS = 120_000;

const V2_OPTIMIZE_MIN_RATIO = 0.6;
const V2_OPTIMIZE_MIN_SAVING_MS = 150;
const V2_OPTIMIZE_REQUIRED_STREAK = 2;

export interface OfficialV2OptimizeStreak {
  readonly key: string;
  readonly count: number;
}

export interface OfficialV2OptimizeEvaluation {
  readonly nextStreak: OfficialV2OptimizeStreak | undefined;
  readonly switchTo?: {
    readonly best: RelayV2RankedNode;
    readonly transport?: RelayV2TransportMode | undefined;
    readonly score: number;
  };
}

/** Evaluates probed official nodes against the active primary slot with 2-win hysteresis. */
export function evaluateOfficialV2OptimizeSwitch(params: {
  readonly probed: readonly RelayV2RankedNode[];
  readonly activeSlot: ActiveV2Slot;
  readonly hostId: string;
  readonly streak: OfficialV2OptimizeStreak | undefined;
}): OfficialV2OptimizeEvaluation {
  const { probed, activeSlot, hostId, streak } = params;
  const ranked = sortProbedRelayV2Nodes(probed, { hostId });
  const best = ranked[0];
  const bestScore = best?.probe?.score;
  if (!best || bestScore === undefined || !Number.isFinite(bestScore)) {
    return { nextStreak: undefined };
  }

  const activeUrlKey = normalizeNodeUrlKey(activeSlot.relayUrl);
  const activeTransport = activeSlot.transport;
  const bestUrlKey = normalizeNodeUrlKey(best.url);
  const bestTransport = best.probe?.transport;

  const currentProbed = probed.find((item) => normalizeNodeUrlKey(item.url) === activeUrlKey);
  let currentScore = Number.POSITIVE_INFINITY;
  if (currentProbed?.probe?.reachable) {
    if (
      activeTransport !== undefined &&
      currentProbed.probe.transportScores?.[activeTransport] !== undefined
    ) {
      currentScore = currentProbed.probe.transportScores[activeTransport]!;
    } else if (activeTransport === undefined || currentProbed.probe.transport === activeTransport) {
      currentScore = currentProbed.probe.score;
    } else if (activeSlot.lastProbeScore !== undefined) {
      currentScore = activeSlot.lastProbeScore;
    }
  }
  if (Number.isFinite(currentScore)) {
    activeSlot.lastProbeScore = currentScore;
  }

  const sameTarget = bestUrlKey === activeUrlKey && bestTransport === activeTransport;
  const dramaticallyFaster =
    !sameTarget &&
    (!Number.isFinite(currentScore) ||
      (bestScore <= currentScore * V2_OPTIMIZE_MIN_RATIO &&
        currentScore - bestScore >= V2_OPTIMIZE_MIN_SAVING_MS));
  if (!dramaticallyFaster) {
    return { nextStreak: undefined };
  }

  const candidateKey = `${bestUrlKey}|${bestTransport ?? ""}`;
  const nextCount = streak?.key === candidateKey ? streak.count + 1 : 1;
  const nextStreak: OfficialV2OptimizeStreak = { key: candidateKey, count: nextCount };
  if (nextCount < V2_OPTIMIZE_REQUIRED_STREAK) {
    return { nextStreak };
  }
  return {
    nextStreak,
    switchTo: { best, transport: bestTransport, score: bestScore },
  };
}

const V2_REVOCATION_DRAIN_MS = 250;
const V2_REVOCATION_FALLBACK_MS = 5_000;

export function createV2TokenRevocationHandler(
  timers: Set<NodeJS.Timeout>,
  revoke: () => void,
): (id: string, context?: TokenRevocationContext) => void {
  return (_id, context) => {
    if (!context?.afterResponse) {
      revoke();
      return;
    }
    let revoked = false;
    let drainTimer: NodeJS.Timeout | undefined;
    let fallbackTimer: NodeJS.Timeout | undefined;
    const runOnce = (): void => {
      if (revoked) return;
      revoked = true;
      if (drainTimer !== undefined) {
        clearTimeout(drainTimer);
        timers.delete(drainTimer);
        drainTimer = undefined;
      }
      if (fallbackTimer !== undefined) {
        clearTimeout(fallbackTimer);
        timers.delete(fallbackTimer);
        fallbackTimer = undefined;
      }
      revoke();
    };
    fallbackTimer = setTimeout(runOnce, V2_REVOCATION_FALLBACK_MS);
    fallbackTimer.unref();
    timers.add(fallbackTimer);
    context.afterResponse(() => {
      if (revoked || drainTimer !== undefined) return;
      drainTimer = setTimeout(runOnce, V2_REVOCATION_DRAIN_MS);
      drainTimer.unref();
      timers.add(drainTimer);
    });
  };
}

export interface OfficialV2AuxiliarySlotInfo {
  readonly nodeId: string;
  readonly nodeLabel?: string | undefined;
  readonly relayUrl: string;
  readonly status: "connecting" | "connected";
  readonly transport?: RelayV2TransportMode | undefined;
}

interface ActiveAuxSlot {
  readonly urlKey: string;
  readonly node: RelayV2DirectoryNode;
  readonly handle: RelayV2ClientHandle;
  readonly transport?: RelayV2TransportMode | undefined;
  status: "connecting" | "connected";
  detach(): void;
}

export interface OfficialV2AuxiliaryPoolDeps {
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
  readonly getProbeResults: () => ReadonlyMap<string, RelayV2NodeProbeResult>;
  readonly getExcludeTtlMs?: (() => number) | undefined;
  readonly onStatusChanged?: (() => void) | undefined;
  readonly now?: (() => number) | undefined;
  readonly maxNodes?: number | undefined;
}

function isLoopbackHttpOnlyCatalog(catalog: readonly RelayV2DirectoryNode[]): boolean {
  if (catalog.length === 0) return false;
  return catalog.every((node) => {
    try {
      const parsed = new URL(node.url);
      const host = parsed.hostname.toLowerCase();
      return (
        parsed.protocol === "http:" &&
        (host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]")
      );
    } catch {
      return false;
    }
  });
}

function toSlotInfo(slot: ActiveAuxSlot): OfficialV2AuxiliarySlotInfo {
  return {
    nodeId: slot.node.id,
    ...(slot.node.label ? { nodeLabel: slot.node.label } : {}),
    relayUrl: slot.node.url,
    status: slot.status,
    ...(slot.transport !== undefined ? { transport: slot.transport } : {}),
  };
}

export class OfficialV2AuxiliaryPool {
  private generation = 0;
  private activeSession: number | undefined;
  private primaryUrl: string | undefined;
  private primaryUrlKey: string | undefined;
  private lastCatalog: readonly RelayV2DirectoryNode[] = [];
  private readonly slots = new Map<string, ActiveAuxSlot>();
  private readonly drainingHandles = new Set<RelayV2ClientHandle>();
  private readonly excludedUntilByUrl = new Map<string, number>();
  private readonly historicalRegisteredUrls = new Set<string>();
  private exclusionExpiryTimer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: OfficialV2AuxiliaryPoolDeps) {}

  get activeSlots(): readonly OfficialV2AuxiliarySlotInfo[] {
    const out: OfficialV2AuxiliarySlotInfo[] = [];
    for (const slot of this.slots.values()) {
      out.push(toSlotInfo(slot));
    }
    return out;
  }

  hasConnectedSlot(): boolean {
    for (const slot of this.slots.values()) {
      if (slot.status === "connected") return true;
    }
    return false;
  }

  firstConnectedSlot(): OfficialV2AuxiliarySlotInfo | undefined {
    for (const slot of this.slots.values()) {
      if (slot.status === "connected") return toSlotInfo(slot);
    }
    return undefined;
  }

  isActiveForSession(session: number): boolean {
    return this.activeSession === session;
  }

  recordRegisteredOfficialNode(rawUrl: string): void {
    this.historicalRegisteredUrls.add(normalizeNodeUrlKey(rawUrl));
  }

  markNodeExcluded(rawUrl: string, ttlMs?: number): void {
    const key = normalizeNodeUrlKey(rawUrl);
    const effectiveTtl = Math.max(
      10,
      ttlMs ?? this.deps.getExcludeTtlMs?.() ?? DEFAULT_OFFICIAL_AUXILIARY_EXCLUDE_TTL_MS,
    );
    this.excludedUntilByUrl.set(key, this.nowMs() + effectiveTtl);
    const existing = this.slots.get(key);
    let lostConnected = false;
    if (existing) {
      lostConnected = existing.status === "connected";
      this.slots.delete(key);
      existing.detach();
      this.drainHandle(existing.handle);
    }
    this.scheduleExclusionExpiryTimer();
    if (lostConnected) {
      this.deps.onStatusChanged?.();
    }
  }

  clearNodeExclusion(rawUrl: string): boolean {
    const deleted = this.excludedUntilByUrl.delete(normalizeNodeUrlKey(rawUrl));
    if (deleted) {
      this.scheduleExclusionExpiryTimer();
    }
    return deleted;
  }

  clearExcludedNodes(): void {
    this.excludedUntilByUrl.clear();
    this.clearExclusionExpiryTimer();
  }

  revokeInvalidSessions(): void {
    for (const slot of this.slots.values()) {
      slot.handle.revokeInvalidSessions();
    }
    for (const handle of [...this.drainingHandles]) {
      handle.revokeInvalidSessions();
    }
  }

  refreshAuth(relayToken: string): void {
    if (!this.deps.isOfficialActive()) return;
    for (const slot of this.slots.values()) {
      slot.handle.refreshAuth?.(relayToken);
    }
  }

  updateProfile(profile: RelayV2AccountProfile): void {
    if (!this.deps.isOfficialActive()) return;
    for (const slot of this.slots.values()) {
      slot.handle.updateProfile?.(profile);
    }
  }

  drain(): void {
    this.generation += 1;
    this.activeSession = undefined;
    this.primaryUrl = undefined;
    this.primaryUrlKey = undefined;
    this.lastCatalog = [];
    this.excludedUntilByUrl.clear();
    this.historicalRegisteredUrls.clear();
    this.clearExclusionExpiryTimer();
    let lostConnected = false;
    for (const [key, slot] of [...this.slots.entries()]) {
      if (slot.status === "connected") lostConnected = true;
      this.slots.delete(key);
      slot.detach();
      this.drainHandle(slot.handle);
    }
    if (lostConnected) {
      this.deps.onStatusChanged?.();
    }
  }

  stop(): void {
    this.generation += 1;
    this.activeSession = undefined;
    this.primaryUrl = undefined;
    this.primaryUrlKey = undefined;
    this.lastCatalog = [];
    this.excludedUntilByUrl.clear();
    this.historicalRegisteredUrls.clear();
    this.clearExclusionExpiryTimer();
    for (const slot of this.slots.values()) {
      slot.detach();
      slot.handle.close();
    }
    this.slots.clear();
    for (const handle of [...this.drainingHandles]) {
      this.drainingHandles.delete(handle);
      handle.close();
    }
  }

  sync(
    session: number,
    primaryUrl: string | undefined,
    catalog: readonly RelayV2DirectoryNode[],
  ): void {
    if (!this.deps.isOfficialActive()) {
      this.stop();
      return;
    }
    if (this.activeSession !== session) {
      this.activeSession = session;
      this.excludedUntilByUrl.clear();
      this.historicalRegisteredUrls.clear();
      this.clearExclusionExpiryTimer();
      for (const [key, slot] of [...this.slots.entries()]) {
        this.slots.delete(key);
        slot.detach();
        this.drainHandle(slot.handle);
      }
    }
    this.primaryUrl = primaryUrl;
    this.primaryUrlKey = primaryUrl ? normalizeNodeUrlKey(primaryUrl) : undefined;
    this.lastCatalog = catalog;

    const desired = this.computeTargets(catalog);
    const desiredKeys = new Set(desired.keys());

    let lostConnected = false;
    for (const [key, slot] of [...this.slots.entries()]) {
      if (!desiredKeys.has(key)) {
        if (slot.status === "connected") lostConnected = true;
        this.slots.delete(key);
        slot.detach();
        this.drainHandle(slot.handle);
      }
    }

    const gen = this.generation;
    const probeResults = this.deps.getProbeResults();
    for (const [key, node] of desired.entries()) {
      if (this.slots.has(key)) continue;
      const transport = probeResults.get(node.url)?.transport;
      this.attachAuxSlot(gen, session, key, node, transport);
    }

    this.scheduleExclusionExpiryTimer();
    if (lostConnected) {
      this.deps.onStatusChanged?.();
    }
  }

  private nowMs(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private clearExclusionExpiryTimer(): void {
    if (this.exclusionExpiryTimer !== undefined) {
      clearTimeout(this.exclusionExpiryTimer);
      this.exclusionExpiryTimer = undefined;
    }
  }

  private pruneExpiredExclusions(now = this.nowMs()): boolean {
    let pruned = false;
    for (const [key, untilMs] of [...this.excludedUntilByUrl.entries()]) {
      if (untilMs <= now) {
        this.excludedUntilByUrl.delete(key);
        pruned = true;
      }
    }
    return pruned;
  }

  private isNodeExcluded(key: string, now = this.nowMs()): boolean {
    const untilMs = this.excludedUntilByUrl.get(key);
    if (untilMs === undefined) return false;
    if (untilMs <= now) {
      this.excludedUntilByUrl.delete(key);
      return false;
    }
    return true;
  }

  private scheduleExclusionExpiryTimer(): void {
    this.clearExclusionExpiryTimer();
    if (this.excludedUntilByUrl.size === 0 || this.activeSession === undefined) return;
    let earliest = Number.POSITIVE_INFINITY;
    for (const untilMs of this.excludedUntilByUrl.values()) {
      if (untilMs < earliest) earliest = untilMs;
    }
    if (!Number.isFinite(earliest)) return;
    const delayMs = Math.max(10, earliest - this.nowMs());
    const gen = this.generation;
    const session = this.activeSession;
    this.exclusionExpiryTimer = setTimeout(() => {
      this.exclusionExpiryTimer = undefined;
      if (gen !== this.generation || session !== this.activeSession) return;
      if (this.pruneExpiredExclusions()) {
        this.sync(session, this.primaryUrl, this.lastCatalog);
      } else {
        this.scheduleExclusionExpiryTimer();
      }
    }, delayMs);
    this.exclusionExpiryTimer.unref();
  }

  private computeTargets(
    catalog: readonly RelayV2DirectoryNode[],
  ): Map<string, RelayV2DirectoryNode> {
    const now = this.nowMs();
    this.pruneExpiredExclusions(now);
    const defaultKey = normalizeNodeUrlKey(OFFICIAL_RELAY_V2_URL);
    const probeResults = this.deps.getProbeResults();
    const maxNodes = Math.max(1, this.deps.maxNodes ?? DEFAULT_MAX_OFFICIAL_AUXILIARY_NODES);

    const isEligibleAux = (key: string, node: RelayV2DirectoryNode): boolean => {
      if (this.primaryUrlKey !== undefined && key === this.primaryUrlKey) return false;
      if (this.isNodeExcluded(key, now)) return false;
      const probe = probeResults.get(node.url);
      if (probe && isRelayV2ProbeUnusableReason(probe.reason)) return false;
      return true;
    };

    const tier1PrimaryEligible: Array<[string, RelayV2DirectoryNode]> = [];
    const tier3Legacy: Array<[string, RelayV2DirectoryNode]> = [];
    const seen = new Set<string>();
    let catalogDefaultNode: RelayV2DirectoryNode | undefined;

    for (const node of catalog) {
      if (node.tier !== "official") continue;
      const key = normalizeNodeUrlKey(node.url);
      if (key === defaultKey && !catalogDefaultNode) {
        catalogDefaultNode = node;
      }
      if (seen.has(key)) continue;
      seen.add(key);
      if (!isEligibleAux(key, node)) continue;

      if (isRelayV2NodePrimaryEligible(node)) {
        if (key !== defaultKey) {
          tier1PrimaryEligible.push([key, node]);
        }
      } else if (
        key !== defaultKey &&
        node.legacyConnect !== false &&
        (node.legacyConnect === true || this.historicalRegisteredUrls.has(key))
      ) {
        tier3Legacy.push([key, node]);
      }
    }

    const defaultEntry = catalogDefaultNode ?? DEFAULT_OFFICIAL_NODE;
    const includeDefaultAnchor =
      !isLoopbackHttpOnlyCatalog(catalog) &&
      defaultEntry.legacyConnect !== false &&
      isEligibleAux(defaultKey, defaultEntry);

    const targets = new Map<string, RelayV2DirectoryNode>();
    const nonDefaultLimit = includeDefaultAnchor ? maxNodes - 1 : maxNodes;

    // 1. Primary-eligible official nodes (excluding primary).
    for (const [key, node] of tier1PrimaryEligible) {
      if (targets.size >= nonDefaultLimit) break;
      targets.set(key, node);
    }

    // 2. Official compatibility anchor https://ws.chost.dev (unless legacyConnect === false).
    if (includeDefaultAnchor) {
      targets.set(defaultKey, defaultEntry);
    }

    // 3. Explicit legacyConnect === true or previously registered historical official nodes.
    for (const [key, node] of tier3Legacy) {
      if (targets.size >= maxNodes) break;
      targets.set(key, node);
    }

    return targets;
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

  private attachAuxSlot(
    gen: number,
    session: number,
    urlKey: string,
    node: RelayV2DirectoryNode,
    transport?: RelayV2TransportMode,
  ): void {
    if (gen !== this.generation || session !== this.activeSession) return;
    const connectV2 = this.deps.getConnectV2();
    let detached = false;
    let quotaRejected = false;
    const isCurrent = (): boolean =>
      !detached && gen === this.generation && session === this.activeSession;
    const handleRef: { current?: RelayV2ClientHandle } = {};

    const slot: ActiveAuxSlot = {
      urlKey,
      node,
      get handle(): RelayV2ClientHandle {
        return handleRef.current!;
      },
      ...(transport !== undefined ? { transport } : {}),
      status: "connecting",
      detach: () => {
        detached = true;
      },
    };

    const handleQuotaUnavailable = (): void => {
      if (!isCurrent() || quotaRejected) return;
      quotaRejected = true;
      if (this.slots.get(urlKey) === slot) {
        this.markNodeExcluded(node.url);
      }
    };

    const handle = connectV2({
      relayUrl: node.url,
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
      standbyPoolSize: 0,
      enableStandby: false,
      onDrained: () => {
        if (handleRef.current) this.drainingHandles.delete(handleRef.current);
      },
      quotaWarning: () => {
        handleQuotaUnavailable();
      },
      connecting: () => {
        if (!isCurrent()) return;
        const wasConnected = slot.status === "connected";
        slot.status = "connecting";
        if (wasConnected) this.deps.onStatusChanged?.();
      },
      registered: ({ quotaDraining, quotaExceeded }) => {
        if (!isCurrent()) return;
        this.historicalRegisteredUrls.add(urlKey);
        if (quotaDraining || quotaExceeded) {
          handleQuotaUnavailable();
          return;
        }
        const wasConnected = slot.status === "connected";
        slot.status = "connected";
        if (!wasConnected) this.deps.onStatusChanged?.();
      },
      stopped: (reason) => {
        if (!isCurrent()) return;
        if (this.slots.get(urlKey) === slot) {
          const wasConnected = slot.status === "connected";
          this.slots.delete(urlKey);
          slot.detach();
          if (reason === "replaced") {
            this.drainHandle(handle);
          } else {
            handle.close();
          }
          if (wasConnected) this.deps.onStatusChanged?.();
        }
      },
    });

    handleRef.current = handle;
    if (detached || gen !== this.generation || session !== this.activeSession) {
      handle.close();
      return;
    }
    if (quotaRejected) {
      slot.detach();
      this.markNodeExcluded(node.url);
      this.drainHandle(handle);
      return;
    }
    this.slots.set(urlKey, slot);
  }
}
