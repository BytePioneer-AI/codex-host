import { once } from "node:events";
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
import { BlockList, isIP, isIPv4 } from "node:net";
import { Readable, type Duplex } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { connect as tlsConnect } from "node:tls";
import { getProxyForUrl } from "proxy-from-env";
import type { PeerResolvedAddress } from "./peer-host-store.ts";

const BUILTIN_FETCH = globalThis.fetch;
const CONNECT_TIMEOUT_MS = 15_000;
const MAX_CACHED_PROXY_AGENTS = 16;

const directHttpAgent = new HttpAgent({ keepAlive: true });
const directHttpsAgent = new HttpsAgent({ keepAlive: true });
const proxyHttpsAgents = new Map<string, ProxyHttpsAgent>();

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

function isAlwaysDirectPeerHost(hostname: string): boolean {
  const bare = stripBrackets(hostname);
  if (
    bare === "localhost" ||
    bare.endsWith(".localhost") ||
    bare.endsWith(".local") ||
    bare === "::1" ||
    bare === "0:0:0:0:0:0:0:1"
  ) {
    return true;
  }
  const ipv4 = normalizeIpv4Candidate(bare);
  if (ipv4 !== undefined) {
    if (ipv4.startsWith("127.")) return true;
    // Tailscale CGNAT (100.64.0.0/10) routes over the local utun interface, never an external HTTP proxy.
    if (/^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./u.test(ipv4)) return true;
  }
  // Tailscale IPv6 ULA range (fd7a:115c:a1e0::/48) and link-local (fe80::/10).
  if (bare.startsWith("fd7a:115c:a1e0:") || /^fe[89ab][0-9a-f]:/iu.test(bare)) return true;
  return false;
}

