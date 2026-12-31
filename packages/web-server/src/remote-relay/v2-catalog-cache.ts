/**
 * In-memory and durable disk cache for the official Relay v2 node directory.
 *
 * Persists the last trusted official directory atomically under the Web data directory
 * (`remote-relay/v2-catalog-cache.json`) so transient directory outages or restarts never clear
 * sibling official nodes or tear down healthy auxiliary control connections.
 */
import { existsSync, readFileSync } from "node:fs";
import type { WebRelayV2Node } from "@codexhost/shared-contracts";
import type { DataDir } from "../store.ts";
import { OFFICIAL_RELAY_V2_WEB_ENTRY_URL } from "./settings.ts";
import { isFetchResultEnvelope } from "./v2-pinned-channel.ts";
import {
  fetchRelayV2NodesResult,
  isRelayV2NodePrimaryEligible,
  parseRelayV2NodesPayload,
  parseRelayV2PinnedNodesPayload,
  probeRelayV2Node,
  probeRelayV2Nodes,
  toWebRelayV2Nodes,
  type RelayV2DirectoryNode,
  type RelayV2NodeFetcher,
  type RelayV2NodeProbeResult,
  type RelayV2NodeProber,
  type RelayV2NodesFetchResult,
  type RelayV2PinnedDirectoryNode,
} from "../remote-relay-v2/nodes.ts";

export const V2_CATALOG_CACHE_RELATIVE_PATH = "remote-relay/v2-catalog-cache.json";
const V2_CATALOG_TTL_MS = 60_000;
export const DEFAULT_V2_PROBE_CACHE_TTL_MS = 60_000;

/**
 * In-flight deduplicator and short-TTL cache for `probeV2Nodes()`.
 * Keeps repeated UI visits fast while allowing explicit manual re-tests (`force: true`)
 * or recovery paths (`bypassCache: true`) to trigger a live probe.
 */
export class OfficialV2ProbeCache {
  private cached:
    | { readonly key: string; readonly fetchedAt: number; readonly nodes: WebRelayV2Node[] }
    | undefined;
  private inFlight:
    | { readonly key: string; readonly force: boolean; readonly promise: Promise<WebRelayV2Node[]> }
    | undefined;

  constructor(
    private readonly getTtlMs: () => number = () => DEFAULT_V2_PROBE_CACHE_TTL_MS,
    private readonly now: () => number = () => Date.now(),
  ) {}

  async run(
    key: string,
    options: { readonly force: boolean; readonly bypassCache: boolean },
    execute: () => Promise<WebRelayV2Node[]>,
  ): Promise<{ readonly nodes: WebRelayV2Node[]; readonly fromCache: boolean }> {
    const ttlMs = this.getTtlMs();
    if (!options.force && !options.bypassCache) {
      if (
        this.cached &&
        this.cached.key === key &&
        ttlMs > 0 &&
        this.now() - this.cached.fetchedAt < ttlMs
      ) {
        return { nodes: this.cached.nodes, fromCache: true };
      }
      if (this.inFlight && this.inFlight.key === key) {
        return { nodes: await this.inFlight.promise, fromCache: false };
      }
    } else if (options.force && this.inFlight && this.inFlight.key === key && this.inFlight.force) {
      return { nodes: await this.inFlight.promise, fromCache: false };
    }

    const flight = {
      key,
      force: options.force,
      promise: Promise.resolve()
        .then(execute)
        .then((nodes) => {
          if (nodes.length > 0) {
            this.cached = { key, fetchedAt: this.now(), nodes };
          }
          return nodes;
        })
        .finally(() => {
          if (this.inFlight === flight) this.inFlight = undefined;
        }),
    };
    this.inFlight = flight;
    return { nodes: await flight.promise, fromCache: false };
  }
}

export interface CachedOfficialV2Catalog {
  readonly savedAt: number;
  readonly nodes: readonly RelayV2DirectoryNode[];
  readonly pinnedNodes: readonly RelayV2PinnedDirectoryNode[];
}

interface PersistedOfficialV2CatalogPayload {
  readonly version: 1;
  readonly savedAt: number;
  readonly nodes: readonly RelayV2DirectoryNode[];
  readonly pinnedNodes?: readonly RelayV2PinnedDirectoryNode[] | undefined;
}

export function readOfficialV2CatalogCache(data: DataDir): CachedOfficialV2Catalog | undefined {
  const target = data.path(V2_CATALOG_CACHE_RELATIVE_PATH);
  if (!existsSync(target)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(target, "utf8")) as unknown;
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  const record = parsed as Record<string, unknown>;
  if (record.version !== 1) return undefined;
  if (
    typeof record.savedAt !== "number" ||
    !Number.isFinite(record.savedAt) ||
    record.savedAt <= 0
  ) {
    return undefined;
  }
  if (!Array.isArray(record.nodes)) return undefined;
  const nodes = parseRelayV2NodesPayload({ nodes: record.nodes });
  if (nodes.length === 0) return undefined;
  const pinnedNodes = parseRelayV2PinnedNodesPayload({ pinnedNodes: record.pinnedNodes });
  return {
    savedAt: record.savedAt,
    nodes,
    pinnedNodes,
  };
}

