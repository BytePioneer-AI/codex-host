/**
 * Controlled loopback TCP port-forward server exposed at `WS /api/peer/v1/port-forward`.
 *
 * Bridges authenticated Peer WebSocket upgrades to loopback-only TCP sockets (`127.0.0.1` or `::1`)
 * while blocking CodexHost's own service and internal runtime ports, enforcing per-Peer concurrency
 * caps, handshake/idle timeouts, half-close propagation, and bidirectional backpressure.
 */
import { readdirSync, readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { connect as netConnect, type Socket } from "node:net";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import type { AccessAuth } from "./auth.ts";

export const PEER_PORT_FORWARD_PATH = "/api/peer/v1/port-forward";

const ALLOWED_LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
const FALLBACK_CONNECT_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "EADDRNOTAVAIL",
  "EAFNOSUPPORT",
  "ENETUNREACH",
  "EHOSTUNREACH",
]);
const EOF_FRAME = JSON.stringify({ type: "eof" });

const DEFAULT_MAX_CONCURRENT_PER_PEER = 32;
const DEFAULT_MAX_CONCURRENT_TOTAL = 128;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_HIGH_WATER_MARK_BYTES = 512 * 1024;
const DEFAULT_LOW_WATER_MARK_BYTES = 128 * 1024;
const MAX_PRECONNECT_BUFFER_BYTES = 64 * 1024;
const MAX_WS_PAYLOAD_BYTES = 4 * 1024 * 1024;

export interface PeerPortForwardServerOptions {
  /** Returns ports owned by CodexHost itself that must never be forwarded into. */
  readonly getBlockedPorts?: () => Iterable<number>;
  readonly maxConcurrentPerPeer?: number;
  readonly maxConcurrentTotal?: number;
  readonly connectTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly highWaterMarkBytes?: number;
  readonly lowWaterMarkBytes?: number;
}

type AllowedLoopbackHost = "127.0.0.1" | "::1" | "localhost";

interface ParsedForwardTarget {
  readonly host: AllowedLoopbackHost;
  readonly port: number;
}

function resolveLoopbackCandidates(host: AllowedLoopbackHost): readonly ("127.0.0.1" | "::1")[] {
  if (host === "localhost") return ["127.0.0.1", "::1"];
  return [host];
}

function rejectUpgrade(socket: Duplex, status: number, reason: string): void {
  if (!socket.destroyed) {
    socket.end(`HTTP/1.1 ${String(status)} ${reason}\r\nConnection: close\r\n\r\n`);
  }
}

function parseForwardTarget(
  rawUrl: string | undefined,
): { ok: true; target: ParsedForwardTarget } | { ok: false; status: number; reason: string } {
  let url: URL;
  try {
    url = new URL(rawUrl ?? "/", "http://local");
  } catch {
    return { ok: false, status: 400, reason: "Bad Request" };
  }
  const host = url.searchParams.get("host");
  const portText = url.searchParams.get("port");
  if (host === null || host === "" || portText === null || !/^\d+$/u.test(portText)) {
    return { ok: false, status: 400, reason: "Bad Request" };
  }
  if (!ALLOWED_LOOPBACK_HOSTS.has(host)) {
    return { ok: false, status: 403, reason: "Forbidden" };
  }
  const port = Number.parseInt(portText, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, status: 400, reason: "Bad Request" };
  }
  return { ok: true, target: { host: host as AllowedLoopbackHost, port } };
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

export interface CodexHostInternalPortsOptions {
  readonly dataDirectory?: string;
  /** Explicit Host Runtime control directory (defaults to `<dataDirectory>/client-hosts`). */
  readonly controlDirectory?: string;
  readonly extraPorts?: () => Iterable<number>;
  readonly cacheTtlMs?: number;
}

