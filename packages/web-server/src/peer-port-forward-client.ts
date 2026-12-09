/**
 * Hub-side local loopback port-forward manager and `POST /api/sidebar-browser/forward` handler.
 *
 * Binds exclusive `127.0.0.1` listeners per `(hostId, remoteHost, remotePort)` with dual-stack
 * shadow-prevention probing, dials remote Peer `WS /api/peer/v1/port-forward` across direct,
 * Relay, and managed SSH transports, and streams traffic through `PeerHttpForwardRewriter`.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  connect as netConnect,
  createServer as createTcpServer,
  type Server as TcpServer,
  type Socket as TcpSocket,
} from "node:net";
import { WebSocket } from "ws";
import { REMOTE_PEER_HOST_ID_PREFIX } from "@codexhost/shared-contracts";
import {
  parseSidebarBrowserForwardRequest,
  type SidebarBrowserForwardResponse,
} from "@codexhost/shared-contracts/sidebar-browser";
import type { PeerHostClient } from "./peer-host-client.ts";
import { resolvePeerWebSocketDial } from "./peer-outbound-proxy.ts";
import { PeerHttpForwardRewriter, type PortMapEntry } from "./peer-port-forward-http.ts";
import { PEER_PORT_FORWARD_PATH } from "./peer-port-forward-server.ts";
import { remoteSessionIdentity } from "./remote-sessions.ts";
import { isLocalConnection } from "./request-trust.ts";

const LOOPBACK_IPV4 = "127.0.0.1";
const MIN_PREFERRED_PORT = 1024;
const PROBE_TIMEOUT_MS = 150;
const WS_HANDSHAKE_TIMEOUT_MS = 10_000;
const DEFAULT_LISTENER_IDLE_MS = 10 * 60_000;
const DEFAULT_SWEEP_INTERVAL_MS = 60_000;
const MAX_FORWARD_BODY_BYTES = 32 * 1024;
const HIGH_WATER_MARK_BYTES = 512 * 1024;
const LOW_WATER_MARK_BYTES = 128 * 1024;
const EOF_FRAME = JSON.stringify({ type: "eof" });

const FREE_PROBE_CODES = new Set([
  "ECONNREFUSED",
  "EADDRNOTAVAIL",
  "EAFNOSUPPORT",
  "ENETUNREACH",
  "EHOSTUNREACH",
]);

const FALLBACK_BIND_CODES = new Set(["EADDRINUSE", "EACCES", "EADDRNOTAVAIL"]);

export type RemoteLoopbackHost = "127.0.0.1" | "::1" | "localhost";

export type PeerPortForwardEndpoint = Pick<
  PeerHostClient,
  "hostId" | "record" | "state" | "manifest" | "httpOrigin" | "outboundFetchOptions"
>;

export interface PeerPortForwardClientOptions {
  /** Local ports owned by this CodexHost instance that must never be bound as preferred ports. */
  readonly isPortReserved?: (port: number) => boolean;
  /** Override dual-stack loopback occupation probe (used in deterministic tests). */
  readonly probePortOccupied?: (port: number) => Promise<boolean>;
  readonly listenerIdleMs?: number;
  readonly sweepIntervalMs?: number;
  readonly handshakeTimeoutMs?: number;
}

export interface ForwardBindingResult {
  readonly localPort: number;
  readonly remotePort: number;
  readonly remapped: boolean;
}

interface ForwardListenerEntry {
  readonly key: string;
  readonly hostId: string;
  readonly remoteHost: RemoteLoopbackHost;
  readonly remotePort: number;
  peer: PeerPortForwardEndpoint;
  server: TcpServer | null;
  localPort: number | null;
  closed: boolean;
  lastActivityAt: number;
  readonly connections: Set<() => void>;
  ready: Promise<ForwardBindingResult>;
}

function listenerKey(hostId: string, remoteHost: RemoteLoopbackHost, remotePort: number): string {
  return `${hostId}\0${remoteHost}\0${String(remotePort)}`;
}

function probeSingleAddress(host: "127.0.0.1" | "::1", port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = netConnect({ host, port });
    let settled = false;
    const finish = (occupied: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.destroy();
      resolve(occupied);
    };
    const timer = setTimeout(() => finish(true), PROBE_TIMEOUT_MS);
    timer.unref();
    socket.once("connect", () => finish(true));
    socket.once("error", (error: NodeJS.ErrnoException) => {
      finish(!error.code || !FREE_PROBE_CODES.has(error.code));
    });
  });
}

/**
 * Returns true if any local service accepts connections on `port` over IPv4 (`127.0.0.1`) or IPv6
 * (`::1`) loopback, preventing exclusive `127.0.0.1` listeners from shadowing local dual-stack or
 * IPv6 servers.
 */
