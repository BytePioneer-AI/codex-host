import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, readdir } from "node:fs/promises";
import path from "node:path";
import type { StoredThreadRecordV1 } from "@codexhost/mapping-store";
import {
  SIDEBAR_BROWSER_BRIDGE_DESCRIPTOR_FILE,
  SIDEBAR_BROWSER_BRIDGE_DIR,
  SIDEBAR_BROWSER_BRIDGE_ROUTE,
  hostThreadIdSchema,
  jsonObjectSchema,
  sidebarBrowserBridgeCommandSchema,
  sidebarBrowserBridgeDescriptorSchema,
  sidebarBrowserBridgeRequestSchema,
  sidebarBrowserBridgeResponseSchema,
  type GroupRoom,
  type HarnessId,
  type JsonObject,
  type JsonValue,
  type SidebarBrowserBridgeCommand,
  type SidebarBrowserBridgeDescriptor,
  type SidebarBrowserBridgeRequest,
  type SidebarBrowserErrorCode,
  type SidebarBrowserInlineFile,
} from "@codexhost/shared-contracts";

import { DelegationControlError, type DelegationCallerAuthContext } from "./delegation-types.js";
import { readPeerDelegationBridges } from "./remote-peer-delegation.js";
import { clientOrigin, originClientName } from "./external-client-origin.js";
import { codexhostDataDirectory } from "./external-clients.js";

export const SIDEBAR_BROWSER_CONTROL_ROUTE = "/v1/browser/command";
const DEFAULT_BRIDGE_TIMEOUT_MS = 65_000;
const MAX_BRIDGE_TIMEOUT_MS = 120_000;
const BRIDGE_HTTP_TIMEOUT_HEADROOM_MS = 15_000;
const MAX_BRIDGE_DESCRIPTOR_BYTES = 4096;

/** Compute HTTP client timeout with headroom above the command's own timeout so settle/observation finish cleanly. */
export function resolveBridgeHttpTimeoutMs(
  payload: Pick<SidebarBrowserBridgeRequest, "timeoutMs" | "params">,
  explicitClientTimeoutMs?: number,
): number {
  if (explicitClientTimeoutMs !== undefined) {
    return Math.max(
      1,
      Math.min(explicitClientTimeoutMs, MAX_BRIDGE_TIMEOUT_MS + BRIDGE_HTTP_TIMEOUT_HEADROOM_MS),
    );
  }
  const paramTimeout =
    typeof payload.params?.timeoutMs === "number" && Number.isFinite(payload.params.timeoutMs)
      ? payload.params.timeoutMs
      : undefined;
  const commandTimeout = payload.timeoutMs ?? paramTimeout;
  if (commandTimeout !== undefined) {
    return Math.min(
      MAX_BRIDGE_TIMEOUT_MS + BRIDGE_HTTP_TIMEOUT_HEADROOM_MS,
      Math.max(1, Math.floor(commandTimeout)) + BRIDGE_HTTP_TIMEOUT_HEADROOM_MS,
    );
  }
  return DEFAULT_BRIDGE_TIMEOUT_MS;
}

export class SidebarBrowserBridgeClientError extends Error {
  constructor(
    readonly code: SidebarBrowserErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "SidebarBrowserBridgeClientError";
  }
}

export interface SidebarBrowserThreadMetadata {
  readonly roleName?: string | undefined;
  readonly groupMemberDisplayName?: string | undefined;
  readonly harnessDisplayName?: string | undefined;
  readonly originHostId?: string | undefined;
}

export interface SidebarBrowserControlApi {
  activeNativeThreadIds?(): readonly string[] | Promise<readonly string[]>;
  resolveThreadMetadata?(
    threadId: string,
  ): SidebarBrowserThreadMetadata | null | Promise<SidebarBrowserThreadMetadata | null>;
  resolveExecutionHostId?(threadId: string): string | undefined;
  forwardRemote?(
    request: SidebarBrowserBridgeRequest,
    options?: { readonly signal?: AbortSignal | undefined },
  ): Promise<SidebarBrowserBridgeCommandResult>;
}

