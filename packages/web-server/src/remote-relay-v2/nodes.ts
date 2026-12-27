/**
 * Relay v2 multi-node directory discovery, health/latency probing, zero-tuning capacity ranking,
 * and official-only sibling resolution for automatic failover without central session state.
 */
import { createHash } from "node:crypto";
import {
  Agent as HttpAgent,
  globalAgent as httpGlobalAgent,
  request as httpRequest,
} from "node:http";
import {
  Agent as HttpsAgent,
  globalAgent as httpsGlobalAgent,
  request as httpsRequest,
} from "node:https";
import { isIP } from "node:net";
import {
  webRelayPinSchema,
  type WebRelayV2Node,
  type WebRelayV2NodeStatus,
} from "@codexhost/shared-contracts";
import {
  createDirectConnectionOptions,
  createPinnedTlsConnection,
  isEnvProxyActiveForUrl,
  normalizeRelayV2BaseUrl,
  OFFICIAL_RELAY_V2_URL,
  type RelayV2TransportMode,
} from "./links.ts";

export { isEnvProxyActiveForUrl, type RelayV2TransportMode };

const DEFAULT_NODES_TIMEOUT_MS = 8_000;
const DEFAULT_PROBE_TIMEOUT_MS = 8_000;
const DEFAULT_PROBE_COUNT = 2;
const DEFAULT_PROBE_CONCURRENCY = 6;
const DEFAULT_RANK_TOTAL_BUDGET_MS = 12_000;
const DEFAULT_SPEED_TIER_MS = 30;
const PARTIAL_LOSS_PENALTY_MS = 600;
const UNKNOWN_UTILIZATION = 0.5;
const MAX_HEALTHZ_BODY_BYTES = 4 * 1024;
const NODE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const OFFICIAL_RELAY_V2_DIRECTORY_SUFFIX = ".n.chost.dev";

export type RelayV2HealthzReason = "soft_full" | "quota_draining" | "quota_exceeded" | "draining";

export interface RelayV2DirectoryNode {
  readonly id: string;
  readonly url: string;
  readonly region?: string | undefined;
  readonly label?: string | undefined;
  readonly tier: "official";
  readonly healthy: boolean;
  readonly primaryEligible?: boolean | undefined;
  readonly legacyConnect?: boolean | undefined;
}

export function isRelayV2NodePrimaryEligible(node: RelayV2DirectoryNode): boolean {
  return node.tier === "official" && (node.primaryEligible ?? node.healthy);
}

export interface RelayV2PinnedDirectoryNode extends RelayV2DirectoryNode {
  readonly pin: string;
}

export interface RelayV2NodeProbeResult {
  readonly reachable: boolean;
  readonly rttMs?: number | undefined;
  readonly accepting?: boolean | undefined;
  readonly load?: number | undefined;
  readonly activeConns?: number | undefined;
  readonly capacity?: number | undefined;
  readonly reason?: string | undefined;
  readonly transport?: RelayV2TransportMode | undefined;
  readonly transportScores?: Partial<Record<RelayV2TransportMode, number>> | undefined;
  readonly successCount: number;
  readonly totalCount: number;
  readonly score: number;
}

export type RelayV2NodeProbeInput = Omit<RelayV2NodeProbeResult, "score"> & {
  readonly score?: number | undefined;
};

export interface RelayV2RankedNode extends RelayV2DirectoryNode {
  readonly pin?: string | undefined;
  readonly probe?: RelayV2NodeProbeResult | undefined;
}

export interface RelayV2NodesFetchResult {
  readonly ok: boolean;
  readonly nodes: readonly RelayV2DirectoryNode[];
  readonly pinnedNodes?: readonly RelayV2PinnedDirectoryNode[] | undefined;
}

export type RelayV2NodeFetcher = (
  webEntryUrl: string,
) => Promise<readonly RelayV2DirectoryNode[] | RelayV2NodesFetchResult>;
export type RelayV2NodeProber = (
  url: string,
  options?: {
    readonly timeoutMs?: number | undefined;
    readonly totalBudgetMs?: number | undefined;
    readonly pin?: string | undefined;
  },
) => Promise<RelayV2NodeProbeInput>;

export const DEFAULT_OFFICIAL_NODE: RelayV2DirectoryNode = Object.freeze({
  id: "default",
  url: OFFICIAL_RELAY_V2_URL,
  tier: "official",
  healthy: true,
});