export async function probeLoopbackPortOccupied(port: number): Promise<boolean> {
  const [ipv4Occupied, ipv6Occupied] = await Promise.all([
    probeSingleAddress("127.0.0.1", port),
    probeSingleAddress("::1", port),
  ]);
  return ipv4Occupied || ipv6Occupied;
}

function listenLoopback(
  port: number,
  onConnection: (socket: TcpSocket) => void,
): Promise<{ server: TcpServer; port: number }> {
  return new Promise((resolve, reject) => {
    const server = createTcpServer({ allowHalfOpen: true }, onConnection);
    const onError = (error: NodeJS.ErrnoException): void => {
      server.close();
      reject(error);
    };
    server.once("error", onError);
    server.listen({ host: LOOPBACK_IPV4, port, exclusive: true }, () => {
      server.off("error", onError);
      const address = server.address();
      const boundPort = typeof address === "object" && address !== null ? address.port : null;
      if (boundPort === null) {
        server.close();
        reject(new Error("Local forward listener bound without a TCP port"));
        return;
      }
      resolve({ server, port: boundPort });
    });
  });
}

function rawDataToBuffer(data: WebSocket.RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

function isEofControlMessage(data: WebSocket.RawData): boolean {
  try {
    const parsed: unknown = JSON.parse(rawDataToBuffer(data).toString("utf8"));
    return (
      typeof parsed === "object" && parsed !== null && (parsed as { type?: unknown }).type === "eof"
    );
  } catch {
    return false;
  }
}

export class PeerPortForwardClient {
  private readonly listeners = new Map<string, ForwardListenerEntry>();
  private readonly listenerIdleMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly sweeper: ReturnType<typeof setInterval>;
  private closed = false;

  constructor(private readonly options: PeerPortForwardClientOptions = {}) {
    this.listenerIdleMs = options.listenerIdleMs ?? DEFAULT_LISTENER_IDLE_MS;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? WS_HANDSHAKE_TIMEOUT_MS;
    const sweepIntervalMs =
      options.sweepIntervalMs ?? Math.min(DEFAULT_SWEEP_INTERVAL_MS, this.listenerIdleMs);
    this.sweeper = setInterval(
      () => {
        this.sweepIdleListeners();
      },
      Math.max(100, sweepIntervalMs),
    );
    this.sweeper.unref();
  }

  /** Local ports currently bound by active forward listeners. */
  boundLocalPorts(): number[] {
    const ports: number[] = [];
    for (const entry of this.listeners.values()) {
      if (entry.localPort !== null) ports.push(entry.localPort);
    }
    return ports;
  }

  /**
   * Ensure a local `127.0.0.1` listener exists for `(peer.hostId, remoteHost, remotePort)`,
   * reusing an existing listener when available.
   */
  ensureForward(
    peer: PeerPortForwardEndpoint,
    remoteHost: RemoteLoopbackHost,
    remotePort: number,
  ): Promise<ForwardBindingResult> {
    if (this.closed) {
      return Promise.reject(new Error("Port-forward client is closed"));
    }
    const key = listenerKey(peer.hostId, remoteHost, remotePort);
    const existing = this.listeners.get(key);
    if (existing && !existing.closed) {
      existing.peer = peer;
      existing.lastActivityAt = Date.now();
      return existing.ready;
    }

    const entry: ForwardListenerEntry = {
      key,
      hostId: peer.hostId,
      remoteHost,
      remotePort,
      peer,
      server: null,
      localPort: null,
      closed: false,
      lastActivityAt: Date.now(),
      connections: new Set(),
      ready: Promise.resolve({ localPort: 0, remotePort, remapped: true }),
    };
    entry.ready = this.startListener(entry);
    this.listeners.set(key, entry);
    return entry.ready;
  }

  /** Close all listeners and active tunnels belonging to one Peer host. */
  closePeer(hostId: string): void {
    for (const [key, entry] of [...this.listeners]) {
      if (entry.hostId !== hostId) continue;
      this.listeners.delete(key);
      this.stopListener(entry);
    }
  }

  /** Close all listeners, active tunnels, and timers. */
  close(): void {
    this.closed = true;
    clearInterval(this.sweeper);
    for (const entry of [...this.listeners.values()]) {
      this.stopListener(entry);
    }
    this.listeners.clear();
  }

  private sweepIdleListeners(): void {
    const now = Date.now();
    for (const [key, entry] of [...this.listeners]) {
      if (entry.connections.size > 0) continue;
      if (now - entry.lastActivityAt >= this.listenerIdleMs) {
        this.listeners.delete(key);
        this.stopListener(entry);
      }
    }
  }

  private async canUsePreferredPort(entry: ForwardListenerEntry, port: number): Promise<boolean> {
    if (port < MIN_PREFERRED_PORT || port > 65535) return false;
    if (this.options.isPortReserved?.(port)) return false;
    for (const other of this.listeners.values()) {
      if (other !== entry && other.localPort === port) return false;
    }
    const probe = this.options.probePortOccupied ?? probeLoopbackPortOccupied;
    const occupied = await probe(port).catch(() => true);
    return !occupied;
  }

  private async startListener(entry: ForwardListenerEntry): Promise<ForwardBindingResult> {
    const onConnection = (socket: TcpSocket): void => {
      this.handleLocalConnection(entry, socket);
    };
    try {
      const preferSamePort = await this.canUsePreferredPort(entry, entry.remotePort);
      if (entry.closed || this.closed) {
        throw new Error("Forward listener cancelled before binding");
      }
      if (preferSamePort) {
        try {
          const bound = await listenLoopback(entry.remotePort, onConnection);
          return this.finishBind(entry, bound);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (!code || !FALLBACK_BIND_CODES.has(code)) {
            throw error;
          }
        }
      }
      if (entry.closed || this.closed) {
        throw new Error("Forward listener cancelled before binding");
      }
      const fallback = await listenLoopback(0, onConnection);
      return this.finishBind(entry, fallback);
    } catch (error) {
      if (this.listeners.get(entry.key) === entry) {
        this.listeners.delete(entry.key);
      }
      entry.closed = true;
      throw error;
    }
  }

  private finishBind(
    entry: ForwardListenerEntry,
    bound: { server: TcpServer; port: number },
  ): ForwardBindingResult {
    if (entry.closed || this.closed || this.listeners.get(entry.key) !== entry) {
      bound.server.close();
      throw new Error("Forward listener closed during startup");
    }
    bound.server.on("error", () => {
      if (this.listeners.get(entry.key) === entry) {
        this.listeners.delete(entry.key);
      }
      this.stopListener(entry);
    });
    entry.server = bound.server;
    entry.localPort = bound.port;
    entry.lastActivityAt = Date.now();
    return {
      localPort: bound.port,
      remotePort: entry.remotePort,
      remapped: bound.port !== entry.remotePort,
    };
  }

  private remappedPortsForHost(hostId: string): PortMapEntry[] {
    const mappings: PortMapEntry[] = [];
    for (const entry of this.listeners.values()) {
      if (
        entry.hostId === hostId &&
        entry.localPort !== null &&
        entry.localPort !== entry.remotePort
      ) {
        mappings.push({ localPort: entry.localPort, remotePort: entry.remotePort });
      }
    }
    return mappings;
  }

  private handleLocalConnection(entry: ForwardListenerEntry, socket: TcpSocket): void {
    if (entry.closed || this.closed || entry.localPort === null) {
      socket.destroy();
      return;
    }
    entry.lastActivityAt = Date.now();
    socket.pause();

    const localPort = entry.localPort;
    const rewriter = new PeerHttpForwardRewriter(localPort, entry.remotePort, () =>
      this.remappedPortsForHost(entry.hostId),
    );
    const dialAbort = new AbortController();
    let ws: WebSocket | undefined;
    let cleanupDialAgent: (() => void) | undefined;
    let cleanedUp = false;
    let tcpEnded = false;
    let wsEnded = false;
    let tcpPaused = false;
    let wsPaused = false;

    const cleanup = (): void => {
      if (cleanedUp) return;
      cleanedUp = true;
      dialAbort.abort();
      entry.connections.delete(cleanup);
      entry.lastActivityAt = Date.now();
      if (!socket.destroyed) socket.destroy();
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        ws.terminate();
      }
      cleanupDialAgent?.();
      cleanupDialAgent = undefined;
    };
    entry.connections.add(cleanup);

    socket.on("error", cleanup);
    socket.on("close", cleanup);

    const peer = entry.peer;
    void (async () => {
      try {
        const origin = peer.httpOrigin();
        const targetHttpUrl = new URL(PEER_PORT_FORWARD_PATH, origin);
        targetHttpUrl.searchParams.set("host", entry.remoteHost);
        targetHttpUrl.searchParams.set("port", String(entry.remotePort));

        const dial = await resolvePeerWebSocketDial(targetHttpUrl, {
          ...peer.outboundFetchOptions(),
          signal: dialAbort.signal,
        });
        cleanupDialAgent = dial.cleanup;
        if (cleanedUp || entry.closed || this.closed) {
          cleanup();
          return;
        }

        const upstream = new WebSocket(dial.url, {
          headers: {
            authorization: "Bearer " + peer.record.token,
          },
          agent: dial.agent,
          ...(dial.lookup === undefined ? {} : { lookup: dial.lookup }),
          ...(dial.servername === undefined ? {} : { servername: dial.servername }),
          handshakeTimeout: this.handshakeTimeoutMs,
          followRedirects: false,
        });
        ws = upstream;

        const maybeFinishCleanClose = (): void => {
          if (tcpEnded && wsEnded && !cleanedUp) {
            if (upstream.readyState === WebSocket.OPEN) upstream.close(1000, "EOF");
            cleanup();
          }
        };

        const sendUpstreamChunk = (chunk: Buffer): boolean => {
          if (chunk.byteLength === 0) return true;
          if (cleanedUp || upstream.readyState !== WebSocket.OPEN) return false;
          entry.lastActivityAt = Date.now();
          upstream.send(chunk, { binary: true }, (error) => {
            if (error) {
              cleanup();
              return;
            }
            if (tcpPaused && !cleanedUp && upstream.bufferedAmount <= LOW_WATER_MARK_BYTES) {
              tcpPaused = false;
              socket.resume();
            }
          });
          if (!tcpPaused && upstream.bufferedAmount > HIGH_WATER_MARK_BYTES) {
            tcpPaused = true;
            socket.pause();
          }
          return true;
        };

        upstream.once("open", () => {
          if (cleanedUp) {
            upstream.terminate();
            return;
          }
          entry.lastActivityAt = Date.now();
          socket.on("data", (data: Buffer) => {
            if (cleanedUp) return;
            for (const chunk of rewriter.clientToRemote(data)) {
              if (!sendUpstreamChunk(chunk)) return;
            }
          });
          socket.on("end", () => {
            if (cleanedUp) return;
            for (const chunk of rewriter.flushClientToRemote()) {
              if (!sendUpstreamChunk(chunk)) return;
            }
            tcpEnded = true;
            if (upstream.readyState === WebSocket.OPEN) {
              upstream.send(EOF_FRAME, { binary: false }, () => {
                maybeFinishCleanClose();
              });
            } else {
              maybeFinishCleanClose();
            }
          });
          socket.resume();
        });

        upstream.on("message", (data: WebSocket.RawData, isBinary: boolean) => {
          if (cleanedUp) return;
          entry.lastActivityAt = Date.now();
          if (!isBinary) {
            if (!isEofControlMessage(data)) {
              cleanup();
              return;
            }
            wsEnded = true;
            for (const chunk of rewriter.flushRemoteToClient()) {
              if (chunk.byteLength > 0 && !socket.destroyed && !socket.writableEnded) {
                socket.write(chunk);
              }
            }
            if (!socket.destroyed && !socket.writableEnded) socket.end();
            maybeFinishCleanClose();
            return;
          }
          if (wsEnded) return;
          const bytes = rawDataToBuffer(data);
          for (const chunk of rewriter.remoteToClient(bytes)) {
            if (chunk.byteLength === 0 || socket.destroyed || socket.writableEnded) continue;
            if (!socket.write(chunk) && !wsPaused) {
              wsPaused = true;
              upstream.pause();
              socket.once("drain", () => {
                wsPaused = false;
                if (!cleanedUp) upstream.resume();
              });
            }
          }
        });

        upstream.on("error", cleanup);
        upstream.on("close", cleanup);
      } catch {
        cleanup();
      }
    })();
  }

  private stopListener(entry: ForwardListenerEntry): void {
    entry.closed = true;
    entry.server?.close();
    entry.server = null;
    entry.localPort = null;
    for (const closeConn of [...entry.connections]) {
      closeConn();
    }
    entry.connections.clear();
  }
}

