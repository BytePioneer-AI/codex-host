/** Pure helpers for explicit Sync Mesh link batching and Relay-enable channel preservation. */
import { REMOTE_PEER_SYNC_LINKS_MAX_BATCH } from "@codexhost/shared-contracts/remote-peers";
import type {
  RemotePeerPairingReport,
  RemotePeerPairingStep,
  RemotePeerSyncLink,
  RemotePeerSyncLinkMode,
  RemotePeerSyncLinksParams,
} from "@codexhost/shared-contracts";
import type { TopologyNodeId } from "./topology-geometry.ts";

export const SSH_CHANNEL_VALUE = "ssh";
export const ADDRESS_CHANNEL_PREFIX = "addr:";

export function addressChannelValue(origin: string): string {
  return `${ADDRESS_CHANNEL_PREFIX}${origin}`;
}

export interface BatchSyncLinksOptions {
  batchSize?: number;
  onBatchComplete?: (
    accumulated: RemotePeerPairingReport,
    completedBatch: readonly RemotePeerSyncLink[],
  ) => void;
}

/**
 * Submit explicit directed links in bounded sequential batches so large meshes
 * (e.g. >= 17 hosts -> 289+ directed links) stay within the server RPC cap and
 * still report one merged pairing result.
 */
export async function submitSyncLinksInBatches(
  links: readonly RemotePeerSyncLink[],
  submitBatch: (params: RemotePeerSyncLinksParams) => Promise<RemotePeerPairingReport>,
  options: BatchSyncLinksOptions = {},
): Promise<RemotePeerPairingReport> {
  if (links.length === 0) return { results: [] };
  const rawSize = options.batchSize ?? REMOTE_PEER_SYNC_LINKS_MAX_BATCH;
  const batchSize =
    Number.isFinite(rawSize) && rawSize >= 1
      ? Math.min(Math.floor(rawSize), REMOTE_PEER_SYNC_LINKS_MAX_BATCH)
      : REMOTE_PEER_SYNC_LINKS_MAX_BATCH;

  const mergedResults: RemotePeerPairingStep[] = [];
  for (let offset = 0; offset < links.length; offset += batchSize) {
    const batch = links.slice(offset, offset + batchSize);
    const batchReport = await submitBatch({ links: batch });
    mergedResults.push(...batchReport.results);
    options.onBatchComplete?.({ results: [...mergedResults] }, batch);
  }
  return { results: mergedResults };
}

export interface RelayChannelCandidateLink {
  key: string;
  to: TopologyNodeId;
  mode: RemotePeerSyncLinkMode;
  connectable: boolean;
}

/**
 * Compute updated per-link channel choices after enabling official Relay on `targetPeerId`
 * from `triggerLinkKey`.
 *
 * Rules:
 * - The trigger row switches to the newly enabled Relay address.
 * - Other rows pointing to `targetPeerId` that already have an explicit choice or are
 *   currently selected in connectable SSH mode keep/pin SSH so adding `shareOrigins`
 *   never silently flips an already-chosen SSH link to Relay.
 * - Unselected default-SSH or previously unconnectable (e.g. SSH-unsupported) rows
 *   pointing to `targetPeerId` switch to the newly available Relay address.
 */
export function resolveChannelChoicesAfterRelayEnable(params: {
  currentChoices: ReadonlyMap<string, string>;
  candidateLinks: readonly RelayChannelCandidateLink[];
  selectedLinkKeys: ReadonlySet<string>;
  targetPeerId: string;
  triggerLinkKey: string;
  relayChannelValue: string;
}): Map<string, string> {
  const next = new Map(params.currentChoices);
  for (const link of params.candidateLinks) {
    if (link.to !== params.targetPeerId) continue;
    if (link.key === params.triggerLinkKey) {
      next.set(link.key, params.relayChannelValue);
      continue;
    }
    if (params.currentChoices.has(link.key)) {
      continue;
    }
    if (link.mode === "ssh" && link.connectable && params.selectedLinkKeys.has(link.key)) {
      next.set(link.key, SSH_CHANNEL_VALUE);
      continue;
    }
    if (!link.connectable || link.mode === "ssh") {
      next.set(link.key, params.relayChannelValue);
    }
  }
  return next;
}
