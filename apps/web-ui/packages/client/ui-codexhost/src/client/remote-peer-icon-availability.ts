/** Keeps `RemotePluginIcon` aligned with live remote Peer connectivity without extra polling. */
import { REMOTE_PEERS_CHANGED_EVENT } from "@codexhost/shared-contracts/remote-peers";
import {
  hasPendingRemotePeerIconRecovery,
  syncRemotePeerIconAvailability,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { remotePeersApi, setRemotePeerAvailabilityListener } from "./api.ts";
import { dispatchRemotePeersServerChanged } from "./remote-peers-events.ts";

interface WorkspaceListLike {
  getSnapshot(): {
    readonly items: readonly {
      readonly remote?: { readonly hostId?: string; readonly state?: string } | null;
    }[];
  };
  subscribe(listener: () => void): () => void;
}

interface SessionListLike {
  getSnapshot(): {
    readonly byId: Readonly<
      Record<
        string,
        | {
            readonly projectionValues?: {
              readonly remoteHost?: { readonly hostId?: string; readonly state?: string } | null;
            };
          }
        | undefined
      >
    >;
  };
  subscribe(listener: () => void): () => void;
}

export interface RemotePeerIconAvailabilityHost {
  readonly workspaces: { readonly list: WorkspaceListLike };
  readonly sessions: { readonly list: SessionListLike };
  readonly remote: {
    $on(event: typeof REMOTE_PEERS_CHANGED_EVENT, listener: () => void): () => void;
  };
}

export function bindRemotePeerIconAvailability(
  host: RemotePeerIconAvailabilityHost,
  refreshPeers: () => Promise<unknown> = () => remotePeersApi.list({ retryUnavailable: true }),
): () => void {
  const offAvailabilityListener = setRemotePeerAvailabilityListener((availability, options) => {
    syncRemotePeerIconAvailability(availability, options);
  });

  const syncFromStores = () => {
    const peerOnline = new Map<string, boolean>();
    for (const item of host.workspaces.list.getSnapshot().items) {
      const remote = item.remote;
      if (!remote?.hostId) continue;
      const online = remote.state === "connected";
      if (online || !peerOnline.has(remote.hostId)) {
        peerOnline.set(remote.hostId, online);
      }
    }
    for (const session of Object.values(host.sessions.list.getSnapshot().byId)) {
      const remoteHost = session?.projectionValues?.remoteHost;
      if (!remoteHost?.hostId) continue;
      const online = remoteHost.state !== "disconnected";
      if (online || !peerOnline.has(remoteHost.hostId)) {
        peerOnline.set(remoteHost.hostId, online);
      }
    }
    if (peerOnline.size > 0) {
      syncRemotePeerIconAvailability(peerOnline);
    }
  };

  syncFromStores();
  const offWorkspaces = host.workspaces.list.subscribe(syncFromStores);
  const offSessions = host.sessions.list.subscribe(syncFromStores);
  const offServerChanged = host.remote.$on(REMOTE_PEERS_CHANGED_EVENT, () => {
    dispatchRemotePeersServerChanged();
    if (hasPendingRemotePeerIconRecovery()) {
      void refreshPeers().catch(() => undefined);
    }
  });

  return () => {
    offAvailabilityListener();
    offWorkspaces();
    offSessions();
    offServerChanged();
  };
}