function toHttpOriginBase(
  rawUrl: string,
  options?: { readonly allowInsecureHttp?: boolean | undefined },
): string | undefined {
  try {
    const normalized = normalizeRelayV2BaseUrl(rawUrl);
    const parsed = new URL(normalized);
    if (parsed.protocol === "wss:") parsed.protocol = "https:";
    else if (parsed.protocol === "ws:") parsed.protocol = "http:";
    if (parsed.protocol === "http:" && options?.allowInsecureHttp !== true) {
      return undefined;
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
    parsed.search = "";
    parsed.hash = "";
    const basePath = parsed.pathname.replace(/\/+$/u, "");
    return `${parsed.origin}${basePath}`;
  } catch {
    return undefined;
  }
}

export function normalizeRelayV2NodeUrl(
  rawUrl: string,
  options?: { readonly allowInsecureHttp?: boolean | undefined },
): string | undefined {
  return toHttpOriginBase(rawUrl, options);
}

export function isKnownOfficialRelayV2Url(
  rawUrl: string,
  catalog?: readonly RelayV2DirectoryNode[],
): boolean {
  const normalized = toHttpOriginBase(rawUrl, { allowInsecureHttp: true })?.toLowerCase();
  if (!normalized) return false;
  if (normalized === OFFICIAL_RELAY_V2_URL.toLowerCase()) return true;
  try {
    const parsed = new URL(normalized);
    if (
      parsed.protocol === "https:" &&
      parsed.hostname.toLowerCase().endsWith(OFFICIAL_RELAY_V2_DIRECTORY_SUFFIX)
    ) {
      return true;
    }
  } catch {
    return false;
  }
  if (catalog && catalog.length > 0) {
    return catalog.some(
      (node) => node.tier === "official" && node.url.toLowerCase() === normalized,
    );
  }
  return false;
}

export function buildRelayV2NodesUrl(
  webEntryUrl: string,
  options?: { readonly allowInsecureHttp?: boolean | undefined },
): string {
  const base = toHttpOriginBase(webEntryUrl, options);
  if (!base) {
    throw new Error(`Invalid Relay v2 entry URL: ${webEntryUrl}`);
  }
  return `${base}/v2/nodes.json`;
}

export function parseRelayV2NodesPayload(
  raw: unknown,
  options?: { readonly allowInsecureHttp?: boolean | undefined },
): RelayV2DirectoryNode[] {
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
    const normalizedUrl = toHttpOriginBase(rawUrl, options);
    if (!normalizedUrl) continue;

    const rawTier =
      typeof rec.tier === "string" && rec.tier.trim().length > 0
        ? rec.tier.trim().toLowerCase()
        : "official";
    // First release: official tier only; reject unknown and non-official tiers.
    if (rawTier !== "official") continue;

    const healthy = typeof rec.healthy === "boolean" ? rec.healthy : true;
    const primaryEligible =
      typeof rec.primaryEligible === "boolean" ? rec.primaryEligible : undefined;
    const legacyConnect = typeof rec.legacyConnect === "boolean" ? rec.legacyConnect : undefined;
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
      tier: "official",
      healthy,
      ...(primaryEligible !== undefined ? { primaryEligible } : {}),
      ...(legacyConnect !== undefined ? { legacyConnect } : {}),
    });
  }
  return out;
}

function parseIpv6Groups(rawIp: string): number[] | undefined {
  if (!rawIp || rawIp.includes("%")) return undefined;
  const halves = rawIp.split("::");
  if (halves.length > 2) return undefined;

  const parsePart = (part: string): number[] | undefined => {
    if (!part) return [];
    const tokens = part.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (tok.includes(".")) {
        if (i !== tokens.length - 1) return undefined;
        const octets = tok.split(".").map((n) => Number(n));
        if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
          return undefined;
        }
        groups.push((octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!);
      } else {
        if (!/^[0-9a-f]{1,4}$/iu.test(tok)) return undefined;
        groups.push(Number.parseInt(tok, 16));
      }
    }
    return groups;
  };

  const left = parsePart(halves[0]!);
  if (!left) return undefined;
  if (halves.length === 1) {
    return left.length === 8 ? left : undefined;
  }
  const right = parsePart(halves[1]!);
  if (!right) return undefined;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return undefined;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

/**
 * Returns true only for globally routable public IPv4/IPv6 literals suitable for official
 * pinned-IP relay nodes, rejecting RFC1918, loopback, link-local, CGNAT (100.64.0.0/10),
 * multicast/reserved ranges, IPv6 ULA, non-global unicast, and IPv4-mapped IPv6 addresses.
 */
export function isPublicPinnedIp(rawIp: string): boolean {
  const ip = rawIp.startsWith("[") && rawIp.endsWith("]") ? rawIp.slice(1, -1) : rawIp;
  const version = isIP(ip);
  if (version === 4) {
    const octets = ip.split(".").map((part) => Number(part));
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return false;
    }
    const [a, b, c] = octets as [number, number, number, number];
    if (a === 0) return false; // 0.0.0.0/8
    if (a === 10) return false; // 10.0.0.0/8 (RFC 1918)
    if (a === 100 && b >= 64 && b <= 127) return false; // 100.64.0.0/10 (CGNAT)
    if (a === 127) return false; // 127.0.0.0/8 (loopback)
    if (a === 169 && b === 254) return false; // 169.254.0.0/16 (link-local)
    if (a === 172 && b >= 16 && b <= 31) return false; // 172.16.0.0/12 (RFC 1918)
    if (a === 192 && b === 0 && c === 0) return false; // 192.0.0.0/24 (IETF protocol)
    if (a === 192 && ((b === 0 && c === 2) || (b === 88 && c === 99))) return false;
    if (a === 198 && b === 51 && c === 100) return false;
    if (a === 203 && b === 0 && c === 113) return false;
    if (a === 192 && b === 168) return false; // 192.168.0.0/16 (RFC 1918)
    if (a === 198 && (b === 18 || b === 19)) return false; // 198.18.0.0/15 (benchmarking)
    if (a >= 224) return false; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
    return true;
  }
  if (version === 6) {
    const groups = parseIpv6Groups(ip);
    if (!groups || groups.length !== 8) return false;
    // Reject IPv4-mapped IPv6 (::ffff:0:0/96).
    if (
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0xffff
    ) {
      return false;
    }
    // Require IANA Global Unicast (2000::/3).
    // Exclude documentation, benchmark and 6to4 prefixes.
    if (groups[0] === 0x2001 && (groups[1] === 0xdb8 || (groups[1] === 2 && groups[2] === 0)))
      return false;
    if (groups[0] === 0x2002 || (groups[0] === 0x3fff && groups[1]! < 0x1000)) return false;
    return (groups[0]! & 0xe000) === 0x2000;
  }
  return false;
}

