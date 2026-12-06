import { lookup as osDnsLookup } from "node:dns/promises";
import {
  Agent as HttpAgent,
  request as httpRequest,
  type ClientRequest,
  type IncomingMessage,
  type RequestOptions as HttpRequestOptions,
} from "node:http";
import {
  Agent as HttpsAgent,
  request as httpsRequest,
  type RequestOptions as HttpsRequestOptions,
} from "node:https";
import { BlockList, isIP, isIPv4, type LookupFunction } from "node:net";
import { Readable, type Duplex } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { checkServerIdentity, connect as tlsConnect, type DetailedPeerCertificate } from "node:tls";
import { WebSocket, type ClientOptions as WebSocketClientOptions } from "ws";
import {
  assertAllowedPeerHost,
  PeerHostPolicyError,
  type PeerDnsLookup,
  type PeerResolvedAddress,
} from "./peer-host-store.ts";

const BUILTIN_FETCH = globalThis.fetch;
const CONNECT_TIMEOUT_MS = 15_000;
const MAX_CACHED_PROXY_AGENTS = 16;
const MAX_CACHED_PINNED_AGENTS = 32;
const CONNECT_SIGNAL = Symbol("peerConnectSignal");
const CONNECT_TIMEOUT = Symbol("peerConnectTimeoutMs");
const PINNED_LOOKUP_KEY = Symbol("peerPinnedLookupKey");

type PinnedLookupFunction = LookupFunction & {
  [PINNED_LOOKUP_KEY]?: string;
};

const directHttpAgent = new HttpAgent({ keepAlive: true, proxyEnv: {} });
const directHttpsAgent = new HttpsAgent({ keepAlive: true, proxyEnv: {} });
const directNoKeepAliveHttpAgent = new HttpAgent({ keepAlive: false, proxyEnv: {} });
const directNoKeepAliveHttpsAgent = new HttpsAgent({ keepAlive: false, proxyEnv: {} });
const pinnedDirectAgents = new Map<string, HttpAgent | HttpsAgent>();
const proxyHttpsAgents = new Map<string, ProxyHttpsAgent>();

type ProxyConnectOptions = HttpsRequestOptions & {
  [CONNECT_SIGNAL]?: AbortSignal;
  [CONNECT_TIMEOUT]?: number;
};

const DNS_RESOLUTION_ERROR_CODES = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "EAI_NONAME",
  "EAI_NODATA",
  "EAI_FAIL",
  "ESERVFAIL",
  "ETIMEOUT",
]);

/** True when `err` represents a local DNS resolution failure rather than a host policy or caller error. */
export function isDnsResolutionError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err instanceof PeerHostPolicyError) return false;
  if (err.message === "Peer host address could not be resolved") return true;
  const code = "code" in err && typeof err.code === "string" ? err.code : undefined;
  return code !== undefined && DNS_RESOLUTION_ERROR_CODES.has(code);
}

/** Raised when an explicit outbound proxy environment variable is malformed or unsupported. */
export class PeerProxyConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PeerProxyConfigError";
  }
}

export type PeerOutboundFetchInit = RequestInit & {
  duplex?: "half";
  allowLoopback?: boolean | undefined;
  /** Server-internal getter returning the live 127.0.0.1 port for a managed SSH tunnel. */
  managedLoopbackPort?: (() => number | undefined) | undefined;
  dnsLookup?: PeerDnsLookup | undefined;
  resolvedAddresses?: readonly PeerResolvedAddress[] | undefined;
};

function toAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  return new DOMException("The operation was aborted.", "AbortError");
}

function stripBrackets(hostname: string): string {
  const bare =
    hostname.startsWith("[") && hostname.endsWith("]")
      ? hostname.slice(1, -1)
      : hostname.replace(/\.$/u, "");
  const zoneIndex = bare.indexOf("%");
  return (zoneIndex >= 0 ? bare.slice(0, zoneIndex) : bare).toLowerCase();
}

function normalizeIpv4Candidate(bare: string): string | undefined {
  if (isIPv4(bare)) return bare;
  if (!bare.startsWith("::ffff:")) return undefined;
  const suffix = bare.slice("::ffff:".length);
  if (isIPv4(suffix)) return suffix;
  const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/iu.exec(suffix);
  if (!hex?.[1] || !hex[2]) return undefined;
  const hi = Number.parseInt(hex[1], 16);
  const lo = Number.parseInt(hex[2], 16);
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

function isLoopbackHost(hostname: string): boolean {
  const bare = stripBrackets(hostname);
  if (
    bare === "localhost" ||
    bare.endsWith(".localhost") ||
    bare === "::1" ||
    bare === "0:0:0:0:0:0:0:1"
  ) {
    return true;
  }
  const ipv4 = normalizeIpv4Candidate(bare);
  return ipv4 !== undefined && ipv4.startsWith("127.");
}

function isAlwaysDirectPeerHost(hostname: string): boolean {
  const bare = stripBrackets(hostname);
  if (isLoopbackHost(bare) || bare.endsWith(".local")) {
    return true;
  }
  const ipv4 = normalizeIpv4Candidate(bare);
  if (ipv4 !== undefined) {
    // Tailscale CGNAT (100.64.0.0/10) routes over the local utun interface, never an external HTTP proxy.
    if (/^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./u.test(ipv4)) return true;
  }
  // Tailscale IPv6 ULA range (fd7a:115c:a1e0::/48) and link-local (fe80::/10).
  if (bare.startsWith("fd7a:115c:a1e0:") || /^fe[89ab][0-9a-f]:/iu.test(bare)) return true;
  return false;
}

function readEnvValue(env: NodeJS.ProcessEnv, lowerKey: string): string | undefined {
  const upperKey = lowerKey.toUpperCase();
  const lower = env[lowerKey];
  if (lower !== undefined) return lower;
  const upper = env[upperKey];
  if (upper !== undefined) return upper;
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && key.toLowerCase() === lowerKey) return value;
  }
  return undefined;
}

function readNonEmptyEnvValue(env: NodeJS.ProcessEnv, lowerKey: string): string | undefined {
  const upperKey = lowerKey.toUpperCase();
  const lower = env[lowerKey]?.trim();
  if (lower) return lower;
  const upper = env[upperKey]?.trim();
  if (upper) return upper;
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === lowerKey) {
      const trimmed = value?.trim();
      if (trimmed) return trimmed;
    }
  }
  return undefined;
}