export interface ParsedLoopbackBrowserUrl {
  readonly parsed: URL;
  readonly remoteHost: RemoteLoopbackHost;
  readonly remotePort: number;
}

export function parseLoopbackBrowserUrl(rawUrl: string): ParsedLoopbackBrowserUrl | undefined {
  const parsed = URL.parse(rawUrl.trim());
  if (!parsed) return undefined;
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  if (parsed.username !== "" || parsed.password !== "") return undefined;

  const host = parsed.hostname.toLowerCase();
  let remoteHost: RemoteLoopbackHost;
  if (host === "127.0.0.1") {
    remoteHost = "127.0.0.1";
  } else if (host === "[::1]") {
    remoteHost = "::1";
  } else if (host === "localhost") {
    remoteHost = "localhost";
  } else {
    return undefined;
  }

  const remotePort = parsed.port
    ? Number.parseInt(parsed.port, 10)
    : parsed.protocol === "https:"
      ? 443
      : 80;
  if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) return undefined;
  return { parsed, remoteHost, remotePort };
}

export interface SidebarBrowserForwardDeps {
  readonly resolveDraftHostId: (sessionId: string) => string | undefined;
  readonly getPeerClient: (hostId: string) => PeerPortForwardEndpoint | undefined;
  readonly forwardClient: PeerPortForwardClient;
  /** True when the HTTP request arrived over a remote relay socket (must never open local listeners). */
  readonly isRelaySocket?: boolean;
}