export function normalizePinnedRelayV2NodeUrl(
  rawUrl: string,
  options?: { readonly allowPrivatePinnedIp?: boolean | undefined },
): string | undefined {
  // Check the literal before URL canonicalizes numeric IPv4 aliases and dot segments.
  const literal = /^https:\/\/(\[[0-9a-f:.]+\]|[0-9.]+):[1-9]\d{3,4}\/*$/i.exec(rawUrl.trim());
  if (!literal || (!literal[1]!.startsWith("[") && isIP(literal[1]!) !== 4)) return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:") return undefined;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return undefined;
  const cleanPath = parsed.pathname.replace(/\/+$/u, "");
  if (cleanPath !== "") return undefined;

  // Reject default/omitted port (including explicit :443 which URL normalizes to "").
  if (!parsed.port || !/^\d+$/u.test(parsed.port)) return undefined;
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === 80 || port === 443) {
    return undefined;
  }

  const bareHost =
    parsed.hostname.startsWith("[") && parsed.hostname.endsWith("]")
      ? parsed.hostname.slice(1, -1)
      : parsed.hostname;
  if (isIP(bareHost) === 0) return undefined;
  if (options?.allowPrivatePinnedIp !== true && !isPublicPinnedIp(bareHost)) {
    return undefined;
  }

  return `https://${parsed.hostname}:${String(port)}`;
}

export function parseRelayV2PinnedNodesPayload(
  raw: unknown,
  options?: { readonly allowPrivatePinnedIp?: boolean | undefined },
): RelayV2PinnedDirectoryNode[] {
  if (
    !raw ||
    typeof raw !== "object" ||
    !Array.isArray((raw as { pinnedNodes?: unknown }).pinnedNodes)
  ) {
    return [];
  }
  const list = (raw as { pinnedNodes: unknown[] }).pinnedNodes;
  const out: RelayV2PinnedDirectoryNode[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const rawId = typeof rec.id === "string" ? rec.id.trim().toLowerCase() : "";
    if (!NODE_ID_PATTERN.test(rawId) || seen.has(rawId)) continue;

    const rawUrl = typeof rec.url === "string" ? rec.url.trim() : "";
    const normalizedUrl = normalizePinnedRelayV2NodeUrl(rawUrl, options);
    if (!normalizedUrl) continue;

    const rawPin = typeof rec.pin === "string" ? rec.pin.trim() : "";
    const parsedPin = webRelayPinSchema.safeParse(rawPin);
    if (!parsedPin.success) continue;

    const rawTier =
      typeof rec.tier === "string" && rec.tier.trim().length > 0
        ? rec.tier.trim().toLowerCase()
        : "official";
    if (rawTier !== "official") continue;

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
      pin: parsedPin.data,
      ...(region ? { region } : {}),
      ...(label ? { label } : {}),
      tier: "official",
      healthy,
    });
  }
  return out;
}

function fetchRelayV2NodesOnce(
  targetUrl: URL,
  timeoutMs: number,
  allowInsecureHttp: boolean | undefined,
  transport?: RelayV2TransportMode,
  allowPrivatePinnedIp?: boolean,
): Promise<RelayV2NodesFetchResult> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: RelayV2NodesFetchResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const directOptions =
      transport === "direct" ? createDirectConnectionOptions(targetUrl) : undefined;
    const req =
      targetUrl.protocol === "https:"
        ? httpsRequest(targetUrl, {
            method: "GET",
            headers: { accept: "application/json" },
            ...(directOptions ?? {}),
          })
        : httpRequest(targetUrl, {
            method: "GET",
            headers: { accept: "application/json" },
            ...(directOptions ?? {}),
          });

    const timer = setTimeout(() => {
      req.destroy();
      finish({ ok: false, nodes: [] });
    }, timeoutMs);
    timer.unref();

    req.on("error", () => finish({ ok: false, nodes: [] }));
    req.on("response", (res) => {
      if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
        res.resume();
        finish({ ok: false, nodes: [] });
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      res.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > 128 * 1024) {
          res.destroy();
          finish({ ok: false, nodes: [] });
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
          if (
            !Array.isArray(parsed) &&
            !(
              parsed &&
              typeof parsed === "object" &&
              Array.isArray((parsed as { nodes?: unknown }).nodes)
            )
          ) {
            finish({ ok: false, nodes: [] });
            return;
          }
          const pinnedNodes = parseRelayV2PinnedNodesPayload(parsed, { allowPrivatePinnedIp });
          finish({
            ok: true,
            nodes: parseRelayV2NodesPayload(parsed, { allowInsecureHttp }),
            ...(pinnedNodes.length > 0 ? { pinnedNodes } : {}),
          });
        } catch {
          finish({ ok: false, nodes: [] });
        }
      });
      res.on("error", () => finish({ ok: false, nodes: [] }));
    });
    req.end();
  });
}

/**
 * Fetches `<webEntryUrl>/v2/nodes.json` and distinguishes a transport/parse failure (`ok: false`)
 * from a legitimate empty directory (`ok: true, nodes: []`). When an env proxy is active and the
 * default proxy request fails, retries once directly so a broken/slow proxy cannot block discovery.
 */
export async function fetchRelayV2NodesResult(
  webEntryUrl: string,
  options: {
    readonly timeoutMs?: number | undefined;
    readonly allowInsecureHttp?: boolean | undefined;
    readonly allowPrivatePinnedIp?: boolean | undefined;
    readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  } = {},
): Promise<RelayV2NodesFetchResult> {
  let targetUrl: URL;
  try {
    targetUrl = new URL(
      buildRelayV2NodesUrl(webEntryUrl, { allowInsecureHttp: options.allowInsecureHttp }),
    );
  } catch {
    return { ok: false, nodes: [] };
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_NODES_TIMEOUT_MS;
  const primary = await fetchRelayV2NodesOnce(
    targetUrl,
    timeoutMs,
    options.allowInsecureHttp,
    undefined,
    options.allowPrivatePinnedIp,
  );
  if (!primary.ok && isEnvProxyActiveForUrl(targetUrl.href, options.env)) {
    return fetchRelayV2NodesOnce(
      targetUrl,
      timeoutMs,
      options.allowInsecureHttp,
      "direct",
      options.allowPrivatePinnedIp,
    );
  }
  return primary;
}

/**
 * Best-effort GET `<webEntryUrl>/v2/nodes.json`. Returns `[]` on any network or parse failure
 * so callers fall back smoothly.
 */
export async function fetchRelayV2Nodes(
  webEntryUrl: string,
  options: {
    readonly timeoutMs?: number | undefined;
    readonly allowInsecureHttp?: boolean | undefined;
  } = {},
): Promise<RelayV2DirectoryNode[]> {
  const result = await fetchRelayV2NodesResult(webEntryUrl, options);
  return [...result.nodes];
}

/**
 * Filters a directory snapshot to healthy official nodes.
 * - When the directory is empty, falls back to `[DEFAULT_OFFICIAL_NODE]`.
 * - When the directory explicitly marks `DEFAULT_OFFICIAL_NODE` (`https://ws.chost.dev`) as
 *   `healthy: false` and no other healthy official node exists, returns `[]` so an explicitly
 *   unhealthy default node is never unconditionally re-injected.
 */
export function filterRelayV2CandidateNodes(
  nodes: readonly RelayV2DirectoryNode[],
): RelayV2DirectoryNode[] {
  const filtered = nodes.filter((node) => isRelayV2NodePrimaryEligible(node));
  if (filtered.length > 0) return filtered;

  const officialDefaultLower = OFFICIAL_RELAY_V2_URL.toLowerCase();
  const defaultEntry = nodes.find(
    (node) => node.tier === "official" && node.url.toLowerCase() === officialDefaultLower,
  );
  if (defaultEntry && !isRelayV2NodePrimaryEligible(defaultEntry)) {
    return [];
  }
  const hasAnyOfficialEntry = nodes.some((node) => node.tier === "official");
  if (hasAnyOfficialEntry) {
    // Every advertised official node is explicitly ineligible -> do not silently invent one.
    return [];
  }
  return [DEFAULT_OFFICIAL_NODE];
}

export function isRelayV2ProbeUnusableReason(reason?: string): boolean {
  return reason === "quota_draining" || reason === "quota_exceeded" || reason === "draining";
}

interface SingleHealthzSample {
  readonly rttMs: number;
  readonly accepting: boolean;
  readonly load?: number | undefined;
  readonly activeConns?: number | undefined;
  readonly capacity?: number | undefined;
  readonly reason?: string | undefined;
}

function parseOptionalClampedLoad(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.min(1, Math.max(0, value));
}

function parseOptionalNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return Math.floor(value);
}

function parseHealthzMeta(rawBody: string): Omit<SingleHealthzSample, "rttMs"> {
  const trimmed = rawBody.trim();
  // Legacy plain-text "ok" does not report load/capacity -> leave them undefined (unknown).
  if (!trimmed.startsWith("{")) {
    return { accepting: true };
  }
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") {
      return { accepting: true };
    }
    const load = parseOptionalClampedLoad(parsed.load);
    const activeConns = parseOptionalNonNegativeInt(parsed.activeConns);
    const capacity = parseOptionalNonNegativeInt(parsed.capacity);
    const reason =
      typeof parsed.reason === "string" && parsed.reason.trim().length > 0
        ? parsed.reason.trim()
        : undefined;
    return {
      accepting: typeof parsed.accepting === "boolean" ? parsed.accepting : true,
      ...(load !== undefined ? { load } : {}),
      ...(activeConns !== undefined ? { activeConns } : {}),
      ...(capacity !== undefined ? { capacity } : {}),
      ...(reason !== undefined ? { reason } : {}),
    };
  } catch {
    return { accepting: true };
  }
}