function parseNoProxyBlockList(noProxyValue: string): BlockList | undefined {
  let list: BlockList | undefined;
  for (const rawToken of noProxyValue.split(/[,\s]+/u)) {
    const token = rawToken.trim();
    const slash = token.indexOf("/");
    if (slash <= 0) continue;
    const prefixText = token.slice(slash + 1);
    if (!/^\d+$/u.test(prefixText)) continue;
    const address = stripBrackets(token.slice(0, slash));
    const prefix = Number.parseInt(prefixText, 10);
    const family = isIP(address);
    if (family === 4 && prefix >= 0 && prefix <= 32) {
      list ??= new BlockList();
      list.addSubnet(address, prefix, "ipv4");
    } else if (family === 6 && prefix >= 0 && prefix <= 128) {
      list ??= new BlockList();
      list.addSubnet(address, prefix, "ipv6");
    }
  }
  return list;
}

function matchesNoProxyCidr(hostname: string, blockList: BlockList | undefined): boolean {
  if (!blockList) return false;
  const bare = stripBrackets(hostname);
  const ipv4 = normalizeIpv4Candidate(bare);
  if (ipv4 !== undefined) return blockList.check(ipv4, "ipv4");
  if (isIP(bare) === 6) return blockList.check(bare, "ipv6");
  return false;
}

function parseNoProxyHostToken(token: string): { host: string; port?: number } | undefined {
  if (!token || token.includes("/")) return undefined;
  if (token.startsWith("[")) {
    const bracketed = /^\[([^\]]+)\](?::(\d+))?$/u.exec(token);
    if (!bracketed?.[1]) return undefined;
    return {
      host: stripBrackets(bracketed[1]),
      ...(bracketed[2] ? { port: Number.parseInt(bracketed[2], 10) } : {}),
    };
  }
  // Unbracketed IPv6 literal has multiple colons and no port suffix.
  if (token.indexOf(":") !== token.lastIndexOf(":")) {
    return { host: stripBrackets(token) };
  }
  const hostPort = /^([^:]+):(\d+)$/u.exec(token);
  if (hostPort?.[1] && hostPort[2]) {
    return {
      host: stripBrackets(hostPort[1]),
      port: Number.parseInt(hostPort[2], 10),
    };
  }
  return { host: stripBrackets(token) };
}

function matchesNoProxyHostname(target: URL, noProxyRaw: string): boolean {
  if (!noProxyRaw) return false;
  const bareTarget = stripBrackets(target.hostname);
  const targetIpv4 = normalizeIpv4Candidate(bareTarget);
  const targetPort = Number(target.port || defaultPort(target.protocol));

  for (const rawToken of noProxyRaw.split(/[,\s]+/u)) {
    const token = rawToken.trim().toLowerCase();
    if (!token) continue;
    if (token === "*") return true;
    const parsed = parseNoProxyHostToken(token);
    if (!parsed || !parsed.host) continue;
    if (parsed.port !== undefined && parsed.port !== targetPort) continue;

    if (parsed.host.startsWith("*") || parsed.host.startsWith(".")) {
      const suffix = parsed.host.startsWith("*") ? parsed.host.slice(1) : parsed.host;
      if (!suffix) return true;
      if (bareTarget.endsWith(suffix)) return true;
      continue;
    }

    if (bareTarget === parsed.host) return true;
    if (targetIpv4 !== undefined && normalizeIpv4Candidate(parsed.host) === targetIpv4) {
      return true;
    }
  }
  return false;
}

function resolveRawEnvProxy(target: URL, env: NodeJS.ProcessEnv, noProxyRaw: string): string {
  if (target.protocol !== "http:" && target.protocol !== "https:") return "";
  if (matchesNoProxyHostname(target, noProxyRaw)) return "";
  const protoKey = target.protocol === "https:" ? "https_proxy" : "http_proxy";
  return readNonEmptyEnvValue(env, protoKey) ?? readNonEmptyEnvValue(env, "all_proxy") ?? "";
}

const SCHEMELESS_PROXY_HOST_PORT = /^(?:[^/@\s]+@)?(?:\[[^\]]+\]|[^:/@\s]+):(\d{1,5})\/?$/u;

function parseConfiguredProxyUrl(rawProxy: string): URL {
  let candidate = rawProxy;
  if (!rawProxy.includes("://")) {
    const match = SCHEMELESS_PROXY_HOST_PORT.exec(rawProxy);
    const portNum = match?.[1] ? Number.parseInt(match[1], 10) : 0;
    if (!match || portNum < 1 || portNum > 65535) {
      throw new PeerProxyConfigError("Invalid outbound proxy URL configured in environment");
    }
    candidate = `http://${rawProxy}`;
  }
  const parsed = URL.parse(candidate);
  if (!parsed || !parsed.hostname || parsed.port === "0") {
    throw new PeerProxyConfigError("Invalid outbound proxy URL configured in environment");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new PeerProxyConfigError(`Unsupported outbound proxy protocol: ${parsed.protocol}`);
  }
  try {
    if (parsed.username) decodeURIComponent(parsed.username);
    if (parsed.password) decodeURIComponent(parsed.password);
  } catch {
    throw new PeerProxyConfigError("Invalid percent-encoding in outbound proxy credentials");
  }
  return parsed;
}

/**
 * Resolve the user's configured HTTP/HTTPS proxy for a Remote Peer target URL.
 *
 * Honors `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` and `NO_PROXY` (including CIDR subnets such
 * as `192.168.0.0/16` and `10.0.0.0/8` exported from macOS/Windows system proxy exceptions),
 * respects `NODE_USE_ENV_PROXY=0` as an explicit opt-out, keeps loopback, `.local`, and
 * Tailscale CGNAT addresses direct, and fails closed when an explicit proxy URL is malformed or
 * uses an unsupported protocol.
 */
export function resolvePeerProxyUrl(
  target: URL,
  options: {
    env?: NodeJS.ProcessEnv;
    resolvedAddresses?: readonly PeerResolvedAddress[];
  } = {},
): URL | undefined {
  const env = options.env ?? process.env;
  if (readEnvValue(env, "node_use_env_proxy")?.trim() === "0") return undefined;
  if (isAlwaysDirectPeerHost(target.hostname)) return undefined;

  const noProxyRaw = readNonEmptyEnvValue(env, "no_proxy") ?? "";
  const cidrBlockList = noProxyRaw ? parseNoProxyBlockList(noProxyRaw) : undefined;
  if (matchesNoProxyCidr(target.hostname, cidrBlockList)) return undefined;

  if (options.resolvedAddresses) {
    for (const entry of options.resolvedAddresses) {
      if (
        isAlwaysDirectPeerHost(entry.address) ||
        matchesNoProxyCidr(entry.address, cidrBlockList)
      ) {
        return undefined;
      }
    }
  }

  const rawProxy = resolveRawEnvProxy(target, env, noProxyRaw);
  if (!rawProxy) return undefined;
  return parseConfiguredProxyUrl(rawProxy);
}

