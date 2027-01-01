import { isDeepStrictEqual } from "node:util";
import * as c from "@codexhost/shared-contracts";
import type { ArtifactsPeerChangeEvent } from "./artifacts/rpc.ts";
import type { RemoteGroupPeer } from "./groups.ts";
import type { PeerChHostClient } from "./peer-ch-host-client.ts";
import type { PeerHostClient } from "./peer-host-client.ts";
import type { RemoteSchedulePeer } from "./schedules.ts";
import type { UiCardsPeerChangeEvent } from "./ui-cards-rpc.ts";

const MAX_LINKED_PEER_IDS = 128;

export function buildPeerSummary(
  client: PeerHostClient,
  peers: Iterable<PeerHostClient>,
  upgrade: c.RemotePeerUpgradeState | undefined,
): c.RemotePeerSummary {
  const summary = client.summary();
  if (client.record.extensionNotifications !== undefined) {
    summary.extensionNotifications = client.record.extensionNotifications;
  }
  if (upgrade !== undefined) summary.upgrade = upgrade;
  const peerNodes = client.manifest?.peerNodes;
  if (peerNodes === undefined) return summary;
  const remoteNodeIds = new Set(Object.values(peerNodes));
  const linkedPeerIds: string[] = [];
  for (const other of peers) {
    if (linkedPeerIds.length >= MAX_LINKED_PEER_IDS) break;
    if (other.record.peerId === client.record.peerId) continue;
    const otherNodeId = other.manifest?.nodeId ?? other.record.nodeId;
    if (otherNodeId !== undefined && remoteNodeIds.has(otherNodeId)) {
      linkedPeerIds.push(other.record.peerId);
    }
  }
  return { ...summary, linkedPeerIds };
}

export function buildPeerEventStreamQuery(
  cursor?: { readonly epoch: string; readonly sequence: number } | undefined,
): URLSearchParams {
  const query = new URLSearchParams({
    [c.THREAD_SECTION_CAPABILITY]: "1",
    [c.GROUP_ROOMS_CAPABILITY]: "1",
    [c.SCHEDULES_CAPABILITY]: "1",
    [c.UI_CARDS_CAPABILITY]: "1",
    [c.ARTIFACTS_CAPABILITY]: "1",
    [c.AGENT_ROLES_CAPABILITY]: "1",
    [c.GROUP_TURN_NOTIFICATIONS_CAPABILITY]: "1",
    [c.HARNESS_ACCOUNTS_CHANGED_CAPABILITY]: "1",
    [c.RELATED_THREADS_CHANGED_CAPABILITY]: "1",
  });
  if (cursor) {
    query.set("epoch", cursor.epoch);
    query.set("after", String(cursor.sequence));
  }
  return query;
}

export class PeerEventChannel<T> {
  private readonly listeners = new Set<(event: T) => void>();
  emit(event: T): void {
    for (const listener of this.listeners) listener(event);
  }
  subscribe(listener: (event: T) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  clear(): void {
    this.listeners.clear();
  }
}

export class PeerAuxiliaryChangeChannels {
  readonly groups = new PeerEventChannel<{ hostId: string; roomId?: string }>();
  readonly schedules = new PeerEventChannel<{ hostId: string; scheduleId?: string }>();
  readonly uiCards = new PeerEventChannel<UiCardsPeerChangeEvent>();
  readonly artifacts = new PeerEventChannel<ArtifactsPeerChangeEvent>();
  readonly roles = new PeerEventChannel<{ hostId: string }>();
  private readonly groupRoutes = new WeakMap<
    PeerHostClient,
    Pick<c.RemotePeerManifest, "nodeId" | "peerNodes">
  >();

  // An open room can gain or lose a direct route without a connection or roster change.
  syncGroupRoutes(client: PeerHostClient, installed = false): void {
    const { nodeId, peerNodes } = client.manifest ?? {};
    const routes = { nodeId, peerNodes };
    if (!installed && isDeepStrictEqual(this.groupRoutes.get(client), routes)) return;
    this.groupRoutes.set(client, routes);
    this.groups.emit({ hostId: client.hostId });
  }

