/**
 * What one HTTP request may claim about where it came from.
 *
 * `x-forwarded-*` is client-controlled unless the direct peer is a trusted proxy.
 * Local access is stricter: any sign of forwarding makes a request non-local, even from a trusted
 * proxy, because a tunnel ending on the loopback interface is not this computer.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { isIP, type Socket } from "node:net";
import type { IncomingMessage } from "node:http";
import { CHROME_EXTENSION_ID } from "@codexhost/shared-contracts/chrome-extension-browser";

import { isLocalNetworkAddress, isSharedAddressSpace } from "./network-urls.ts";

/**
 * Internal loopback header set by the in-process Relay v2 bridge on its local HTTP/WS requests.
 * Paired with a per-process 256-bit random token and accepted only on loopback sockets so
 * remote clients or other local processes cannot forge relay trust.
 */
export const RELAY_V2_BRIDGE_HEADER = "x-codexhost-relay-bridge";

const RELAY_V2_BRIDGE_SECRET = randomBytes(32).toString("base64url");
const RELAY_V2_BRIDGE_SECRET_BYTES = Buffer.from(RELAY_V2_BRIDGE_SECRET, "utf8");

export function relayV2BridgeHeaderValue(): string {
  return RELAY_V2_BRIDGE_SECRET;
}

/** Shown to a browser on the public internet that reached a server not opened to it. */
export const INTERNET_PEER_REFUSED = [
  "This codexhost Web accepts only devices on this computer's local network or Tailscale.",
  "For access over the internet, use the encrypted relay or Tailscale under Connect devices, or start Web with --public-url.",
  "",
  "此 codexhost Web 只接受本机所在局域网或 Tailscale 内的设备。",
  "需要通过互联网访问时，请在「连接设备」中使用加密中转或 Tailscale，或使用 --public-url 启动 Web。",
  "",
].join("\n");

/**
 * One spelling per address, so configured proxies match the peer addresses Node reports:
 * lowercase, IPv4-mapped IPv6 as plain IPv4, and other IPv6 in compressed (RFC 5952) form.
 */
export function normalizedAddress(address: string | undefined): string {
  const value = (address ?? "").trim().toLowerCase();
  const mapped = value.startsWith("::ffff:") ? value.slice("::ffff:".length) : undefined;
  if (mapped !== undefined && isIP(mapped) === 4) return mapped;
  if (isIP(value) !== 6) return value;
  try {
    return new URL(`http://[${value}]`).hostname.slice(1, -1);
  } catch {
    // A zone index (fe80::1%eth0) cannot appear in a URL host; keep the address as given.
    return value;
  }
}

export function isLoopbackAddress(address: string): boolean {
  return address === "::1" || (isIP(address) === 4 && address.startsWith("127."));
}

/** The rightmost value is the one the adjacent proxy wrote; earlier ones are the client's claim. */
function lastHeaderValue(value: string | string[] | undefined): string | undefined {
  const text = Array.isArray(value) ? value.join(",") : value;
  const last = text?.split(",").at(-1)?.trim();
  return last === undefined || last === "" ? undefined : last;
}

/** SSH forwards the Hub's loopback port, so this check alone never grants local privileges. */
export function isDirectLoopbackSocket(request: IncomingMessage): boolean {
  const address = normalizedAddress(request.socket.remoteAddress);
  if (!isLoopbackAddress(address)) return false;
  return !Object.keys(request.headers).some(
    (name) =>
      name === "forwarded" || name.startsWith("x-forwarded-") || name === RELAY_V2_BRIDGE_HEADER,
  );
}

/** Whether this request reached the server directly through its own local address and port. */
export function isLocalConnection(request: IncomingMessage): boolean {
  if (!isDirectLoopbackSocket(request)) return false;
  try {
    const { hostname, port } = new URL(`http://${request.headers.host ?? ""}`);
    return (
      (hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "localhost") &&
      Number(port || 80) === request.socket.localPort
    );
  } catch {
    return false;
  }
}

