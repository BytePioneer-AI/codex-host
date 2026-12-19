import * as c from "@codexhost/shared-contracts";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { HostClientUpdate } from "@codexhost/desktop-control";
import { setTimeout as sleep } from "node:timers/promises";
import { aborted } from "node:util";
import type { PeerChTransport } from "./peer-ch-host-client.ts";
import {
  classifyPeerTransport,
  isRelayV2PeerRecord,
  isSshPeerRecord,
  parsePeerUrl,
  PeerHostPolicyError,
  resolveAndValidatePeerHost,
  validateRelayV2ShareOrigin,
  type PeerDnsLookup,
  type PeerRecord,
  type PeerResolvedAddress,
} from "./peer-host-store.ts";
import {
  createPinnedLookup,
  isDnsResolutionError,
  isManagedLoopbackTarget,
  openPeerHttpRequest,
  peerOutboundFetch,
  PeerProxyConfigError,
  resolvePeerProxyUrl,
  type PeerOutboundFetchInit,
} from "./peer-outbound-proxy.ts";
import { peerRequestError, peerRequestFailureMessage, readPeerJson } from "./peer-request-error.ts";
import { RpcError } from "./transport.ts";
import { CUSTOM_ROLE_AVATAR_FILE } from "./role-avatars-http.ts";

export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 45_000;
export const DEFAULT_MANIFEST_REFRESH_INTERVAL_MS = 300_000;
export const DEFAULT_MAX_RECONNECT_DELAY_MS = 10_000;
export const DEFAULT_RECONNECT_GRACE_MS = 4_500;
export const DEFAULT_FAST_RECONNECT_DELAY_MS = 200;
export const REMOTE_GROUPS_LIST_TIMEOUT_MS = 7_000;

/** Only retry thread creation after a native rejection that confirms the start was never accepted. */
export function peerRejectedProjectlessStart(error: unknown): boolean {
  if (!(error instanceof RpcError)) return false;
  const hostCode = "hostCode" in error.details ? error.details.hostCode : undefined;
  return (
    hostCode === -32602 &&
    /\bcwd\b|projectless|invalid params|working directory/iu.test(error.message)
  );
}

export type PeerFetchPath =
  | `/api/${"ch" | "peer"}/v1/${string}`
  | "/api/codexhost/relaySet"
  | "/api/codexhost/relay/migrateToV2";
type PeerRoleAvatarPath = `/role-avatars/custom/${string}`;

export type PeerSelfUpdateCallResult =
  | { kind: "ok"; data: c.RemotePeerSelfUpdateResponse }
  | { kind: "legacy-not-found" }
  | {
      kind: "confirm-running-tasks";
      runningTaskCount: number;
      currentVersion?: string;
      targetVersion?: string;
    }
  | { kind: "busy"; message: string }
  | { kind: "unsupported"; message: string; code?: string }
  | { kind: "failed"; message: string };

export interface PeerFetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: BodyInit | object;
  signal?: AbortSignal;
  timeoutMs?: number;
  duplex?: "half";
  /** Bound only the initial response handshake by timeoutMs (used for streaming endpoints). */
  stream?: boolean;
  allowLoopback?: boolean | undefined;
  managedLoopbackPort?: (() => number | undefined) | undefined;
  dnsLookup?: PeerDnsLookup | undefined;
  resolvedAddresses?: readonly PeerResolvedAddress[] | undefined;
}

function resolvePeerHttpOrigin(
  record: PeerRecord,
  managedLoopbackPort?: () => number | undefined,
): string {
  const isRelayV2 = isRelayV2PeerRecord(record);
  if (!isSshPeerRecord(record) && !isRelayV2) return record.origin;
  const port = managedLoopbackPort?.();
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RpcError(
      "remote/offline",
      isRelayV2 ? "Relay v2 tunnel is not connected" : "SSH tunnel is not connected",
    );
  }
  return `http://127.0.0.1:${String(port)}`;
}

function isRawBodyInit(body: BodyInit | object): body is BodyInit {
  return (
    typeof body === "string" ||
    body instanceof Uint8Array ||
    body instanceof ArrayBuffer ||
    ArrayBuffer.isView(body) ||
    body instanceof Blob ||
    body instanceof FormData ||
    body instanceof URLSearchParams ||
    body instanceof ReadableStream
  );
}

function peerChRpcTimeoutMs(
  path: PeerFetchPath | PeerRoleAvatarPath,
  body: BodyInit | object | undefined,
): number | undefined {
  if (path !== "/api/ch/v1/rpc" || !body || typeof body !== "object" || isRawBodyInit(body)) {
    return undefined;
  }
  const method = "method" in body && typeof body.method === "string" ? body.method : undefined;
  if (!method) return undefined;
  if (method === c.GROUPS_LIST_METHOD) return REMOTE_GROUPS_LIST_TIMEOUT_MS;
  const params = "params" in body ? body.params : undefined;
  return (
    c.harnessInstallationRequestTimeoutMs(method, params) ?? c.hostExtensionRequestTimeoutMs(method)
  );
}

