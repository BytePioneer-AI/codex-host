/** Zero-Zod client event bus and pure eligibility rules for Relay v1 -> v2 migration & zero-QR jump. */
import type {
  RelayV2MigrationProgressEvent,
  RelayV2ReadyEvent,
  WebAccessState,
} from "@codexhost/shared-contracts";
import { buildRelayV2AccessLink, parseRelayV2AccessLink } from "./relay-v2-link.ts";

export interface RelayV2ReadyNotification extends RelayV2ReadyEvent {
  v2Link?: string | undefined;
}

const progressListeners = new Set<(event: RelayV2MigrationProgressEvent) => void>();
const readyListeners = new Set<(event: RelayV2ReadyNotification) => void>();
let lastReadyNotification: RelayV2ReadyNotification | null = null;

export function dispatchRelayMigrationProgress(event: RelayV2MigrationProgressEvent): void {
  for (const listener of [...progressListeners]) {
    try {
      listener(event);
    } catch {
      // Ignore individual subscriber failures.
    }
  }
}

export function subscribeRelayMigrationProgress(
  listener: (event: RelayV2MigrationProgressEvent) => void,
): () => void {
  progressListeners.add(listener);
  return () => {
    progressListeners.delete(listener);
  };
}

export function dispatchRelayV2Ready(event: RelayV2ReadyNotification): void {
  lastReadyNotification = event;
  for (const listener of [...readyListeners]) {
    try {
      listener(event);
    } catch {
      // Ignore individual subscriber failures.
    }
  }
}

export function subscribeRelayV2Ready(
  listener: (event: RelayV2ReadyNotification) => void,
): () => void {
  readyListeners.add(listener);
  return () => {
    readyListeners.delete(listener);
  };
}

export function getLastRelayV2Ready(): RelayV2ReadyNotification | null {
  return lastReadyNotification;
}

/** Test-only reset helper for module state. */
export function resetRelayV2ReadyState(): void {
  lastReadyNotification = null;
}

export function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase();
  return (
    lower === "" ||
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower === "127.0.0.1" ||
    lower === "::1" ||
    lower === "[::1]" ||
    lower.startsWith("127.")
  );
}

const normalizeHostname = (hostname: string): string =>
  hostname.trim().toLowerCase().replace(/\.+$/, "");

function tryParseHostname(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null;
  try {
    return normalizeHostname(new URL(rawUrl).hostname);
  } catch {
    return null;
  }
}

