/** Mutual pairing helpers, result feedback banner, and one-click mesh sync modal. */
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Button,
  Checkbox,
  IconLoadingOutlineRegular,
  Modal,
  SelectField,
  type SelectFieldOption,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import { resolveRemotePeerColor } from "@codexhost/shared-contracts/remote-peers";
import type {
  RemotePeerPairingReport,
  RemotePeerPairingStatus,
  RemotePeerPairingStep,
  RemotePeerShareOriginKind,
  RemotePeerSyncLink,
  RemotePeerSyncLinkMode,
  WebNetworkAccessUrl,
} from "@codexhost/shared-contracts";
import { ApiError } from "./api.ts";
import { useConnectDevicesAdapter } from "./connect-devices-host-adapter.ts";
import { isOfficialRelayV2Host, parseRelayV2AccessLink } from "./relay-v2-link.ts";
import {
  BidirectionalIcon,
  CheckMarkIcon,
  CloseIcon,
  detectFallbackHostPlatform,
  LockIcon,
  PlatformOsIcon,
} from "./RemoteHostIcon.tsx";
import { SyncMeshTopology, type PlannedMeshLink } from "./SyncMeshTopology.tsx";
import {
  isSshPeer,
  type RemotePeerSummaryWithSsh,
  type RemotePeerTransportKindWithSsh,
} from "./ssh-peer-contracts.ts";
import {
  ADDRESS_CHANNEL_PREFIX,
  SSH_CHANNEL_VALUE,
  addressChannelValue,
  resolveChannelChoicesAfterRelayEnable,
  submitSyncLinksInBatches,
} from "./sync-mesh-helpers.ts";
import { topologyEdgeKey, type TopologyNodeId } from "./topology-geometry.ts";
import css from "./RemotePeersPanel.module.css";

export type RemotePeersTranslate = PropsLocale<"codexhostImport">["t"];
type Translate = RemotePeersTranslate;

export const TRANSPORT_LABEL: Record<RemotePeerTransportKindWithSsh, Parameters<Translate>[0]> = {
  relay: "remotePeers.transport.relay",
  "relay-v2": "remotePeers.transport.relayV2",
  tailscale: "remotePeers.transport.tailscale",
  lan: "remotePeers.transport.lan",
  custom: "remotePeers.transport.custom",
  ssh: "remotePeers.transport.ssh",
};

export const errorMessageOf = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

const SHAREABLE_KIND_ORDER = [
  "public",
  "relay",
  "tailscale-funnel",
  "tailscale-https",
  "lan",
] as const;

export type ShareableSelfOriginKind = RemotePeerShareOriginKind;

export interface ShareableSelfOrigin {
  origin: string;
  kind: ShareableSelfOriginKind;
  hostLabel: string;
}

type ShareableOriginOption = Omit<ShareableSelfOrigin, "kind"> & {
  kind: ShareableSelfOriginKind | "tailscale";
};

const ORIGIN_KIND_LABEL: Record<
  Exclude<ShareableOriginOption["kind"], "relay">,
  Parameters<Translate>[0]
> = {
  public: "remotePeers.pairing.selfKind.public",
  "tailscale-funnel": "remotePeers.pairing.selfKind.tailscaleFunnel",
  "tailscale-https": "remotePeers.pairing.selfKind.tailscaleHttps",
  lan: "remotePeers.pairing.selfKind.lan",
  tailscale: "remotePeers.transport.tailscale",
};

function tryParseUrl(origin: string): URL | undefined {
  try {
    return new URL(origin);
  } catch {
    return undefined;
  }
}

function parseRelayV2ShareUrl(raw: string):
  | {
      origin: string;
      relayUrl: string;
      relayHost: string;
      hostId: string;
      pin?: string;
    }
  | undefined {
  const parsed = parseRelayV2AccessLink(raw);
  if (!parsed) return undefined;
  const cleanParams = new URLSearchParams();
  cleanParams.set("v", "2");
  cleanParams.set("relay", parsed.relayUrl);
  cleanParams.set("host", parsed.hostId);
  if (parsed.pin) cleanParams.set("pin", parsed.pin);
  return {
    origin: `${parsed.entryBaseUrl}/#${cleanParams.toString()}`,
    relayUrl: parsed.relayUrl,
    relayHost: parsed.relayHost,
    hostId: parsed.hostId,
    ...(parsed.pin ? { pin: parsed.pin } : {}),
  };
}

function formatRelayV2HostLabel(relayHost: string, hostId: string): string {
  const shortId = hostId.slice(0, 8);
  return isOfficialRelayV2Host(relayHost) ? shortId : `${relayHost} · ${shortId}`;
}

function isOfficialRelayV2Origin(origin: string): boolean {
  const v2 = parseRelayV2ShareUrl(origin);
  if (v2 !== undefined) {
    return isOfficialRelayV2Host(v2.relayHost);
  }
  if (origin.startsWith("relay-v2://")) {
    const parsed = tryParseUrl(origin);
    return parsed !== undefined && isOfficialRelayV2Host(parsed.host);
  }
  return false;
}

function shareOriginKindLabel(option: ShareableOriginOption): Parameters<Translate>[0] {
  if (option.kind !== "relay") return ORIGIN_KIND_LABEL[option.kind];
  const v2 = parseRelayV2ShareUrl(option.origin);
  if (v2 !== undefined) {
    return isOfficialRelayV2Host(v2.relayHost)
      ? "remotePeers.pairing.selfKind.officialRelayV2"
      : "remotePeers.pairing.selfKind.customRelayV2";
  }
  if (option.origin.startsWith("relay-v2://")) {
    return isOfficialRelayV2Origin(option.origin)
      ? "remotePeers.pairing.selfKind.officialRelayV2"
      : "remotePeers.pairing.selfKind.customRelayV2";
  }
  return tryParseUrl(option.origin)?.hostname.endsWith(".r.chost.dev")
    ? "remotePeers.pairing.selfKind.officialRelay"
    : "remotePeers.pairing.selfKind.customRelay";
}

function shareOriginTitle(option: ShareableOriginOption, t: Translate): string {
  return isOfficialRelayV2Origin(option.origin)
    ? `${t(shareOriginKindLabel(option))} · ${option.hostLabel}`
    : option.origin;
}

const PAIRING_STATUS_LABEL: Record<RemotePeerPairingStatus, Parameters<Translate>[0]> = {
  added: "remotePeers.pairing.status.added",
  updated: "remotePeers.pairing.status.updated",
  existing: "remotePeers.pairing.status.existing",
  skipped: "remotePeers.pairing.status.skipped",
  failed: "remotePeers.pairing.status.failed",
};

