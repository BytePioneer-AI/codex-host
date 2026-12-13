/** Draggable porcelain-pill connection topology with Magic UI-style light beam curves. */
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import {
  resolveRemotePeerColor,
  type RemotePeerColor,
} from "@codexhost/shared-contracts/remote-peers";
import { scopeRelayV2StorageKey } from "@deepseek-ai/dsh-client-store";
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
  stageHeightFor,
  topologyEdgeKey,
  type NodeBox,
  type RatioPos,
  type TopologyNodeId,
} from "./topology-geometry.ts";
import css from "./RemotePeersPanel.module.css";

const MAX_SHOWN_PEERS = 8;
const POSITIONS_STORAGE_KEY = "codexhost.remotePeers.topologyPositions.v1";
const DRAG_THRESHOLD_PX = 3;

export { topologyEdgeKey, type TopologyNodeId };

type StoredPositions = Record<string, RatioPos>;

interface NodeSpec {
  id: TopologyNodeId;
  label: string;
  isLocal: boolean;
  isSsh: boolean;
  color?: RemotePeerColor;
  platform?: string;
  connected: boolean;
}

interface DirectedEdge {
  key: string;
  from: TopologyNodeId;
  to: TopologyNodeId;
  offline: boolean;
}

interface BeamEdge {
  pairKey: string;
  from: TopologyNodeId;
  to: TopologyNodeId;
  mutual: boolean;
  offline: boolean;
  forwardKey: string;
  reverseKey: string;
  pathD: string;
  endChevron: string;
  startChevron?: string;
}

function readStoredPositions(): StoredPositions {
  try {
    const raw = window.localStorage.getItem(scopeRelayV2StorageKey(POSITIONS_STORAGE_KEY));
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const safe: StoredPositions = {};
    for (const [id, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (!entry || typeof entry !== "object") continue;
      const rx = (entry as { rx?: unknown }).rx;
      const ry = (entry as { ry?: unknown }).ry;
      if (
        typeof rx === "number" &&
        typeof ry === "number" &&
        Number.isFinite(rx) &&
        Number.isFinite(ry) &&
        rx >= 0 &&
        rx <= 1 &&
        ry >= 0 &&
        ry <= 1
      ) {
        safe[id] = { rx, ry };
      }
    }
    return safe;
  } catch {
    return {};
  }
}

function writeStoredPositions(positions: StoredPositions): void {
  try {
    const key = scopeRelayV2StorageKey(POSITIONS_STORAGE_KEY);
    if (Object.keys(positions).length === 0) {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, JSON.stringify(positions));
    }
  } catch {
    // Ignore storage quota / private mode failures.
  }
}

