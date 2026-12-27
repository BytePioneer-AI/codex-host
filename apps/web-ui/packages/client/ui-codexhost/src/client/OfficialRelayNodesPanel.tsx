/**
 * Read-only official Relay v2 multi-node cluster showcase.
 *
 * Pre-fetches the official node directory whenever the Official Relay v2 panel is viewed and
 * renders a compact 3-column adaptive card grid with soft status badges.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Globe02Icon, RefreshIcon } from "@hugeicons/core-free-icons";
import { Button, Skeleton, UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type {
  WebAccessState,
  WebRelayV2Node,
  WebRelayV2NodeStatus,
} from "@codexhost/shared-contracts";
import {
  clearCachedOfficialRelayNodes,
  getCachedOfficialRelayNodes,
  setCachedOfficialRelayNodes,
} from "./connect-devices-cache.ts";
import { useConnectDevicesAdapter } from "./connect-devices-host-adapter.ts";
import css from "./OfficialRelayNodesPanel.module.css";

const OFFICIAL_RELAY_HEALTH_HISTORY_URL = "https://ext-stats.chost.dev/v1/relay/health.json";
const HEALTH_HISTORY_TIMEOUT_MS = 3_000;
const HEALTH_HISTORY_CACHE_TTL_MS = 5 * 60_000;
const HEALTH_HISTORY_BUCKETS = 24;
const SKELETON_CARD_COUNT = 3;

let cachedHealthHistory:
  | {
      readonly fetchedAt: number;
      readonly data: ReadonlyMap<string, readonly HealthHistoryBucket[]>;
    }
  | undefined;
let healthHistoryInFlight:
  Promise<ReadonlyMap<string, readonly HealthHistoryBucket[]> | undefined> | undefined;

/** Reset module-level health history and official nodes caches between unit tests. */
export function resetRelayHealthHistoryCache(): void {
  cachedHealthHistory = undefined;
  healthHistoryInFlight = undefined;
  clearCachedOfficialRelayNodes();
}

function getFreshCachedHealthHistory():
  ReadonlyMap<string, readonly HealthHistoryBucket[]> | undefined {
  if (!cachedHealthHistory) return undefined;
  if (Date.now() - cachedHealthHistory.fetchedAt >= HEALTH_HISTORY_CACHE_TTL_MS) {
    cachedHealthHistory = undefined;
    return undefined;
  }
  return cachedHealthHistory.data;
}

function fetchOfficialHealthHistory(): Promise<
  ReadonlyMap<string, readonly HealthHistoryBucket[]> | undefined
> {
  const cached = getFreshCachedHealthHistory();
  if (cached) return Promise.resolve(cached);
  if (healthHistoryInFlight) return healthHistoryInFlight;
  if (typeof fetch !== "function") return Promise.resolve(undefined);

  const controller = typeof AbortController === "function" ? new AbortController() : undefined;
  const timer = setTimeout(() => controller?.abort(), HEALTH_HISTORY_TIMEOUT_MS);

  const request = fetch(OFFICIAL_RELAY_HEALTH_HISTORY_URL, {
    headers: { accept: "application/json" },
    ...(controller ? { signal: controller.signal } : {}),
  })
    .then((res) => (res.ok ? res.json() : null))
    .then((json: unknown) => {
      if (!json) return undefined;
      const parsed = parseRelayHealthHistory(json);
      if (parsed.size === 0) return undefined;
      cachedHealthHistory = { fetchedAt: Date.now(), data: parsed };
      return parsed;
    })
    .catch(() => undefined)
    .finally(() => {
      clearTimeout(timer);
      if (healthHistoryInFlight === request) {
        healthHistoryInFlight = undefined;
      }
    });

  healthHistoryInFlight = request;
  return request;
}

type RelayState = NonNullable<WebAccessState["relay"]>["state"];
type HealthHistoryBucket = "ok" | "degraded" | "down" | "unknown";
type NodeBadgeTone = "active" | "healthy" | "busy" | "capacity";

function normalizeHealthBucket(raw: unknown): HealthHistoryBucket {
  if (raw === "ok" || raw === "degraded" || raw === "down" || raw === "unknown") return raw;
  return "unknown";
}

function normalizeBucketsArray(raw: unknown): HealthHistoryBucket[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const trimmed = raw.slice(-HEALTH_HISTORY_BUCKETS).map(normalizeHealthBucket);
  if (trimmed.length < HEALTH_HISTORY_BUCKETS) {
    const pad = Array<HealthHistoryBucket>(HEALTH_HISTORY_BUCKETS - trimmed.length).fill("unknown");
    return [...pad, ...trimmed];
  }
  return trimmed;
}