export class RequestTrust {
  private readonly proxies: ReadonlySet<string>;
  trustLoopback = false;
  /** This computer's own Tailscale addresses, as Tailscale last reported them. */
  tailscaleAddresses: ReadonlySet<string> = new Set();
  readonly relaySockets = new WeakMap<
    Socket,
    {
      address: string;
      origin: string;
      authenticated?: () => void;
    }
  >();

  /** Whether this request arrived through a Relay v1 TLS socket or the in-process Relay v2 bridge. */
  isRelay(request: IncomingMessage): boolean {
    return this.relaySockets.has(request.socket) || this.isRelayV2Bridge(request);
  }

  isRelayV2Bridge(request: IncomingMessage): boolean {
    if (this.relaySockets.has(request.socket)) return false;
    const address = normalizedAddress(request.socket.remoteAddress);
    if (!isLoopbackAddress(address)) return false;
    const token = request.headers[RELAY_V2_BRIDGE_HEADER];
    if (typeof token !== "string") return false;
    const candidate = Buffer.from(token, "utf8");
    return (
      candidate.length === RELAY_V2_BRIDGE_SECRET_BYTES.length &&
      timingSafeEqual(candidate, RELAY_V2_BRIDGE_SECRET_BYTES)
    );
  }

  /** Direct ICE is useful only when the existing connection goes through an intermediary. */
  offersSidebarDirect(request: IncomingMessage): boolean {
    if (isLocalConnection(request)) return false;
    const address = normalizedAddress(request.socket.remoteAddress);
    if (this.isRelay(request) || this.proxies.has(address)) return true;
    if (!isLoopbackAddress(address)) return false;
    const client = normalizedAddress(lastHeaderValue(request.headers["x-forwarded-for"]));
    const family = isIP(client);
    if (family === 4) {
      const [first, second] = client.split(".").map(Number);
      return first !== 100 || (second !== undefined && (second < 64 || second > 127));
    }
    // Canonicalize the Serve address without changing what the auth layer trusts.
    return (
      family !== 6 ||
      !new URL(`http://[${client.split("%")[0]}]`).hostname.startsWith("[fd7a:115c:a1e0:")
    );
  }

  /** Notify only the relay connection bound by the TLS bridge, never client-provided headers. */
  authenticated(request: IncomingMessage): void {
    try {
      this.relaySockets.get(request.socket)?.authenticated?.();
    } catch {
      // Authentication is authoritative; optional telemetry must not block access.
    }
  }

  /**
   * Whether a direct peer on the public internet may connect. Off unless a public URL is configured:
   * listening on every interface is meant for the local network, and its plain HTTP must not carry
   * the access token across the internet by accident.
   */
  private readonly internetPeers: boolean;

  /**
   * @param trustedProxies - comma-separated IP addresses of proxies allowed to set forwarding headers.
   * @param options.internetPeers - accept direct peers on the public internet (a public URL is configured).
   */
  constructor(trustedProxies: string | undefined, options: { internetPeers?: boolean } = {}) {
    this.internetPeers = options.internetPeers === true;
    const addresses = (trustedProxies ?? "")
      .split(",")
      .map((address) => address.trim())
      .filter((address) => address !== "");
    for (const address of addresses) {
      if (isIP(address) === 0) throw new Error(`--trusted-proxy: ${address} is not an IP address`);
    }
    this.proxies = new Set(addresses.map(normalizedAddress));
  }