export function RemotePeersTopology({
  peers,
  localPlatform,
  recentEdgeKeys,
  t,
}: {
  peers: readonly RemotePeerSummaryWithSsh[];
  localPlatform?: string;
  recentEdgeKeys?: ReadonlySet<string>;
  t: Translate;
}): ReactNode {
  const glowFilterId = useId();
  const stageRef = useRef<HTMLDivElement | null>(null);
  const nodeRefs = useRef<Map<TopologyNodeId, HTMLDivElement>>(new Map());

  const [hoveredId, setHoveredId] = useState<TopologyNodeId | null>(null);
  const [pinnedId, setPinnedId] = useState<TopologyNodeId | null>(null);
  const [draggingId, setDraggingId] = useState<TopologyNodeId | null>(null);
  const [stageWidth, setStageWidth] = useState(520);
  const [customPositions, setCustomPositions] = useState<StoredPositions>(() =>
    typeof window === "undefined" ? {} : readStoredPositions(),
  );
  const [measuredSizes, setMeasuredSizes] = useState<Record<string, { hx: number; hy: number }>>(
    {},
  );

  const customPositionsRef = useRef(customPositions);
  customPositionsRef.current = customPositions;

  const enabledPeers = useMemo(() => peers.filter((peer) => peer.enabled), [peers]);
  const shownPeers = useMemo(() => enabledPeers.slice(0, MAX_SHOWN_PEERS), [enabledPeers]);
  const overflowCount = enabledPeers.length - shownPeers.length;
  const localLabel = t("remotePeers.pairing.localHost");

  const resolvedLocalPlatform = localPlatform ?? detectFallbackHostPlatform();

  const nodeSpecs = useMemo<NodeSpec[]>(
    () => [
      {
        id: "local",
        label: localLabel,
        isLocal: true,
        isSsh: false,
        ...(resolvedLocalPlatform ? { platform: resolvedLocalPlatform } : {}),
        connected: true,
      },
      ...shownPeers.map((peer) => ({
        id: peer.peerId,
        label: peer.name,
        isLocal: false,
        isSsh: isSshPeer(peer),
        color: resolveRemotePeerColor(peer.hostId, peer.color),
        ...(peer.platform ? { platform: peer.platform } : {}),
        connected: peer.state === "connected",
      })),
    ],
    [localLabel, resolvedLocalPlatform, shownPeers],
  );

  const compact = stageWidth < 430;
  const stageHeight = stageHeightFor(nodeSpecs.length, compact);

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
    let changed = false;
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
      if (prevKeys.length !== nextKeys.length) changed = true;
      else {
        for (const key of nextKeys) {
          const a = prev[key];
          const b = next[key];
          if (!a || !b || Math.abs(a.hx - b.hx) > 0.5 || Math.abs(a.hy - b.hy) > 0.5) {
            changed = true;
            break;
          }
        }
      }
      return changed ? next : prev;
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
      const hx = measured?.hx ?? (spec.isLocal ? 40 : 54);
      const hy = measured?.hy ?? 16;
      const ratio = customPositions[spec.id] ?? defaultRatioPosition(i, total);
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
  }, [customPositions, measuredSizes, nodeSpecs, stageHeight, stageWidth]);

  const nodeSpecById = useMemo(
    () => new Map<TopologyNodeId, NodeSpec>(nodeSpecs.map((spec) => [spec.id, spec])),
    [nodeSpecs],
  );

  const directedEdges = useMemo<DirectedEdge[]>(() => {
    const shownIds = new Set(shownPeers.map((peer) => peer.peerId));
    const edges: DirectedEdge[] = [];
    for (const peer of shownPeers) {
      const connected = peer.state === "connected";
      edges.push({
        key: topologyEdgeKey("local", peer.peerId),
        from: "local",
        to: peer.peerId,
        offline: !connected,
      });
      if (connected && peer.pairedBack === true) {
        edges.push({
          key: topologyEdgeKey(peer.peerId, "local"),
          from: peer.peerId,
          to: "local",
          offline: false,
        });
      }
      if (connected && peer.linkedPeerIds !== undefined) {
        for (const targetPeerId of peer.linkedPeerIds) {
          if (targetPeerId === peer.peerId || !shownIds.has(targetPeerId)) continue;
          edges.push({
            key: topologyEdgeKey(peer.peerId, targetPeerId),
            from: peer.peerId,
            to: targetPeerId,
            offline: false,
          });
        }
      }
    }
    return edges;
  }, [shownPeers]);

  const beamEdges = useMemo<BeamEdge[]>(() => {
    const edgeByKey = new Map(directedEdges.map((edge) => [edge.key, edge]));
    const visited = new Set<string>();
    const result: BeamEdge[] = [];
    const centerX = stageWidth / 2;
    const centerY = stageHeight / 2;

    for (const edge of directedEdges) {
      const pairKey = edge.from < edge.to ? `${edge.from}|${edge.to}` : `${edge.to}|${edge.from}`;
      if (visited.has(pairKey)) continue;
      visited.add(pairKey);

      const reverse = edgeByKey.get(topologyEdgeKey(edge.to, edge.from));
      const boxFrom = nodeBoxes.get(edge.from);
      const boxTo = nodeBoxes.get(edge.to);
      if (!boxFrom || !boxTo) continue;

      const arc = computeCurvedArc(boxFrom, boxTo, centerX, centerY);
      if (!arc) continue;

      const mutual = reverse !== undefined;
      const offline = edge.offline && (reverse === undefined || reverse.offline);

      result.push({
        pairKey,
        from: edge.from,
        to: edge.to,
        mutual,
        offline,
        forwardKey: edge.key,
        reverseKey: topologyEdgeKey(edge.to, edge.from),
        pathD: arc.pathD,
        endChevron: arc.endChevron,
        ...(mutual ? { startChevron: arc.startChevron } : {}),
      });
    }
    return result;
  }, [directedEdges, nodeBoxes, stageHeight, stageWidth]);

  const hasCustomLayout = useMemo(
    () => nodeSpecs.some((spec) => customPositions[spec.id] !== undefined),
    [customPositions, nodeSpecs],
  );

  const activeNodeId =
    draggingId !== null && nodeSpecById.has(draggingId)
      ? draggingId
      : hoveredId !== null && nodeSpecById.has(hoveredId)
        ? hoveredId
        : pinnedId !== null && nodeSpecById.has(pinnedId)
          ? pinnedId
          : null;

  const connectedToActive = useMemo(() => {
    if (activeNodeId === null) return null;
    const set = new Set<TopologyNodeId>([activeNodeId]);
    for (const edge of directedEdges) {
      if (edge.from === activeNodeId) set.add(edge.to);
      if (edge.to === activeNodeId) set.add(edge.from);
    }
    return set;
  }, [activeNodeId, directedEdges]);

  const activeSummary = useMemo(() => {
    if (activeNodeId === null) return null;
    const node = nodeSpecById.get(activeNodeId);
    if (!node) return null;

    if (!node.connected) {
      return t("remotePeers.topology.summary.offline", { name: node.label });
    }

    const outSet = new Set<TopologyNodeId>();
    const inSet = new Set<TopologyNodeId>();
    for (const edge of directedEdges) {
      if (edge.offline) continue;
      if (edge.from === activeNodeId) outSet.add(edge.to);
      if (edge.to === activeNodeId) inSet.add(edge.from);
    }

    const mutualNames: string[] = [];
    for (const other of nodeSpecs) {
      if (other.id === activeNodeId) continue;
      if (outSet.has(other.id) && inSet.has(other.id)) {
        mutualNames.push(other.label);
      }
    }

    if (mutualNames.length > 0) {
      return t("remotePeers.topology.summary.mutual", {
        name: node.label,
        peers: mutualNames.join(t("remotePeers.topology.listSeparator")),
      });
    }

    if (node.isLocal) {
      return t("remotePeers.topology.summary.localOneWay", { name: node.label });
    }

    if (node.isSsh) {
      return t("remotePeers.topology.summary.sshOneWay", { name: node.label });
    }

    return t("remotePeers.topology.summary.oneWay", { name: node.label });
  }, [activeNodeId, directedEdges, nodeSpecById, nodeSpecs, t]);

  const handleResetLayout = useCallback(() => {
    setCustomPositions({});
    writeStoredPositions({});
  }, []);

  const handlePointerDown = useCallback(
    (nodeId: TopologyNodeId, event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0 && event.pointerType === "mouse") return;
      const target = event.currentTarget;
      const startBox = nodeBoxes.get(nodeId);
      if (!startBox) return;

      event.preventDefault();
      target.setPointerCapture(event.pointerId);
      const startClientX = event.clientX;
      const startClientY = event.clientY;
      let moved = false;

      const onMove = (ev: PointerEvent) => {
        const dx = ev.clientX - startClientX;
        const dy = ev.clientY - startClientY;
        if (!moved && Math.hypot(dx, dy) > DRAG_THRESHOLD_PX) {
          moved = true;
          setDraggingId(nodeId);
        }
        if (!moved) return;
        const rect = stageRef.current?.getBoundingClientRect();
        const width = rect && rect.width > 0 ? rect.width : stageWidth;
        const height = rect && rect.height > 0 ? rect.height : stageHeight;
        const clamped = clampPosition(
          startBox.cx + dx,
          startBox.cy + dy,
          width,
          height,
          startBox.hx,
          startBox.hy,
        );
        const nextRatio: RatioPos = {
          rx: clamped.x / width,
          ry: clamped.y / height,
        };
        setCustomPositions((prev) => ({ ...prev, [nodeId]: nextRatio }));
      };

      const finish = (ev: PointerEvent) => {
        if (target.hasPointerCapture(ev.pointerId)) {
          target.releasePointerCapture(ev.pointerId);
        }
        target.removeEventListener("pointermove", onMove);
        target.removeEventListener("pointerup", finish);
        target.removeEventListener("pointercancel", finish);
        if (moved) {
          setDraggingId(null);
          writeStoredPositions(customPositionsRef.current);
        } else {
          setPinnedId((current) => (current === nodeId ? null : nodeId));
        }
      };

      target.addEventListener("pointermove", onMove);
      target.addEventListener("pointerup", finish);
      target.addEventListener("pointercancel", finish);
    },
    [nodeBoxes, stageHeight, stageWidth],
  );

  if (enabledPeers.length === 0) return null;

  return (
    <section
      className={css.topologyCard}
      aria-label={t("remotePeers.topology.title")}
      data-remote-peers-topology
    >
      <div className={css.topologyHeader}>
        <div className={css.topologyTitleRow}>
          <h3 className={css.topologyTitle}>{t("remotePeers.topology.title")}</h3>
          {overflowCount > 0 && (
            <span
              className={css.topologyOverflow}
              title={t("remotePeers.topology.overflowTooltip", { count: overflowCount })}
            >
              {`+${String(overflowCount)}`}
            </span>
          )}
        </div>
        <div className={css.topologyHeaderRight}>
          <div className={css.topologyLegend} aria-hidden="true">
            <span className={css.topologyLegendItem}>
              <span className={css.topologyLegendGlyph}>⇄</span>
              <span>{t("remotePeers.topology.legendMutual")}</span>
            </span>
            <span className={css.topologyLegendItem}>
              <span className={css.topologyLegendGlyphMuted}>→</span>
              <span>{t("remotePeers.topology.legendOneWay")}</span>
            </span>
          </div>
          {hasCustomLayout && (
            <button type="button" className={css.topologyResetButton} onClick={handleResetLayout}>
              {t("remotePeers.topology.resetLayout")}
            </button>
          )}
        </div>
      </div>

      <div
        ref={stageRef}
        className={css.topologyStage}
        style={{ height: `${String(stageHeight)}px` }}
        data-dragging={draggingId !== null}
        onClick={(event) => {
          if (event.target === event.currentTarget) setPinnedId(null);
        }}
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
              <feGaussianBlur stdDeviation="1.35" result="blur" />
              <feMerge>
                <feMergeNode in="blur" />
                <feMergeNode in="SourceGraphic" />
              </feMerge>
            </filter>
          </defs>

          {beamEdges.map((edge, index) => {
            const related =
              activeNodeId === null || edge.from === activeNodeId || edge.to === activeNodeId;
            const highlighted = activeNodeId !== null && related;
            const dimmed = activeNodeId !== null && !related;
            const isRecent =
              recentEdgeKeys?.has(edge.forwardKey) === true ||
              (edge.mutual && recentEdgeKeys?.has(edge.reverseKey) === true);
            const delaySec = `${String(-((index * 0.55) % 2.4))}s`;
            const reverseDelaySec = `${String(-((index * 0.55 + 1.2) % 2.4))}s`;

            return (
              <g
                key={edge.pairKey}
                className={css.topologyBeamGroup}
                data-mutual={edge.mutual}
                data-offline={edge.offline}
                data-highlighted={highlighted}
                data-dimmed={dimmed}
                data-recent={isRecent}
              >
                <path d={edge.pathD} className={css.topologyBeamRail} />

                {!edge.offline && (
                  <>
                    <path
                      d={edge.pathD}
                      className={css.topologyBeamPulse}
                      filter={`url(#${glowFilterId})`}
                      style={{ animationDelay: delaySec }}
                    />
                    {edge.mutual && (
                      <path
                        d={edge.pathD}
                        className={css.topologyBeamPulseReverse}
                        filter={`url(#${glowFilterId})`}
                        style={{ animationDelay: reverseDelaySec }}
                      />
                    )}
                  </>
                )}

                <path d={edge.endChevron} className={css.topologyBeamChevron} />
                {edge.startChevron !== undefined && (
                  <path d={edge.startChevron} className={css.topologyBeamChevron} />
                )}
              </g>
            );
          })}
        </svg>

        <div className={css.topologyNodeLayer}>
          {nodeSpecs.map((spec) => {
            const box = nodeBoxes.get(spec.id);
            if (!box) return null;
            const isActive = activeNodeId === spec.id;
            const isDragging = draggingId === spec.id;
            const isDimmed = connectedToActive !== null && !connectedToActive.has(spec.id);

            const osKind = normalizeHostPlatform(spec.platform);
            const osLabel = hostPlatformLabel(spec.platform);
            const nodeTitle = osLabel ? `${spec.label} · ${osLabel}` : spec.label;
            const hasLeadingOsIcon = spec.isLocal || osKind !== "unknown";

            return (
              <div
                key={spec.id}
                ref={(el) => {
                  if (el) nodeRefs.current.set(spec.id, el);
                  else nodeRefs.current.delete(spec.id);
                }}
                className={css.topologyPillNode}
                style={{ left: `${box.cx.toFixed(1)}px`, top: `${box.cy.toFixed(1)}px` }}
                data-node-id={spec.id}
                data-local={spec.isLocal}
                data-has-os-icon={hasLeadingOsIcon}
                data-connected={spec.connected}
                data-active={isActive}
                data-dragging={isDragging}
                data-dimmed={isDimmed}
                role="button"
                tabIndex={0}
                aria-label={nodeTitle}
                aria-pressed={pinnedId === spec.id}
                title={nodeTitle}
                onPointerDown={(event) => handlePointerDown(spec.id, event)}
                onPointerEnter={() => {
                  if (draggingId === null) setHoveredId(spec.id);
                }}
                onPointerLeave={() => {
                  if (draggingId === null) {
                    setHoveredId((current) => (current === spec.id ? null : current));
                  }
                }}
                onFocus={() => setHoveredId(spec.id)}
                onBlur={() => setHoveredId((current) => (current === spec.id ? null : current))}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    setPinnedId((current) => (current === spec.id ? null : spec.id));
                  } else if (event.key === "Escape") {
                    setPinnedId(null);
                    setHoveredId(null);
                  }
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
              </div>
            );
          })}
        </div>
      </div>

      <div className={css.topologyFooter}>
        <span
          className={activeSummary !== null ? css.topologySummary : css.topologyHint}
          role={activeSummary !== null ? "status" : undefined}
        >
          {activeSummary ?? t("remotePeers.topology.hint")}
        </span>
      </div>
    </section>
  );
}
