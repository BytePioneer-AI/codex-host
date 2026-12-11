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

function normalizedAddress(address: string | undefined): string {
  const value = (address ?? "").trim().toLowerCase();
  return value.startsWith("::ffff:") ? value.slice("::ffff:".length) : value;
}

function isLoopbackAddress(address: string): boolean {
  return address === "::1" || (isIP(address) === 4 && address.startsWith("127."));
}

/** The rightmost value is the one the adjacent proxy wrote; earlier ones are the client's claim. */
function lastHeaderValue(value: string | string[] | undefined): string | undefined {
  const text = Array.isArray(value) ? value.join(",") : value;
  const last = text?.split(",").at(-1)?.trim();
  return last === undefined || last === "" ? undefined : last;
}

/**
 * Whether this request reached the server directly from this computer through a local address.
 * @param request - the request; its socket's local port is the listening port.
 */
export function isLocalConnection(request: IncomingMessage): boolean {
  const address = normalizedAddress(request.socket.remoteAddress);
  if (!isLoopbackAddress(address)) return false;
  const forwarded = Object.keys(request.headers).some(
    (name) =>
      name === "forwarded" || name.startsWith("x-forwarded-") || name === RELAY_V2_BRIDGE_HEADER,
  );
  if (forwarded) return false;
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
    if (this.relaySockets.has(request.socket)) return true;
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

  /** @param trustedProxies - comma-separated IP addresses of proxies allowed to set forwarding headers. */
  constructor(trustedProxies: string | undefined) {
    const addresses = (trustedProxies ?? "")
      .split(",")
      .map((address) => address.trim())
      .filter((address) => address !== "");
    for (const address of addresses) {
      if (isIP(address) === 0) throw new Error(`--trusted-proxy: ${address} is not an IP address`);
    }
    this.proxies = new Set(addresses.map(normalizedAddress));
  }

  private fromTrustedProxy(request: IncomingMessage): boolean {
    const address = normalizedAddress(request.socket.remoteAddress);
    return this.proxies.has(address) || (this.trustLoopback && isLoopbackAddress(address));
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

  /** Whether the browser reached this server over HTTPS, as far as can be trusted. */
  secure(request: IncomingMessage): boolean {
    if (this.isRelay(request)) return true;
    return (
      this.fromTrustedProxy(request) &&
      lastHeaderValue(request.headers["x-forwarded-proto"]) === "https"
    );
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
    const forwardedHost = this.fromTrustedProxy(request)
      ? lastHeaderValue(request.headers["x-forwarded-host"])
      : undefined;
    try {
      return new URL(origin).host === (forwardedHost ?? request.headers.host);
    } catch {
      return false;
    }
  }
}
