/** Interactive point-to-point & hover-focused topology for explicit mesh link pairing. */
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
  type RemotePeerColor,
  type RemotePeerPairingReport,
  type RemotePeerSyncLinkMode,
} from "@codexhost/shared-contracts";
import {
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

export interface PlannedMeshLink {
  /** Stable directional key `${from}->${to}` from `topologyEdgeKey`. */
  key: string;
  /** Initiator remote peerId (eligible connected peer). */
  from: string;
  /** Target host: `"local"` or another eligible remote peerId. */
  to: TopologyNodeId;
  /** Resolved connection mode for this specific link. */
  mode: RemotePeerSyncLinkMode;
  /** Selected address origin when `mode === "address"`. */
  origin?: string;
  /** Short channel display summary for topology status hints. */
  channelSummary: string;
  /** Whether this link can currently be established. */
  connectable: boolean;
  /** True when SSH mode is blocked because initiator lacks `supportsSshPeerPairing`. */
  sshUnsupported?: boolean;
}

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
  unavailableReason?: string;
}

interface RenderedArc {
  key: string;
  from: TopologyNodeId;
  to: TopologyNodeId;
  kind: MeshEdgeKind;
  mutual: boolean;
  edgeKeys: readonly string[];
  clickableLinkKeys: readonly string[];
  isHoverPreview: boolean;
  pathD: string;
  mid: Point2D;
  endChevron: string;
  startChevron?: string;
}

function modalStageHeightFor(totalNodes: number, compact: boolean): number {
  if (totalNodes <= 2) return compact ? 112 : 120;
  if (totalNodes === 3) return compact ? 164 : 174;
  if (totalNodes === 4) return compact ? 192 : 202;
  if (totalNodes <= 6) return compact ? 214 : 226;
  return compact ? 234 : 246;
}

function isMeshEligible(peer: RemotePeerSummaryWithSsh): boolean {
  return peer.enabled && peer.state === "connected" && peer.supportsPeerPairing !== false;
}

