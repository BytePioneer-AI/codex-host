import { useEffect, useId, useState, type ReactNode } from "react";
import {
  ArrowRight01Icon,
  CheckmarkCircle02Icon,
  Copy01Icon,
  FlashIcon,
  Key01Icon,
  LinkSquare02Icon,
  RefreshIcon,
  ShutDownIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import {
  Button,
  DisclosureRow,
  Tag,
  settingsControlStyles,
  UiIcon,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import {
  webRelayHostSchema,
  webRelayNameSchema,
  webRelayPinSchema,
  webRelayUrlSchema,
  type WebAccessState,
  type WebRelayKind,
  type WebRelayProtocol,
  type WebRelayV2Node,
  type WebRelayV2NodeStatus,
} from "@codexhost/shared-contracts";
import { useConnectDevicesAdapter } from "./connect-devices-host-adapter.ts";
import { isIpLiteralUrl, parseRelayV2Input, type WebRelaySetSettings } from "./relay-v2-link.ts";
import css from "./ConnectDevicesSection.module.css";

const SELF_HOSTED_V2_INSTALL_CMD = "curl -fsSL https://app.chost.dev/install.sh | sudo bash";
const SELF_HOSTED_DOCS_URL =
  "https://github.com/BytePioneer-AI/codex-host/blob/main/docs/product/self-hosted-relay.md";
const OFFICIAL_RELAY_HEALTH_HISTORY_URL = "https://ext-stats.chost.dev/v1/relay/health.json";
const HEALTH_HISTORY_TIMEOUT_MS = 3_000;
const HEALTH_HISTORY_BUCKETS = 24;

type RelayState = NonNullable<WebAccessState["relay"]>["state"];
type HealthHistoryBucket = "ok" | "degraded" | "down" | "unknown";

const CORE_SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseCoreSemVer(raw: string | undefined): readonly [number, number, number] | null {
  if (typeof raw !== "string") return null;
  const match = CORE_SEMVER_RE.exec(raw.trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return null;
  }
  return [major, minor, patch] as const;
}

/**
 * Returns formatted versions only when a connected self-hosted Relay v2 server is strictly
 * behind the local codexhost major/minor version (e.g. `0.53.0 < 0.60.0`). Patch-only diffs,
 * unknown versions, or non-semver strings return `null` to avoid noisy upgrade prompts.
 */
export function isSelfHostedRelayOutdated(
  serverVersion: string | undefined,
  localAppVersion: string | undefined,
): { readonly serverVersion: string; readonly targetVersion: string } | null {
  const server = parseCoreSemVer(serverVersion);
  const local = parseCoreSemVer(localAppVersion);
  if (server === null || local === null) return null;
  if (local[0] === 0 && local[1] === 0 && local[2] === 0) return null;
  const behindMajorMinor = server[0] < local[0] || (server[0] === local[0] && server[1] < local[1]);
  if (!behindMajorMinor) return null;
  return {
    serverVersion: `${String(server[0])}.${String(server[1])}.${String(server[2])}`,
    targetVersion: `${String(local[0])}.${String(local[1])}.${String(local[2])}`,
  };
}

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

function resolveNodeStatus(node: WebRelayV2Node): WebRelayV2NodeStatus {
  if (node.status) return node.status;
  if (node.healthy === false) return "unavailable";
  if (node.accepting === false) return "busy";
  return "healthy";
}

/**
 * Registration and (in v1) the first certificate are one "preparing" step for users; certificates
 * are an implementation detail that surfaces only when a failure needs their attention.
 */
export function relayPreparing(state: RelayState): boolean {
  return (
    state.status === "connecting" ||
    (state.status === "missing-certificate" && state.certificate.failure === undefined)
  );
}

function relayConnectingMessage(
  state: Extract<RelayState, { status: "connecting" }>,
  t: PropsLocale<"codexhostImport">["t"],
): string {
  if (state.reason === "full") return t("connectDevices.relay.full");
  if (state.reason === "draining") return t("connectDevices.relay.draining");
  if (state.reason === "quota-draining") return t("connectDevices.relay.quotaDraining");
  switch (state.errorCode) {
    case "timeout":
      return t("connectDevices.relay.connectionFailed.timeout");
    case "refused":
      return t("connectDevices.relay.connectionFailed.refused");
    case "dns":
      return t("connectDevices.relay.connectionFailed.dns");
    case "tls-pin":
      return t("connectDevices.relay.connectionFailed.tlsPin");
    case "tls-cert":
      return t("connectDevices.relay.connectionFailed.tlsCert");
    case "http-status":
      return state.httpStatus !== undefined
        ? t("connectDevices.relay.connectionFailed.httpStatus", {
            status: String(state.httpStatus),
          })
        : t("connectDevices.relay.connectionFailed.httpStatusGeneric");
    default:
      return t("connectDevices.relay.connectionFailed");
  }
}

/** The relay's part of the connection card: protocol mode, settings before enabling, and live state. */
export function RelayControl({
  kind,
  relay,
  protocol,
  busy,
  onChange,
  onRefresh,
  onProbeNodes,
  onOpenV2Migration,
  v2MigrationPeerHint,
  children,
  t,
}: {
  kind: WebRelayKind;
  relay: NonNullable<WebAccessState["relay"]>;
  protocol: WebRelayProtocol;
  busy: boolean;
  onChange(enabled: boolean, settings?: WebRelaySetSettings): void;
  onRefresh(): void;
  onProbeNodes?: (() => Promise<void>) | undefined;
  onOpenV2Migration?: (() => void) | undefined;
  v2MigrationPeerHint?: string | undefined;
  children?: ReactNode;
  t: PropsLocale<"codexhostImport">["t"];
}): ReactNode {
  const adapter = useConnectDevicesAdapter();
  const current = kind === relay.kind;
  const state: RelayState = current ? relay.state : { status: "off" };
  const official = kind === "official";
  const isV2 = protocol === "v2";
  const showInvite = !isV2 && official && state.status === "off" && state.reason === "invite";
  const hostname = official ? relay.officialHostname : relay.customHostname;
  const quotaUntil = current ? relay.quotaUntil : undefined;
  const blocked = relay.enabled && !current;

  // Relay v1 self-hosted & official fields
  const savedDomain = relay.customHost?.startsWith("relay.")
    ? relay.customHost.slice(6)
    : (hostname?.split(".").slice(1).join(".") ?? "");
  const [domain, setDomain] = useState(savedDomain);
  // Preserve an existing nonstandard control endpoint until the user edits its domain.
  const host =
    domain === savedDomain && relay.customHost ? relay.customHost : domain ? `relay.${domain}` : "";
  const hostChanged = host !== (relay.customHost ?? "");
  const validHost = webRelayHostSchema.safeParse(host).success;
  const invalidHost =
    domain !== "" && (!webRelayHostSchema.safeParse(domain).success || (!validHost && hostChanged));
  const hostHint = useId();
  const [name, setName] = useState(official ? "" : (hostname?.split(".")[0] ?? ""));
  const [invite, setInvite] = useState("");
  const nameHint = useId();
  const invalidName =
    name !== "" &&
    (official
      ? !/^[a-z0-9]{4,20}$/.test(name)
      : !webRelayNameSchema.safeParse(name).success ||
        `${name}.${domain}` === host ||
        (domain !== "" && !webRelayHostSchema.safeParse(`${name}.${domain}`).success));

  // Relay v2 self-hosted fields
  const [v2UrlInput, setV2UrlInput] = useState(relay.v2CustomUrl ?? "");
  const [v2AccessKey, setV2AccessKey] = useState("");
  const [v2Pin, setV2Pin] = useState(relay.v2CustomPin ?? "");
  const [v2ParsedFromLink, setV2ParsedFromLink] = useState(false);
  const [v2ManualOpen, setV2ManualOpen] = useState(
    () => state.status === "off" && state.reason === "unauthorized",
  );
  const [installCmdCopied, setInstallCmdCopied] = useState<"idle" | "copied" | "failed">("idle");
  const [upgradeCmdCopied, setUpgradeCmdCopied] = useState<"idle" | "copied" | "failed">("idle");
  const v2UrlInputId = useId();
  const v2UrlHint = useId();
  const v2PinHint = useId();

  // Official Relay v2 two-layer read-only multi-node panel
  const officialNodes = (relay.v2Nodes ?? []).filter(
    (node) => node.tier === undefined || node.tier === "official",
  );
  const showOfficialMultiNodeStatus = official && isV2 && officialNodes.length >= 2;
  const [nodesOpen, setNodesOpen] = useState(false);
  const [probingNodes, setProbingNodes] = useState(false);
  const [healthHistory, setHealthHistory] = useState<
    ReadonlyMap<string, readonly HealthHistoryBucket[]>
  >(() => new Map());
  const nodesPanelId = useId();

  // Fetch optional 24-bucket health history on-demand ONLY when Layer 2 is expanded.
  useEffect(() => {
    if (!nodesOpen || !showOfficialMultiNodeStatus) return;
    if (typeof fetch !== "function") return;
    let cancelled = false;
    const controller = typeof AbortController === "function" ? new AbortController() : undefined;
    const timer = setTimeout(() => controller?.abort(), HEALTH_HISTORY_TIMEOUT_MS);

    void fetch(OFFICIAL_RELAY_HEALTH_HISTORY_URL, {
      cache: "no-store",
      headers: { accept: "application/json" },
      ...(controller ? { signal: controller.signal } : {}),
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((json: unknown) => {
        if (cancelled || !json) return;
        const parsed = parseRelayHealthHistory(json);
        if (parsed.size > 0) setHealthHistory(parsed);
      })
      .catch(() => {
        // Silently hide history column when unavailable.
      })
      .finally(() => {
        clearTimeout(timer);
      });

    return () => {
      cancelled = true;
      clearTimeout(timer);
      controller?.abort();
    };
  }, [nodesOpen, showOfficialMultiNodeStatus]);

  const activeNode =
    current && state.status === "connected"
      ? officialNodes.find(
          (node) =>
            (state.nodeId !== undefined && node.id === state.nodeId) ||
            (state.relayUrl !== undefined && node.url === state.relayUrl),
        )
      : undefined;
  const resolveDisplayNodeStatus = (
    node: WebRelayV2Node,
    isConnectedActive: boolean,
  ): WebRelayV2NodeStatus => {
    const resolved = resolveNodeStatus(node);
    if (isConnectedActive && resolved === "unavailable") return "healthy";
    return resolved;
  };
  const activeRegionLabel =
    activeNode?.label ??
    activeNode?.region ??
    (current && state.status === "connected" ? (state.nodeLabel ?? state.nodeId) : undefined);
  const activeRttMs = activeNode?.rttMs !== undefined ? Math.round(activeNode.rttMs) : undefined;
  const summaryDotStatus: WebRelayV2NodeStatus = activeNode
    ? resolveDisplayNodeStatus(activeNode, true)
    : current && state.status === "connected"
      ? "healthy"
      : officialNodes.some((node) => resolveNodeStatus(node) === "healthy")
        ? "healthy"
        : officialNodes.some((node) => resolveNodeStatus(node) === "busy")
          ? "busy"
          : "unavailable";
  const summaryText =
    activeRegionLabel !== undefined && activeRttMs !== undefined
      ? t("connectDevices.relay.v2NodesSummaryWithRtt", {
          region: activeRegionLabel,
          ms: activeRttMs,
          count: officialNodes.length,
        })
      : activeRegionLabel !== undefined
        ? t("connectDevices.relay.v2NodesSummaryRegion", {
            region: activeRegionLabel,
            count: officialNodes.length,
          })
        : t("connectDevices.relay.v2NodesSummaryCount", {
            count: officialNodes.length,
          });
  const anyNodeHasHistory = officialNodes.some((node) => healthHistory.has(node.id.toLowerCase()));

  const handleRetestNodes = (): void => {
    if (probingNodes || busy) return;
    setProbingNodes(true);
    const runProbe = onProbeNodes
      ? onProbeNodes()
      : adapter.accessToken.probeRelayNodes
        ? adapter.accessToken.probeRelayNodes().then(() => {
            onRefresh();
          })
        : Promise.resolve(onRefresh());
    void Promise.resolve(runProbe)
      .catch(() => undefined)
      .finally(() => setProbingNodes(false));
  };

  useEffect(() => {
    if (installCmdCopied === "idle") return;
    const timer = setTimeout(() => setInstallCmdCopied("idle"), 2_000);
    return () => clearTimeout(timer);
  }, [installCmdCopied]);

  useEffect(() => {
    if (upgradeCmdCopied === "idle") return;
    const timer = setTimeout(() => setUpgradeCmdCopied("idle"), 2_000);
    return () => clearTimeout(timer);
  }, [upgradeCmdCopied]);

  const trimmedV2Url = v2UrlInput.trim();
  const parsedV2 = parseRelayV2Input(trimmedV2Url);
  const validV2Url =
    trimmedV2Url !== "" && (parsedV2 !== null || webRelayUrlSchema.safeParse(trimmedV2Url).success);
  const invalidV2Url = trimmedV2Url !== "" && !validV2Url;
  const trimmedV2Pin = v2Pin.trim();
  const invalidV2Pin = trimmedV2Pin !== "" && !webRelayPinSchema.safeParse(trimmedV2Pin).success;
  const showV2PinField =
    trimmedV2Pin !== "" ||
    relay.v2CustomPin !== undefined ||
    isIpLiteralUrl(parsedV2?.relayUrl ?? trimmedV2Url);
  const v2ManualExpanded =
    v2ManualOpen || invalidV2Pin || (state.status === "off" && state.reason === "unauthorized");
  const showOfficialV2OffSummary =
    isV2 &&
    official &&
    state.status === "off" &&
    state.reason === undefined &&
    quotaUntil === undefined;
  const showStatusLine =
    !isV2 || state.status !== "off" || state.reason !== undefined || quotaUntil !== undefined;

  const failure = "certificate" in state ? state.certificate?.failure : undefined;
  // Renewal runs while the current certificate still works, so only a pause needs the user.
  const paused = !isV2 && failure?.paused === true;
  const usable = state.status === "connected" && !paused && quotaUntil === undefined;
  const selfHostedUpgradeHint =
    !official && isV2 && current && state.status === "connected"
      ? isSelfHostedRelayOutdated(relay.v2CustomServerVersion, relay.appVersion)
      : null;

  const message =
    quotaUntil !== undefined
      ? t("connectDevices.relay.quota")
      : state.status === "off" && state.reason !== undefined
        ? t(`connectDevices.relay.${state.reason}`)
        : state.status === "connecting" && state.reason !== undefined
          ? relayConnectingMessage(state, t)
          : usable
            ? t(isV2 ? "connectDevices.relay.v2Hint" : "connectDevices.relay.hint")
            : state.status === "stopped"
              ? t(`connectDevices.relay.${state.reason}`)
              : paused
                ? t("connectDevices.relay.paused")
                : state.status === "off"
                  ? t(
                      isV2
                        ? official
                          ? "connectDevices.relay.v2Off"
                          : "connectDevices.selfRelay.v2Off"
                        : official
                          ? "connectDevices.relay.off"
                          : "connectDevices.selfRelay.off",
                    )
                  : relayPreparing(state)
                    ? t(
                        isV2
                          ? "connectDevices.relay.v2Connecting"
                          : "connectDevices.relay.preparing",
                      )
                    : t("connectDevices.relay.unavailable", {
                        date: new Date(failure?.retryAt ?? "").toLocaleString(),
                      });

  const activeAddressLabel = official
    ? undefined
    : isV2
      ? current && relay.enabled
        ? ((relay.state.status === "connected" ? relay.state.relayUrl : undefined) ??
          relay.v2CustomUrl)
        : undefined
      : current && relay.enabled
        ? relay.customHost
        : undefined;

  const handleV2UrlChange = (raw: string): void => {
    const parsed = parseRelayV2Input(raw);
    if (parsed?.parsedFromFragment) {
      setV2UrlInput(parsed.relayUrl);
      if (parsed.accessKey !== undefined) setV2AccessKey(parsed.accessKey);
      if (parsed.pin !== undefined) setV2Pin(parsed.pin);
      setV2ParsedFromLink(true);
      return;
    }
    setV2UrlInput(raw);
    if (v2ParsedFromLink) setV2ParsedFromLink(false);
  };

  const officialMultiNodeSection = showOfficialMultiNodeStatus ? (
    <div className={css.stackSm} data-relay-v2-nodes="">
      <button
        type="button"
        className={css.v2NodesSummaryBtn}
        aria-expanded={nodesOpen}
        aria-controls={nodesPanelId}
        data-relay-v2-nodes-summary=""
        onClick={() => setNodesOpen((open) => !open)}
      >
        <span
          className={css.v2NodeStatusDot}
          data-node-status={summaryDotStatus}
          aria-hidden="true"
        />
        <span className={css.v2NodesSummaryText}>{summaryText}</span>
        <UiIcon
          icon={ArrowRight01Icon}
          size={14}
          className={nodesOpen ? css.v2NodeChevronOpen : css.v2NodeChevron}
        />
      </button>
      {nodesOpen && (
        <div id={nodesPanelId} className={css.subpanel} data-relay-v2-nodes-panel="">
          <ul className={css.subpanelList}>
            {officialNodes.map((node) => {
              const isCurrentNode = activeNode?.id === node.id;
              const nodeStatus = resolveDisplayNodeStatus(node, isCurrentNode);
              const buckets = healthHistory.get(node.id.toLowerCase());
              const statusLabel =
                nodeStatus === "healthy"
                  ? t("connectDevices.relay.v2NodeStatusHealthy")
                  : nodeStatus === "busy"
                    ? t("connectDevices.relay.v2NodeStatusBusy")
                    : t("connectDevices.relay.v2NodeStatusUnavailable");
              return (
                <li
                  key={node.id}
                  className={css.v2NodeListItem}
                  data-relay-v2-node-row={node.id}
                  data-current={isCurrentNode ? "true" : undefined}
                >
                  <div className={css.rowFlex}>
                    <span
                      className={css.v2NodeStatusDot}
                      data-node-status={nodeStatus}
                      aria-hidden="true"
                    />
                    <span className={css.itemName}>{node.label ?? node.region ?? node.id}</span>
                    {isCurrentNode && (
                      <Tag tone="success">{t("connectDevices.relay.v2NodeCurrent")}</Tag>
                    )}
                    <span className={css.v2NodeStatusText} data-node-status={nodeStatus}>
                      {statusLabel}
                    </span>
                  </div>
                  <div className={css.v2NodeMetrics}>
                    {anyNodeHasHistory && buckets !== undefined && (
                      <span
                        className={css.v2NodeHistoryBar}
                        data-relay-v2-health-bar={node.id}
                        role="img"
                        aria-label={t("connectDevices.relay.v2NodeHistory24h")}
                      >
                        {buckets.map((bucket, idx) => (
                          <span
                            key={idx}
                            className={css.v2NodeHistorySegment}
                            data-bucket={bucket}
                          />
                        ))}
                      </span>
                    )}
                    <span className={css.v2NodeRtt}>
                      {node.rttMs !== undefined && nodeStatus !== "unavailable"
                        ? t("connectDevices.relay.v2NodeRtt", { ms: Math.round(node.rttMs) })
                        : "—"}
                    </span>
                  </div>
                </li>
              );
            })}
          </ul>
          <div className={css.v2NodesFooter} data-relay-v2-nodes-footer="">
            <span className={css.meta}>{t("connectDevices.relay.v2NodesAutoNote")}</span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy || probingNodes}
              aria-busy={probingNodes}
              data-relay-v2-retest=""
              onClick={handleRetestNodes}
            >
              <UiIcon
                icon={RefreshIcon}
                size={12}
                className={probingNodes ? css.spin : undefined}
              />
              <span>{t("connectDevices.relay.v2NodesRetest")}</span>
            </Button>
          </div>
        </div>
      )}
    </div>
  ) : null;

  return (
    <div className={css.stackSm} data-relay-status={state.status} data-relay-protocol={protocol}>
      <div className={css.stackSm}>
        {activeAddressLabel && (
          <p className={css.meta}>
            {t("connectDevices.selfRelay.address", { host: activeAddressLabel })}
          </p>
        )}
        {blocked && <p className={css.notice}>{t("connectDevices.relay.closeFirst")}</p>}
        {showOfficialV2OffSummary && (
          <p className={css.notice}>{t("connectDevices.relay.v2Off")}</p>
        )}
        {showStatusLine && (
          <p className={usable ? css.ready : css.notice} role="status">
            {usable && <UiIcon icon={CheckmarkCircle02Icon} size={15} />}
            <span>{message}</span>
          </p>
        )}
        {selfHostedUpgradeHint !== null && (
          <div className={css.v2SelfUpgradeNotice} data-self-relay-v2-upgrade-hint="">
            <p className={`${css.meta} ${css.tabular}`}>
              {t("connectDevices.selfRelay.v2OutdatedHint", {
                current: selfHostedUpgradeHint.serverVersion,
                target: selfHostedUpgradeHint.targetVersion,
              })}
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              data-self-relay-v2-upgrade-copy=""
              onClick={() => {
                void adapter.copyText(SELF_HOSTED_V2_INSTALL_CMD).then(
                  () => setUpgradeCmdCopied("copied"),
                  () => setUpgradeCmdCopied("failed"),
                );
              }}
            >
              <span
                key={upgradeCmdCopied === "copied" ? "check" : "copy"}
                className={css.copyIconPop}
                aria-hidden="true"
              >
                {upgradeCmdCopied === "copied" ? (
                  <UiIcon icon={Tick02Icon} size={13} />
                ) : (
                  <UiIcon icon={Copy01Icon} size={13} />
                )}
              </span>
              <span>
                {t(
                  upgradeCmdCopied === "copied"
                    ? "connectDevices.copied"
                    : upgradeCmdCopied === "failed"
                      ? "connectDevices.copyFailed"
                      : "connectDevices.selfRelay.v2CopyUpgradeCmd",
                )}
              </span>
            </Button>
          </div>
        )}
        {quotaUntil !== undefined && (
          <p className={css.meta}>
            {t("connectDevices.relay.quotaUntil", { date: new Date(quotaUntil).toLocaleString() })}
          </p>
        )}
        {paused && (
          <p className={css.meta}>{failure?.detail ?? t("connectDevices.relay.unreachable")}</p>
        )}
        {officialMultiNodeSection}
        {state.status === "off" ? (
          <form
            className={css.stackSm}
            onSubmit={(event) => {
              event.preventDefault();
              if (isV2) {
                if (official) {
                  onChange(true, {
                    kind: "official",
                    protocol: "v2",
                  });
                  return;
                }
                const resolvedUrl = parsedV2?.relayUrl ?? trimmedV2Url;
                const resolvedKey = v2AccessKey.trim() || parsedV2?.accessKey;
                const resolvedPin = trimmedV2Pin || parsedV2?.pin;
                onChange(true, {
                  kind: "self-hosted",
                  protocol: "v2",
                  relayUrl: resolvedUrl,
                  ...(resolvedKey ? { accessKey: resolvedKey } : {}),
                  ...(resolvedPin ? { pin: resolvedPin } : {}),
                });
                return;
              }
              onChange(true, {
                kind,
                protocol: "v1",
                ...(official && hostname === undefined ? { name, invite } : {}),
                ...(!official ? { name, ...(hostChanged ? { host } : {}) } : {}),
              });
            }}
          >
            {isV2 && !official && (
              <div className={css.stack} data-self-relay-v2-setup="">
                <div className={css.stackSm}>
                  <div className={css.rowInline}>
                    <span className={css.v2StepBadge} aria-hidden="true">
                      1
                    </span>
                    <span className={css.itemName}>
                      {t("connectDevices.selfRelay.v2Step1Title")}
                    </span>
                  </div>
                  <div className={css.v2CmdBox}>
                    <code className={css.v2CmdCode} data-self-relay-install-cmd="">
                      {SELF_HOSTED_V2_INSTALL_CMD}
                    </code>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={busy}
                      onClick={() => {
                        void adapter.copyText(SELF_HOSTED_V2_INSTALL_CMD).then(
                          () => setInstallCmdCopied("copied"),
                          () => setInstallCmdCopied("failed"),
                        );
                      }}
                    >
                      <span
                        key={installCmdCopied === "copied" ? "check" : "copy"}
                        className={css.copyIconPop}
                        aria-hidden="true"
                      >
                        {installCmdCopied === "copied" ? (
                          <UiIcon icon={Tick02Icon} size={13} />
                        ) : (
                          <UiIcon icon={Copy01Icon} size={13} />
                        )}
                      </span>
                      <span>
                        {t(
                          installCmdCopied === "copied"
                            ? "connectDevices.copied"
                            : installCmdCopied === "failed"
                              ? "connectDevices.copyFailed"
                              : "connectDevices.selfRelay.v2CopyCmd",
                        )}
                      </span>
                    </Button>
                  </div>
                  <p className={css.meta}>
                    {t("connectDevices.selfRelay.v2Step1Hint")}{" "}
                    <a
                      className={css.link}
                      href={SELF_HOSTED_DOCS_URL}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {t("connectDevices.selfRelay.docs")}
                    </a>
                  </p>
                </div>

                <div className={css.stackSm}>
                  <label className={css.rowInline} htmlFor={v2UrlInputId}>
                    <span className={css.v2StepBadge} aria-hidden="true">
                      2
                    </span>
                    <span className={css.itemName}>
                      {t("connectDevices.selfRelay.v2Step2Title")}
                    </span>
                  </label>
                  <div className={css.actions}>
                    <input
                      id={v2UrlInputId}
                      className={`${settingsControlStyles.input} ${css.addressInput}`}
                      value={v2UrlInput}
                      placeholder="https://...#accessKey=chrv2_..."
                      onChange={(event) => handleV2UrlChange(event.target.value)}
                      aria-invalid={invalidV2Url}
                      aria-describedby={invalidV2Url ? v2UrlHint : undefined}
                      autoCapitalize="none"
                      spellCheck={false}
                      disabled={busy || blocked}
                    />
                    <Button
                      type="submit"
                      variant="tinted"
                      className={settingsControlStyles.tintedAction}
                      disabled={busy || blocked || !validV2Url || invalidV2Pin}
                      aria-busy={busy}
                    >
                      {t(
                        busy
                          ? "connectDevices.preparing"
                          : official
                            ? "connectDevices.relay.enableOfficial"
                            : "connectDevices.relay.enable",
                      )}
                    </Button>
                  </div>
                  {v2ParsedFromLink && !invalidV2Url && (
                    <p className={css.ready}>
                      <UiIcon icon={CheckmarkCircle02Icon} size={15} />
                      <span>{t("connectDevices.selfRelay.v2LinkParsed")}</span>
                    </p>
                  )}
                  {invalidV2Url && (
                    <p id={v2UrlHint} className={css.error} role="alert">
                      {t("connectDevices.selfRelay.v2InvalidUrl")}
                    </p>
                  )}
                  <div className={css.stackSm} data-self-relay-manual-toggle="">
                    <DisclosureRow
                      icon={<UiIcon icon={Key01Icon} size={13} />}
                      title={t("connectDevices.selfRelay.v2ManualKeyToggle")}
                      open={v2ManualExpanded}
                      expandable
                      expandOnRowClick
                      onToggle={() => setV2ManualOpen((open) => !open)}
                      rowClassName={css.compactDisclosureRow}
                      titleClassName={css.compactDisclosureTitle}
                    >
                      <div className={css.v2ManualFields}>
                        <label className={`${css.routeText} ${css.notice}`}>
                          {t("connectDevices.selfRelay.v2AccessKey")}
                          <input
                            type="password"
                            className={settingsControlStyles.input}
                            value={v2AccessKey}
                            placeholder={t(
                              relay.v2AccessKeyConfigured
                                ? "connectDevices.selfRelay.v2AccessKeySaved"
                                : "connectDevices.selfRelay.v2AccessKeyPlaceholder",
                            )}
                            onChange={(event) => setV2AccessKey(event.target.value)}
                            autoComplete="off"
                            autoCapitalize="none"
                            spellCheck={false}
                            disabled={busy || blocked}
                          />
                        </label>
                        {showV2PinField && (
                          <>
                            <label className={`${css.routeText} ${css.notice}`}>
                              {t("connectDevices.selfRelay.v2Pin")}
                              <input
                                className={settingsControlStyles.input}
                                value={v2Pin}
                                placeholder="base64url SPKI SHA-256 (43 chars)"
                                onChange={(event) => setV2Pin(event.target.value)}
                                aria-invalid={invalidV2Pin}
                                aria-describedby={v2PinHint}
                                autoCapitalize="none"
                                spellCheck={false}
                                disabled={busy || blocked}
                              />
                            </label>
                            <p
                              id={v2PinHint}
                              className={invalidV2Pin ? css.error : css.meta}
                              role={invalidV2Pin ? "alert" : undefined}
                            >
                              {t(
                                invalidV2Pin
                                  ? "connectDevices.selfRelay.v2InvalidPin"
                                  : "connectDevices.selfRelay.v2PinHint",
                              )}
                            </p>
                          </>
                        )}
                      </div>
                    </DisclosureRow>
                  </div>
                </div>
              </div>
            )}

            {!isV2 && !official && (
              <div className={css.stackSm}>
                <label className={`${css.routeText} ${css.notice}`}>
                  {t("connectDevices.selfRelay.host")}
                  <input
                    className={settingsControlStyles.input}
                    value={domain}
                    placeholder="example.com"
                    onChange={(event) => setDomain(event.target.value.toLowerCase())}
                    aria-invalid={invalidHost}
                    aria-describedby={hostHint}
                    autoCapitalize="none"
                    spellCheck={false}
                    disabled={busy || blocked}
                  />
                </label>
                <p
                  id={hostHint}
                  className={invalidHost ? css.error : css.meta}
                  role={invalidHost ? "alert" : undefined}
                >
                  {t(
                    invalidHost
                      ? "connectDevices.selfRelay.invalidHost"
                      : "connectDevices.selfRelay.hostHint",
                  )}
                </p>
                <label className={`${css.routeText} ${css.notice}`}>
                  {t("connectDevices.selfRelay.name")}
                  <input
                    className={settingsControlStyles.input}
                    value={name}
                    placeholder="mycomputer"
                    onChange={(event) => setName(event.target.value.toLowerCase())}
                    aria-invalid={invalidName}
                    aria-describedby={nameHint}
                    autoCapitalize="none"
                    spellCheck={false}
                    disabled={busy || blocked}
                  />
                </label>
                <p
                  id={nameHint}
                  className={invalidName ? css.error : css.meta}
                  role={invalidName ? "alert" : undefined}
                >
                  {t(
                    invalidName
                      ? "connectDevices.selfRelay.invalidName"
                      : "connectDevices.selfRelay.nameHint",
                  )}
                </p>
                <div className={css.relayPreview}>
                  <p className={css.notice}>{t("connectDevices.selfRelay.previewTitle")}</p>
                  <div className={css.relayPreviewAddress}>
                    <span>https://</span>
                    <span>
                      <strong>{name || t("connectDevices.selfRelay.previewAutoName")}</strong>
                      <small>{t("connectDevices.selfRelay.name")}</small>
                    </span>
                    <span aria-hidden="true">.</span>
                    <span>
                      <strong>{domain || "example.com"}</strong>
                      <small>{t("connectDevices.selfRelay.host")}</small>
                    </span>
                  </div>
                </div>
                {host && (
                  <p className={css.meta}>{t("connectDevices.selfRelay.address", { host })}</p>
                )}
              </div>
            )}

            {!isV2 && official && hostname === undefined && (
              <div className={css.stackSm}>
                {showInvite && (
                  <p className={css.meta}>
                    {t("connectDevices.relay.beta")}{" "}
                    <a
                      className={css.link}
                      href="https://github.com/BytePioneer-AI/codex-host#join-the-community"
                      target="_blank"
                      rel="noreferrer"
                    >
                      {t("connectDevices.relay.betaLink")}
                    </a>
                  </p>
                )}
                <label className={`${css.routeText} ${css.notice}`}>
                  {t("connectDevices.relay.name")}
                  <input
                    className={settingsControlStyles.input}
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    pattern="[a-z0-9]{4,20}"
                    aria-invalid={invalidName}
                    aria-describedby={nameHint}
                    autoCapitalize="none"
                    spellCheck={false}
                    disabled={busy}
                  />
                </label>
                <p id={nameHint} className={css.meta}>
                  {t("connectDevices.relay.nameHint")}
                </p>
                {showInvite && (
                  <label className={`${css.routeText} ${css.notice}`}>
                    {t("connectDevices.relay.inviteLabel")}
                    <input
                      className={settingsControlStyles.input}
                      value={invite}
                      onChange={(event) => setInvite(event.target.value)}
                      autoCapitalize="none"
                      spellCheck={false}
                      disabled={busy}
                    />
                  </label>
                )}
              </div>
            )}

            {!(isV2 && !official) && (
              <div className={css.actions}>
                <Button
                  type="submit"
                  variant="tinted"
                  className={settingsControlStyles.tintedAction}
                  disabled={
                    busy ||
                    blocked ||
                    (isV2
                      ? false
                      : official
                        ? hostname === undefined && invalidName
                        : host === "" || invalidHost || invalidName)
                  }
                  aria-busy={busy}
                >
                  {t(
                    busy
                      ? "connectDevices.preparing"
                      : official
                        ? "connectDevices.relay.enableOfficial"
                        : "connectDevices.relay.enable",
                  )}
                </Button>
              </div>
            )}
          </form>
        ) : (
          <>
            {children}
            {usable ? (
              <div className={css.actions}>
                <button
                  type="button"
                  className={css.quietDangerButton}
                  disabled={busy}
                  onClick={() => onChange(false, { kind })}
                >
                  <UiIcon icon={ShutDownIcon} size={13} />
                  <span>{t("connectDevices.relay.disable")}</span>
                </button>
              </div>
            ) : (
              <div className={css.actions}>
                <Button
                  variant="outline"
                  className={css.inlineAction}
                  disabled={busy}
                  onClick={onRefresh}
                >
                  {t("connectDevices.refresh")}
                </Button>
                <Button
                  variant="outline"
                  className={css.inlineAction}
                  disabled={busy}
                  onClick={() => onChange(false, { kind })}
                >
                  {t("connectDevices.relay.disable")}
                </Button>
              </div>
            )}
            {current &&
              relay.enabled &&
              !isV2 &&
              state.status === "connected" &&
              onOpenV2Migration !== undefined && (
                <div className={css.subpanel} data-relay-v2-upgrade-card="">
                  <div className={css.v2UpgradeHeader}>
                    <UiIcon icon={FlashIcon} size={15} className={css.v2UpgradeIcon} />
                    <span>{t("connectDevices.relay.v2Upgrade.title")}</span>
                  </div>
                  <p className={css.notice}>{t("connectDevices.relay.v2Upgrade.description")}</p>
                  {v2MigrationPeerHint !== undefined && (
                    <p className={`${css.meta} ${css.tabular}`}>{v2MigrationPeerHint}</p>
                  )}
                  <div className={css.actions}>
                    <Button variant="outline" size="sm" disabled={busy} onClick={onOpenV2Migration}>
                      <span>{t("connectDevices.relay.v2Upgrade.cta")}</span>
                      <UiIcon icon={LinkSquare02Icon} size={13} />
                    </Button>
                  </div>
                </div>
              )}
          </>
        )}
      </div>
    </div>
  );
}