/**
 * Build a Node `lookup` function pinned to previously resolved IP addresses.
 * The callback is deferred like real `dns.lookup`: a synchronous callback lets a synchronous connect
 * failure (EHOSTUNREACH/ENETUNREACH) emit `'error'` on the socket before the request attaches its
 * listener, which crashes the process.
 */
export function createPinnedLookup(addresses: readonly PeerResolvedAddress[]): LookupFunction {
  const lookup: PinnedLookupFunction = (_hostname, lookupOptions, callback) => {
    const opts = typeof lookupOptions === "object" && lookupOptions !== null ? lookupOptions : {};
    if (opts.all) {
      setImmediate(() =>
        callback(
          null,
          addresses.map((entry) => ({ address: entry.address, family: entry.family })),
        ),
      );
      return;
    }
    const family = typeof lookupOptions === "number" ? lookupOptions : opts.family;
    const match =
      family === 4 || family === 6
        ? addresses.find((entry) => entry.family === family)
        : addresses[0];
    if (!match) {
      setImmediate(() =>
        callback(
          Object.assign(new Error("No verified address matches requested IP family"), {
            code: "ENOTFOUND",
          }),
          "",
          4,
        ),
      );
      return;
    }
    setImmediate(() => callback(null, match.address, match.family));
  };
  if (addresses.length > 0) {
    lookup[PINNED_LOOKUP_KEY] = addresses
      .map((entry) => `${entry.family}:${entry.address.toLowerCase()}`)
      .join(",");
  }
  return lookup;
}

function getPinnedDirectAgent(protocol: string, pinnedKey: string): HttpAgent | HttpsAgent {
  const key = `${protocol}|${pinnedKey}`;
  const existing = pinnedDirectAgents.get(key);
  if (existing) {
    pinnedDirectAgents.delete(key);
    pinnedDirectAgents.set(key, existing);
    return existing;
  }
  if (pinnedDirectAgents.size >= MAX_CACHED_PINNED_AGENTS) {
    const oldest = pinnedDirectAgents.keys().next().value;
    if (oldest !== undefined) {
      pinnedDirectAgents.get(oldest)?.destroy();
      pinnedDirectAgents.delete(oldest);
    }
  }
  const agent =
    protocol === "https:"
      ? new HttpsAgent({ keepAlive: true, proxyEnv: {} })
      : new HttpAgent({ keepAlive: true, proxyEnv: {} });
  pinnedDirectAgents.set(key, agent);
  return agent;
}

function createTimeoutError(message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code: "ETIMEDOUT" });
}

function proxyAuthorizationHeader(proxy: URL): string | undefined {
  if (!proxy.username && !proxy.password) return undefined;
  let credentials: string;
  try {
    credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
  } catch {
    throw new PeerProxyConfigError("Invalid percent-encoding in outbound proxy credentials");
  }
  return `Basic ${Buffer.from(credentials, "utf8").toString("base64")}`;
}

function httpsProxyTlsOptions(bareProxy: string): Partial<HttpsRequestOptions> {
  return {
    // Explicit empty string prevents Node from deriving outer TLS SNI from the inner target Host header.
    servername: isIP(bareProxy) === 0 ? bareProxy : "",
    checkServerIdentity: (_host, cert) => checkServerIdentity(bareProxy, cert),
  };
}

function defaultPort(protocol: string): number {
  return protocol === "https:" ? 443 : 80;
}

class ProxyHttpsAgent extends HttpsAgent {
  constructor(
    private readonly proxy: URL,
    keepAlive = true,
  ) {
    super({ keepAlive, autoSelectFamilyAttemptTimeout: 2_000, proxyEnv: {} });
  }

