import { LOCAL_CLI_CLIENT_NAME } from "./external-clients.js";
import type { UpdateRecoveryStatusProbe } from "./delegation-watch-notifications.js";
import { watchSetRecord } from "./delegation-watch-set.js";
import type { DelegationWatchSetStore } from "./delegation-watch-set-store.js";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type { JsonObject, JsonValue } from "@codexhost/protocol-core";
import {
  isDesktopSshHostId,
  PEER_DELEGATION_MAX_HOPS,
  jsonValueSchema,
  peerWatchNudgeParamsSchema,
  type PeerDelegationHostsResult,
  type PeerDelegationOperation,
  type SessionsRecycleResult,
} from "@codexhost/shared-contracts";
import { ClientChannelRequestError } from "./client-channel-error.js";

import {
  getCallerAuthContext,
  DelegationControlError,
  type DelegationCallerAuthContext,
  type DelegationControlApi,
  type DelegationControlRegistration,
  type DelegationStartInput,
  type DelegationStartResult,
  type DelegationThreadListResult,
  type DelegationThreadSnapshot,
  type DelegationWatchApi,
  type HarnessAccountCliListInput,
  type HarnessAccountCliListResult,
  type HarnessInspectInput,
  type HarnessInspectResult,
  type HarnessListInput,
  type HarnessListResult,
  type HarnessRecycleInput,
  type PersistedDelegationLookup,
  type ThreadAnswerInput,
  type ThreadAnswerResult,
  type ThreadCancelInput,
  type ThreadCancelResult,
  type ThreadRenameInput,
  type ThreadRenameResult,
  type DelegationThreadListItem,
  type ThreadListInput,
  type ThreadReadInput,
  type ThreadSendInput,
  type ThreadMailInput,
  type ThreadSendResult,
  type ThreadWaitInput,
  type ThreadUnwatchInput,
  type ThreadWatchInput,
  type ThreadWatchAllInput,
  type WatchSetLookup,
} from "./delegation-types.js";
import {
  isMergedListCursor,
  listSortSeconds,
  mergeThreadListPages,
} from "./delegation-thread-list-merge.js";
import { withinCwdPrefix } from "./delegation-thread-list-details.js";
import { DelegationWatchService, type ClientEventSink } from "./delegation-watch.js";
import type { DelegationWatchStore } from "./delegation-watch-store.js";
import { clientOrigin, isPeerOrigin, isSyntheticOrigin } from "./external-client-origin.js";
import { interruptAndSend } from "./delegation-interrupt-send.js";
import { threadRoleFields } from "./role-threads.js";
import {
  forwardPeerBrowserRequest,
  type SidebarBrowserControlApi,
} from "./sidebar-browser-bridge-client.js";
import { validateThreadExportInput, type ThreadExportInput } from "./delegation-thread-export.js";
import type { PeerStartIdempotencyStore } from "./peer-start-idempotency-store.js";
import { mergeRefs, normalizeRefs, type ThreadRefsStore } from "./thread-refs.js";
import {
  dispatchPeerDelegationRequest,
  isRemoteHostId,
  isRemotePeerHostId,
  parseThreadReferenceInput,
  raceWithAbort,
  remoteNextHints,
  remoteThreadLink,
  waitRemotePeerThread,
  type RemotePeerCallOptions,
  type RemotePeerDelegationClient,
} from "./remote-peer-delegation.js";

const REF_CURSOR_PREFIX = "ref:";
const CWD_PREFIX_CURSOR_PREFIX = "cwd-prefix:";
const MAX_LINEAGE_DEPTH = 64;
const MAX_PEER_START_CACHE = 500;

function encodeCwdPrefixCursor(cwdPrefix: string, cursor: string): string {
  return `${CWD_PREFIX_CURSOR_PREFIX}${Buffer.from(
    JSON.stringify({ cwdPrefix, cursor }),
    "utf8",
  ).toString("base64url")}`;
}

function isCwdPrefixCursor(cursor: string): boolean {
  return cursor.startsWith(CWD_PREFIX_CURSOR_PREFIX);
}