export function writeOfficialV2CatalogCache(
  data: DataDir,
  nodes: readonly RelayV2DirectoryNode[],
  pinnedNodes: readonly RelayV2PinnedDirectoryNode[],
  savedAt = Date.now(),
): void {
  const validatedNodes = parseRelayV2NodesPayload({ nodes });
  if (validatedNodes.length === 0) return;
  const validatedPinned = parseRelayV2PinnedNodesPayload({ pinnedNodes });
  const payload: PersistedOfficialV2CatalogPayload = {
    version: 1,
    savedAt,
    nodes: validatedNodes,
    ...(validatedPinned.length > 0 ? { pinnedNodes: validatedPinned } : {}),
  };
  try {
    data.writeJson(V2_CATALOG_CACHE_RELATIVE_PATH, payload);
  } catch {
    // Best-effort local cache write; never fail relay operations on disk error.
  }
}

export async function previewOfficialV2Nodes(options?: {
  fetchNodes?: RelayV2NodeFetcher | undefined;
  probeNode?: RelayV2NodeProber | undefined;
  connectV2?: unknown;
}): Promise<WebRelayV2Node[]> {
  const fetcher =
    options?.fetchNodes ?? (options?.connectV2 !== undefined ? undefined : fetchRelayV2NodesResult);
  if (!fetcher) return [];
  let raw: Awaited<ReturnType<RelayV2NodeFetcher>>;
  try {
    raw = await fetcher(OFFICIAL_RELAY_V2_WEB_ENTRY_URL);
  } catch {
    return [];
  }
  const result: RelayV2NodesFetchResult = isFetchResultEnvelope(raw)
    ? raw
    : Array.isArray(raw)
      ? { ok: true, nodes: raw }
      : { ok: false, nodes: [] };
  const officialNodes =
    result.ok && Array.isArray(result.nodes)
      ? result.nodes.filter(
          (node): node is RelayV2DirectoryNode =>
            Boolean(node) &&
            typeof node === "object" &&
            node.tier === "official" &&
            typeof node.url === "string",
        )
      : [];
  if (officialNodes.length === 0) return [];
  const probeMap = new Map<string, RelayV2NodeProbeResult>();
  const healthyNodes = officialNodes.filter((node) => isRelayV2NodePrimaryEligible(node));
  if (healthyNodes.length > 0) {
    const probed = await probeRelayV2Nodes(healthyNodes, options?.probeNode ?? probeRelayV2Node);
    for (const item of probed) {
      if (item.probe) probeMap.set(item.url, item.probe);
    }
  }
  return toWebRelayV2Nodes(officialNodes, probeMap);
}

export class OfficialV2CatalogCache {
  private _nodes: readonly RelayV2DirectoryNode[] = [];
  private _pinnedNodes: readonly RelayV2PinnedDirectoryNode[] = [];
  private fetchedAt = 0;
  private hasSuccess = false;
  private inFlight: Promise<readonly RelayV2DirectoryNode[]> | undefined;
  readonly probes = new Map<string, RelayV2NodeProbeResult>();

  constructor(private readonly data: DataDir) {}

  get nodes(): readonly RelayV2DirectoryNode[] {
    return this._nodes;
  }

  get pinnedNodes(): readonly RelayV2PinnedDirectoryNode[] {
    return this._pinnedNodes;
  }

  urls(): string[] {
    return this._nodes.map((node) => node.url);
  }

  toWebNodes(connectedRelayUrl?: string): WebRelayV2Node[] | undefined {
    if (this._nodes.length === 0) return undefined;
    return toWebRelayV2Nodes(this._nodes, this.probes, { connectedRelayUrl });
  }

  async load(
    force: boolean,
    fetcher: RelayV2NodeFetcher | undefined,
  ): Promise<readonly RelayV2DirectoryNode[]> {
    const age = Date.now() - this.fetchedAt;
    if (!force && this.hasSuccess && age < V2_CATALOG_TTL_MS) {
      return this._nodes;
    }
    if (this.inFlight) return this.inFlight;
    if (!fetcher) return this._nodes;

    const req = Promise.resolve()
      .then(() => fetcher(OFFICIAL_RELAY_V2_WEB_ENTRY_URL))
      .then((raw) => {
        const result: RelayV2NodesFetchResult = isFetchResultEnvelope(raw)
          ? raw
          : Array.isArray(raw)
            ? { ok: true, nodes: raw }
            : { ok: false, nodes: [] };
        const officialOnly =
          result.ok && Array.isArray(result.nodes)
            ? result.nodes.filter(
                (node): node is RelayV2DirectoryNode =>
                  Boolean(node) &&
                  typeof node === "object" &&
                  node.tier === "official" &&
                  typeof node.url === "string",
              )
            : [];
        if (result.ok && officialOnly.length > 0) {
          this._nodes = officialOnly;
          this._pinnedNodes = Array.isArray(result.pinnedNodes) ? result.pinnedNodes : [];
          this.fetchedAt = Date.now();
          this.hasSuccess = true;
          writeOfficialV2CatalogCache(this.data, officialOnly, this._pinnedNodes, this.fetchedAt);
          const validUrls = new Set(officialOnly.map((node) => node.url));
          for (const url of [...this.probes.keys()]) {
            if (!validUrls.has(url)) this.probes.delete(url);
          }
          return this._nodes;
        }
        return this.fallbackOnFetchFailure();
      })
      .catch(() => this.fallbackOnFetchFailure())
      .finally(() => {
        if (this.inFlight === req) {
          this.inFlight = undefined;
        }
      });
    this.inFlight = req;
    return req;
  }

  private fallbackOnFetchFailure(): readonly RelayV2DirectoryNode[] {
    if (this._nodes.length > 0) {
      return this._nodes;
    }
    const cached = readOfficialV2CatalogCache(this.data);
    if (cached) {
      this._nodes = cached.nodes;
      this._pinnedNodes = cached.pinnedNodes;
    }
    return this._nodes;
  }
}