export function computeRelayV2NodeScore(params: {
  rttMs: number;
  lostCount?: number | undefined;
}): number {
  const lostCount = Math.max(0, params.lostCount ?? 0);
  return params.rttMs + lostCount * PARTIAL_LOSS_PENALTY_MS;
}

function isGlobalEnvProxyEnabled(isHttps: boolean): boolean {
  if (process.env.NODE_USE_ENV_PROXY === "1") return true;
  const globalAgent = (isHttps ? httpsGlobalAgent : httpGlobalAgent) as {
    options?: { proxyEnv?: unknown };
  };
  return Boolean(globalAgent.options?.proxyEnv);
}

function createProbeAgent(
  targetUrl: URL,
  transport?: RelayV2TransportMode,
  pin?: string,
): HttpAgent | HttpsAgent {
  const isHttps = targetUrl.protocol === "https:";
  const useProxyEnv = transport === "proxy" && isGlobalEnvProxyEnabled(isHttps);
  const agentOptions = {
    keepAlive: true,
    maxSockets: 1,
    ...(useProxyEnv ? { proxyEnv: process.env } : {}),
  };
  const agent = isHttps
    ? new HttpsAgent(agentOptions as ConstructorParameters<typeof HttpsAgent>[0])
    : new HttpAgent(agentOptions as ConstructorParameters<typeof HttpAgent>[0]);
  if (isHttps && pin && !useProxyEnv) {
    // Direct or default pinned TLS: enforce leaf-cert SPKI pinning on secureConnect before HTTP bytes.
    (agent as { createConnection?: unknown }).createConnection = () =>
      createPinnedTlsConnection(targetUrl, pin);
  } else if (transport === "direct") {
    // Override on the dedicated agent instance so Node's env proxy is bypassed while still
    // pooling and reusing the direct TCP/TLS socket across probe requests.
    (agent as { createConnection?: unknown }).createConnection =
      createDirectConnectionOptions(targetUrl).createConnection;
  }
  return agent;
}

function singleHealthzProbe(
  targetUrl: URL,
  timeoutMs: number,
  agent: HttpAgent | HttpsAgent,
): Promise<SingleHealthzSample | undefined> {
  const startedAt = performance.now();

  return new Promise((resolve) => {
    let settled = false;
    const finish = (sample: SingleHealthzSample | undefined): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(sample);
    };

    const headers = { connection: "keep-alive", accept: "application/json" };
    const req =
      targetUrl.protocol === "https:"
        ? httpsRequest(targetUrl, {
            method: "GET",
            agent,
            headers,
          })
        : httpRequest(targetUrl, {
            method: "GET",
            agent,
            headers,
          });

    const timer = setTimeout(
      () => {
        req.destroy();
        finish(undefined);
      },
      Math.max(50, timeoutMs),
    );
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
          ? { accepting: true }
          : parseHealthzMeta(Buffer.concat(chunks).toString("utf8"));
        finish({
          rttMs,
          ...meta,
        });
      });
      res.on("error", () => finish(undefined));
    });
    req.end();
  });
}

