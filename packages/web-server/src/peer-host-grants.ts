import { LOCAL_CREDENTIAL } from "./auth.ts";
import type { PeerHostClient } from "./peer-host-client.ts";
import { isSshPeerRecord, type PeerRecord } from "./peer-host-store.ts";
import { RpcError, type RpcContext } from "./transport.ts";

export function requireLocalPeerAdmin(ctx: RpcContext): void {
  if (!ctx.auth?.local || ctx.auth.credential !== LOCAL_CREDENTIAL || ctx.relay || !ctx.loopback) {
    throw new RpcError("auth/required", "Local administrator access required");
  }
}

export function checkPeerPreferences(
  ctx: RpcContext,
  record: PeerRecord,
  params: Pick<PeerRecord, "preferLan" | "extensionNotifications">,
) {
  if (params.preferLan !== undefined || params.extensionNotifications !== undefined)
    requireLocalPeerAdmin(ctx);
  if (params.preferLan !== undefined && !record.relayV2)
    throw new RpcError("remote/invalid-config", "LAN preference requires Relay v2");
}

/** A peerId can survive a change of device. Never transfer the old device's permission. */
export function updatePeerNotificationGrant(
  previous: PeerRecord,
  next: PeerRecord,
  nodeId: string | undefined,
  requested?: boolean,
): void {
  if (requested === true) {
    if (!nodeId || (previous.nodeId !== undefined && previous.nodeId !== nodeId)) {
      throw new RpcError(
        "remote/identity-mismatch",
        "Verify the peer identity before granting access",
      );
    }
    next.nodeId = nodeId;
  }
  if (requested !== undefined) next.extensionNotifications = requested;
  else if (previous.extensionNotifications !== undefined) {
    next.extensionNotifications =
      previous.extensionNotifications && !!nodeId && previous.nodeId === nodeId;
  }
}

/** Give in-flight deliveries an opaque identity without retaining or exposing peer credentials. */
const grants = new WeakMap<PeerHostClient, object>();

export function peerNotificationGrant(client: PeerHostClient | undefined): object | undefined {
  if (
    !client?.record.enabled ||
    client.closed ||
    !client.record.extensionNotifications ||
    !client.record.nodeId ||
    client.record.nodeId !== client.manifest?.nodeId
  ) {
    return undefined;
  }
  const existing = grants.get(client);
  if (existing) return existing;
  const grant = {};
  grants.set(client, grant);
  return grant;
}

/** Reconcile live manifest changes as well as metadata-only edits that reuse the same stream. */
export function syncPeerNotificationGrants(clients: readonly PeerHostClient[]): boolean {
  let changed = false;
  for (const client of clients) {
    const { record, manifest } = client;
    if (
      (record.extensionNotifications || record.preferLan) &&
      manifest &&
      manifest.nodeId !== record.nodeId
    ) {
      // A subsequent, separate opt-in should target the verified HTTP peer.
      // SSH identity is pinned by the handshake, never by the manifest.
      client.record = {
        ...record,
        ...(!isSshPeerRecord(record) && manifest.nodeId ? { nodeId: manifest.nodeId } : {}),
        preferLan: false,
        extensionNotifications: false,
      };
      changed = true;
    }
    if (!client.record.extensionNotifications) grants.delete(client);
  }
  return changed;
}