export async function peerFetch(
  record: PeerRecord,
  path: PeerFetchPath | PeerRoleAvatarPath,
  init: PeerFetchInit = {},
): Promise<Response> {
  if (!record.enabled) throw new RpcError("remote/offline", "Remote peer is disabled");
  const requestTimeoutMs =
    init.timeoutMs ??
    peerChRpcTimeoutMs(path, init.body) ??
    (path.startsWith("/api/ch/v1/") ? 60_000 : 8_000);
  const handshake = new AbortController();
  const timer = init.stream ? setTimeout(() => handshake.abort(), init.timeoutMs ?? 8_000) : null;
  const headers = new Headers(init.headers);
  let requestBody: BodyInit | undefined;
  if (init.body !== undefined) {
    if (isRawBodyInit(init.body)) {
      requestBody = init.body;
    } else {
      requestBody = JSON.stringify(init.body);
      if (!headers.has("content-type")) {
        headers.set("content-type", "application/json");
      }
    }
  } else if (!headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  headers.set("authorization", "Bearer " + record.token);
  const signals: AbortSignal[] = [];
  if (init.stream) {
    signals.push(handshake.signal);
    if (init.signal) signals.push(init.signal);
  } else {
    signals.push(AbortSignal.timeout(requestTimeoutMs));
    if (init.signal) signals.push(init.signal);
  }
  const signal = signals.length === 1 ? signals[0] : AbortSignal.any(signals);
  try {
    const targetOrigin = resolvePeerHttpOrigin(record, init.managedLoopbackPort);
    const requestInit: PeerOutboundFetchInit = {
      method: init.method ?? "GET",
      redirect: "error",
      headers,
      ...(requestBody === undefined ? {} : { body: requestBody }),
      ...(init.duplex === undefined ? {} : { duplex: init.duplex }),
      ...(signal === undefined ? {} : { signal }),
      ...(init.allowLoopback === undefined ? {} : { allowLoopback: init.allowLoopback }),
      ...(init.managedLoopbackPort === undefined
        ? {}
        : { managedLoopbackPort: init.managedLoopbackPort }),
      ...(init.dnsLookup === undefined ? {} : { dnsLookup: init.dnsLookup }),
      ...(init.resolvedAddresses === undefined
        ? {}
        : { resolvedAddresses: init.resolvedAddresses }),
    };
    const res = await peerOutboundFetch(targetOrigin + path, requestInit);
    if (
      path.startsWith("/role-avatars/custom/") ||
      res.ok ||
      (res.status === 304 && headers.has("if-none-match"))
    )
      return res;
    const failure = await res
      .json()
      .then((payload: unknown) => {
        if (!payload || typeof payload !== "object" || !("error" in payload)) return undefined;
        const err = payload.error;
        if (typeof err === "string") return { message: err };
        if (err && typeof err === "object" && "message" in err && typeof err.message === "string")
          return {
            message: err.message,
            code: "code" in err && typeof err.code === "number" ? err.code : undefined,
          };
        return undefined;
      })
      .catch((error: unknown) => {
        if (error instanceof SyntaxError) return undefined;
        throw error;
      });
    if (res.status === 401 || (res.status === 403 && !failure?.message))
      throw new RpcError("remote/auth-error", "Remote peer rejected the access token", {
        httpStatus: res.status,
      });
    const isUnsupportedPaginatedHistory =
      failure?.code === -32601 && /list_turns is not supported yet/iu.test(failure.message);
    throw new RpcError(
      isUnsupportedPaginatedHistory ? "remote/unsupported" : "remote/request-failed",
      failure?.message ?? `Remote peer returned HTTP ${res.status}`,
      {
        httpStatus: res.status,
        ...(failure?.code === undefined ? {} : { hostCode: failure.code }),
      },
    );
  } catch (err) {
    if (err instanceof RpcError) throw err;
    throw peerRequestError(signal?.aborted ? signal.reason : err);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

const MAX_PROBE_RESPONSE_BYTES = 8 * 1024 * 1024;

function parsePeerErrorPayload(payload: unknown): { message: string; code?: number } | undefined {
  if (!payload || typeof payload !== "object" || !("error" in payload)) return undefined;
  const err = payload.error;
  if (typeof err === "string") return { message: err };
  if (err && typeof err === "object" && "message" in err && typeof err.message === "string") {
    const code = "code" in err && typeof err.code === "number" ? err.code : undefined;
    return {
      message: err.message,
      ...(code === undefined ? {} : { code }),
    };
  }
  return undefined;
}

/**
 * Perform an SSRF-validated GET request for peer probing: validates the target host and any locally
 * resolved DNS addresses against the SSRF/loopback policy, routes through the user's configured
 * proxy when applicable (with connection reuse), or connects strictly to the pinned verified IP(s)
 * on direct paths while preserving `Host` / TLS SNI and refusing all HTTP redirects.
 */
async function pinnedPeerGetJson(
  record: PeerRecord,
  path: PeerFetchPath,
  options: {
    allowLoopback?: boolean;
    managedLoopbackPort?: (() => number | undefined) | undefined;
    dnsLookup?: PeerDnsLookup | undefined;
    signal?: AbortSignal;
    timeoutMs?: number;
    onResolved?: (addresses: readonly PeerResolvedAddress[] | undefined) => void;
  } = {},
): Promise<unknown> {
  if (!record.enabled) throw new RpcError("remote/offline", "Remote peer is disabled");
  let url: URL;
  let proxy: URL | undefined;
  let pinnedLookup: ReturnType<typeof createPinnedLookup> | undefined;
  if (isSshPeerRecord(record) || isRelayV2PeerRecord(record)) {
    const targetOrigin = resolvePeerHttpOrigin(record, options.managedLoopbackPort);
    url = new URL(targetOrigin + path);
    if (!isManagedLoopbackTarget(url, options.managedLoopbackPort)) {
      throw new PeerHostPolicyError("Loopback peer addresses are not allowed");
    }
    options.onResolved?.(undefined);
  } else {
    url = parsePeerUrl(record.origin + path, {
      allowLoopback: options.allowLoopback === true,
    });
    const candidateProxy = resolvePeerProxyUrl(url);
    let verified: readonly PeerResolvedAddress[] | undefined;
    try {
      verified = await resolveAndValidatePeerHost(url, {
        allowLoopback: options.allowLoopback === true,
        dnsLookup: options.dnsLookup,
      });
    } catch (err) {
      if (
        err instanceof PeerHostPolicyError ||
        !candidateProxy ||
        options.dnsLookup !== undefined ||
        !isDnsResolutionError(err)
      ) {
        throw err;
      }
    }
    options.onResolved?.(verified);
    proxy = verified ? resolvePeerProxyUrl(url, { resolvedAddresses: verified }) : candidateProxy;
    pinnedLookup = verified ? createPinnedLookup(verified) : undefined;
  }

  const timeoutSignal = AbortSignal.timeout(options.timeoutMs ?? 8_000);
  const signal = options.signal ? AbortSignal.any([timeoutSignal, options.signal]) : timeoutSignal;

  return await new Promise<unknown>((resolve, reject) => {
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const succeed = (value: unknown) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    // `AbortSignal.timeout()` rejects with a code-less DOMException, so a probe that never gets an
    // answer would otherwise collapse to the generic fallback message. Tag our own deadline with
    // the ETIMEDOUT code a socket timeout uses, and forward caller aborts or socket errors as-is.
    const transportFailure = (err: unknown): RpcError => {
      if (timeoutSignal.aborted && !options.signal?.aborted) {
        return peerRequestError(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }));
      }
      if (signal.aborted) return peerRequestError(signal.reason);
      if (err instanceof Error) return peerRequestError(err);
      return new RpcError("remote/offline", "Remote peer is unreachable");
    };

    const req = openPeerHttpRequest(url, {
      method: "GET",
      headers: {
        authorization: "Bearer " + record.token,
        "content-type": "application/json",
      },
      ...(proxy ? { proxy } : {}),
      ...(!proxy && pinnedLookup ? { lookup: pinnedLookup } : {}),
      signal,
    });

    req.on("error", (err) => {
      fail(transportFailure(err));
    });

    req.once("upgrade", (_res, socket) => {
      socket.destroy();
      req.destroy();
      fail(new RpcError("remote/offline", "Remote peer is unreachable"));
    });

    req.on("response", (res) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400) {
        res.resume();
        req.destroy();
        fail(new RpcError("remote/offline", "Remote peer is unreachable"));
        return;
      }
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      res.on("data", (chunk: Buffer | string) => {
        const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        totalBytes += buf.length;
        if (totalBytes > MAX_PROBE_RESPONSE_BYTES) {
          res.destroy();
          fail(new RpcError("remote/read-failed", "Remote peer response is too large"));
          return;
        }
        chunks.push(buf);
      });
      res.on("error", (err) => {
        fail(transportFailure(err));
      });
      res.on("aborted", () => {
        // `aborted` fires before `error` on a mid-response socket teardown, so settling here with a
        // synthesized error would discard the cause the socket already recorded on `res.errored`
        // (ECONNRESET, EHOSTUNREACH, ...) and hide it from probe().
        fail(transportFailure(res.errored ?? undefined));
      });
      res.on("end", () => {
        const rawText = Buffer.concat(chunks, totalBytes).toString("utf8");
        let payload: unknown;
        let parsedJson = false;
        try {
          payload = JSON.parse(rawText);
          parsedJson = true;
        } catch {
          payload = undefined;
        }
        if (status >= 200 && status < 300) {
          if (!parsedJson) {
            fail(new RpcError("remote/read-failed", "Remote peer returned invalid JSON"));
            return;
          }
          succeed(payload);
          return;
        }
        const failure = parsePeerErrorPayload(payload);
        if (status === 401 || (status === 403 && !failure?.message)) {
          fail(
            new RpcError("remote/auth-error", "Remote peer rejected the access token", {
              httpStatus: status,
            }),
          );
          return;
        }
        fail(
          new RpcError(
            "remote/request-failed",
            failure?.message ?? `Remote peer returned HTTP ${status}`,
            {
              httpStatus: status,
              ...(failure?.code === undefined ? {} : { hostCode: failure.code }),
            },
          ),
        );
      });
    });

    req.end();
  });
}

const INITIAL_CONNECTION_WAIT_MS = 2_000;
const MAX_TRACKED_SNAPSHOT_THREADS = 64;
const MAX_TRACKED_KNOWN_TURNS = 16;
const SELF_PAIR_ERROR = "Cannot pair this server with itself";

