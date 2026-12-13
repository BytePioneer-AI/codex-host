import { describe, expect, it, vi } from "vitest";
import {
  REMOTE_PEER_SYNC_LINKS_MAX_BATCH,
  type RemotePeerPairingReport,
  type RemotePeerSyncLink,
} from "@codexhost/shared-contracts";
import {
  SSH_CHANNEL_VALUE,
  addressChannelValue,
  resolveChannelChoicesAfterRelayEnable,
  submitSyncLinksInBatches,
} from "../src/client/sync-mesh-helpers.ts";

function makeLinks(count: number): RemotePeerSyncLink[] {
  return Array.from({ length: count }, (_, index) => ({
    targetPeerId: `peer-${index}`,
    introducedHost: "local" as const,
    mode: "address" as const,
    origin: "https://hub.example",
  }));
}

function reportFor(links: readonly RemotePeerSyncLink[]): RemotePeerPairingReport {
  return {
    results: links.map((link) => ({
      targetPeerId: link.targetPeerId,
      targetName: link.targetPeerId,
      introducedHost: link.introducedHost,
      introducedName: link.introducedHost === "local" ? "Local" : link.introducedHost,
      status: "added" as const,
    })),
  };
}

describe("submitSyncLinksInBatches", () => {
  it("returns an empty report without calling submitBatch when given zero links", async () => {
    const submitBatch = vi.fn(async () => ({ results: [] }));
    const result = await submitSyncLinksInBatches([], submitBatch);
    expect(result).toEqual({ results: [] });
    expect(submitBatch).not.toHaveBeenCalled();
  });

  it("submits 17-host full selection (289 links) in bounded <=256 batches and merges results in order", async () => {
    const links = makeLinks(289);
    const batchSizes: number[] = [];
    const submitBatch = vi.fn(async ({ links: batch }: { links: RemotePeerSyncLink[] }) => {
      expect(batch.length).toBeLessThanOrEqual(REMOTE_PEER_SYNC_LINKS_MAX_BATCH);
      batchSizes.push(batch.length);
      return reportFor(batch);
    });

    const merged = await submitSyncLinksInBatches(links, submitBatch);
    expect(batchSizes).toEqual([256, 33]);
    expect(merged.results).toHaveLength(289);
    expect(merged.results[0]?.targetPeerId).toBe("peer-0");
    expect(merged.results[255]?.targetPeerId).toBe("peer-255");
    expect(merged.results[256]?.targetPeerId).toBe("peer-256");
    expect(merged.results[288]?.targetPeerId).toBe("peer-288");
  });

  it("submits exactly 256 links in a single batch", async () => {
    const links = makeLinks(256);
    const submitBatch = vi.fn(async ({ links: batch }: { links: RemotePeerSyncLink[] }) =>
      reportFor(batch),
    );
    const merged = await submitSyncLinksInBatches(links, submitBatch);
    expect(submitBatch).toHaveBeenCalledTimes(1);
    expect(merged.results).toHaveLength(256);
  });

  it("reports accumulated partial progress via onBatchComplete when a later batch fails", async () => {
    const links = makeLinks(300);
    let lastAccumulated: RemotePeerPairingReport | null = null;
    const completedBatches: number[] = [];

    const submitBatch = vi.fn(async ({ links: batch }: { links: RemotePeerSyncLink[] }) => {
      if (completedBatches.length === 1) {
        throw new Error("network interrupted");
      }
      return reportFor(batch);
    });

    await expect(
      submitSyncLinksInBatches(links, submitBatch, {
        onBatchComplete: (accumulated, completedBatch) => {
          lastAccumulated = accumulated;
          completedBatches.push(completedBatch.length);
        },
      }),
    ).rejects.toThrow("network interrupted");

    expect(completedBatches).toEqual([256]);
    expect(lastAccumulated?.results).toHaveLength(256);
  });
});

describe("resolveChannelChoicesAfterRelayEnable", () => {
  const relayValue = addressChannelValue("https://peer-b.r.chost.dev");

  it("preserves checked SSH link A->B when Relay is enabled from C->B", () => {
    const next = resolveChannelChoicesAfterRelayEnable({
      currentChoices: new Map(),
      candidateLinks: [
        { key: "peer-a->peer-b", to: "peer-b", mode: "ssh", connectable: true },
        { key: "peer-c->peer-b", to: "peer-b", mode: "ssh", connectable: false },
        { key: "peer-d->peer-b", to: "peer-b", mode: "ssh", connectable: false },
        { key: "peer-e->peer-b", to: "peer-b", mode: "ssh", connectable: true },
        { key: "peer-a->peer-x", to: "peer-x", mode: "ssh", connectable: true },
      ],
      selectedLinkKeys: new Set(["peer-a->peer-b"]),
      targetPeerId: "peer-b",
      triggerLinkKey: "peer-c->peer-b",
      relayChannelValue: relayValue,
    });

    // Checked SSH link A->B is pinned to SSH so newly advertised Relay shareOrigins do not override it.
    expect(next.get("peer-a->peer-b")).toBe(SSH_CHANNEL_VALUE);
    // Trigger row C->B switches to Relay.
    expect(next.get("peer-c->peer-b")).toBe(relayValue);
    // Other Relay-only (SSH-unsupported) row D->B switches to Relay.
    expect(next.get("peer-d->peer-b")).toBe(relayValue);
    // Unselected default-SSH row E->B switches to Relay (SSH remains selectable in its menu).
    expect(next.get("peer-e->peer-b")).toBe(relayValue);
    // Unrelated target peer link is untouched.
    expect(next.has("peer-a->peer-x")).toBe(false);
  });

  it("never overwrites explicit channel choices on sibling rows", () => {
    const lanValue = addressChannelValue("http://192.168.1.20:4400");
    const next = resolveChannelChoicesAfterRelayEnable({
      currentChoices: new Map([
        ["peer-a->peer-b", SSH_CHANNEL_VALUE],
        ["peer-d->peer-b", lanValue],
      ]),
      candidateLinks: [
        { key: "peer-a->peer-b", to: "peer-b", mode: "ssh", connectable: true },
        { key: "peer-c->peer-b", to: "peer-b", mode: "ssh", connectable: false },
        { key: "peer-d->peer-b", to: "peer-b", mode: "address", connectable: true },
      ],
      selectedLinkKeys: new Set(),
      targetPeerId: "peer-b",
      triggerLinkKey: "peer-c->peer-b",
      relayChannelValue: relayValue,
    });

    expect(next.get("peer-a->peer-b")).toBe(SSH_CHANNEL_VALUE);
    expect(next.get("peer-d->peer-b")).toBe(lanValue);
    expect(next.get("peer-c->peer-b")).toBe(relayValue);
  });

  it("switches the trigger row itself to Relay even when that row is already checked", () => {
    const next = resolveChannelChoicesAfterRelayEnable({
      currentChoices: new Map(),
      candidateLinks: [{ key: "peer-a->peer-b", to: "peer-b", mode: "ssh", connectable: true }],
      selectedLinkKeys: new Set(["peer-a->peer-b"]),
      targetPeerId: "peer-b",
      triggerLinkKey: "peer-a->peer-b",
      relayChannelValue: relayValue,
    });

    expect(next.get("peer-a->peer-b")).toBe(relayValue);
  });
});
