/** Interactive click-to-select topology preview and result view for SyncMeshModal. */
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  resolveRemotePeerColor,
  type RemotePeerBroadcastMode,
  type RemotePeerColor,
  type RemotePeerPairingReport,
} from "@codexhost/shared-contracts";
import {
  CheckMarkIcon,
  detectFallbackHostPlatform,
  hostPlatformLabel,
  normalizeHostPlatform,
  PlatformOsIcon,
} from "./RemoteHostIcon.tsx";
import type { RemotePeersTranslate as Translate } from "./RemotePeerPairing.tsx";
import { isSshPeer, type RemotePeerSummaryWithSsh } from "./ssh-peer-contracts.ts";
import {
  clampPosition,
  computeCurvedArc,
  defaultRatioPosition,
  topologyEdgeKey,
  type NodeBox,
  type Point2D,
  type TopologyNodeId,
} from "./topology-geometry.ts";
import css from "./RemotePeersPanel.module.css";

const MAX_SHOWN_PEERS = 8;
const TWIN_ARC_BOW_PX = 16;

type MeshEdgeKind =
  | "existing"
  | "offline"
  | "planned-address"
  | "planned-ssh"
  | "planned-ssh-warn"
  | "result-added"
  | "result-existing"
  | "result-skipped"
  | "result-failed";

interface SyncNodeSpec {
  id: TopologyNodeId;
  label: string;
  isLocal: boolean;
  isSsh: boolean;
  color?: RemotePeerColor;
  platform?: string;
  connected: boolean;
  eligible: boolean;
  selected: boolean;
  unavailableReason?: string;
  mode?: RemotePeerBroadcastMode;
  canAcceptIncoming: boolean;
}

interface RenderedArc {
  key: string;
  from: TopologyNodeId;
  to: TopologyNodeId;
  kind: MeshEdgeKind;
  mutual: boolean;
  pathD: string;
  mid: Point2D;
  endChevron: string;
  startChevron?: string;
}

function modalStageHeightFor(totalNodes: number, compact: boolean): number {
  if (totalNodes <= 2) return compact ? 114 : 122;
  if (totalNodes === 3) return compact ? 168 : 178;
  if (totalNodes === 4) return compact ? 196 : 206;
  if (totalNodes <= 6) return compact ? 218 : 230;
  return compact ? 238 : 250;
}

function isMeshEligible(peer: RemotePeerSummaryWithSsh): boolean {
  return peer.enabled && peer.state === "connected" && peer.supportsPeerPairing !== false;
}