async function probeRelayV2NodeSingleTransport(
  url: string,
  options: {
    probes?: number | undefined;
    timeoutMs?: number | undefined;
    totalBudgetMs?: number | undefined;
    pin?: string | undefined;
  },
  transport?: RelayV2TransportMode,
): Promise<RelayV2NodeProbeResult> {
  const totalCount = Math.max(1, options.probes ?? DEFAULT_PROBE_COUNT);
  const base = toHttpOriginBase(url, { allowInsecureHttp: true });
  if (!base) {
    return {
      reachable: false,
      successCount: 0,
      totalCount,
      score: Number.POSITIVE_INFINITY,
    };
  }
  let targetUrl: URL;
  try {
    targetUrl = new URL(`${base}/healthz`);
  } catch {
    return {
      reachable: false,
      successCount: 0,
      totalCount,
      score: Number.POSITIVE_INFINITY,
    };
  }

  let validatedPin: string | undefined;
  if (options.pin !== undefined) {
    const parsedPin = webRelayPinSchema.safeParse(options.pin);
    if (!parsedPin.success || targetUrl.protocol !== "https:") {
      return {
        reachable: false,
        successCount: 0,
        totalCount,
        score: Number.POSITIVE_INFINITY,
      };
    }
    validatedPin = parsedPin.data;
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const budgetDeadline =
    options.totalBudgetMs !== undefined
      ? performance.now() + Math.max(50, options.totalBudgetMs)
      : undefined;

  let warmupSample: SingleHealthzSample | undefined;
  const measuredRttSamples: number[] = [];
  let lastMeta: Omit<SingleHealthzSample, "rttMs"> = { accepting: true };
  let successCount = 0;
  let attemptedCount = 0;

  const agent = createProbeAgent(targetUrl, transport, validatedPin);
  try {
    for (let i = 0; i < totalCount; i += 1) {
      let attemptTimeoutMs = timeoutMs;
      if (budgetDeadline !== undefined) {
        const remainingBudgetMs = budgetDeadline - performance.now();
        if (remainingBudgetMs <= 0 || (successCount > 0 && remainingBudgetMs < 100)) {
          break;
        }
        attemptTimeoutMs = Math.max(50, Math.min(timeoutMs, Math.floor(remainingBudgetMs)));
      }
      attemptedCount += 1;
      const attemptStartedAt = performance.now();
      const sample = await singleHealthzProbe(targetUrl, attemptTimeoutMs, agent);
      if (sample !== undefined) {
        successCount += 1;
        const { rttMs, ...meta } = sample;
        lastMeta = meta;
        if (i === 0) {
          warmupSample = sample;
        } else {
          measuredRttSamples.push(rttMs);
        }
      } else if (i === 0) {
        // Request 1 failed or timed out: stop immediately rather than burning another probe
        // against an unreachable node.
        break;
      } else if (performance.now() - attemptStartedAt >= attemptTimeoutMs * 0.5) {
        // Stop probing a timed-out/blackholed node instead of burning another full timeout.
        break;
      }
    }
  } finally {
    agent.destroy();
  }

  if (successCount === 0 || warmupSample === undefined) {
    return {
      reachable: false,
      successCount: 0,
      totalCount,
      score: Number.POSITIVE_INFINITY,
    };
  }

  const effectiveTotalCount = Math.max(successCount, attemptedCount);
  const rttSamples =
    measuredRttSamples.length > 0
      ? [...measuredRttSamples].sort((a, b) => a - b)
      : [warmupSample.rttMs];
  const medianRtt = rttSamples[Math.floor(rttSamples.length / 2)]!;
  const lostCount = effectiveTotalCount - successCount;
  const score = computeRelayV2NodeScore({ rttMs: medianRtt, lostCount });
  return {
    reachable: true,
    rttMs: medianRtt,
    ...lastMeta,
    ...(transport !== undefined ? { transport } : {}),
    successCount,
    totalCount: effectiveTotalCount,
    score,
  };
}

export function selectBetterTransportProbe(
  direct: RelayV2NodeProbeResult,
  proxy: RelayV2NodeProbeResult,
): RelayV2NodeProbeResult {
  const transportScores: Partial<Record<RelayV2TransportMode, number>> = {
    direct: direct.score,
    proxy: proxy.score,
  };
  const directUsable = direct.reachable && !isRelayV2ProbeUnusableReason(direct.reason);
  const proxyUsable = proxy.reachable && !isRelayV2ProbeUnusableReason(proxy.reason);
  const directAccepting = directUsable && direct.accepting !== false;
  const proxyAccepting = proxyUsable && proxy.accepting !== false;

  let winner: RelayV2NodeProbeResult;
  if (directAccepting !== proxyAccepting) {
    winner = directAccepting ? direct : proxy;
  } else if (directUsable !== proxyUsable) {
    winner = directUsable ? direct : proxy;
  } else if (!directUsable && !proxyUsable) {
    if (direct.reachable !== proxy.reachable) {
      winner = direct.reachable ? direct : proxy;
    } else {
      return {
        ...direct,
        transport: undefined,
        transportScores,
      };
    }
  } else if (Math.abs(direct.score - proxy.score) <= DEFAULT_SPEED_TIER_MS) {
    // Within 30ms tie window, prefer direct to save proxy bandwidth and avoid an extra hop.
    winner = direct;
  } else {
    winner = direct.score < proxy.score ? direct : proxy;
  }

  return {
    ...winner,
    transportScores,
  };
}

/**
 * Probes a candidate relay node's `/healthz` endpoint multiple times to measure RTT,
 * short-term connect instability, and optional JSON capacity/accepting/reason metadata.
 * When Node env proxy is active for the URL, concurrently probes both `"direct"` and `"proxy"`
 * paths and selects the winning transport (preferring `"direct"` within a 30ms tie window).
 */
export async function probeRelayV2Node(
  url: string,
  options: {
    probes?: number | undefined;
    timeoutMs?: number | undefined;
    totalBudgetMs?: number | undefined;
    pin?: string | undefined;
    transport?: RelayV2TransportMode | undefined;
    env?: Readonly<Record<string, string | undefined>> | undefined;
  } = {},
): Promise<RelayV2NodeProbeResult> {
  // The pinned WebSocket uses a dedicated direct TLS socket. Probe that same path.
  if (options.pin !== undefined) return probeRelayV2NodeSingleTransport(url, options, "direct");
  if (options.transport !== undefined) {
    return probeRelayV2NodeSingleTransport(url, options, options.transport);
  }
  if (isEnvProxyActiveForUrl(url, options.env)) {
    const [direct, proxy] = await Promise.all([
      probeRelayV2NodeSingleTransport(url, options, "direct"),
      probeRelayV2NodeSingleTransport(url, options, "proxy"),
    ]);
    return selectBetterTransportProbe(direct, proxy);
  }
  return probeRelayV2NodeSingleTransport(url, options, undefined);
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
  const load = parseOptionalClampedLoad(raw.load);
  const activeConns = parseOptionalNonNegativeInt(raw.activeConns);
  const capacity = parseOptionalNonNegativeInt(raw.capacity);
  const reason =
    typeof raw.reason === "string" && raw.reason.trim().length > 0 ? raw.reason.trim() : undefined;
  const lostCount = Math.max(0, raw.totalCount - raw.successCount);
  const score =
    raw.score !== undefined && Number.isFinite(raw.score)
      ? raw.score
      : computeRelayV2NodeScore({ rttMs: raw.rttMs ?? 0, lostCount });
  const transport =
    raw.transport === "direct" || raw.transport === "proxy" ? raw.transport : undefined;
  const transportScores = raw.transportScores
    ? {
        ...(raw.transportScores.direct !== undefined ? { direct: raw.transportScores.direct } : {}),
        ...(raw.transportScores.proxy !== undefined ? { proxy: raw.transportScores.proxy } : {}),
      }
    : undefined;
  return {
    reachable: true,
    ...(raw.rttMs !== undefined ? { rttMs: raw.rttMs } : {}),
    accepting,
    ...(load !== undefined ? { load } : {}),
    ...(activeConns !== undefined ? { activeConns } : {}),
    ...(capacity !== undefined ? { capacity } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(transport !== undefined ? { transport } : {}),
    ...(transportScores !== undefined && Object.keys(transportScores).length > 0
      ? { transportScores }
      : {}),
    successCount: raw.successCount,
    totalCount: raw.totalCount,
    score,
  };
}

function probeUtilization(probe: RelayV2NodeProbeResult | undefined): number {
  if (!probe || !probe.reachable) return Number.POSITIVE_INFINITY;
  if (probe.capacity !== undefined && probe.capacity > 0 && probe.activeConns !== undefined) {
    return probe.activeConns / probe.capacity;
  }
  if (probe.load !== undefined) {
    return probe.load;
  }
  // Plain-text "ok" has unknown load/capacity -> never assume guaranteed empty (0).
  return UNKNOWN_UTILIZATION;
}

export function stableRelayV2NodeTieHash(hostId: string, nodeId: string): number {
  const digest = createHash("sha256").update(`${hostId}\0${nodeId}`).digest();
  return digest.readUInt32BE(0);
}

async function runBoundedProbe(
  url: string,
  probeFn: RelayV2NodeProber,
  remainingMs: number,
  pin?: string,
): Promise<RelayV2NodeProbeResult> {
  const capMs = Math.max(50, Math.min(DEFAULT_PROBE_TIMEOUT_MS * DEFAULT_PROBE_COUNT, remainingMs));
  const innerBudgetMs = capMs > 200 ? capMs - 100 : capMs;
  let timer: NodeJS.Timeout | undefined;
  try {
    const raw = await Promise.race<RelayV2NodeProbeInput | undefined>([
      probeFn(url, {
        timeoutMs: Math.min(DEFAULT_PROBE_TIMEOUT_MS, innerBudgetMs),
        totalBudgetMs: innerBudgetMs,
        ...(pin !== undefined ? { pin } : {}),
      }),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), capMs);
        timer.unref();
      }),
    ]);
    if (!raw) {
      return {
        reachable: false,
        successCount: 0,
        totalCount: DEFAULT_PROBE_COUNT,
        score: Number.POSITIVE_INFINITY,
      };
    }
    return normalizeProbeResult(raw);
  } catch {
    return {
      reachable: false,
      successCount: 0,
      totalCount: DEFAULT_PROBE_COUNT,
      score: Number.POSITIVE_INFINITY,
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Concurrently probes all given nodes within a bounded total budget and returns each node
 * paired with its probe result (preserving catalog order).
 */
export async function probeRelayV2Nodes(
  candidates: readonly (RelayV2DirectoryNode | RelayV2PinnedDirectoryNode)[],
  probeFn: RelayV2NodeProber = probeRelayV2Node,
  options: {
    readonly concurrency?: number | undefined;
    readonly totalBudgetMs?: number | undefined;
  } = {},
): Promise<RelayV2RankedNode[]> {
  if (candidates.length === 0) return [];
  const totalBudgetMs = Math.max(100, options.totalBudgetMs ?? DEFAULT_RANK_TOTAL_BUDGET_MS);
  const deadline = Date.now() + totalBudgetMs;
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
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        results[idx] = {
          ...node,
          probe: {
            reachable: false,
            successCount: 0,
            totalCount: DEFAULT_PROBE_COUNT,
            score: Number.POSITIVE_INFINITY,
          },
        };
        continue;
      }
      const pin = "pin" in node && typeof node.pin === "string" ? node.pin : undefined;
      const probe = await runBoundedProbe(node.url, probeFn, remainingMs, pin);
      results[idx] = { ...node, probe };
    }
  });

  await Promise.all(workers);
  return results;
}