export function extractShareableSelfOrigins(
  urls: readonly WebNetworkAccessUrl[],
): ShareableSelfOrigin[] {
  const seen = new Set<string>();
  const result: ShareableSelfOrigin[] = [];
  for (const kind of SHAREABLE_KIND_ORDER) {
    for (const entry of urls) {
      if (entry.kind !== kind) continue;
      if (kind === "relay") {
        const v2 = parseRelayV2ShareUrl(entry.url);
        if (v2 !== undefined) {
          const dedupeKey = `relay-v2://${v2.hostId}@${v2.relayHost}`;
          if (!seen.has(dedupeKey)) {
            seen.add(dedupeKey);
            result.push({
              origin: v2.origin,
              kind: "relay",
              hostLabel: formatRelayV2HostLabel(v2.relayHost, v2.hostId),
            });
          }
          continue;
        }
      }
      try {
        const parsed = new URL(entry.url);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
        if (seen.has(parsed.origin)) continue;
        seen.add(parsed.origin);
        result.push({
          origin: parsed.origin,
          kind,
          hostLabel: parsed.host,
        });
      } catch {
        // Ignore malformed entries.
      }
    }
  }
  return result;
}

export function isMeshEligiblePeer(peer: RemotePeerSummaryWithSsh): boolean {
  return peer.enabled && peer.state === "connected" && peer.supportsPeerPairing !== false;
}

export interface SelfShareOriginsState {
  status: "loading" | "ready" | "error";
  origins: ShareableSelfOrigin[];
}