function decodeCwdPrefixCursor(cursor: string, expectedCwdPrefix: string): string {
  if (!isCwdPrefixCursor(cursor)) {
    throw new DelegationControlError(
      "INVALID_ARGUMENT",
      "List cursor does not match the current query",
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(
      Buffer.from(cursor.slice(CWD_PREFIX_CURSOR_PREFIX.length), "base64url").toString("utf8"),
    );
  } catch {
    throw new DelegationControlError("INVALID_ARGUMENT", "List cursor is invalid");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new DelegationControlError("INVALID_ARGUMENT", "List cursor is invalid");
  }
  const parsed = value as { cwdPrefix?: unknown; cursor?: unknown };
  if (
    typeof parsed.cwdPrefix !== "string" ||
    typeof parsed.cursor !== "string" ||
    parsed.cursor.length === 0
  ) {
    throw new DelegationControlError("INVALID_ARGUMENT", "List cursor is invalid");
  }
  if (parsed.cwdPrefix !== expectedCwdPrefix) {
    throw new DelegationControlError(
      "INVALID_ARGUMENT",
      "List cursor does not match the current query",
    );
  }
  return parsed.cursor;
}

/** Adds references to a result only when there are some, so existing output stays unchanged. */
function withRefs<T extends object>(value: T, refs: readonly string[]): T {
  return refs.length > 0 ? { ...value, refs: [...refs] } : value;
}

function only<T>(values: readonly T[], message: string): T {
  const value = values.length === 1 ? values[0] : undefined;
  if (!value) {
    throw new DelegationControlError("PARENT_THREAD_AMBIGUOUS", message, {
      matchingRuntimeCount: values.length,
    });
  }
  return value;
}

export class DelegationControlRegistry implements DelegationControlApi, DelegationWatchApi {
  readonly #registrations = new Set<DelegationControlRegistration>();
  // Changes whenever the session set changes, so a merged list cursor cannot outlive it. The
  // instance id keeps a cursor from matching a rebuilt Registry at the same count.
  readonly #instanceId = randomUUID();
  #registrationGeneration = 0;
  #harnessCatalog: DelegationControlRegistration | undefined;
  // Watches sit above the sessions so either end may belong to any registered session.

  readonly #watchService: DelegationWatchService;

  readonly #diagnose: ((error: unknown) => void) | undefined;
  readonly #remoteRead:
    ((input: ThreadReadInput) => ReturnType<DelegationControlApi["read"]>) | undefined;
  readonly #remotePeer: RemotePeerDelegationClient | undefined;
  readonly #peerStartStore: PeerStartIdempotencyStore | undefined;
  readonly #remoteWaitPollIntervalsMs: readonly number[] | undefined;
  readonly #remoteOriginHops = new Map<string, number>();
  readonly #peerStartLocks = new Map<string, Promise<unknown>>();
  readonly #peerStartCache = new Map<
    string,
    { configHash: string; rawConfigHash?: string; result: unknown }
  >();
  readonly #refs: ThreadRefsStore | undefined;
  readonly #environment: NodeJS.ProcessEnv | undefined;

  constructor(
    options: {
      diagnose?: (error: unknown) => void;
      remoteRead?: (input: ThreadReadInput) => ReturnType<DelegationControlApi["read"]>;
      remotePeer?: RemotePeerDelegationClient;
      peerStartStore?: PeerStartIdempotencyStore;
      remoteWaitPollIntervalsMs?: readonly number[];
      watchSetStore?: DelegationWatchSetStore;
      watchStore?: DelegationWatchStore;
      watchOptions?: {
        pollIntervalMs?: number;
        remotePollIntervalMs?: number;
        remoteReadTimeoutMs?: number;
        unreadableGraceMs?: number;
        remoteUnreadableGraceMs?: number;
      };
      refs?: ThreadRefsStore;
      clientEvents?: ClientEventSink;
      environment?: NodeJS.ProcessEnv;
    } = {},
  ) {
    this.#diagnose = options.diagnose;
    this.#remoteRead = options.remoteRead;
    this.#remotePeer = options.remotePeer;
    this.#peerStartStore = options.peerStartStore;
    this.#remoteWaitPollIntervalsMs = options.remoteWaitPollIntervalsMs;
    this.#refs = options.refs;
    this.#environment = options.environment;
    this.#watchService = new DelegationWatchService(this, {
      ...(options.watchOptions ?? {}),
      ...(options.watchSetStore ? { setStore: options.watchSetStore } : {}),
      readRemote: (hostId, threadId, callOptions, range) =>
        this.#readRemotePeerVerified(hostId, threadId, callOptions, range),
      ...(options.diagnose ? { diagnose: options.diagnose } : {}),
      ...(options.watchStore ? { store: options.watchStore } : {}),
      ...(options.clientEvents ? { clientEvents: options.clientEvents } : {}),
    });
  }

  beginWatchRebind(sourceThreadId: string) {
    return this.#watchService.beginWatchRebind(sourceThreadId);
  }

  /** Record the inbound remote-delegation hop depth for a locally executing Thread. */
  markRemoteOriginThread(threadId: string, hopCount = 1): void {
    this.#remoteOriginHops.set(threadId, hopCount);
  }

  remoteOriginHopCount(threadId: string | undefined): number {
    if (!threadId) return 0;
    if (isPeerOrigin(threadId)) return PEER_DELEGATION_MAX_HOPS;
    return this.#remoteOriginHops.get(threadId) ?? 0;
  }

  async #inspectLineage(
    threadId: string | undefined,
  ): Promise<
    | { readonly kind: "local" }
    | { readonly kind: "remote"; readonly hops: number }
    | { readonly kind: "unverified"; readonly reason: string }
  > {
    if (!threadId) return { kind: "local" };
    const direct = this.remoteOriginHopCount(threadId);
    if (direct > 0) return { kind: "remote", hops: direct };
    let current: string | undefined = threadId;
    const visited = new Set<string>();
    for (let depth = 0; depth < MAX_LINEAGE_DEPTH && current; depth += 1) {
      if (visited.has(current)) {
        return { kind: "unverified", reason: "Caller Thread delegation lineage contains a cycle" };
      }
      visited.add(current);
      if (isPeerOrigin(current)) {
        this.markRemoteOriginThread(threadId, PEER_DELEGATION_MAX_HOPS);
        return { kind: "remote", hops: PEER_DELEGATION_MAX_HOPS };
      }
      const cached = this.#remoteOriginHops.get(current);
      if (cached && cached > 0) {
        this.markRemoteOriginThread(threadId, cached);
        return { kind: "remote", hops: cached };
      }
      let parent: string | undefined;
      try {
        parent = await this.#lookupDelegationParent(current);
      } catch (error) {
        this.#diagnose?.(error);
        return {
          kind: "unverified",
          reason: "Caller Thread delegation lineage could not be verified",
        };
      }
      if (!parent) return { kind: "local" };
      current = parent;
    }
    if (current) {
      if (isPeerOrigin(current)) {
        this.markRemoteOriginThread(threadId, PEER_DELEGATION_MAX_HOPS);
        return { kind: "remote", hops: PEER_DELEGATION_MAX_HOPS };
      }
      return {
        kind: "unverified",
        reason: "Caller Thread delegation lineage exceeded maximum verification depth",
      };
    }
    return { kind: "local" };
  }

  /**
   * Resolve the remote-delegation hop depth of `threadId` for cross-host outbound checks.
   * Fails closed (throws `FORBIDDEN`) if ancestry lookup errors, forms a cycle, or exceeds
   * `MAX_LINEAGE_DEPTH`.
   */
  async resolveRemoteOriginHopCount(threadId: string | undefined): Promise<number> {
    const lineage = await this.#inspectLineage(threadId);
    if (lineage.kind === "remote") return lineage.hops;
    if (lineage.kind === "unverified") {
      throw new DelegationControlError("FORBIDDEN", lineage.reason);
    }
    return 0;
  }

  async #lookupDelegationParent(threadId: string): Promise<string | undefined> {
    const ordered = this.#harnessCatalog
      ? [
          this.#harnessCatalog,
          ...[...this.#registrations].filter((reg) => reg !== this.#harnessCatalog),
        ]
      : [...this.#registrations];
    for (const registration of ordered) {
      if (!registration.delegationParent) continue;
      const parent = await registration.delegationParent(threadId);
      if (parent) return parent;
    }
    return undefined;
  }

  async #findPersistedDelegationByRequest(
    requestId: string,
  ): Promise<PersistedDelegationLookup | null> {
    const ordered = this.#harnessCatalog
      ? [
          this.#harnessCatalog,
          ...[...this.#registrations].filter((reg) => reg !== this.#harnessCatalog),
        ]
      : [...this.#registrations];
    for (const registration of ordered) {
      if (!registration.findDelegationByRequest) continue;
      const match = await registration.findDelegationByRequest(requestId).catch(() => null);
      if (match) return match;
    }
    return null;
  }

  async #runSerializedPeerStart<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.#peerStartLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.catch(() => undefined).then(() => current);
    this.#peerStartLocks.set(key, tail);
    await previous.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (this.#peerStartLocks.get(key) === tail) {
        this.#peerStartLocks.delete(key);
      }
    }
  }

  async #collectActiveNativeThreadIds(): Promise<{ tracked: boolean; ids: Set<string> }> {
    let tracked = false;
    const ids = new Set<string>();
    for (const registration of this.#registrations) {
      if (!registration.activeNativeThreadIds) continue;
      tracked = true;
      const active = await registration.activeNativeThreadIds();
      for (const id of active) ids.add(id);
    }
    return { tracked, ids };
  }

  /**
   * Verify the caller's identity and 1-hop eligibility before issuing any outbound remote request.
   * External Harnesses authenticate with per-Thread HMAC tokens; the shared Runtime token is
   * restricted strictly to active native Codex Threads when tracked.
   */
  async #verifyRemoteCaller(
    authContext: DelegationCallerAuthContext | undefined,
    bodyCallerThreadId: string | undefined,
    hostId: string,
  ): Promise<string | undefined> {
    if (authContext?.kind === "external-client") {
      return undefined;
    }
    if (authContext?.kind === "agent") {
      if (authContext.boundThreadId) {
        if (
          (await this.resolveRemoteOriginHopCount(authContext.boundThreadId)) >=
          PEER_DELEGATION_MAX_HOPS
        ) {
          throw new DelegationControlError(
            "FORBIDDEN",
            "Remote delegation from a remotely initiated Thread is not allowed (hop limit 1)",
          );
        }
        return authContext.boundThreadId;
      }
      const { tracked, ids } = await this.#collectActiveNativeThreadIds();
      let effective = bodyCallerThreadId;
      if (isRemotePeerHostId(hostId)) {
        if (!effective) {
          if (tracked && ids.size === 1) {
            effective = [...ids][0];
          } else {
            throw new DelegationControlError(
              "FORBIDDEN",
              "Caller Thread identity is required for remote peer delegation",
            );
          }
        }
        if (tracked && (!effective || !ids.has(effective))) {
          throw new DelegationControlError(
            "FORBIDDEN",
            "Shared Runtime token may only represent an active native Codex Thread",
          );
        }
      }
      if (
        effective &&
        (await this.resolveRemoteOriginHopCount(effective)) >= PEER_DELEGATION_MAX_HOPS
      ) {
        throw new DelegationControlError(
          "FORBIDDEN",
          "Remote delegation from a remotely initiated Thread is not allowed (hop limit 1)",
        );
      }
      return effective;
    }
    if (
      bodyCallerThreadId &&
      (await this.resolveRemoteOriginHopCount(bodyCallerThreadId)) >= PEER_DELEGATION_MAX_HOPS
    ) {
      throw new DelegationControlError(
        "FORBIDDEN",
        "Remote delegation from a remotely initiated Thread is not allowed (hop limit 1)",
      );
    }
    return bodyCallerThreadId;
  }

  /** Handle an authenticated inbound Peer delegation request arriving over the local Client Channel. */
  async handlePeerDelegationChannelRequest(params: unknown): Promise<{ result: JsonValue }> {
    const result = await dispatchPeerDelegationRequest(this, params, {
      normalizeStartSelection: async (input) =>
        (await this.#registrationForStart(input)).normalizeStartSelection?.(input),
      roleHarness: async (slug, input) =>
        (await this.#registrationForStart(input)).roleHarness?.(slug),
      onRemoteThreadStarted: (threadId, hopCount) => {
        this.markRemoteOriginThread(threadId, hopCount);
      },
      ...(this.#diagnose ? { diagnose: this.#diagnose } : {}),
      ...(this.#environment ? { environment: this.#environment } : {}),
      idempotency: {
        findDelegationByRequest: (requestId) => this.#findPersistedDelegationByRequest(requestId),
        runSerialized: (key, fn) => this.#runSerializedPeerStart(key, fn),
        getCachedStart: (key) => this.#peerStartCache.get(key),
        setCachedStart: (key, entry) => {
          if (this.#peerStartCache.size >= MAX_PEER_START_CACHE) {
            const oldest = this.#peerStartCache.keys().next().value;
            if (oldest !== undefined) this.#peerStartCache.delete(oldest);
          }
          this.#peerStartCache.set(key, entry);
        },
        ...(() => {
          const store = this.#peerStartStore;
          if (!store) return {};
          const {
            delete: deleteStart,
            claimWorktreeOwner,
            getWorktreeOwner,
            releaseWorktreeOwner,
          } = store;
          return {
            getPersistedStart: (requestId: string) => store.get(requestId),
            savePersistedStart: (record: Parameters<typeof store.set>[0]) => store.set(record),
            ...(deleteStart
              ? { deletePersistedStart: (requestId: string) => deleteStart.call(store, requestId) }
              : {}),
            ...(claimWorktreeOwner
              ? {
                  claimWorktreeOwner: (
                    target: { path: string; branch: string },
                    requestId: string,
                  ) => claimWorktreeOwner.call(store, target, requestId),
                }
              : {}),
            ...(getWorktreeOwner
              ? {
                  getWorktreeOwner: (target: { path: string; branch: string }) =>
                    getWorktreeOwner.call(store, target),
                }
              : {}),
            ...(releaseWorktreeOwner
              ? {
                  releaseWorktreeOwner: (
                    target: { path: string; branch: string },
                    requestId: string,
                  ) => releaseWorktreeOwner.call(store, target, requestId),
                }
              : {}),
          };
        })(),
      },
    });
    return { result: jsonValueSchema.parse(result) };
  }

  async listHosts(): Promise<PeerDelegationHostsResult> {
    if (!this.#remotePeer) return { hosts: [] };
    return this.#remotePeer.listHosts();
  }

  async #callRemotePeerVerified<T>(
    hostId: string,
    operation: PeerDelegationOperation,
    input: Record<string, unknown>,
    callOptions?: RemotePeerCallOptions,
  ): Promise<T> {
    if (!isRemotePeerHostId(hostId)) {
      throw new DelegationControlError(
        "INVALID_ARGUMENT",
        "Remote Codex Desktop Hosts support thread read only",
      );
    }
    if (!this.#remotePeer) {
      throw new DelegationControlError(
        "RUNTIME_UNREACHABLE",
        "Remote peer delegation is unavailable",
      );
    }
    const payload = jsonValueSchema.parse(input) as JsonObject;
    const request = {
      hostId,
      operation,
      hopCount: 1,
      input: payload,
    };
    return (await (callOptions
      ? this.#remotePeer.call(request, callOptions)
      : this.#remotePeer.call(request))) as T;
  }

  async #readRemotePeerVerified(
    hostId: string,
    threadId: string,
    callOptions?: RemotePeerCallOptions,
    view: Pick<ThreadReadInput, "view" | "from" | "to"> = { view: "result" },
  ): Promise<DelegationThreadSnapshot> {
    const snapshot = await this.#callRemotePeerVerified<DelegationThreadSnapshot>(
      hostId,
      "read",
      { threadId, ...view },
      callOptions,
    );
    if (!snapshot || typeof snapshot !== "object" || snapshot.threadId !== threadId) {
      throw new DelegationControlError(
        "INTERNAL_ERROR",
        "Remote Peer returned an invalid Thread snapshot",
      );
    }
    return { ...snapshot, hostId };
  }

  /** Wake active watches targeting a paired remote Peer (or one Thread on it). */
  nudgeRemoteWatch(hostId: string, threadId?: string): void {
    if (!isRemotePeerHostId(hostId)) return;
    this.#watchService.nudge(threadId, hostId);
  }

  /** Handle an internal Peer watch nudge arriving over the local Client Channel. */
  handlePeerWatchNudgeChannelRequest(params: unknown): { result: JsonValue } {
    const parsed = peerWatchNudgeParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw new ClientChannelRequestError(-32602, "Invalid peer watch nudge parameters");
    }
    this.nudgeRemoteWatch(parsed.data.hostId, parsed.data.threadId);
    return { result: { ok: true } };
  }

  async #callRemotePeer<T>(
    hostId: string,
    operation: PeerDelegationOperation,
    input: Record<string, unknown>,
    authContext: DelegationCallerAuthContext | undefined,
    callerThreadId?: string,
    callOptions?: RemotePeerCallOptions,
  ): Promise<T> {
    await this.#verifyRemoteCaller(authContext, callerThreadId, hostId);
    return this.#callRemotePeerVerified<T>(hostId, operation, input, callOptions);
  }

  get groups() {
    return (
      this.#harnessCatalog?.groups ??
      [...this.#registrations].find((registration) => registration.groups)?.groups
    );
  }

  get schedules() {
    return (
      this.#harnessCatalog?.schedules ??
      [...this.#registrations].find((registration) => registration.schedules)?.schedules
    );
  }

  get sidebarBrowser(): SidebarBrowserControlApi {
    const hasNativeTracking = [...this.#registrations].some(
      (registration) => typeof registration.activeNativeThreadIds === "function",
    );
    return {
      forwardRemote: (request, options) =>
        forwardPeerBrowserRequest(this.#environment ?? process.env, request, options?.signal),
      ...(hasNativeTracking
        ? {
            activeNativeThreadIds: async () => [
              ...(await this.#collectActiveNativeThreadIds()).ids,
            ],
          }
        : {}),
      resolveThreadMetadata: async (threadId: string) => {
        const ordered = this.#harnessCatalog
          ? [
              this.#harnessCatalog,
              ...[...this.#registrations].filter((reg) => reg !== this.#harnessCatalog),
            ]
          : [...this.#registrations];
        for (const registration of ordered) {
          if (!registration.resolveSidebarBrowserThreadMetadata) continue;
          const meta = await Promise.resolve(
            registration.resolveSidebarBrowserThreadMetadata(threadId),
          ).catch(() => null);
          if (meta) return meta;
        }
        return null;
      },
      resolveExecutionHostId: (threadId: string) => {
        for (const registration of this.#registrations) {
          const hostId =
            registration.executionHostId?.(threadId) ??
            registration.nativeExecutionHostId?.(threadId);
          if (hostId) return hostId;
        }
        return undefined;
      },
    };
  }

  get uiCards() {
    return (
      this.#harnessCatalog?.uiCards ??
      [...this.#registrations].find((registration) => registration.uiCards)?.uiCards
    );
  }

  get artifacts() {
    return (
      this.#harnessCatalog?.artifacts ??
      [...this.#registrations].find((registration) => registration.artifacts)?.artifacts
    );
  }

  get size(): number {
    return this.#registrations.size;
  }

  register(
    registration: DelegationControlRegistration,
    options: { harnessCatalog?: boolean } = {},
  ): () => void {
    this.#registrations.add(registration);
    this.#registrationGeneration += 1;
    if (options.harnessCatalog) this.#harnessCatalog = registration;
    registration.setTurnNotificationFilter?.((threadId, turnId, status) =>
      this.#watchService.suppressesTurnNotification(
        threadId,
        turnId,
        status,
        registration.notifyTurn,
      ),
    );
    const unsubscribeIdle = registration.onThreadIdle?.((threadId) => {
      this.#watchService.nudge(threadId);
    });
    return () => {
      unsubscribeIdle?.();
      registration.setTurnNotificationFilter?.(undefined);
      if (this.#registrations.delete(registration)) this.#registrationGeneration += 1;
      if (this.#harnessCatalog === registration) this.#harnessCatalog = undefined;
    };
  }

  async inspect(input: HarnessInspectInput): Promise<HarnessInspectResult> {
    const authContext = getCallerAuthContext(input);
    const { hostId, callerThreadId, ...rest } = input;
    if (isRemoteHostId(hostId)) {
      const { parentThreadId, ...remoteInput } = rest;
      const result = await this.#callRemotePeer<HarnessInspectResult>(
        hostId,
        "inspect",
        remoteInput,
        authContext,
        callerThreadId ?? parentThreadId,
      );
      return { ...result, hostId };
    }
    if (this.#harnessCatalog) return this.#harnessCatalog.inspect(rest);
    const registrations = [...this.#registrations];
    return only(
      registrations,
      "Harness inspection requires exactly one active Host Runtime session",
    ).inspect(rest);
  }

  async listHarnesses(input?: HarnessListInput): Promise<HarnessListResult> {
    const authContext = getCallerAuthContext(input);
    const { hostId, callerThreadId, ...rest } = input ?? {};
    if (isRemoteHostId(hostId)) {
      const result = await this.#callRemotePeer<HarnessListResult>(
        hostId,
        "listHarnesses",
        {},
        authContext,
        callerThreadId ?? rest.parentThreadId,
      );
      return { ...result, hostId };
    }
    const localInput = Object.keys(rest).length > 0 ? rest : undefined;
    if (this.#harnessCatalog) return this.#harnessCatalog.listHarnesses(localInput);
    return only(
      [...this.#registrations],
      "Harness discovery requires exactly one active Host Runtime session",
    ).listHarnesses(localInput);
  }

  /** Both maintenance operations act on this Host's own Sessions; a remote Host is rejected. */
  #localHarnessApi(
    operation: string,
    input: { hostId?: string } | undefined,
  ): DelegationControlApi {
    if (isRemoteHostId(input?.hostId)) {
      throw new DelegationControlError(
        "UNSUPPORTED",
        `Harness ${operation} runs on the local Host only; remote Hosts are not supported`,
      );
    }
    return (
      this.#harnessCatalog ??
      only(
        [...this.#registrations],
        `Harness ${operation} requires exactly one active Host Runtime session`,
      )
    );
  }

  async recycleHarness(input: HarnessRecycleInput = {}): Promise<SessionsRecycleResult> {
    const api = this.#localHarnessApi("recycle", input);
    if (!api.recycleHarness) {
      throw new DelegationControlError(
        "UNSUPPORTED",
        "This Host Runtime does not support recycling idle Sessions",
      );
    }
    const { hostId: _hostId, ...rest } = input;
    return api.recycleHarness(rest);
  }

  async listHarnessAccounts(
    input: HarnessAccountCliListInput = {},
  ): Promise<HarnessAccountCliListResult> {
    const api = this.#localHarnessApi("account list", input);
    if (!api.listHarnessAccounts) {
      throw new DelegationControlError(
        "UNSUPPORTED",
        "This Host Runtime does not support listing Harness Accounts",
      );
    }
    const { hostId: _hostId, ...rest } = input;
    return api.listHarnessAccounts(rest);
  }

  async start(input: DelegationStartInput): Promise<DelegationStartResult> {
    const authContext = getCallerAuthContext(input);
    const {
      hostId,
      callerThreadId,
      sourceHostId: _sourceHostId,
      refs: requested,
      ...start
    } = input;
    // Validated before anything is created, so a bad reference never leaves a Thread behind.
    const own = normalizeRefs(requested);
    if (isRemoteHostId(hostId)) {
      const { parentThreadId, ...remoteStart } = start;
      const result = await this.#callRemotePeer<DelegationStartResult>(
        hostId,
        "start",
        {
          ...remoteStart,
          ...(own.length > 0 ? { refs: own } : {}),
        },
        authContext,
        callerThreadId ?? parentThreadId,
      );
      return {
        ...result,
        hostId,
        deepLink: remoteThreadLink(result.threadId, hostId),
        next: remoteNextHints(result.threadId, hostId),
      };
    }

    // Resolve trusted caller identity so a remotely-initiated caller cannot launder a local child
    // under a plain parentThreadId, without blocking arbitrarily deep pure-local delegation chains.
    let trustedCaller: string | undefined;
    if (authContext?.kind === "agent") {
      if (authContext.boundThreadId) {
        trustedCaller = authContext.boundThreadId;
      } else if (callerThreadId) {
        trustedCaller = callerThreadId;
      } else {
        const { tracked, ids } = await this.#collectActiveNativeThreadIds();
        if (tracked && ids.size === 1) trustedCaller = [...ids][0];
      }
    } else if (authContext === undefined) {
      trustedCaller = callerThreadId;
    }

    const callerLineage = trustedCaller
      ? await this.#inspectLineage(trustedCaller)
      : ({ kind: "local" } as const);
    let localStart = start;
    if (
      trustedCaller &&
      !isSyntheticOrigin(trustedCaller) &&
      (callerLineage.kind === "remote" ||
        (callerLineage.kind === "unverified" &&
          start.parentThreadId !== undefined &&
          start.parentThreadId !== trustedCaller))
    ) {
      localStart = { ...start, parentThreadId: trustedCaller };
    } else if (
      authContext?.kind === "agent" &&
      authContext.boundThreadId &&
      !start.parentThreadId
    ) {
      localStart = { ...start, parentThreadId: authContext.boundThreadId };
    }

    const parentForPrecheck = localStart.parentThreadId;
    const precheckedParentLineage =
      parentForPrecheck && parentForPrecheck !== trustedCaller
        ? await this.#inspectLineage(parentForPrecheck)
        : callerLineage;

    const owner = await this.#registrationForStart(localStart);
    const sourceHostId =
      authContext?.kind === "agent" && typeof trustedCaller === "string"
        ? await this.#callerSshHost(trustedCaller, !!authContext.boundThreadId)
        : undefined;
    const result = await owner.start(sourceHostId ? { ...localStart, sourceHostId } : localStart);
    const parent = result.parentThreadId ?? localStart.parentThreadId;
    if (callerLineage.kind === "remote") {
      this.markRemoteOriginThread(result.threadId, callerLineage.hops);
    } else if (precheckedParentLineage.kind === "remote") {
      this.markRemoteOriginThread(result.threadId, precheckedParentLineage.hops);
    }
    if (!this.#refs) return result;
    const inherited = parent && !isSyntheticOrigin(parent) ? await this.#refs.get(parent) : [];
    const refs = mergeRefs(inherited, own);
    if (refs.length > 0) await this.#refs.set(result.threadId, refs, result.cwd, result.title);
    return withRefs(result, refs);
  }

  async send(input: ThreadSendInput): Promise<ThreadSendResult> {
    const authContext = getCallerAuthContext(input);
    if (input.interrupt !== undefined && typeof input.interrupt !== "boolean")
      throw new DelegationControlError("INVALID_ARGUMENT", "interrupt must be a boolean");
    if (input.steer !== undefined && typeof input.steer !== "boolean")
      throw new DelegationControlError("INVALID_ARGUMENT", "steer must be a boolean");
    if (input.steer && input.interrupt)
      throw new DelegationControlError(
        "INVALID_ARGUMENT",
        "steer and interrupt are mutually exclusive",
      );
    const { hostId, callerThreadId, sourceHostId: _sourceHostId, ...local } = input;
    const sameSshHost =
      isDesktopSshHostId(hostId) &&
      (await this.#callerRunsOnHost(hostId, callerThreadId, authContext, true));
    if (isRemoteHostId(hostId) && !sameSshHost) {
      await this.#verifyRemoteCaller(authContext, callerThreadId, hostId);
      const sendRemote = async (): Promise<ThreadSendResult> => {
        const result = await this.#callRemotePeerVerified<ThreadSendResult>(hostId, "send", local);
        return {
          ...result,
          hostId,
          next: remoteNextHints(result.threadId, hostId),
        };
      };
      return local.interrupt
        ? this.#watchService.holdNotifications(local.threadId, sendRemote, hostId)
        : sendRemote();
    }
    const registration = await this.#registrationForThread(local.threadId);
    const send = sameSshHost ? { ...local, sourceHostId: hostId } : local;
    if (!local.interrupt) return registration.send(send);
    // `interrupt` tells the registration this send may go ahead of queued follow-ups.
    return this.#watchService.holdNotifications(local.threadId, () =>
      interruptAndSend(registration, send),
    );
  }

  async cancel(input: ThreadCancelInput): Promise<ThreadCancelResult> {
    const authContext = getCallerAuthContext(input);
    const { hostId, callerThreadId, ...local } = input;
    if (isRemoteHostId(hostId)) {
      await this.#verifyRemoteCaller(authContext, callerThreadId, hostId);
      return this.#watchService.cancel(
        local.threadId,
        async () => {
          const result = await this.#callRemotePeerVerified<ThreadCancelResult>(
            hostId,
            "cancel",
            local,
          );
          return { ...result, hostId };
        },
        hostId,
      );
    }
    return this.#watchService.cancel(local.threadId, async () =>
      (await this.#registrationForThread(local.threadId)).cancel(local),
    );
  }

  async rename(input: ThreadRenameInput): Promise<ThreadRenameResult> {
    if (typeof input.threadId !== "string" || !input.threadId.trim()) {
      throw new DelegationControlError("INVALID_ARGUMENT", "Thread identifier is required");
    }
    if (typeof input.title !== "string" || !input.title.trim()) {
      throw new DelegationControlError("INVALID_ARGUMENT", "Title must not be empty");
    }
    const registration = await this.#registrationForThread(input.threadId);
    if (!registration.rename) {
      throw new DelegationControlError("UNSUPPORTED", "Thread renaming is unavailable");
    }
    return registration.rename({ threadId: input.threadId, title: input.title.trim() });
  }

  async read(input: ThreadReadInput) {
    const snapshot = await this.#read(input);
    if (isRemoteHostId(snapshot.hostId) && isRemotePeerHostId(snapshot.hostId)) {
      return snapshot;
    }
    return withRefs(snapshot, (await this.#refs?.get(snapshot.threadId)) ?? []);
  }

  async #callerSshHost(caller: string, bound: boolean): Promise<string | undefined> {
    const hosts = new Set<string>();
    for (const registration of this.#registrations) {
      const hostId = bound
        ? registration.executionHostId?.(caller)
        : registration.nativeExecutionHostId?.(caller);
      if (isDesktopSshHostId(hostId) && (!bound || (await registration.ownsThread(caller))))
        hosts.add(hostId);
    }
    return hosts.size === 1 ? [...hosts][0] : undefined;
  }

  async #callerRunsOnHost(
    hostId: string,
    callerThreadId: string | undefined,
    authContext: DelegationCallerAuthContext | undefined,
    requireAuthenticatedCaller = false,
  ): Promise<boolean> {
    const boundThreadId = authContext?.kind === "agent" ? authContext.boundThreadId : undefined;
    const caller = boundThreadId || callerThreadId;
    if (typeof caller !== "string" || !caller) return false;
    const canUseNativeContext =
      authContext?.kind === "agent" && !boundThreadId && isDesktopSshHostId(hostId);
    const callers = await this.#matching(
      (registration) =>
        (canUseNativeContext && registration.nativeExecutionHostId?.(caller) === hostId) ||
        ((!requireAuthenticatedCaller || !!boundThreadId) &&
          registration.executionHostId?.(caller) === hostId &&
          registration.ownsThread(caller)),
    );
    if (callers.length === 0) return false;
    this.#selectExplicitThreadRegistration(
      callers,
      "Calling Thread has ambiguous execution Host context",
    );
    return true;
  }

  async #read(input: ThreadReadInput): Promise<DelegationThreadSnapshot> {
    const authContext = getCallerAuthContext(input);
    const { callerThreadId, ...read } = input;
    if (isRemoteHostId(read.hostId)) {
      if (await this.#callerRunsOnHost(read.hostId, callerThreadId, authContext)) {
        const { hostId, ...local } = read;
        const snapshot = await (await this.#registrationForThread(local.threadId)).read(local);
        return { ...snapshot, hostId };
      }
      if (isRemotePeerHostId(read.hostId)) {
        const { hostId, ...remoteRead } = read;
        const snapshot = await this.#callRemotePeer<DelegationThreadSnapshot>(
          hostId,
          "read",
          remoteRead,
          authContext,
          callerThreadId,
        );
        if (!snapshot || typeof snapshot !== "object" || snapshot.threadId !== read.threadId) {
          throw new DelegationControlError(
            "INTERNAL_ERROR",
            "Remote Peer returned an invalid Thread snapshot",
          );
        }
        return { ...snapshot, hostId };
      }
      await this.#verifyRemoteCaller(authContext, callerThreadId, read.hostId);
      if (!read.hostId || !this.#remoteRead)
        throw new DelegationControlError(
          "RUNTIME_UNREACHABLE",
          "Remote Thread reading is unavailable",
        );
      return this.#remoteRead(read);
    }
    const { hostId: localHostId, ...localRead } = read;
    void localHostId;
    return (await this.#registrationForThread(localRead.threadId)).read(localRead);
  }

  async exportThread(input: ThreadExportInput) {
    validateThreadExportInput(input);
    const registration = await this.#registrationForThread(input.threadId);
    if (!registration.exportThread)
      throw new DelegationControlError("UNSUPPORTED", "Thread export is unavailable");
    return registration.exportThread(input);
  }

  async wait(input: ThreadWaitInput) {
    const authContext = getCallerAuthContext(input);
    const { hostId, callerThreadId, ...rest } = input;
    if (isRemoteHostId(hostId)) {
      if (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs <= 0) {
        throw new DelegationControlError(
          "INVALID_ARGUMENT",
          "timeoutMs must be a positive integer",
        );
      }
      if (!isRemotePeerHostId(hostId)) {
        await this.#verifyRemoteCaller(authContext, callerThreadId, hostId);
        throw new DelegationControlError(
          "INVALID_ARGUMENT",
          "Remote Codex Desktop Hosts support thread read only",
        );
      }
      const deadline = performance.now() + input.timeoutMs;
      const controller = new AbortController();
      const deadlineTimer = setTimeout(
        () => controller.abort(new Error("timeout")),
        input.timeoutMs,
      );
      try {
        // Bound the single initial caller/lineage check by the same total wait deadline.
        await raceWithAbort(
          this.#verifyRemoteCaller(authContext, callerThreadId, hostId),
          controller.signal,
        );
        if (controller.signal.aborted || performance.now() >= deadline) {
          throw new DelegationControlError(
            "RUNTIME_UNREACHABLE",
            "Timed out waiting for remote Peer Thread snapshot",
            { timedOut: true },
          );
        }
        const snapshot = await waitRemotePeerThread(
          async (readInput, readOptions) => {
            const result = await this.#callRemotePeerVerified<DelegationThreadSnapshot>(
              hostId,
              "read",
              readInput,
              readOptions,
            );
            if (!result || typeof result !== "object" || result.threadId !== readInput.threadId) {
              throw new DelegationControlError(
                "INTERNAL_ERROR",
                "Remote Peer returned an invalid Thread snapshot",
              );
            }
            return { ...result, hostId };
          },
          input,
          {
            deadline,
            signal: controller.signal,
            ...(this.#remoteWaitPollIntervalsMs
              ? { pollIntervalsMs: this.#remoteWaitPollIntervalsMs }
              : {}),
          },
        );
        return { ...snapshot, hostId };
      } finally {
        clearTimeout(deadlineTimer);
      }
    }
    const snapshot = await (await this.#registrationForThread(rest.threadId)).wait(rest);
    return withRefs(snapshot, (await this.#refs?.get(snapshot.threadId)) ?? []);
  }

  async answer(input: ThreadAnswerInput): Promise<ThreadAnswerResult> {
    const authContext = getCallerAuthContext(input);
    const { hostId, callerThreadId, ...local } = input;
    if (isRemoteHostId(hostId)) {
      const result = await this.#callRemotePeer<ThreadAnswerResult>(
        hostId,
        "answer",
        local,
        authContext,
        callerThreadId,
      );
      return {
        ...result,
        hostId,
        next: remoteNextHints(result.threadId, hostId),
      };
    }
    return (await this.#registrationForThread(local.threadId)).answer(local);
  }

  async watch(input: ThreadWatchInput) {
    const authContext = getCallerAuthContext(input);
    const { hostId, callerThreadId, ...rest } = input;
    let notifyThreadId = rest.notifyThreadId;
    if (typeof notifyThreadId === "string" && notifyThreadId.startsWith("thread://")) {
      const parsed = parseThreadReferenceInput(notifyThreadId);
      if (isRemoteHostId(parsed.hostId)) {
        throw new DelegationControlError(
          "UNSUPPORTED",
          "Cross-host notify target is not supported; notify target must be a local Thread or local client",
        );
      }
      notifyThreadId = parsed.threadId;
    }
    if (isRemoteHostId(hostId)) {
      if (!isRemotePeerHostId(hostId)) {
        throw new DelegationControlError(
          "UNSUPPORTED",
          "Cross-host thread watch is only supported for paired remote-peer:<id> Hosts",
        );
      }
      await this.#verifyRemoteCaller(authContext, callerThreadId, hostId);
      return this.#watchService.watch({ ...rest, notifyThreadId, hostId });
    }
    return this.#watchService.watch({ ...rest, notifyThreadId });
  }

  async #watchSetOwner(input: { callerThreadId?: string }) {
    const auth = getCallerAuthContext(input);
    if (auth?.kind === "external-client") return clientOrigin(auth.client);
    const owner = auth?.boundThreadId ?? input.callerThreadId;
    if (owner !== undefined && (typeof owner !== "string" || isSyntheticOrigin(owner)))
      throw new DelegationControlError("FORBIDDEN", "Invalid calling Thread");
    if (auth && !auth.boundThreadId && owner) {
      const { tracked, ids } = await this.#collectActiveNativeThreadIds();
      if (tracked && !ids.has(owner))
        throw new DelegationControlError("FORBIDDEN", "Inactive caller Thread");
    }
    return owner;
  }
  async #addressWatchSet<T extends { notifyThreadId?: string; callerThreadId?: string }>(input: T) {
    const owner = await this.#watchSetOwner(input);
    const receiver = input.notifyThreadId === undefined ? owner : input.notifyThreadId;
    if (!receiver)
      throw new DelegationControlError("INVALID_ARGUMENT", "notifyThreadId is required");
    const { threadId, hostId } = parseThreadReferenceInput(receiver);
    if (isRemoteHostId(hostId) || isPeerOrigin(threadId))
      throw new DelegationControlError("UNSUPPORTED", "Watch set receiver must be local");
    if (
      owner !== threadId &&
      (isSyntheticOrigin(threadId) || (owner && owner !== clientOrigin(LOCAL_CLI_CLIENT_NAME)))
    )
      throw new DelegationControlError("FORBIDDEN", "Watch set belongs to another receiver");
    return { ...input, notifyThreadId: threadId };
  }
  async watchAll(input: ThreadWatchAllInput) {
    const record = watchSetRecord(await this.#addressWatchSet(input));
    const hosts = new Set(record.members.map((m) => m.hostId));
    for (const host of hosts)
      if (host)
        await this.#verifyRemoteCaller(getCallerAuthContext(input), input.callerThreadId, host);
    return this.#watchService.watchAll(record);
  }
  listWatchSets(threadId: string) {
    return this.#watchService.listWatchSets(threadId);
  }
  onWatchSetChanged(listener: (threadId: string) => void) {
    return this.#watchService.onWatchSetChanged(listener);
  }
  async getWatchSetSnapshot(input: WatchSetLookup) {
    return this.#watchService.getWatchSetSnapshot(await this.#addressWatchSet(input));
  }
  async unwatchAll(input: WatchSetLookup) {
    return this.#watchService.unwatchAll(await this.#addressWatchSet(input));
  }

  async watches(input: { callerThreadId?: string } = {}) {
    return this.#watchService.watches(await this.#watchSetOwner(input));
  }

  async unwatch(input: ThreadUnwatchInput) {
    return this.#watchService.unwatch(input);
  }

  async mail(input: ThreadMailInput) {
    const authContext = getCallerAuthContext(input);
    const { callerThreadId, ...local } = input;
    // The sender is only a label in the delivered Turn; Host-verified identity comes first.
    const from =
      authContext?.kind === "external-client"
        ? clientOrigin(authContext.client)
        : authContext?.kind === "agent" && authContext.boundThreadId
          ? authContext.boundThreadId
          : callerThreadId;
    return this.#watchService.mail({ ...local, ...(from ? { from } : {}) });
  }

  /** True while a schedule-originated mailbox delivery Turn is active on `threadId`. */
  isScheduleOriginatedTurn(threadId: string): boolean {
    return this.#watchService.isScheduleOriginatedTurn(threadId);
  }

  /** Clear tracked schedule-originated mailbox Turn state once a Turn finishes. */
  noteThreadTurnCompleted(threadId: string, turnId?: string): void {
    this.#watchService.noteThreadTurnCompleted(threadId, turnId);
  }

  /** Register a startup update-recovery probe so Watch defers premature interrupted notices. */
  setUpdateRecoveryProbe(probe: UpdateRecoveryStatusProbe | undefined): void {
    this.#watchService.setUpdateRecoveryProbe(probe);
  }

  /** Stops watching in this process; stored watches resume in the next Runtime. */
  close(): void {
    this.#watchService.close();
  }

  async list(input: ThreadListInput): Promise<DelegationThreadListResult> {
    const authContext = getCallerAuthContext(input);
    const { hostId, callerThreadId, client, ref, cwdPrefix, ...rest } = input;
    if (client !== undefined && rest.parentThreadId)
      throw new DelegationControlError(
        "INVALID_ARGUMENT",
        "--client and --parent cannot be combined",
      );
    if (cwdPrefix !== undefined) {
      if (typeof cwdPrefix !== "string" || !path.isAbsolute(cwdPrefix))
        throw new DelegationControlError(
          "INVALID_ARGUMENT",
          "--cwd-prefix must be an absolute path",
        );
      if (
        rest.cwd !== undefined ||
        rest.parentThreadId ||
        client !== undefined ||
        ref !== undefined ||
        hostId !== undefined
      )
        throw new DelegationControlError(
          "INVALID_ARGUMENT",
          "--cwd-prefix cannot be combined with --cwd, --parent, --client, --ref or --host",
        );
      const normalizedPrefix = path.resolve(cwdPrefix);
      const innerCursor =
        rest.cursor !== undefined
          ? decodeCwdPrefixCursor(rest.cursor, normalizedPrefix)
          : undefined;
      // Every workspace is listed so multi-source merges never spin on empty pages; each
      // registration skips detail reads outside cwdPrefix, and Registry filters the page here.
      const page = await this.#list({
        ...rest,
        cwdPrefix: normalizedPrefix,
        ...(innerCursor !== undefined ? { cursor: innerCursor } : {}),
      });
      return {
        nextCursor:
          page.nextCursor === null
            ? null
            : encodeCwdPrefixCursor(normalizedPrefix, page.nextCursor),
        threads: await this.#withRefs(
          page.threads.filter((thread) => withinCwdPrefix(thread.cwd, normalizedPrefix)),
        ),
      };
    }
    if (rest.cursor !== undefined && isCwdPrefixCursor(rest.cursor)) {
      throw new DelegationControlError(
        "INVALID_ARGUMENT",
        "List cursor does not match the current query",
      );
    }
    if (isRemoteHostId(hostId)) {
      const result = await this.#callRemotePeer<DelegationThreadListResult>(
        hostId,
        "list",
        {
          ...rest,
          ...(client !== undefined ? { client } : {}),
          ...(ref !== undefined ? { ref } : {}),
        },
        authContext,
        callerThreadId,
      );
      return {
        ...result,
        hostId,
        threads: result.threads.map((thread) => ({
          ...thread,
          hostId,
          deepLink: remoteThreadLink(thread.threadId, hostId),
        })),
      };
    }
    if (ref !== undefined) return this.#listByRef(ref, rest);
    const page = await this.#list(
      client !== undefined ? { ...rest, parentThreadId: clientOrigin(client) } : rest,
    );
    return { ...page, threads: await this.#withRefs(page.threads) };
  }

  async #withRefs(threads: DelegationThreadListItem[]): Promise<DelegationThreadListItem[]> {
    const refs = this.#refs;
    if (!refs) return threads;
    return Promise.all(
      threads.map(async (thread) => withRefs(thread, await refs.get(thread.threadId))),
    );
  }

  /** Threads carrying a reference, newest first; each row is read from its owning session. */
  async #listByRef(ref: string, input: Omit<ThreadListInput, "client" | "ref">) {
    const [normalized] = normalizeRefs([ref]);
    const matches = normalized && this.#refs ? await this.#refs.find(normalized) : [];
    let offset = 0;
    if (input.cursor) {
      const value = input.cursor.startsWith(REF_CURSOR_PREFIX)
        ? Number(input.cursor.slice(REF_CURSOR_PREFIX.length))
        : Number.NaN;
      if (!Number.isSafeInteger(value) || value < 0)
        throw new DelegationControlError("INVALID_ARGUMENT", "List cursor is invalid");
      offset = value;
    }
    const window = matches.slice(offset, offset + input.limit);
    const rows = await Promise.all(
      window.map(({ threadId, cwd, title }) =>
        this.read({ threadId, view: "result" })
          .then((snapshot) => {
            const resolvedTitle = snapshot.title ?? title;
            return withRefs(
              {
                threadId,
                harnessId: snapshot.harnessId,
                deepLink: `codex://threads/${threadId}`,
                status: snapshot.status,
                ...(cwd ? { cwd } : {}),
                ...(resolvedTitle ? { title: resolvedTitle } : {}),
                ...threadRoleFields({
                  ...(snapshot.roleSlug !== undefined ? { slug: snapshot.roleSlug } : {}),
                  ...(snapshot.roleName !== undefined ? { name: snapshot.roleName } : {}),
                }),
              },
              snapshot.refs ?? [],
            );
          })
          // A Thread deleted since its references were stored is left out.
          .catch(() => undefined),
      ),
    );
    const next = offset + window.length;
    return {
      threads: rows.filter((row) => row !== undefined),
      nextCursor: next < matches.length ? `${REF_CURSOR_PREFIX}${next}` : null,
    };
  }

  async #list(input: ThreadListInput) {
    // Parent list owners validate their own source-bound continuation, including
    // merged cursors when SSH combines legacy and shared children.
    if (input.parentThreadId) {
      return (await this.#registrationForThread(input.parentThreadId)).list(input);
    }
    if (this.#harnessCatalog && input.cursor && isMergedListCursor(input.cursor)) {
      throw new DelegationControlError(
        "INVALID_ARGUMENT",
        "List cursor does not match the current Thread list source",
      );
    }
    // Shared-backend catalogs see all native and external Threads. Attached
    // clients are not independent list sources.
    if (this.#harnessCatalog) return this.#harnessCatalog.list(input);
    const registrations = [...this.#registrations];
    if (registrations.length === 0) {
      throw new DelegationControlError(
        "PARENT_THREAD_AMBIGUOUS",
        "Thread list requires an active Host Runtime session",
        { matchingRuntimeCount: 0 },
      );
    }
    if (registrations.length === 1) {
      // A merged cursor was issued for several sessions; its positions mean nothing to one.
      if (input.cursor && isMergedListCursor(input.cursor)) {
        throw new DelegationControlError(
          "INVALID_ARGUMENT",
          "List cursor does not match the active Host Runtime sessions",
        );
      }
      return only(registrations, "unreachable").list(input);
    }
    // Registration order is insertion order, which the merged cursor's session positions follow.
    return mergeThreadListPages(
      registrations.map((registration) => (page: ThreadListInput) => registration.list(page)),
      input,
      (left, right) => this.#compareThreads(left, right, input.sort),
      `${this.#instanceId}:${this.#registrationGeneration}`,
    );
  }

  async #registrationForStart(input: DelegationStartInput): Promise<DelegationControlRegistration> {
    if (isSyntheticOrigin(input.parentThreadId)) {
      // A synthetic origin (external client or remote peer) is no local session's Thread.
      if (this.#harnessCatalog) return this.#harnessCatalog;
      return only(
        [...this.#registrations],
        "External client work needs exactly one active Host Runtime session",
      );
    }
    const matches = await this.#matching((registration) => registration.canHandleStart(input));
    if (input.parentThreadId) {
      return this.#selectExplicitThreadRegistration(
        matches,
        "Parent Thread is not owned by exactly one active Host Runtime session",
      );
    }
    return only(
      matches,
      "Parent Thread cannot be inferred uniquely; pass --parent-thread explicitly",
    );
  }

  #selectExplicitThreadRegistration(
    matches: readonly DelegationControlRegistration[],
    message: string,
  ): DelegationControlRegistration {
    // Several attached clients can observe the catalog's same shared Thread.
    if (matches.length > 1 && this.#harnessCatalog && matches.includes(this.#harnessCatalog))
      return this.#harnessCatalog;
    return only(matches, message);
  }

  async #registrationForThread(threadId: string): Promise<DelegationControlRegistration> {
    const registrations = [...this.#registrations];
    const matches = await this.#matching((registration) => registration.ownsThread(threadId));
    if (matches.length > 0) {
      return this.#selectExplicitThreadRegistration(
        matches,
        "Thread is not owned by exactly one active Host Runtime session",
      );
    }
    if (this.#harnessCatalog) return this.#harnessCatalog;
    if (registrations.length === 0) {
      throw new DelegationControlError(
        "PARENT_THREAD_AMBIGUOUS",
        "Thread is not owned by exactly one active Host Runtime session",
        { matchingRuntimeCount: 0 },
      );
    }
    // When only one runtime session exists, forward unknown thread IDs to it so it can attempt official fallback (or return THREAD_NOT_FOUND).
    if (registrations.length === 1) return registrations[0] as DelegationControlRegistration;
    throw new DelegationControlError(
      "PARENT_THREAD_AMBIGUOUS",
      "Thread is not owned by exactly one active Host Runtime session",
      { matchingRuntimeCount: 0 },
    );
  }

  #compareThreads(
    left: Awaited<ReturnType<DelegationControlApi["list"]>>["threads"][number],
    right: Awaited<ReturnType<DelegationControlApi["list"]>>["threads"][number],
    sort: ThreadListInput["sort"],
  ): number {
    const seconds = (thread: typeof left): number | undefined =>
      sort.startsWith("created")
        ? listSortSeconds(thread, "createdAt")
        : sort.startsWith("recency")
          ? (listSortSeconds(thread, "recencyAt") ?? listSortSeconds(thread, "updatedAt"))
          : listSortSeconds(thread, "updatedAt");
    const direction = sort.endsWith("asc") ? 1 : -1;
    const leftValue = seconds(left) ?? 0;
    const rightValue = seconds(right) ?? 0;
    return (leftValue - rightValue) * direction || left.threadId.localeCompare(right.threadId);
  }

  async #matching(
    predicate: (registration: DelegationControlRegistration) => boolean | Promise<boolean>,
  ): Promise<DelegationControlRegistration[]> {
    const registrations = [...this.#registrations];
    const matches = await Promise.all(registrations.map((registration) => predicate(registration)));
    return registrations.filter((_, index) => matches[index]);
  }
}