export interface SidebarBrowserBridgeCommandResult {
  readonly ok: true;
  readonly value: JsonValue;
  readonly inlineFile?: SidebarBrowserInlineFile | undefined;
  readonly inlineFiles?: readonly SidebarBrowserInlineFile[] | undefined;
}

export interface SidebarBrowserBridgeClientOptions {
  readonly environment?: NodeJS.ProcessEnv | undefined;
  readonly dataDirectory?: string | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly isProcessAlive?: ((pid: number) => boolean) | undefined;
  readonly timeoutMs?: number | undefined;
}

function isLoopbackBridgeEndpoint(endpoint: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:") return false;
  if (
    parsed.username ||
    parsed.password ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash
  ) {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  return host === "127.0.0.1" || host === "[::1]" || host === "::1" || host === "localhost";
}

function defaultIsProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function normalizeOriginHostId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 256 || /[\u0000-\u0020\u007f]/u.test(trimmed)) return undefined;
  return trimmed;
}

/**
 * Resolve the display label shown in the sidebar browser HUD:
 * 1) Bound Role name -> 2) Group Room member displayName -> 3) Harness display name.
 */
export function resolveSidebarBrowserAgentLabel(
  meta:
    | {
        readonly roleName?: string | undefined;
        readonly groupMemberDisplayName?: string | undefined;
        readonly harnessDisplayName?: string | undefined;
        readonly fallback?: string | undefined;
      }
    | null
    | undefined,
  fallback?: string | undefined,
): string | undefined {
  const candidates = [
    meta?.roleName,
    meta?.groupMemberDisplayName,
    meta?.harnessDisplayName,
    meta?.fallback,
    fallback,
  ];
  for (const candidate of candidates) {
    const trimmed = candidate?.trim();
    if (trimmed) return trimmed.slice(0, 256);
  }
  return undefined;
}

/** Build a Host-backed resolver for `agentLabel` and `originHostId` without bloating `AppServerHost`. */
export function createHostSidebarBrowserMetadataResolver(
  repository: {
    find(
      threadId: ReturnType<typeof hostThreadIdSchema.parse>,
    ): Promise<Pick<StoredThreadRecordV1, "harnessId" | "roleSnapshot"> | null>;
    getOfficialRoleSnapshot(threadId: string): Promise<{ name: string } | null>;
    listGroupRooms(): Promise<readonly GroupRoom[]>;
  },
  harnessDisplayLabel: (harnessId: HarnessId) => string,
  executionHostId: (threadId: string) => string | undefined,
): (threadId: string) => Promise<SidebarBrowserThreadMetadata> {
  return async (threadId: string): Promise<SidebarBrowserThreadMetadata> => {
    const parsedId = hostThreadIdSchema.safeParse(threadId);
    const external = parsedId.success
      ? await repository.find(parsedId.data).catch(() => null)
      : null;
    const officialRole = external
      ? null
      : await repository.getOfficialRoleSnapshot(threadId).catch(() => null);
    const roleName = external?.roleSnapshot?.name ?? officialRole?.name;
    const harnessDisplayName = external ? harnessDisplayLabel(external.harnessId) : "Codex";
    let groupMemberDisplayName: string | undefined;
    const rooms = await repository.listGroupRooms().catch(() => [] as readonly GroupRoom[]);
    for (const room of rooms) {
      const member = room.members.find(
        (entry) =>
          entry.status !== "removed" && entry.hostId === undefined && entry.threadId === threadId,
      );
      if (member?.displayName?.trim()) {
        groupMemberDisplayName = member.displayName.trim();
        break;
      }
    }
    const originHostId = executionHostId(threadId);
    return {
      ...(roleName ? { roleName } : {}),
      ...(groupMemberDisplayName ? { groupMemberDisplayName } : {}),
      ...(harnessDisplayName ? { harnessDisplayName } : {}),
      ...(originHostId ? { originHostId } : {}),
    };
  };
}