  override createConnection(
    options: ProxyConnectOptions,
    callback?: (error: Error | null, socket: Duplex) => void,
  ): undefined {
    const connectSignal = options[CONNECT_SIGNAL];
    if (connectSignal?.aborted) {
      callback?.(toAbortError(connectSignal), undefined as unknown as Duplex);
      return undefined;
    }

    const connectTimeoutMs = options[CONNECT_TIMEOUT] ?? CONNECT_TIMEOUT_MS;
    const targetHost = String(options.hostname || options.host || "localhost");
    const targetPort = Number(options.port || 443);
    const bareTarget = stripBrackets(targetHost);
    const authority = bareTarget.includes(":")
      ? `[${bareTarget}]:${targetPort}`
      : `${bareTarget}:${targetPort}`;
    let proxyAuth: string | undefined;
    try {
      proxyAuth = proxyAuthorizationHeader(this.proxy);
    } catch (err) {
      callback?.(
        err instanceof Error ? err : new Error(String(err)),
        undefined as unknown as Duplex,
      );
      return undefined;
    }
    const bareProxy = stripBrackets(this.proxy.hostname);
    const connectReq = (this.proxy.protocol === "https:" ? httpsRequest : httpRequest)({
      protocol: this.proxy.protocol,
      hostname: bareProxy,
      port: Number(this.proxy.port || defaultPort(this.proxy.protocol)),
      method: "CONNECT",
      path: authority,
      agent:
        this.proxy.protocol === "https:" ? directNoKeepAliveHttpsAgent : directNoKeepAliveHttpAgent,
      headers: {
        host: authority,
        ...(proxyAuth ? { "proxy-authorization": proxyAuth } : {}),
      },
      ...(this.proxy.protocol === "https:" ? httpsProxyTlsOptions(bareProxy) : {}),
      timeout: connectTimeoutMs,
    });

    let settled = false;
    let activeTlsSocket: Duplex | undefined;
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    let handshakeTimer: ReturnType<typeof setTimeout> | undefined;

    const clearConnectTimer = () => {
      if (connectTimer !== undefined) {
        clearTimeout(connectTimer);
        connectTimer = undefined;
      }
    };

    const cleanup = () => {
      clearConnectTimer();
      if (handshakeTimer !== undefined) {
        clearTimeout(handshakeTimer);
        handshakeTimer = undefined;
      }
      connectSignal?.removeEventListener("abort", onAbort);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      activeTlsSocket?.destroy();
      connectReq.destroy();
      callback?.(err, undefined as unknown as Duplex);
    };

    const onAbort = () => {
      fail(toAbortError(connectSignal));
    };

    connectTimer = setTimeout(
      () => fail(createTimeoutError("Proxy CONNECT timed out")),
      connectTimeoutMs,
    );
    connectSignal?.addEventListener("abort", onAbort, { once: true });
    connectReq.once("close", clearConnectTimer);
    connectReq.once("timeout", () => fail(createTimeoutError("Proxy CONNECT timed out")));
    connectReq.once("error", fail);
    connectReq.once("connect", (res, socket, head) => {
      clearConnectTimer();
      if (settled) {
        socket.destroy();
        return;
      }
      if (res.statusCode !== 200) {
        socket.destroy();
        fail(new Error(`Proxy CONNECT returned HTTP ${res.statusCode ?? 0}`));
        return;
      }
      connectReq.setTimeout(0);
      socket.setTimeout(0);
      if (head.length > 0) socket.unshift(head);

      const isIpTarget = isIP(bareTarget) !== 0;
      const customCheck = options.checkServerIdentity;
      const tlsSocket = tlsConnect({
        socket,
        ...(isIpTarget
          ? {
              host: bareTarget,
              checkServerIdentity: (_host, cert) =>
                customCheck
                  ? customCheck(bareTarget, cert as DetailedPeerCertificate)
                  : checkServerIdentity(bareTarget, cert),
            }
          : {
              servername: options.servername || bareTarget,
              ...(customCheck
                ? {
                    checkServerIdentity: (host, cert) =>
                      customCheck(host, cert as DetailedPeerCertificate),
                  }
                : {}),
            }),
        ...(options.rejectUnauthorized === undefined
          ? {}
          : { rejectUnauthorized: options.rejectUnauthorized }),
      });
      activeTlsSocket = tlsSocket;
      handshakeTimer = setTimeout(
        () => tlsSocket.destroy(createTimeoutError("Proxy TLS handshake timed out")),
        connectTimeoutMs,
      );
      tlsSocket.once("error", (err) => {
        fail(err);
      });
      tlsSocket.once("secureConnect", () => {
        if (settled || connectSignal?.aborted) {
          tlsSocket.destroy();
          if (!settled) fail(toAbortError(connectSignal));
          return;
        }
        settled = true;
        cleanup();
        tlsSocket.setTimeout(0);
        callback?.(null, tlsSocket);
      });
    });
    connectReq.end();
    return undefined;
  }
}

function getProxyHttpsAgent(proxy: URL): ProxyHttpsAgent {
  const key = proxy.href;
  let agent = proxyHttpsAgents.get(key);
  if (!agent) {
    if (proxyHttpsAgents.size >= MAX_CACHED_PROXY_AGENTS) {
      const oldest = proxyHttpsAgents.keys().next().value;
      if (oldest !== undefined) {
        proxyHttpsAgents.get(oldest)?.destroy();
        proxyHttpsAgents.delete(oldest);
      }
    }
    agent = new ProxyHttpsAgent(proxy, true);
    proxyHttpsAgents.set(key, agent);
  }
  return agent;
}

class ProxyHttpConnectAgent extends HttpAgent {
  constructor(private readonly proxy: URL) {
    super({ keepAlive: false, proxyEnv: {} });
  }

  override createConnection(
    options: HttpRequestOptions & { [CONNECT_SIGNAL]?: AbortSignal; [CONNECT_TIMEOUT]?: number },
    callback?: (error: Error | null, socket: Duplex) => void,
  ): undefined {
    const connectSignal = options[CONNECT_SIGNAL];
    if (connectSignal?.aborted) {
      callback?.(toAbortError(connectSignal), undefined as unknown as Duplex);
      return undefined;
    }
    const connectTimeoutMs = options[CONNECT_TIMEOUT] ?? CONNECT_TIMEOUT_MS;
    const targetHost = String(options.hostname || options.host || "localhost");
    const targetPort = Number(options.port || 80);
    const bareTarget = stripBrackets(targetHost);
    const authority = bareTarget.includes(":")
      ? `[${bareTarget}]:${targetPort}`
      : `${bareTarget}:${targetPort}`;
    let proxyAuth: string | undefined;
    try {
      proxyAuth = proxyAuthorizationHeader(this.proxy);
    } catch (err) {
      callback?.(
        err instanceof Error ? err : new Error(String(err)),
        undefined as unknown as Duplex,
      );
      return undefined;
    }
    const bareProxy = stripBrackets(this.proxy.hostname);
    const connectReq = (this.proxy.protocol === "https:" ? httpsRequest : httpRequest)({
      protocol: this.proxy.protocol,
      hostname: bareProxy,
      port: Number(this.proxy.port || defaultPort(this.proxy.protocol)),
      method: "CONNECT",
      path: authority,
      agent:
        this.proxy.protocol === "https:" ? directNoKeepAliveHttpsAgent : directNoKeepAliveHttpAgent,
      headers: {
        host: authority,
        ...(proxyAuth ? { "proxy-authorization": proxyAuth } : {}),
      },
      ...(this.proxy.protocol === "https:" ? httpsProxyTlsOptions(bareProxy) : {}),
      timeout: connectTimeoutMs,
    });

    let settled = false;
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (connectTimer !== undefined) {
        clearTimeout(connectTimer);
        connectTimer = undefined;
      }
      connectSignal?.removeEventListener("abort", onAbort);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      connectReq.destroy();
      callback?.(err, undefined as unknown as Duplex);
    };
    const onAbort = () => fail(toAbortError(connectSignal));

    connectTimer = setTimeout(() => fail(new Error("Proxy CONNECT timed out")), connectTimeoutMs);
    connectSignal?.addEventListener("abort", onAbort, { once: true });
    connectReq.once("timeout", () => fail(new Error("Proxy CONNECT timed out")));
    connectReq.once("error", fail);
    connectReq.once("connect", (res, socket, head) => {
      if (settled) {
        socket.destroy();
        return;
      }
      if (res.statusCode !== 200) {
        socket.destroy();
        fail(new Error(`Proxy CONNECT returned HTTP ${res.statusCode ?? 0}`));
        return;
      }
      settled = true;
      cleanup();
      connectReq.setTimeout(0);
      socket.setTimeout(0);
      if (head.length > 0) socket.unshift(head);
      callback?.(null, socket);
    });
    connectReq.end();
    return undefined;
  }
}