export function SyncMeshTopology({
  peers,
  localPlatform,
  candidateLinks,
  selectedLinkKeys,
  focusedNodeId,
  hoveredLinkKey,
  pairNotice,
  report,
  onNodeClick,
  onCancelPlannedEdge,
  onSelectAllConnectable,
  onClearSelection,
  connectableCount,
  selectedCount,
  disabled,
  t,
}: {
  peers: readonly RemotePeerSummaryWithSsh[];
  localPlatform?: string;
  candidateLinks: readonly PlannedMeshLink[];
  selectedLinkKeys: ReadonlySet<string>;
  focusedNodeId: TopologyNodeId | null;
  hoveredLinkKey: string | null;
  pairNotice: string | null;
  report: RemotePeerPairingReport | null;
  onNodeClick: (nodeId: TopologyNodeId) => void;
  onCancelPlannedEdge: (linkKeys: readonly string[]) => void;
  onSelectAllConnectable: () => void;
  onClearSelection: () => void;
  connectableCount: number;
  selectedCount: number;
  disabled: boolean;
  t: Translate;
}): ReactNode {
  const glowFilterId = useId();
  const stageRef = useRef<HTMLDivElement | null>(null);
  const nodeRefs = useRef<Map<TopologyNodeId, HTMLButtonElement>>(new Map());
  const [stageWidth, setStageWidth] = useState(560);
  const [measuredSizes, setMeasuredSizes] = useState<Record<string, { hx: number; hy: number }>>(
    {},
  );
  const [hoveredNodeId, setHoveredNodeId] = useState<TopologyNodeId | null>(null);
  const [hoveredArcKey, setHoveredArcKey] = useState<string | null>(null);

  const enabledPeers = useMemo(() => peers.filter((peer) => peer.enabled), [peers]);
  const shownPeers = useMemo(() => enabledPeers.slice(0, MAX_SHOWN_PEERS), [enabledPeers]);
  const overflowPeers = useMemo(() => enabledPeers.slice(MAX_SHOWN_PEERS), [enabledPeers]);
  const overflowCount = overflowPeers.length;
  const localLabel = t("remotePeers.pairing.localHost");
  const resolvedLocalPlatform = localPlatform ?? detectFallbackHostPlatform();

  const buildPeerNodeSpec = useCallback(
    (peer: RemotePeerSummaryWithSsh): SyncNodeSpec => {
      const eligible = isMeshEligible(peer);
      const unavailableReason =
        peer.state !== "connected"
          ? t("remotePeers.syncMesh.hostNotConnected")
          : peer.supportsPeerPairing === false
            ? t("remotePeers.syncMesh.hostUnsupported")
            : undefined;
      return {
        id: peer.peerId,
        label: peer.name,
        isLocal: false,
        isSsh: isSshPeer(peer),
        color: resolveRemotePeerColor(peer.hostId, peer.color),
        ...(peer.platform ? { platform: peer.platform } : {}),
        connected: peer.state === "connected",
        eligible,
        ...(unavailableReason !== undefined ? { unavailableReason } : {}),
      };
    },
    [t],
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
      },
      ...shownPeers.map(buildPeerNodeSpec),
    ],
    [buildPeerNodeSpec, localLabel, resolvedLocalPlatform, shownPeers],
  );

  const overflowSpecs = useMemo<SyncNodeSpec[]>(
    () => overflowPeers.map(buildPeerNodeSpec),
    [buildPeerNodeSpec, overflowPeers],
  );

  const allNodeSpecs = useMemo(
    () => (overflowSpecs.length === 0 ? nodeSpecs : [...nodeSpecs, ...overflowSpecs]),
    [nodeSpecs, overflowSpecs],
  );

  const nodeSpecById = useMemo(
    () => new Map<TopologyNodeId, SyncNodeSpec>(allNodeSpecs.map((spec) => [spec.id, spec])),
    [allNodeSpecs],
  );

  const linkByKey = useMemo(
    () => new Map<string, PlannedMeshLink>(candidateLinks.map((link) => [link.key, link])),
    [candidateLinks],
  );

  const hoveredLink = hoveredLinkKey !== null ? (linkByKey.get(hoveredLinkKey) ?? null) : null;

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

  const { edgeKindByKey, selectedSshCount, resultCounts } = useMemo(() => {
    const shownIds = new Set<TopologyNodeId>(["local", ...shownPeers.map((peer) => peer.peerId)]);
    const enabledIds = new Set<TopologyNodeId>([
      "local",
      ...enabledPeers.map((peer) => peer.peerId),
    ]);
    const kinds = new Map<string, MeshEdgeKind>();

    // Baseline existing edges
    for (const peer of enabledPeers) {
      const connected = peer.state === "connected";
      const inShown = shownIds.has(peer.peerId);
      if (inShown) {
        kinds.set(topologyEdgeKey("local", peer.peerId), connected ? "existing" : "offline");
      }
      if (connected && peer.pairedBack === true && inShown) {
        kinds.set(topologyEdgeKey(peer.peerId, "local"), "existing");
      }
      if (connected && peer.linkedPeerIds !== undefined) {
        for (const targetPeerId of peer.linkedPeerIds) {
          if (targetPeerId === peer.peerId || !enabledIds.has(targetPeerId)) continue;
          if (inShown && shownIds.has(targetPeerId)) {
            kinds.set(topologyEdgeKey(peer.peerId, targetPeerId), "existing");
          }
        }
      }
    }

    let sshPlanned = 0;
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
      for (const link of candidateLinks) {
        if (!selectedLinkKeys.has(link.key) || !link.connectable) continue;
        const edgeKind: MeshEdgeKind = link.mode === "ssh" ? "planned-ssh" : "planned-address";
        if (link.mode === "ssh") sshPlanned += 1;
        if (shownIds.has(link.from) && shownIds.has(link.to)) {
          kinds.set(link.key, edgeKind);
        }
      }
    }

    // Hovering a specific A -> B row in the list previews it even when unchecked
    if (hoveredLink !== null && shownIds.has(hoveredLink.from) && shownIds.has(hoveredLink.to)) {
      const previewKind: MeshEdgeKind = !hoveredLink.connectable
        ? "planned-ssh-warn"
        : hoveredLink.mode === "ssh"
          ? "planned-ssh"
          : "planned-address";
      kinds.set(hoveredLink.key, previewKind);
    }

    return {
      edgeKindByKey: kinds,
      selectedSshCount: sshPlanned,
      resultCounts: { ok: resultOk, skipped: resultSkipped, failed: resultFailed },
    };
  }, [candidateLinks, enabledPeers, hoveredLink, report, selectedLinkKeys, shownPeers]);

  const renderedArcs = useMemo<RenderedArc[]>(() => {
    const arcs: RenderedArc[] = [];
    const centerX = stageWidth / 2;
    const centerY = stageHeight / 2;
    const ids = nodeSpecs.map((spec) => spec.id);

    const clickableFor = (edgeKeys: readonly string[]): readonly string[] => {
      if (report !== null || disabled) return [];
      return edgeKeys.filter((key) => selectedLinkKeys.has(key));
    };

    for (let i = 0; i < ids.length; i += 1) {
      for (let j = i + 1; j < ids.length; j += 1) {
        const a = ids[i]!;
        const b = ids[j]!;
        const fwdKey = topologyEdgeKey(a, b);
        const revKey = topologyEdgeKey(b, a);
        const fwd = edgeKindByKey.get(fwdKey);
        const rev = edgeKindByKey.get(revKey);
        if (fwd === undefined && rev === undefined) continue;

        const boxA = nodeBoxes.get(a);
        const boxB = nodeBoxes.get(b);
        if (!boxA || !boxB) continue;

        const splitForHover = hoveredLinkKey === fwdKey || hoveredLinkKey === revKey;

        if (fwd !== undefined && rev !== undefined && fwd === rev && !splitForHover) {
          const geom = computeCurvedArc(boxA, boxB, centerX, centerY);
          if (!geom) continue;
          const edgeKeys = [fwdKey, revKey] as const;
          arcs.push({
            key: `${a}|${b}|mutual`,
            from: a,
            to: b,
            kind: fwd,
            mutual: true,
            edgeKeys,
            clickableLinkKeys: clickableFor(edgeKeys),
            isHoverPreview: false,
            pathD: geom.pathD,
            mid: geom.mid,
            endChevron: geom.endChevron,
            startChevron: geom.startChevron,
          });
        } else if (fwd !== undefined && rev === undefined) {
          const geom = computeCurvedArc(boxA, boxB, centerX, centerY);
          if (!geom) continue;
          const edgeKeys = [fwdKey] as const;
          arcs.push({
            key: fwdKey,
            from: a,
            to: b,
            kind: fwd,
            mutual: false,
            edgeKeys,
            clickableLinkKeys: clickableFor(edgeKeys),
            isHoverPreview: hoveredLinkKey === fwdKey,
            pathD: geom.pathD,
            mid: geom.mid,
            endChevron: geom.endChevron,
          });
        } else if (fwd === undefined && rev !== undefined) {
          const geom = computeCurvedArc(boxB, boxA, centerX, centerY);
          if (!geom) continue;
          const edgeKeys = [revKey] as const;
          arcs.push({
            key: revKey,
            from: b,
            to: a,
            kind: rev,
            mutual: false,
            edgeKeys,
            clickableLinkKeys: clickableFor(edgeKeys),
            isHoverPreview: hoveredLinkKey === revKey,
            pathD: geom.pathD,
            mid: geom.mid,
            endChevron: geom.endChevron,
          });
        } else if (fwd !== undefined && rev !== undefined) {
          const geomFwd = computeCurvedArc(boxA, boxB, centerX, centerY, TWIN_ARC_BOW_PX);
          const geomRev = computeCurvedArc(boxB, boxA, centerX, centerY, TWIN_ARC_BOW_PX);
          if (geomFwd) {
            const edgeKeys = [fwdKey] as const;
            arcs.push({
              key: fwdKey,
              from: a,
              to: b,
              kind: fwd,
              mutual: false,
              edgeKeys,
              clickableLinkKeys: clickableFor(edgeKeys),
              isHoverPreview: hoveredLinkKey === fwdKey,
              pathD: geomFwd.pathD,
              mid: geomFwd.mid,
              endChevron: geomFwd.endChevron,
            });
          }
          if (geomRev) {
            const edgeKeys = [revKey] as const;
            arcs.push({
              key: revKey,
              from: b,
              to: a,
              kind: rev,
              mutual: false,
              edgeKeys,
              clickableLinkKeys: clickableFor(edgeKeys),
              isHoverPreview: hoveredLinkKey === revKey,
              pathD: geomRev.pathD,
              mid: geomRev.mid,
              endChevron: geomRev.endChevron,
            });
          }
        }
      }
    }

    const rank = (arc: RenderedArc): number => {
      if (arc.isHoverPreview) return 99;
      switch (arc.kind) {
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
    arcs.sort((left, right) => rank(left) - rank(right));
    return arcs;
  }, [
    disabled,
    edgeKindByKey,
    hoveredLinkKey,
    nodeBoxes,
    nodeSpecs,
    report,
    selectedLinkKeys,
    stageHeight,
    stageWidth,
  ]);

  const hoveredArc = useMemo(
    () =>
      hoveredArcKey !== null
        ? (renderedArcs.find((arc) => arc.key === hoveredArcKey) ?? null)
        : null,
    [hoveredArcKey, renderedArcs],
  );

  // Clear stale hoveredArcKey if that arc disappeared after unchecking
  useEffect(() => {
    if (hoveredArcKey !== null && hoveredArc === null) {
      setHoveredArcKey(null);
    }
  }, [hoveredArc, hoveredArcKey]);

  const labelFor = useCallback(
    (nodeId: TopologyNodeId): string => nodeSpecById.get(nodeId)?.label ?? nodeId,
    [nodeSpecById],
  );

  const hasAnySshPeer = useMemo(() => enabledPeers.some((peer) => isSshPeer(peer)), [enabledPeers]);

  const footerText = useMemo(() => {
    if (hoveredLink !== null) {
      return t("remotePeers.syncMesh.topo.hoverLinkPreview", {
        from: labelFor(hoveredLink.from),
        to: labelFor(hoveredLink.to),
        channel: hoveredLink.channelSummary,
      });
    }

    if (hoveredArc !== null && hoveredArc.clickableLinkKeys.length > 0) {
      if (hoveredArc.mutual) {
        return t("remotePeers.syncMesh.topo.hoverPlannedMutual", {
          a: labelFor(hoveredArc.from),
          b: labelFor(hoveredArc.to),
        });
      }
      return t("remotePeers.syncMesh.topo.hoverPlannedEdge", {
        from: labelFor(hoveredArc.from),
        to: labelFor(hoveredArc.to),
      });
    }

    if (focusedNodeId !== null) {
      const sourceLabel = labelFor(focusedNodeId);
      if (hoveredNodeId !== null && hoveredNodeId !== focusedNodeId) {
        const targetSpec = nodeSpecById.get(hoveredNodeId);
        if (targetSpec !== undefined) {
          if (!targetSpec.eligible && targetSpec.unavailableReason !== undefined) {
            return `${targetSpec.label} · ${targetSpec.unavailableReason}`;
          }
          const hasConnectablePair = candidateLinks.some(
            (link) =>
              link.connectable &&
              ((link.from === focusedNodeId && link.to === hoveredNodeId) ||
                (link.from === hoveredNodeId && link.to === focusedNodeId)),
          );
          if (hasConnectablePair) {
            return t("remotePeers.syncMesh.topo.pairToggleHint", {
              source: sourceLabel,
              target: targetSpec.label,
            });
          }
          const hasBlockedPair = candidateLinks.some(
            (link) =>
              !link.connectable &&
              ((link.from === focusedNodeId && link.to === hoveredNodeId) ||
                (link.from === hoveredNodeId && link.to === focusedNodeId)),
          );
          if (!hasBlockedPair) {
            return t("remotePeers.syncMesh.topo.pairAlreadyConnected", {
              source: sourceLabel,
              target: targetSpec.label,
            });
          }
        }
      }
      return t("remotePeers.syncMesh.topo.sourceSelected", { name: sourceLabel });
    }

    if (hoveredNodeId !== null) {
      const hovered = nodeSpecById.get(hoveredNodeId);
      if (hovered) {
        if (!hovered.eligible && hovered.unavailableReason !== undefined) {
          return `${hovered.label} · ${hovered.unavailableReason}`;
        }
        return t("remotePeers.syncMesh.topo.hoverNode", { name: hovered.label });
      }
    }

    if (pairNotice !== null) {
      return pairNotice;
    }

    if (report !== null) {
      return t("remotePeers.syncMesh.topo.afterSyncHint");
    }

    if (selectedCount > 0) {
      if (selectedSshCount > 0) {
        return t("remotePeers.syncMesh.topo.selectedWithSsh", {
          count: selectedCount,
          ssh: selectedSshCount,
        });
      }
      return t("remotePeers.syncMesh.topo.selectedSummary", { count: selectedCount });
    }

    if (connectableCount === 0 && candidateLinks.length === 0) {
      return t("remotePeers.syncMesh.topo.allConnectedHint");
    }

    return t("remotePeers.syncMesh.topo.idleHint", { count: connectableCount });
  }, [
    candidateLinks,
    connectableCount,
    focusedNodeId,
    hoveredArc,
    hoveredLink,
    hoveredNodeId,
    labelFor,
    nodeSpecById,
    pairNotice,
    report,
    selectedCount,
    selectedSshCount,
    t,
  ]);

  const showResultLegend = report !== null;
  const canSelectAll = !disabled && connectableCount > 0 && selectedCount < connectableCount;
  const canClear = !disabled && selectedCount > 0;

  // Determine active focus scope for node highlighting/dimming
  const hasEdgeFocus =
    hoveredLink !== null || (hoveredArc !== null && hoveredArc.clickableLinkKeys.length > 0);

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
              {(hasAnySshPeer || selectedSshCount > 0) && (
                <span className={css.syncLegendItem}>
                  <span className={css.syncLegendSwatch} data-kind="planned-ssh" />
                  <span>{t("remotePeers.syncMesh.legend.ssh")}</span>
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
            disabled={!canSelectAll}
            onClick={onSelectAllConnectable}
          >
            {connectableCount > 0
              ? t("remotePeers.syncMesh.topo.selectAll", { count: connectableCount })
              : t("remotePeers.syncMesh.topo.selectAllEmpty")}
          </button>
          <button
            type="button"
            className={css.syncTopologyActionBtn}
            disabled={!canClear}
            onClick={onClearSelection}
          >
            {t("remotePeers.syncMesh.topo.clear")}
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
            let highlighted = false;
            let dimmed = false;

            if (hoveredLink !== null) {
              highlighted = arc.edgeKeys.includes(hoveredLink.key);
              dimmed = !highlighted;
            } else if (hoveredArc !== null && hoveredArc.clickableLinkKeys.length > 0) {
              highlighted = arc.key === hoveredArc.key;
              dimmed = !highlighted;
            } else if (focusedNodeId !== null) {
              if (hoveredNodeId !== null && hoveredNodeId !== focusedNodeId) {
                const touchesPair =
                  (arc.from === focusedNodeId && arc.to === hoveredNodeId) ||
                  (arc.from === hoveredNodeId && arc.to === focusedNodeId);
                highlighted = touchesPair;
                dimmed = !touchesPair;
              } else {
                const touchesSource = arc.from === focusedNodeId || arc.to === focusedNodeId;
                highlighted = touchesSource;
                dimmed = !touchesSource;
              }
            } else if (hoveredNodeId !== null) {
              const related = arc.from === hoveredNodeId || arc.to === hoveredNodeId;
              highlighted = related;
              dimmed = !related;
            }

            const isAnimated =
              arc.kind === "planned-address" ||
              arc.kind === "planned-ssh" ||
              arc.kind === "result-added";
            const isSshArc = arc.kind === "planned-ssh" || arc.kind === "planned-ssh-warn";
            const delaySec = `${String(-((index * 0.45) % 2.2))}s`;
            const isClickable = arc.clickableLinkKeys.length > 0 && !disabled;
            const cancelLabel = arc.mutual
              ? t("remotePeers.syncMesh.topo.hoverPlannedMutual", {
                  a: labelFor(arc.from),
                  b: labelFor(arc.to),
                })
              : t("remotePeers.syncMesh.topo.hoverPlannedEdge", {
                  from: labelFor(arc.from),
                  to: labelFor(arc.to),
                });

            return (
              <g
                key={arc.key}
                className={css.syncEdgeGroup}
                data-kind={arc.kind}
                data-mutual={arc.mutual}
                data-highlighted={highlighted}
                data-dimmed={dimmed}
                data-clickable={isClickable}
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

                {isClickable && (
                  <path
                    d={arc.pathD}
                    className={css.syncEdgeHitArea}
                    role="button"
                    tabIndex={0}
                    aria-label={cancelLabel}
                    onMouseEnter={() => setHoveredArcKey(arc.key)}
                    onMouseLeave={() => {
                      setHoveredArcKey((current) => (current === arc.key ? null : current));
                    }}
                    onClick={() => {
                      setHoveredArcKey(null);
                      onCancelPlannedEdge(arc.clickableLinkKeys);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        setHoveredArcKey(null);
                        onCancelPlannedEdge(arc.clickableLinkKeys);
                      }
                    }}
                  />
                )}
              </g>
            );
          })}
        </svg>

        <div className={css.topologyNodeLayer}>
          {nodeSpecs.map((spec) => {
            const box = nodeBoxes.get(spec.id);
            if (!box) return null;
            const isSource = focusedNodeId === spec.id;
            const isHoverEndpoint =
              (hoveredLink !== null &&
                (hoveredLink.from === spec.id || hoveredLink.to === spec.id)) ||
              (hoveredArc !== null &&
                hoveredArc.clickableLinkKeys.length > 0 &&
                (hoveredArc.from === spec.id || hoveredArc.to === spec.id));
            const isHovered = hoveredNodeId === spec.id;
            const isActive = isHoverEndpoint || isHovered;
            const isDimmed = hasEdgeFocus && !isHoverEndpoint;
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
                data-source={isSource}
                data-active={isActive}
                data-dimmed={isDimmed}
                aria-pressed={isSource}
                aria-label={nodeTitle}
                title={nodeTitle}
                disabled={disabled || !spec.eligible}
                onClick={() => onNodeClick(spec.id)}
                onMouseEnter={() => setHoveredNodeId(spec.id)}
                onMouseLeave={() => {
                  setHoveredNodeId((current) => (current === spec.id ? null : current));
                }}
                onFocus={() => setHoveredNodeId(spec.id)}
                onBlur={() => {
                  setHoveredNodeId((current) => (current === spec.id ? null : current));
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
                {!spec.isLocal && (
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
            const isSource = focusedNodeId === spec.id;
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
                data-source={isSource}
                data-active={isHovered}
                aria-pressed={isSource}
                aria-label={nodeTitle}
                title={nodeTitle}
                disabled={disabled || !spec.eligible}
                onClick={() => onNodeClick(spec.id)}
                onMouseEnter={() => setHoveredNodeId(spec.id)}
                onMouseLeave={() => {
                  setHoveredNodeId((current) => (current === spec.id ? null : current));
                }}
                onFocus={() => setHoveredNodeId(spec.id)}
                onBlur={() => {
                  setHoveredNodeId((current) => (current === spec.id ? null : current));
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
        <span
          className={css.syncTopologyStatus}
          data-focused={focusedNodeId !== null}
          role="status"
        >
          {footerText}
        </span>
      </div>
    </section>
  );
}
