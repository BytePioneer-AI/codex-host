/** Remote peer host management: pair, test, reconnect, edit, and remove remote CodexHost peers. */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { AltArrowDownIcon, Pen2Icon } from "@solar-icons/react/linear";
import {
  Button,
  IconEditOutlineRegular,
  IconEllipsisOutlineRegular,
  IconLinkOutlineRegular,
  IconPlusOutlineRegular,
  IconRefreshOutlineRegular,
  IconTrashOutlineRegular,
  Menu,
  MenuItemButton,
  SettingsGroup,
  SettingsRow,
  StateDot,
  Switch,
  Tag,
  Tooltip,
  settingsControlStyles,
  UiIcon,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  REMOTE_PEER_COLORS,
  formatRemotePeerVersion,
  isRemotePeerUpgradeActivePhase,
  isRemotePeerVersionOutdated,
  resolveRemotePeerColor,
  type RemotePeerColor,
} from "@codexhost/shared-contracts/remote-peers";
import type {
  RemotePeerPairingReport,
  RemotePeerSetLocalNameResult,
  RemotePeerState,
  RemotePeerUpgradeState,
} from "@codexhost/shared-contracts";
import { remotePeersApi } from "./api.ts";
import { AccountDevicesCard } from "./AccountDevicesCard.tsx";
import {
  useConnectDevicesAdapter,
  type ConnectDevicesRemotePeersApi,
} from "./connect-devices-host-adapter.ts";
import { PeerColorPicker, PEER_COLOR_LABEL } from "./PeerColorPicker.tsx";
import {
  dispatchOpenAddRemoteWorkspace,
  dispatchRemotePeersUpdated,
  REMOTE_PEERS_SERVER_CHANGED_EVENT,
  REMOTE_PEERS_UPDATED_EVENT,
  type RemotePeersUpdatedDetail,
} from "./remote-peers-events.ts";
import {
  BidirectionalIcon,
  CheckMarkIcon,
  CloseIcon,
  hostPlatformLabel,
  LockIcon,
  normalizeHostPlatform,
  PlatformOsIcon,
  UnlockIcon,
  UpgradeArrowIcon,
} from "./RemoteHostIcon.tsx";
import {
  AddPeerModal,
  EditLocalComputerModal,
  EditPeerModal,
  RemovePeerModal,
  TRANSPORT_LABEL,
  errorMessageOf as messageOf,
  type RemotePeersTranslate as Translate,
} from "./RemotePeerModals.tsx";
import { PairingReportBanner, SyncMeshModal } from "./RemotePeerPairing.tsx";
import { RemotePeerBindAccountModal } from "./RemotePeerBindAccountModal.tsx";
import {
  ConfirmRunningTasksUpgradeModal,
  LegacyPeerUpgradeModal,
} from "./RemotePeerUpgradeModals.tsx";
import { RemotePeersEmptyState } from "./RemotePeersEmptyState.tsx";
import { RemotePeersTopology, topologyEdgeKey } from "./RemotePeersTopology.tsx";
import {
  formatPeerEndpointDisplay,
  isSshPeer,
  type RemotePeerSummaryWithSsh,
} from "./ssh-peer-contracts.ts";
import css from "./RemotePeersPanel.module.css";

interface CachedPeerList {
  peers: RemotePeerSummaryWithSsh[];
  localHostname?: string;
  localDefaultHostname?: string;
  localCustomName?: string | null;
  localPlatform?: string;
  localVersion?: string;
  latestVersion?: string | null;
}

type ListView =
  { kind: "loading" } | ({ kind: "ready" } & CachedPeerList) | { kind: "failed"; message: string };

type LoadMode = "initial" | "background" | "silent";

// Distinguish "never fetched" (`undefined`) from "fetched and empty" (`[]`).
let cachedList: CachedPeerList | undefined;
let inFlightPeers: Promise<CachedPeerList> | undefined;
let cacheGeneration = 0;

function fetchRemotePeers(
  api: Pick<ConnectDevicesRemotePeersApi, "list"> = remotePeersApi,
  force = false,
  refreshLatest = false,
): Promise<CachedPeerList> {
  if (!force && inFlightPeers !== undefined) return inFlightPeers;
  if (force) {
    cacheGeneration += 1;
  }
  const generation = cacheGeneration;
  const request = api
    .list(refreshLatest ? { refreshLatest: true } : undefined)
    .then((result) => {
      const next: CachedPeerList = {
        peers: result.peers,
        ...(result.localHostname !== undefined ? { localHostname: result.localHostname } : {}),
        ...(result.localDefaultHostname !== undefined
          ? { localDefaultHostname: result.localDefaultHostname }
          : {}),
        ...(result.localCustomName !== undefined
          ? { localCustomName: result.localCustomName }
          : {}),
        ...(result.localPlatform ? { localPlatform: result.localPlatform } : {}),
        ...(result.localVersion ? { localVersion: result.localVersion } : {}),
        ...(result.latestVersion !== undefined ? { latestVersion: result.latestVersion } : {}),
      };
      if (generation === cacheGeneration) {
        cachedList = next;
      }
      return next;
    })
    .finally(() => {
      if (inFlightPeers === request) {
        inFlightPeers = undefined;
      }
    });
  inFlightPeers = request;
  return request;
}

function updateCachedPeers(
  updater: (peers: RemotePeerSummaryWithSsh[]) => RemotePeerSummaryWithSsh[],
): void {
  cacheGeneration += 1;
  inFlightPeers = undefined;
  if (cachedList !== undefined) {
    cachedList = { ...cachedList, peers: updater(cachedList.peers) };
  }
}

function updateCachedLocalName(updated: RemotePeerSetLocalNameResult): void {
  cacheGeneration += 1;
  inFlightPeers = undefined;
  if (cachedList !== undefined) {
    cachedList = {
      ...cachedList,
      localHostname: updated.localHostname,
      localDefaultHostname: updated.localDefaultHostname,
      localCustomName: updated.localCustomName,
    };
  }
}

export function prefetchRemotePeers(
  api: Pick<ConnectDevicesRemotePeersApi, "list"> = remotePeersApi,
): void {
  void fetchRemotePeers(api).catch(() => undefined);
}

export function clearRemotePeersCache(): void {
  cacheGeneration += 1;
  cachedList = undefined;
  inFlightPeers = undefined;
}

const STATE_LABEL: Record<RemotePeerState, Parameters<Translate>[0]> = {
  connected: "remotePeers.state.connected",
  connecting: "remotePeers.state.connecting",
  "auth-error": "remotePeers.state.authError",
  offline: "remotePeers.state.offline",
  disabled: "remotePeers.state.disabled",
};

const CONNECTING_POLL_DELAYS_MS = [800, 1_200, 1_500, 2_000, 2_500, 3_000] as const;
const UPGRADING_POLL_INTERVAL_MS = 1_500;

