/**
 * Authenticated Peer sidebar browser streaming endpoint exposed at
 * `WS /api/peer/v1/sidebar-browser`.
 *
 * Enforces Bearer-only authentication, single-hop isolation (rejects nested `session` routing),
 * credential-scoped tab keys (preventing cross-credential or local-tab hijacking), per-Peer and
 * global concurrency caps, and ping/pong liveness checks before delegating to local `SidebarBrowser`.
 */
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import {
  SIDEBAR_BROWSER_SESSION_PARAM,
  SIDEBAR_BROWSER_TAB_PARAM,
  isSidebarBrowserTabKey,
} from "@codexhost/shared-contracts/sidebar-browser";
import type { AccessAuth } from "./auth.ts";

export const PEER_SIDEBAR_BROWSER_PATH = "/api/peer/v1/sidebar-browser";

const DEFAULT_MAX_CONCURRENT_PER_PEER = 8;
const DEFAULT_MAX_CONCURRENT_TOTAL = 24;
const DEFAULT_PING_INTERVAL_MS = 20_000;
const MAX_WS_PAYLOAD_BYTES = 128 * 1024;

export interface PeerSidebarBrowserTarget {
  attachPeerTabSocket(ws: WebSocket, key: string): boolean;
}

export interface PeerSidebarBrowserServerOptions {
  readonly sidebarBrowser: PeerSidebarBrowserTarget;
  readonly maxConcurrentPerPeer?: number;
  readonly maxConcurrentTotal?: number;
  readonly pingIntervalMs?: number;
}

/** True when remote sidebar browser streaming may be advertised and served on this Peer. */
export function isPeerSidebarBrowserEnabled(hasAuth: boolean): boolean {
  return hasAuth && process.env.CODEXHOST_DISABLE_PEER_SIDEBAR_BROWSER !== "1";
}

/**
 * Derive a deterministic, credential-scoped tab key so each authenticated Hub reattaches to its
 * own remote tabs without ever colliding with this Peer's local user tabs or another Hub's tabs.
 */
export function scopePeerSidebarBrowserTabKey(credential: string, rawTabKey: string): string {
  const digest = createHash("sha256")
    .update("codexhost-peer-sidebar-browser-v1\0")
    .update(credential)
    .update("\0")
    .update(rawTabKey)
    .digest("hex")
    .slice(0, 32);
  return `peer-${digest}`;
}

function rejectUpgrade(socket: Duplex, status: number, reason: string): void {
  if (!socket.destroyed) {
    socket.end(`HTTP/1.1 ${String(status)} ${reason}\r\nConnection: close\r\n\r\n`);
  }
}

export class PeerSidebarBrowserServer {
  private readonly wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_WS_PAYLOAD_BYTES,
  });
  private readonly alive = new WeakSet<WebSocket>();
  private readonly activeByCredential = new Map<string, number>();
  private readonly maxConcurrentPerPeer: number;
  private readonly maxConcurrentTotal: number;
  private readonly sweeper: ReturnType<typeof setInterval>;
  private activeTotal = 0;
  private closed = false;

  constructor(private readonly options: PeerSidebarBrowserServerOptions) {
    this.maxConcurrentPerPeer = options.maxConcurrentPerPeer ?? DEFAULT_MAX_CONCURRENT_PER_PEER;
    this.maxConcurrentTotal = options.maxConcurrentTotal ?? DEFAULT_MAX_CONCURRENT_TOTAL;
    const pingIntervalMs = options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;
    this.sweeper = setInterval(
      () => {
        this.sweep();
      },
      Math.max(250, pingIntervalMs),
    );
    this.sweeper.unref();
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
   * Authenticate via Bearer token, enforce single-hop & concurrency bounds, and attach the
   * WebSocket to a credential-scoped tab in the local `SidebarBrowser`.
   * Caller must already have enforced `trust.admitsPeer(request)` and `trust.sameOrigin(request)`.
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
    if (!isPeerSidebarBrowserEnabled(true)) {
      rejectUpgrade(socket, 503, "Service Unavailable");
      return;
    }
    const credential = auth.admitUpgrade(request, socket, true, true);
    if (credential === undefined) return;

    let url: URL;
    try {
      url = new URL(request.url ?? "/", "http://local");
    } catch {
      rejectUpgrade(socket, 400, "Bad Request");
      return;
    }
    // Single-hop enforcement: peer sidebar browser endpoint never forwards to another host.
    if (url.searchParams.has(SIDEBAR_BROWSER_SESSION_PARAM)) {
      rejectUpgrade(socket, 400, "Bad Request");
      return;
    }
    const allTabs = url.searchParams.getAll(SIDEBAR_BROWSER_TAB_PARAM);
    if (allTabs.length !== 1 || !isSidebarBrowserTabKey(allTabs[0] ?? null)) {
      rejectUpgrade(socket, 400, "Bad Request");
      return;
    }
    const tabKey = allTabs[0] as string;

    const releaseSlot = this.acquireSlot(credential);
    if (releaseSlot === undefined) {
      rejectUpgrade(socket, 429, "Too Many Requests");
      return;
    }
    // Release even if handleUpgrade rejects a malformed WS handshake without firing callback.
    socket.once("close", releaseSlot);

    try {
      this.wss.handleUpgrade(request, socket, head, (ws) => {
        ws.on("error", releaseSlot);
        if (this.closed) {
          releaseSlot();
          ws.close(1001, "Server shutting down");
          return;
        }
        this.alive.add(ws);
        ws.on("pong", () => this.alive.add(ws));
        ws.once("close", releaseSlot);
        const scopedKey = scopePeerSidebarBrowserTabKey(credential, tabKey);
        this.options.sidebarBrowser.attachPeerTabSocket(ws, scopedKey);
      });
    } catch {
      releaseSlot();
      rejectUpgrade(socket, 400, "Bad Request");
    }
  }

  close(): void {
    this.closed = true;
    clearInterval(this.sweeper);
    for (const client of this.wss.clients) {
      try {
        client.close(1001, "Server shutting down");
      } catch {
        // Ignore teardown errors.
      }
    }
    this.wss.close();
  }

  private sweep(): void {
    for (const client of this.wss.clients) {
      if (!this.alive.has(client)) {
        client.terminate();
        continue;
      }
      this.alive.delete(client);
      client.ping();
    }
  }
}