function parseNoProxyBlockList(noProxyValue: string): BlockList | undefined {
  let list: BlockList | undefined;
  for (const rawToken of noProxyValue.split(",")) {
    const token = rawToken.trim();
    const slash = token.indexOf("/");
    if (slash <= 0) continue;
    const address = stripBrackets(token.slice(0, slash));
    const prefix = Number(token.slice(slash + 1));
    const family = isIP(address);
    if (family === 4 && Number.isInteger(prefix) && prefix >= 0 && prefix <= 32) {
      list ??= new BlockList();
      list.addSubnet(address, prefix, "ipv4");
    } else if (family === 6 && Number.isInteger(prefix) && prefix >= 0 && prefix <= 128) {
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

function resolveRawEnvProxy(target: URL, env: NodeJS.ProcessEnv): string {
  if (env === process.env) return getProxyForUrl(target.href);
  const previous = new Map<string, string | undefined>();
  const keys = [
    "HTTP_PROXY",
    "http_proxy",
    "HTTPS_PROXY",
    "https_proxy",
    "ALL_PROXY",
    "all_proxy",
    "NO_PROXY",
    "no_proxy",
  ];
  for (const key of keys) {
    previous.set(key, process.env[key]);
    const next = env[key];
    if (next === undefined) delete process.env[key];
    else process.env[key] = next;
  }
  try {
    return getProxyForUrl(target.href);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/**
 * Resolve the user's configured HTTP/HTTPS proxy for a Remote Peer target URL.
 *
 * Honors `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` and `NO_PROXY` (including CIDR subnets such
 * as `192.168.0.0/16` and `10.0.0.0/8` exported from macOS/Windows system proxy exceptions),
 * respects `NODE_USE_ENV_PROXY=0` as an explicit opt-out, and keeps loopback, `.local`, and
 * Tailscale CGNAT addresses direct.
 */
export function resolvePeerProxyUrl(
  target: URL,
  options: {
    env?: NodeJS.ProcessEnv;
    resolvedAddresses?: readonly PeerResolvedAddress[];
  } = {},
): URL | undefined {
  const env = options.env ?? process.env;
  if (env.NODE_USE_ENV_PROXY === "0") return undefined;
  if (isAlwaysDirectPeerHost(target.hostname)) return undefined;

  const noProxyRaw = env.no_proxy ?? env.NO_PROXY ?? "";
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

  const rawProxy = resolveRawEnvProxy(target, env);
  if (!rawProxy) return undefined;
  const parsed = URL.parse(rawProxy);
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    return undefined;
  }
  return parsed;
}

function proxyAuthorizationHeader(proxy: URL): string | undefined {
  if (!proxy.username && !proxy.password) return undefined;
  const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
  return `Basic ${Buffer.from(credentials, "utf8").toString("base64")}`;
}

function defaultPort(protocol: string): number {
  return protocol === "https:" ? 443 : 80;
}

class ProxyHttpsAgent extends HttpsAgent {
  constructor(private readonly proxy: URL) {
    super({ keepAlive: true, autoSelectFamilyAttemptTimeout: 2_000 });
  }

  override createConnection(
    options: HttpsRequestOptions,
    callback?: (error: Error | null, socket: Duplex) => void,
  ): undefined {
    const targetHost = String(options.hostname || options.host || "localhost");
    const targetPort = Number(options.port || 443);
    const authority =
      targetHost.includes(":") && !targetHost.startsWith("[")
        ? `[${targetHost}]:${targetPort}`
        : `${targetHost}:${targetPort}`;
    const proxyAuth = proxyAuthorizationHeader(this.proxy);
    const connectReq = (this.proxy.protocol === "https:" ? httpsRequest : httpRequest)({
      protocol: this.proxy.protocol,
      hostname: stripBrackets(this.proxy.hostname),
      port: Number(this.proxy.port || defaultPort(this.proxy.protocol)),
      method: "CONNECT",
      path: authority,
      headers: {
        host: authority,
        ...(proxyAuth ? { "proxy-authorization": proxyAuth } : {}),
      },
      ...(this.proxy.protocol === "https:" && isIP(stripBrackets(this.proxy.hostname)) === 0
        ? { servername: stripBrackets(this.proxy.hostname) }
        : {}),
      timeout: CONNECT_TIMEOUT_MS,
    });

    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      connectReq.destroy();
      callback?.(err, undefined as unknown as Duplex);
    };

    connectReq.once("timeout", () => fail(new Error("Proxy CONNECT timed out")));
    connectReq.once("error", fail);
    connectReq.once("connect", (res, socket, head) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        fail(new Error(`Proxy CONNECT returned HTTP ${res.statusCode ?? 0}`));
        return;
      }
      if (head.length > 0) socket.unshift(head);
      const bareTarget = stripBrackets(targetHost);
      const tlsSocket = tlsConnect({
        socket,
        ...(isIP(bareTarget) === 0 ? { servername: options.servername || bareTarget } : {}),
        ...(options.rejectUnauthorized === undefined
          ? {}
          : { rejectUnauthorized: options.rejectUnauthorized }),
      });
      const handshakeTimer = setTimeout(
        () => tlsSocket.destroy(new Error("Proxy TLS handshake timed out")),
        CONNECT_TIMEOUT_MS,
      );
      tlsSocket.once("error", (err) => {
        clearTimeout(handshakeTimer);
        fail(err);
      });
      tlsSocket.once("secureConnect", () => {
        clearTimeout(handshakeTimer);
        if (settled) {
          tlsSocket.destroy();
          return;
        }
        settled = true;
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
    agent = new ProxyHttpsAgent(proxy);
    proxyHttpsAgents.set(key, agent);
  }
  return agent;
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
          ? false
          : proxy.protocol === "https:"
            ? directHttpsAgent
            : directHttpAgent,
      ...(proxy.protocol === "https:" && isIP(bareProxy) === 0 ? { servername: bareProxy } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  }

  if (proxy && target.protocol === "https:") {
    return httpsRequest({
      protocol: "https:",
      hostname: bareTarget,
      port: targetPort,
      method: options.method,
      path: `${target.pathname}${target.search}`,
      headers: {
        ...options.headers,
        host: target.host,
      },
      agent: options.keepAlive === false ? new ProxyHttpsAgent(proxy) : getProxyHttpsAgent(proxy),
      ...(isIP(bareTarget) === 0 ? { servername: bareTarget } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  }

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
    agent:
      options.lookup || options.keepAlive === false
        ? false
        : target.protocol === "https:"
          ? directHttpsAgent
          : directHttpAgent,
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
  | { kind: "buffer"; buffer: Buffer }
  | { kind: "stream"; stream: WebReadableStream<Uint8Array> }
> {
  if (body === undefined || body === null) return { kind: "empty" };
  if (typeof body === "string") return { kind: "buffer", buffer: Buffer.from(body, "utf8") };
  if (body instanceof URLSearchParams) {
    return { kind: "buffer", buffer: Buffer.from(body.toString(), "utf8") };
  }
  if (body instanceof Uint8Array) {
    return { kind: "buffer", buffer: Buffer.from(body.buffer, body.byteOffset, body.byteLength) };
  }
  if (body instanceof ArrayBuffer) return { kind: "buffer", buffer: Buffer.from(body) };
  if (ArrayBuffer.isView(body)) {
    return { kind: "buffer", buffer: Buffer.from(body.buffer, body.byteOffset, body.byteLength) };
  }
  if (body instanceof Blob) {
    return { kind: "buffer", buffer: Buffer.from(await body.arrayBuffer()) };
  }
  return { kind: "stream", stream: body as WebReadableStream<Uint8Array> };
}

function toFetchResponse(res: IncomingMessage, method: string, signal?: AbortSignal): Response {
  const status = res.statusCode ?? 502;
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
    res.resume();
    return new Response(null, { status, statusText: res.statusMessage ?? "", headers });
  }
  if (signal) {
    const onAbort = () => res.destroy(signal.reason instanceof Error ? signal.reason : undefined);
    if (signal.aborted) onAbort();
    else {
      signal.addEventListener("abort", onAbort, { once: true });
      res.once("close", () => signal.removeEventListener("abort", onAbort));
    }
  }
  return new Response(Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>, {
    status,
    statusText: res.statusMessage ?? "",
    headers,
  });
}

async function nodeFetchViaAdapter(
  target: URL,
  init: (RequestInit & { duplex?: "half" }) | undefined,
  proxy: URL | undefined,
): Promise<Response> {
  const signal = init?.signal ?? undefined;
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
  }
  const method = init?.method ?? "GET";
  const headersObj: Record<string, string> = {};
  if (init?.headers) {
    new Headers(init.headers).forEach((value, key) => {
      headersObj[key] = value;
    });
  }
  const preparedBody = await prepareFetchBody(init?.body);
  if (
    preparedBody.kind === "buffer" &&
    headersObj["content-length"] === undefined &&
    headersObj["transfer-encoding"] === undefined
  ) {
    headersObj["content-length"] = String(preparedBody.buffer.byteLength);
  }
  return new Promise<Response>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
      return;
    }
    let settled = false;
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const req = openPeerHttpRequest(target, {
      method,
      headers: headersObj,
      ...(proxy ? { proxy } : {}),
      ...(signal ? { signal } : {}),
    });
    req.once("error", fail);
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
      settled = true;
      resolve(toFetchResponse(res, method, signal));
    });
    if (preparedBody.kind === "empty") {
      req.end();
    } else if (preparedBody.kind === "buffer") {
      req.end(preparedBody.buffer);
    } else {
      void (async () => {
        for await (const chunk of preparedBody.stream) {
          if (req.destroyed) return;
          if (!req.write(chunk)) {
            await once(req, "drain");
          }
        }
        if (!req.destroyed) req.end();
      })().catch((err) => {
        req.destroy();
        fail(err);
      });
    }
  });
}

/**
 * `fetch` wrapper for Remote Peer requests that enforces consistent user-proxy resolution
 * (including live `HTTP_PROXY`/`HTTPS_PROXY` updates, CIDR `NO_PROXY`, and Tailscale CGNAT bypass)
 * while preserving `globalThis.fetch` mocks in unit tests.
 */
export function peerOutboundFetch(
  input: string | URL,
  init?: RequestInit & { duplex?: "half" },
): Promise<Response> {
  if (globalThis.fetch !== BUILTIN_FETCH) {
    return globalThis.fetch(input, init);
  }
  const target = typeof input === "string" ? new URL(input) : input;
  return nodeFetchViaAdapter(target, init, resolvePeerProxyUrl(target));
}
