/**
 * Reactive remote peer discovery for Cross-Host Mixed Group Chat UI.
 * Combines `remotePeersApi.list()` (all configured peers including zero-workspace,
 * offline, connecting, auth-error, and disabled peers) with live `workspacesSnapshot`
 * entries so host pickers, badges, and reconnect actions stay accurate without
 * making unexpected HTTP requests when running under a custom IPC/test transport.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  REMOTE_PEER_HOST_ID_PREFIX,
  type RemotePeerColor,
} from "@codexhost/shared-contracts/remote-peers";
import type { WorkspaceSnapshot } from "@deepseek-ai/dsh-api-workspace-controller/client";
import { remotePeersApi } from "../api.ts";
import {
  dispatchRemotePeersUpdated,
  REMOTE_PEERS_SERVER_CHANGED_EVENT,
  REMOTE_PEERS_UPDATED_EVENT,
} from "../remote-peers-events.ts";
import { hasCustomGroupRpcTransport } from "./api.ts";
import { remotePeerIdFromHostId, type RemotePeerSummaryLike } from "./derive.ts";

export interface RemotePeerOption extends RemotePeerSummaryLike {
  readonly hostId: string;
  readonly peerId?: string | undefined;
  readonly displayName: string;
  readonly state: string;
  readonly online: boolean;
  readonly color?: RemotePeerColor | string | undefined;
  readonly lastError?: string | undefined;
}

interface RemotePeersSnapshot {
  readonly peers: readonly RemotePeerOption[];
  readonly loaded: boolean;
}

const EMPTY_PEERS_SNAPSHOT: RemotePeersSnapshot = { peers: [], loaded: false };

function mapServerPeer(peer: {
  readonly peerId: string;
  readonly displayName: string;
  readonly enabled: boolean;
  readonly state: string;
  readonly color?: RemotePeerColor | undefined;
  readonly lastError?: string | undefined;
}): RemotePeerOption {
  const effectiveState = !peer.enabled ? "disabled" : peer.state;
  return {
    hostId: `${REMOTE_PEER_HOST_ID_PREFIX}${peer.peerId}`,
    peerId: peer.peerId,
    displayName: peer.displayName,
    state: effectiveState,
    online: peer.enabled && peer.state === "connected",
    ...(peer.color !== undefined ? { color: peer.color } : {}),
    ...(peer.lastError !== undefined ? { lastError: peer.lastError } : {}),
  };
}

function workspaceStateRank(state: string | undefined): number {
  switch (state) {
    case "connected":
      return 4;
    case "connecting":
      return 3;
    case "auth-error":
      return 2;
    case "disabled":
      return 1;
    default:
      return 0;
  }
}

export function mergeRemotePeerOptions(
  serverPeers: readonly RemotePeerOption[],
  workspaces?: Pick<WorkspaceSnapshot, "items"> | undefined,
): readonly RemotePeerOption[] {
  const byHostId = new Map<string, RemotePeerOption>();
  const authoritativeServerHosts = new Set<string>();
  for (const peer of serverPeers) {
    byHostId.set(peer.hostId, peer);
    authoritativeServerHosts.add(peer.hostId);
  }
  if (workspaces !== undefined) {
    for (const item of workspaces.items) {
      const remote = item.remote;
      if (!remote?.hostId) continue;
      const existing = byHostId.get(remote.hostId);
      const nextState = remote.state ?? "offline";
      const wsOnline = nextState === "connected";
      if (existing === undefined) {
        const peerId = remotePeerIdFromHostId(remote.hostId);
        byHostId.set(remote.hostId, {
          hostId: remote.hostId,
          ...(peerId !== undefined ? { peerId } : {}),
          displayName: remote.displayName || remote.hostId,
          state: nextState,
          online: wsOnline,
          ...(remote.color !== undefined ? { color: remote.color } : {}),
        });
      } else if (authoritativeServerHosts.has(remote.hostId)) {
        // Keep authoritative connection state from `remotePeersApi.list()`;
        // only enrich missing presentation metadata from workspace rows.
        if (
          (!existing.displayName && remote.displayName) ||
          (existing.color === undefined && remote.color !== undefined)
        ) {
          byHostId.set(remote.hostId, {
            ...existing,
            displayName: existing.displayName || remote.displayName || existing.hostId,
            ...(existing.color === undefined && remote.color !== undefined
              ? { color: remote.color }
              : {}),
          });
        }
      } else {
        // Workspace-only fallback: aggregate order-independently so a stale/offline
        // row never overrides a connected row for the same host.
        const preferNext =
          remote.state !== undefined &&
          workspaceStateRank(remote.state) > workspaceStateRank(existing.state);
        const aggregatedState = preferNext ? nextState : existing.state;
        byHostId.set(remote.hostId, {
          ...existing,
          displayName: existing.displayName || remote.displayName || existing.hostId,
          state: aggregatedState,
          online: aggregatedState === "connected",
          ...(existing.color === undefined && remote.color !== undefined
            ? { color: remote.color }
            : {}),
        });
      }
    }
  }
  return Array.from(byHostId.values());
}

export interface UseRemotePeersResult {
  readonly peers: readonly RemotePeerOption[];
  readonly byHostId: ReadonlyMap<string, RemotePeerOption>;
  readonly loaded: boolean;
  readonly reconnectingPeerIds: ReadonlySet<string>;
  readonly reconnectPeer: (peerId: string) => Promise<void>;
  readonly refreshPeers: () => void;
}

export function useRemotePeers(
  workspaces?: Pick<WorkspaceSnapshot, "items"> | undefined,
  options?: { readonly enabled?: boolean },
): UseRemotePeersResult {
  const enabled = options?.enabled !== false && !hasCustomGroupRpcTransport();
  const [serverSnapshot, setServerSnapshot] = useState<RemotePeersSnapshot>(EMPTY_PEERS_SNAPSHOT);
  const [reloadSeq, setReloadSeq] = useState(0);
  const [reconnectingPeerIds, setReconnectingPeerIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const refreshPeers = useCallback(() => {
    setReloadSeq((seq) => seq + 1);
  }, []);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void remotePeersApi
      .list()
      .then((result) => {
        if (cancelled) return;
        setServerSnapshot({
          peers: result.peers.map(mapServerPeer),
          loaded: true,
        });
      })
      .catch(() => {
        if (cancelled) return;
        setServerSnapshot((prev) => (prev.loaded ? prev : { peers: [], loaded: true }));
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, reloadSeq]);

  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;
    const onChanged = (): void => {
      setReloadSeq((seq) => seq + 1);
    };
    window.addEventListener(REMOTE_PEERS_SERVER_CHANGED_EVENT, onChanged);
    window.addEventListener(REMOTE_PEERS_UPDATED_EVENT, onChanged);
    return () => {
      window.removeEventListener(REMOTE_PEERS_SERVER_CHANGED_EVENT, onChanged);
      window.removeEventListener(REMOTE_PEERS_UPDATED_EVENT, onChanged);
    };
  }, [enabled]);

  const peers = useMemo(
    () => mergeRemotePeerOptions(serverSnapshot.peers, workspaces),
    [serverSnapshot.peers, workspaces],
  );

  const byHostId = useMemo(() => {
    const map = new Map<string, RemotePeerOption>();
    for (const peer of peers) map.set(peer.hostId, peer);
    return map;
  }, [peers]);

  const reconnectPeer = useCallback(async (peerId: string): Promise<void> => {
    setReconnectingPeerIds((prev) => new Set(prev).add(peerId));
    try {
      await remotePeersApi.reconnect(peerId);
      dispatchRemotePeersUpdated();
      setReloadSeq((seq) => seq + 1);
    } finally {
      setReconnectingPeerIds((prev) => {
        if (!prev.has(peerId)) return prev;
        const next = new Set(prev);
        next.delete(peerId);
        return next;
      });
    }
  }, []);

  return {
    peers,
    byHostId,
    loaded: !enabled || serverSnapshot.loaded,
    reconnectingPeerIds,
    reconnectPeer,
    refreshPeers,
  };
}