  dispatch(
    hostId: string,
    event: c.ClientChannelEvent | { type: "connection"; online: boolean },
  ): void {
    if (event.type === "groups-changed") {
      this.groups.emit({ hostId, ...(event.roomId !== undefined ? { roomId: event.roomId } : {}) });
    } else if (event.type === "schedules-changed") {
      this.schedules.emit({
        hostId,
        ...(event.scheduleId !== undefined ? { scheduleId: event.scheduleId } : {}),
      });
    } else if (event.type === "ui-cards-changed") {
      const { cardId, threadId, roomId } = event;
      this.uiCards.emit({ hostId, cardId, threadId, roomId });
    } else if (event.type === "artifacts-changed") {
      const { artifactId, threadId, roomId } = event;
      this.artifacts.emit({ hostId, artifactId, threadId, roomId });
    } else if (event.type === "roles-changed") {
      this.roles.emit({ hostId });
    } else if (event.type === "hello") {
      this.groups.emit({ hostId });
      this.schedules.emit({ hostId });
      this.uiCards.emit({ hostId });
      this.artifacts.emit({ hostId });
      this.roles.emit({ hostId });
    }
  }

  clear(): void {
    this.groups.clear();
    this.schedules.clear();
    this.uiCards.clear();
    this.artifacts.clear();
    this.roles.clear();
  }
}

export function buildMemberHostMeta(client: PeerHostClient): c.GroupMemberRemoteHost {
  const online = client.record.enabled && client.state === "connected" && client.isStreamOnline;
  return {
    hostId: client.hostId,
    displayName: client.record.name,
    state: client.record.enabled ? client.state : "disabled",
    ...(client.record.color !== undefined ? { color: client.record.color } : {}),
    online,
    ...(client.manifest?.capabilities?.groupAttachments === 1 ? { attachments: true } : {}),
    ...(client.manifest?.capabilities?.attachments === 1 ? { filePreview: true } : {}),
    ...(client.lastError !== undefined ? { lastError: client.lastError } : {}),
  };
}

export function buildGroupPeer(
  client: PeerHostClient,
  host: PeerChHostClient | undefined,
): RemoteGroupPeer | undefined {
  if (!client.record.enabled || !host) return undefined;
  return {
    hostId: client.hostId,
    displayName: client.record.name,
    state: client.state,
    ...(client.record.color !== undefined ? { color: client.record.color } : {}),
    online: client.state === "connected" && client.isStreamOnline,
    attachments: client.manifest?.capabilities?.groupAttachments === 1,
    filePreview: client.manifest?.capabilities?.attachments === 1,
    memberSidebarVisibility: client.manifest?.capabilities?.groupMemberSidebarVisibility === 1,
    sharedMemory: client.manifest?.capabilities?.groupSharedMemory === 1,
    leaderMode: client.manifest?.capabilities?.groupLeaderMode === 1,
    lightweightMode: client.manifest?.capabilities?.groupLightweightMode === 1,
    sharedMemoryMaxBytes: client.manifest?.capabilities?.groupSharedMemoryMaxBytes === 1,
    roomAvatar: client.manifest?.capabilities?.groupRoomAvatar === 1,
    host,
  };
}

export function buildSchedulePeer(
  client: PeerHostClient,
  host: PeerChHostClient | undefined,
): RemoteSchedulePeer | undefined {
  if (!client.record.enabled || !host) return undefined;
  return {
    hostId: client.hostId,
    displayName: client.record.name,
    state: client.state,
    ...(client.record.color !== undefined ? { color: client.record.color } : {}),
    online: client.state === "connected" && client.isStreamOnline,
    schedules: client.manifest?.capabilities?.schedules === 1,
    host,
  };
}