function isPermanentPeerDisconnect(error: unknown): boolean {
  const errorType =
    error instanceof RpcError && error.details && typeof error.details === "object"
      ? (error.details as { errorType?: unknown }).errorType
      : undefined;
  return (
    (error instanceof RpcError && error.code === "remote/auth-error") ||
    error instanceof PeerHostPolicyError ||
    error instanceof PeerProxyConfigError ||
    errorType === "PeerHostPolicyError" ||
    errorType === "PeerProxyConfigError" ||
    (error instanceof Error && error.message === SELF_PAIR_ERROR)
  );
}

export class PeerHostClient {
  private life = new AbortController();
  private readonly initialConnection = Promise.withResolvers<undefined>();
  manifest?: c.RemotePeerManifest;
  latencyMs?: number;
  lastError?: string;
  state: c.RemotePeerState;
  private cursor?: c.ClientChannelCursor;
  private streamOnline = false;
  private manifestVerified = false;
  private readonly listeners = new Set<(update: HostClientUpdate) => void>();
  private readonly streamIdleTimeoutMs: number;
  private readonly manifestRefreshIntervalMs: number;
  private readonly reconnectGraceMs: number;
  private readonly fastReconnectDelayMs: number;
  private reconnectGraceTimer: NodeJS.Timeout | undefined;
  private pendingGraceError: string | undefined;
  private readonly rejectNodeId: string | undefined;
  private readonly allowLoopback: boolean;
  private readonly allowLoopbackShareOrigins: boolean;
  private readonly managedLoopbackPort: (() => number | undefined) | undefined;
  private readonly prepareConnection: ((signal: AbortSignal) => Promise<void>) | undefined;
  private readonly stopOnAuthError: boolean;
  private readonly dnsLookup: PeerDnsLookup | undefined;
  private probedAddresses: readonly PeerResolvedAddress[] | undefined;
  private readonly fullKnownTurns = new Map<string, Map<string, string>>();
  private readonly truncatedKnownTurns = new Map<string, Map<string, string>>();
  private knownTurnsEpoch: string | undefined;
  get hostId(): string {
    return c.remotePeerHostId(this.record.peerId);
  }
  get closed(): boolean {
    return this.life.signal.aborted;
  }
  get isStreamOnline(): boolean {
    return this.streamOnline;
  }
  get isHttpReady(): boolean {
    return (
      this.record.enabled &&
      !this.closed &&
      (this.state === "connected" || (this.state === "connecting" && this.manifestVerified))
    );
  }

  constructor(
    public record: PeerRecord,
    private changed: (hostId?: string) => void,
    options: {
      streamIdleTimeoutMs?: number;
      manifestRefreshIntervalMs?: number;
      reconnectGraceMs?: number;
      fastReconnectDelayMs?: number;
      initialManifest?: c.RemotePeerManifest;
      rejectNodeId?: string;
      allowLoopback?: boolean;
      allowLoopbackShareOrigins?: boolean;
      managedLoopbackPort?: () => number | undefined;
      prepareConnection?: (signal: AbortSignal) => Promise<void>;
      stopOnAuthError?: boolean;
      dnsLookup?: PeerDnsLookup;
    } = {},
  ) {
    this.state = record.enabled ? "connecting" : "disabled";
    this.streamIdleTimeoutMs = options.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;
    this.manifestRefreshIntervalMs =
      options.manifestRefreshIntervalMs ?? DEFAULT_MANIFEST_REFRESH_INTERVAL_MS;
    this.reconnectGraceMs = Math.max(0, options.reconnectGraceMs ?? DEFAULT_RECONNECT_GRACE_MS);
    this.fastReconnectDelayMs = Math.max(
      1,
      options.fastReconnectDelayMs ?? DEFAULT_FAST_RECONNECT_DELAY_MS,
    );
    this.rejectNodeId = options.rejectNodeId;
    this.allowLoopback = options.allowLoopback === true;
    this.allowLoopbackShareOrigins = options.allowLoopbackShareOrigins ?? this.allowLoopback;
    this.managedLoopbackPort = options.managedLoopbackPort;
    this.prepareConnection = options.prepareConnection;
    this.stopOnAuthError = options.stopOnAuthError === true;
    this.dnsLookup = options.dnsLookup;
    if (options.initialManifest !== undefined) {
      this.manifest = options.initialManifest;
    }
  }

  httpOrigin(): string {
    return resolvePeerHttpOrigin(this.record, this.managedLoopbackPort);
  }

