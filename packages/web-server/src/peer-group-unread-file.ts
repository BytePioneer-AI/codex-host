/** Stores the unread messages that did not fit a remote member's wake as a file on its Peer. */
import type { RemotePeerHostId } from "@codexhost/shared-contracts";
import type { PeerGroupMemberBridgeDeps } from "./peer-group-member-bridge.ts";
import type { PeerHostClient } from "./peer-host-client.ts";
import { translateThreadLinksForPeer } from "./peer-thread-links.ts";

/** Rewrite Thread links in group text for the Peer that will read it. */
export function translateGroupTextForPeer(
  text: string,
  hostId: RemotePeerHostId,
  client: PeerHostClient,
  peerManager: PeerGroupMemberBridgeDeps["peerManager"],
): string {
  return translateThreadLinksForPeer(text, {
    targetHostId: hostId,
    targetNodeId: client.manifest?.nodeId,
    targetPeerNodes: client.manifest?.peerNodes,
    nodeIdForHostId: (sourceHostId: string) => peerManager.nodeIdForHostId?.(sourceHostId),
  });
}

/** Rejects before sending anything when the Peer does not advertise `groupAttachments`. */
export async function storePeerGroupUnreadFile(
  input: Record<string, unknown>,
  hostId: RemotePeerHostId,
  client: PeerHostClient,
  deps: PeerGroupMemberBridgeDeps,
): Promise<{ path: string }> {
  const { roomId, name, text } = input;
  if (typeof roomId !== "string" || typeof name !== "string" || typeof text !== "string") {
    throw new Error("roomId, name, and text are required");
  }
  if (!deps.peerAttachments?.uploadGroupAttachment) {
    throw new Error("Group attachments are unavailable");
  }
  const body = Buffer.from(translateGroupTextForPeer(text, hostId, client, deps.peerManager));
  const chunks = (async function* () {
    yield body;
  })();
  const { path } = await deps.peerAttachments.uploadGroupAttachment(
    client,
    roomId,
    chunks,
    name,
    undefined,
    body.byteLength,
  );
  return { path };
}