/**
 * Parse the optional 24-bucket health history response from `ext-stats.chost.dev/v1/relay/health.json`.
 * Purely observational UI metadata — never used for routing.
 */
export function parseRelayHealthHistory(
  raw: unknown,
): ReadonlyMap<string, readonly HealthHistoryBucket[]> {
  const out = new Map<string, readonly HealthHistoryBucket[]>();
  if (!raw || typeof raw !== "object") return out;
  const record = raw as Record<string, unknown>;
  const source = record.nodes !== undefined ? record.nodes : record;

  if (Array.isArray(source)) {
    for (const item of source) {
      if (!item || typeof item !== "object") continue;
      const entry = item as Record<string, unknown>;
      const id = typeof entry.id === "string" ? entry.id.trim().toLowerCase() : "";
      if (!id) continue;
      const buckets = normalizeBucketsArray(entry.buckets ?? entry.history ?? entry.hours);
      if (buckets) out.set(id, buckets);
    }
    return out;
  }

  if (source && typeof source === "object") {
    for (const [rawId, val] of Object.entries(source as Record<string, unknown>)) {
      const id = rawId.trim().toLowerCase();
      if (!id) continue;
      const buckets = Array.isArray(val)
        ? normalizeBucketsArray(val)
        : val && typeof val === "object"
          ? normalizeBucketsArray(
              (val as Record<string, unknown>).buckets ??
                (val as Record<string, unknown>).history ??
                (val as Record<string, unknown>).hours,
            )
          : undefined;
      if (buckets) out.set(id, buckets);
    }
  }
  return out;
}

function filterOfficialNodes(nodes: readonly WebRelayV2Node[] | undefined): WebRelayV2Node[] {
  return (nodes ?? []).filter((node) => node.tier === undefined || node.tier === "official");
}

function resolveNodeStatus(node: WebRelayV2Node): WebRelayV2NodeStatus {
  if (node.status) return node.status;
  if (node.healthy === false) return "unavailable";
  if (node.accepting === false) return "busy";
  return "healthy";
}

function resolveDisplayNodeStatus(
  node: WebRelayV2Node,
  isConnectedActive: boolean,
): WebRelayV2NodeStatus {
  const resolved = resolveNodeStatus(node);
  if (isConnectedActive && resolved === "unavailable") return "healthy";
  return resolved;
}