/**
 * Ranks pre-probed or freshly-probed official candidate nodes using zero-tuning capacity
 * scheduling:
 * 1. Exclude unreachable and non-accepting quota/draining nodes (`quota_draining`,
 *    `quota_exceeded`, `draining`).
 * 2. Prefer `accepting: true` nodes; fall back to `soft_full` nodes only when all reachable
 *    usable nodes are `soft_full`. If all nodes are quota-draining/exceeded/draining/unreachable,
 *    return `[]` so the Host backs off cleanly instead of false-online registration.
 * 3. Compute the 30ms speed tier (`bestScore + 30ms`) from the fastest reliable node.
 * 4. Inside the 30ms speed tier, sort by `activeConns / capacity` ascending (unknown legacy
 *    plain-text `"ok"` treated as 0.5, not 0). Break ties deterministically via hash of
 *    `(hostId, nodeId)` so simultaneous restarts spread across equal nodes.
 */
export function sortProbedRelayV2Nodes(
  probed: readonly RelayV2RankedNode[],
  options: {
    readonly hostId?: string | undefined;
    readonly speedTierMs?: number | undefined;
    readonly excludeUrls?: ReadonlySet<string> | undefined;
  } = {},
): RelayV2RankedNode[] {
  const excluded = options.excludeUrls
    ? new Set(
        [...options.excludeUrls]
          .map((u) => toHttpOriginBase(u, { allowInsecureHttp: true })?.toLowerCase())
          .filter((u): u is string => Boolean(u)),
      )
    : undefined;

  const eligible = probed.filter((item) => {
    if (!isRelayV2NodePrimaryEligible(item)) return false;
    if (excluded?.has(item.url.toLowerCase())) return false;
    return true;
  });

  const acceptingPool = eligible.filter(
    (item) =>
      item.probe?.reachable === true &&
      item.probe.accepting !== false &&
      !isRelayV2ProbeUnusableReason(item.probe.reason),
  );
  const softFullPool = eligible.filter(
    (item) =>
      item.probe?.reachable === true &&
      item.probe.accepting === false &&
      !isRelayV2ProbeUnusableReason(item.probe.reason),
  );

  const pool = acceptingPool.length > 0 ? acceptingPool : softFullPool;
  if (pool.length === 0) return [];

  const speedTierMs = Math.max(0, options.speedTierMs ?? DEFAULT_SPEED_TIER_MS);
  let bestScore = Number.POSITIVE_INFINITY;
  for (const item of pool) {
    const score = item.probe?.score ?? Number.POSITIVE_INFINITY;
    if (score < bestScore) bestScore = score;
  }
  const tierCutoff = Number.isFinite(bestScore) ? bestScore + speedTierMs : bestScore;
  const hostId = options.hostId ?? "";

  const compareTieBreak = (a: RelayV2RankedNode, b: RelayV2RankedNode): number => {
    if (hostId) {
      const ha = stableRelayV2NodeTieHash(hostId, a.id);
      const hb = stableRelayV2NodeTieHash(hostId, b.id);
      if (ha !== hb) return ha - hb;
    }
    return a.id.localeCompare(b.id);
  };

  return [...pool].sort((a, b) => {
    const aScore = a.probe?.score ?? Number.POSITIVE_INFINITY;
    const bScore = b.probe?.score ?? Number.POSITIVE_INFINITY;
    const aInTier = aScore <= tierCutoff;
    const bInTier = bScore <= tierCutoff;
    if (aInTier !== bInTier) return aInTier ? -1 : 1;

    if (aInTier && bInTier) {
      const aUtil = probeUtilization(a.probe);
      const bUtil = probeUtilization(b.probe);
      if (aUtil !== bUtil) return aUtil - bUtil;
      return compareTieBreak(a, b);
    }

    if (aScore !== bScore) return aScore - bScore;
    const aUtil = probeUtilization(a.probe);
    const bUtil = probeUtilization(b.probe);
    if (aUtil !== bUtil) return aUtil - bUtil;
    return compareTieBreak(a, b);
  });
}

