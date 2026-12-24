/** Only coarse route kinds are retained, never addresses, headers or credentials. */
import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";
import type {
  WebAccessRouteKind,
  WebNetworkAccessUrl,
  WebRelayKind,
  WebTailscaleState,
} from "@codexhost/shared-contracts";
import { isLocalNetworkAddress, isSharedAddressSpace } from "./network-urls.ts";
import {
  isLocalConnection,
  isLoopbackAddress,
  normalizedAddress,
  type RequestTrust,
} from "./request-trust.ts";

interface AccessEndpoints {
  publicUrl?: string | undefined;
  tailscale?: WebTailscaleState | undefined;
  directUrls?: () => readonly WebNetworkAccessUrl[];
}

function isTailscaleIp(address: string): boolean {
  return isSharedAddressSpace(address) || normalizedAddress(address).startsWith("fd7a:115c:a1e0:");
}

function matchesHost(host: string | undefined, url: string | undefined): boolean {
  if (!host || !url || !URL.canParse(url)) return false;
  const target = new URL(url);
  const defaultPort = target.protocol === "https:" ? "443" : "80";
  return host === target.host || (!target.port && host === `${target.host}:${defaultPort}`);
}

/** Attribute only accepted connections. An ambiguous proxy is not evidence for either card. */
export function classifyRemoteAccessRoute(
  request: IncomingMessage,
  trust: RequestTrust,
  activeRelayKind: WebRelayKind,
  endpoints: AccessEndpoints = {},
): WebAccessRouteKind | null {
  if (isLocalConnection(request)) return null;
  if (trust.isRelay(request)) {
    return activeRelayKind === "self-hosted" ? "self-hosted-relay" : "relay";
  }
  const peer = normalizedAddress(request.socket.remoteAddress);
  if (!peer) return null;
  const loopback = isLoopbackAddress(peer);
  const proxy = trust.isExplicitTrustedProxy(request);
  if (loopback || proxy) {
    const host = trust.requestHost(request)?.toLowerCase();
    const viaPublic = proxy && matchesHost(host, endpoints.publicUrl);
    const { tailscale } = endpoints;
    const viaTailscale =
      loopback &&
      trust.trustLoopback &&
      tailscale?.status === "serving" &&
      matchesHost(host, tailscale.url);
    if (!viaTailscale) return viaPublic ? "public" : null;
    if (viaPublic) return null;
    if (!tailscale.funnel) return "tailscale-https";
    // Serve and Funnel share a hostname. Without a forwarded address we only see the proxy.
    const client = normalizedAddress(trust.clientAddress(request));
    if (isIP(client) === 0 || isLoopbackAddress(client)) return null;
    return isTailscaleIp(client) ? "tailscale-https" : "tailscale-funnel";
  }

  const local = normalizedAddress(request.socket.localAddress);
  if (isTailscaleIp(peer) && trust.tailscaleAddresses.has(local)) return "tailscale";
  if (!isLocalNetworkAddress(peer)) return "public";
  // Use the listener's own advertised interface kind, including its explicit-bind rules.
  const url = `http://${local}:${String(request.socket.localPort)}/`;
  try {
    return endpoints.directUrls?.().find((entry) => entry.url === url)?.kind ?? "lan";
  } catch {
    // An OS interface lookup failure must not interrupt an authenticated WebSocket.
    return null;
  }
}

export interface CloseableConnection {
  once(event: "close", listener: () => void): unknown;
}

export class ActiveAccessRoutes {
  private readonly counts = new Map<WebAccessRouteKind, number>();

  track(route: WebAccessRouteKind, connection: CloseableConnection): void {
    this.counts.set(route, (this.counts.get(route) ?? 0) + 1);
    connection.once("close", () => {
      const next = (this.counts.get(route) ?? 1) - 1;
      if (next <= 0) this.counts.delete(route);
      else this.counts.set(route, next);
    });
  }

  activeRoutes(): WebAccessRouteKind[] {
    return [...this.counts.keys()].sort();
  }
}
