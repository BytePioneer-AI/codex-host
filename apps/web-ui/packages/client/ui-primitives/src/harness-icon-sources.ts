import type { HarnessPluginDescriptor } from "@codexhost/shared-contracts";
import {
  peerIdFromRemoteHostId,
  remotePeerHarnessIconPath,
  remotePeerHarnessPresentationPath,
} from "@codexhost/shared-contracts/remote-peers";

export interface HarnessIconSources {
  readonly src: string;
  readonly presentationUrl: string;
  /** Inline icon presentation when no HTTP presentation catalog exists (e.g. Codex Desktop). */
  readonly presentation?: HarnessPluginDescriptor["iconStyle"] | null | undefined;
}

type HarnessIconSourceResolver = (
  harnessId: string,
  hostId?: string,
) => HarnessIconSources | undefined;

let customResolver: HarnessIconSourceResolver | undefined;
let version = 0;
const listeners = new Set<() => void>();

/** Subscribe to updates of the custom Harness icon source resolver (e.g. Desktop plugin list). */
export function subscribeHarnessIconSources(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Monotonic version incremented when custom Harness icon data changes. */
export function harnessIconSourcesVersion(): number {
  return version;
}

/** Notify mounted Harness icon consumers to re-read `harnessIconSources`. */
export function notifyHarnessIconSourcesChanged(): void {
  version += 1;
  for (const listener of [...listeners]) listener();
}

/** Allow non-Web hosts (e.g. Codex Desktop Shadow DOM) to supply inline data-URL harness icons. */
export function setHarnessIconSourceResolver(
  resolver: HarnessIconSourceResolver | undefined,
): void {
  customResolver = resolver;
  notifyHarnessIconSourcesChanged();
}

/** Resolve local or remote-peer Harness icon and presentation URLs; Codex always uses local assets. */
export function harnessIconSources(harnessId: string, hostId?: string): HarnessIconSources {
  const resolved = customResolver?.(harnessId, hostId);
  if (resolved !== undefined) return resolved;
  const peerId =
    hostId !== undefined && harnessId !== "codex" ? peerIdFromRemoteHostId(hostId) : undefined;
  if (peerId !== undefined) {
    return {
      src: remotePeerHarnessIconPath(peerId, harnessId),
      presentationUrl: remotePeerHarnessPresentationPath(peerId),
    };
  }
  return {
    src: `/harness-icons/${encodeURIComponent(harnessId)}`,
    presentationUrl: "/harness-icons/presentation.json",
  };
}