export function SyncMeshTopology({
  peers,
  localPlatform,
  hasSelfShare,
  includeSelf,
  selectedPeerIds,
  peerModes,
  peerHasShareOrigin,
  report,
  hoveredNodeId,
  onHoverNode,
  onToggleLocal,
  onTogglePeer,
  onSelectAll,
  onReset,
  canSelectAll,
  canReset,
  disabled,
  t,
}: {
  peers: readonly RemotePeerSummaryWithSsh[];
  localPlatform?: string;
  hasSelfShare: boolean;
  includeSelf: boolean;
  selectedPeerIds: ReadonlySet<string>;
  peerModes: ReadonlyMap<string, RemotePeerBroadcastMode>;
  peerHasShareOrigin: ReadonlyMap<string, boolean>;
  report: RemotePeerPairingReport | null;
  hoveredNodeId: TopologyNodeId | null;
  onHoverNode: (id: TopologyNodeId | null) => void;
  onToggleLocal: () => void;
  onTogglePeer: (peerId: string) => void;
  onSelectAll: () => void;
  onReset: () => void;
  canSelectAll: boolean;
  canReset: boolean;
  disabled: boolean;
  t: Translate;
}): ReactNode {
  const glowFilterId = useId();
  const stageRef = useRef<HTMLDivElement | null>(null);
  const nodeRefs = useRef<Map<TopologyNodeId, HTMLButtonElement>>(new Map());
  const [stageWidth, setStageWidth] = useState(540);
  const [measuredSizes, setMeasuredSizes] = useState<Record<string, { hx: number; hy: number }>>(
    {},
  );

  const enabledPeers = useMemo(() => peers.filter((peer) => peer.enabled), [peers]);
  const shownPeers = useMemo(() => enabledPeers.slice(0, MAX_SHOWN_PEERS), [enabledPeers]);
  const overflowPeers = useMemo(() => enabledPeers.slice(MAX_SHOWN_PEERS), [enabledPeers]);
  const overflowCount = overflowPeers.length;
  const localLabel = t("remotePeers.pairing.localHost");
  const resolvedLocalPlatform = localPlatform ?? detectFallbackHostPlatform();
  const effectiveIncludeSelf = includeSelf && hasSelfShare;

  const buildPeerNodeSpec = useCallback(
    (peer: RemotePeerSummaryWithSsh): SyncNodeSpec => {
      const eligible = isMeshEligible(peer);
      const mode = peerModes.get(peer.peerId) ?? "address";
      const unavailableReason =
        peer.state !== "connected"
          ? t("remotePeers.syncMesh.hostNotConnected")
          : peer.supportsPeerPairing === false
            ? t("remotePeers.syncMesh.hostUnsupported")
            : undefined;
      const canAcceptIncoming =
        mode === "ssh"
          ? true
          : mode === "address"
            ? peerHasShareOrigin.get(peer.peerId) === true
            : false;
      return {
        id: peer.peerId,
        label: peer.name,
        isLocal: false,
        isSsh: isSshPeer(peer),
        color: resolveRemotePeerColor(peer.hostId, peer.color),
        ...(peer.platform ? { platform: peer.platform } : {}),
        connected: peer.state === "connected",
        eligible,
        selected: eligible && selectedPeerIds.has(peer.peerId),
        ...(unavailableReason !== undefined ? { unavailableReason } : {}),
        mode,
        canAcceptIncoming,
      };
    },
    [peerHasShareOrigin, peerModes, selectedPeerIds, t],
  );

  const nodeSpecs = useMemo<SyncNodeSpec[]>(
    () => [
      {
        id: "local",
        label: localLabel,
        isLocal: true,
        isSsh: false,
        ...(resolvedLocalPlatform ? { platform: resolvedLocalPlatform } : {}),
        connected: true,
        eligible: true,
        selected: effectiveIncludeSelf,
        canAcceptIncoming: hasSelfShare,
      },
      ...shownPeers.map(buildPeerNodeSpec),
    ],
    [
      buildPeerNodeSpec,
      effectiveIncludeSelf,
      hasSelfShare,
      localLabel,
      resolvedLocalPlatform,
      shownPeers,
    ],
  );

  const overflowSpecs = useMemo<SyncNodeSpec[]>(
    () => overflowPeers.map(buildPeerNodeSpec),
    [buildPeerNodeSpec, overflowPeers],
  );

  const compact = stageWidth < 430;
  const stageHeight = modalStageHeightFor(nodeSpecs.length, compact);

  useEffect(() => {
    const el = stageRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const syncWidth = () => {
      const next = Math.round(el.getBoundingClientRect().width);
      if (next > 0) setStageWidth(next);
    };
    syncWidth();
    const observer = new ResizeObserver(syncWidth);
    observer.observe(el);
    return () => observer.disconnect();
  }, [enabledPeers.length]);

  const measureNodes = useCallback(() => {
    const next: Record<string, { hx: number; hy: number }> = {};
    for (const spec of nodeSpecs) {
      const el = nodeRefs.current.get(spec.id);
      if (!el) continue;
      const hx = el.offsetWidth / 2;
      const hy = el.offsetHeight / 2;
      if (hx <= 0 || hy <= 0) continue;
      next[spec.id] = { hx, hy };
    }
    setMeasuredSizes((prev) => {
      const prevKeys = Object.keys(prev);
      const nextKeys = Object.keys(next);
      if (prevKeys.length !== nextKeys.length) return next;
      for (const key of nextKeys) {
        const a = prev[key];
        const b = next[key];
        if (!a || !b || Math.abs(a.hx - b.hx) > 0.5 || Math.abs(a.hy - b.hy) > 0.5) {
          return next;
        }
      }
      return prev;
    });
  }, [nodeSpecs]);

  useLayoutEffect(() => {
    measureNodes();
  }, [measureNodes, stageWidth]);

  const nodeBoxes = useMemo(() => {
    const map = new Map<TopologyNodeId, NodeBox>();
    const total = nodeSpecs.length;
    for (let i = 0; i < total; i += 1) {
      const spec = nodeSpecs[i]!;
      const measured = measuredSizes[spec.id];
      const hx = measured?.hx ?? (spec.isLocal ? 42 : 58);
      const hy = measured?.hy ?? 16;
      const ratio = defaultRatioPosition(i, total);
      const clamped = clampPosition(
        ratio.rx * stageWidth,
        ratio.ry * stageHeight,
        stageWidth,
        stageHeight,
        hx,
        hy,
      );
      map.set(spec.id, { cx: clamped.x, cy: clamped.y, hx, hy });
    }
    return map;
  }, [measuredSizes, nodeSpecs, stageHeight, stageWidth]);

  const { edgeKindByKey, previewCounts, resultCounts } = useMemo(() => {
    const shownIds = new Set<TopologyNodeId>(["local", ...shownPeers.map((peer) => peer.peerId)]);
    const enabledIds = new Set<TopologyNodeId>([
      "local",
      ...enabledPeers.map((peer) => peer.peerId),
    ]);
    const kinds = new Map<string, MeshEdgeKind>();
    const allExisting = new Set<string>();

    // Baseline existing edges
    for (const peer of enabledPeers) {
      const connected = peer.state === "connected";
      const inShown = shownIds.has(peer.peerId);
      if (inShown) {
        kinds.set(topologyEdgeKey("local", peer.peerId), connected ? "existing" : "offline");
      }
      if (connected && peer.pairedBack === true) {
        const key = topologyEdgeKey(peer.peerId, "local");
        allExisting.add(key);
        if (inShown) kinds.set(key, "existing");
      }
      if (connected && peer.linkedPeerIds !== undefined) {
        for (const targetPeerId of peer.linkedPeerIds) {
          if (targetPeerId === peer.peerId || !enabledIds.has(targetPeerId)) continue;
          const key = topologyEdgeKey(peer.peerId, targetPeerId);
          allExisting.add(key);
          if (inShown && shownIds.has(targetPeerId)) {
            kinds.set(key, "existing");
          }
        }
      }
    }

    let plannedAddress = 0;
    let plannedSsh = 0;
    let plannedSshWarn = 0;
    let resultOk = 0;
    let resultSkipped = 0;
    let resultFailed = 0;

    if (report !== null) {
      for (const step of report.results) {
        const from = step.targetPeerId;
        const to = step.introducedHost;
        const key = topologyEdgeKey(from, to);
        const visible = shownIds.has(from) && shownIds.has(to);
        if (step.status === "added" || step.status === "updated") {
          if (visible) kinds.set(key, "result-added");
          resultOk += 1;
        } else if (step.status === "existing") {
          if (visible) kinds.set(key, "result-existing");
          resultOk += 1;
        } else if (step.status === "skipped") {
          if (visible && kinds.get(key) !== "existing") {
            kinds.set(key, "result-skipped");
          }
          resultSkipped += 1;
        } else {
          if (visible) kinds.set(key, "result-failed");
          resultFailed += 1;
        }
      }
    } else {
      const selectedAll = enabledPeers.filter(
        (peer) => isMeshEligible(peer) && selectedPeerIds.has(peer.peerId),
      );
      if (effectiveIncludeSelf) {
        for (const peer of selectedAll) {
          const key = topologyEdgeKey(peer.peerId, "local");
          if (!allExisting.has(key)) {
            if (shownIds.has(peer.peerId)) kinds.set(key, "planned-address");
            plannedAddress += 1;
          }
        }
      }
      if (selectedAll.length >= 2) {
        for (const source of selectedAll) {
          for (const introduced of selectedAll) {
            if (source.peerId === introduced.peerId) continue;
            const key = topologyEdgeKey(source.peerId, introduced.peerId);
            if (allExisting.has(key)) continue;
            const visible = shownIds.has(source.peerId) && shownIds.has(introduced.peerId);
            const mode = peerModes.get(introduced.peerId) ?? "address";
            if (mode === "outbound-only") continue;
            if (mode === "ssh") {
              if (source.supportsSshPeerPairing === false) {
                if (visible) kinds.set(key, "planned-ssh-warn");
                plannedSshWarn += 1;
              } else {
                if (visible) kinds.set(key, "planned-ssh");
                plannedSsh += 1;
              }
            } else if (peerHasShareOrigin.get(introduced.peerId) === true) {
              if (visible) kinds.set(key, "planned-address");
              plannedAddress += 1;
            }
          }
        }
      }
    }

    return {
      edgeKindByKey: kinds,
      previewCounts: {
        address: plannedAddress,
        ssh: plannedSsh,
        sshWarn: plannedSshWarn,
        totalNew: plannedAddress + plannedSsh + plannedSshWarn,
      },
      resultCounts: { ok: resultOk, skipped: resultSkipped, failed: resultFailed },
    };
  }, [
    effectiveIncludeSelf,
    enabledPeers,
    peerHasShareOrigin,
    peerModes,
    report,
    selectedPeerIds,
    shownPeers,
  ]);

  const renderedArcs = useMemo<RenderedArc[]>(() => {
    const arcs: RenderedArc[] = [];
    const centerX = stageWidth / 2;
    const centerY = stageHeight / 2;
    const ids = nodeSpecs.map((spec) => spec.id);

    for (let i = 0; i < ids.length; i += 1) {
      for (let j = i + 1; j < ids.length; j += 1) {
        const a = ids[i]!;
        const b = ids[j]!;
        const fwd = edgeKindByKey.get(topologyEdgeKey(a, b));
        const rev = edgeKindByKey.get(topologyEdgeKey(b, a));
        if (fwd === undefined && rev === undefined) continue;

        const boxA = nodeBoxes.get(a);
        const boxB = nodeBoxes.get(b);
        if (!boxA || !boxB) continue;

        if (fwd !== undefined && rev !== undefined && fwd === rev) {
          const geom = computeCurvedArc(boxA, boxB, centerX, centerY);
          if (!geom) continue;
          arcs.push({
            key: `${a}|${b}|mutual`,
            from: a,
            to: b,
            kind: fwd,
            mutual: true,
            pathD: geom.pathD,
            mid: geom.mid,
            endChevron: geom.endChevron,
            startChevron: geom.startChevron,
          });
        } else if (fwd !== undefined && rev === undefined) {
          const geom = computeCurvedArc(boxA, boxB, centerX, centerY);
          if (!geom) continue;
          arcs.push({
            key: `${a}->${b}`,
            from: a,
            to: b,
            kind: fwd,
            mutual: false,
            pathD: geom.pathD,
            mid: geom.mid,
            endChevron: geom.endChevron,
          });
        } else if (fwd === undefined && rev !== undefined) {
          const geom = computeCurvedArc(boxB, boxA, centerX, centerY);
          if (!geom) continue;
          arcs.push({
            key: `${b}->${a}`,
            from: b,
            to: a,
            kind: rev,
            mutual: false,
            pathD: geom.pathD,
            mid: geom.mid,
            endChevron: geom.endChevron,
          });
        } else if (fwd !== undefined && rev !== undefined) {
          const geomFwd = computeCurvedArc(boxA, boxB, centerX, centerY, TWIN_ARC_BOW_PX);
          const geomRev = computeCurvedArc(boxB, boxA, centerX, centerY, TWIN_ARC_BOW_PX);
          if (geomFwd) {
            arcs.push({
              key: `${a}->${b}`,
              from: a,
              to: b,
              kind: fwd,
              mutual: false,
              pathD: geomFwd.pathD,
              mid: geomFwd.mid,
              endChevron: geomFwd.endChevron,
            });
          }
          if (geomRev) {
            arcs.push({
              key: `${b}->${a}`,
              from: b,
              to: a,
              kind: rev,
              mutual: false,
              pathD: geomRev.pathD,
              mid: geomRev.mid,
              endChevron: geomRev.endChevron,
            });
          }
        }
      }
    }

    // Paint planned / result edges on top of baseline existing lines
    const rank = (kind: MeshEdgeKind): number => {
      switch (kind) {
        case "offline":
          return 0;
        case "result-skipped":
          return 1;
        case "existing":
          return 2;
        case "result-existing":
          return 3;
        case "planned-address":
          return 4;
        case "planned-ssh":
          return 5;
        case "planned-ssh-warn":
          return 6;
        case "result-added":
          return 7;
        case "result-failed":
          return 8;
      }
    };
    arcs.sort((left, right) => rank(left.kind) - rank(right.kind));
    return arcs;
  }, [edgeKindByKey, nodeBoxes, nodeSpecs, stageHeight, stageWidth]);

  const allNodeSpecs = useMemo(
    () => (overflowSpecs.length === 0 ? nodeSpecs : [...nodeSpecs, ...overflowSpecs]),
    [nodeSpecs, overflowSpecs],
  );

  const nodeSpecById = useMemo(
    () => new Map<TopologyNodeId, SyncNodeSpec>(allNodeSpecs.map((spec) => [spec.id, spec])),
    [allNodeSpecs],
  );

  const selectedCount = useMemo(
    () => allNodeSpecs.filter((spec) => spec.selected).length,
    [allNodeSpecs],
  );

  const hasAnySshPlanned = previewCounts.ssh > 0 || previewCounts.sshWarn > 0;
  const hasAnyOutboundOnly = useMemo(
    () => allNodeSpecs.some((spec) => !spec.isLocal && spec.selected && !spec.canAcceptIncoming),
    [allNodeSpecs],
  );

  const footerText = useMemo(() => {
    if (hoveredNodeId !== null) {
      const hovered = nodeSpecById.get(hoveredNodeId);
      if (hovered) {
        if (hovered.isLocal) {
          if (!hasSelfShare) return t("remotePeers.syncMesh.topo.hoverLocalNoShare");
          return t(
            hovered.selected
              ? "remotePeers.syncMesh.topo.hoverLocalSelected"
              : "remotePeers.syncMesh.topo.hoverLocalUnselected",
          );
        }
        if (!hovered.eligible && hovered.unavailableReason !== undefined) {
          return `${hovered.label} · ${hovered.unavailableReason}`;
        }
        return t(
          hovered.selected
            ? "remotePeers.syncMesh.topo.hoverSelected"
            : "remotePeers.syncMesh.topo.hoverUnselected",
          { name: hovered.label },
        );
      }
    }

    if (report !== null) {
      return t("remotePeers.syncMesh.topo.afterSyncHint");
    }

    if (selectedCount === 0) {
      return t("remotePeers.syncMesh.topo.emptySelectionHint");
    }

    if (previewCounts.totalNew === 0) {
      return t("remotePeers.syncMesh.topo.previewNoNew", { nodes: selectedCount });
    }

    if (previewCounts.ssh + previewCounts.sshWarn > 0) {
      return t("remotePeers.syncMesh.topo.previewWithSsh", {
        nodes: selectedCount,
        added: previewCounts.totalNew,
        ssh: previewCounts.ssh + previewCounts.sshWarn,
      });
    }

    return t("remotePeers.syncMesh.topo.previewSummary", {
      nodes: selectedCount,
      added: previewCounts.totalNew,
    });
  }, [hasSelfShare, hoveredNodeId, nodeSpecById, previewCounts, report, selectedCount, t]);

  const showResultLegend = report !== null;

  return (
    <section
      className={css.syncTopologyCard}
      aria-label={t("remotePeers.topology.title")}
      data-sync-mesh-topology
    >
      <div className={css.syncTopologyHeader}>
        <div className={css.syncTopologyLegend} aria-hidden="true">
          {showResultLegend ? (
            <>
              <span className={css.syncLegendItem}>
                <span className={css.syncLegendSwatch} data-kind="result-added" />
                <span>{t("remotePeers.syncMesh.legend.connected")}</span>
              </span>
              {resultCounts.skipped > 0 && (
                <span className={css.syncLegendItem}>
                  <span className={css.syncLegendSwatch} data-kind="result-skipped" />
                  <span>{t("remotePeers.pairing.status.skipped")}</span>
                </span>
              )}
              {resultCounts.failed > 0 && (
                <span className={css.syncLegendItem}>
                  <span className={css.syncLegendSwatch} data-kind="result-failed" />
                  <span>{t("remotePeers.pairing.status.failed")}</span>
                </span>
              )}
            </>
          ) : (
            <>
              <span className={css.syncLegendItem}>
                <span className={css.syncLegendSwatch} data-kind="existing" />
                <span>{t("remotePeers.syncMesh.legend.existing")}</span>
              </span>
              <span className={css.syncLegendItem}>
                <span className={css.syncLegendSwatch} data-kind="planned-address" />
                <span>{t("remotePeers.syncMesh.legend.planned")}</span>
              </span>
              {(hasAnySshPlanned || shownPeers.some((peer) => isSshPeer(peer))) && (
                <span className={css.syncLegendItem}>
                  <span className={css.syncLegendSwatch} data-kind="planned-ssh" />
                  <span>{t("remotePeers.syncMesh.legend.ssh")}</span>
                </span>
              )}
              {hasAnyOutboundOnly && (
                <span className={css.syncLegendItem}>
                  <span className={css.syncLegendArrow}>→</span>
                  <span>{t("remotePeers.syncMesh.legend.outboundOnly")}</span>
                </span>
              )}
            </>
          )}
        </div>

        <div className={css.syncTopologyActions}>
          {overflowCount > 0 && (
            <span
              className={css.topologyOverflow}
              title={t("remotePeers.topology.overflowTooltip", { count: overflowCount })}
            >
              {`+${String(overflowCount)}`}
            </span>
          )}
          <button
            type="button"
            className={css.syncTopologyActionBtn}
            disabled={disabled || !canSelectAll}
            onClick={onSelectAll}
          >
            {t("remotePeers.projectsScope.selectAll")}
          </button>
          <button
            type="button"
            className={css.syncTopologyActionBtn}
            disabled={disabled || !canReset}
            onClick={onReset}
          >
            {t("remotePeers.syncMesh.topo.reset")}
          </button>
        </div>
      </div>

      <div
        ref={stageRef}
        className={css.topologyStage}
        style={{ height: `${String(stageHeight)}px` }}
      >
        <svg
          className={css.topologySvg}
          width={stageWidth}
          height={stageHeight}
          viewBox={`0 0 ${String(stageWidth)} ${String(stageHeight)}`}
          aria-hidden="true"
        >
          <defs>
            <filter id={glowFilterId} x="-20%" y="-20%" width="140%" height="140%">
              <feGaussianBlur stdDeviation="1.2" result="blur" />
              <feMerge>
                <feMergeNode in="blur" />
                <feMergeNode in="SourceGraphic" />
              </feMerge>
            </filter>
          </defs>

          {renderedArcs.map((arc, index) => {
            const related =
              hoveredNodeId === null || arc.from === hoveredNodeId || arc.to === hoveredNodeId;
            const highlighted = hoveredNodeId !== null && related;
            const dimmed = hoveredNodeId !== null && !related;
            const isAnimated =
              arc.kind === "planned-address" ||
              arc.kind === "planned-ssh" ||
              arc.kind === "result-added";
            const isSshArc = arc.kind === "planned-ssh" || arc.kind === "planned-ssh-warn";
            const delaySec = `${String(-((index * 0.45) % 2.2))}s`;

            return (
              <g
                key={arc.key}
                className={css.syncEdgeGroup}
                data-kind={arc.kind}
                data-mutual={arc.mutual}
                data-highlighted={highlighted}
                data-dimmed={dimmed}
              >
                <path d={arc.pathD} className={css.syncEdgeRail} />

                {isAnimated && (
                  <path
                    d={arc.pathD}
                    className={css.syncEdgePulse}
                    filter={`url(#${glowFilterId})`}
                    style={{ animationDelay: delaySec }}
                  />
                )}

                <path d={arc.endChevron} className={css.syncEdgeChevron} />
                {arc.startChevron !== undefined && (
                  <path d={arc.startChevron} className={css.syncEdgeChevron} />
                )}

                {isSshArc && (
                  <g
                    className={css.syncEdgeBadge}
                    transform={`translate(${arc.mid.x.toFixed(1)}, ${arc.mid.y.toFixed(1)})`}
                  >
                    <circle r="7.5" className={css.syncEdgeBadgeBg} />
                    <rect
                      x="-3.2"
                      y="-0.6"
                      width="6.4"
                      height="4.4"
                      rx="1.1"
                      className={css.syncEdgeBadgeStroke}
                    />
                    <path
                      d="M -1.8 -0.6 V -2.1 A 1.8 1.8 0 0 1 1.8 -2.1 V -0.6"
                      className={css.syncEdgeBadgeStroke}
                    />
                  </g>
                )}
              </g>
            );
          })}
        </svg>

        <div className={css.topologyNodeLayer}>
          {nodeSpecs.map((spec) => {
            const box = nodeBoxes.get(spec.id);
            if (!box) return null;
            const isHovered = hoveredNodeId === spec.id;
            const osKind = normalizeHostPlatform(spec.platform);
            const osLabel = hostPlatformLabel(spec.platform);
            const nodeTitle = spec.unavailableReason
              ? `${spec.label} · ${spec.unavailableReason}`
              : osLabel
                ? `${spec.label} · ${osLabel}`
                : spec.label;
            const hasLeadingOsIcon = spec.isLocal || osKind !== "unknown";

            return (
              <button
                key={spec.id}
                type="button"
                ref={(el) => {
                  if (el) nodeRefs.current.set(spec.id, el);
                  else nodeRefs.current.delete(spec.id);
                }}
                className={`${css.topologyPillNode} ${css.syncPillNode}`}
                style={{ left: `${box.cx.toFixed(1)}px`, top: `${box.cy.toFixed(1)}px` }}
                data-node-id={spec.id}
                data-local={spec.isLocal}
                data-has-os-icon={hasLeadingOsIcon}
                data-connected={spec.connected}
                data-eligible={spec.eligible}
                data-selected={spec.selected}
                data-active={isHovered}
                aria-pressed={spec.selected}
                aria-label={nodeTitle}
                title={nodeTitle}
                disabled={disabled || !spec.eligible}
                onClick={() => {
                  if (spec.isLocal) onToggleLocal();
                  else onTogglePeer(spec.id);
                }}
                onMouseEnter={() => onHoverNode(spec.id)}
                onMouseLeave={() => {
                  if (hoveredNodeId === spec.id) onHoverNode(null);
                }}
                onFocus={() => onHoverNode(spec.id)}
                onBlur={() => {
                  if (hoveredNodeId === spec.id) onHoverNode(null);
                }}
              >
                {spec.isLocal ? (
                  <span className={css.topologyLocalIcon} data-os={osKind} aria-hidden="true">
                    <PlatformOsIcon platform={spec.platform} size={osKind === "win32" ? 12 : 13} />
                  </span>
                ) : (
                  osKind !== "unknown" && (
                    <span className={css.topologyOsIcon} data-os={osKind} aria-hidden="true">
                      <PlatformOsIcon
                        platform={spec.platform}
                        size={osKind === "win32" ? 12 : 13}
                      />
                    </span>
                  )
                )}
                <span className={css.topologyPillLabel}>{spec.label}</span>
                {spec.isLocal ? (
                  spec.selected && (
                    <span className={css.syncNodeCheck} data-local="true" aria-hidden="true">
                      <CheckMarkIcon className={css.syncNodeCheckIcon} />
                    </span>
                  )
                ) : (
                  <span
                    className={css.topologyDotRing}
                    data-color={spec.color}
                    data-connected={spec.connected}
                    aria-hidden="true"
                  >
                    <span className={css.topologyDotCore} />
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {overflowSpecs.length > 0 && (
        <div
          className={css.syncOverflowStrip}
          role="group"
          aria-label={t("remotePeers.topology.overflowTooltip", { count: overflowCount })}
        >
          {overflowSpecs.map((spec) => {
            const isHovered = hoveredNodeId === spec.id;
            const osKind = normalizeHostPlatform(spec.platform);
            const osLabel = hostPlatformLabel(spec.platform);
            const nodeTitle = spec.unavailableReason
              ? `${spec.label} · ${spec.unavailableReason}`
              : osLabel
                ? `${spec.label} · ${osLabel}`
                : spec.label;
            const hasLeadingOsIcon = osKind !== "unknown";

            return (
              <button
                key={spec.id}
                type="button"
                className={`${css.topologyPillNode} ${css.syncPillNode} ${css.syncOverflowPill}`}
                data-node-id={spec.id}
                data-local="false"
                data-has-os-icon={hasLeadingOsIcon}
                data-connected={spec.connected}
                data-eligible={spec.eligible}
                data-selected={spec.selected}
                data-active={isHovered}
                aria-pressed={spec.selected}
                aria-label={nodeTitle}
                title={nodeTitle}
                disabled={disabled || !spec.eligible}
                onClick={() => onTogglePeer(spec.id)}
                onMouseEnter={() => onHoverNode(spec.id)}
                onMouseLeave={() => {
                  if (hoveredNodeId === spec.id) onHoverNode(null);
                }}
                onFocus={() => onHoverNode(spec.id)}
                onBlur={() => {
                  if (hoveredNodeId === spec.id) onHoverNode(null);
                }}
              >
                {osKind !== "unknown" && (
                  <span className={css.topologyOsIcon} data-os={osKind} aria-hidden="true">
                    <PlatformOsIcon platform={spec.platform} size={osKind === "win32" ? 12 : 13} />
                  </span>
                )}
                <span className={css.topologyPillLabel}>{spec.label}</span>
                <span
                  className={css.topologyDotRing}
                  data-color={spec.color}
                  data-connected={spec.connected}
                  aria-hidden="true"
                >
                  <span className={css.topologyDotCore} />
                </span>
              </button>
            );
          })}
        </div>
      )}

      <div className={css.syncTopologyFooter}>
        <span className={css.syncTopologyStatus} role="status">
          {footerText}
        </span>
      </div>
    </section>
  );
}