export function OfficialRelayNodesPanel({
  relay,
  state,
  current,
  blocked,
  busy,
  onRefresh,
  onProbeNodes,
  t,
}: {
  relay: NonNullable<WebAccessState["relay"]>;
  state: RelayState;
  current: boolean;
  blocked: boolean;
  busy: boolean;
  onRefresh(): void;
  onProbeNodes?: ((options?: { force?: boolean }) => Promise<WebRelayV2Node[] | void>) | undefined;
  t: PropsLocale<"codexhostImport">["t"];
}): ReactNode {
  const adapter = useConnectDevicesAdapter();
  const propOfficialNodes = filterOfficialNodes(relay.v2Nodes);
  void blocked;
  const [cachedSnapshot, setCachedSnapshot] = useState<
    { readonly seq: number; readonly nodes: WebRelayV2Node[] } | undefined
  >(() => {
    const swr = getCachedOfficialRelayNodes(adapter.host);
    return swr ? { seq: 1, nodes: [...swr.nodes] } : undefined;
  });
  const [autoProbing, setAutoProbing] = useState(false);
  const [probingNodes, setProbingNodes] = useState(false);
  const [healthHistory, setHealthHistory] = useState<
    ReadonlyMap<string, readonly HealthHistoryBucket[]>
  >(() => getFreshCachedHealthHistory() ?? new Map());
  const autoProbedRef = useRef(false);
  const mountedRef = useRef(true);
  const onProbeNodesRef = useRef(onProbeNodes);
  const onRefreshRef = useRef(onRefresh);
  const snapshotSeqRef = useRef(relay.v2Nodes !== undefined ? 1 : 0);
  const lastPropNodesRef = useRef<readonly WebRelayV2Node[] | undefined>(relay.v2Nodes);
  const lastPropSeqRef = useRef(relay.v2Nodes !== undefined ? 1 : 0);

  if (relay.v2Nodes !== undefined) {
    if (lastPropSeqRef.current === 0 || relay.v2Nodes !== lastPropNodesRef.current) {
      snapshotSeqRef.current += 1;
      lastPropSeqRef.current = snapshotSeqRef.current;
      lastPropNodesRef.current = relay.v2Nodes;
    }
  } else if (lastPropNodesRef.current !== undefined) {
    lastPropNodesRef.current = undefined;
  }

  useEffect(() => {
    onProbeNodesRef.current = onProbeNodes;
    onRefreshRef.current = onRefresh;
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const propMissingRtt = propOfficialNodes.some(
    (node) => resolveNodeStatus(node) !== "unavailable" && node.rttMs === undefined,
  );
  const cachedNodes =
    cachedSnapshot !== undefined && cachedSnapshot.nodes.length > 0
      ? cachedSnapshot.nodes
      : undefined;
  const cachedIsNewer = cachedNodes !== undefined && cachedSnapshot!.seq > lastPropSeqRef.current;
  const officialNodes =
    propOfficialNodes.length > 0 && (!propMissingRtt || cachedNodes === undefined) && !cachedIsNewer
      ? propOfficialNodes
      : (cachedNodes ?? propOfficialNodes);
  const showCluster = officialNodes.length >= 2;
  const swrEntry = getCachedOfficialRelayNodes(adapter.host);
  const cachedHasFreshRtt =
    swrEntry !== undefined &&
    !swrEntry.stale &&
    swrEntry.nodes.length > 0 &&
    !swrEntry.nodes.some(
      (node) => resolveNodeStatus(node) !== "unavailable" && node.rttMs === undefined,
    );
  const needsInitialProbe =
    (propOfficialNodes.length === 0 || propMissingRtt) && !cachedHasFreshRtt;

  // Cache only multi-node prop snapshots here so a single-node catalog never suppresses the
  // initial directory probe; real probe results are cached below regardless of node count.
  useEffect(() => {
    if (propOfficialNodes.length >= 2 && !propMissingRtt) {
      setCachedOfficialRelayNodes(adapter.host, propOfficialNodes);
    }
  }, [adapter.host, propOfficialNodes, propMissingRtt]);

  useEffect(() => {
    if (!needsInitialProbe || autoProbedRef.current) {
      return;
    }
    const probeCallback = onProbeNodesRef.current;
    const probeRunner = probeCallback
      ? () => probeCallback()
      : adapter.accessToken.probeRelayNodes
        ? () =>
            adapter.accessToken.probeRelayNodes!().then((nodes) => {
              onRefreshRef.current();
              return nodes;
            })
        : undefined;
    if (!probeRunner) return;

    autoProbedRef.current = true;
    const probeSeq = (snapshotSeqRef.current += 1);
    let cancelled = false;
    setAutoProbing(true);

    void Promise.resolve(probeRunner())
      .then((result) => {
        if (cancelled || !mountedRef.current) return;
        if (Array.isArray(result)) {
          const nextNodes = filterOfficialNodes(result);
          if (nextNodes.length > 0) setCachedOfficialRelayNodes(adapter.host, nextNodes);
          setCachedSnapshot((prev) =>
            prev !== undefined && prev.seq > probeSeq ? prev : { seq: probeSeq, nodes: nextNodes },
          );
        }
      })
      .catch(() => {
        // Silently hide node showcase when directory probe fails.
      })
      .finally(() => {
        if (mountedRef.current) {
          setAutoProbing(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [adapter, needsInitialProbe]);

  // Fetch optional 24-bucket health history silently when multi-node cards are displayed
  // (deduplicated and cached for 5 minutes to avoid redundant requests across settings visits).
  useEffect(() => {
    if (!showCluster) return;
    const cached = getFreshCachedHealthHistory();
    if (cached) {
      setHealthHistory(cached);
      return;
    }
    let cancelled = false;
    void fetchOfficialHealthHistory().then((parsed) => {
      if (!cancelled && mountedRef.current && parsed) {
        setHealthHistory(parsed);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [showCluster]);

  const activeNode =
    current && state.status === "connected"
      ? officialNodes.find(
          (node) =>
            (state.nodeId !== undefined && node.id === state.nodeId) ||
            (state.relayUrl !== undefined && node.url === state.relayUrl),
        )
      : undefined;

  const handleRetestNodes = (): void => {
    if (probingNodes || autoProbing || busy) return;
    setProbingNodes(true);
    const probeSeq = (snapshotSeqRef.current += 1);
    const runProbe = onProbeNodes
      ? onProbeNodes({ force: true })
      : adapter.accessToken.probeRelayNodes
        ? adapter.accessToken.probeRelayNodes({ force: true }).then((nodes) => {
            onRefresh();
            return nodes;
          })
        : Promise.resolve(onRefresh());
    void Promise.resolve(runProbe)
      .then((result) => {
        if (!mountedRef.current) return;
        if (Array.isArray(result)) {
          const nextNodes = filterOfficialNodes(result);
          if (nextNodes.length > 0) setCachedOfficialRelayNodes(adapter.host, nextNodes);
          setCachedSnapshot((prev) =>
            prev !== undefined && prev.seq > probeSeq ? prev : { seq: probeSeq, nodes: nextNodes },
          );
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (mountedRef.current) {
          setProbingNodes(false);
        }
      });
  };

  if (autoProbing && officialNodes.length === 0) {
    return (
      <div
        className={css.root}
        data-relay-v2-nodes=""
        data-relay-v2-nodes-skeleton=""
        aria-busy="true"
      >
        <div className={css.header}>
          <div className={css.headerTitle}>
            <UiIcon icon={Globe02Icon} size={13} className={css.headerIcon} />
            <span className={css.headerLabel}>{t("connectDevices.relay.v2NodesTitle")}</span>
          </div>
          <Skeleton width={70} height={22} radius="var(--dsw-radius-sm)" />
        </div>
        <div className={css.grid} aria-hidden="true">
          {Array.from({ length: SKELETON_CARD_COUNT }, (_, idx) => (
            <div key={idx} className={css.card}>
              <div className={css.cardTop}>
                <Skeleton width="54%" height={14} radius="var(--dsw-radius-xs)" />
                <Skeleton width={46} height={18} radius="var(--dsw-radius-pill)" />
              </div>
              <div className={css.cardBottom}>
                <Skeleton width={44} height={12} radius="var(--dsw-radius-xs)" />
                <Skeleton width={60} height={10} radius="var(--dsw-radius-pill)" />
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (!showCluster) return null;

  return (
    <div className={css.root} data-relay-v2-nodes="">
      <div className={css.header} title={t("connectDevices.relay.v2NodesAutoNote")}>
        <div className={css.headerTitle}>
          <UiIcon icon={Globe02Icon} size={13} className={css.headerIcon} />
          <span className={css.headerLabel}>{t("connectDevices.relay.v2NodesTitle")}</span>
          <span className={css.countPill}>
            {t("connectDevices.relay.v2NodesCount", { count: officialNodes.length })}
          </span>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={css.retestBtn}
          disabled={busy || probingNodes || autoProbing}
          aria-busy={probingNodes || autoProbing}
          data-relay-v2-retest=""
          onClick={handleRetestNodes}
        >
          <UiIcon
            icon={RefreshIcon}
            size={12}
            className={probingNodes || autoProbing ? css.spin : undefined}
          />
          <span>{t("connectDevices.relay.v2NodesRetest")}</span>
        </Button>
      </div>
      <div
        className={css.grid}
        role="list"
        aria-label={t("connectDevices.relay.v2NodesAutoNote")}
        data-relay-v2-nodes-grid=""
      >
        {officialNodes.map((node) => {
          const isCurrentNode = activeNode?.id === node.id;
          const nodeStatus = resolveDisplayNodeStatus(node, isCurrentNode);
          const isAtCapacity = nodeStatus === "unavailable";
          const badgeTone: NodeBadgeTone = isCurrentNode
            ? "active"
            : nodeStatus === "healthy"
              ? "healthy"
              : nodeStatus === "busy"
                ? "busy"
                : "capacity";
          const badgeLabel = isCurrentNode
            ? t("connectDevices.relay.v2NodeCurrent")
            : nodeStatus === "healthy"
              ? t("connectDevices.relay.v2NodeStatusHealthy")
              : nodeStatus === "busy"
                ? t("connectDevices.relay.v2NodeStatusBusy")
                : t("connectDevices.relay.v2NodeStatusUnavailable");
          const buckets = healthHistory.get(node.id.toLowerCase());
          const rttLabel =
            node.rttMs !== undefined
              ? t("connectDevices.relay.v2NodeRtt", { ms: Math.round(node.rttMs) })
              : "—";

          return (
            <div
              key={node.id}
              role="listitem"
              className={css.card}
              data-relay-v2-node-row={node.id}
              data-current={isCurrentNode ? "true" : undefined}
              data-node-status={nodeStatus}
            >
              <div className={css.cardTop}>
                <span className={css.regionName} title={node.label ?? node.region ?? node.id}>
                  {node.label ?? node.region ?? node.id}
                </span>
                <span className={css.badge} data-badge-tone={badgeTone}>
                  <span
                    className={badgeTone === "active" ? `${css.dot} ${css.dotPulse}` : css.dot}
                    aria-hidden="true"
                  />
                  <span>{badgeLabel}</span>
                </span>
              </div>
              <div className={css.cardBottom}>
                <span className={css.rtt} data-muted={isAtCapacity || node.rttMs === undefined}>
                  {rttLabel}
                </span>
                {buckets !== undefined && (
                  <span
                    className={css.historyBar}
                    data-relay-v2-health-bar={node.id}
                    role="img"
                    aria-label={t("connectDevices.relay.v2NodeHistory24h")}
                  >
                    {buckets.map((bucket, idx) => (
                      <span key={idx} className={css.historySegment} data-bucket={bucket} />
                    ))}
                  </span>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