export function useShareableSelfOrigins(): SelfShareOriginsState {
  const { accessToken } = useConnectDevicesAdapter();
  const [state, setState] = useState<SelfShareOriginsState>({
    status: "loading",
    origins: [],
  });

  useEffect(() => {
    let cancelled = false;
    void accessToken.get().then(
      (data) => {
        if (cancelled) return;
        setState({
          status: "ready",
          origins: extractShareableSelfOrigins(data.networkUrls),
        });
      },
      () => {
        if (cancelled) return;
        setState({ status: "error", origins: [] });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [accessToken]);

  return state;
}

function peerShareOptions(peer: RemotePeerSummaryWithSsh): ShareableOriginOption[] {
  const options = new Map<string, ShareableOriginOption>();
  let hasRelayV2Share = false;
  for (const { origin, kind, relayV2 } of peer.shareOrigins ?? []) {
    if (kind === "relay") {
      const v2 = parseRelayV2ShareUrl(origin);
      if (v2 !== undefined) {
        hasRelayV2Share = true;
        if (!options.has(v2.origin)) {
          options.set(v2.origin, {
            origin: v2.origin,
            kind: "relay",
            hostLabel: formatRelayV2HostLabel(v2.relayHost, v2.hostId),
          });
        }
        continue;
      }
      if (relayV2 !== undefined) {
        hasRelayV2Share = true;
        const relayParsed = tryParseUrl(relayV2.relayUrl);
        if (relayParsed && !options.has(origin)) {
          options.set(origin, {
            origin,
            kind: "relay",
            hostLabel: formatRelayV2HostLabel(relayParsed.host, relayV2.hostId),
          });
        }
        continue;
      }
    }
    const parsed = tryParseUrl(origin);
    if (!parsed || options.has(origin)) continue;
    options.set(origin, { origin, kind, hostLabel: parsed.host });
  }
  if (peer.transportKind === "relay-v2" && !hasRelayV2Share && peer.relayV2 !== undefined) {
    const relayParsed = tryParseUrl(peer.relayV2.relayUrl);
    if (relayParsed && !options.has(peer.origin)) {
      options.set(peer.origin, {
        origin: peer.origin,
        kind: "relay",
        hostLabel: formatRelayV2HostLabel(relayParsed.host, peer.relayV2.hostId),
      });
    }
  } else if (!isSshPeer(peer) && peer.transportKind !== "relay-v2" && !options.has(peer.origin)) {
    const parsed = tryParseUrl(peer.origin);
    if (parsed) {
      const { transportKind } = peer;
      options.set(peer.origin, {
        origin: peer.origin,
        kind: transportKind === "ssh" || transportKind === "custom" ? "public" : transportKind,
        hostLabel: parsed.host,
      });
    }
  }
  return [...options.values()];
}

export function SelfOriginPicker({
  t,
  ...props
}: {
  origins: readonly ShareableSelfOrigin[];
  value: string | undefined;
  onChange: (origin: string) => void;
  disabled?: boolean;
  t: Translate;
}): ReactNode {
  return <ShareOriginPicker {...props} label={t("remotePeers.pairing.selfAddress")} t={t} />;
}

function ShareOriginPicker({
  origins,
  value,
  onChange,
  disabled,
  label,
  t,
}: {
  origins: readonly ShareableOriginOption[];
  value: string | undefined;
  onChange: (origin: string) => void;
  disabled?: boolean;
  label?: string;
  t: Translate;
}): ReactNode {
  const selectId = useId();
  if (origins.length === 0) return null;
  const active = origins.find((item) => item.origin === value) ?? origins[0];
  if (active === undefined) return null;

  if (origins.length === 1) {
    const address = (
      <span className={css.selfOriginValue} title={shareOriginTitle(active, t)}>
        <span className={css.selfOriginKind}>{t(shareOriginKindLabel(active))}</span>
        <span className={css.selfOriginHost}>{active.hostLabel}</span>
      </span>
    );
    return label === undefined ? (
      address
    ) : (
      <div className={css.selfOriginRow}>
        <span className={css.selfOriginLabel}>{label}</span>
        {address}
      </div>
    );
  }

  return (
    <div className={css.selfOriginPicker}>
      {label !== undefined && (
        <label htmlFor={selectId} className={css.selfOriginLabel}>
          {label}
        </label>
      )}
      <SelectField
        id={selectId}
        size="sm"
        ariaLabel={label === undefined ? t("remotePeers.syncMesh.broadcastAddress") : undefined}
        value={active.origin}
        disabled={disabled}
        options={origins.map((item) => ({
          value: item.origin,
          label: t(shareOriginKindLabel(item)),
          description: item.hostLabel,
        }))}
        onChange={onChange}
      />
    </div>
  );
}

function formatPairingReason(error: string | undefined, t: Translate): string | undefined {
  if (error === undefined || error === "") return undefined;
  switch (error) {
    case "Remote peer is not connected":
      return t("remotePeers.pairing.reason.notConnected");
    case "Remote peer does not support pairing":
      return t("remotePeers.pairing.reason.unsupported");
    case "This Host has no shareable network address":
    case "This Host has no shareable connection":
      return t("remotePeers.pairing.reason.noSelfShare");
    case "The requested address is not a shareable address of this Host":
      return t("remotePeers.pairing.reason.invalidSelfOrigin");
    case "SSH host has no shareable network address (enable Relay, Tailscale, Public URL, or LAN access on that host to allow incoming connections)":
      return t("remotePeers.syncMesh.outboundOnlyHint");
    case "The requested address is not a shareable address of the introduced Host":
      return t("remotePeers.pairing.reason.invalidPeerOrigin");
    case "Could not resolve this Host's shareable connection":
      return t("remotePeers.pairing.reason.selfShareFailed");
    case "Host is set to outbound-only for this sync":
      return t("remotePeers.pairing.reason.outboundOnly");
    case "Remote peer does not support SSH auto-pairing. Upgrade it or use an address connection.":
      return t("remotePeers.pairing.reason.sshUnsupported");
    case "SSH auto-pairing requires an SSH peer":
      return t("remotePeers.pairing.reason.sshPeerRequired");
    default:
      return error;
  }
}

export function summarizePairingReport(report: RemotePeerPairingReport): {
  total: number;
  ok: number;
  issues: number;
  tone: "success" | "partial" | "error";
} {
  let ok = 0;
  let issues = 0;
  for (const step of report.results) {
    if (step.status === "added" || step.status === "updated" || step.status === "existing") {
      ok += 1;
    } else {
      issues += 1;
    }
  }
  const total = report.results.length;
  const tone = issues === 0 ? "success" : ok === 0 ? "error" : "partial";
  return { total, ok, issues, tone };
}

function PairingStepRow({ step, t }: { step: RemotePeerPairingStep; t: Translate }): ReactNode {
  const introducedLabel =
    step.introducedHost === "local" ? t("remotePeers.pairing.localHost") : step.introducedName;
  const direction = t("remotePeers.pairing.direction", {
    target: step.targetName,
    introduced: introducedLabel,
  });
  const reason = formatPairingReason(step.error, t);

  return (
    <li className={css.pairingStepRow}>
      <div className={css.pairingStepMain}>
        <span className={css.pairingStepDirection} title={direction}>
          {direction}
        </span>
        <span className={css.pairingStatusBadge} data-status={step.status}>
          {t(PAIRING_STATUS_LABEL[step.status])}
        </span>
      </div>
      {reason !== undefined && (
        <p className={css.pairingStepReason} title={reason}>
          {reason}
        </p>
      )}
    </li>
  );
}

export function PairingReportBanner({
  report,
  onDismiss,
  t,
}: {
  report: RemotePeerPairingReport;
  onDismiss: () => void;
  t: Translate;
}): ReactNode {
  const summary = useMemo(() => summarizePairingReport(report), [report]);
  const [expanded, setExpanded] = useState(() => summary.tone !== "success");
  const [fading, setFading] = useState(false);
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;

  useEffect(() => {
    setExpanded(summary.tone !== "success");
    setFading(false);
  }, [report, summary.tone]);

  useEffect(() => {
    if (summary.tone !== "success" || expanded) return;
    const fadeTimer = setTimeout(() => setFading(true), 4_700);
    const dismissTimer = setTimeout(() => onDismissRef.current(), 5_000);
    return () => {
      clearTimeout(fadeTimer);
      clearTimeout(dismissTimer);
    };
  }, [expanded, report, summary.tone]);

  if (summary.total === 0) return null;

  const heading =
    summary.tone === "success"
      ? t("remotePeers.pairing.report.allOk", { total: summary.total })
      : summary.tone === "partial"
        ? t("remotePeers.pairing.report.partial", {
            ok: summary.ok,
            issues: summary.issues,
          })
        : t("remotePeers.pairing.report.allFailed", { issues: summary.issues });

  return (
    <section
      className={css.reportBanner}
      data-tone={summary.tone}
      data-compact={summary.tone === "success" && !expanded}
      data-fading={fading}
      role={summary.tone === "error" ? "alert" : "status"}
    >
      <div className={css.reportBannerHeader}>
        <div className={css.reportBannerTitleRow}>
          {summary.tone === "success" ? (
            <CheckMarkIcon className={css.reportBannerIcon} />
          ) : (
            <span className={css.reportBannerDot} data-tone={summary.tone} aria-hidden="true" />
          )}
          <span className={css.reportBannerTitle}>{heading}</span>
        </div>
        <div className={css.reportBannerActions}>
          <button
            type="button"
            className={css.projectsAction}
            onClick={() => setExpanded((prev) => !prev)}
          >
            {t(
              expanded
                ? "remotePeers.pairing.report.hideDetails"
                : "remotePeers.pairing.report.showDetails",
            )}
          </button>
          <button
            type="button"
            className={css.reportDismissButton}
            aria-label={t("remotePeers.pairing.report.dismiss")}
            onClick={onDismiss}
          >
            <CloseIcon size={12} />
          </button>
        </div>
      </div>
      <div
        className={css.pairingDetailsCollapse}
        data-open={expanded ? "true" : "false"}
        aria-hidden={!expanded}
        inert={!expanded || undefined}
      >
        <div className={css.pairingDetailsCollapseInner}>
          <ul className={css.pairingStepList}>
            {report.results.map((step, index) => (
              <PairingStepRow
                key={`${step.targetPeerId}-${step.introducedHost}-${String(index)}`}
                step={step}
                t={t}
              />
            ))}
          </ul>
        </div>
      </div>
    </section>
  );
}

function LinkArrowIcon({ className }: { className?: string }): ReactNode {
  return (
    <svg
      width={14}
      height={14}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M3 8h9.5m0 0L9.25 4.75M12.5 8l-3.25 3.25" />
    </svg>
  );
}

function ResultChevronIcon({ expanded }: { expanded: boolean }): ReactNode {
  return (
    <svg
      width={12}
      height={12}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={css.syncResultChevron}
      data-expanded={expanded}
      aria-hidden="true"
    >
      <path d="M4.25 6.25 8 10l3.75-3.75" />
    </svg>
  );
}

function SelectAllIcon(): ReactNode {
  return (
    <svg
      width={13}
      height={13}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M2.5 8.5 5.25 11.25 10.5 5.25" />
      <path d="M7.25 11.25 13.5 5.25" />
    </svg>
  );
}

interface CandidateLinkItem extends PlannedMeshLink {
  fromPeer: RemotePeerSummaryWithSsh;
  toPeer?: RemotePeerSummaryWithSsh;
  addressOptions: readonly ShareableOriginOption[];
  isTargetSsh: boolean;
  sshSupportedByInitiator: boolean;
  activeOption?: ShareableOriginOption;
  selectedChannelValue: string;
}

export function SyncMeshModal({
  peers,
  localPlatform,
  onClose,
  onSynced,
  onPeerUpdated,
  onOpenShareTab,
  t,
}: {
  peers: readonly RemotePeerSummaryWithSsh[];
  localPlatform?: string;
  onClose: () => void;
  onSynced: (report: RemotePeerPairingReport) => Promise<void>;
  onPeerUpdated?: (peer: RemotePeerSummaryWithSsh) => void;
  onOpenShareTab: () => void;
  t: Translate;
}): ReactNode {
  const { remotePeers: peersApi } = useConnectDevicesAdapter();
  const [peerOverrides, setPeerOverrides] = useState<
    ReadonlyMap<string, { peer: RemotePeerSummaryWithSsh; replaced: RemotePeerSummaryWithSsh }>
  >(() => new Map());

  const effectivePeers = useMemo(
    () =>
      peerOverrides.size === 0
        ? peers
        : peers.map((peer) => {
            const override = peerOverrides.get(peer.peerId);
            return override !== undefined && override.replaced === peer ? override.peer : peer;
          }),
    [peerOverrides, peers],
  );
  const enabledPeers = useMemo(
    () => effectivePeers.filter((peer) => peer.enabled),
    [effectivePeers],
  );
  const readyPeers = useMemo(
    () => enabledPeers.filter((peer) => isMeshEligiblePeer(peer)),
    [enabledPeers],
  );

  const selfState = useShareableSelfOrigins();
  const hasSelfShare = selfState.origins.length > 0;

  // Start clean: 0 links pre-selected
  const [selectedLinkKeys, setSelectedLinkKeys] = useState<ReadonlySet<string>>(() => new Set());
  // Independent per-link channel choices (`"addr:<origin>"` or `"ssh"`)
  const [linkChannelChoices, setLinkChannelChoices] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  );
  const [focusedNodeId, setFocusedNodeId] = useState<TopologyNodeId | null>(null);
  const [hoveredLinkKey, setHoveredLinkKey] = useState<string | null>(null);
  const [pairNotice, setPairNotice] = useState<string | null>(null);
  const [enablingRelayIds, setEnablingRelayIds] = useState<ReadonlySet<string>>(() => new Set());
  const [relayErrors, setRelayErrors] = useState<
    ReadonlyMap<string, { message: string; linkKey?: string }>
  >(() => new Map());
  const [syncing, setSyncing] = useState(false);
  const [report, setReport] = useState<RemotePeerPairingReport | null>(null);
  const [detailsExpanded, setDetailsExpanded] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const peerOptionsById = useMemo(
    () => new Map(enabledPeers.map((peer) => [peer.peerId, peerShareOptions(peer)])),
    [enabledPeers],
  );

  const candidateLinks = useMemo<CandidateLinkItem[]>(() => {
    const existingKeys = new Set<string>();
    for (const peer of readyPeers) {
      if (peer.pairedBack === true) {
        existingKeys.add(topologyEdgeKey(peer.peerId, "local"));
      }
      for (const linkedPeerId of peer.linkedPeerIds ?? []) {
        if (linkedPeerId !== peer.peerId) {
          existingKeys.add(topologyEdgeKey(peer.peerId, linkedPeerId));
        }
      }
    }

    const pairs: Array<{
      fromPeer: RemotePeerSummaryWithSsh;
      toHost: TopologyNodeId;
      toPeer?: RemotePeerSummaryWithSsh;
    }> = [];

    // 1. Links pointing to local host first
    for (const peer of readyPeers) {
      if (!existingKeys.has(topologyEdgeKey(peer.peerId, "local"))) {
        pairs.push({ fromPeer: peer, toHost: "local" });
      }
    }

    // 2. Peer-to-peer links grouped by unordered pair so A -> B and B -> A sit adjacent
    for (let i = 0; i < readyPeers.length; i += 1) {
      for (let j = i + 1; j < readyPeers.length; j += 1) {
        const a = readyPeers[i]!;
        const b = readyPeers[j]!;
        if (!existingKeys.has(topologyEdgeKey(a.peerId, b.peerId))) {
          pairs.push({ fromPeer: a, toHost: b.peerId, toPeer: b });
        }
        if (!existingKeys.has(topologyEdgeKey(b.peerId, a.peerId))) {
          pairs.push({ fromPeer: b, toHost: a.peerId, toPeer: a });
        }
      }
    }

    return pairs.map(({ fromPeer, toHost, toPeer }) => {
      const key = topologyEdgeKey(fromPeer.peerId, toHost);
      const isLocalTarget = toHost === "local";
      const addressOptions: readonly ShareableOriginOption[] = isLocalTarget
        ? selfState.origins
        : (peerOptionsById.get(toPeer!.peerId) ?? []);
      const isTargetSsh = toPeer !== undefined && isSshPeer(toPeer);
      const sshSupportedByInitiator = fromPeer.supportsSshPeerPairing !== false;

      const defaultOption =
        addressOptions.length > 0
          ? ((!isLocalTarget && !isTargetSsh
              ? addressOptions.find((item) => item.origin === toPeer?.origin)
              : undefined) ?? addressOptions[0])
          : undefined;

      const explicitChoice = linkChannelChoices.get(key);
      let resolvedMode: RemotePeerSyncLinkMode = "address";
      let activeOption: ShareableOriginOption | undefined = defaultOption;

      if (explicitChoice === SSH_CHANNEL_VALUE && isTargetSsh && sshSupportedByInitiator) {
        resolvedMode = "ssh";
        activeOption = undefined;
      } else if (explicitChoice?.startsWith(ADDRESS_CHANNEL_PREFIX)) {
        const requestedOrigin = explicitChoice.slice(ADDRESS_CHANNEL_PREFIX.length);
        const matched = addressOptions.find((item) => item.origin === requestedOrigin);
        if (matched !== undefined) {
          resolvedMode = "address";
          activeOption = matched;
        } else if (defaultOption === undefined && isTargetSsh) {
          resolvedMode = "ssh";
          activeOption = undefined;
        }
      } else if (defaultOption === undefined && isTargetSsh) {
        resolvedMode = "ssh";
        activeOption = undefined;
      }

      let connectable = false;
      let sshUnsupported = false;
      let channelSummary = "";

      if (isLocalTarget) {
        if (selfState.status === "loading") {
          connectable = false;
          channelSummary = t("remotePeers.pairing.checkingSelf");
        } else if (activeOption === undefined) {
          connectable = false;
          channelSummary = t("remotePeers.syncMesh.localNoShareShort");
        } else {
          connectable = true;
          channelSummary = `${t(shareOriginKindLabel(activeOption))} · ${activeOption.hostLabel}`;
        }
      } else if (resolvedMode === "address" && activeOption !== undefined) {
        connectable = true;
        channelSummary = `${t(shareOriginKindLabel(activeOption))} · ${activeOption.hostLabel}`;
      } else if (isTargetSsh) {
        resolvedMode = "ssh";
        sshUnsupported = !sshSupportedByInitiator;
        connectable = sshSupportedByInitiator;
        channelSummary = sshUnsupported
          ? t("remotePeers.syncMesh.channel.sshUnsupportedShort")
          : t("remotePeers.syncMesh.channel.ssh");
      } else {
        connectable = false;
        channelSummary = t("remotePeers.syncMesh.channel.noAddress");
      }

      const selectedChannelValue =
        resolvedMode === "ssh"
          ? SSH_CHANNEL_VALUE
          : activeOption !== undefined
            ? addressChannelValue(activeOption.origin)
            : "";

      return {
        key,
        from: fromPeer.peerId,
        to: toHost,
        fromPeer,
        ...(toPeer !== undefined ? { toPeer } : {}),
        mode: resolvedMode,
        ...(resolvedMode === "address" && activeOption !== undefined
          ? { origin: activeOption.origin }
          : {}),
        channelSummary,
        connectable,
        ...(sshUnsupported ? { sshUnsupported: true } : {}),
        addressOptions,
        isTargetSsh,
        sshSupportedByInitiator,
        ...(activeOption !== undefined ? { activeOption } : {}),
        selectedChannelValue,
      };
    });
  }, [linkChannelChoices, peerOptionsById, readyPeers, selfState.origins, selfState.status, t]);

  const connectableLinks = useMemo(
    () => candidateLinks.filter((link) => link.connectable),
    [candidateLinks],
  );
  const connectableKeySet = useMemo(
    () => new Set(connectableLinks.map((link) => link.key)),
    [connectableLinks],
  );

  // Drop stale selections if a link became existing or unconnectable
  const effectiveSelectedKeys = useMemo(() => {
    if (selectedLinkKeys.size === 0) return selectedLinkKeys;
    let changed = false;
    for (const key of selectedLinkKeys) {
      if (!connectableKeySet.has(key)) {
        changed = true;
        break;
      }
    }
    if (!changed) return selectedLinkKeys;
    const next = new Set<string>();
    for (const key of selectedLinkKeys) {
      if (connectableKeySet.has(key)) next.add(key);
    }
    return next;
  }, [connectableKeySet, selectedLinkKeys]);

  const selectedConnectableLinks = useMemo(
    () => connectableLinks.filter((link) => effectiveSelectedKeys.has(link.key)),
    [connectableLinks, effectiveSelectedKeys],
  );

  const visibleLinks = useMemo(
    () =>
      focusedNodeId === null
        ? candidateLinks
        : candidateLinks.filter((link) => link.from === focusedNodeId || link.to === focusedNodeId),
    [candidateLinks, focusedNodeId],
  );

  const localLabel = t("remotePeers.pairing.localHost");
  const nodeNameById = useMemo(() => {
    const map = new Map<TopologyNodeId, string>([["local", localLabel]]);
    for (const peer of enabledPeers) {
      map.set(peer.peerId, peer.name);
    }
    return map;
  }, [enabledPeers, localLabel]);

  const isRelayBusy = enablingRelayIds.size > 0;
  const canSync = !syncing && !isRelayBusy && selectedConnectableLinks.length > 0;
  const latestLinksStateRef = useRef({
    candidateLinks,
    effectiveSelectedKeys,
  });
  latestLinksStateRef.current = { candidateLinks, effectiveSelectedKeys };

  const clearStaleReport = (): void => {
    if (report !== null) {
      setReport(null);
      setDetailsExpanded(false);
    }
  };

  const handleToggleLink = (linkKey: string, checked?: boolean): void => {
    if (syncing || !connectableKeySet.has(linkKey)) return;
    clearStaleReport();
    setPairNotice(null);
    setSelectedLinkKeys((current) => {
      const next = new Set<string>();
      for (const existing of current) {
        if (connectableKeySet.has(existing)) next.add(existing);
      }
      const shouldCheck = checked ?? !next.has(linkKey);
      if (shouldCheck) next.add(linkKey);
      else next.delete(linkKey);
      return next;
    });
  };

  const handleSelectAllConnectable = (): void => {
    if (syncing || connectableLinks.length === 0) return;
    clearStaleReport();
    setPairNotice(null);
    setFocusedNodeId(null);
    setSelectedLinkKeys(new Set(connectableLinks.map((link) => link.key)));
  };

  const handleClearSelection = (): void => {
    if (syncing) return;
    clearStaleReport();
    setPairNotice(null);
    setFocusedNodeId(null);
    setSelectedLinkKeys(new Set());
  };

  const handleCancelPlannedEdge = (linkKeys: readonly string[]): void => {
    if (syncing || linkKeys.length === 0) return;
    clearStaleReport();
    setPairNotice(null);
    setSelectedLinkKeys((current) => {
      const next = new Set(current);
      for (const key of linkKeys) {
        next.delete(key);
      }
      return next;
    });
  };

  const handleNodeClick = (nodeId: TopologyNodeId): void => {
    if (syncing) return;
    setPairNotice(null);
    if (focusedNodeId === null) {
      setFocusedNodeId(nodeId);
      return;
    }
    if (focusedNodeId === nodeId) {
      setFocusedNodeId(null);
      return;
    }

    const sourceId = focusedNodeId;
    const targetId = nodeId;
    const pairCandidates = candidateLinks.filter(
      (link) =>
        (link.from === sourceId && link.to === targetId) ||
        (link.from === targetId && link.to === sourceId),
    );
    const pairConnectable = pairCandidates.filter((link) => link.connectable);

    setFocusedNodeId(null);

    if (pairConnectable.length === 0) {
      if (pairCandidates.length === 0) {
        setPairNotice(
          t("remotePeers.syncMesh.topo.pairAlreadyConnected", {
            source: nodeNameById.get(sourceId) ?? sourceId,
            target: nodeNameById.get(targetId) ?? targetId,
          }),
        );
      } else if (pairCandidates.some((link) => link.to === "local") && !hasSelfShare) {
        setPairNotice(t("remotePeers.syncMesh.topo.pairLocalNoShare"));
      } else if (pairCandidates.some((link) => link.sshUnsupported)) {
        setPairNotice(t("remotePeers.syncMesh.topo.pairSshUnsupported"));
      }
      return;
    }

    clearStaleReport();
    setSelectedLinkKeys((current) => {
      const next = new Set<string>();
      for (const existing of current) {
        if (connectableKeySet.has(existing)) next.add(existing);
      }
      const allAlreadySelected = pairConnectable.every((link) => next.has(link.key));
      if (allAlreadySelected) {
        for (const link of pairConnectable) next.delete(link.key);
      } else {
        for (const link of pairConnectable) next.add(link.key);
      }
      return next;
    });
  };

  const handleLinkChannelChange = (linkKey: string, value: string): void => {
    if (syncing) return;
    clearStaleReport();
    setLinkChannelChoices((current) => new Map(current).set(linkKey, value));
  };

  const handleEnableRelay = async (
    peer: RemotePeerSummaryWithSsh,
    triggerLinkKey: string,
  ): Promise<void> => {
    if (syncing || enablingRelayIds.has(peer.peerId)) return;
    setEnablingRelayIds((current) => new Set(current).add(peer.peerId));
    setRelayErrors((current) => {
      if (!current.has(peer.peerId)) return current;
      const next = new Map(current);
      next.delete(peer.peerId);
      return next;
    });
    try {
      const result = await peersApi.enableRelay({ peerId: peer.peerId });
      if (!result.ok) {
        setRelayErrors((current) =>
          new Map(current).set(peer.peerId, {
            message: result.error ?? t("remotePeers.syncMesh.enableRelayFailed"),
            linkKey: triggerLinkKey,
          }),
        );
        return;
      }
      const rawPeer = peers.find((item) => item.peerId === peer.peerId) ?? peer;
      setPeerOverrides((current) =>
        new Map(current).set(peer.peerId, { peer: result.peer, replaced: rawPeer }),
      );
      onPeerUpdated?.(result.peer);
      const nextOrigin = result.relayOrigin ?? result.peer.shareOrigins?.[0]?.origin;
      if (nextOrigin !== undefined) {
        const nextValue = addressChannelValue(nextOrigin);
        const { candidateLinks: latestLinks, effectiveSelectedKeys: latestSelected } =
          latestLinksStateRef.current;
        setLinkChannelChoices((current) =>
          resolveChannelChoicesAfterRelayEnable({
            currentChoices: current,
            candidateLinks: latestLinks,
            selectedLinkKeys: latestSelected,
            targetPeerId: peer.peerId,
            triggerLinkKey,
            relayChannelValue: nextValue,
          }),
        );
      }
      clearStaleReport();
    } catch (cause) {
      setRelayErrors((current) =>
        new Map(current).set(peer.peerId, {
          message: errorMessageOf(cause),
          linkKey: triggerLinkKey,
        }),
      );
    } finally {
      setEnablingRelayIds((current) => {
        const next = new Set(current);
        next.delete(peer.peerId);
        return next;
      });
    }
  };

  const handleSync = async (): Promise<void> => {
    if (!canSync) return;
    setSyncing(true);
    setError(null);
    setPairNotice(null);
    const progress: { report: RemotePeerPairingReport | null } = { report: null };
    const completedKeys = new Set<string>();
    try {
      const links: RemotePeerSyncLink[] = selectedConnectableLinks.map((link) => ({
        targetPeerId: link.from,
        introducedHost: link.to,
        mode: link.mode,
        ...(link.mode === "address" && link.origin !== undefined ? { origin: link.origin } : {}),
      }));
      const result = await submitSyncLinksInBatches(links, (batch) => peersApi.syncLinks(batch), {
        onBatchComplete: (accumulated, completedBatch) => {
          progress.report = accumulated;
          for (const link of completedBatch) {
            completedKeys.add(topologyEdgeKey(link.targetPeerId, link.introducedHost));
          }
        },
      });
      setReport(result);
      setDetailsExpanded(summarizePairingReport(result).tone === "error");
      setSelectedLinkKeys(new Set());
      setFocusedNodeId(null);
      setHoveredLinkKey(null);
      setPeerOverrides(new Map());
      await onSynced(result);
    } catch (cause) {
      if (progress.report !== null && progress.report.results.length > 0) {
        setReport(progress.report);
        setDetailsExpanded(true);
        setSelectedLinkKeys((current) => {
          const remaining = new Set<string>();
          for (const key of current) {
            if (!completedKeys.has(key)) remaining.add(key);
          }
          return remaining;
        });
        setPeerOverrides(new Map());
        await onSynced(progress.report).catch(() => undefined);
      }
      setError(
        cause instanceof ApiError && cause.code === "gateway/not-found"
          ? t("remotePeers.syncMesh.unsupportedHub")
          : t("remotePeers.actionFailed", { message: errorMessageOf(cause) }),
      );
    } finally {
      setSyncing(false);
    }
  };

  const reportSummary = report !== null ? summarizePairingReport(report) : null;
  const resolvedLocalPlatform = localPlatform ?? detectFallbackHostPlatform();
  const selectedCount = selectedConnectableLinks.length;
  const allConnectableSelected =
    connectableLinks.length > 0 && selectedCount === connectableLinks.length;
  const focusedNodeLabel =
    focusedNodeId !== null ? (nodeNameById.get(focusedNodeId) ?? focusedNodeId) : null;

  const connectButtonLabel = syncing
    ? t("remotePeers.syncMesh.syncing")
    : selectedCount === 0
      ? t("remotePeers.syncMesh.connectIdle")
      : selectedCount === 1
        ? t("remotePeers.syncMesh.connectCountOne")
        : t("remotePeers.syncMesh.connectCountMany", { count: selectedCount });

  return (
    <Modal
      open
      onClose={() => {
        if (!syncing) onClose();
      }}
      title={t("remotePeers.syncMesh.title")}
      closeLabel={t("connectDevices.close")}
      className={css.syncMeshModal}
      footer={
        report !== null ? (
          <Button variant="primary" size="sm" disabled={syncing} onClick={onClose}>
            {t("remotePeers.syncMesh.done")}
          </Button>
        ) : (
          <>
            <Button variant="outline" size="sm" disabled={syncing} onClick={onClose}>
              {t("connectDevices.cancel")}
            </Button>
            <Button
              variant="primary"
              size="sm"
              icon={<BidirectionalIcon size={14} />}
              disabled={!canSync}
              aria-busy={syncing}
              onClick={() => void handleSync()}
            >
              {connectButtonLabel}
            </Button>
          </>
        )
      }
    >
      <div className={css.syncMeshBody}>
        <p className={css.syncMeshSubtitle}>{t("remotePeers.syncMesh.description")}</p>

        {enabledPeers.length > 0 && (
          <SyncMeshTopology
            peers={enabledPeers}
            {...(resolvedLocalPlatform ? { localPlatform: resolvedLocalPlatform } : {})}
            candidateLinks={candidateLinks}
            selectedLinkKeys={effectiveSelectedKeys}
            focusedNodeId={focusedNodeId}
            hoveredLinkKey={hoveredLinkKey}
            pairNotice={pairNotice}
            report={report}
            onNodeClick={handleNodeClick}
            onCancelPlannedEdge={handleCancelPlannedEdge}
            connectableCount={connectableLinks.length}
            selectedCount={selectedCount}
            disabled={syncing}
            t={t}
          />
        )}

        {report !== null && reportSummary !== null && report.results.length > 0 && (
          <div
            className={css.syncResultCard}
            data-tone={reportSummary.tone}
            role={reportSummary.tone === "error" ? "alert" : "status"}
          >
            <div className={css.syncResultBar}>
              <div className={css.reportBannerTitleRow}>
                {reportSummary.tone === "success" ? (
                  <CheckMarkIcon className={css.syncResultCheckIcon} />
                ) : (
                  <span
                    className={css.reportBannerDot}
                    data-tone={reportSummary.tone}
                    aria-hidden="true"
                  />
                )}
                <span className={css.reportBannerTitle}>
                  {reportSummary.tone === "success"
                    ? t("remotePeers.pairing.report.allOk", { total: reportSummary.total })
                    : reportSummary.tone === "partial"
                      ? t("remotePeers.pairing.report.partial", {
                          ok: reportSummary.ok,
                          issues: reportSummary.issues,
                        })
                      : t("remotePeers.pairing.report.allFailed", {
                          issues: reportSummary.issues,
                        })}
                </span>
              </div>
              <button
                type="button"
                className={css.syncResultToggle}
                aria-expanded={detailsExpanded}
                onClick={() => setDetailsExpanded((prev) => !prev)}
              >
                <span>
                  {detailsExpanded
                    ? t("remotePeers.syncMesh.hideDetails")
                    : t("remotePeers.syncMesh.detailsCount", { count: report.results.length })}
                </span>
                <ResultChevronIcon expanded={detailsExpanded} />
              </button>
            </div>
            <div
              className={css.pairingDetailsCollapse}
              data-open={detailsExpanded ? "true" : "false"}
              aria-hidden={!detailsExpanded}
              inert={!detailsExpanded || undefined}
            >
              <div className={css.pairingDetailsCollapseInner}>
                <ul className={`${css.pairingStepList} ${css.syncResultStepList}`}>
                  {report.results.map((step, index) => (
                    <PairingStepRow
                      key={`${step.targetPeerId}-${step.introducedHost}-${String(index)}`}
                      step={step}
                      t={t}
                    />
                  ))}
                </ul>
              </div>
            </div>
          </div>
        )}

        <section className={css.syncLinksSection} aria-label={t("remotePeers.syncMesh.linksTitle")}>
          <div className={css.syncLinksHeader}>
            <div className={css.syncLinksHeaderLeft}>
              <span className={css.syncLinksTitle}>{t("remotePeers.syncMesh.linksTitle")}</span>
              {candidateLinks.length > 0 && (
                <span className={css.syncLinksCount} data-active={selectedCount > 0}>
                  {t("remotePeers.syncMesh.linksCount", {
                    selected: selectedCount,
                    total: candidateLinks.length,
                  })}
                </span>
              )}
              {focusedNodeLabel !== null && (
                <button
                  type="button"
                  className={css.syncFilterPill}
                  onClick={() => setFocusedNodeId(null)}
                >
                  <span className={css.syncFilterPillText}>
                    {t("remotePeers.syncMesh.filterByHost", { name: focusedNodeLabel })}
                  </span>
                  <span className={css.syncFilterPillDivider} aria-hidden="true">
                    ·
                  </span>
                  <span className={css.syncFilterPillReset}>
                    {t("remotePeers.syncMesh.showAllLinks")}
                  </span>
                  <CloseIcon size={10} className={css.syncFilterPillIcon} />
                </button>
              )}
            </div>
            {candidateLinks.length > 0 && (
              <div className={css.syncLinksHeaderActions}>
                {allConnectableSelected ? (
                  <Button
                    variant="outline"
                    size="sm"
                    className={css.syncBulkSelectBtn}
                    data-active="true"
                    disabled={syncing}
                    onClick={handleClearSelection}
                  >
                    {t("remotePeers.syncMesh.topo.clear")}
                  </Button>
                ) : (
                  <>
                    {selectedCount > 0 && (
                      <Button
                        variant="ghost"
                        size="sm"
                        className={css.syncBulkClearBtn}
                        disabled={syncing}
                        onClick={handleClearSelection}
                      >
                        {t("remotePeers.syncMesh.topo.clear")}
                      </Button>
                    )}
                    <Button
                      variant="outline"
                      size="sm"
                      icon={<SelectAllIcon />}
                      className={css.syncBulkSelectBtn}
                      disabled={syncing || connectableLinks.length === 0}
                      onClick={handleSelectAllConnectable}
                    >
                      {connectableLinks.length > 0
                        ? t("remotePeers.syncMesh.topo.selectAll", {
                            count: connectableLinks.length,
                          })
                        : t("remotePeers.syncMesh.topo.selectAllEmpty")}
                    </Button>
                  </>
                )}
              </div>
            )}
          </div>

          {readyPeers.length === 0 ? (
            <div className={css.syncLinksEmpty}>
              <p className={css.meshEmptyHint}>{t("remotePeers.syncMesh.noReadyHosts")}</p>
            </div>
          ) : candidateLinks.length === 0 ? (
            <div className={css.syncLinksComplete}>
              <CheckMarkIcon className={css.syncLinksCompleteIcon} />
              <span className={css.syncLinksCompleteText}>
                {t("remotePeers.syncMesh.allConnected")}
              </span>
            </div>
          ) : visibleLinks.length === 0 && focusedNodeLabel !== null ? (
            <div className={css.syncLinksEmpty}>
              <p className={css.meshEmptyHint}>
                {t("remotePeers.syncMesh.noFilteredLinks", { name: focusedNodeLabel })}
              </p>
            </div>
          ) : (
            <div className={css.syncLinksList} role="list">
              {visibleLinks.map((row) => {
                const isSelected = effectiveSelectedKeys.has(row.key);
                const isHovered = hoveredLinkKey === row.key;
                const fromColor = resolveRemotePeerColor(row.fromPeer.hostId, row.fromPeer.color);
                const toPeer = row.toPeer;
                const toLabel = toPeer !== undefined ? toPeer.name : localLabel;
                const toColor =
                  toPeer !== undefined
                    ? resolveRemotePeerColor(toPeer.hostId, toPeer.color)
                    : undefined;
                const directionLabel = t("remotePeers.pairing.direction", {
                  target: row.fromPeer.name,
                  introduced: toLabel,
                });

                const totalChannelChoices = row.addressOptions.length + (row.isTargetSsh ? 1 : 0);
                const enablingRelay = toPeer !== undefined && enablingRelayIds.has(toPeer.peerId);
                const relayErrorEntry =
                  toPeer !== undefined ? relayErrors.get(toPeer.peerId) : undefined;
                const showRelayError =
                  relayErrorEntry !== undefined &&
                  (relayErrorEntry.linkKey === row.key ||
                    (relayErrorEntry.linkKey === undefined &&
                      visibleLinks.find((item) => item.to === row.to)?.key === row.key));

                let channelControl: ReactNode;
                if (row.to === "local" && selfState.status === "loading") {
                  channelControl = (
                    <span className={css.syncLinkMuted}>
                      {t("remotePeers.pairing.checkingSelf")}
                    </span>
                  );
                } else if (row.to === "local" && !hasSelfShare) {
                  channelControl = (
                    <div className={css.syncLinkLocalOff}>
                      <span className={css.syncLinkMuted}>
                        {t("remotePeers.syncMesh.localNoShareShort")}
                      </span>
                      <button
                        type="button"
                        className={css.inlineLinkButton}
                        disabled={syncing}
                        onClick={() => {
                          onClose();
                          onOpenShareTab();
                        }}
                      >
                        {t("remotePeers.syncMesh.localGoToShare")}
                      </button>
                    </div>
                  );
                } else if (totalChannelChoices >= 2) {
                  const selectOptions: SelectFieldOption[] = [
                    ...row.addressOptions.map((option) => ({
                      value: addressChannelValue(option.origin),
                      label: t(shareOriginKindLabel(option)),
                      description: option.hostLabel,
                    })),
                    ...(row.isTargetSsh
                      ? [
                          {
                            value: SSH_CHANNEL_VALUE,
                            label: t("remotePeers.syncMesh.channel.ssh"),
                            description: row.sshSupportedByInitiator
                              ? t("remotePeers.syncMesh.channel.sshDesc")
                              : t("remotePeers.syncMesh.channel.sshUnsupportedShort"),
                            icon: <LockIcon size={11} />,
                            ...(row.sshSupportedByInitiator ? {} : { disabled: true }),
                          },
                        ]
                      : []),
                  ];
                  channelControl = (
                    <SelectField
                      size="sm"
                      align="end"
                      side="top"
                      className={css.syncLinkChannelSelect}
                      ariaLabel={t("remotePeers.syncMesh.channelLabel", {
                        from: row.fromPeer.name,
                        to: toLabel,
                      })}
                      menuLabel={t("remotePeers.syncMesh.channelMenuHeader", {
                        target: toLabel,
                      })}
                      value={row.selectedChannelValue}
                      disabled={syncing}
                      options={selectOptions}
                      onChange={(nextValue) => handleLinkChannelChange(row.key, nextValue)}
                    />
                  );
                } else if (row.addressOptions.length === 1 && !row.isTargetSsh) {
                  const onlyOption = row.addressOptions[0]!;
                  channelControl = (
                    <span
                      className={css.syncLinkAddressTag}
                      title={shareOriginTitle(onlyOption, t)}
                    >
                      <span className={css.syncLinkAddressKind}>
                        {t(shareOriginKindLabel(onlyOption))}
                      </span>
                      <span className={css.syncLinkAddressSep} aria-hidden="true">
                        ·
                      </span>
                      <span className={css.syncLinkAddressHost}>{onlyOption.hostLabel}</span>
                    </span>
                  );
                } else if (row.isTargetSsh && toPeer !== undefined) {
                  channelControl = (
                    <div className={css.syncLinkSshControls}>
                      {row.sshUnsupported ? (
                        <span
                          className={css.syncLinkWarnText}
                          title={t("remotePeers.pairing.reason.sshUnsupported")}
                        >
                          {t("remotePeers.syncMesh.channel.sshUnsupportedShort")}
                        </span>
                      ) : (
                        <span
                          className={css.syncLinkSshPill}
                          title={t("remotePeers.syncMesh.channel.sshTooltip")}
                        >
                          <LockIcon size={10} />
                          <span>{t("remotePeers.syncMesh.channel.ssh")}</span>
                        </span>
                      )}
                      <button
                        type="button"
                        className={css.syncEnableRelayBtn}
                        disabled={syncing || enablingRelay}
                        aria-busy={enablingRelay}
                        onClick={() => void handleEnableRelay(toPeer, row.key)}
                      >
                        {enablingRelay && (
                          <span className={css.spinner} aria-hidden="true">
                            <IconLoadingOutlineRegular size={11} />
                          </span>
                        )}
                        <span>
                          {t(
                            enablingRelay
                              ? "remotePeers.syncMesh.enablingRelay"
                              : "remotePeers.syncMesh.enableRelay",
                          )}
                        </span>
                      </button>
                    </div>
                  );
                } else {
                  channelControl = (
                    <span className={css.syncLinkMuted}>
                      {t("remotePeers.syncMesh.channel.noAddress")}
                    </span>
                  );
                }

                return (
                  <div
                    key={row.key}
                    role="listitem"
                    className={css.syncLinkRow}
                    data-link-key={row.key}
                    data-selected={isSelected}
                    data-hovered={isHovered}
                    data-disabled={!row.connectable}
                    onMouseEnter={() => setHoveredLinkKey(row.key)}
                    onMouseLeave={() => {
                      setHoveredLinkKey((current) => (current === row.key ? null : current));
                    }}
                  >
                    <div className={css.syncLinkMain}>
                      <div
                        className={css.syncLinkPair}
                        data-clickable={row.connectable && !syncing}
                        onClick={(event) => {
                          if (!row.connectable || syncing) return;
                          const target = event.target as HTMLElement | null;
                          if (target?.closest("label, input, button")) return;
                          handleToggleLink(row.key);
                        }}
                      >
                        <Checkbox
                          checked={isSelected}
                          disabled={!row.connectable || syncing}
                          label={directionLabel}
                          className={css.syncLinkCheckbox}
                          onChange={(checked) => handleToggleLink(row.key, checked)}
                        />
                        <span className={css.syncLinkEndpoint}>
                          <span
                            className={`${css.colorDot} ${css.syncMiniColorDot}`}
                            data-color={fromColor}
                            aria-hidden="true"
                          />
                          <span className={css.syncLinkHostName} title={row.fromPeer.name}>
                            {row.fromPeer.name}
                          </span>
                        </span>
                        <LinkArrowIcon className={css.syncLinkArrow} />
                        <span className={css.syncLinkEndpoint}>
                          {toPeer === undefined ? (
                            <span className={css.syncMiniLocalBadge} aria-hidden="true">
                              <PlatformOsIcon platform={resolvedLocalPlatform} size={10} />
                            </span>
                          ) : (
                            <span
                              className={`${css.colorDot} ${css.syncMiniColorDot}`}
                              data-color={toColor}
                              aria-hidden="true"
                            />
                          )}
                          <span className={css.syncLinkHostName} title={toLabel}>
                            {toLabel}
                          </span>
                        </span>
                      </div>

                      <div className={css.syncLinkChannel}>
                        <span className={css.syncLinkTargetHint}>
                          {t("remotePeers.syncMesh.channelViaTarget", { target: toLabel })}
                        </span>
                        {channelControl}
                      </div>
                    </div>

                    {showRelayError && (
                      <p className={css.syncLinkInlineError} role="alert">
                        {relayErrorEntry.message}
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {error !== null && (
          <p className={css.error} role="alert">
            {error}
          </p>
        )}
      </div>
    </Modal>
  );
}