  /**
   * Whether this connection may reach the server at all, before any authentication. Relay
   * connections, configured proxies and local or private networks always may; a direct peer on the
   * public internet only when a public URL is configured.
   */
  admitsPeer(request: IncomingMessage): boolean {
    if (this.internetPeers || this.isRelay(request)) return true;
    // An unknown peer address fails closed. Relay connections (Relay v1 sockets and the in-process
    // Relay v2 loopback bridge) are admitted above via isRelay().
    const address = normalizedAddress(request.socket.remoteAddress);
    if (this.proxies.has(address) || isLocalNetworkAddress(address)) return true;
    // 100.64.0.0/10 is shared with carrier-grade NAT: a peer there is a Tailscale peer only when it
    // reached one of this computer's own Tailscale addresses.
    return (
      isSharedAddressSpace(address) &&
      this.tailscaleAddresses.has(normalizedAddress(request.socket.localAddress))
    );
  }

  private fromTrustedProxy(request: IncomingMessage): boolean {
    const address = normalizedAddress(request.socket.remoteAddress);
    return this.proxies.has(address) || (this.trustLoopback && isLoopbackAddress(address));
  }

  /** Whether `socket` is a direct non-loopback client (not loopback, relay, or explicit trusted proxy). */
  isDirectRemoteSocket(socket: Socket): boolean {
    if (this.relaySockets.has(socket)) return false;
    const address = normalizedAddress(socket.remoteAddress);
    return !isLoopbackAddress(address) && !this.proxies.has(address);
  }

  /** Whether this request came directly from a configured `--trusted-proxy` IP (nginx/cloudflared/frp). */
  isExplicitTrustedProxy(request: IncomingMessage): boolean {
    return this.proxies.has(normalizedAddress(request.socket.remoteAddress));
  }

  /** The address failed sign-ins are counted against. */
  clientAddress(request: IncomingMessage): string {
    const relay = this.relaySockets.get(request.socket);
    if (relay !== undefined) return relay.address;
    const forwarded = this.fromTrustedProxy(request)
      ? lastHeaderValue(request.headers["x-forwarded-for"])
      : undefined;
    return forwarded ?? normalizedAddress(request.socket.remoteAddress);
  }

  /** Relay v2 records activity at the tunnel. Never report the loopback bridge as the user. */
  connectionIp(request: IncomingMessage): string | null {
    if (this.isRelayV2Bridge(request)) return null;
    const address = this.clientAddress(request);
    return isIP(address) ? address : null;
  }

  /** Whether the browser reached this server over HTTPS, as far as can be trusted. */
  secure(request: IncomingMessage): boolean {
    if (this.isRelay(request)) return true;
    return (
      this.fromTrustedProxy(request) &&
      lastHeaderValue(request.headers["x-forwarded-proto"]) === "https"
    );
  }

  /** Honor the adjacent proxy's external host only when the socket is trusted. */
  requestHost(request: IncomingMessage): string | undefined {
    const forwardedHost = this.fromTrustedProxy(request)
      ? lastHeaderValue(request.headers["x-forwarded-host"])
      : undefined;
    return forwardedHost ?? request.headers.host;
  }

  /**
   * Reject cross-origin browser requests (CSRF / cross-site WebSocket hijacking). Requests without
   * an Origin header (native clients, curl) are allowed; they still need an access token.
   */
  sameOrigin(request: IncomingMessage): boolean {
    const origin = request.headers.origin;
    if (origin === undefined || origin === "null") return origin === undefined;
    const relay = this.relaySockets.get(request.socket);
    if (relay !== undefined) return origin === relay.origin;
    try {
      return new URL(origin).host === this.requestHost(request);
    } catch {
      return false;
    }
  }

  /**
   * Content-Security-Policy `frame-ancestors` directive. Allows the local Chrome extension side
   * panel iframe to embed the Web UI only on direct local (non-relay) requests.
   */
  frameAncestorsCsp(request: IncomingMessage): string {
    return !this.isRelay(request) &&
      isLocalConnection(request) &&
      request.headers["sec-fetch-dest"] === "iframe"
      ? `frame-ancestors 'self' chrome-extension://${CHROME_EXTENSION_ID}`
      : "frame-ancestors 'self'";
  }
}
