/**
 * Lightweight auxiliary control-connection pool for official Relay v2 hosts.
 *
 * Alongside the primary optimal official node (which maintains pre-warmed `/v2/standby`
 * sockets for fast first-byte delivery), the Host keeps 1 lightweight `/v2/host` control
 * connection (`standbyPoolSize: 0`, `enableStandby: false`) to every other healthy official
 * public-domain node and to the default official fallback (`https://ws.chost.dev`, even when
 * marked `healthy: false` for primary draining).
 *
 * Guarantees:
 * - Zero standby pool overhead and zero idle data traffic on auxiliary nodes; `/v2/accept`
 *   bridges are opened on demand only when an `incoming` client arrives.
 * - Auxiliary failures, 403/unreachable backoffs, or replacement closes never degrade the
 *   primary channel's reported `RemoteRelay.state`.
 * - Smooth cutovers, directory additions/removals (capped at 8), token revocations, and full
 *   teardown preserve active data bridges and leak no sockets or timers.
 */
import type { TokenRevocationContext } from "../access-tokens.ts";
import type { relayIdentity } from "./identity.ts";
import { OFFICIAL_RELAY_V2_URL } from "./settings.ts";
import { normalizeNodeUrlKey } from "./v2-pinned-channel.ts";
import type { connectRelayV2, RelayV2ClientHandle } from "../remote-relay-v2/client.ts";
import type { RelayV2TransportMode } from "../remote-relay-v2/links.ts";
import {
  DEFAULT_OFFICIAL_NODE,
  isRelayV2ProbeUnusableReason,
  type RelayV2DirectoryNode,
  type RelayV2NodeProbeResult,
} from "../remote-relay-v2/nodes.ts";

export const DEFAULT_MAX_OFFICIAL_AUXILIARY_NODES = 8;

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
  readonly isOfficialActive: () => boolean;
  readonly getConnectV2: () => typeof connectRelayV2;
  readonly getProbeResults: () => ReadonlyMap<string, RelayV2NodeProbeResult>;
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

export class OfficialV2AuxiliaryPool {
  private generation = 0;
  private activeSession: number | undefined;
  private primaryUrlKey: string | undefined;
  private readonly slots = new Map<string, ActiveAuxSlot>();
  private readonly drainingHandles = new Set<RelayV2ClientHandle>();
  private readonly excludedUrls = new Set<string>();

  constructor(private readonly deps: OfficialV2AuxiliaryPoolDeps) {}

  get activeSlots(): readonly OfficialV2AuxiliarySlotInfo[] {
    const out: OfficialV2AuxiliarySlotInfo[] = [];
    for (const slot of this.slots.values()) {
      out.push({
        nodeId: slot.node.id,
        relayUrl: slot.node.url,
        status: slot.status,
        ...(slot.transport !== undefined ? { transport: slot.transport } : {}),
      });
    }
    return out;
  }

  hasConnectedSlot(): boolean {
    for (const slot of this.slots.values()) {
      if (slot.status === "connected") return true;
    }
    return false;
  }

  isActiveForSession(session: number): boolean {
    return this.activeSession === session;
  }

  markNodeExcluded(rawUrl: string): void {
    const key = normalizeNodeUrlKey(rawUrl);
    const defaultKey = normalizeNodeUrlKey(OFFICIAL_RELAY_V2_URL);
    if (key === defaultKey) return;
    this.excludedUrls.add(key);
    const existing = this.slots.get(key);
    if (existing) {
      this.slots.delete(key);
      existing.detach();
      this.drainHandle(existing.handle);
    }
  }

  clearExcludedNodes(): void {
    this.excludedUrls.clear();
  }

  revokeInvalidSessions(): void {
    for (const slot of this.slots.values()) {
      slot.handle.revokeInvalidSessions();
    }
    for (const handle of [...this.drainingHandles]) {
      handle.revokeInvalidSessions();
    }
  }

  drain(): void {
    this.generation += 1;
    this.activeSession = undefined;
    this.primaryUrlKey = undefined;
    this.excludedUrls.clear();
    for (const [key, slot] of [...this.slots.entries()]) {
      this.slots.delete(key);
      slot.detach();
      this.drainHandle(slot.handle);
    }
  }

