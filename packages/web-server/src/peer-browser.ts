import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { z } from "zod";
import {
  sidebarBrowserBridgeRequestSchema,
  sidebarBrowserBridgeResponseSchema,
  type SidebarBrowserBridgeRequest,
  type SidebarBrowserBridgeResponse,
} from "@codexhost/shared-contracts";
import type { AccessAuth } from "./auth.ts";
import type { PeerPortForwardEndpoint } from "./peer-port-forward-client.ts";
import { resolvePeerWebSocketDial } from "./peer-outbound-proxy.ts";
import {
  subscribeSidebarBrowserTurnSettlement,
  type SidebarBrowserRealtimeSource,
  type SidebarBrowserStack,
} from "./sidebar-browser-bridge.ts";
import { executePeerBrowserCommand } from "./peer-browser-command.ts";

export const PEER_BROWSER_PATH = "/api/peer/v1/sidebar-browser";
const MAX_MESSAGE = 16 * 1024 * 1024;
const MAX_PENDING = 32;
const frameId = z.uuid();
const call = z.strictObject({ id: frameId, request: sidebarBrowserBridgeRequestSchema.optional() });
const reply = z.strictObject({ id: frameId, response: sidebarBrowserBridgeResponseSchema });
const unavailable: SidebarBrowserBridgeResponse = {
  ok: false,
  error: {
    code: "SIDEBAR_BROWSER_UNAVAILABLE",
    message: "A single connected browser Hub is required.",
  },
};
const notDispatchedUnavailable: SidebarBrowserBridgeResponse = {
  ok: false,
  error: {
    code: "SIDEBAR_BROWSER_UNAVAILABLE",
    message: "A single connected browser Hub is required.",
    details: { notDispatched: true },
  },
};

function monitorSocket(ws: WebSocket): void {
  let alive = true;
  const heartbeat = setInterval(() => {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (!alive) return ws.terminate();
    alive = false;
    ws.ping();
  }, 20_000);
  heartbeat.unref();
  ws.on("pong", () => {
    alive = true;
  });
  ws.on("error", () => ws.terminate());
  ws.once("close", () => clearInterval(heartbeat));
}

/** Peer side. A command belongs to exactly one live socket and is never replayed. */
export class PeerBrowserServer {
  private readonly sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE });
  private readonly pending = new Map<
    string,
    { socket: WebSocket; finish(response: SidebarBrowserBridgeResponse): void }
  >();

  upgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    auth: AccessAuth | undefined,
  ): void {
    if (!auth) {
      socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
      return;
    }
    if (auth.admitUpgrade(request, socket, true, true) === undefined) return;
    this.sockets.handleUpgrade(request, socket, head, (ws) => {
      monitorSocket(ws);
      ws.on("message", (data) => {
        try {
          const { id, response } = reply.parse(JSON.parse(data.toString()));
          const entry = this.pending.get(id);
          if (entry?.socket === ws) entry.finish(response);
        } catch {
          ws.terminate();
        }
      });
      ws.once("close", () => {
        for (const entry of this.pending.values())
          if (entry.socket === ws) entry.finish(unavailable);
      });
    });
  }

  forward(
    request: SidebarBrowserBridgeRequest,
    signal: AbortSignal,
  ): Promise<SidebarBrowserBridgeResponse> {
    const [socket, other] = [...this.sockets.clients].filter(
      (ws) => ws.readyState === WebSocket.OPEN,
    );
    if (!socket || other) return Promise.resolve(notDispatchedUnavailable);
    if (signal.aborted || this.pending.size >= MAX_PENDING || socket.bufferedAmount > MAX_MESSAGE)
      return Promise.resolve(unavailable);
    const id = randomUUID();
    return new Promise((resolve) => {
      const finish = (response: SidebarBrowserBridgeResponse) => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        resolve(response);
      };
      const cancel = () => {
        finish(unavailable);
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ id }));
      };
      const timer = setTimeout(cancel, 135_000);
      this.pending.set(id, { socket, finish });
      signal.addEventListener("abort", cancel, { once: true });
      socket.send(JSON.stringify({ id, request }), (error) => {
        if (error) finish(unavailable);
      });
    });
  }

  close(): void {
    for (const socket of this.sockets.clients) socket.terminate();
    this.sockets.close();
  }
}