export async function rankRelayV2Nodes(
  candidates: readonly RelayV2DirectoryNode[],
  probeFn: RelayV2NodeProber = probeRelayV2Node,
  options: {
    readonly concurrency?: number | undefined;
    readonly totalBudgetMs?: number | undefined;
    readonly hostId?: string | undefined;
    readonly speedTierMs?: number | undefined;
    readonly excludeUrls?: ReadonlySet<string> | undefined;
  } = {},
): Promise<RelayV2RankedNode[]> {
  const probed = await probeRelayV2Nodes(candidates, probeFn, {
    concurrency: options.concurrency,
    totalBudgetMs: options.totalBudgetMs,
  });
  return sortProbedRelayV2Nodes(probed, {
    hostId: options.hostId,
    speedTierMs: options.speedTierMs,
    excludeUrls: options.excludeUrls,
  });
}

function deriveNodeStatus(
  node: RelayV2DirectoryNode,
  probe?: RelayV2NodeProbeResult,
): WebRelayV2NodeStatus {
  if (!isRelayV2NodePrimaryEligible(node)) return "unavailable";
  if (!probe) return "healthy";
  if (!probe.reachable || isRelayV2ProbeUnusableReason(probe.reason)) return "unavailable";
  if (probe.accepting === false) return "busy";
  return "healthy";
}