  stop(): void {
    this.generation += 1;
    this.activeSession = undefined;
    this.primaryUrlKey = undefined;
    this.excludedUrls.clear();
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
      this.excludedUrls.clear();
      for (const [key, slot] of [...this.slots.entries()]) {
        this.slots.delete(key);
        slot.detach();
        this.drainHandle(slot.handle);
      }
    }
    this.primaryUrlKey = primaryUrl ? normalizeNodeUrlKey(primaryUrl) : undefined;

    const desired = this.computeTargets(catalog);
    const desiredKeys = new Set(desired.keys());

    for (const [key, slot] of [...this.slots.entries()]) {
      if (!desiredKeys.has(key)) {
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
  }

  private computeTargets(
    catalog: readonly RelayV2DirectoryNode[],
  ): Map<string, RelayV2DirectoryNode> {
    const defaultKey = normalizeNodeUrlKey(OFFICIAL_RELAY_V2_URL);
    const probeResults = this.deps.getProbeResults();
    const maxNodes = Math.max(1, this.deps.maxNodes ?? DEFAULT_MAX_OFFICIAL_AUXILIARY_NODES);

    const healthyOthers: Array<[string, RelayV2DirectoryNode]> = [];
    const seen = new Set<string>();
    if (this.primaryUrlKey !== undefined) {
      seen.add(this.primaryUrlKey);
    }

    let catalogDefaultNode: RelayV2DirectoryNode | undefined;
    for (const node of catalog) {
      if (node.tier !== "official") continue;
      const key = normalizeNodeUrlKey(node.url);
      if (key === defaultKey && !catalogDefaultNode) {
        catalogDefaultNode = node;
      }
      if (!node.healthy || seen.has(key)) continue;
      if (key !== defaultKey) {
        if (this.excludedUrls.has(key)) continue;
        const probe = probeResults.get(node.url);
        if (probe && isRelayV2ProbeUnusableReason(probe.reason)) continue;
      }
      seen.add(key);
      healthyOthers.push([key, node]);
    }

    const targets = new Map<string, RelayV2DirectoryNode>();
    const shouldIncludeDefaultFallback =
      this.primaryUrlKey !== defaultKey && !isLoopbackHttpOnlyCatalog(catalog);

    if (shouldIncludeDefaultFallback) {
      const defaultEntry = catalogDefaultNode ?? DEFAULT_OFFICIAL_NODE;
      const otherLimit = maxNodes - 1;
      for (const [key, node] of healthyOthers) {
        if (key === defaultKey) continue;
        if (targets.size >= otherLimit) break;
        targets.set(key, node);
      }
      targets.set(defaultKey, defaultEntry);
      return targets;
    }

    for (const [key, node] of healthyOthers) {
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

    const handle = connectV2({
      relayUrl: node.url,
      identity: this.deps.getIdentity(),
      appVersion: this.deps.getAppVersion(),
      region: node.region,
      peerId: this.deps.getPeerId(),
      ...(transport !== undefined ? { transport } : {}),
      localPort: this.deps.resolveLocalPort,
      getPskCandidates: this.deps.resolvePskCandidates,
      standbyPoolSize: 0,
      enableStandby: false,
      onDrained: () => {
        if (handleRef.current) this.drainingHandles.delete(handleRef.current);
      },
      connecting: () => {
        if (!isCurrent()) return;
        slot.status = "connecting";
      },
      registered: () => {
        if (!isCurrent()) return;
        slot.status = "connected";
      },
      stopped: (reason) => {
        if (!isCurrent()) return;
        if (this.slots.get(urlKey) === slot) {
          this.slots.delete(urlKey);
          slot.detach();
          if (reason === "replaced") {
            this.drainHandle(handle);
          } else {
            handle.close();
          }
        }
      },
    });

    handleRef.current = handle;
    if (detached || gen !== this.generation || session !== this.activeSession) {
      handle.close();
      return;
    }
    this.slots.set(urlKey, slot);
  }
}