function readDescriptorPorts(directory: string, pattern: RegExp): number[] {
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    return [];
  }
  const ports: number[] = [];
  for (const name of names) {
    if (!pattern.test(name)) continue;
    try {
      const raw = JSON.parse(readFileSync(join(directory, name), "utf8")) as {
        port?: unknown;
        endpoint?: unknown;
        url?: unknown;
      };
      if (
        typeof raw.port === "number" &&
        Number.isInteger(raw.port) &&
        raw.port >= 1 &&
        raw.port <= 65535
      ) {
        ports.push(raw.port);
      } else {
        const endpointText =
          typeof raw.endpoint === "string"
            ? raw.endpoint
            : typeof raw.url === "string"
              ? raw.url
              : undefined;
        if (endpointText !== undefined) {
          const parsed = URL.parse(endpointText);
          const port = parsed?.port ? Number.parseInt(parsed.port, 10) : 0;
          if (Number.isInteger(port) && port >= 1 && port <= 65535) ports.push(port);
        }
      }
    } catch {
      /* Ignore unreadable or stale descriptor files. */
    }
  }
  return ports;
}

/**
 * Create a cached collector of CodexHost-owned loopback ports (Web server, Host Runtime client
 * channels, peer delegation bridges, SSH tunnels, and local port-forward listeners).
 */
export function createCodexHostInternalPortsCollector(
  options: CodexHostInternalPortsOptions,
): () => Set<number> {
  const ttlMs = options.cacheTtlMs ?? 2_000;
  let cachedAt = 0;
  let cachedDiskPorts: number[] = [];
  return () => {
    const ports = new Set<number>();
    if (options.extraPorts) {
      for (const port of options.extraPorts()) {
        if (Number.isInteger(port) && port >= 1 && port <= 65535) ports.add(port);
      }
    }
    if (options.dataDirectory !== undefined || options.controlDirectory !== undefined) {
      const now = Date.now();
      if (now - cachedAt >= ttlMs) {
        cachedAt = now;
        const clientHostsDir =
          options.controlDirectory ??
          (options.dataDirectory !== undefined
            ? join(options.dataDirectory, "client-hosts")
            : undefined);
        cachedDiskPorts = [
          ...(clientHostsDir !== undefined
            ? readDescriptorPorts(clientHostsDir, /^host-\d+(?:-[0-9a-f-]+)?\.json$/u)
            : []),
          ...(options.dataDirectory !== undefined
            ? [
                ...readDescriptorPorts(
                  join(options.dataDirectory, "peer-delegation-bridges"),
                  /^bridge-.*\.json$/u,
                ),
                ...readDescriptorPorts(
                  join(options.dataDirectory, "sidebar-browser-bridges"),
                  /^bridge-.*\.json$/u,
                ),
              ]
            : []),
        ];
      }
      for (const port of cachedDiskPorts) ports.add(port);
    }
    return ports;
  };
}

