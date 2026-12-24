/**
 * In-memory tracker of live authenticated remote access routes.
 *
 * Only coarse route kinds (`relay`, `self-hosted-relay`, `lan`, `tailscale-https`,
 * `tailscale-funnel`, `tailscale`, `public`) are counted—never IP addresses, hostnames,
 * credentials, or unused configuration.
 */
import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";
import type { WebAccessRouteKind, WebRelayKind } from "@codexhost/shared-contracts";
import { isLocalNetworkAddress } from "./network-urls.ts";
import { isLocalConnection, type RequestTrust } from "./request-trust.ts";

function normalizedAddress(address: string | undefined): string {
  const value = (address ?? "").trim().toLowerCase();
  return value.startsWith("::ffff:") ? value.slice("::ffff:".length) : value;
}

function isLoopbackAddress(address: string): boolean {
  return address === "::1" || (isIP(address) === 4 && address.startsWith("127."));
}

function isTailscaleIp(address: string): boolean {
  const clean = normalizedAddress(address).split("%")[0] ?? "";
  const family = isIP(clean);
  if (family === 4) {
    const [first, second] = clean.split(".").map(Number);
    return first === 100 && second !== undefined && second >= 64 && second <= 127;
  }
  if (family === 6) {
    try {
      return new URL(`http://[${clean}]`).hostname.startsWith("[fd7a:115c:a1e0:");
    } catch {
      return false;
    }
  }
  return false;
}

function lastHeaderValue(value: string | string[] | undefined): string | undefined {
  const text = Array.isArray(value) ? value.join(",") : value;
  const last = text?.split(",").at(-1)?.trim();
  return last === undefined || last === "" ? undefined : last;
}

/**
 * Classifies an authenticated incoming Web connection into its Connect Devices route kind.
 * Returns `null` for direct local loopback access from this computer.
 */
export function classifyRemoteAccessRoute(
  request: IncomingMessage,
  trust: RequestTrust,
  activeRelayKind: WebRelayKind,
): WebAccessRouteKind | null {
  if (isLocalConnection(request)) return null;
  if (trust.isRelay(request)) {
    return activeRelayKind === "self-hosted" ? "self-hosted-relay" : "relay";
  }
  if (trust.isExplicitTrustedProxy(request)) {
    return "public";
  }
  const peer = normalizedAddress(request.socket.remoteAddress);
  if (trust.trustLoopback && isLoopbackAddress(peer)) {
    const forwardedClient = lastHeaderValue(request.headers["x-forwarded-for"]);
    if (forwardedClient && isTailscaleIp(forwardedClient)) {
      return "tailscale-https";
    }
    return "tailscale-funnel";
  }
  if (isTailscaleIp(peer)) {
    const local = normalizedAddress(request.socket.localAddress);
    if (peer.includes(":") || local === "" || trust.tailscaleAddresses.has(local)) {
      return "tailscale";
    }
  }
  if (peer !== "" && !isLocalNetworkAddress(peer)) {
    return "public";
  }
  return "lan";
}

export interface CloseableConnection {
  once(event: "close", listener: () => void): unknown;
}

export class ActiveAccessRoutes {
  private readonly counts = new Map<WebAccessRouteKind, number>();

  track(route: WebAccessRouteKind, connection: CloseableConnection): () => void {
    this.counts.set(route, (this.counts.get(route) ?? 0) + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const next = (this.counts.get(route) ?? 1) - 1;
      if (next <= 0) this.counts.delete(route);
      else this.counts.set(route, next);
    };
    connection.once("close", release);
    return release;
  }

  activeRoutes(): WebAccessRouteKind[] {
    return [...this.counts.keys()].sort();
  }
}