export function upgradePhaseLabel(
  upgrade: RemotePeerUpgradeState | undefined,
  t: Translate,
): string {
  if (!upgrade) return t("remotePeers.upgrade.phase.starting");
  switch (upgrade.phase) {
    case "starting":
      return t("remotePeers.upgrade.phase.starting");
    case "prepared":
      return t("remotePeers.upgrade.phase.prepared");
    case "downloading":
      if (upgrade.npmDownload && upgrade.npmDownload.total > 0) {
        return t("remotePeers.upgrade.phase.downloadingNpm", {
          completed: upgrade.npmDownload.completed,
          total: upgrade.npmDownload.total,
        });
      }
      if (
        upgrade.downloadedBytes !== undefined &&
        upgrade.totalBytes !== undefined &&
        upgrade.totalBytes > 0
      ) {
        const percent = Math.min(
          100,
          Math.max(0, Math.floor((upgrade.downloadedBytes / upgrade.totalBytes) * 100)),
        );
        return t("remotePeers.upgrade.phase.downloadingPct", { percent });
      }
      return t("remotePeers.upgrade.phase.downloading");
    case "waiting-for-exit":
      return t("remotePeers.upgrade.phase.waitingForExit");
    case "installing":
      return t("remotePeers.upgrade.phase.installing");
    case "restarting":
      return t("remotePeers.upgrade.phase.restarting");
    case "reconnecting":
      return t("remotePeers.upgrade.phase.reconnecting");
    case "succeeded":
      return t("remotePeers.upgrade.succeeded");
    case "failed":
      return t("remotePeers.upgrade.retry");
  }
}

export interface RemotePeerUpgradeDisplayState {
  upgrading: boolean;
  activeUpgradePhase: RemotePeerUpgradeState["phase"] | undefined;
  activeUpgradeLabel: string | undefined;
  upgradeSucceeded: boolean;
  upgradeFailed: boolean;
}

export function resolveRemotePeerUpgradeDisplay(
  upgrade: RemotePeerUpgradeState | undefined,
  options: {
    requestPending: boolean;
    dismissed: boolean;
    t: Translate;
  },
): RemotePeerUpgradeDisplayState {
  const hasActivePhase = isRemotePeerUpgradeActivePhase(upgrade?.phase);
  const activeUpgrade = hasActivePhase ? upgrade : undefined;
  const upgrading = options.requestPending || hasActivePhase;
  return {
    upgrading,
    activeUpgradePhase: upgrading ? (activeUpgrade?.phase ?? "starting") : undefined,
    activeUpgradeLabel: upgrading ? upgradePhaseLabel(activeUpgrade, options.t) : undefined,
    upgradeSucceeded: !upgrading && upgrade?.phase === "succeeded" && !options.dismissed,
    upgradeFailed: !upgrading && upgrade?.phase === "failed" && !options.dismissed,
  };
}