export class PeerPortForwardServer {
  private readonly wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_WS_PAYLOAD_BYTES,
  });
  private readonly activeByCredential = new Map<string, number>();
  private readonly activeCleanups = new Set<() => void>();
  private readonly maxConcurrentPerPeer: number;
  private readonly maxConcurrentTotal: number;
  private readonly connectTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly highWaterMarkBytes: number;
  private readonly lowWaterMarkBytes: number;
  private activeTotal = 0;
  private closed = false;

  constructor(private readonly options: PeerPortForwardServerOptions = {}) {
    this.maxConcurrentPerPeer = options.maxConcurrentPerPeer ?? DEFAULT_MAX_CONCURRENT_PER_PEER;
    this.maxConcurrentTotal = options.maxConcurrentTotal ?? DEFAULT_MAX_CONCURRENT_TOTAL;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.highWaterMarkBytes = options.highWaterMarkBytes ?? DEFAULT_HIGH_WATER_MARK_BYTES;
    this.lowWaterMarkBytes = Math.min(
      options.lowWaterMarkBytes ?? DEFAULT_LOW_WATER_MARK_BYTES,
      this.highWaterMarkBytes,
    );
  }

  private isBlockedPort(port: number): boolean {
    const blocked = this.options.getBlockedPorts?.();
    if (!blocked) return false;
    for (const candidate of blocked) {
      if (candidate === port) return true;
    }
    return false;
  }

  private acquireSlot(credential: string): (() => void) | undefined {
    const peerCount = this.activeByCredential.get(credential) ?? 0;
    if (this.activeTotal >= this.maxConcurrentTotal || peerCount >= this.maxConcurrentPerPeer) {
      return undefined;
    }
    this.activeTotal += 1;
    this.activeByCredential.set(credential, peerCount + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeTotal = Math.max(0, this.activeTotal - 1);
      const next = (this.activeByCredential.get(credential) ?? 1) - 1;
      if (next <= 0) this.activeByCredential.delete(credential);
      else this.activeByCredential.set(credential, next);
    };
  }

  /**
   * Authenticate, validate target host/port and concurrency caps, then bridge one WS upgrade to a
   * remote loopback TCP socket. Caller must already have verified `trust.sameOrigin(request)`.
   */
  upgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    auth: AccessAuth | undefined,
  ): void {
    if (this.closed) {
      rejectUpgrade(socket, 503, "Service Unavailable");
      return;
    }
    if (auth === undefined) {
      rejectUpgrade(socket, 401, "Unauthorized");
      return;
    }
    const credential = auth.admitUpgrade(request, socket, true, true);
    if (credential === undefined) return;

    const parsed = parseForwardTarget(request.url);
    if (!parsed.ok) {
      rejectUpgrade(socket, parsed.status, parsed.reason);
      return;
    }
    const { host, port } = parsed.target;
    if (this.isBlockedPort(port)) {
      rejectUpgrade(socket, 403, "Forbidden");
      return;
    }

    const releaseSlot = this.acquireSlot(credential);
    if (releaseSlot === undefined) {
      rejectUpgrade(socket, 429, "Too Many Requests");
      return;
    }
    // Release the slot even if `handleUpgrade` rejects a malformed WS handshake (e.g. 400)
    // without invoking its callback; `releaseSlot` is idempotent.
    socket.once("close", releaseSlot);

    try {
      this.wss.handleUpgrade(request, socket, head, (ws) => {
        if (this.closed) {
          releaseSlot();
          ws.close(1001, "Server shutting down");
          return;
        }
        this.bridge(ws, host, port, releaseSlot);
      });
    } catch {
      releaseSlot();
      rejectUpgrade(socket, 400, "Bad Request");
    }
  }

  private bridge(
    ws: WebSocket,
    host: AllowedLoopbackHost,
    port: number,
    releaseSlot: () => void,
  ): void {
    const candidates = resolveLoopbackCandidates(host);
    let tcp: Socket | undefined;
    let connected = false;
    let cleanedUp = false;
    let wsEnded = false;
    let tcpEnded = false;
    let tcpPaused = false;
    let wsPaused = false;
    const preconnectQueue: Buffer[] = [];
    let preconnectBytes = 0;

    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;

    const clearTimers = (): void => {
      if (connectTimer !== undefined) {
        clearTimeout(connectTimer);
        connectTimer = undefined;
      }
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
    };

    const cleanup = (wsCode?: number, wsReason?: string): void => {
      if (cleanedUp) return;
      cleanedUp = true;
      clearTimers();
      this.activeCleanups.delete(forceClose);
      releaseSlot();
      preconnectQueue.length = 0;
      if (tcp && !tcp.destroyed) tcp.destroy();
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        if (wsCode !== undefined) ws.close(wsCode, wsReason);
        else ws.terminate();
      }
    };

    const forceClose = (): void => {
      cleanup(1001, "Server shutting down");
    };
    this.activeCleanups.add(forceClose);

    const resetIdleTimer = (): void => {
      if (cleanedUp) return;
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        cleanup(1000, "Idle timeout");
      }, this.idleTimeoutMs);
      idleTimer.unref();
    };

    connectTimer = setTimeout(() => {
      cleanup(1011, "Connect timeout");
    }, this.connectTimeoutMs);
    connectTimer.unref();

    const maybeFinishCleanClose = (): void => {
      if (wsEnded && tcpEnded && !cleanedUp) {
        if (tcp && !tcp.destroyed && !tcp.writableFinished) {
          return;
        }
        cleanup(1000, "EOF");
      }
    };

    const writeToTcp = (socket: Socket, chunk: Buffer): void => {
      if (cleanedUp || socket.destroyed || socket.writableEnded) return;
      if (!socket.write(chunk) && !wsPaused) {
        wsPaused = true;
        ws.pause();
        socket.once("drain", () => {
          wsPaused = false;
          if (!cleanedUp) ws.resume();
        });
      }
    };

    const attachConnectedTcp = (socket: Socket): void => {
      if (cleanedUp) {
        socket.destroy();
        return;
      }
      tcp = socket;
      connected = true;
      if (connectTimer !== undefined) {
        clearTimeout(connectTimer);
        connectTimer = undefined;
      }
      resetIdleTimer();

      socket.on("data", (chunk: Buffer) => {
        if (cleanedUp || ws.readyState !== WebSocket.OPEN) return;
        resetIdleTimer();
        ws.send(chunk, { binary: true }, (error) => {
          if (error) {
            cleanup(1011, "Write failed");
            return;
          }
          if (tcpPaused && !cleanedUp && ws.bufferedAmount <= this.lowWaterMarkBytes) {
            tcpPaused = false;
            socket.resume();
          }
        });
        if (!tcpPaused && ws.bufferedAmount > this.highWaterMarkBytes) {
          tcpPaused = true;
          socket.pause();
        }
      });

      socket.on("end", () => {
        if (cleanedUp) return;
        tcpEnded = true;
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(EOF_FRAME, { binary: false }, () => {
            maybeFinishCleanClose();
          });
        } else {
          maybeFinishCleanClose();
        }
      });

      socket.on("finish", () => {
        maybeFinishCleanClose();
      });

      socket.on("error", () => {
        cleanup(1011, "Target connection failed");
      });

      socket.on("close", () => {
        if (!cleanedUp) cleanup(1000);
      });

      for (const buffered of preconnectQueue) {
        writeToTcp(socket, buffered);
      }
      preconnectQueue.length = 0;
      preconnectBytes = 0;
      if (wsPaused && !socket.writableNeedDrain) {
        wsPaused = false;
        ws.resume();
      }
      if (wsEnded && !socket.writableEnded) {
        socket.end();
      }
    };

    const attemptConnect = (index: number): void => {
      if (cleanedUp) return;
      const address = candidates[index];
      if (address === undefined) {
        cleanup(1011, "Target connection failed");
        return;
      }
      const socket: Socket = netConnect({ host: address, port, allowHalfOpen: true });
      tcp = socket;

      const onDialError = (error: NodeJS.ErrnoException): void => {
        if (cleanedUp) {
          socket.destroy();
          return;
        }
        const canFallback =
          index + 1 < candidates.length &&
          error.code !== undefined &&
          FALLBACK_CONNECT_ERROR_CODES.has(error.code);
        socket.destroy();
        if (canFallback) {
          attemptConnect(index + 1);
          return;
        }
        cleanup(1011, "Target connection failed");
      };

      socket.once("error", onDialError);
      socket.once("connect", () => {
        socket.off("error", onDialError);
        attachConnectedTcp(socket);
      });
    };

    attemptConnect(0);

    ws.on("message", (data: WebSocket.RawData, isBinary: boolean) => {
      if (cleanedUp) return;
      if (connected) resetIdleTimer();
      if (!isBinary) {
        if (!isEofControlMessage(data)) {
          cleanup(1003, "Invalid control frame");
          return;
        }
        wsEnded = true;
        if (connected && tcp && !tcp.writableEnded) tcp.end();
        maybeFinishCleanClose();
        return;
      }
      if (wsEnded) return;
      const chunk = rawDataToBuffer(data);
      if (chunk.byteLength === 0) return;
      if (!connected || !tcp) {
        preconnectQueue.push(chunk);
        preconnectBytes += chunk.byteLength;
        if (preconnectBytes > MAX_PRECONNECT_BUFFER_BYTES && !wsPaused) {
          wsPaused = true;
          ws.pause();
        }
        return;
      }
      writeToTcp(tcp, chunk);
    });

    ws.on("pong", () => {
      if (connected) resetIdleTimer();
    });

    ws.on("error", () => {
      cleanup();
    });

    ws.on("close", () => {
      cleanup();
    });
  }

  close(): void {
    this.closed = true;
    for (const stop of [...this.activeCleanups]) {
      stop();
    }
    this.activeCleanups.clear();
    this.wss.close();
  }
}
