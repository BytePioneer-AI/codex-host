/**
 * Module-scoped SWR caches for Connect Devices (`远程访问`).
 * Kept strictly in memory (never written to localStorage) because `WebAccessState`
 * includes the active local access token.
 */
import type { WebAccessState, WebRelayV2Node } from "@codexhost/shared-contracts";

const OFFICIAL_RELAY_NODES_TTL_MS = 60_000;

const cachedAccessStateByHost = new Map<string, WebAccessState>();
let cachedOfficialNodes:
  { readonly fetchedAt: number; readonly nodes: readonly WebRelayV2Node[] } | undefined;

export function getCachedWebAccessState(host: string): WebAccessState | undefined {
  return cachedAccessStateByHost.get(host);
}

export function setCachedWebAccessState(host: string, state: WebAccessState): void {
  cachedAccessStateByHost.set(host, state);
}

export function clearCachedWebAccessState(host?: string): void {
  if (host === undefined) {
    cachedAccessStateByHost.clear();
  } else {
    cachedAccessStateByHost.delete(host);
  }
}

export function getCachedOfficialRelayNodes():
  { readonly nodes: readonly WebRelayV2Node[]; readonly stale: boolean } | undefined {
  if (!cachedOfficialNodes || cachedOfficialNodes.nodes.length === 0) return undefined;
  return {
    nodes: cachedOfficialNodes.nodes,
    stale: Date.now() - cachedOfficialNodes.fetchedAt >= OFFICIAL_RELAY_NODES_TTL_MS,
  };
}

export function setCachedOfficialRelayNodes(nodes: readonly WebRelayV2Node[]): void {
  if (nodes.length === 0) return;
  cachedOfficialNodes = { fetchedAt: Date.now(), nodes: [...nodes] };
}

export function clearCachedOfficialRelayNodes(): void {
  cachedOfficialNodes = undefined;
}