export interface PeerWebSocketDialConfig {
  readonly url: string;
  readonly agent: HttpAgent | HttpsAgent;
  readonly lookup?: LookupFunction;
  readonly servername?: string;
  readonly cleanup: () => void;
}

/**
 * Resolve SSRF-validated outbound WebSocket dial options for a Remote Peer HTTP(S) target URL,
 * reusing the same managed SSH loopback, DNS pinning, and HTTP/HTTPS proxy routing as `peerOutboundFetch`.
 */
export async function resolvePeerWebSocketDial(
  targetHttpUrl: URL,
  options: {
    allowLoopback?: boolean | undefined;
    managedLoopbackPort?: (() => number | undefined) | undefined;
    dnsLookup?: PeerDnsLookup | undefined;
    resolvedAddresses?: readonly PeerResolvedAddress[] | undefined;
    signal?: AbortSignal | undefined;
  } = {},
): Promise<PeerWebSocketDialConfig> {
  if (targetHttpUrl.protocol !== "http:" && targetHttpUrl.protocol !== "https:") {
    throw new PeerHostPolicyError("Peer WebSocket target must use http or https origin");
  }
  const route = await resolvePeerOutboundRoute(targetHttpUrl, options);
  const wsUrl = new URL(targetHttpUrl.href);
  wsUrl.protocol = targetHttpUrl.protocol === "https:" ? "wss:" : "ws:";
  const bareTarget = stripBrackets(targetHttpUrl.hostname);
  const servername =
    targetHttpUrl.protocol === "https:" && isIP(bareTarget) === 0 ? bareTarget : undefined;

  if (route.proxy) {
    const ephemeralAgent =
      targetHttpUrl.protocol === "https:"
        ? new ProxyHttpsAgent(route.proxy, false)
        : new ProxyHttpConnectAgent(route.proxy);
    return {
      url: wsUrl.href,
      agent: ephemeralAgent,
      ...(servername === undefined ? {} : { servername }),
      cleanup: () => ephemeralAgent.destroy(),
    };
  }
  return {
    url: wsUrl.href,
    agent:
      targetHttpUrl.protocol === "https:"
        ? directNoKeepAliveHttpsAgent
        : directNoKeepAliveHttpAgent,
    ...(route.lookup === undefined ? {} : { lookup: route.lookup }),
    ...(servername === undefined ? {} : { servername }),
    cleanup: () => {},
  };
}

