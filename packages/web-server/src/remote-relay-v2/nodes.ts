/**
 * Relay v2 multi-node directory discovery, health/latency probing, ranking, and tier-aware
 * sibling resolution for automatic failover without central session state.
 */
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { WebRelayV2Node, WebRelayV2NodeTier } from "@codexhost/shared-contracts";
import { normalizeRelayV2BaseUrl, OFFICIAL_RELAY_V2_URL } from "./links.ts";

const DEFAULT_NODES_TIMEOUT_MS = 3_000;
const DEFAULT_PROBE_TIMEOUT_MS = 2_500;
const DEFAULT_PROBE_COUNT = 2;
const DEFAULT_PROBE_CONCURRENCY = 6;
const PARTIAL_LOSS_PENALTY_MS = 600;
const LOAD_PENALTY_MAX_MS = 200;
const DEFAULT_STICKINESS_BONUS_MS = 50;
const MAX_HEALTHZ_BODY_BYTES = 4 * 1024;
const NODE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export interface RelayV2DirectoryNode {
  readonly id: string;
  readonly url: string;
  readonly region?: string | undefined;
  readonly label?: string | undefined;
  readonly tier: WebRelayV2NodeTier;
  readonly weight: number;
  readonly healthy: boolean;
}

export interface RelayV2NodeProbeResult {
  readonly reachable: boolean;
  readonly rttMs?: number | undefined;
  readonly accepting?: boolean | undefined;
  readonly load?: number | undefined;
  readonly successCount: number;
  readonly totalCount: number;
  readonly score: number;
}

export type RelayV2NodeProbeInput = Omit<RelayV2NodeProbeResult, "score"> & {
  readonly score?: number | undefined;
};

export interface RelayV2RankedNode extends RelayV2DirectoryNode {
  readonly probe?: RelayV2NodeProbeResult | undefined;
}

export type RelayV2NodeFetcher = (webEntryUrl: string) => Promise<readonly RelayV2DirectoryNode[]>;
export type RelayV2NodeProber = (url: string) => Promise<RelayV2NodeProbeInput>;

export const DEFAULT_OFFICIAL_NODE: RelayV2DirectoryNode = Object.freeze({
  id: "default",
  url: OFFICIAL_RELAY_V2_URL,
  tier: "official",
  weight: 100,
  healthy: true,
});

function toHttpOriginBase(rawUrl: string): string | undefined {
  try {
    const normalized = normalizeRelayV2BaseUrl(rawUrl);
    const parsed = new URL(normalized);
    if (parsed.protocol === "wss:") parsed.protocol = "https:";
    else if (parsed.protocol === "ws:") parsed.protocol = "http:";
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
    parsed.search = "";
    parsed.hash = "";
    const basePath = parsed.pathname.replace(/\/+$/u, "");
    return `${parsed.origin}${basePath}`;
  } catch {
    return undefined;
  }
}

export function normalizeRelayV2NodeUrl(rawUrl: string): string | undefined {
  return toHttpOriginBase(rawUrl);
}

export function buildRelayV2NodesUrl(webEntryUrl: string): string {
  const base = toHttpOriginBase(webEntryUrl);
  if (!base) {
    throw new Error(`Invalid Relay v2 entry URL: ${webEntryUrl}`);
  }
  return `${base}/v2/nodes.json`;
}

export function parseRelayV2NodesPayload(raw: unknown): RelayV2DirectoryNode[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { nodes?: unknown }).nodes)
      ? (raw as { nodes: unknown[] }).nodes
      : [];

  const out: RelayV2DirectoryNode[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const rawId = typeof rec.id === "string" ? rec.id.trim().toLowerCase() : "";
    if (!NODE_ID_PATTERN.test(rawId) || seen.has(rawId)) continue;

    const rawUrl = typeof rec.url === "string" ? rec.url.trim() : "";
    const normalizedUrl = toHttpOriginBase(rawUrl);
    if (!normalizedUrl) continue;

    const rawTier = typeof rec.tier === "string" ? rec.tier.trim().toLowerCase() : "official";
    if (rawTier !== "official" && rawTier !== "community") continue;

    const weight =
      typeof rec.weight === "number" &&
      Number.isFinite(rec.weight) &&
      rec.weight >= 0 &&
      rec.weight <= 10_000
        ? Math.floor(rec.weight)
        : 100;
    const healthy = typeof rec.healthy === "boolean" ? rec.healthy : true;
    const region =
      typeof rec.region === "string" && rec.region.trim().length > 0
        ? rec.region.trim().slice(0, 64)
        : undefined;
    const label =
      typeof rec.label === "string" && rec.label.trim().length > 0
        ? rec.label.trim().slice(0, 128)
        : undefined;

    seen.add(rawId);
    out.push({
      id: rawId,
      url: normalizedUrl,
      ...(region ? { region } : {}),
      ...(label ? { label } : {}),
      tier: rawTier,
      weight,
      healthy,
    });
  }
  return out;
}