/** Hub side. The paired client, never a wire field, determines the execution scope. */
function serveBrowserHub(
  socket: WebSocket,
  peer: PeerPortForwardEndpoint,
  stack: SidebarBrowserStack,
): void {
  const running = new Map<string, AbortController>();
  socket.once("close", () => {
    for (const controller of running.values()) controller.abort();
    running.clear();
  });
  socket.on("message", (data) => {
    try {
      const { id, request } = call.parse(JSON.parse(data.toString()));
      if (!request) {
        running.get(id)?.abort();
        return;
      }
      if (running.has(id) || running.size >= MAX_PENDING || peer.state !== "connected") {
        socket.terminate();
        return;
      }
      const controller = new AbortController();
      running.set(id, controller);
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(135_000)]);
      void executePeerBrowserCommand(stack, peer.hostId, request, signal)
        .catch(() => unavailable)
        .then((response) => {
          if (controller.signal.aborted || socket.readyState !== WebSocket.OPEN) return;
          const body = JSON.stringify({ id, response });
          if (socket.bufferedAmount > MAX_MESSAGE) socket.terminate();
          else
            socket.send(
              Buffer.byteLength(body) <= MAX_MESSAGE
                ? body
                : JSON.stringify({ id, response: unavailable }),
            );
        })
        .finally(() => running.delete(id));
    } catch {
      socket.terminate();
    }
  });
}

/** Peer subscriptions may arrive during manager construction, before the Web stack is ready. */
export class PeerBrowserLinks {
  private readonly peers = new Map<string, () => void>();
  private stack?: SidebarBrowserStack;
  constructor(private readonly client: (hostId: string) => PeerPortForwardEndpoint | undefined) {}
  start(stack: SidebarBrowserStack): void {
    this.stack = stack;
    for (const attach of this.peers.values()) attach();
  }
  watch(hostId: string, realtime: SidebarBrowserRealtimeSource): () => void {
    let stop: (() => void) | undefined;
    const attach = () => {
      const peer = this.client(hostId);
      const stack = this.stack;
      if (!stack || !peer || stop) return;
      const settle = subscribeSidebarBrowserTurnSettlement(realtime, stack.browser, hostId);
      let life: AbortController | undefined;
      const unsubscribe = realtime.subscribe((event) => {
        if (event.type !== "connection") return;
        life?.abort();
        if (!event.online || peer.manifest?.capabilities?.sidebarBrowser !== 1) return;
        life = new AbortController();
        void connect(peer, stack, life.signal);
      });
      stop = () => {
        life?.abort();
        unsubscribe();
        settle();
      };
    };
    this.peers.set(hostId, attach);
    if (this.stack) attach();
    return () => {
      this.peers.delete(hostId);
      stop?.();
    };
  }
}

async function connect(
  peer: PeerPortForwardEndpoint,
  stack: SidebarBrowserStack,
  signal: AbortSignal,
): Promise<void> {
  let cleanup: (() => void) | undefined;
  const retry = () => {
    const fn = cleanup;
    cleanup = undefined;
    fn?.();
    if (signal.aborted) return;
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancel);
      void connect(peer, stack, signal);
    }, 5000);
    const cancel = () => clearTimeout(timer);
    signal.addEventListener("abort", cancel, { once: true });
  };
  try {
    const dial = await resolvePeerWebSocketDial(new URL(PEER_BROWSER_PATH, peer.httpOrigin()), {
      ...peer.outboundFetchOptions(),
      signal,
    });
    cleanup = dial.cleanup;
    if (signal.aborted) {
      cleanup();
      return;
    }
    const ws = new WebSocket(dial.url, {
      agent: dial.agent,
      ...(dial.lookup ? { lookup: dial.lookup } : {}),
      ...(dial.servername ? { servername: dial.servername } : {}),
      headers: { authorization: `Bearer ${peer.record.token}` },
      maxPayload: 2 * 1024 * 1024 + 1024,
      handshakeTimeout: 10000,
      followRedirects: false,
    });
    const abort = () => ws.terminate();
    monitorSocket(ws);
    signal.addEventListener("abort", abort, { once: true });
    ws.once("close", () => {
      signal.removeEventListener("abort", abort);
      retry();
    });
    serveBrowserHub(ws, peer, stack);
  } catch {
    retry();
  }
}