export function sidebarBrowserBridgeDescriptorPath(
  options: {
    readonly dataDirectory?: string | undefined;
    readonly environment?: NodeJS.ProcessEnv | undefined;
  } = {},
): string {
  const dataDir =
    options.dataDirectory ?? codexhostDataDirectory(options.environment ?? process.env);
  return path.join(dataDir, SIDEBAR_BROWSER_BRIDGE_DESCRIPTOR_FILE);
}

export function sidebarBrowserBridgeDirectory(
  options: {
    readonly dataDirectory?: string | undefined;
    readonly environment?: NodeJS.ProcessEnv | undefined;
  } = {},
): string {
  const dataDir =
    options.dataDirectory ?? codexhostDataDirectory(options.environment ?? process.env);
  return path.join(dataDir, SIDEBAR_BROWSER_BRIDGE_DIR);
}

async function readBridgeDescriptorFile(
  filePath: string,
  alive: (pid: number) => boolean,
): Promise<SidebarBrowserBridgeDescriptor | undefined> {
  let handle;
  try {
    handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const info = await handle.stat();
    if (!info.isFile() || info.size <= 0 || info.size > MAX_BRIDGE_DESCRIPTOR_BYTES) {
      return undefined;
    }
    if (process.platform !== "win32" && typeof process.getuid === "function") {
      if (info.uid !== process.getuid() || (info.mode & 0o077) !== 0) {
        return undefined;
      }
    }
    const raw = await handle.readFile({ encoding: "utf8" });
    const parsed = sidebarBrowserBridgeDescriptorSchema.safeParse(JSON.parse(raw));
    if (
      !parsed.success ||
      !isLoopbackBridgeEndpoint(parsed.data.endpoint) ||
      !alive(parsed.data.pid)
    ) {
      return undefined;
    }
    return parsed.data;
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Discover and validate live sidebar browser bridge descriptors from per-instance files under
 * `<codexhostDataDir>/sidebar-browser-bridges/` and the legacy single file
 * `<codexhostDataDir>/sidebar-browser-bridge.json`, deduplicated by `instanceId` and ordered
 * newest-first.
 */
export async function readSidebarBrowserBridgeDescriptors(
  options: {
    readonly dataDirectory?: string | undefined;
    readonly environment?: NodeJS.ProcessEnv | undefined;
    readonly isProcessAlive?: ((pid: number) => boolean) | undefined;
  } = {},
): Promise<SidebarBrowserBridgeDescriptor[]> {
  const alive = options.isProcessAlive ?? defaultIsProcessAlive;
  const dir = sidebarBrowserBridgeDirectory(options);
  const legacyPath = sidebarBrowserBridgeDescriptorPath(options);

  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    names = [];
  }
  const candidates = names.filter((name) => name.startsWith("bridge-") && name.endsWith(".json"));
  const [perInstance, legacy] = await Promise.all([
    Promise.all(candidates.map((name) => readBridgeDescriptorFile(path.join(dir, name), alive))),
    readBridgeDescriptorFile(legacyPath, alive),
  ]);

  const byInstanceId = new Map<string, SidebarBrowserBridgeDescriptor>();
  for (const descriptor of perInstance) {
    if (descriptor) byInstanceId.set(descriptor.instanceId, descriptor);
  }
  if (legacy && !byInstanceId.has(legacy.instanceId)) {
    byInstanceId.set(legacy.instanceId, legacy);
  }
  return [...byInstanceId.values()].sort((left, right) => right.startedAt - left.startedAt);
}

/**
 * Discover and validate the preferred live sidebar browser bridge descriptor (newest live
 * per-instance descriptor or legacy single-file descriptor).
 */
export async function readSidebarBrowserBridgeDescriptor(
  options: {
    readonly dataDirectory?: string | undefined;
    readonly environment?: NodeJS.ProcessEnv | undefined;
    readonly isProcessAlive?: ((pid: number) => boolean) | undefined;
  } = {},
): Promise<SidebarBrowserBridgeDescriptor | undefined> {
  return (await readSidebarBrowserBridgeDescriptors(options))[0];
}

async function resolveSidebarBrowserCaller(
  body: Record<string, unknown>,
  callerAuth: DelegationCallerAuthContext | undefined,
  api: SidebarBrowserControlApi | undefined,
  environment: NodeJS.ProcessEnv,
): Promise<{
  readonly callerThreadId: string;
  readonly agentLabel?: string | undefined;
  readonly originHostId: string;
}> {
  const envOriginHostId = normalizeOriginHostId(environment.CODEXHOST_ORIGIN_HOST_ID);
  if (callerAuth?.kind === "external-client") {
    return {
      callerThreadId: clientOrigin(callerAuth.client),
      agentLabel: callerAuth.client,
      originHostId: envOriginHostId ?? "local",
    };
  }
  if (!callerAuth) {
    throw new SidebarBrowserBridgeClientError(
      "CALLER_THREAD_AMBIGUOUS",
      "Authenticated caller Thread identity is required for sidebar browser commands.",
    );
  }
  let callerThreadId: string | undefined;
  let defaultHarnessFallback: string | undefined;
  if (callerAuth.boundThreadId) {
    callerThreadId = callerAuth.boundThreadId;
  } else {
    defaultHarnessFallback = "Codex";
    const requested =
      typeof body.callerThreadId === "string" && body.callerThreadId.trim()
        ? body.callerThreadId.trim()
        : undefined;
    const tracked = typeof api?.activeNativeThreadIds === "function";
    const activeIds = new Set(tracked ? await api.activeNativeThreadIds!() : []);
    if (requested) {
      if (tracked && !activeIds.has(requested)) {
        throw new SidebarBrowserBridgeClientError(
          "CALLER_THREAD_AMBIGUOUS",
          activeIds.size > 1
            ? "Multiple native Codex Threads are active and CODEX_THREAD_ID did not match an active Thread."
            : "CODEX_THREAD_ID did not match an active native Codex Thread.",
        );
      }
      callerThreadId = requested;
    } else if (tracked && activeIds.size === 1) {
      callerThreadId = [...activeIds][0];
    } else {
      throw new SidebarBrowserBridgeClientError(
        "CALLER_THREAD_AMBIGUOUS",
        activeIds.size > 1
          ? "Multiple native Codex Threads are active; set CODEX_THREAD_ID to disambiguate the calling Thread."
          : "Could not determine the calling native Codex Thread; ensure CODEX_THREAD_ID is available.",
      );
    }
  }
  const meta = callerThreadId
    ? await Promise.resolve(api?.resolveThreadMetadata?.(callerThreadId)).catch(() => null)
    : null;
  const agentLabel = resolveSidebarBrowserAgentLabel(meta, defaultHarnessFallback);
  const originHostId =
    normalizeOriginHostId(meta?.originHostId) ??
    normalizeOriginHostId(
      callerThreadId ? api?.resolveExecutionHostId?.(callerThreadId) : undefined,
    ) ??
    envOriginHostId ??
    "local";
  return {
    callerThreadId: callerThreadId!,
    ...(agentLabel ? { agentLabel } : {}),
    originHostId,
  };
}

async function sendBridgeHttpRequest(
  descriptor: { readonly endpoint: string; readonly token: string },
  payload: SidebarBrowserBridgeRequest,
  options: {
    readonly fetchImpl?: typeof fetch | undefined;
    readonly signal?: AbortSignal | undefined;
    readonly timeoutMs?: number | undefined;
  },
): Promise<{ readonly status: number; readonly result?: SidebarBrowserBridgeCommandResult }> {
  if (options.signal?.aborted) {
    throw new SidebarBrowserBridgeClientError(
      "ACTION_FAILED",
      "Sidebar browser command was aborted before reaching the bridge.",
      { aborted: true },
    );
  }
  const timeoutMs = resolveBridgeHttpTimeoutMs(payload, options.timeoutMs);
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
  let response: Response;
  try {
    response = await (options.fetchImpl ?? fetch)(
      new URL(SIDEBAR_BROWSER_BRIDGE_ROUTE, descriptor.endpoint),
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${descriptor.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
        redirect: "error",
        signal,
      },
    );
  } catch (error) {
    if (options.signal?.aborted) {
      throw new SidebarBrowserBridgeClientError(
        "ACTION_FAILED",
        "Sidebar browser command was aborted because the caller disconnected.",
        { aborted: true },
      );
    }
    if (timeoutSignal.aborted) {
      throw new SidebarBrowserBridgeClientError(
        "ACTION_TIMEOUT",
        `Sidebar browser command timed out after ${timeoutMs}ms.`,
        { timedOut: true, timeoutMs },
      );
    }
    // Only a refused connection proves that the bridge could not have executed the command.
    const cause = error instanceof Error ? error.cause : undefined;
    if (cause && typeof cause === "object" && "code" in cause && cause.code === "ECONNREFUSED") {
      return { status: 503 };
    }
    throw new SidebarBrowserBridgeClientError(
      "SIDEBAR_BROWSER_UNAVAILABLE",
      "Sidebar browser bridge is unreachable. Ensure CodexHost Web or Desktop Shell is running.",
      { cause: error instanceof Error ? error.message : String(error) },
    );
  }
  if (response.status === 404) {
    await response.body?.cancel();
    return { status: 404 };
  }
  let raw: unknown;
  try {
    raw = await response.json();
  } catch (error) {
    throw new SidebarBrowserBridgeClientError(
      "SIDEBAR_BROWSER_UNAVAILABLE",
      `Sidebar browser bridge returned an unreadable response (HTTP ${response.status}).`,
      { status: response.status, cause: error instanceof Error ? error.message : String(error) },
    );
  }
  const parsed = sidebarBrowserBridgeResponseSchema.safeParse(raw);
  if (!parsed.success) {
    throw new SidebarBrowserBridgeClientError(
      "ACTION_FAILED",
      "Sidebar browser bridge returned an invalid response envelope.",
    );
  }
  if (!parsed.data.ok) {
    throw new SidebarBrowserBridgeClientError(
      parsed.data.error.code,
      parsed.data.error.message,
      parsed.data.error.details,
    );
  }
  return {
    status: response.status,
    result: {
      ok: true,
      value: parsed.data.value,
      ...(parsed.data.inlineFile ? { inlineFile: parsed.data.inlineFile } : {}),
      ...(parsed.data.inlineFiles ? { inlineFiles: parsed.data.inlineFiles } : {}),
    },
  };
}

/** The local Web process owns inbound Hub connections, independently of its browser. */
export async function forwardPeerBrowserRequest(
  environment: NodeJS.ProcessEnv,
  payload: SidebarBrowserBridgeRequest,
  signal?: AbortSignal,
): Promise<SidebarBrowserBridgeCommandResult> {
  if (!originClientName(payload.callerThreadId)) {
    for (const descriptor of await readPeerDelegationBridges(environment)) {
      try {
        const response = await sendBridgeHttpRequest(descriptor, payload, { signal });
        if (response.result) return response.result;
      } catch (error) {
        if (
          error instanceof SidebarBrowserBridgeClientError &&
          error.code === "SIDEBAR_BROWSER_UNAVAILABLE" &&
          error.details?.notDispatched === true
        ) {
          continue;
        }
        throw error;
      }
    }
  }
  throw new SidebarBrowserBridgeClientError(
    "SIDEBAR_BROWSER_UNAVAILABLE",
    "No connected sidebar browser Hub is available.",
  );
}

/**
 * Forward an authenticated Host Runtime sidebar browser request to the active Web Server
 * Loopback Bridge (or an optional remote Peer Hub forwarder).
 */
export async function forwardSidebarBrowserBridgeRequest(
  payload: SidebarBrowserBridgeRequest,
  options: SidebarBrowserBridgeClientOptions & {
    readonly signal?: AbortSignal | undefined;
    readonly forwardRemote?: SidebarBrowserControlApi["forwardRemote"];
  } = {},
): Promise<SidebarBrowserBridgeCommandResult> {
  const validated = sidebarBrowserBridgeRequestSchema.safeParse(payload);
  if (!validated.success) {
    throw new SidebarBrowserBridgeClientError(
      "INVALID_ARGUMENT",
      validated.error.issues[0]?.message ?? "Invalid sidebar browser bridge request",
    );
  }
  const environment = options.environment ?? process.env;
  const descriptors = await readSidebarBrowserBridgeDescriptors({
    dataDirectory: options.dataDirectory,
    environment,
    isProcessAlive: options.isProcessAlive,
  });
  for (const descriptor of descriptors) {
    const response = await sendBridgeHttpRequest(descriptor, validated.data, options);
    if (response.result) return response.result;
  }
  if (options.forwardRemote) {
    return options.forwardRemote(validated.data, { signal: options.signal });
  }
  throw new SidebarBrowserBridgeClientError(
    "SIDEBAR_BROWSER_UNAVAILABLE",
    "Sidebar browser is unavailable. Start CodexHost Web or Desktop Shell so the sidebar browser bridge is active.",
  );
}

/** Route handler for `POST /v1/browser/command` in `delegation-control-server.ts`. */
export async function routeSidebarBrowserControlRequest(input: {
  readonly api?: SidebarBrowserControlApi | undefined;
  readonly body: Record<string, unknown>;
  readonly callerAuth?: DelegationCallerAuthContext | undefined;
  readonly environment?: NodeJS.ProcessEnv | undefined;
  readonly dataDirectory?: string | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly isProcessAlive?: ((pid: number) => boolean) | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<SidebarBrowserBridgeCommandResult> {
  const commandParsed = sidebarBrowserBridgeCommandSchema.safeParse(input.body.command);
  if (!commandParsed.success) {
    throw new SidebarBrowserBridgeClientError(
      "INVALID_ARGUMENT",
      "command must be a valid sidebar browser subcommand",
    );
  }
  const command: SidebarBrowserBridgeCommand = commandParsed.data;
  let params: JsonObject | undefined;
  if (input.body.params !== undefined) {
    const parsedParams = jsonObjectSchema.safeParse(input.body.params);
    if (!parsedParams.success) {
      throw new SidebarBrowserBridgeClientError("INVALID_ARGUMENT", "params must be a JSON object");
    }
    params = parsedParams.data;
  }
  let timeoutMs: number | undefined;
  if (input.body.timeoutMs !== undefined) {
    if (
      typeof input.body.timeoutMs !== "number" ||
      !Number.isSafeInteger(input.body.timeoutMs) ||
      input.body.timeoutMs < 1 ||
      input.body.timeoutMs > MAX_BRIDGE_TIMEOUT_MS
    ) {
      throw new SidebarBrowserBridgeClientError(
        "INVALID_ARGUMENT",
        `timeoutMs must be an integer between 1 and ${MAX_BRIDGE_TIMEOUT_MS}`,
      );
    }
    timeoutMs = input.body.timeoutMs;
  }
  let requestId: string | undefined;
  if (input.body.requestId !== undefined) {
    if (
      typeof input.body.requestId !== "string" ||
      input.body.requestId.length < 1 ||
      input.body.requestId.length > 128
    ) {
      throw new SidebarBrowserBridgeClientError(
        "INVALID_ARGUMENT",
        "requestId must be a non-empty string up to 128 characters",
      );
    }
    requestId = input.body.requestId;
  }
  const environment = input.environment ?? process.env;
  const caller = await resolveSidebarBrowserCaller(
    input.body,
    input.callerAuth,
    input.api,
    environment,
  );
  if (
    command === "run-code" &&
    (input.callerAuth?.kind === "external-client" ||
      originClientName(caller.callerThreadId) !== undefined)
  ) {
    throw new DelegationControlError(
      "FORBIDDEN",
      "browser run-code is only permitted inside a managed CodexHost session",
    );
  }
  return forwardSidebarBrowserBridgeRequest(
    {
      requestId: requestId ?? randomUUID(),
      callerThreadId: caller.callerThreadId,
      ...(caller.agentLabel ? { agentLabel: caller.agentLabel } : {}),
      originHostId: caller.originHostId,
      command,
      ...(params ? { params } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    },
    {
      environment,
      dataDirectory: input.dataDirectory,
      fetchImpl: input.fetchImpl,
      isProcessAlive: input.isProcessAlive,
      signal: input.signal,
      forwardRemote: input.api?.forwardRemote,
    },
  );
}