/**
 * Best-effort GET `<webEntryUrl>/v2/nodes.json`. Returns `[]` on any network or parse failure
 * so callers always fall back smoothly to the built-in official relay.
 */
export function fetchRelayV2Nodes(
  webEntryUrl: string,
  options: { timeoutMs?: number | undefined } = {},
): Promise<RelayV2DirectoryNode[]> {
  let targetUrl: URL;
  try {
    targetUrl = new URL(buildRelayV2NodesUrl(webEntryUrl));
  } catch {
    return Promise.resolve([]);
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_NODES_TIMEOUT_MS;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (nodes: RelayV2DirectoryNode[]): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(nodes);
    };

    const req =
      targetUrl.protocol === "https:"
        ? httpsRequest(targetUrl, { method: "GET", headers: { accept: "application/json" } })
        : httpRequest(targetUrl, { method: "GET", headers: { accept: "application/json" } });

    const timer = setTimeout(() => {
      req.destroy();
      finish([]);
    }, timeoutMs);
    timer.unref();

    req.on("error", () => finish([]));
    req.on("response", (res) => {
      if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
        res.resume();
        finish([]);
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      res.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > 128 * 1024) {
          res.destroy();
          finish([]);
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
          finish(parseRelayV2NodesPayload(parsed));
        } catch {
          finish([]);
        }
      });
      res.on("error", () => finish([]));
    });
    req.end();
  });
}

export function filterRelayV2CandidateNodes(
  nodes: readonly RelayV2DirectoryNode[],
  options: { allowCommunity?: boolean | undefined } = {},
): RelayV2DirectoryNode[] {
  const allowCommunity = options.allowCommunity === true;
  const filtered = nodes.filter(
    (node) => node.healthy && (node.tier === "official" || allowCommunity),
  );
  if (filtered.length > 0) return filtered;
  return [DEFAULT_OFFICIAL_NODE];
}

interface SingleHealthzSample {
  readonly rttMs: number;
  readonly accepting: boolean;
  readonly load: number;
}

function clampLoad(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function parseHealthzMeta(rawBody: string): { accepting: boolean; load: number } {
  const trimmed = rawBody.trim();
  if (!trimmed.startsWith("{")) {
    return { accepting: true, load: 0 };
  }
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") {
      return { accepting: true, load: 0 };
    }
    return {
      accepting: typeof parsed.accepting === "boolean" ? parsed.accepting : true,
      load: clampLoad(parsed.load),
    };
  } catch {
    return { accepting: true, load: 0 };
  }
}

export function computeRelayV2NodeScore(params: {
  rttMs: number;
  lostCount?: number | undefined;
  load?: number | undefined;
}): number {
  const lostCount = Math.max(0, params.lostCount ?? 0);
  const load = clampLoad(params.load);
  return (
    params.rttMs + lostCount * PARTIAL_LOSS_PENALTY_MS + Math.round(load * LOAD_PENALTY_MAX_MS)
  );
}