export function toWebRelayV2Nodes(
  nodes: readonly RelayV2DirectoryNode[],
  probeByUrl?: ReadonlyMap<string, RelayV2NodeProbeResult>,
  options?: { readonly connectedRelayUrl?: string | undefined },
): WebRelayV2Node[] {
  const connectedKey = options?.connectedRelayUrl
    ? toHttpOriginBase(options.connectedRelayUrl, { allowInsecureHttp: true })?.toLowerCase()
    : undefined;
  return nodes
    .filter((node) => node.tier === "official")
    .map((node) => {
      const probe = probeByUrl?.get(node.url);
      const isConnectedActive =
        connectedKey !== undefined && node.url.toLowerCase() === connectedKey;
      const derivedStatus = deriveNodeStatus(node, probe);
      const status: WebRelayV2NodeStatus =
        isConnectedActive && derivedStatus === "unavailable" ? "healthy" : derivedStatus;
      return {
        id: node.id,
        url: node.url,
        ...(node.region ? { region: node.region } : {}),
        ...(node.label ? { label: node.label } : {}),
        tier: "official",
        healthy: node.healthy,
        ...(probe?.accepting !== undefined ? { accepting: probe.accepting } : {}),
        status,
        ...(probe?.rttMs !== undefined ? { rttMs: probe.rttMs } : {}),
      };
    });
}

/**
 * Resolves privacy-preserving official failover sibling node URLs for a failed Relay v2 URL:
 * - Recognizes official trust-domain URLs (`ws.chost.dev`, `https://*.n.chost.dev`, and official
 *   directory nodes including retired or removed ones), and only returns healthy official siblings.
 * - Never re-injects `ws.chost.dev` when the catalog explicitly marks it `healthy: false`.
 * - Strictly excludes self-hosted URLs and any pinned configuration (`pin` set).
 */
export function findSiblingRelayV2Nodes(
  failedRelayUrl: string,
  catalog: readonly RelayV2DirectoryNode[],
  options?: {
    readonly pin?: string | undefined;
    readonly trustDomain?: "official" | "self-hosted" | undefined;
  },
): string[] {
  if (options?.pin?.trim() || options?.trustDomain === "self-hosted") return [];
  const normalizedFailed = toHttpOriginBase(failedRelayUrl, {
    allowInsecureHttp: true,
  })?.toLowerCase();
  if (!normalizedFailed) return [];

  const isOfficial =
    options?.trustDomain === "official" || isKnownOfficialRelayV2Url(normalizedFailed, catalog);
  if (!isOfficial) {
    return [];
  }

  const officialDefaultLower = OFFICIAL_RELAY_V2_URL.toLowerCase();
  const siblings: string[] = [];
  const seen = new Set<string>([normalizedFailed]);

  for (const node of catalog) {
    if (!isRelayV2NodePrimaryEligible(node)) continue;
    const key = node.url.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    siblings.push(node.url);
  }

  const defaultInCatalog = catalog.find(
    (node) => node.tier === "official" && node.url.toLowerCase() === officialDefaultLower,
  );
  if (!seen.has(officialDefaultLower) && defaultInCatalog === undefined) {
    siblings.push(OFFICIAL_RELAY_V2_URL);
  }

  return siblings;
}

/**
 * Resolves final-round official legacy compatibility fallback URLs (`!primaryEligible` /
 * `healthy: false` official directory entries unless `legacyConnect === false`), prioritizing
 * `https://ws.chost.dev` so newer Desktop Peers can still reach older hosts after all healthy
 * primary-eligible siblings fail. Strictly excludes self-hosted URLs and pinned Peers.
 */
export function findLegacyFallbackRelayV2Nodes(
  failedRelayUrl: string,
  catalog: readonly RelayV2DirectoryNode[],
  options?: {
    readonly pin?: string | undefined;
    readonly trustDomain?: "official" | "self-hosted" | undefined;
    readonly excludeUrls?: readonly string[] | undefined;
  },
): string[] {
  if (options?.pin?.trim() || options?.trustDomain === "self-hosted") return [];
  const normalizedFailed = toHttpOriginBase(failedRelayUrl, {
    allowInsecureHttp: true,
  })?.toLowerCase();
  if (!normalizedFailed) return [];

  const isOfficial =
    options?.trustDomain === "official" || isKnownOfficialRelayV2Url(normalizedFailed, catalog);
  if (!isOfficial) {
    return [];
  }

  const officialDefaultLower = OFFICIAL_RELAY_V2_URL.toLowerCase();
  const seen = new Set<string>([normalizedFailed]);
  for (const excluded of options?.excludeUrls ?? []) {
    const normalizedExcluded = toHttpOriginBase(excluded, {
      allowInsecureHttp: true,
    })?.toLowerCase();
    if (normalizedExcluded) seen.add(normalizedExcluded);
  }

  const prioritized: string[] = [];
  const others: string[] = [];
  for (const node of catalog) {
    if (node.tier !== "official") continue;
    if (isRelayV2NodePrimaryEligible(node)) continue;
    if (node.legacyConnect === false) continue;
    const key = node.url.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (key === officialDefaultLower) {
      prioritized.push(node.url);
    } else {
      others.push(node.url);
    }
  }
  return [...prioritized, ...others];
}

/**
 * Resolves ordered Peer failover candidates: primary-eligible healthy official siblings first,
 * followed by final-round official legacy compatibility fallbacks (`ws.chost.dev` / `legacyConnect !== false`).
 */
export function findRelayV2PeerFallbackNodes(
  failedRelayUrl: string,
  catalog: readonly RelayV2DirectoryNode[],
  options?: {
    readonly pin?: string | undefined;
    readonly trustDomain?: "official" | "self-hosted" | undefined;
  },
): string[] {
  const primarySiblings = findSiblingRelayV2Nodes(failedRelayUrl, catalog, options);
  const legacyFallbacks = findLegacyFallbackRelayV2Nodes(failedRelayUrl, catalog, {
    ...options,
    excludeUrls: primarySiblings,
  });
  return [...primarySiblings, ...legacyFallbacks];
}
