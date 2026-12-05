/** Mutual pairing helpers, result feedback banner, and one-click mesh sync modal. */
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Button, IconLoadingOutlineRegular, Modal } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import {
  resolveRemotePeerColor,
  type RemotePeerBroadcastMode,
  type RemotePeerPairingReport,
  type RemotePeerPairingStatus,
  type RemotePeerPairingStep,
  type RemotePeerShareOriginKind,
  type WebNetworkAccessUrl,
} from "@codexhost/shared-contracts";
import { accessTokenApi, remotePeersApi } from "./api.ts";
import {
  BidirectionalIcon,
  CheckMarkIcon,
  CloseIcon,
  detectFallbackHostPlatform,
  LockIcon,
  PlatformOsIcon,
} from "./RemoteHostIcon.tsx";
import { SyncMeshTopology } from "./SyncMeshTopology.tsx";
import {
  isSshPeer,
  type RemotePeerSummaryWithSsh,
  type RemotePeerTransportKindWithSsh,
} from "./ssh-peer-contracts.ts";
import type { TopologyNodeId } from "./topology-geometry.ts";
import css from "./RemotePeersPanel.module.css";

export type RemotePeersTranslate = PropsLocale<"codexhostImport">["t"];
type Translate = RemotePeersTranslate;

export const TRANSPORT_LABEL: Record<RemotePeerTransportKindWithSsh, Parameters<Translate>[0]> = {
  relay: "remotePeers.transport.relay",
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

function shareOriginKindLabel(option: ShareableOriginOption): Parameters<Translate>[0] {
  if (option.kind !== "relay") return ORIGIN_KIND_LABEL[option.kind];
  return tryParseUrl(option.origin)?.hostname.endsWith(".r.chost.dev")
    ? "remotePeers.pairing.selfKind.officialRelay"
    : "remotePeers.pairing.selfKind.customRelay";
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
  const [state, setState] = useState<SelfShareOriginsState>({
    status: "loading",
    origins: [],
  });

  useEffect(() => {
    let cancelled = false;
    void accessTokenApi.get().then(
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
  }, []);

  return state;
}

function peerShareOptions(peer: RemotePeerSummaryWithSsh): ShareableOriginOption[] {
  const options = new Map<string, ShareableOriginOption>();
  for (const { origin, kind } of peer.shareOrigins ?? []) {
    const parsed = tryParseUrl(origin);
    if (!parsed || options.has(origin)) continue;
    options.set(origin, { origin, kind, hostLabel: parsed.host });
  }
  if (!isSshPeer(peer) && !options.has(peer.origin)) {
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
      <span className={css.selfOriginValue} title={active.origin}>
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
      <select
        id={selectId}
        aria-label={label === undefined ? t("remotePeers.syncMesh.broadcastAddress") : undefined}
        title={active.origin}
        className={css.selfOriginSelect}
        value={active.origin}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      >
        {origins.map((item) => (
          <option key={item.origin} value={item.origin}>
            {`${t(shareOriginKindLabel(item))} · ${item.hostLabel}`}
          </option>
        ))}
      </select>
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
      {expanded && (
        <ul className={css.pairingStepList}>
          {report.results.map((step, index) => (
            <PairingStepRow
              key={`${step.targetPeerId}-${step.introducedHost}-${String(index)}`}
              step={step}
              t={t}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

function ModePillGroup({
  peerName,
  isSsh,
  value,
  disabled,
  onChange,
  t,
}: {
  peerName: string;
  isSsh: boolean;
  value: RemotePeerBroadcastMode;
  disabled: boolean;
  onChange: (next: RemotePeerBroadcastMode) => void;
  t: Translate;
}): ReactNode {
  const options: ReadonlyArray<{
    value: RemotePeerBroadcastMode;
    label: string;
    ssh?: boolean;
  }> = isSsh
    ? [
        { value: "ssh", label: t("remotePeers.syncMesh.mode.ssh"), ssh: true },
        { value: "address", label: t("remotePeers.syncMesh.mode.address") },
        { value: "outbound-only", label: t("remotePeers.syncMesh.mode.outboundOnly") },
      ]
    : [
        { value: "address", label: t("remotePeers.syncMesh.mode.address") },
        { value: "outbound-only", label: t("remotePeers.syncMesh.mode.outboundOnly") },
      ];

  return (
    <div
      className={css.syncModePills}
      role="radiogroup"
      aria-label={t("remotePeers.syncMesh.modeGroupLabel", { name: peerName })}
    >
      {options.map((option) => {
        const active = value === option.value;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={active}
            className={css.syncModePill}
            data-active={active}
            data-mode={option.value}
            disabled={disabled}
            onClick={() => {
              if (!active) onChange(option.value);
            }}
          >
            {option.ssh === true && <LockIcon size={10} className={css.syncModePillIcon} />}
            <span>{option.label}</span>
          </button>
        );
      })}
    </div>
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
  const [includeSelf, setIncludeSelf] = useState(false);
  const [selfInitDone, setSelfInitDone] = useState(false);
  const [selectedSelfOrigin, setSelectedSelfOrigin] = useState<string | undefined>(undefined);
  const [localAttention, setLocalAttention] = useState(false);

  const [selectedPeerIds, setSelectedPeerIds] = useState<ReadonlySet<string>>(
    () => new Set(readyPeers.map((peer) => peer.peerId)),
  );
  const [selectedPeerModes, setSelectedPeerModes] = useState<
    ReadonlyMap<string, RemotePeerBroadcastMode>
  >(() => new Map());
  const [selectedPeerOrigins, setSelectedPeerOrigins] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  );
  const [enablingRelayIds, setEnablingRelayIds] = useState<ReadonlySet<string>>(() => new Set());
  const [relayErrors, setRelayErrors] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [hoveredNodeId, setHoveredNodeId] = useState<TopologyNodeId | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [report, setReport] = useState<RemotePeerPairingReport | null>(null);
  const [detailsExpanded, setDetailsExpanded] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (selfInitDone || selfState.status === "loading") return;
    setSelfInitDone(true);
    setIncludeSelf(selfState.origins.length > 0);
  }, [selfInitDone, selfState.origins.length, selfState.status]);

  const hasSelfShare = selfState.origins.length > 0;
  const effectiveSelfOrigin =
    selfState.origins.find((item) => item.origin === selectedSelfOrigin)?.origin ??
    selfState.origins[0]?.origin;
  const selectedReadyPeers = useMemo(
    () => readyPeers.filter((peer) => selectedPeerIds.has(peer.peerId)),
    [readyPeers, selectedPeerIds],
  );
  const selectedReadyIds = useMemo(
    () => selectedReadyPeers.map((peer) => peer.peerId),
    [selectedReadyPeers],
  );
  const effectiveIncludeSelf = includeSelf && hasSelfShare;
  const effectiveIncludeMesh = selectedReadyIds.length >= 2;

  const peerOptionsById = useMemo(
    () => new Map(enabledPeers.map((peer) => [peer.peerId, peerShareOptions(peer)])),
    [enabledPeers],
  );

  const peerHasShareOrigin = useMemo(
    () =>
      new Map(
        enabledPeers.map((peer) => [
          peer.peerId,
          (peerOptionsById.get(peer.peerId)?.length ?? 0) > 0,
        ]),
      ),
    [enabledPeers, peerOptionsById],
  );

  const resolvedPeerModes = useMemo(() => {
    const map = new Map<string, RemotePeerBroadcastMode>();
    for (const peer of enabledPeers) {
      const custom = selectedPeerModes.get(peer.peerId);
      map.set(peer.peerId, custom ?? "address");
    }
    return map;
  }, [enabledPeers, selectedPeerModes]);

  const allReadySelected =
    readyPeers.length > 0 &&
    selectedReadyIds.length === readyPeers.length &&
    (!hasSelfShare || includeSelf);

  const isCustomized =
    !allReadySelected ||
    selectedPeerModes.size > 0 ||
    selectedPeerOrigins.size > 0 ||
    selectedSelfOrigin !== undefined;

  const isRelayBusy = enablingRelayIds.size > 0;
  const canSync =
    !syncing &&
    !isRelayBusy &&
    selectedReadyIds.length >= 1 &&
    (effectiveIncludeSelf || effectiveIncludeMesh);

  const clearStaleReport = (): void => {
    if (report !== null) {
      setReport(null);
      setDetailsExpanded(false);
    }
  };

  const handleToggleLocal = (): void => {
    if (syncing) return;
    if (!hasSelfShare) {
      setLocalAttention(true);
      return;
    }
    clearStaleReport();
    setIncludeSelf((current) => !current);
  };

  const handleTogglePeer = (peerId: string): void => {
    if (syncing) return;
    clearStaleReport();
    setSelectedPeerIds((current) => {
      const next = new Set(current);
      if (next.has(peerId)) next.delete(peerId);
      else next.add(peerId);
      return next;
    });
  };

  const handleSelectAll = (): void => {
    if (syncing) return;
    clearStaleReport();
    if (hasSelfShare) setIncludeSelf(true);
    setSelectedPeerIds(new Set(readyPeers.map((peer) => peer.peerId)));
  };

  const handleReset = (): void => {
    if (syncing || isRelayBusy) return;
    clearStaleReport();
    setIncludeSelf(hasSelfShare);
    setSelectedSelfOrigin(undefined);
    setSelectedPeerIds(new Set(readyPeers.map((peer) => peer.peerId)));
    setSelectedPeerModes(new Map());
    setSelectedPeerOrigins(new Map());
    setRelayErrors(new Map());
    setLocalAttention(false);
  };

  const handlePeerModeChange = (peerId: string, mode: RemotePeerBroadcastMode): void => {
    if (syncing) return;
    clearStaleReport();
    setSelectedPeerModes((current) => {
      const next = new Map(current);
      if (mode === "address") next.delete(peerId);
      else next.set(peerId, mode);
      return next;
    });
  };

  const handlePeerOriginChange = (peerId: string, origin: string): void => {
    if (syncing) return;
    clearStaleReport();
    setSelectedPeerOrigins((current) => new Map(current).set(peerId, origin));
  };

  const handleEnableRelay = async (peer: RemotePeerSummaryWithSsh): Promise<void> => {
    if (syncing || enablingRelayIds.has(peer.peerId)) return;
    setEnablingRelayIds((current) => new Set(current).add(peer.peerId));
    setRelayErrors((current) => {
      if (!current.has(peer.peerId)) return current;
      const next = new Map(current);
      next.delete(peer.peerId);
      return next;
    });
    try {
      const result = await remotePeersApi.enableRelay({ peerId: peer.peerId });
      if (!result.ok) {
        setRelayErrors((current) =>
          new Map(current).set(
            peer.peerId,
            result.error ?? t("remotePeers.syncMesh.enableRelayFailed"),
          ),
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
        setSelectedPeerOrigins((current) => new Map(current).set(peer.peerId, nextOrigin));
      }
      setSelectedPeerModes((current) => new Map(current).set(peer.peerId, "address"));
      clearStaleReport();
    } catch (cause) {
      setRelayErrors((current) => new Map(current).set(peer.peerId, errorMessageOf(cause)));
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
    try {
      const peerModeEntries: Array<readonly [string, RemotePeerBroadcastMode]> = [];
      const peerOriginEntries: Array<readonly [string, string]> = [];
      if (effectiveIncludeMesh) {
        for (const peer of selectedReadyPeers) {
          const mode = resolvedPeerModes.get(peer.peerId) ?? "address";
          peerModeEntries.push([peer.peerId, mode]);
          if (mode === "address") {
            const options = peerOptionsById.get(peer.peerId) ?? [];
            const preferred = selectedPeerOrigins.get(peer.peerId);
            const matched = options.find((item) => item.origin === preferred)?.origin;
            if (matched !== undefined) {
              peerOriginEntries.push([peer.peerId, matched]);
            }
          }
        }
      }

      const result = await remotePeersApi.syncMesh({
        peerIds: selectedReadyIds,
        includeSelf: effectiveIncludeSelf,
        includeMesh: effectiveIncludeMesh,
        ...(peerModeEntries.length > 0 ? { peerModes: Object.fromEntries(peerModeEntries) } : {}),
        ...(peerOriginEntries.length > 0
          ? { peerOrigins: Object.fromEntries(peerOriginEntries) }
          : {}),
        ...(effectiveIncludeSelf && effectiveSelfOrigin !== undefined
          ? { selfOrigin: effectiveSelfOrigin }
          : {}),
      });
      setReport(result);
      setDetailsExpanded(summarizePairingReport(result).tone === "error");
      setPeerOverrides(new Map());
      await onSynced(result);
    } catch (cause) {
      setError(t("remotePeers.actionFailed", { message: errorMessageOf(cause) }));
    } finally {
      setSyncing(false);
    }
  };

  const reportSummary = report !== null ? summarizePairingReport(report) : null;
  const resolvedLocalPlatform = localPlatform ?? detectFallbackHostPlatform();
  const showLocalConfigRow =
    effectiveIncludeSelf || localAttention || (selfState.status === "ready" && !hasSelfShare);
  const participatingCount = selectedReadyPeers.length + (effectiveIncludeSelf ? 1 : 0);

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
          <>
            <Button
              variant="outline"
              size="sm"
              disabled={!canSync}
              aria-busy={syncing}
              onClick={() => void handleSync()}
            >
              {t(syncing ? "remotePeers.syncMesh.syncing" : "remotePeers.syncMesh.syncAgain")}
            </Button>
            <Button variant="primary" size="sm" disabled={syncing} onClick={onClose}>
              {t("remotePeers.syncMesh.done")}
            </Button>
          </>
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
              {t(syncing ? "remotePeers.syncMesh.syncing" : "remotePeers.syncMesh.start")}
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
            hasSelfShare={hasSelfShare}
            includeSelf={includeSelf}
            selectedPeerIds={selectedPeerIds}
            peerModes={resolvedPeerModes}
            peerHasShareOrigin={peerHasShareOrigin}
            report={report}
            hoveredNodeId={hoveredNodeId}
            onHoverNode={setHoveredNodeId}
            onToggleLocal={handleToggleLocal}
            onTogglePeer={handleTogglePeer}
            onSelectAll={handleSelectAll}
            onReset={handleReset}
            canSelectAll={!allReadySelected && readyPeers.length > 0}
            canReset={!isRelayBusy && isCustomized && readyPeers.length > 0}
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
            {detailsExpanded && (
              <ul className={`${css.pairingStepList} ${css.syncResultStepList}`}>
                {report.results.map((step, index) => (
                  <PairingStepRow
                    key={`${step.targetPeerId}-${step.introducedHost}-${String(index)}`}
                    step={step}
                    t={t}
                  />
                ))}
              </ul>
            )}
          </div>
        )}

        <section
          className={css.syncConfigSection}
          aria-label={t("remotePeers.syncMesh.configTitle")}
        >
          <div className={css.syncConfigHeader}>
            <span className={css.syncConfigTitle}>{t("remotePeers.syncMesh.configTitle")}</span>
            <span className={css.syncConfigCount}>
              {t("remotePeers.syncMesh.configCount", { count: participatingCount })}
            </span>
          </div>

          {readyPeers.length === 0 ? (
            <div className={css.syncConfigEmpty}>
              <p className={css.meshEmptyHint}>{t("remotePeers.syncMesh.noReadyHosts")}</p>
            </div>
          ) : !showLocalConfigRow && selectedReadyPeers.length === 0 ? (
            <div className={css.syncConfigEmpty}>
              <p className={css.meshEmptyHint}>
                {t("remotePeers.syncMesh.topo.emptySelectionHint")}
              </p>
            </div>
          ) : (
            <div className={css.syncConfigList}>
              {showLocalConfigRow && (
                <div
                  className={css.syncConfigRow}
                  data-node-id="local"
                  data-active={hoveredNodeId === "local" || localAttention}
                  onMouseEnter={() => setHoveredNodeId("local")}
                  onMouseLeave={() => {
                    if (hoveredNodeId === "local") setHoveredNodeId(null);
                  }}
                >
                  <div className={css.syncConfigRowTop}>
                    <div className={css.syncConfigIdentity}>
                      <span className={css.syncLocalMiniBadge} aria-hidden="true">
                        <PlatformOsIcon platform={resolvedLocalPlatform} size={11} />
                      </span>
                      <span className={css.syncConfigName}>
                        {t("remotePeers.pairing.localHost")}
                      </span>
                    </div>
                    {selfState.status === "loading" ? (
                      <span className={css.syncConfigMuted}>
                        {t("remotePeers.pairing.checkingSelf")}
                      </span>
                    ) : !hasSelfShare ? (
                      <div className={css.syncLocalNoShareInline}>
                        <span className={css.syncConfigMuted}>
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
                          {t("remotePeers.pairing.goToShare")}
                        </button>
                      </div>
                    ) : selfState.origins.length === 1 ? (
                      <ShareOriginPicker
                        origins={selfState.origins}
                        value={effectiveSelfOrigin}
                        onChange={(origin) => {
                          clearStaleReport();
                          setSelectedSelfOrigin(origin);
                        }}
                        disabled={syncing}
                        t={t}
                      />
                    ) : null}
                  </div>
                  {hasSelfShare && selfState.origins.length >= 2 && (
                    <div className={css.syncConfigDetail}>
                      <ShareOriginPicker
                        origins={selfState.origins}
                        value={effectiveSelfOrigin}
                        onChange={(origin) => {
                          clearStaleReport();
                          setSelectedSelfOrigin(origin);
                        }}
                        disabled={syncing}
                        t={t}
                      />
                    </div>
                  )}
                </div>
              )}

              {selectedReadyPeers.map((peer) => {
                const sshPeer = isSshPeer(peer);
                const peerColor = resolveRemotePeerColor(peer.hostId, peer.color);
                const mode = resolvedPeerModes.get(peer.peerId) ?? "address";
                const options = peerOptionsById.get(peer.peerId) ?? [];
                const activeOrigin =
                  selectedPeerOrigins.get(peer.peerId) ??
                  (sshPeer ? options[0]?.origin : peer.origin);
                const enablingRelay = enablingRelayIds.has(peer.peerId);
                const relayError = relayErrors.get(peer.peerId);
                const unsupportedSshTargets =
                  sshPeer && mode === "ssh" && effectiveIncludeMesh
                    ? selectedReadyPeers.filter(
                        (other) =>
                          other.peerId !== peer.peerId && other.supportsSshPeerPairing === false,
                      )
                    : [];

                return (
                  <div
                    key={peer.peerId}
                    className={css.syncConfigRow}
                    data-node-id={peer.peerId}
                    data-active={hoveredNodeId === peer.peerId}
                    onMouseEnter={() => setHoveredNodeId(peer.peerId)}
                    onMouseLeave={() => {
                      if (hoveredNodeId === peer.peerId) setHoveredNodeId(null);
                    }}
                  >
                    <div className={css.syncConfigRowTop}>
                      <div className={css.syncConfigIdentity}>
                        <span
                          className={css.colorDot}
                          data-color={peerColor}
                          data-state={peer.state}
                          aria-hidden="true"
                        />
                        <span className={css.syncConfigName}>{peer.name}</span>
                        {sshPeer && (
                          <span className={css.sshTransportBadge} data-transport="ssh">
                            <LockIcon size={9} />
                            <span>{t(TRANSPORT_LABEL.ssh)}</span>
                          </span>
                        )}
                      </div>

                      {effectiveIncludeMesh ? (
                        <ModePillGroup
                          peerName={peer.name}
                          isSsh={sshPeer}
                          value={mode}
                          disabled={syncing || enablingRelay}
                          onChange={(nextMode) => handlePeerModeChange(peer.peerId, nextMode)}
                          t={t}
                        />
                      ) : (
                        <span className={css.syncConfigMuted}>
                          {t("remotePeers.syncMesh.connectToLocalOnly")}
                        </span>
                      )}
                    </div>

                    {effectiveIncludeMesh && (
                      <div className={css.syncConfigDetail}>
                        {mode === "ssh" && (
                          <>
                            <div className={css.syncSshHintRow}>
                              <LockIcon size={11} className={css.syncSshHintIcon} />
                              <span>{t("remotePeers.syncMesh.sshModeHint")}</span>
                            </div>
                            {unsupportedSshTargets.length > 0 && (
                              <p className={css.syncInlineWarn} role="status">
                                {t("remotePeers.syncMesh.sshUnsupportedTargets", {
                                  names: unsupportedSshTargets
                                    .map((item) => item.name)
                                    .join(t("remotePeers.topology.listSeparator")),
                                })}
                              </p>
                            )}
                          </>
                        )}

                        {mode === "address" && (
                          <>
                            {options.length > 0 ? (
                              <ShareOriginPicker
                                origins={options}
                                value={activeOrigin}
                                onChange={(origin) => handlePeerOriginChange(peer.peerId, origin)}
                                disabled={syncing}
                                t={t}
                              />
                            ) : (
                              <div className={css.syncNoAddressRow}>
                                <span className={css.syncConfigMuted}>
                                  {t("remotePeers.syncMesh.noShareAddress")}
                                </span>
                                <button
                                  type="button"
                                  className={css.syncEnableRelayBtn}
                                  disabled={syncing || enablingRelay}
                                  aria-busy={enablingRelay}
                                  onClick={() => void handleEnableRelay(peer)}
                                >
                                  {enablingRelay && (
                                    <span className={css.spinner} aria-hidden="true">
                                      <IconLoadingOutlineRegular size={12} />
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
                            )}
                            {relayError !== undefined && (
                              <p className={css.syncInlineError} role="alert">
                                {relayError}
                              </p>
                            )}
                          </>
                        )}

                        {mode === "outbound-only" && (
                          <span className={css.syncConfigMuted}>
                            {t("remotePeers.syncMesh.outboundOnlyModeHint")}
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {readyPeers.length > 0 && !canSync && !syncing && !isRelayBusy && (
          <p className={css.hint}>
            {selectedReadyIds.length === 1 && !effectiveIncludeSelf
              ? t("remotePeers.syncMesh.singleHostHint")
              : t("remotePeers.syncMesh.nothingSelected")}
          </p>
        )}

        {error !== null && (
          <p className={css.error} role="alert">
            {error}
          </p>
        )}
      </div>
    </Modal>
  );
}