  private rememberSnapshotTurns(body: object, result: unknown): void {
    const req = body as { threadId?: unknown; truncateToolOutput?: unknown };
    if (typeof req.threadId !== "string" || !req.threadId) return;
    if (!result || typeof result !== "object") return;
    const snap = result as {
      cursor?: { epoch?: unknown };
      turnsPage?: { data?: Array<{ id?: unknown; fingerprint?: unknown }> };
    };
    const epoch = typeof snap.cursor?.epoch === "string" ? snap.cursor.epoch : undefined;
    if (epoch !== undefined && this.knownTurnsEpoch !== epoch) {
      this.fullKnownTurns.clear();
      this.truncatedKnownTurns.clear();
      this.knownTurnsEpoch = epoch;
    }
    const turns = snap.turnsPage?.data;
    if (!Array.isArray(turns) || turns.length === 0) return;
    const store = req.truncateToolOutput === true ? this.truncatedKnownTurns : this.fullKnownTurns;
    let map = store.get(req.threadId);
    if (!map) {
      if (store.size >= MAX_TRACKED_SNAPSHOT_THREADS) {
        const oldest = store.keys().next().value;
        if (oldest !== undefined) store.delete(oldest);
      }
      map = new Map<string, string>();
      store.set(req.threadId, map);
    }
    for (const turn of turns) {
      if (typeof turn.id === "string" && typeof turn.fingerprint === "string" && turn.fingerprint) {
        map.delete(turn.id);
        map.set(turn.id, turn.fingerprint);
      }
    }
    while (map.size > MAX_TRACKED_KNOWN_TURNS) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  private knownTurnsForStatus(threadId: string): Array<{ id: string; fingerprint: string }> {
    const merged = new Map<string, string>();
    const full = this.fullKnownTurns.get(threadId);
    if (full) {
      for (const [id, fingerprint] of full) merged.set(id, fingerprint);
    }
    const truncated = this.truncatedKnownTurns.get(threadId);
    if (truncated) {
      for (const [id, fingerprint] of truncated) merged.set(id, fingerprint);
    }
    return [...merged.entries()].slice(-MAX_TRACKED_KNOWN_TURNS).map(([id, fingerprint]) => ({
      id,
      fingerprint,
    }));
  }

  summary(): c.RemotePeerSummary {
    const { peerId, name, color, origin, enabled, createdAt, updatedAt } = this.record;
    const { encrypted, transportKind } = isSshPeerRecord(this.record)
      ? { encrypted: true, transportKind: "ssh" as const }
      : isRelayV2PeerRecord(this.record)
        ? { encrypted: true, transportKind: "relay-v2" as const }
        : classifyPeerTransport(origin);
    const sshSummary: c.RemotePeerSshSummary | undefined = this.record.ssh
      ? {
          host: this.record.ssh.host,
          ...(this.record.ssh.port !== undefined ? { port: this.record.ssh.port } : {}),
          ...(this.record.ssh.user !== undefined ? { user: this.record.ssh.user } : {}),
          authMode: this.record.ssh.authMode,
          ...(this.record.sshKeyPath !== undefined ? { keyInstalled: true } : {}),
        }
      : undefined;
    const {
      version,
      platform,
      hostname,
      homeDir,
      projects,
      nodeId,
      peerNodes,
      capabilities,
      shareOrigins,
    } = this.manifest ?? {};
    const pairedBack =
      this.rejectNodeId !== undefined && peerNodes !== undefined
        ? Object.values(peerNodes).includes(this.rejectNodeId)
        : undefined;
    return {
      peerId,
      name,
      ...(color !== undefined ? { color } : {}),
      origin,
      enabled,
      createdAt,
      updatedAt,
      hostId: this.hostId,
      ...(nodeId !== undefined ? { nodeId } : {}),
      state: this.state,
      ...(this.manifest
        ? {
            supportsPeerPairing: capabilities?.peerPairing === 1,
            supportsSshPeerPairing: capabilities?.sshPeerPairing === 1,
            supportsSelfUpdate: capabilities?.selfUpdate === 1,
            supportsProjectlessWorkspaces: capabilities?.projectlessWorkspaces === 1,
            supportsRelayV2: capabilities?.relayV2 === 1,
          }
        : {}),
      ...(shareOrigins !== undefined ? { shareOrigins } : {}),
      ...(pairedBack === undefined ? {} : { pairedBack }),
      encrypted,
      transportKind,
      ...(sshSummary !== undefined ? { ssh: sshSummary } : {}),
      ...(this.record.relayV2 !== undefined ? { relayV2: this.record.relayV2 } : {}),
      version,
      platform,
      hostname,
      homeDir,
      latencyMs: this.latencyMs,
      lastError: this.lastError,
      projectCount: projects?.length ?? 0,
    };
  }

  private publish(update: HostClientUpdate): void {
    for (const listener of [...this.listeners]) {
      if (this.listeners.has(listener)) listener(update);
    }
  }

  private setStreamOffline(): void {
    if (!this.streamOnline) return;
    this.streamOnline = false;
    this.publish({ type: "connection", online: false });
  }

  private clearReconnectGraceTimer(): void {
    if (this.reconnectGraceTimer !== undefined) {
      clearTimeout(this.reconnectGraceTimer);
      this.reconnectGraceTimer = undefined;
    }
    this.pendingGraceError = undefined;
  }

  private transitionOffline(errorMessage?: string): void {
    this.clearReconnectGraceTimer();
    this.manifestVerified = false;
    if (errorMessage !== undefined) {
      this.lastError = errorMessage;
    }
    if (!this.life.signal.aborted && this.state !== "auth-error") {
      this.state = "offline";
    }
    this.setStreamOffline();
    if (!this.life.signal.aborted) {
      this.initialConnection.resolve(undefined);
      this.changed(this.hostId);
    }
  }

  subscribe(listener: (update: HostClientUpdate) => void): () => void {
    this.listeners.add(listener);
    listener({ type: "connection", online: this.streamOnline });
    if (this.streamOnline && this.cursor && this.listeners.has(listener)) {
      listener({ type: "hello", version: 1, cursor: this.cursor, reset: false });
    }
    return () => {
      this.listeners.delete(listener);
    };
  }

  async post<T>(
    route: "rpc" | "snapshot" | "respond",
    body: object,
    options?: { timeoutMs?: number },
  ): Promise<T> {
    if (!this.isHttpReady) {
      throw new RpcError("remote/offline", "Remote peer is not connected");
    }
    const res = await this.fetch(
      `/api/ch/v1/${route}`,
      "POST",
      body,
      undefined,
      options?.timeoutMs,
    );
    const payload = await readPeerJson(
      res,
      "remote/read-failed",
      "Remote peer returned invalid JSON",
    );
    if (!payload || typeof payload !== "object" || !("result" in payload)) {
      throw new RpcError("remote/read-failed", "Remote peer response missing result");
    }
    const result = (payload as { result: T }).result;
    if (route === "snapshot") {
      this.rememberSnapshotTurns(body, result);
    }
    return result;
  }

  chTransport(): PeerChTransport {
    return {
      post: <T>(
        route: "rpc" | "snapshot" | "respond",
        body: object,
        options?: { timeoutMs?: number },
      ) => this.post<T>(route, body, options),
      subscribe: (listener: (update: HostClientUpdate) => void) => this.subscribe(listener),
      manifest: () => this.manifest,
    };
  }

  outboundFetchOptions(): Pick<
    PeerOutboundFetchInit,
    "allowLoopback" | "managedLoopbackPort" | "dnsLookup" | "resolvedAddresses"
  > {
    if (this.managedLoopbackPort !== undefined) {
      return {
        allowLoopback: false,
        managedLoopbackPort: this.managedLoopbackPort,
      };
    }
    return {
      allowLoopback: this.allowLoopback,
      ...(this.probedAddresses !== undefined
        ? { resolvedAddresses: this.probedAddresses }
        : this.dnsLookup !== undefined
          ? { dnsLookup: this.dnsLookup }
          : {}),
    };
  }

  fetchRoleAvatar(filename: string): Promise<Response> | undefined {
    if (this.state !== "connected" || !CUSTOM_ROLE_AVATAR_FILE.test(filename)) return;
    return this.fetch(`/role-avatars/custom/${encodeURIComponent(filename)}`);
  }

  private fetch(
    path: PeerFetchPath | PeerRoleAvatarPath,
    method = "GET",
    body?: unknown,
    streamSignal?: AbortSignal,
    timeoutMs?: number,
  ) {
    return peerFetch(this.record, path, {
      method,
      ...(body === undefined ? {} : { body: body as BodyInit | object }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(streamSignal
        ? { stream: true, signal: AbortSignal.any([streamSignal, this.life.signal]) }
        : { signal: this.life.signal }),
      ...this.outboundFetchOptions(),
    });
  }

  async waitForInitialConnection(): Promise<void> {
    if (this.state !== "connecting") return;
    const timeout = new AbortController();
    try {
      await Promise.race([
        this.initialConnection.promise,
        sleep(INITIAL_CONNECTION_WAIT_MS, undefined, { signal: timeout.signal }),
      ]);
    } finally {
      timeout.abort();
    }
  }

  private async fetchManifest(signal: AbortSignal, raceAbort = false) {
    if (raceAbort) signal.throwIfAborted();
    const start = Date.now();
    let resolvedAddresses: typeof this.probedAddresses;
    const pendingManifest = pinnedPeerGetJson(this.record, "/api/peer/v1/manifest", {
      allowLoopback: this.allowLoopback,
      managedLoopbackPort: this.managedLoopbackPort,
      dnsLookup: this.dnsLookup,
      signal,
      onResolved: (addresses) => {
        resolvedAddresses = addresses;
      },
    });
    const manifest = c.remotePeerManifestSchema.parse(
      await (raceAbort
        ? Promise.race([
            pendingManifest,
            aborted(signal, pendingManifest).then(() => signal.throwIfAborted()),
          ])
        : pendingManifest),
    );
    if (raceAbort) signal.throwIfAborted();
    if (this.rejectNodeId !== undefined && manifest.nodeId === this.rejectNodeId) {
      throw Error(SELF_PAIR_ERROR);
    }
    // Only accept bare network origins or validated secret-free Relay v2 entries before using
    // advertisements in pairing or browser summaries.
    if (manifest.shareOrigins !== undefined) {
      const verified: c.RemotePeerShareOrigin[] = [];
      for (const entry of manifest.shareOrigins) {
        if (
          entry.kind === "relay" &&
          (entry.relayV2 !== undefined ||
            entry.origin.includes("#v=2&") ||
            entry.origin.includes("#2."))
        ) {
          try {
            const normalized = validateRelayV2ShareOrigin(entry, {
              allowLoopback: this.allowLoopbackShareOrigins,
            });
            if (normalized !== undefined) verified.push(normalized);
          } catch {
            // Skip invalid or disallowed Relay v2 shareOrigins entries.
          }
          continue;
        }
        try {
          if (
            parsePeerUrl(entry.origin, { allowLoopback: this.allowLoopbackShareOrigins }).origin ===
            entry.origin
          ) {
            verified.push({ origin: entry.origin, kind: entry.kind });
          }
        } catch {
          // Skip invalid bare origins.
        }
      }
      manifest.shareOrigins = verified;
    }
    return { manifest, resolvedAddresses, latencyMs: Date.now() - start };
  }

  async probe(signal?: AbortSignal) {
    await this.runProbe(signal, true);
  }

  private async runProbe(signal: AbortSignal | undefined, transitionOnError: boolean) {
    const operation = signal ? AbortSignal.any([signal, this.life.signal]) : this.life.signal;
    try {
      const { manifest, resolvedAddresses, latencyMs } = await this.fetchManifest(
        operation,
        signal !== undefined,
      );
      this.probedAddresses = resolvedAddresses;
      this.manifest = manifest;
      this.manifestVerified = true;
      this.latencyMs = latencyMs;
      delete this.lastError;
      this.state = this.streamOnline ? "connected" : "connecting";
    } catch (e) {
      if (signal) operation.throwIfAborted();
      this.manifestVerified = false;
      this.probedAddresses = undefined;
      if (
        e instanceof PeerHostPolicyError ||
        e instanceof PeerProxyConfigError ||
        (e instanceof Error && e.message === SELF_PAIR_ERROR)
      ) {
        delete this.manifest;
        if (transitionOnError) {
          this.clearReconnectGraceTimer();
          this.state = "offline";
          this.lastError = e.message;
          this.setStreamOffline();
          this.initialConnection.resolve(undefined);
        }
        throw e;
      }
      const isAuth = e instanceof RpcError && e.code === "remote/auth-error";
      const message = isAuth
        ? "Remote peer rejected the access token"
        : peerRequestFailureMessage(e, "Remote peer manifest unavailable");
      if (!transitionOnError) {
        if (isAuth) throw e;
        throw e instanceof RpcError ? new RpcError(e.code, message, e.details) : Error(message);
      }
      this.clearReconnectGraceTimer();
      this.state = isAuth ? "auth-error" : "offline";
      this.lastError = message;
      this.setStreamOffline();
      this.initialConnection.resolve(undefined);
      throw Error(message);
    }
  }

  private async refreshManifest(streamAbort: AbortController): Promise<void> {
    const signal = AbortSignal.any([streamAbort.signal, this.life.signal]);
    try {
      const before = JSON.stringify(this.manifest);
      const { manifest, resolvedAddresses, latencyMs } = await this.fetchManifest(signal);
      if (signal.aborted) return;
      this.probedAddresses = resolvedAddresses;
      this.manifest = manifest;
      this.manifestVerified = true;
      this.latencyMs = latencyMs;
      delete this.lastError;
      if (before !== JSON.stringify(manifest)) this.changed(this.hostId);
    } catch (e) {
      if (signal.aborted) return;
      if (
        e instanceof PeerHostPolicyError ||
        e instanceof PeerProxyConfigError ||
        (e instanceof Error && e.message === SELF_PAIR_ERROR)
      ) {
        delete this.manifest;
        this.state = "offline";
        this.lastError = e.message;
        streamAbort.abort(e);
        return;
      }
      if (e instanceof RpcError && e.code === "remote/auth-error") {
        this.state = "auth-error";
        this.lastError = "Remote peer rejected the access token";
        streamAbort.abort(e);
      }
      // Transient network/timeout failures during background manifest refresh must not tear down
      // an active event stream; stream disconnects and streamIdleTimeoutMs handle dead links.
    }
  }

  async start() {
    if (!this.record.enabled) return;
    let delay = 1000;
    while (!this.life.signal.aborted) {
      const streamAbort = new AbortController();
      let idleTimer: NodeJS.Timeout | undefined;
      let streamFailure: unknown;
      let permanentFailure = false;
      const resetIdleTimer = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          streamAbort.abort(new Error("Remote peer stream idle timeout"));
        }, this.streamIdleTimeoutMs);
        idleTimer.unref();
      };
      try {
        if (this.prepareConnection) {
          await this.prepareConnection(this.life.signal);
          if (this.life.signal.aborted) return;
        }
        if (!this.manifestVerified) {
          await this.runProbe(undefined, false);
          if (this.life.signal.aborted) return;
          this.changed(this.hostId);
        }
        if (this.life.signal.aborted) return;
        const query = new URLSearchParams({
          [c.THREAD_SECTION_CAPABILITY]: "1",
          [c.GROUP_ROOMS_CAPABILITY]: "1",
          [c.AGENT_ROLES_CAPABILITY]: "1",
          [c.GROUP_TURN_NOTIFICATIONS_CAPABILITY]: "1",
          [c.HARNESS_ACCOUNTS_CHANGED_CAPABILITY]: "1",
          [c.RELATED_THREADS_CHANGED_CAPABILITY]: "1",
        });
        if (this.cursor) {
          query.set("epoch", this.cursor.epoch);
          query.set("after", String(this.cursor.sequence));
        }
        const response = await this.fetch(
          `/api/ch/v1/events?${query}`,
          "GET",
          undefined,
          streamAbort.signal,
        );
        if (!response.body) throw new RpcError("remote/offline", "Remote peer stream unavailable");
        let checked = Date.now();
        let manifestRefreshInFlight = false;
        let pending = "";
        const decoder = new TextDecoder();
        let receivedHello = false;
        resetIdleTimer();
        for await (const chunk of response.body) {
          if (receivedHello) {
            resetIdleTimer();
            if (
              !manifestRefreshInFlight &&
              Date.now() - checked >= this.manifestRefreshIntervalMs
            ) {
              checked = Date.now();
              manifestRefreshInFlight = true;
              void this.refreshManifest(streamAbort).finally(() => {
                manifestRefreshInFlight = false;
              });
            }
          }
          pending += decoder.decode(chunk, { stream: true });
          let i;
          while ((i = pending.indexOf("\n")) >= 0) {
            const line = pending.slice(0, i);
            pending = pending.slice(i + 1);
            if (!line.trim()) continue;
            let raw: unknown;
            try {
              raw = JSON.parse(line);
            } catch {
              continue;
            }
            const parsed = c.clientChannelEventSchema.safeParse(raw);
            if (!parsed.success) continue;
            const event = parsed.data;
            if (event.type === "hello") {
              resetIdleTimer();
              if (this.manifest?.epoch !== event.cursor.epoch) {
                await this.runProbe(undefined, false);
                if (this.life.signal.aborted) return;
                this.changed(this.hostId);
              } else {
                this.manifestVerified = true;
              }
              this.clearReconnectGraceTimer();
              receivedHello = true;
              resetIdleTimer();
              this.cursor = event.cursor;
              delay = 1000;
              const becameConnected = this.state !== "connected" || !this.streamOnline;
              this.state = "connected";
              delete this.lastError;
              if (!this.streamOnline) {
                this.streamOnline = true;
                this.publish({ type: "connection", online: true });
              }
              if (becameConnected) {
                this.changed(this.hostId);
              }
              this.initialConnection.resolve(undefined);
              this.publish(event);
            } else if (receivedHello) {
              this.cursor = event.cursor;
              delay = 1000;
              this.publish(event);
            }
          }
          if (pending.length > 4194304) throw Error("Invalid stream");
        }
      } catch (e) {
        const failure =
          e instanceof RpcError
            ? e
            : streamAbort.signal.aborted && streamAbort.signal.reason instanceof Error
              ? streamAbort.signal.reason
              : e;
        streamFailure = failure;
        permanentFailure = isPermanentPeerDisconnect(failure);
        if (failure instanceof RpcError && failure.code === "remote/auth-error") {
          this.state = "auth-error";
        }
      } finally {
        if (idleTimer) clearTimeout(idleTimer);
        streamAbort.abort();
      }
      if (this.life.signal.aborted) {
        this.clearReconnectGraceTimer();
        this.manifestVerified = false;
        this.setStreamOffline();
        return;
      }

      const errorMessage =
        streamFailure instanceof Error ? streamFailure.message : "Remote peer stream disconnected";
      const inGrace = this.reconnectGraceTimer !== undefined;
      const canEnterGrace =
        !permanentFailure && this.state === "connected" && this.reconnectGraceMs > 0;

      if (inGrace && !permanentFailure) {
        this.pendingGraceError = errorMessage;
      } else if (canEnterGrace) {
        this.pendingGraceError = errorMessage;
        delay = this.fastReconnectDelayMs;
        this.reconnectGraceTimer = setTimeout(() => {
          this.reconnectGraceTimer = undefined;
          const pendingMessage = this.pendingGraceError ?? "Remote peer stream disconnected";
          this.pendingGraceError = undefined;
          this.transitionOffline(pendingMessage);
        }, this.reconnectGraceMs);
        this.reconnectGraceTimer.unref();
      } else {
        this.transitionOffline(errorMessage);
      }

      if (this.state === "auth-error" && this.stopOnAuthError) return;
      await sleep(delay, undefined, { signal: this.life.signal }).catch(() => {});
      delay = Math.min(delay * 2, DEFAULT_MAX_RECONNECT_DELAY_MS);
    }
  }

  close() {
    this.life.abort();
    this.clearReconnectGraceTimer();
    this.manifestVerified = false;
    this.probedAddresses = undefined;
    this.record = { ...this.record, token: "" };
    this.initialConnection.resolve(undefined);
    this.setStreamOffline();
    this.listeners.clear();
    this.fullKnownTurns.clear();
    this.truncatedKnownTurns.clear();
    this.knownTurnsEpoch = undefined;
  }

  async prepareSshIntroduce(
    params: c.RemotePeerSshPrepareParams,
    signal?: AbortSignal,
  ): Promise<c.RemotePeerSshPrepareResult> {
    if (!this.isHttpReady || this.manifest?.capabilities?.sshPeerPairing !== 1) {
      throw new RpcError("remote/unsupported", "Remote peer does not support SSH auto-pairing");
    }
    const response = await peerFetch(this.record, "/api/peer/v1/peers/ssh-prepare", {
      method: "POST",
      body: params,
      timeoutMs: 20_000,
      signal: signal ? AbortSignal.any([signal, this.life.signal]) : this.life.signal,
      ...this.outboundFetchOptions(),
    });
    const result = c.remotePeerSshPrepareResultSchema.safeParse(
      await response.json().catch(() => undefined),
    );
    if (
      !result.success ||
      (result.data.status === "prepared" && (!result.data.keyId || !result.data.publicKey))
    ) {
      throw new RpcError(
        "remote/read-failed",
        "Remote peer returned an invalid SSH preparation result",
      );
    }
    return result.data;
  }

  async enableRemoteRelay(signal?: AbortSignal): Promise<void> {
    const method = "codexhost/relaySet";
    const rpcId = randomUUID();
    const response = await peerFetch(this.record, "/api/codexhost/relaySet", {
      method: "POST",
      body: {
        type: "client-request",
        rpcId,
        method,
        payload: { args: { enabled: true, kind: "official" } },
      },
      signal: signal ? AbortSignal.any([signal, this.life.signal]) : this.life.signal,
      ...this.outboundFetchOptions(),
    });
    const envelope = z
      .object({
        type: z.literal("server-response"),
        rpcId: z.literal(rpcId),
        result: z.discriminatedUnion("ok", [
          z.object({ ok: z.literal(true) }),
          z.object({ ok: z.literal(false), error: z.object({ message: z.string() }) }),
        ]),
      })
      .safeParse(await response.json().catch(() => undefined));
    if (!envelope.success)
      throw new RpcError("remote/read-failed", "Remote peer returned an invalid Relay response");
    if (!envelope.data.result.ok)
      throw new RpcError("remote/request-failed", envelope.data.result.error.message);
  }

  async migrateRemoteRelayToV2(
    params: c.RelayMigrateToV2Params = {},
    signal?: AbortSignal,
  ): Promise<c.RelayMigrateToV2Result> {
    const method = c.RELAY_MIGRATE_TO_V2_METHOD;
    const rpcId = randomUUID();
    const response = await peerFetch(this.record, "/api/codexhost/relay/migrateToV2", {
      method: "POST",
      body: {
        type: "client-request",
        rpcId,
        method,
        payload: { args: params },
      },
      timeoutMs: 60_000,
      signal: signal ? AbortSignal.any([signal, this.life.signal]) : this.life.signal,
      ...this.outboundFetchOptions(),
    });
    const envelope = z
      .object({
        type: z.literal("server-response"),
        rpcId: z.literal(rpcId),
        result: z.discriminatedUnion("ok", [
          z.object({ ok: z.literal(true), value: c.relayMigrateToV2ResultSchema }),
          z.object({ ok: z.literal(false), error: z.object({ message: z.string() }) }),
        ]),
      })
      .safeParse(await response.json().catch(() => undefined));
    if (!envelope.success)
      throw new RpcError(
        "remote/read-failed",
        "Remote peer returned an invalid Relay v2 migration response",
      );
    if (!envelope.data.result.ok)
      throw new RpcError("remote/request-failed", envelope.data.result.error.message);
    return envelope.data.result.value;
  }

  async introduce(
    params: c.RemotePeerIntroduceParams,
    signal?: AbortSignal,
  ): Promise<c.RemotePeerIntroduceResult> {
    if (!this.isHttpReady) {
      throw new RpcError("remote/offline", "Remote peer is not connected");
    }
    if (this.manifest?.capabilities?.peerPairing !== 1) {
      throw new RpcError("remote/unsupported", "Remote peer does not support pairing");
    }
    const response = await peerFetch(this.record, "/api/peer/v1/peers", {
      method: "POST",
      body: params,
      timeoutMs: "transportKind" in params ? 65_000 : 15_000,
      signal: signal ? AbortSignal.any([signal, this.life.signal]) : this.life.signal,
      ...this.outboundFetchOptions(),
    });
    const result = c.remotePeerIntroduceResultSchema.safeParse(
      await response.json().catch(() => undefined),
    );
    if (!result.success) {
      throw new RpcError("remote/read-failed", "Remote peer returned an invalid pairing result");
    }
    return result.data;
  }

  /**
   * Trigger Path A native self-update on the remote peer (`POST /api/peer/v1/update`).
   * Preserves HTTP 404 (legacy peer), 409 (`running-tasks` / `busy`), and 422 (`unsupported`)
   * so callers can branch cleanly into Path B (SSH fallback) or Path C (graceful degradation).
   */
  async triggerSelfUpdate(
    params: c.RemotePeerSelfUpdateRequest = {},
    signal?: AbortSignal,
  ): Promise<PeerSelfUpdateCallResult> {
    if (!this.record.enabled || !this.isHttpReady) {
      return { kind: "failed", message: "Remote peer is not connected" };
    }
    const body = c.remotePeerSelfUpdateRequestSchema.parse(params);
    // Exceed the peer's combined check (30s) + start (60s) budget so Hub does not time out prematurely.
    const timeoutSignal = AbortSignal.timeout(95_000);
    const combinedSignal = signal
      ? AbortSignal.any([signal, this.life.signal, timeoutSignal])
      : AbortSignal.any([this.life.signal, timeoutSignal]);
    try {
      const targetOrigin = resolvePeerHttpOrigin(this.record, this.managedLoopbackPort);
      const response = await peerOutboundFetch(`${targetOrigin}/api/peer/v1/update`, {
        method: "POST",
        redirect: "error",
        headers: {
          authorization: `Bearer ${this.record.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        signal: combinedSignal,
        ...this.outboundFetchOptions(),
      });
      const payload = (await response.json().catch(() => undefined)) as
        Record<string, unknown> | undefined;
      if (response.status === 404) {
        return { kind: "legacy-not-found" };
      }
      if (response.status === 401 || response.status === 403) {
        return { kind: "failed", message: "Remote peer rejected the access token" };
      }
      if (response.status === 409) {
        const code = typeof payload?.code === "string" ? payload.code : undefined;
        if (code === "running-tasks") {
          const count =
            typeof payload?.runningTaskCount === "number" &&
            Number.isInteger(payload.runningTaskCount) &&
            payload.runningTaskCount > 0
              ? payload.runningTaskCount
              : 1;
          return {
            kind: "confirm-running-tasks",
            runningTaskCount: count,
            ...(typeof payload?.currentVersion === "string"
              ? { currentVersion: payload.currentVersion }
              : {}),
            ...(typeof payload?.targetVersion === "string"
              ? { targetVersion: payload.targetVersion }
              : {}),
          };
        }
        return {
          kind: "busy",
          message:
            typeof payload?.error === "string"
              ? payload.error
              : "An update operation is already in progress on the remote peer",
        };
      }
      if (response.status === 422 || response.status === 501 || response.status === 503) {
        return {
          kind: "unsupported",
          message:
            typeof payload?.error === "string"
              ? payload.error
              : "Remote peer does not support automatic updates",
          ...(typeof payload?.code === "string" ? { code: payload.code } : {}),
        };
      }
      if (!response.ok) {
        const errorText =
          typeof payload?.error === "string"
            ? payload.error
            : `Remote peer returned HTTP ${String(response.status)}`;
        return { kind: "failed", message: errorText };
      }
      const parsed = c.remotePeerSelfUpdateResponseSchema.safeParse(payload);
      if (!parsed.success) {
        return { kind: "failed", message: "Remote peer returned an invalid update response" };
      }
      return { kind: "ok", data: parsed.data };
    } catch (error) {
      return {
        kind: "failed",
        message: peerRequestFailureMessage(error, "Could not reach remote peer update endpoint"),
      };
    }
  }

  /** Poll live self-update progress on the remote peer (`GET /api/peer/v1/update`). */
  async readSelfUpdateStatus(
    signal?: AbortSignal,
  ): Promise<c.RemotePeerSelfUpdateStatusResponse | undefined> {
    if (!this.record.enabled || !this.isHttpReady) return undefined;
    const response = await peerFetch(this.record, "/api/peer/v1/update", {
      method: "GET",
      timeoutMs: 8_000,
      signal: signal ? AbortSignal.any([signal, this.life.signal]) : this.life.signal,
      ...this.outboundFetchOptions(),
    });
    const payload = await response.json().catch(() => undefined);
    const parsed = c.remotePeerSelfUpdateStatusResponseSchema.safeParse(payload);
    return parsed.success ? parsed.data : undefined;
  }

  async listDirs(path?: string) {
    return c.remotePeerListDirsResultSchema.parse(
      await (
        await this.fetch(
          path ? `/api/peer/v1/dirs?${new URLSearchParams({ path })}` : "/api/peer/v1/dirs",
        )
      ).json(),
    );
  }

  async createDir(parentPath: string, name: string) {
    return c.remotePeerCreateDirResultSchema.parse(
      await (await this.fetch("/api/peer/v1/dirs", "POST", { parentPath, name })).json(),
    );
  }

  createWorkspace({ path, title }: Pick<c.RemotePeerCreateWorkspaceParams, "path" | "title">) {
    return this.workspace("POST", { path, title });
  }

  renameWorkspace({
    workspaceId,
    title,
  }: Pick<c.RemotePeerRenameWorkspaceParams, "workspaceId" | "title">) {
    return this.workspace("PATCH", { workspaceId, title });
  }

  deleteWorkspace(workspaceId: string) {
    return this.workspace("DELETE", { workspaceId });
  }

  private async workspace(method: string, params: object) {
    const result = c.remotePeerWorkspaceMutationResultSchema.parse(
      await (await this.fetch("/api/peer/v1/workspaces", method, params)).json(),
    );
    // Workspace mutation manifests do not advertise network access.
    const shareOrigins = this.manifest?.shareOrigins;
    this.manifest = { ...result.manifest, shareOrigins };
    this.changed(this.hostId);
    return result;
  }

  async delegate(
    request: c.PeerDelegationRequest,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<c.PeerDelegationResponse> {
    if (!this.record.enabled) {
      throw new RpcError("remote/offline", "Remote peer is disabled");
    }
    if (!this.isHttpReady) {
      throw new RpcError("remote/offline", "Remote peer is not connected");
    }
    if (this.manifest?.capabilities?.delegation !== 1) {
      throw new RpcError(
        "remote/unsupported",
        "Remote peer does not support cross-host delegation",
      );
    }
    const defaultTimeoutMs =
      request.operation === "read" ||
      request.operation === "list" ||
      request.operation === "listHarnesses"
        ? 45_000
        : 60_000;
    const signal = options.signal
      ? AbortSignal.any([options.signal, this.life.signal])
      : this.life.signal;
    const res = await peerFetch(this.record, "/api/peer/v1/delegation", {
      method: "POST",
      body: {
        ...request,
        sourceId: request.sourceId ?? this.record.peerId,
      },
      signal,
      timeoutMs: options.timeoutMs ?? defaultTimeoutMs,
      ...this.outboundFetchOptions(),
    });
    let payload: unknown;
    try {
      payload = await res.json();
    } catch {
      throw new RpcError("remote/read-failed", "Remote peer returned invalid JSON");
    }
    const parsed = c.peerDelegationResponseSchema.safeParse(payload);
    if (!parsed.success) {
      throw new RpcError("remote/read-failed", "Remote peer returned an invalid delegation reply");
    }
    return parsed.data;
  }

  async call(op: c.RemoteSessionOperation): Promise<unknown> {
    const epoch = this.manifest?.epoch;
    if (!this.isHttpReady) throw new RpcError("remote/offline", "Remote peer is not connected");
    if ("epoch" in op && op.epoch !== epoch)
      throw new RpcError("remote/connection-changed", "Remote peer restarted");
    const post = <T = unknown>(route: "rpc" | "snapshot" | "respond", input: object) =>
      this.post<T>(route, input);
    const rpc = (method: string, params: object) =>
      post<Record<string, unknown>>("rpc", { method, params });
    const threadId = "threadId" in op ? op.threadId : "";
    const base = { threadId };
    switch (op.kind) {
      case "status": {
        const s = c.clientThreadSnapshotSchema.parse(
          await post("snapshot", {
            ...base,
            knownTurns: this.knownTurnsForStatus(threadId),
            truncateToolOutput: true,
          }),
        );
        if (s.thread.id !== threadId || s.cursor.epoch !== epoch)
          throw new RpcError("remote/connection-changed", "Remote peer snapshot changed");
        return {
          threadId,
          status: s.thread.status.type,
          turnId: s.activeTurnId ?? null,
          epoch,
          supportsDelivery: true,
          supportsQueuedSteer: true,
          supportsQueueReorder: true,
          ...(s.thread.canAcceptDirectInput === false ? { readOnly: true } : {}),
        };
      }
      case "usage":
        return rpc("codexhost/thread/usage/inspect", base);
      case "create":
        return rpc("thread/start", { cwd: op.cwd, historyMode: "paginated" });
      case "startSelected": {
        if ((op.cwd === undefined) === (op.projectlessWorkspace === undefined))
          throw new RpcError("remote/invalid-request", "Choose a remote project or no project.");
        if (op.projectlessWorkspace && this.manifest?.capabilities?.projectlessWorkspaces !== 1)
          throw new RpcError(
            "remote/unsupported",
            "Update CodexHost on the remote peer to start without a project.",
          );
        const result = (await rpc("thread/start", {
          ...(op.cwd !== undefined
            ? { cwd: op.cwd }
            : { projectlessWorkspace: op.projectlessWorkspace }),
          historyMode: "paginated",
          model: op.model,
          ...(op.roleSlug ? { roleSlug: op.roleSlug } : {}),
          ...(op.thinkingOptionId === null ? { thinkingOptionId: null } : {}),
          ...(op.permissionModeId ? { permissions: op.permissionModeId } : {}),
          ...(op.serviceTier ? { serviceTier: op.serviceTier } : {}),
          ...(op.reasoningEffort ? { config: { model_reasoning_effort: op.reasoningEffort } } : {}),
        }).catch((error: unknown) => {
          // The Host rejects a failed directory allocation before it creates the Thread.
          if (
            op.projectlessWorkspace &&
            error instanceof RpcError &&
            error.code === "remote/request-failed" &&
            "hostCode" in error.details &&
            error.details.hostCode === c.PROJECTLESS_WORKSPACE_ALLOCATION_ERROR_CODE &&
            error.message.startsWith(c.PROJECTLESS_WORKSPACE_ALLOCATION_ERROR_PREFIX)
          )
            throw new RpcError(error.code, error.message, {
              ...error.details,
              threadNotCreated: true,
            });
          throw error;
        })) as { thread: { id: string } };
        const owner = await rpc("codexhost/thread/inspect", { threadId: result.thread.id });
        if ((owner.owner === "codex" ? "codex" : owner.harnessId) !== op.harnessId) {
          await rpc("thread/archive", { threadId: result.thread.id }).catch(() => undefined);
          throw Error("Selected Harness not confirmed");
        }
        return owner.owner === "external" && owner.nativeAutoTitle === true
          ? { ...result, nativeAutoTitle: true }
          : result;
      }
      case "configure":
        return op.modelId
          ? rpc("codexhost/thread/model/select", {
              threadId,
              model: { id: op.modelId, serviceTier: op.serviceTier },
            })
          : op.thinkingOptionId
            ? rpc("codexhost/thread/thinking/select", {
                threadId,
                thinkingOptionId: op.thinkingOptionId,
              })
            : rpc("codexhost/thread/permission-mode/select", {
                threadId,
                permissionModeId: op.permissionModeId,
              });
      case "prompt": {
        const clientUserMessageId = op.requestId?.trim();
        return rpc("turn/start", {
          threadId,
          input: [{ type: "text", text: op.text, text_elements: [] }],
          ...(clientUserMessageId ? { clientUserMessageId } : {}),
        });
      }
      case "delivery": {
        const a = op.action;
        const snapshot = c.clientThreadSnapshotSchema.parse(
          await post("snapshot", {
            ...base,
            knownTurns: this.knownTurnsForStatus(threadId),
            truncateToolOutput: true,
          }),
        );
        const thread = snapshot.thread;
        const external = thread.modelProvider === "codexhost" && thread.cliVersion === "codexhost";
        if (thread.canAcceptDirectInput === false)
          return { accepted: false, code: "remote/send-rejected", message: "Thread is read-only" };
        if (a.kind === "reorder") {
          await rpc("thread/queue/reorder", { threadId, queuedSubmissionIds: a.itemIds });
          return { accepted: true };
        }
        if (a.kind === "sendNow") {
          try {
            const result = (await rpc("codexhost/thread/queue/send-now", {
              threadId,
              itemId: a.itemId,
            })) as {
              sent?: boolean;
              turnId?: string;
              turn?: { id?: string };
            };
            const confirmed =
              (typeof result.turnId === "string" && result.turnId.length > 0) ||
              (typeof result.turn?.id === "string" && result.turn.id.length > 0);
            if (!confirmed) throw Error("Queued send-now not confirmed");
            return { accepted: true };
          } catch (error) {
            if (error instanceof RpcError && error.code === "remote/request-failed") {
              const hostCode =
                "hostCode" in error.details && typeof error.details.hostCode === "number"
                  ? error.details.hostCode
                  : undefined;
              const message = error.message;
              if (
                hostCode === -32601 ||
                /unsupported client channel method|method not found/iu.test(message)
              ) {
                if (thread.status.type === "idle" || thread.status.type === "notLoaded") {
                  const started = (await rpc("thread/queue/start", {
                    threadId,
                    queuedSubmissionId: a.itemId,
                  })) as { turn?: { id?: string } };
                  if (!started.turn?.id) throw Error("Queued turn not confirmed");
                  return { accepted: true };
                }
                return {
                  accepted: false,
                  code: "remote/steer-unavailable",
                  message: "Remote peer does not support steering queued messages.",
                };
              }
              if (
                (hostCode === -32072 && message === "Queued message not found") ||
                (hostCode === -32602 && message === "Queued message is no longer available") ||
                (hostCode === -32600 && message === `queued submission not found: ${a.itemId}`)
              ) {
                return {
                  accepted: false,
                  code: "session/queue-item-not-found",
                  message: "Queued message no longer pending",
                };
              }
              if (
                hostCode === -32072 &&
                (message === "Queued message is already starting" ||
                  message === "Another queued message is already starting")
              ) {
                return {
                  accepted: false,
                  code: "session/queue-item-starting",
                  message,
                };
              }
              if (hostCode === -32090 || hostCode === -32095) {
                throw new RpcError("remote/outcome-unknown", message);
              }
            }
            throw error;
          }
        }
        if (a.kind === "steer" && external && !thread.codexhostSupportsStrictSteer)
          return {
            accepted: false,
            code: "remote/steer-unavailable",
            message: "Remote peer cannot confirm the target turn",
          };
        if (a.kind === "start" && a.onlyIfHead) {
          const page = (await rpc("thread/queue/list", { threadId, limit: 1 })) as {
            data: Array<{ id?: string }>;
          };
          if (page.data[0]?.id !== a.itemId) return { accepted: true };
        }
        if (a.kind === "start" || a.kind === "remove") {
          const result = (await rpc("thread/queue/" + (a.kind === "start" ? "start" : "delete"), {
            threadId,
            queuedSubmissionId: a.itemId,
          })) as { deleted?: boolean; turn?: { id?: string } };
          if (a.kind === "remove" && !result.deleted)
            return {
              accepted: false,
              code: "session/queue-item-not-found",
              message: "Queued message no longer pending",
            };
          if (a.kind === "start" && !result.turn?.id) throw Error("Queued turn not confirmed");
        } else {
          const result = (await rpc(a.kind === "steer" ? "turn/steer" : "thread/queue/add", {
            threadId,
            input: [{ type: "text", text: a.text, text_elements: [] }],
            clientUserMessageId: a.requestId,
            ...(a.kind === "steer"
              ? {
                  expectedTurnId: a.turnId,
                  ...(external ? { codexhostSteerStrictTarget: true } : {}),
                }
              : external && thread.status.type === "idle"
                ? { codexhostQueueStartIfEmpty: true }
                : {}),
          })) as {
            queuedSubmission?: { id?: string; clientUserMessageId?: string };
            turnId?: string;
            delivery?: string;
          };
          if (a.kind === "enqueue") {
            const item = result.queuedSubmission;
            if (!item?.id || item.clientUserMessageId !== a.requestId)
              throw Error("Queue admission not confirmed");
            if (!external && thread.status.type === "idle" && snapshot.queue?.items.length === 0)
              return { accepted: true, startQueuedItemId: item.id };
          } else if (
            result.turnId !== a.turnId &&
            !(external && result.delivery === "newTurn" && result.turnId)
          )
            throw Error("Steering not confirmed");
        }
        return { accepted: true };
      }
      case "interrupt":
        return rpc("turn/interrupt", { threadId, turnId: op.turnId });
      case "rename":
        return rpc("thread/name/set", { threadId, name: op.name });
      case "archive":
        return rpc(op.archived ? "thread/archive" : "thread/unarchive", base);
      case "respond":
        return post("respond", {
          threadId,
          epoch: op.epoch,
          requestId: op.requestId,
          result: op.result,
        });
      default:
        throw Error("Invalid peer operation");
    }
  }
}