function resolveRemotePeerHostId(
  sessionId: string,
  resolveDraftHostId: (sessionId: string) => string | undefined,
): string | undefined {
  const draftHostId = resolveDraftHostId(sessionId);
  if (draftHostId !== undefined) {
    return draftHostId.startsWith(REMOTE_PEER_HOST_ID_PREFIX) ? draftHostId : undefined;
  }
  try {
    const identity = remoteSessionIdentity(sessionId);
    if (!identity || !identity.hostId.startsWith(REMOTE_PEER_HOST_ID_PREFIX)) return undefined;
    return identity.hostId;
  } catch {
    return undefined;
  }
}

export async function resolveSidebarBrowserForward(
  request: { readonly isLocal: boolean; readonly sessionId: string; readonly url: string },
  deps: SidebarBrowserForwardDeps,
): Promise<SidebarBrowserForwardResponse> {
  if (!request.isLocal) {
    return { mode: "stream", reason: "not-local" };
  }
  const target = parseLoopbackBrowserUrl(request.url);
  if (!target) {
    return { mode: "stream", reason: "not-loopback" };
  }
  const hostId = resolveRemotePeerHostId(request.sessionId, deps.resolveDraftHostId);
  if (!hostId) {
    return { mode: "stream", reason: "not-remote-peer" };
  }
  const peer = deps.getPeerClient(hostId);
  if (!peer || peer.state !== "connected") {
    return { mode: "stream", reason: "peer-offline" };
  }
  if (peer.manifest?.capabilities?.portForward !== 1) {
    return { mode: "stream", reason: "peer-unsupported" };
  }

  try {
    const binding = await deps.forwardClient.ensureForward(
      peer,
      target.remoteHost,
      target.remotePort,
    );
    const local = new URL(target.parsed.href);
    local.hostname = LOOPBACK_IPV4;
    local.port = String(binding.localPort);
    return {
      mode: "forwarded",
      localUrl: local.href,
      displayUrl: target.parsed.href,
      localPort: binding.localPort,
      remotePort: binding.remotePort,
      remapped: binding.remapped,
    };
  } catch {
    return { mode: "stream", reason: "forward-failed" };
  }
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  if (response.destroyed || response.writableEnded || response.headersSent) return;
  response
    .writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    })
    .end(JSON.stringify(body));
}