function isNonRelayDirectHostname(hostname: string): boolean {
  if (isLoopbackHostname(hostname)) return true;
  const host = normalizeHostname(hostname);
  if (host === "local" || host.endsWith(".local") || host.endsWith(".ts.net")) return true;
  const bare = (host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host).split(
    "%",
  )[0]!;
  const ipv4 = (bare.startsWith("::ffff:") ? bare.slice(7) : bare).split(".");
  if (ipv4.length === 4 && ipv4.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)) {
    const [a, b] = ipv4.map(Number) as [number, number, number, number];
    return (
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }
  if (bare.includes(":") && !bare.startsWith("::")) {
    const first = Number.parseInt(bare.split(":")[0]!, 16);
    return !Number.isNaN(first) && ((first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80);
  }
  return false;
}

export function isLegacyRelayV1Hostname(hostname: string): boolean {
  const normalized = normalizeHostname(hostname);
  return normalized.length > ".r.chost.dev".length && normalized.endsWith(".r.chost.dev");
}

function isConfirmedLegacyRelayV1Host(
  hostname: string,
  relay: WebAccessState["relay"] | undefined,
): boolean {
  if (isNonRelayDirectHostname(hostname)) return false;
  if (isLegacyRelayV1Hostname(hostname)) return true;
  if (!relay) return false;
  const host = normalizeHostname(hostname);
  if (relay.officialHostname && normalizeHostname(relay.officialHostname) === host) return true;
  if (relay.customHostname && normalizeHostname(relay.customHostname) === host) return true;
  return (
    relay.state.protocol !== "v2" &&
    (relay.state.status === "connected" || relay.state.status === "missing-certificate") &&
    tryParseHostname(relay.state.url) === host
  );
}

export function shouldSkipRelayMigrationProbe(opts: {
  hostname: string;
  isRelayV2Shell: boolean;
  isNativeShell: boolean;
}): boolean {
  return opts.isRelayV2Shell || opts.isNativeShell || isNonRelayDirectHostname(opts.hostname);
}

export interface RelayV2JumpEligibilityContext {
  hostname: string;
  isRelayV2Shell: boolean;
  isNativeShell: boolean;
  authAuthenticated: boolean;
  authLocal: boolean;
  relay?: WebAccessState["relay"] | undefined;
  secret?: string | undefined;
  pushedV2Ready?: RelayV2ReadyNotification | null | undefined;
}

export interface RelayV2JumpTarget {
  v2Link: string;
  hostId: string;
}

/**
 * Determine whether the current browser session should display the zero-QR jump banner to Relay v2.
 *
 * Eligible only when:
 * 1. Not already running inside the Relay v2 web entry shell (`window.__CODEXHOST_RELAY_V2__`) or native shell.
 * 2. Opened through a confirmed legacy Relay v1 hostname (`*.r.chost.dev`, `relay.officialHostname`, `relay.customHostname`, or active v1 `relay.state.url`).
 * 3. Local Relay v2 is enabled & connected (or just pushed ready after switching) with a usable `#v=2&...&key=...` link.
 */
export function resolveRelayV2JumpTarget(
  ctx: RelayV2JumpEligibilityContext,
): RelayV2JumpTarget | null {
  if (ctx.isRelayV2Shell || ctx.isNativeShell || !ctx.authAuthenticated) return null;
  if (!isConfirmedLegacyRelayV1Host(ctx.hostname, ctx.relay)) return null;

  const pushed = ctx.pushedV2Ready;
  if (pushed) {
    if (pushed.v2Link && parseRelayV2AccessLink(pushed.v2Link)?.key) {
      return { v2Link: pushed.v2Link, hostId: pushed.hostId };
    }
    if (ctx.secret) {
      const v2Link = buildRelayV2AccessLink({
        entryUrl: pushed.entryUrl,
        relayUrl: pushed.relayUrl,
        hostId: pushed.hostId,
        secret: ctx.secret,
        pin: pushed.pin,
      });
      return { v2Link, hostId: pushed.hostId };
    }
  }

  const relay = ctx.relay;
  if (
    relay &&
    relay.enabled &&
    relay.state.status === "connected" &&
    (relay.state.protocol === "v2" || relay.protocol === "v2") &&
    ctx.secret
  ) {
    const relayUrl =
      relay.state.relayUrl ?? (relay.kind === "official" ? relay.v2OfficialUrl : relay.v2CustomUrl);
    const hostId = relay.state.hostId;
    if (!relayUrl || !hostId) return null;
    const v2Link = buildRelayV2AccessLink({
      entryUrl: relay.state.url,
      relayUrl,
      hostId,
      secret: ctx.secret,
      pin: relay.kind === "self-hosted" ? relay.v2CustomPin : undefined,
    });
    return { v2Link, hostId };
  }

  return null;
}

export function parseRelayMigrationProgressPayload(
  payload: unknown,
): RelayV2MigrationProgressEvent | null {
  if (!payload || typeof payload !== "object") return null;
  const raw = payload as Record<string, unknown>;
  const phase = raw.phase;
  if (
    phase !== "inspecting" &&
    phase !== "upgrading-peers" &&
    phase !== "establishing-v2" &&
    phase !== "verifying-and-committing" &&
    phase !== "completed" &&
    phase !== "failed"
  ) {
    return null;
  }
  return {
    phase,
    ...(typeof raw.detail === "string" ? { detail: raw.detail } : {}),
    ...(typeof raw.completedPeers === "number" ? { completedPeers: raw.completedPeers } : {}),
    ...(typeof raw.totalPeers === "number" ? { totalPeers: raw.totalPeers } : {}),
  };
}

export function parseRelayV2ReadyPayload(payload: unknown): RelayV2ReadyNotification | null {
  if (!payload || typeof payload !== "object") return null;
  const raw = payload as Record<string, unknown>;
  if (
    typeof raw.entryUrl !== "string" ||
    typeof raw.relayUrl !== "string" ||
    typeof raw.hostId !== "string" ||
    raw.hostId.length === 0
  ) {
    return null;
  }
  return {
    entryUrl: raw.entryUrl,
    relayUrl: raw.relayUrl,
    hostId: raw.hostId,
    ...(typeof raw.pin === "string" ? { pin: raw.pin } : {}),
  };
}