function singleHealthzProbe(
  url: string,
  timeoutMs: number,
): Promise<SingleHealthzSample | undefined> {
  const base = toHttpOriginBase(url);
  if (!base) return Promise.resolve(undefined);
  let targetUrl: URL;
  try {
    targetUrl = new URL(`${base}/healthz`);
  } catch {
    return Promise.resolve(undefined);
  }
  const startedAt = performance.now();

  return new Promise((resolve) => {
    let settled = false;
    const finish = (sample: SingleHealthzSample | undefined): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(sample);
    };

    const headers = { connection: "close", accept: "application/json" };
    const req =
      targetUrl.protocol === "https:"
        ? httpsRequest(targetUrl, {
            method: "GET",
            agent: false,
            headers,
          })
        : httpRequest(targetUrl, {
            method: "GET",
            agent: false,
            headers,
          });

    const timer = setTimeout(() => {
      req.destroy();
      finish(undefined);
    }, timeoutMs);
    timer.unref();

    req.on("error", () => finish(undefined));
    req.on("response", (res) => {
      const ok = (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300;
      if (!ok) {
        res.resume();
        res.on("end", () => finish(undefined));
        res.on("error", () => finish(undefined));
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      let truncated = false;
      res.on("data", (chunk: Buffer) => {
        if (truncated) return;
        total += chunk.length;
        if (total > MAX_HEALTHZ_BODY_BYTES) {
          truncated = true;
          chunks.length = 0;
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => {
        const rttMs = Math.max(1, Math.round(performance.now() - startedAt));
        const meta = truncated
          ? { accepting: true, load: 0 }
          : parseHealthzMeta(Buffer.concat(chunks).toString("utf8"));
        finish({
          rttMs,
          accepting: meta.accepting,
          load: meta.load,
        });
      });
      res.on("error", () => finish(undefined));
    });
    req.end();
  });
}

/**
 * Probes a candidate relay node's `/healthz` endpoint multiple times to measure RTT,
 * short-term packet loss / connect instability, and optional JSON load/accepting metadata.
 */
export async function probeRelayV2Node(
  url: string,
  options: { probes?: number | undefined; timeoutMs?: number | undefined } = {},
): Promise<RelayV2NodeProbeResult> {
  const totalCount = Math.max(1, options.probes ?? DEFAULT_PROBE_COUNT);
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const rttSamples: number[] = [];
  let accepting = true;
  let load = 0;

  for (let i = 0; i < totalCount; i += 1) {
    const sample = await singleHealthzProbe(url, timeoutMs);
    if (sample !== undefined) {
      rttSamples.push(sample.rttMs);
      accepting = sample.accepting;
      load = sample.load;
    }
  }

  if (rttSamples.length === 0) {
    return {
      reachable: false,
      successCount: 0,
      totalCount,
      score: Number.POSITIVE_INFINITY,
    };
  }

  rttSamples.sort((a, b) => a - b);
  const medianRtt = rttSamples[Math.floor(rttSamples.length / 2)]!;
  const lostCount = totalCount - rttSamples.length;
  const score = computeRelayV2NodeScore({ rttMs: medianRtt, lostCount, load });
  return {
    reachable: true,
    rttMs: medianRtt,
    accepting,
    load,
    successCount: rttSamples.length,
    totalCount,
    score,
  };
}

function normalizeProbeResult(raw: RelayV2NodeProbeInput): RelayV2NodeProbeResult {
  if (!raw.reachable) {
    return {
      reachable: false,
      successCount: raw.successCount,
      totalCount: raw.totalCount,
      score: Number.POSITIVE_INFINITY,
    };
  }
  const accepting = raw.accepting !== false;
  const load = clampLoad(raw.load);
  const lostCount = Math.max(0, raw.totalCount - raw.successCount);
  const score =
    raw.score !== undefined && Number.isFinite(raw.score)
      ? raw.score
      : computeRelayV2NodeScore({ rttMs: raw.rttMs ?? 0, lostCount, load });
  return {
    reachable: true,
    ...(raw.rttMs !== undefined ? { rttMs: raw.rttMs } : {}),
    accepting,
    load,
    successCount: raw.successCount,
    totalCount: raw.totalCount,
    score,
  };
}

/**
 * Concurrently probes candidate nodes and orders them by reachability, soft-capacity acceptance,
 * load-aware latency+loss score (`rttMs + lossPenalty + round(load * 200)`), optional stickiness
 * for an already-connected healthy node, tier preference (official ahead of community on equal
 * score), and weight.
 *
 * Nodes reporting `accepting: false` are excluded whenever at least one reachable node is
 * accepting; if all reachable nodes report `accepting: false`, they are kept and ranked by
 * lowest load+RTT score so users are never stranded.
 */
export async function rankRelayV2Nodes(
  candidates: readonly RelayV2DirectoryNode[],
  probeFn: RelayV2NodeProber = probeRelayV2Node,
  options: {
    concurrency?: number | undefined;
    currentNodeUrl?: string | undefined;
    stickinessBonusMs?: number | undefined;
  } = {},
): Promise<RelayV2RankedNode[]> {
  if (candidates.length <= 1) {
    return candidates.map((node) => ({ ...node }));
  }

  const concurrency = Math.max(
    1,
    Math.min(candidates.length, options.concurrency ?? DEFAULT_PROBE_CONCURRENCY),
  );
  const results = new Array<RelayV2RankedNode>(candidates.length);
  let cursor = 0;

  const workers = Array.from({ length: concurrency }, async () => {
    while (cursor < candidates.length) {
      const idx = cursor;
      cursor += 1;
      const node = candidates[idx]!;
      let probe: RelayV2NodeProbeResult;
      try {
        probe = normalizeProbeResult(await probeFn(node.url));
      } catch {
        probe = {
          reachable: false,
          successCount: 0,
          totalCount: DEFAULT_PROBE_COUNT,
          score: Number.POSITIVE_INFINITY,
        };
      }
      results[idx] = { ...node, probe };
    }
  });

  await Promise.all(workers);

  const hasAcceptingReachable = results.some(
    (item) => item.probe?.reachable && item.probe.accepting !== false,
  );
  const pool = hasAcceptingReachable
    ? results.filter((item) => !(item.probe?.reachable && item.probe.accepting === false))
    : results;

  const currentUrlLower = options.currentNodeUrl
    ? toHttpOriginBase(options.currentNodeUrl)?.toLowerCase()
    : undefined;
  const stickinessBonusMs = Math.max(0, options.stickinessBonusMs ?? DEFAULT_STICKINESS_BONUS_MS);
  const effectiveScore = (item: RelayV2RankedNode): number => {
    const base = item.probe?.score ?? Number.POSITIVE_INFINITY;
    if (!Number.isFinite(base)) return base;
    if (
      currentUrlLower !== undefined &&
      item.url.toLowerCase() === currentUrlLower &&
      item.probe?.reachable &&
      item.probe.accepting !== false
    ) {
      return base - stickinessBonusMs;
    }
    return base;
  };

  return pool.sort((a, b) => {
    const aReachable = a.probe?.reachable ? 1 : 0;
    const bReachable = b.probe?.reachable ? 1 : 0;
    if (aReachable !== bReachable) return bReachable - aReachable;

    const aScore = effectiveScore(a);
    const bScore = effectiveScore(b);
    if (aScore !== bScore) return aScore - bScore;

    const aLoad = a.probe?.load ?? 0;
    const bLoad = b.probe?.load ?? 0;
    if (aLoad !== bLoad) return aLoad - bLoad;

    if (a.tier !== b.tier) return a.tier === "official" ? -1 : 1;
    if (a.weight !== b.weight) return b.weight - a.weight;
    return a.id.localeCompare(b.id);
  });
}

export function toWebRelayV2Nodes(
  nodes: readonly RelayV2DirectoryNode[],
  rttByUrl?: ReadonlyMap<string, number>,
): WebRelayV2Node[] {
  return nodes.map((node) => {
    const rttMs = rttByUrl?.get(node.url);
    return {
      id: node.id,
      url: node.url,
      ...(node.region ? { region: node.region } : {}),
      ...(node.label ? { label: node.label } : {}),
      tier: node.tier,
      healthy: node.healthy,
      ...(rttMs !== undefined ? { rttMs } : {}),
    };
  });
}

/**
 * Resolves privacy-preserving failover sibling node URLs for a failed Relay v2 URL:
 * - Official directory nodes (including built-in `ws.chost.dev`) only fail over to healthy official nodes.
 * - Community directory nodes may fail over to healthy official and community nodes.
 * - Private/self-hosted URLs not in the directory return `[]` so private hosts never probe public relays.
 */
export function findSiblingRelayV2Nodes(
  failedRelayUrl: string,
  catalog: readonly RelayV2DirectoryNode[],
): string[] {
  const normalizedFailed = toHttpOriginBase(failedRelayUrl)?.toLowerCase();
  if (!normalizedFailed) return [];

  const officialDefaultLower = OFFICIAL_RELAY_V2_URL.toLowerCase();
  const matched = catalog.find((node) => node.url.toLowerCase() === normalizedFailed);
  const isOfficialDefault = normalizedFailed === officialDefaultLower;
  if (!matched && !isOfficialDefault) {
    return [];
  }

  const allowCommunity = matched?.tier === "community";
  const siblings: string[] = [];
  const seen = new Set<string>([normalizedFailed]);

  for (const node of catalog) {
    if (!node.healthy) continue;
    if (node.tier === "community" && !allowCommunity) continue;
    const key = node.url.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    siblings.push(node.url);
  }

  // Always include the built-in official relay as final fallback if absent from catalog.
  if (!seen.has(officialDefaultLower)) {
    siblings.push(OFFICIAL_RELAY_V2_URL);
  }

  return siblings;
}