/** Open an HTTP or HTTPS `ClientRequest` to `target` via `proxy` (when defined) or directly. */
export function openPeerHttpRequest(
  target: URL,
  options: {
    method: string;
    headers: Record<string, string>;
    proxy?: URL;
    lookup?: HttpRequestOptions["lookup"];
    signal?: AbortSignal;
    keepAlive?: boolean;
    connectTimeoutMs?: number;
  },
): ClientRequest {
  const bareTarget = stripBrackets(target.hostname);
  const targetPort = Number(target.port || defaultPort(target.protocol));
  const proxy = options.proxy;

  if (proxy && target.protocol === "http:") {
    const proxyAuth = proxyAuthorizationHeader(proxy);
    const bareProxy = stripBrackets(proxy.hostname);
    return (proxy.protocol === "https:" ? httpsRequest : httpRequest)({
      protocol: proxy.protocol,
      hostname: bareProxy,
      port: Number(proxy.port || defaultPort(proxy.protocol)),
      method: options.method,
      path: target.href,
      headers: {
        ...options.headers,
        host: target.host,
        ...(proxyAuth ? { "proxy-authorization": proxyAuth } : {}),
      },
      agent:
        options.keepAlive === false
          ? proxy.protocol === "https:"
            ? directNoKeepAliveHttpsAgent
            : directNoKeepAliveHttpAgent
          : proxy.protocol === "https:"
            ? directHttpsAgent
            : directHttpAgent,
      ...(proxy.protocol === "https:" ? httpsProxyTlsOptions(bareProxy) : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  }

  if (proxy && target.protocol === "https:") {
    const ephemeralAgent =
      options.keepAlive === false ? new ProxyHttpsAgent(proxy, false) : undefined;
    const reqOptions: ProxyConnectOptions = {
      protocol: "https:",
      hostname: bareTarget,
      port: targetPort,
      method: options.method,
      path: `${target.pathname}${target.search}`,
      headers: {
        ...options.headers,
        host: target.host,
      },
      agent: ephemeralAgent ?? getProxyHttpsAgent(proxy),
      ...(isIP(bareTarget) === 0 ? { servername: bareTarget } : {}),
      ...(options.signal ? { signal: options.signal, [CONNECT_SIGNAL]: options.signal } : {}),
      ...(options.connectTimeoutMs !== undefined
        ? { [CONNECT_TIMEOUT]: options.connectTimeoutMs }
        : {}),
    };
    const req = httpsRequest(reqOptions);
    if (ephemeralAgent) {
      req.once("error", () => ephemeralAgent.destroy());
      req.once("response", (res) => {
        res.once("close", () => ephemeralAgent.destroy());
      });
    }
    return req;
  }

  const pinnedLookupKey =
    typeof options.lookup === "function"
      ? (options.lookup as PinnedLookupFunction)[PINNED_LOOKUP_KEY]
      : undefined;
  const directAgent =
    options.keepAlive === false
      ? target.protocol === "https:"
        ? directNoKeepAliveHttpsAgent
        : directNoKeepAliveHttpAgent
      : options.lookup
        ? pinnedLookupKey
          ? getPinnedDirectAgent(target.protocol, pinnedLookupKey)
          : target.protocol === "https:"
            ? directNoKeepAliveHttpsAgent
            : directNoKeepAliveHttpAgent
        : target.protocol === "https:"
          ? directHttpsAgent
          : directHttpAgent;
  const directOptions: HttpRequestOptions = {
    protocol: target.protocol,
    hostname: bareTarget,
    port: targetPort,
    method: options.method,
    path: `${target.pathname}${target.search}`,
    headers: {
      ...options.headers,
      host: target.host,
    },
    agent: directAgent,
    ...(options.lookup ? { lookup: options.lookup } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  };

  return target.protocol === "https:"
    ? httpsRequest({
        ...directOptions,
        ...(isIP(bareTarget) === 0 ? { servername: bareTarget } : {}),
      })
    : httpRequest(directOptions);
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

async function prepareFetchBody(
  body: BodyInit | null | undefined,
): Promise<
  | { kind: "empty" }
  | { kind: "buffer"; buffer: Buffer; contentType?: string }
  | { kind: "stream"; stream: WebReadableStream<Uint8Array> }
> {
  if (body === undefined || body === null) return { kind: "empty" };
  if (typeof body === "string") return { kind: "buffer", buffer: Buffer.from(body, "utf8") };
  if (body instanceof URLSearchParams) {
    return {
      kind: "buffer",
      buffer: Buffer.from(body.toString(), "utf8"),
      contentType: "application/x-www-form-urlencoded;charset=UTF-8",
    };
  }
  if (body instanceof FormData) {
    const encoded = new Response(body);
    const contentType = encoded.headers.get("content-type") ?? undefined;
    const buffer = Buffer.from(await encoded.arrayBuffer());
    return { kind: "buffer", buffer, ...(contentType ? { contentType } : {}) };
  }
  if (body instanceof Uint8Array) {
    return { kind: "buffer", buffer: Buffer.from(body.buffer, body.byteOffset, body.byteLength) };
  }
  if (body instanceof ArrayBuffer) return { kind: "buffer", buffer: Buffer.from(body) };
  if (ArrayBuffer.isView(body)) {
    return { kind: "buffer", buffer: Buffer.from(body.buffer, body.byteOffset, body.byteLength) };
  }
  if (body instanceof Blob) {
    return {
      kind: "buffer",
      buffer: Buffer.from(await body.arrayBuffer()),
      ...(body.type ? { contentType: body.type } : {}),
    };
  }
  return { kind: "stream", stream: body as WebReadableStream<Uint8Array> };
}

function toFetchResponse(res: IncomingMessage, method: string, signal?: AbortSignal): Response {
  const status = res.statusCode;
  if (typeof status !== "number" || !Number.isInteger(status) || status < 200 || status > 599) {
    throw new RangeError(
      `The status provided (${String(status)}) is outside the range [200, 599].`,
    );
  }
  const headers = new Headers();
  for (const [key, value] of Object.entries(res.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else {
      headers.set(key, value);
    }
  }
  if (method.toUpperCase() === "HEAD" || status === 204 || status === 205 || status === 304) {
    const response = new Response(null, { status, statusText: res.statusMessage ?? "", headers });
    res.resume();
    return response;
  }
  const response = new Response(Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>, {
    status,
    statusText: res.statusMessage ?? "",
    headers,
  });
  if (signal) {
    const onAbort = () => res.destroy(signal.reason instanceof Error ? signal.reason : undefined);
    if (signal.aborted) onAbort();
    else {
      signal.addEventListener("abort", onAbort, { once: true });
      res.once("close", () => signal.removeEventListener("abort", onAbort));
    }
  }
  return response;
}

function waitForDrain(req: ClientRequest, signal?: AbortSignal): Promise<boolean> {
  if (req.destroyed || req.writableEnded || signal?.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const cleanup = () => {
      req.off("drain", onDrain);
      req.off("close", onStop);
      req.off("error", onStop);
      signal?.removeEventListener("abort", onStop);
    };
    const onDrain = () => {
      cleanup();
      resolve(true);
    };
    const onStop = () => {
      cleanup();
      resolve(false);
    };
    req.once("drain", onDrain);
    req.once("close", onStop);
    req.once("error", onStop);
    signal?.addEventListener("abort", onStop, { once: true });
  });
}

async function resolveHostAddresses(
  bareHost: string,
  dnsLookup: PeerDnsLookup | undefined,
  signal: AbortSignal | undefined,
): Promise<readonly PeerResolvedAddress[]> {
  if (signal?.aborted) {
    throw toAbortError(signal);
  }
  const lookupPromise = (
    dnsLookup
      ? dnsLookup(bareHost)
      : osDnsLookup(bareHost, { all: true, verbatim: true }).then((entries) =>
          entries.map((entry) => ({
            address: entry.address,
            family: entry.family === 6 ? (6 as const) : (4 as const),
          })),
        )
  ).then((entries) => {
    const validated: PeerResolvedAddress[] = [];
    for (const entry of entries) {
      const family = typeof entry?.address === "string" ? isIP(entry.address) : 0;
      if (family !== 4 && family !== 6) {
        throw new PeerHostPolicyError("Peer host address is not allowed");
      }
      validated.push({ address: entry.address, family });
    }
    if (validated.length === 0) {
      throw new Error("Peer host address could not be resolved");
    }
    return validated;
  });

  if (!signal) {
    return await lookupPromise;
  }

  return await new Promise<readonly PeerResolvedAddress[]>((resolve, reject) => {
    const onAbort = () => reject(toAbortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    lookupPromise.then(
      (resolved) => {
        signal.removeEventListener("abort", onAbort);
        resolve(resolved);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) reject(toAbortError(signal));
        else reject(err);
      },
    );
  });
}

/** True when `target` matches the exact live `http://127.0.0.1:<port>` of a managed SSH tunnel. */
export function isManagedLoopbackTarget(
  target: URL,
  managedLoopbackPort?: () => number | undefined,
): boolean {
  if (!managedLoopbackPort) return false;
  const port = managedLoopbackPort();
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
    return false;
  }
  return (
    target.protocol === "http:" &&
    stripBrackets(target.hostname) === "127.0.0.1" &&
    Number(target.port || defaultPort(target.protocol)) === port
  );
}

async function resolvePeerOutboundRoute(
  target: URL,
  options: {
    allowLoopback?: boolean | undefined;
    managedLoopbackPort?: (() => number | undefined) | undefined;
    dnsLookup?: PeerDnsLookup | undefined;
    resolvedAddresses?: readonly PeerResolvedAddress[] | undefined;
    signal?: AbortSignal | undefined;
  } = {},
): Promise<{ proxy?: URL; lookup?: LookupFunction }> {
  if (isManagedLoopbackTarget(target, options.managedLoopbackPort)) {
    return {};
  }
  const effectiveAllowLoopback =
    options.managedLoopbackPort !== undefined
      ? false
      : (options.allowLoopback ?? isLoopbackHost(target.hostname));
  assertAllowedPeerHost(target.hostname, { allowLoopback: effectiveAllowLoopback });

  const candidateProxy = resolvePeerProxyUrl(target);
  const bareTarget = stripBrackets(target.hostname);
  if (isIP(bareTarget) !== 0) {
    return candidateProxy ? { proxy: candidateProxy } : {};
  }

  let resolvedAddresses = options.resolvedAddresses;
  if (resolvedAddresses === undefined) {
    try {
      resolvedAddresses = await resolveHostAddresses(bareTarget, options.dnsLookup, options.signal);
    } catch (err) {
      if (candidateProxy && isDnsResolutionError(err)) {
        return { proxy: candidateProxy };
      }
      throw err;
    }
  }

  for (const entry of resolvedAddresses) {
    assertAllowedPeerHost(entry.address, { allowLoopback: effectiveAllowLoopback });
  }

  const finalProxy = candidateProxy
    ? resolvePeerProxyUrl(target, { resolvedAddresses })
    : undefined;
  if (!finalProxy) {
    return resolvedAddresses.length > 0 ? { lookup: createPinnedLookup(resolvedAddresses) } : {};
  }
  return { proxy: finalProxy };
}

function cancelUploadBodyIfStream(body: BodyInit | null | undefined, reason?: unknown): void {
  if (body instanceof ReadableStream) {
    void body.cancel(reason).catch(() => undefined);
  }
}

async function nodeFetchViaAdapter(
  target: URL,
  init: PeerOutboundFetchInit | undefined,
  route: { proxy?: URL; lookup?: LookupFunction },
): Promise<Response> {
  const signal = init?.signal ?? undefined;
  if (signal?.aborted) {
    await cancelUploadBodyIfStream(init?.body, signal.reason);
    throw toAbortError(signal);
  }
  const method = init?.method ?? "GET";
  const headersObj: Record<string, string> = {};
  if (init?.headers) {
    new Headers(init.headers).forEach((value, key) => {
      headersObj[key] = value;
    });
  }
  const preparedBody = await prepareFetchBody(init?.body);
  if (preparedBody.kind === "buffer") {
    if (preparedBody.contentType && headersObj["content-type"] === undefined) {
      headersObj["content-type"] = preparedBody.contentType;
    }
    if (
      headersObj["content-length"] === undefined &&
      headersObj["transfer-encoding"] === undefined
    ) {
      headersObj["content-length"] = String(preparedBody.buffer.byteLength);
    }
  }
  if (signal?.aborted) {
    if (preparedBody.kind === "stream") {
      await preparedBody.stream.cancel(signal.reason).catch(() => undefined);
    }
    throw toAbortError(signal);
  }
  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const req = openPeerHttpRequest(target, {
      method,
      headers: headersObj,
      ...(route.proxy ? { proxy: route.proxy } : {}),
      ...(!route.proxy && route.lookup ? { lookup: route.lookup } : {}),
      ...(signal ? { signal } : {}),
    });
    req.once("error", fail);
    req.once("upgrade", (_res, socket) => {
      socket.destroy();
      req.destroy();
      fail(new Error("Unexpected HTTP protocol upgrade response"));
    });
    req.once("response", (res) => {
      const status = res.statusCode ?? 0;
      if (init?.redirect === "error" && REDIRECT_STATUSES.has(status)) {
        res.resume();
        req.destroy();
        fail(new TypeError("redirect mode is set to error"));
        return;
      }
      if (settled) {
        res.destroy();
        return;
      }
      let response: Response;
      try {
        response = toFetchResponse(res, method, signal);
      } catch (err) {
        res.destroy();
        req.destroy();
        fail(err);
        return;
      }
      settled = true;
      resolve(response);
    });
    if (preparedBody.kind === "empty") {
      req.end();
    } else if (preparedBody.kind === "buffer") {
      req.end(preparedBody.buffer);
    } else {
      const reader = preparedBody.stream.getReader();
      let streamDone = false;
      const cancelUpload = (reason?: unknown) => {
        if (streamDone) return;
        streamDone = true;
        void reader.cancel(reason).catch(() => undefined);
      };
      const onReqClose = () => cancelUpload(signal?.aborted ? signal.reason : undefined);
      const onReqError = (err: Error) => cancelUpload(err);
      const onSignalAbort = () => cancelUpload(signal?.reason);
      req.once("close", onReqClose);
      req.once("error", onReqError);
      signal?.addEventListener("abort", onSignalAbort, { once: true });

      void (async () => {
        try {
          for (;;) {
            if (req.destroyed || signal?.aborted) break;
            const { done, value } = await reader.read();
            if (done) {
              streamDone = true;
              break;
            }
            if (req.destroyed || signal?.aborted) break;
            if (!req.write(value)) {
              const drained = await waitForDrain(req, signal);
              if (!drained) break;
            }
          }
          if (!req.destroyed && !req.writableEnded && !signal?.aborted) {
            req.end();
          }
        } catch (err) {
          streamDone = true;
          req.destroy();
          fail(err);
        } finally {
          if (!streamDone) {
            streamDone = true;
            await reader.cancel(signal?.aborted ? signal.reason : undefined).catch(() => undefined);
          }
          reader.releaseLock();
          req.off("close", onReqClose);
          req.off("error", onReqError);
          signal?.removeEventListener("abort", onSignalAbort);
        }
      })();
    }
  });
}

/**
 * `fetch` wrapper for Remote Peer requests that enforces consistent user-proxy resolution
 * (including live `HTTP_PROXY`/`HTTPS_PROXY` updates, CIDR `NO_PROXY` on both literal and
 * DNS-resolved addresses, and Tailscale CGNAT bypass) while preserving `globalThis.fetch` mocks
 * in unit tests.
 */
export async function peerOutboundFetch(
  input: string | URL,
  init?: PeerOutboundFetchInit,
): Promise<Response> {
  if (globalThis.fetch !== BUILTIN_FETCH) {
    if (!init) return globalThis.fetch(input);
    const {
      allowLoopback: _allowLoopback,
      managedLoopbackPort: _managedLoopbackPort,
      dnsLookup: _dnsLookup,
      resolvedAddresses: _resolvedAddresses,
      ...fetchInit
    } = init;
    return globalThis.fetch(input, fetchInit);
  }
  let target: URL;
  let route: { proxy?: URL; lookup?: LookupFunction };
  try {
    target = typeof input === "string" ? new URL(input) : input;
    route = await resolvePeerOutboundRoute(target, {
      allowLoopback: init?.allowLoopback,
      managedLoopbackPort: init?.managedLoopbackPort,
      dnsLookup: init?.dnsLookup,
      resolvedAddresses: init?.resolvedAddresses,
      signal: init?.signal ?? undefined,
    });
  } catch (err) {
    cancelUploadBodyIfStream(init?.body, init?.signal?.aborted ? init.signal.reason : err);
    throw err;
  }
  return nodeFetchViaAdapter(target, init, route);
}

class ProxyHttpConnectAgent extends HttpAgent {
  constructor(private readonly proxy: URL) {
    super({ keepAlive: false, autoSelectFamilyAttemptTimeout: 2_000, proxyEnv: {} });
  }

  override createConnection(
    options: ProxyConnectOptions,
    callback?: (error: Error | null, socket: Duplex) => void,
  ): undefined {
    const connectSignal = options[CONNECT_SIGNAL];
    if (connectSignal?.aborted) {
      callback?.(toAbortError(connectSignal), undefined as unknown as Duplex);
      return undefined;
    }
    const connectTimeoutMs = options[CONNECT_TIMEOUT] ?? CONNECT_TIMEOUT_MS;
    const targetHost = String(options.hostname || options.host || "localhost");
    const targetPort = Number(options.port || 80);
    const bareTarget = stripBrackets(targetHost);
    const authority = bareTarget.includes(":")
      ? `[${bareTarget}]:${targetPort}`
      : `${bareTarget}:${targetPort}`;
    let proxyAuth: string | undefined;
    try {
      proxyAuth = proxyAuthorizationHeader(this.proxy);
    } catch (err) {
      callback?.(
        err instanceof Error ? err : new Error(String(err)),
        undefined as unknown as Duplex,
      );
      return undefined;
    }
    const bareProxy = stripBrackets(this.proxy.hostname);
    const connectReq = (this.proxy.protocol === "https:" ? httpsRequest : httpRequest)({
      protocol: this.proxy.protocol,
      hostname: bareProxy,
      port: Number(this.proxy.port || defaultPort(this.proxy.protocol)),
      method: "CONNECT",
      path: authority,
      agent:
        this.proxy.protocol === "https:" ? directNoKeepAliveHttpsAgent : directNoKeepAliveHttpAgent,
      headers: {
        host: authority,
        ...(proxyAuth ? { "proxy-authorization": proxyAuth } : {}),
      },
      ...(this.proxy.protocol === "https:" ? httpsProxyTlsOptions(bareProxy) : {}),
      timeout: connectTimeoutMs,
    });

    let settled = false;
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (connectTimer !== undefined) {
        clearTimeout(connectTimer);
        connectTimer = undefined;
      }
      connectSignal?.removeEventListener("abort", onAbort);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      connectReq.destroy();
      callback?.(err, undefined as unknown as Duplex);
    };
    const onAbort = () => fail(toAbortError(connectSignal));
    connectSignal?.addEventListener("abort", onAbort, { once: true });
    connectTimer = setTimeout(() => {
      fail(new Error(`Proxy CONNECT timed out after ${connectTimeoutMs}ms`));
    }, connectTimeoutMs);
    connectTimer.unref?.();

    connectReq.once("timeout", () => fail(new Error("Proxy CONNECT timed out")));
    connectReq.once("error", (err) => fail(err));
    connectReq.once("connect", (res, socket) => {
      if (settled) {
        socket.destroy();
        return;
      }
      if (res.statusCode !== 200) {
        socket.destroy();
        fail(new Error(`Proxy CONNECT failed with HTTP ${res.statusCode ?? 0}`));
        return;
      }
      settled = true;
      cleanup();
      callback?.(null, socket);
    });
    connectReq.end();
    return undefined;
  }
}

export interface PeerOutboundWebSocketOptions {
  readonly headers?: Record<string, string> | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly handshakeTimeoutMs?: number | undefined;
  readonly allowLoopback?: boolean | undefined;
  readonly managedLoopbackPort?: (() => number | undefined) | undefined;
  readonly dnsLookup?: PeerDnsLookup | undefined;
  readonly resolvedAddresses?: readonly PeerResolvedAddress[] | undefined;
}

/**
 * Open an authenticated outbound WebSocket to a Remote Peer using the exact same SSRF,
 * managed-loopback, pinned-DNS, and HTTP(S)_PROXY/NO_PROXY policy as `peerOutboundFetch`.
 */
export async function openPeerWebSocket(
  input: string | URL,
  options: PeerOutboundWebSocketOptions = {},
): Promise<WebSocket> {
  const wsTarget = typeof input === "string" ? new URL(input) : new URL(input.href);
  if (wsTarget.protocol !== "ws:" && wsTarget.protocol !== "wss:") {
    throw new Error(`Unsupported WebSocket protocol: ${wsTarget.protocol}`);
  }
  const httpTarget = new URL(wsTarget.href);
  httpTarget.protocol = wsTarget.protocol === "wss:" ? "https:" : "http:";

  const route = await resolvePeerOutboundRoute(httpTarget, {
    allowLoopback: options.allowLoopback,
    managedLoopbackPort: options.managedLoopbackPort,
    dnsLookup: options.dnsLookup,
    resolvedAddresses: options.resolvedAddresses,
    signal: options.signal,
  });

  if (options.signal?.aborted) {
    throw toAbortError(options.signal);
  }

  let ephemeralAgent: HttpAgent | HttpsAgent | undefined;
  let agent: HttpAgent | HttpsAgent | undefined;
  if (route.proxy) {
    ephemeralAgent =
      wsTarget.protocol === "wss:"
        ? new ProxyHttpsAgent(route.proxy, false)
        : new ProxyHttpConnectAgent(route.proxy);
    agent = ephemeralAgent;
  } else {
    agent = wsTarget.protocol === "wss:" ? directNoKeepAliveHttpsAgent : directNoKeepAliveHttpAgent;
  }

  const wsOptions: WebSocketClientOptions = {
    agent,
    headers: options.headers,
    handshakeTimeout: options.handshakeTimeoutMs ?? CONNECT_TIMEOUT_MS,
    ...(!route.proxy && route.lookup ? { lookup: route.lookup } : {}),
  };

  const ws = new WebSocket(wsTarget, wsOptions);
  if (ephemeralAgent) {
    const destroyAgent = () => ephemeralAgent.destroy();
    ws.once("close", destroyAgent);
    ws.once("error", destroyAgent);
  }
  return ws;
}