export function RemotePeersPanel({
  t,
  localWeb,
  onRefreshAccess,
  onOpenShareTab,
  onWebNotRunning,
}: {
  t: Translate;
  localWeb: boolean;
  onRefreshAccess: () => void;
  onOpenShareTab?: () => void;
  onWebNotRunning?: () => void;
}): ReactNode {
  const adapter = useConnectDevicesAdapter();
  const peersApi = adapter.remotePeers;
  const [view, setView] = useState<ListView>(() =>
    cachedList !== undefined
      ? {
          kind: "ready",
          peers: cachedList.peers,
          ...(cachedList.localHostname !== undefined
            ? { localHostname: cachedList.localHostname }
            : {}),
          ...(cachedList.localDefaultHostname !== undefined
            ? { localDefaultHostname: cachedList.localDefaultHostname }
            : {}),
          ...(cachedList.localCustomName !== undefined
            ? { localCustomName: cachedList.localCustomName }
            : {}),
          ...(cachedList.localPlatform ? { localPlatform: cachedList.localPlatform } : {}),
          ...(cachedList.localVersion ? { localVersion: cachedList.localVersion } : {}),
          ...(cachedList.latestVersion !== undefined
            ? { latestVersion: cachedList.latestVersion }
            : {}),
        }
      : { kind: "loading" },
  );
  const [refreshing, setRefreshing] = useState(false);
  const [unpairedAccountDevices, setUnpairedAccountDevices] = useState(0);
  const [accountService, setAccountService] = useState<string | null>(null);
  const [bindingPeer, setBindingPeer] = useState<RemotePeerSummaryWithSsh | null>(null);
  const handleServiceChange = useCallback((url: string | null) => {
    setAccountService(url);
    if (!url) setBindingPeer(null);
  }, []);
  const [addModalTab, setAddModalTab] = useState<"standard" | "ssh" | null>(null);
  const [syncMeshOpen, setSyncMeshOpen] = useState(false);
  const pairedNodeIds = useMemo(
    () =>
      new Set(view.kind === "ready" ? view.peers.flatMap((p) => (p.nodeId ? [p.nodeId] : [])) : []),
    [view],
  );
  const [topologyExpanded, setTopologyExpanded] = useState(false);
  const topologyPanelId = useId();
  const [openMenuPeerId, setOpenMenuPeerId] = useState<string | null>(null);

  const [reconnectingIds, setReconnectingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [pairingIds, setPairingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [togglingIds, setTogglingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [upgradingIds, setUpgradingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [dismissedUpgradeKeys, setDismissedUpgradeKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [confirmTasksUpgrade, setConfirmTasksUpgrade] = useState<{
    peer: RemotePeerSummaryWithSsh;
    runningTaskCount: number;
    targetVersion?: string;
  } | null>(null);
  const [legacyUpgradeModal, setLegacyUpgradeModal] = useState<{
    peer: RemotePeerSummaryWithSsh;
    mode: "legacy" | "unsupported";
    currentVersion?: string;
    targetVersion?: string;
    reason?: string;
    recommendedCommand: string;
    fallbackCommand?: string;
  } | null>(null);
  const [editingLocal, setEditingLocal] = useState(false);
  const [editingPeer, setEditingPeer] = useState<RemotePeerSummaryWithSsh | null>(null);
  const [removingPeer, setRemovingPeer] = useState<RemotePeerSummaryWithSsh | null>(null);
  const [removeBusy, setRemoveBusy] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [pairingReport, setPairingReport] = useState<RemotePeerPairingReport | null>(null);
  const [recentEdgeKeys, setRecentEdgeKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [recentPeerIds, setRecentPeerIds] = useState<ReadonlySet<string>>(() => new Set());
  const [selfEventSource] = useState(() => Symbol("remote-peers-panel"));
  const loadSeqRef = useRef(0);
  const recentEdgeTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const recentPeerTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const openShareTab = onOpenShareTab ?? (() => undefined);

  const highlightPairingChanges = useCallback((report: RemotePeerPairingReport): void => {
    const edges = new Set<string>();
    const peerIds = new Set<string>();
    for (const step of report.results) {
      if (step.status !== "added" && step.status !== "updated") continue;
      edges.add(topologyEdgeKey(step.targetPeerId, step.introducedHost));
      peerIds.add(step.targetPeerId);
    }
    if (edges.size > 0) {
      clearTimeout(recentEdgeTimerRef.current);
      setRecentEdgeKeys(edges);
      recentEdgeTimerRef.current = setTimeout(() => setRecentEdgeKeys(new Set()), 3_500);
    }
    if (peerIds.size > 0) {
      clearTimeout(recentPeerTimerRef.current);
      setRecentPeerIds(peerIds);
      recentPeerTimerRef.current = setTimeout(() => setRecentPeerIds(new Set()), 1_500);
    }
  }, []);

  useEffect(() => {
    return () => {
      clearTimeout(recentEdgeTimerRef.current);
      clearTimeout(recentPeerTimerRef.current);
    };
  }, []);

  const loadPeers = useCallback(
    async (mode: LoadMode = "initial", force = false, refreshLatest = false): Promise<void> => {
      const seq = ++loadSeqRef.current;
      const showSpinner = mode === "background";
      if (showSpinner) setRefreshing(true);
      try {
        const result = await fetchRemotePeers(peersApi, force, refreshLatest);
        if (seq !== loadSeqRef.current) return;
        setView({ kind: "ready", ...result });
      } catch (cause) {
        if (seq !== loadSeqRef.current) return;
        if (adapter.isWebNotRunningError(cause)) {
          onWebNotRunning?.();
          return;
        }
        if (mode === "initial") {
          setView({ kind: "failed", message: messageOf(cause) });
        }
      } finally {
        if (seq === loadSeqRef.current) setRefreshing(false);
      }
    },
    [adapter, onWebNotRunning, peersApi],
  );

  useEffect(() => {
    if (cachedList !== undefined) {
      setView({
        kind: "ready",
        peers: cachedList.peers,
        ...(cachedList.localHostname !== undefined
          ? { localHostname: cachedList.localHostname }
          : {}),
        ...(cachedList.localDefaultHostname !== undefined
          ? { localDefaultHostname: cachedList.localDefaultHostname }
          : {}),
        ...(cachedList.localCustomName !== undefined
          ? { localCustomName: cachedList.localCustomName }
          : {}),
        ...(cachedList.localPlatform ? { localPlatform: cachedList.localPlatform } : {}),
        ...(cachedList.localVersion ? { localVersion: cachedList.localVersion } : {}),
        ...(cachedList.latestVersion !== undefined
          ? { latestVersion: cachedList.latestVersion }
          : {}),
      });
      void loadPeers("silent");
    } else {
      void loadPeers("initial");
    }
    return () => {
      loadSeqRef.current += 1;
    };
  }, [loadPeers]);

  const commitLocalPeersUpdate = useCallback(
    (updater: (peers: RemotePeerSummaryWithSsh[]) => RemotePeerSummaryWithSsh[]): void => {
      loadSeqRef.current += 1;
      updateCachedPeers(updater);
      setView((current) =>
        current.kind === "ready" ? { ...current, peers: updater(current.peers) } : current,
      );
    },
    [],
  );

  const commitLocalNameUpdate = useCallback((updated: RemotePeerSetLocalNameResult): void => {
    loadSeqRef.current += 1;
    updateCachedLocalName(updated);
    setView((current) =>
      current.kind === "ready"
        ? {
            ...current,
            localHostname: updated.localHostname,
            localDefaultHostname: updated.localDefaultHostname,
            localCustomName: updated.localCustomName,
          }
        : current,
    );
  }, []);

  useEffect(() => {
    const refresh = () => {
      void loadPeers("background", true);
    };
    const onPeersUpdated = (event: Event) => {
      const detail = (event as CustomEvent<RemotePeersUpdatedDetail | undefined>).detail;
      if (detail?.source === selfEventSource) return;
      refresh();
    };
    let serverChangedTimer: ReturnType<typeof setTimeout> | undefined;
    const onServerPeersChanged = () => {
      clearTimeout(serverChangedTimer);
      serverChangedTimer = setTimeout(() => {
        void loadPeers("silent", true);
      }, 150);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") refresh();
    };
    window.addEventListener(REMOTE_PEERS_UPDATED_EVENT, onPeersUpdated);
    window.addEventListener(REMOTE_PEERS_SERVER_CHANGED_EVENT, onServerPeersChanged);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      clearTimeout(serverChangedTimer);
      window.removeEventListener(REMOTE_PEERS_UPDATED_EVENT, onPeersUpdated);
      window.removeEventListener(REMOTE_PEERS_SERVER_CHANGED_EVENT, onServerPeersChanged);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [loadPeers, selfEventSource]);

  const connectingKey =
    view.kind === "ready"
      ? view.peers
          .filter((peer) => peer.enabled && peer.state === "connecting")
          .map((peer) => peer.peerId)
          .sort()
          .join(",")
      : "";

  useEffect(() => {
    if (connectingKey === "") return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = (attempt: number): void => {
      const delay = CONNECTING_POLL_DELAYS_MS[attempt];
      if (delay === undefined) return;
      timer = setTimeout(() => {
        if (cancelled) return;
        void loadPeers("silent", true).then(() => {
          if (!cancelled) poll(attempt + 1);
        });
      }, delay);
    };
    poll(0);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [connectingKey, loadPeers]);

  const activeUpgradingKey =
    view.kind === "ready"
      ? view.peers
          .filter((peer) => peer.enabled && isRemotePeerUpgradeActivePhase(peer.upgrade?.phase))
          .map((peer) => peer.peerId)
          .sort()
          .join(",")
      : "";

  useEffect(() => {
    if (activeUpgradingKey === "") return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = (): void => {
      timer = setTimeout(() => {
        if (cancelled) return;
        void loadPeers("silent", true).finally(() => {
          if (!cancelled) poll();
        });
      }, UPGRADING_POLL_INTERVAL_MS);
    };
    poll();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [activeUpgradingKey, loadPeers]);

  const handleColorChange = async (
    peer: RemotePeerSummaryWithSsh,
    color: RemotePeerColor,
  ): Promise<void> => {
    if (peer.color === color) return;
    setActionError(null);
    const optimistic: RemotePeerSummaryWithSsh = { ...peer, color };
    const replaceOptimistic = (peers: RemotePeerSummaryWithSsh[]): RemotePeerSummaryWithSsh[] =>
      peers.map((item) => (item.peerId === peer.peerId ? optimistic : item));
    commitLocalPeersUpdate(replaceOptimistic);
    try {
      const { peer: updated } = await peersApi.update({
        peerId: peer.peerId,
        color,
      });
      const replacePeer = (peers: RemotePeerSummaryWithSsh[]): RemotePeerSummaryWithSsh[] =>
        peers.map((item) => (item.peerId === updated.peerId ? updated : item));
      commitLocalPeersUpdate(replacePeer);
      dispatchRemotePeersUpdated({ source: selfEventSource });
    } catch (cause) {
      const revertPeer = (peers: RemotePeerSummaryWithSsh[]): RemotePeerSummaryWithSsh[] =>
        peers.map((item) => (item.peerId === peer.peerId ? peer : item));
      commitLocalPeersUpdate(revertPeer);
      setActionError(t("remotePeers.actionFailed", { message: messageOf(cause) }));
    }
  };

  const handleToggleEnabled = async (
    peer: RemotePeerSummaryWithSsh,
    enabled: boolean,
  ): Promise<void> => {
    setActionError(null);
    setTogglingIds((prev) => new Set(prev).add(peer.peerId));
    try {
      const { peer: updated } = await peersApi.update({
        peerId: peer.peerId,
        enabled,
      });
      const replacePeer = (peers: RemotePeerSummaryWithSsh[]): RemotePeerSummaryWithSsh[] =>
        peers.map((item) => (item.peerId === updated.peerId ? updated : item));
      commitLocalPeersUpdate(replacePeer);
      dispatchRemotePeersUpdated({ source: selfEventSource });
    } catch (cause) {
      setActionError(t("remotePeers.actionFailed", { message: messageOf(cause) }));
    } finally {
      setTogglingIds((prev) => {
        const next = new Set(prev);
        next.delete(peer.peerId);
        return next;
      });
    }
  };

  const handleReconnect = async (peer: RemotePeerSummaryWithSsh): Promise<void> => {
    setActionError(null);
    setReconnectingIds((prev) => new Set(prev).add(peer.peerId));
    try {
      const { peer: updated } = await peersApi.reconnect(peer.peerId);
      const replacePeer = (peers: RemotePeerSummaryWithSsh[]): RemotePeerSummaryWithSsh[] =>
        peers.map((item) => (item.peerId === updated.peerId ? updated : item));
      commitLocalPeersUpdate(replacePeer);
      dispatchRemotePeersUpdated({ source: selfEventSource });
    } catch (cause) {
      setActionError(t("remotePeers.actionFailed", { message: messageOf(cause) }));
    } finally {
      setReconnectingIds((prev) => {
        const next = new Set(prev);
        next.delete(peer.peerId);
        return next;
      });
    }
  };

  const handlePairBack = async (peer: RemotePeerSummaryWithSsh): Promise<void> => {
    setActionError(null);
    setPairingIds((prev) => new Set(prev).add(peer.peerId));
    try {
      const report = await peersApi.syncMesh({
        peerIds: [peer.peerId],
        includeSelf: true,
        includeMesh: false,
      });
      if (report.results.length > 0) {
        setPairingReport(report);
        highlightPairingChanges(report);
      }
      await loadPeers("background", true);
      dispatchRemotePeersUpdated({ source: selfEventSource });
    } catch (cause) {
      setActionError(t("remotePeers.actionFailed", { message: messageOf(cause) }));
    } finally {
      setPairingIds((prev) => {
        const next = new Set(prev);
        next.delete(peer.peerId);
        return next;
      });
    }
  };

  const handleConfirmRemove = async (): Promise<void> => {
    if (removingPeer === null) return;
    const removedPeerId = removingPeer.peerId;
    setRemoveBusy(true);
    setRemoveError(null);
    try {
      await peersApi.remove(removedPeerId);
      const filterRemoved = (peers: RemotePeerSummaryWithSsh[]): RemotePeerSummaryWithSsh[] =>
        peers.filter((item) => item.peerId !== removedPeerId);
      commitLocalPeersUpdate(filterRemoved);
      setRemovingPeer(null);
      dispatchRemotePeersUpdated({ source: selfEventSource });
    } catch (cause) {
      setRemoveError(t("remotePeers.actionFailed", { message: messageOf(cause) }));
    } finally {
      setRemoveBusy(false);
    }
  };

  const handleUpgradePeer = async (
    peer: RemotePeerSummaryWithSsh,
    confirmRunningTasks = false,
  ): Promise<void> => {
    if (upgradingIds.has(peer.peerId)) return;
    setActionError(null);
    setActionNotice(null);
    setUpgradingIds((prev) => new Set(prev).add(peer.peerId));
    try {
      const result = await peersApi.upgrade({
        peerId: peer.peerId,
        ...(confirmRunningTasks ? { confirmRunningTasks: true } : {}),
      });
      const replacePeer = (peers: RemotePeerSummaryWithSsh[]): RemotePeerSummaryWithSsh[] =>
        peers.map((item) => (item.peerId === result.peer.peerId ? result.peer : item));
      commitLocalPeersUpdate(replacePeer);
      if (result.status === "confirm-running-tasks") {
        setConfirmTasksUpgrade({
          peer: result.peer,
          runningTaskCount: result.runningTaskCount ?? 1,
          ...(result.targetVersion ? { targetVersion: result.targetVersion } : {}),
        });
        return;
      }
      setConfirmTasksUpgrade(null);
      if (result.status === "unsupported-legacy") {
        setLegacyUpgradeModal({
          peer: result.peer,
          mode: "legacy",
          ...((result.currentVersion ?? formatRemotePeerVersion(peer.version))
            ? { currentVersion: result.currentVersion ?? formatRemotePeerVersion(peer.version) }
            : {}),
          ...((result.targetVersion ??
          (view.kind === "ready" ? (view.latestVersion ?? undefined) : undefined))
            ? {
                targetVersion:
                  result.targetVersion ??
                  (view.kind === "ready" ? (view.latestVersion ?? undefined) : undefined),
              }
            : {}),
          recommendedCommand: result.recommendedCommand ?? "codexhost update",
          ...(result.fallbackCommand ? { fallbackCommand: result.fallbackCommand } : {}),
        });
        return;
      }
      if (result.status === "unsupported") {
        setLegacyUpgradeModal({
          peer: result.peer,
          mode: "unsupported",
          ...(result.currentVersion ? { currentVersion: result.currentVersion } : {}),
          ...(result.targetVersion ? { targetVersion: result.targetVersion } : {}),
          ...(result.error ? { reason: result.error } : {}),
          recommendedCommand: result.recommendedCommand ?? "codexhost update",
          ...(result.fallbackCommand ? { fallbackCommand: result.fallbackCommand } : {}),
        });
        return;
      }
      if (result.status === "up-to-date") {
        setActionNotice(t("remotePeers.upgrade.upToDate", { name: peer.name }));
        dispatchRemotePeersUpdated({ source: selfEventSource });
        return;
      }
      if (result.status === "failed") {
        setActionError(
          t("remotePeers.actionFailed", {
            message: result.error ?? "Update failed",
          }),
        );
        return;
      }
      dispatchRemotePeersUpdated({ source: selfEventSource });
    } catch (cause) {
      setConfirmTasksUpgrade(null);
      setActionError(t("remotePeers.actionFailed", { message: messageOf(cause) }));
    } finally {
      setUpgradingIds((prev) => {
        const next = new Set(prev);
        next.delete(peer.peerId);
        return next;
      });
    }
  };

  const enabledPeers = view.kind === "ready" ? view.peers.filter((peer) => peer.enabled) : [];
  const hasEnabledPeers = enabledPeers.length > 0;
  const hasMutualTopology = enabledPeers.some(
    (peer) => peer.pairedBack === true || (peer.linkedPeerIds?.length ?? 0) > 0,
  );
  const showTopologyDirectly = enabledPeers.length >= 2 || hasMutualTopology;

  return (
    <div className={css.panel} data-remote-peers-panel>
      <header className={css.header}>
        <div className={css.headerText}>
          <p className={css.description}>{t("remotePeers.subtitle")}</p>
        </div>
        <div className={css.headerActions}>
          <Tooltip label={t("remotePeers.refresh")} side="bottom" delayMs={400}>
            <button
              type="button"
              className={settingsControlStyles.iconButton}
              aria-label={t("remotePeers.refresh")}
              disabled={refreshing}
              onClick={() => {
                onRefreshAccess();
                void loadPeers("background", true, true);
              }}
            >
              {refreshing ? (
                <StateDot state="ongoing" size={15} inheritColor />
              ) : (
                <IconRefreshOutlineRegular size={15} />
              )}
            </button>
          </Tooltip>
          {hasEnabledPeers && (
            <Button
              variant="outline"
              className={css.inlineAction}
              icon={<BidirectionalIcon size={14} />}
              onClick={() => setSyncMeshOpen(true)}
            >
              {t("remotePeers.syncMesh.button")}
            </Button>
          )}
          <Button
            variant="tinted"
            className={settingsControlStyles.tintedAction}
            icon={<IconPlusOutlineRegular size={14} />}
            onClick={() => setAddModalTab("standard")}
          >
            {t("remotePeers.add")}
          </Button>
        </div>
      </header>

      {actionError !== null && (
        <p className={css.error} role="alert">
          {actionError}
        </p>
      )}

      {actionNotice !== null && (
        <p className={css.actionNotice} role="status">
          {actionNotice}
        </p>
      )}

      {pairingReport !== null && (
        <PairingReportBanner
          report={pairingReport}
          onDismiss={() => setPairingReport(null)}
          t={t}
        />
      )}

      {view.kind === "loading" ? (
        <SettingsGroup aria-label={t("remotePeers.loading")}>
          <div role="status" aria-busy="true">
            <span className={css.srOnly}>{t("remotePeers.loading")}</span>
            {[0, 1].map((idx) => (
              <div key={idx} className={css.peerSkeletonRow} aria-hidden="true">
                <span className={`${css.peerSkeletonBlock} ${css.peerSkeletonDot}`} />
                <div className={css.peerSkeletonText}>
                  <span className={`${css.peerSkeletonBlock} ${css.peerSkeletonName}`} />
                  <span className={`${css.peerSkeletonBlock} ${css.peerSkeletonMeta}`} />
                </div>
                <span className={`${css.peerSkeletonBlock} ${css.peerSkeletonToggle}`} />
              </div>
            ))}
          </div>
        </SettingsGroup>
      ) : view.kind === "failed" ? (
        <SettingsGroup aria-label={t("remotePeers.listTitle")}>
          <div className={css.errorRow} role="alert">
            <p className={css.error}>{t("remotePeers.loadFailed", { message: view.message })}</p>
            <Button
              variant="outline"
              className={css.inlineAction}
              onClick={() => void loadPeers("initial")}
            >
              {t("remotePeers.retry")}
            </Button>
          </div>
        </SettingsGroup>
      ) : (
        <SettingsGroup aria-label={t("remotePeers.listTitle")}>
          {(() => {
            const localDisplayName = view.localHostname?.trim() || t("remotePeers.local.badge");
            const localDefaultName = view.localDefaultHostname?.trim() ?? "";
            const localCustomName = view.localCustomName ?? null;
            const localOsKind = normalizeHostPlatform(view.localPlatform);
            const localOsLabel = hostPlatformLabel(view.localPlatform);
            const localVersion = formatRemotePeerVersion(view.localVersion);
            const localMetaLine = [
              localCustomName && localDefaultName && localCustomName !== localDefaultName
                ? t("remotePeers.local.defaultMeta", { name: localDefaultName })
                : undefined,
              localVersion ? `v${localVersion}` : undefined,
            ]
              .filter(Boolean)
              .join(" · ");
            return (
              <SettingsRow
                data-local-computer-row=""
                title={
                  <span className={css.peerTitleCore}>
                    <span
                      className={css.colorDot}
                      data-color="green"
                      data-state="connected"
                      aria-hidden="true"
                    />
                    <span className={css.peerName}>{localDisplayName}</span>
                  </span>
                }
                titleAccessory={
                  <>
                    {localOsKind !== "unknown" && localOsLabel !== undefined && (
                      <span
                        className={css.peerOsIcon}
                        data-os={localOsKind}
                        role="img"
                        aria-label={localOsLabel}
                        title={localOsLabel}
                      >
                        <PlatformOsIcon
                          platform={view.localPlatform}
                          size={localOsKind === "win32" ? 11 : 12}
                        />
                      </span>
                    )}
                    <Tag tone="neutral" className={css.peerTag}>
                      <span data-local-badge="true">{t("remotePeers.local.badge")}</span>
                    </Tag>
                  </>
                }
                description={
                  localMetaLine !== "" ? (
                    <span className={css.peerMetaRow}>{localMetaLine}</span>
                  ) : undefined
                }
                control={
                  <Tooltip label={t("remotePeers.action.edit")} side="top" delayMs={250}>
                    <button
                      type="button"
                      className={css.iconButton}
                      data-local-computer-edit
                      aria-label={t("remotePeers.local.editAction", { name: localDisplayName })}
                      onClick={() => {
                        setActionError(null);
                        setEditingLocal(true);
                      }}
                    >
                      <UiIcon icon={Pen2Icon} size={14} />
                    </button>
                  </Tooltip>
                }
              />
            );
          })()}
          {view.peers.length === 0 && unpairedAccountDevices === 0 ? (
            <RemotePeersEmptyState
              onAddStandard={() => setAddModalTab("standard")}
              onAddSsh={() => setAddModalTab("ssh")}
              t={t}
            />
          ) : (
            view.peers.map((peer) => {
              const reconnecting = reconnectingIds.has(peer.peerId);
              const pairingBack = pairingIds.has(peer.peerId);
              const toggling = togglingIds.has(peer.peerId);
              const sshPeer = isSshPeer(peer);
              const connected = peer.enabled && peer.state === "connected";
              const canQuickPairBack =
                connected && peer.supportsPeerPairing !== false && peer.pairedBack !== true;
              const latestVersion = view.latestVersion ?? null;
              const peerVersion = formatRemotePeerVersion(peer.version);
              const upgrade = peer.upgrade;
              const upgradeDismissKey = upgrade
                ? `${peer.peerId}:${upgrade.phase}:${String(upgrade.updatedAt)}`
                : "";
              const {
                upgrading,
                activeUpgradePhase,
                activeUpgradeLabel,
                upgradeSucceeded,
                upgradeFailed,
              } = resolveRemotePeerUpgradeDisplay(upgrade, {
                requestPending: upgradingIds.has(peer.peerId),
                dismissed: dismissedUpgradeKeys.has(upgradeDismissKey),
                t,
              });
              const outdated =
                connected &&
                !upgrading &&
                !upgradeSucceeded &&
                isRemotePeerVersionOutdated(peer.version, latestVersion);
              const menuOpen = openMenuPeerId === peer.peerId;
              const toggleLabel = t(
                peer.enabled ? "remotePeers.action.disable" : "remotePeers.action.enable",
                { name: peer.name },
              );
              const showLastError =
                !upgrading &&
                (peer.state === "offline" || peer.state === "auth-error") &&
                peer.lastError !== undefined &&
                peer.lastError !== "";
              const endpointDisplay = formatPeerEndpointDisplay(peer, {
                officialRelayLabel: t("remotePeers.pairing.selfKind.officialRelay"),
              });
              const metaLine = [
                endpointDisplay,
                peerVersion ? `v${peerVersion}` : undefined,
                t("remotePeers.projectCount", { count: peer.projectCount }),
                peer.latencyMs !== undefined
                  ? t("remotePeers.latencyMs", { ms: peer.latencyMs })
                  : undefined,
              ]
                .filter(Boolean)
                .join(" · ");

              const peerColor = resolveRemotePeerColor(peer.hostId, peer.color);
              const peerOsKind = normalizeHostPlatform(peer.platform);
              const peerOsLabel = hostPlatformLabel(peer.platform);
              const dotDescription = `${t(PEER_COLOR_LABEL[peerColor])} · ${t(STATE_LABEL[peer.state])}`;
              const hasUpgradeSlot = upgrading || upgradeSucceeded || outdated;

              const rowIssues =
                showLastError || (upgradeFailed && upgrade?.error) ? (
                  <div className={css.peerIssues}>
                    {showLastError && (
                      <p className={css.peerErrorNote} role="alert" title={peer.lastError}>
                        {peer.lastError}
                      </p>
                    )}
                    {upgradeFailed && upgrade?.error && (
                      <div
                        className={css.peerUpdateFailureRow}
                        role="alert"
                        data-peer-upgrade-state="failed"
                      >
                        <span className={css.peerUpdateFailureText} title={upgrade.error}>
                          {upgrade.error}
                        </span>
                        <div className={css.peerUpdateFailureActions}>
                          {connected && (
                            <button
                              type="button"
                              className={css.peerUpdateRetryBtn}
                              disabled={upgrading || toggling}
                              onClick={() => void handleUpgradePeer(peer)}
                            >
                              {t("remotePeers.upgrade.retry")}
                            </button>
                          )}
                          <button
                            type="button"
                            className={css.peerUpdateDismissBtn}
                            aria-label={t("remotePeers.upgrade.dismiss")}
                            onClick={() =>
                              setDismissedUpgradeKeys((prev) =>
                                new Set(prev).add(upgradeDismissKey),
                              )
                            }
                          >
                            <CloseIcon size={11} />
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                ) : undefined;

              return (
                <SettingsRow
                  key={peer.peerId}
                  className={css.peerSettingsRow}
                  data-peer-id={peer.peerId}
                  data-peer-state={peer.state}
                  data-recent={recentPeerIds.has(peer.peerId) || undefined}
                  title={
                    <span className={css.peerTitleCore}>
                      <span
                        className={css.colorDot}
                        data-color={peerColor}
                        data-state={peer.state}
                        role="img"
                        aria-label={dotDescription}
                        title={dotDescription}
                      />
                      <span className={css.peerName}>{peer.name}</span>
                    </span>
                  }
                  titleAccessory={
                    <>
                      {peerOsKind !== "unknown" && peerOsLabel !== undefined && (
                        <span
                          className={css.peerOsIcon}
                          data-os={peerOsKind}
                          role="img"
                          aria-label={peerOsLabel}
                          title={peerOsLabel}
                        >
                          <PlatformOsIcon
                            platform={peer.platform}
                            size={peerOsKind === "win32" ? 11 : 12}
                          />
                        </span>
                      )}
                      {sshPeer ? (
                        <Tooltip
                          label={t("remotePeers.ssh.encryptedTooltip")}
                          side="top"
                          delayMs={250}
                        >
                          <Tag tone="neutral" className={css.peerTag}>
                            <span className={css.tagInner} data-transport="ssh">
                              <LockIcon size={10} />
                              <span>{t(TRANSPORT_LABEL[peer.transportKind])}</span>
                            </span>
                          </Tag>
                        </Tooltip>
                      ) : (
                        <span className={css.transportWord}>
                          {t(TRANSPORT_LABEL[peer.transportKind])}
                        </span>
                      )}
                      {connected && peer.pairedBack === true && (
                        <Tooltip
                          label={t("remotePeers.pairedBack.tooltip")}
                          side="top"
                          delayMs={250}
                        >
                          <Tag tone="neutral" className={css.peerTag}>
                            <span className={css.tagInner} data-paired-back="true">
                              <BidirectionalIcon size={11} />
                              <span>{t("remotePeers.pairedBack.badge")}</span>
                            </span>
                          </Tag>
                        </Tooltip>
                      )}
                      {!connected && (
                        <span className={css.stateText} data-state={peer.state}>
                          {t(STATE_LABEL[peer.state])}
                        </span>
                      )}
                    </>
                  }
                  description={
                    <span className={css.peerMetaRow}>
                      <span className={css.peerMeta} title={endpointDisplay}>
                        {metaLine}
                      </span>
                      {!sshPeer && !peer.encrypted && (
                        <Tooltip label={t("remotePeers.plainHttpTooltip")} side="top" delayMs={250}>
                          <span
                            className={css.unlockIcon}
                            role="img"
                            aria-label={t("remotePeers.plainHttpTooltip")}
                          >
                            <UnlockIcon />
                          </span>
                        </Tooltip>
                      )}
                    </span>
                  }
                  control={
                    <div className={css.peerControls}>
                      {hasUpgradeSlot && (
                        <div className={css.peerUpdateSlot}>
                          {upgrading ? (
                            <span
                              className={css.updateStatusPill}
                              data-tone="active"
                              role="status"
                              data-peer-upgrade-state={activeUpgradePhase ?? "starting"}
                            >
                              <StateDot state="ongoing" size={12} inheritColor />
                              <span className={css.updateStatusPillLabel}>
                                {activeUpgradeLabel}
                              </span>
                            </span>
                          ) : upgradeSucceeded ? (
                            <Tooltip
                              label={t("remotePeers.upgrade.succeededTooltip", {
                                version:
                                  upgrade?.updatedVersion ?? peerVersion ?? latestVersion ?? "",
                              })}
                              side="top"
                              delayMs={250}
                            >
                              <span
                                className={css.updateStatusPill}
                                data-tone="success"
                                role="status"
                                data-peer-upgrade-state="succeeded"
                              >
                                <CheckMarkIcon className={css.updateSuccessIcon} />
                                <span className={css.updateStatusPillLabel}>
                                  {t("remotePeers.upgrade.succeeded")}
                                </span>
                              </span>
                            </Tooltip>
                          ) : outdated && latestVersion ? (
                            <Tooltip
                              label={t("remotePeers.upgrade.tooltip", {
                                current: peerVersion ?? "",
                                latest: latestVersion,
                              })}
                              side="top"
                              delayMs={250}
                            >
                              <button
                                type="button"
                                className={css.updateActionButton}
                                data-peer-upgrade-action={peer.peerId}
                                disabled={toggling || upgrading}
                                onClick={() => void handleUpgradePeer(peer)}
                              >
                                <UpgradeArrowIcon size={12} />
                                <span>
                                  {t("remotePeers.upgrade.buttonVersion", {
                                    version: latestVersion,
                                  })}
                                </span>
                              </button>
                            </Tooltip>
                          ) : null}
                        </div>
                      )}
                      <div className={css.peerActions}>
                        <Menu
                          open={menuOpen}
                          onClose={() => setOpenMenuPeerId(null)}
                          portal
                          align="end"
                          autoFocus
                          anchor={
                            <button
                              type="button"
                              className={css.iconButton}
                              aria-label={t("remotePeers.action.moreActions")}
                              aria-haspopup="menu"
                              aria-expanded={menuOpen}
                              onClick={() =>
                                setOpenMenuPeerId((current) =>
                                  current === peer.peerId ? null : peer.peerId,
                                )
                              }
                            >
                              <IconEllipsisOutlineRegular size={16} />
                            </button>
                          }
                        >
                          <div className={css.menuColorSection}>
                            <span className={css.menuColorLabel}>
                              {t("remotePeers.field.color")}
                            </span>
                            <PeerColorPicker
                              value={peerColor}
                              size="sm"
                              disabled={toggling}
                              t={t}
                              onChange={(nextColor) => {
                                setOpenMenuPeerId(null);
                                void handleColorChange(peer, nextColor);
                              }}
                            />
                          </div>
                          <div className={css.menuColorDivider} role="separator" />
                          {adapter.canAddRemoteWorkspace && (
                            <MenuItemButton
                              icon={<IconPlusOutlineRegular size={14} />}
                              disabled={!connected || toggling}
                              onSelect={() => {
                                setOpenMenuPeerId(null);
                                dispatchOpenAddRemoteWorkspace(peer.hostId);
                              }}
                            >
                              {t("remotePeers.action.addWorkspace")}
                            </MenuItemButton>
                          )}
                          {outdated && latestVersion && (
                            <MenuItemButton
                              icon={<UpgradeArrowIcon size={14} />}
                              disabled={toggling || upgrading}
                              onSelect={() => {
                                setOpenMenuPeerId(null);
                                void handleUpgradePeer(peer);
                              }}
                            >
                              {t("remotePeers.upgrade.menuAction", { version: latestVersion })}
                            </MenuItemButton>
                          )}
                          {localWeb && accountService && connected && sshPeer && (
                            <MenuItemButton
                              icon={<IconLinkOutlineRegular size={14} />}
                              disabled={toggling || reconnecting || upgrading}
                              onSelect={() => {
                                setOpenMenuPeerId(null);
                                setBindingPeer(peer);
                              }}
                            >
                              {t("remotePeers.action.bindAccount")}
                            </MenuItemButton>
                          )}
                          {canQuickPairBack && (
                            <MenuItemButton
                              icon={
                                pairingBack ? (
                                  <StateDot state="ongoing" size={14} inheritColor />
                                ) : (
                                  <BidirectionalIcon size={14} />
                                )
                              }
                              disabled={pairingBack || toggling}
                              onSelect={() => {
                                setOpenMenuPeerId(null);
                                void handlePairBack(peer);
                              }}
                            >
                              {t(
                                pairingBack
                                  ? "remotePeers.action.pairingBack"
                                  : "remotePeers.action.pairBack",
                              )}
                            </MenuItemButton>
                          )}
                          <MenuItemButton
                            icon={
                              reconnecting ? (
                                <StateDot state="ongoing" size={14} inheritColor />
                              ) : (
                                <IconRefreshOutlineRegular size={14} />
                              )
                            }
                            disabled={reconnecting || toggling || !peer.enabled}
                            onSelect={() => {
                              setOpenMenuPeerId(null);
                              void handleReconnect(peer);
                            }}
                          >
                            {t(
                              reconnecting
                                ? "remotePeers.action.reconnecting"
                                : "remotePeers.action.reconnect",
                            )}
                          </MenuItemButton>
                          <MenuItemButton
                            icon={<IconEditOutlineRegular size={14} />}
                            onSelect={() => {
                              setOpenMenuPeerId(null);
                              setActionError(null);
                              setEditingPeer(peer);
                            }}
                          >
                            {t("remotePeers.action.edit")}
                          </MenuItemButton>
                          <MenuItemButton
                            separatorBefore
                            danger
                            icon={<IconTrashOutlineRegular size={14} />}
                            onSelect={() => {
                              setOpenMenuPeerId(null);
                              setRemoveError(null);
                              setRemovingPeer(peer);
                            }}
                          >
                            {t("remotePeers.action.remove")}
                          </MenuItemButton>
                        </Menu>
                        <Switch
                          checked={peer.enabled}
                          disabled={toggling}
                          label={toggleLabel}
                          title={toggleLabel}
                          className={css.peerSwitch}
                          onChange={(next) => void handleToggleEnabled(peer, next)}
                        />
                      </div>
                    </div>
                  }
                  expanded={rowIssues}
                />
              );
            })
          )}
          <AccountDevicesCard
            t={t}
            mode="inline-peers"
            pairedNodeIds={pairedNodeIds}
            onUnpairedCountChange={setUnpairedAccountDevices}
            onSignedInServiceChange={handleServiceChange}
          />
        </SettingsGroup>
      )}

      {view.kind === "ready" &&
        hasEnabledPeers &&
        (showTopologyDirectly ? (
          <RemotePeersTopology
            peers={view.peers}
            {...(view.localPlatform ? { localPlatform: view.localPlatform } : {})}
            recentEdgeKeys={recentEdgeKeys}
            t={t}
          />
        ) : (
          <SettingsGroup
            aria-label={t("remotePeers.topology.title")}
            data-remote-peers-topology-disclosure=""
          >
            <SettingsRow
              title={t("remotePeers.topology.title")}
              mainClassName={css.expandableRowMain}
              onClick={(event) => {
                if ((event.target as HTMLElement).closest("button, a, input")) return;
                setTopologyExpanded((open) => !open);
              }}
              control={
                <button
                  type="button"
                  className={css.rowChevronButton}
                  aria-expanded={topologyExpanded}
                  aria-controls={topologyPanelId}
                  aria-label={t("remotePeers.topology.title")}
                  onClick={() => setTopologyExpanded((open) => !open)}
                >
                  <UiIcon
                    icon={AltArrowDownIcon}
                    size={15}
                    className={
                      topologyExpanded
                        ? settingsControlStyles.chevronOpen
                        : settingsControlStyles.chevron
                    }
                  />
                </button>
              }
              expanded={
                topologyExpanded ? (
                  <div id={topologyPanelId} className={css.topologyDisclosureBody}>
                    <RemotePeersTopology
                      peers={view.peers}
                      {...(view.localPlatform ? { localPlatform: view.localPlatform } : {})}
                      recentEdgeKeys={recentEdgeKeys}
                      t={t}
                    />
                  </div>
                ) : undefined
              }
            />
          </SettingsGroup>
        ))}

      {bindingPeer && accountService && (
        <RemotePeerBindAccountModal
          key={accountService}
          peer={bindingPeer}
          serviceUrl={accountService}
          t={t}
          onClose={() => setBindingPeer(null)}
        />
      )}
      {addModalTab !== null && (
        <AddPeerModal
          initialTab={addModalTab}
          suggestedColor={
            view.kind === "ready"
              ? (REMOTE_PEER_COLORS.find(
                  (c) => !view.peers.some((p) => resolveRemotePeerColor(p.hostId, p.color) === c),
                ) ?? REMOTE_PEER_COLORS[0])
              : REMOTE_PEER_COLORS[0]
          }
          existingPeers={view.kind === "ready" ? view.peers : []}
          t={t}
          onClose={() => setAddModalTab(null)}
          onOpenShareTab={openShareTab}
          onAdded={async (pairing) => {
            if (pairing !== undefined && pairing.results.length > 0) {
              setPairingReport(pairing);
              highlightPairingChanges(pairing);
            }
            await loadPeers("background", true);
          }}
        />
      )}

      {syncMeshOpen && view.kind === "ready" && (
        <SyncMeshModal
          peers={view.peers}
          {...(view.localPlatform ? { localPlatform: view.localPlatform } : {})}
          t={t}
          onClose={() => setSyncMeshOpen(false)}
          onOpenShareTab={openShareTab}
          onPeerUpdated={(updated) => {
            const replacePeer = (peers: RemotePeerSummaryWithSsh[]): RemotePeerSummaryWithSsh[] =>
              peers.map((item) => (item.peerId === updated.peerId ? updated : item));
            commitLocalPeersUpdate(replacePeer);
            dispatchRemotePeersUpdated({ source: selfEventSource });
          }}
          onSynced={async (report) => {
            highlightPairingChanges(report);
            await loadPeers("background", true);
            dispatchRemotePeersUpdated({ source: selfEventSource });
          }}
        />
      )}

      {editingLocal && view.kind === "ready" && (
        <EditLocalComputerModal
          currentName={view.localHostname?.trim() || t("remotePeers.local.badge")}
          defaultName={view.localDefaultHostname?.trim() ?? ""}
          customName={view.localCustomName ?? null}
          eventSource={selfEventSource}
          t={t}
          onClose={() => setEditingLocal(false)}
          onSaved={(updated) => {
            commitLocalNameUpdate(updated);
            setEditingLocal(false);
          }}
        />
      )}
      {editingPeer !== null && (
        <EditPeerModal
          peer={editingPeer}
          localWeb={localWeb}
          eventSource={selfEventSource}
          t={t}
          onClose={() => setEditingPeer(null)}
          onSaved={(updated) => {
            const replacePeer = (peers: RemotePeerSummaryWithSsh[]): RemotePeerSummaryWithSsh[] =>
              peers.map((item) => (item.peerId === updated.peerId ? updated : item));
            commitLocalPeersUpdate(replacePeer);
            setEditingPeer(null);
          }}
        />
      )}

      {removingPeer !== null && (
        <RemovePeerModal
          peer={removingPeer}
          busy={removeBusy}
          error={removeError}
          t={t}
          onClose={() => {
            setRemovingPeer(null);
            setRemoveError(null);
          }}
          onConfirm={() => void handleConfirmRemove()}
        />
      )}

      {confirmTasksUpgrade !== null && (
        <ConfirmRunningTasksUpgradeModal
          peer={confirmTasksUpgrade.peer}
          runningTaskCount={confirmTasksUpgrade.runningTaskCount}
          {...(confirmTasksUpgrade.targetVersion
            ? { targetVersion: confirmTasksUpgrade.targetVersion }
            : {})}
          busy={upgradingIds.has(confirmTasksUpgrade.peer.peerId)}
          t={t}
          onClose={() => setConfirmTasksUpgrade(null)}
          onConfirm={() => void handleUpgradePeer(confirmTasksUpgrade.peer, true)}
        />
      )}

      {legacyUpgradeModal !== null && (
        <LegacyPeerUpgradeModal
          peer={legacyUpgradeModal.peer}
          mode={legacyUpgradeModal.mode}
          {...(legacyUpgradeModal.currentVersion
            ? { currentVersion: legacyUpgradeModal.currentVersion }
            : {})}
          {...(legacyUpgradeModal.targetVersion
            ? { targetVersion: legacyUpgradeModal.targetVersion }
            : {})}
          {...(legacyUpgradeModal.reason ? { reason: legacyUpgradeModal.reason } : {})}
          recommendedCommand={legacyUpgradeModal.recommendedCommand}
          {...(legacyUpgradeModal.fallbackCommand
            ? { fallbackCommand: legacyUpgradeModal.fallbackCommand }
            : {})}
          t={t}
          onClose={() => setLegacyUpgradeModal(null)}
        />
      )}
    </div>
  );
}