async function readBoundedForwardBody(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<string | undefined> {
  const declared = Number(request.headers["content-length"]);
  if (Number.isFinite(declared) && declared > MAX_FORWARD_BODY_BYTES) {
    sendJson(response, 413, { error: "Request body too large" });
    request.resume();
    return undefined;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.byteLength;
    if (total > MAX_FORWARD_BODY_BYTES) {
      sendJson(response, 413, { error: "Request body too large" });
      request.resume();
      return undefined;
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

/** HTTP handler for `POST /api/sidebar-browser/forward`. Caller must enforce auth and `sameOrigin`. */
export async function serveSidebarBrowserForward(
  request: IncomingMessage,
  response: ServerResponse,
  deps: SidebarBrowserForwardDeps,
): Promise<void> {
  const local = deps.isRelaySocket !== true && isLocalConnection(request);
  if (!local) {
    request.resume();
    sendJson(response, 200, {
      mode: "stream",
      reason: "not-local",
    } satisfies SidebarBrowserForwardResponse);
    return;
  }
  const rawBody = await readBoundedForwardBody(request, response);
  if (rawBody === undefined) return;
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawBody);
  } catch {
    sendJson(response, 400, { error: "Invalid JSON request body" });
    return;
  }
  const parsed = parseSidebarBrowserForwardRequest(parsedJson);
  if (!parsed) {
    sendJson(response, 400, { error: "Invalid forward request parameters" });
    return;
  }
  const result = await resolveSidebarBrowserForward(
    { isLocal: true, sessionId: parsed.sessionId, url: parsed.url },
    deps,
  );
  sendJson(response, 200, result);
}
