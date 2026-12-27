/** Tracks remote computer self-name synchronization without overwriting explicit local peer aliases. */
import type { RemotePeerManifest } from "@codexhost/shared-contracts";
import type { PeerRecord } from "./peer-host-store.ts";

export interface PeerNameSyncClient {
  readonly hostId: string;
  record: PeerRecord;
  readonly manifest?: RemotePeerManifest | undefined;
}

const MAX_PEER_NAME_LEN = 120;

function trimPeerName(value: string | undefined): string | undefined {
  const trimmed = value?.trim().slice(0, MAX_PEER_NAME_LEN);
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

export class PeerNameSyncTracker {
  private readonly lastManifestHostnames = new Map<string, string>();
  private readonly manifestAuthoritativeHostnames = new Map<string, string>();
  private readonly lastAccountDeviceNames = new Map<string, string>();

  forgetPeer(peerId: string): void {
    this.lastManifestHostnames.delete(peerId);
    this.manifestAuthoritativeHostnames.delete(peerId);
  }

  /** Sync `record.name` from freshly observed peer manifests when the peer tracks its remote self-name. */
  syncFromManifests(clients: Iterable<PeerNameSyncClient>): boolean {
    let updated = false;
    for (const client of clients) {
      const manifest = client.manifest;
      if (!manifest) continue;
      const remoteHostname = trimPeerName(manifest.hostname);
      if (!remoteHostname) continue;
      const peerId = client.record.peerId;
      const prevManifestHostname = this.lastManifestHostnames.get(peerId);
      this.lastManifestHostnames.set(peerId, remoteHostname);
      const defaultHostname = trimPeerName(manifest.defaultHostname);
      if (
        defaultHostname !== undefined ||
        (prevManifestHostname !== undefined && prevManifestHostname !== remoteHostname)
      ) {
        this.manifestAuthoritativeHostnames.set(peerId, remoteHostname);
      } else if (this.manifestAuthoritativeHostnames.get(peerId) !== remoteHostname) {
        this.manifestAuthoritativeHostnames.delete(peerId);
      }
      if (client.record.followsRemoteName === false) continue;
      const isManifestAuthoritative =
        defaultHostname !== undefined ||
        this.manifestAuthoritativeHostnames.get(peerId) === remoteHostname;
      const nodeId = manifest.nodeId ?? client.record.nodeId;
      const accountName = nodeId ? this.lastAccountDeviceNames.get(nodeId) : undefined;
      const preferAccountName =
        accountName !== undefined && !isManifestAuthoritative && remoteHostname !== accountName;
      const desiredName = preferAccountName ? accountName : remoteHostname;
      const followsRemote =
        client.record.followsRemoteName === true ||
        (prevManifestHostname !== undefined && client.record.name === prevManifestHostname) ||
        (defaultHostname !== undefined && client.record.name === defaultHostname) ||
        (preferAccountName && client.record.name === remoteHostname);
      if (!followsRemote || desiredName === client.record.name) continue;
      client.record = {
        ...client.record,
        name: desiredName,
        followsRemoteName: true,
        updatedAt: new Date().toISOString(),
      };
      updated = true;
    }
    return updated;
  }

  /** Sync paired peers whose display name tracks the remote computer's own name from the account directory. */
  syncFromAccountDevices(
    devices: readonly { deviceId: string; name: string }[],
    clients: Iterable<PeerNameSyncClient>,
  ): string[] {
    const clientList = [...clients];
    const changedHostIds: string[] = [];
    for (const entry of devices) {
      const trimmed = trimPeerName(entry.name);
      if (!trimmed) continue;
      const prevAccountName = this.lastAccountDeviceNames.get(entry.deviceId);
      this.lastAccountDeviceNames.set(entry.deviceId, trimmed);
      for (const client of clientList) {
        if (client.record.followsRemoteName === false) continue;
        const nodeId = client.manifest?.nodeId ?? client.record.nodeId;
        if (nodeId !== entry.deviceId) continue;
        const manifestHostname = trimPeerName(client.manifest?.hostname);
        const defaultHostname = trimPeerName(client.manifest?.defaultHostname);
        if (defaultHostname !== undefined) continue;
        if (
          manifestHostname !== undefined &&
          this.manifestAuthoritativeHostnames.get(client.record.peerId) === manifestHostname
        ) {
          if (prevAccountName === undefined || trimmed === prevAccountName) continue;
          this.manifestAuthoritativeHostnames.delete(client.record.peerId);
        }
        const followsRemote =
          client.record.followsRemoteName === true ||
          (prevAccountName !== undefined && client.record.name === prevAccountName) ||
          (manifestHostname !== undefined && client.record.name === manifestHostname);
        if (!followsRemote || trimmed === client.record.name) continue;
        client.record = {
          ...client.record,
          name: trimmed,
          followsRemoteName: true,
          updatedAt: new Date().toISOString(),
        };
        changedHostIds.push(client.hostId);
      }
    }
    return changedHostIds;
  }

  /** Resolve updated name and `followsRemoteName` when an existing peer is re-introduced or upgraded. */
  resolveIntroducedUpdate(
    existing: PeerNameSyncClient,
    manifest: RemotePeerManifest | undefined,
    introducedName: string | undefined,
  ): { name: string; followsRemoteName?: boolean } {
    const old = existing.record;
    if (old.followsRemoteName === false) {
      return { name: old.name, followsRemoteName: false };
    }
    const manifestDefault = trimPeerName(manifest?.defaultHostname);
    const existingManifest = trimPeerName(existing.manifest?.hostname);
    const followsRemote =
      old.followsRemoteName === true ||
      (manifestDefault !== undefined && old.name === manifestDefault) ||
      (existingManifest !== undefined && old.name === existingManifest);
    const remoteName = trimPeerName(manifest?.hostname) ?? trimPeerName(introducedName);
    if (followsRemote && remoteName) {
      return { name: remoteName, followsRemoteName: true };
    }
    return followsRemote ? { name: old.name, followsRemoteName: true } : { name: old.name };
  }

  /** Apply `followsRemoteName` semantics after an explicit local `remotePeers/update` rename. */
  applyLocalRename(
    record: PeerRecord,
    previousName: string,
    nextName: string | undefined,
    manifest: RemotePeerManifest | undefined,
  ): void {
    if (nextName === undefined || nextName === previousName) return;
    const nodeId = manifest?.nodeId ?? record.nodeId;
    const accountName = nodeId ? this.lastAccountDeviceNames.get(nodeId) : undefined;
    const manifestHostname = trimPeerName(manifest?.hostname);
    const manifestAuthoritative =
      manifest?.defaultHostname !== undefined ||
      (manifestHostname !== undefined &&
        this.manifestAuthoritativeHostnames.get(record.peerId) === manifestHostname);
    const remoteName = (!manifestAuthoritative && accountName) || manifestHostname;
    record.followsRemoteName = Boolean(remoteName && nextName === remoteName);
  }
}
