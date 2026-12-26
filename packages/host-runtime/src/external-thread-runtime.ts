import { randomUUID } from "node:crypto";
import {
  HarnessOutputChannel,
  type HarnessAdapter,
  type HarnessModelRef,
  type HarnessResult,
  type HarnessSession,
  type HarnessSessionCapabilities,
  type HarnessSessionState,
  type HostThreadSnapshot,
  type HostTurnSnapshot,
  type HostUsage,
  type TurnCompletedEvent,
} from "@codexhost/harness-adapter";
import type { StoredThreadRecordV1, StoredUsageSnapshotV1 } from "@codexhost/mapping-store";
import {
  decodeExternalTransportSelection,
  encodeExternalTransportSelection,
  mapExternalThreadHarnessError,
  type ExternalConfigurationSelection,
  type ExternalHarnessId,
  type ExternalThreadRpcError,
  type JsonObject,
  type TodoPlan,
} from "@codexhost/protocol-core";
import type { ExternalClientCommand } from "./external-client-command.js";
import {
  hostTurnIdSchema,
  sameHarnessModelRef,
  type HarnessId,
  type HarnessPermissionModeId,
  type HarnessThinkingOptionId,
  type HarnessModelCatalog,
  type HostInteractionId,
  type HostTurnId,
  type NativeSessionRef,
  type PersistedThreadUsageValues,
  type UsageMeasurementsSnapshot,
} from "@codexhost/shared-contracts";

import {
  externalThreadValue,
  type ExternalThreadRepository,
  type PendingTurnIdentityHint,
} from "./external-thread-repository.js";
import { openWithMissingCwdRecovery, type ProjectRootsResolver } from "./external-thread-cwd.js";
import { threadDelegationEnvironment } from "./bearer-token.js";
import {
  normalizeStoredSelection,
  normalizeAdapterSelection,
  storedModelCatalog,
  type RestoreSelection,
} from "./stored-model-ref.js";
import { SessionStateObserver } from "./session-state-observer.js";
import { DesktopRequestQueue } from "./desktop-request-queue.js";
import { ExternalThreadIdleRelease } from "./external-thread-idle-release.js";
import { projectExternalTurn } from "./external-subagent-threads.js";
import {
  applyHostFailedTurnPrune,
  classifyHostFailedTurn,
  liveFailedTurnItems,
  orderedFailedTurns,
  pruneLiveFailures,
  withFailedTurns,
  hasOpenDetachedCommands,
  type HostFailedTurnStatus,
  type LiveFailedTurn,
  type ProjectedTurn,
} from "./external-turn-projection.js";
import { isDeferredPendingRecord, ownTurns } from "./external-thread-side-chat.js";
import { reconcileExternalTurnItemIds } from "./external-turn-item-ids.js";
import {
  ExternalSessionReleaseError,
  ExternalThreadLifecycle,
} from "./external-thread-lifecycle.js";
import { UsageMeter, type UsagePriceLookup } from "@codexhost/session-runtime/usage-metering";
import {
  ColdHistoryCache,
  type ColdHistoryCacheOptions,
  type ColdHistoryCacheStats,
} from "./cold-history-cache.js";
import {
  deriveExternalThreadUsage,
  extractPersistedUsageValues,
  initialRestoredUsageSnapshot,
  isIncompleteUsageReplayForConfirmedSnapshot,
  mergePersistedUsageSnapshot,
  nextRestoredUsageSnapshotAfterLiveUsage,
  validPersistedUsageSnapshot,
} from "./external-thread-usage-snapshot.js";

export interface TurnProjectionGate {
  promise: Promise<void>;
  resolve(): void;
}

export interface PendingIdentityTurn extends PendingTurnIdentityHint {
  turn?: JsonObject;
}

export interface ExternalThread {
  id: StoredThreadRecordV1["hostThreadId"];
  cwd: string;
  harnessId: ExternalHarnessId;
  session: HarnessSession;
  outputTask: Promise<void>;
  requestedModel?: HarnessModelRef;
  requestedThinkingOptionId?: HarnessThinkingOptionId;
  requestedPermissionModeId?: HarnessPermissionModeId;
  record: StoredThreadRecordV1;
  /** Keep a draft's Native identity in memory until the user submits work. */
  unsubmittedPrewarm: boolean;
  sessionId: string;
  stateObserver: SessionStateObserver;
  thread: JsonObject;
  transportModelId: string;
  turns: JsonObject[];
  historicalPlans: ReadonlyMap<string, TodoPlan>;
  /** The initial history was loaded, or there was no prior history to load. */
  hasLoadedHistory: boolean;
  historyHydrated: boolean;
  running: boolean;
  activeTurnId: HostTurnId | null;
  /** Foreground Turn or command start awaiting Harness admission; not yet an active Turn. */
  admittingTurnId: HostTurnId | null;
  /** Monotonic count of live autonomous Turns projected on this Thread. */
  autonomousTurnSequence: number;
  // Terminal Turn projected by this process that is still the latest Turn
  // attempt; any later start clears it. A read may report it when native
  // history cannot be refreshed.
  projectedTerminalTurnId: HostTurnId | null;
  latestUsage: HostUsage | null;
  /** Restored persisted usage values kept until live usage/context supersedes or clears them. */
  restoredUsageSnapshot: StoredUsageSnapshotV1 | null;
  /** True after an explicit live `usage: null` clear until persisted or replaced by new usage. */
  usageSnapshotCleared: boolean;
  /** Completeness reported by the latest `usage.history` on this Session, or null if unmetered. */
  usageHistoryComplete: boolean | null;
  /** True once this Session observes non-historical request usage or Turn-scoped live usage. */
  hasLiveUsageObservation: boolean;
  /** True once a live Turn commits on this Session, allowing post-turn updates to supersede replay. */
  hasCompletedLiveTurn: boolean;
  /** turn/plan/updated params projected live since history was last loaded; newer than history. */
  livePlan: JsonObject | null;
  /** Host metering for the current Session only; replaced with it. */
  usageMeter: UsageMeter;
  usageTurnId: HostTurnId | null;
  projectedTurns: Map<HostTurnId, ProjectedTurn>;
  /** Display-only first input retained after an unsuccessful Turn. */
  retainedPreview?: string;
  responseGates: Map<HostTurnId, TurnProjectionGate>;
  pendingSteerProjections: Set<Promise<void>>;
  ephemeralTurnIds: Set<HostTurnId>;
  /** Succeeded live Turns whose nativeTurnRef lagged behind completion, awaiting history alignment. */
  pendingIdentityTurns: PendingIdentityTurn[];
  /** Latest explicit command, retained only for client lifecycle presentation. */
  clientCommand?: ExternalClientCommand;
  persistenceError: Error | null;
  ignoredInteractionIds: Set<HostInteractionId>;
  /** Native Session faulted or closed; idle Threads should restore instead of reuse. */
  sessionUnavailable: boolean;
  /** Stored model ref could not be matched on restore; keep the stored record until explicit user change. */
  preserveStoredModelOnFallback: boolean;
  /** The expected native ID, independent of whether a Model was stored. */
  pendingStoredThinkingOptionId: HarnessThinkingOptionId | undefined;
  pendingStoredModel: HarnessModelRef | undefined;
  /**
   * Turns that took native steered input since Desktop last read this Thread's history. Desktop
   * still shows each as one Turn, while native history may have split it at the steered input.
   */
  steeredTurnIds: Set<HostTurnId>;
}

export type ExternalThreadLocation =
  | { kind: "official" }
  | {
      kind: "external";
      record: StoredThreadRecordV1;
      thread: ExternalThread | null;
    }
  | { kind: "error"; error: ExternalThreadRpcError };

export type ExternalThreadResolution =
  | { kind: "official" }
  | { kind: "external"; thread: ExternalThread; historyFresh: boolean }
  | { kind: "error"; error: ExternalThreadRpcError };

export interface ReadColdExternalThreadOptions {
  allowEphemeralRestore?: boolean;
  /** Scoped viewer: no history bookkeeping, Session cleanup, or ephemeral resume. */
  readOnlyProjection?: boolean;
}

export type ExternalThreadColdRead =
  | { kind: "official" }
  | { kind: "error"; error: ExternalThreadRpcError }
  | { kind: "loaded"; thread: ExternalThread }
  | {
      kind: "cold";
      record: StoredThreadRecordV1;
      sessionId: string;
      thread: JsonObject;
      turns: JsonObject[];
      historicalPlans: ReadonlyMap<string, TodoPlan>;
      persistentPlan: boolean;
      configuration: {
        effectiveModel?: HarnessModelRef;
        effectiveThinkingOptionId?: HarnessThinkingOptionId;
        effectivePermissionModeId?: HarnessPermissionModeId;
      };
    }
  | { kind: "unsupported" };

function nativeTurnKey(turn: { nativeTurnRef: HostTurnSnapshot["nativeTurnRef"] }): string {
  const ref = turn.nativeTurnRef;
  return `${ref.harnessId}\u0000${ref.nativeSessionId}\u0000${ref.nativeTurnKey}\u0000${ref.formatVersion}`;
}

function mergeReadonlySnapshot(
  previous: HostThreadSnapshot,
  next: HostThreadSnapshot,
): HostThreadSnapshot {
  const nextByTurn = new Map(next.turns.map((turn) => [nativeTurnKey(turn), turn] as const));
  const retainedKeys = new Set<string>();
  const turns = previous.turns.map((turn) => {
    const key = nativeTurnKey(turn);
    retainedKeys.add(key);
    const update = nextByTurn.get(key);
    if (!update) return turn;
    const itemsById = new Map(update.items.map((item) => [item.item.itemId, item] as const));
    const retainedItemIds = new Set<string>();
    const items = turn.items.map((item) => {
      retainedItemIds.add(item.item.itemId);
      return itemsById.get(item.item.itemId) ?? item;
    });
    for (const item of update.items) {
      if (!retainedItemIds.has(item.item.itemId)) items.push(item);
    }
    return {
      ...turn,
      ...update,
      input: update.input.length > 0 ? update.input : turn.input,
      items,
      ...((update.checkpoint ?? turn.checkpoint)
        ? { checkpoint: update.checkpoint ?? turn.checkpoint }
        : {}),
      ...((update.model ?? turn.model) ? { model: update.model ?? turn.model } : {}),
    };
  });
  for (const turn of next.turns) {
    if (!retainedKeys.has(nativeTurnKey(turn))) turns.push(turn);
  }
  return {
    turns,
    ...((next.state ?? previous.state) ? { state: next.state ?? previous.state } : {}),
  };
}

class ReadonlySnapshotSession implements HarnessSession {
  readonly capabilities = {
    configuration: {
      selectModel: false,
      selectThinkingOption: false,
      selectPermissionMode: false,
      permissionModeScope: "live" as const,
    },
    history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
    subagents: { observe: false, readTranscript: false },
  };
  readonly initialState;
  readonly initialUsage = null;
  readonly outputs: AsyncIterable<never>;
  readonly #channel = new HarnessOutputChannel<never>();
  readonly #readSnapshot: () => Promise<HarnessResult<HostThreadSnapshot>>;
  #lastSnapshot: HostThreadSnapshot;

  constructor(
    readonly harnessId: HarnessId,
    nativeRef: NativeSessionRef,
    initialSnapshot: HostThreadSnapshot,
    readSnapshot: () => Promise<HarnessResult<HostThreadSnapshot>>,
  ) {
    this.initialState = { nativeRef };
    this.#lastSnapshot = initialSnapshot;
    this.#readSnapshot = readSnapshot;
    this.outputs = this.#channel.outputs;
  }

  async readSnapshot(): Promise<HarnessResult<HostThreadSnapshot>> {
    const result = await this.#readSnapshot();
    if (!result.ok) return result;
    this.#lastSnapshot = mergeReadonlySnapshot(this.#lastSnapshot, result.value);
    return { ok: true, value: this.#lastSnapshot };
  }

  async execute(): Promise<never> {
    throw new Error("Readonly Subagent Thread cannot execute commands");
  }

  async close(): Promise<void> {
    this.#channel.end();
    this.#lastSnapshot = { turns: [] };
  }
}

class ExternalThreadOpenError extends Error {
  constructor(readonly rpcError: ExternalThreadRpcError) {
    super(rpcError.message);
    this.name = "ExternalThreadOpenError";
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function recoveryError(error: unknown): ExternalThreadRpcError {
  if (error instanceof ExternalThreadOpenError) return error.rpcError;
  if (error instanceof ExternalSessionReleaseError) return { code: -32075, message: error.message };
  return { code: -32076, message: "External Thread recovery failed; retry the request" };
}

const EMPTY_PRICE_LOOKUP = { find: () => null };
const MAX_CONCURRENT_EPHEMERAL_RESTORES = 2;
const MAX_DETACHED_PREVIEWS = 256;
const DEFAULT_EPHEMERAL_RESTORE_WAIT_TIMEOUT_MS = 15_000;
const USAGE_SNAPSHOT_FLUSH_DEBOUNCE_MS = 5_000;

interface ConcurrencyLease {
  release(): void;
}

export class ConcurrencyGate {
  readonly #limit: number;
  readonly #waitTimeoutMs: number;
  #active = 0;
  #closed = false;
  readonly #closeListeners = new Set<(error: Error) => void>();
  readonly #waiters: Array<{
    resolve: (lease: ConcurrencyLease) => void;
    reject: (error: Error) => void;
    cancelTimeout: () => void;
  }> = [];

  constructor(limit: number, waitTimeoutMs = DEFAULT_EPHEMERAL_RESTORE_WAIT_TIMEOUT_MS) {
    this.#limit = limit;
    this.#waitTimeoutMs = waitTimeoutMs;
  }

  get closed(): boolean {
    return this.#closed;
  }

  get closeListenerCount(): number {
    return this.#closeListeners.size;
  }

  get waiterCount(): number {
    return this.#waiters.length;
  }

  closedError(): ExternalThreadOpenError {
    return new ExternalThreadOpenError({
      code: -32076,
      message: "External Thread runtime is shutting down",
    });
  }

  raceWithClose<T>(operation: Promise<T>): Promise<T> {
    if (this.#closed) {
      void operation.catch(() => undefined);
      return Promise.reject(this.closedError());
    }
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const onClose = (error: Error) => {
        if (settled) return;
        settled = true;
        this.#closeListeners.delete(onClose);
        reject(error);
      };
      this.#closeListeners.add(onClose);
      operation.then(
        (value) => {
          if (settled) return;
          settled = true;
          this.#closeListeners.delete(onClose);
          resolve(value);
        },
        (error) => {
          if (settled) return;
          settled = true;
          this.#closeListeners.delete(onClose);
          reject(error);
        },
      );
    });
  }

  acquire(): Promise<ConcurrencyLease> {
    if (this.#closed) {
      return Promise.reject(this.closedError());
    }
    if (this.#active < this.#limit) {
      this.#active += 1;
      return Promise.resolve(this.#createLease());
    }
    return new Promise<ConcurrencyLease>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const waiter = {
        resolve,
        reject,
        cancelTimeout: () => {
          if (timer) {
            clearTimeout(timer);
            timer = undefined;
          }
        },
      };
      this.#waiters.push(waiter);
      if (Number.isFinite(this.#waitTimeoutMs) && this.#waitTimeoutMs > 0) {
        timer = setTimeout(() => {
          timer = undefined;
          const index = this.#waiters.indexOf(waiter);
          if (index >= 0) {
            this.#waiters.splice(index, 1);
            reject(
              new ExternalThreadOpenError({
                code: -32076,
                message:
                  "External Thread cold read timed out waiting for a restore slot; retry the request",
              }),
            );
          }
        }, this.#waitTimeoutMs);
        timer.unref();
      }
    });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    const error = this.closedError();
    while (this.#waiters.length > 0) {
      const waiter = this.#waiters.shift();
      waiter?.cancelTimeout();
      waiter?.reject(error);
    }
    const listeners = [...this.#closeListeners];
    this.#closeListeners.clear();
    for (const listener of listeners) {
      listener(error);
    }
  }

  #createLease(): ConcurrencyLease {
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        if (!this.#closed) {
          const next = this.#waiters.shift();
          if (next) {
            next.cancelTimeout();
            next.resolve(this.#createLease());
            return;
          }
        }
        this.#active -= 1;
      },
    };
  }
}

function restoreUsageMeasurements(meter: UsageMeter, record: StoredThreadRecordV1): void {
  const saved = record.usageMeasurements;
  if (!saved || JSON.stringify(saved.nativeSessionRef) !== JSON.stringify(record.nativeSessionRef))
    return;
  const retained = new Set<string>(record.turnMappings.map((mapping) => mapping.hostTurnId));
  meter.restoreOutputTimings(
    saved.values.outputTimings?.filter((value) => retained.has(value.turnId)) ?? [],
  );
  for (const field of ["outputTokensPerSecond", "timeToFirstOutputMs"] as const) {
    const value = saved.values[field];
    if (value && retained.has(value.turnId))
      meter.restoreMeasurements({ [field]: value.value }, value.turnId, value.at);
  }
}

/**
 * Whether a stored External Thread has never executed a Turn and owns no imported/forked history,
 * so a vanished Native Session (e.g. a Harness that only persists Sessions on first Turn) can be
 * recreated on wake without losing any conversation state.
 */
function isRecreateableEmptyRecord(record: StoredThreadRecordV1): boolean {
  return (
    record.state === "ready" &&
    record.nativeSessionRef !== undefined &&
    !record.subagent &&
    !record.archived &&
    !record.forkSource &&
    !record.importSourceRef &&
    !record.attachedToThreadId &&
    record.turnMappings.length === 0 &&
    (record.failedTurns?.length ?? 0) === 0 &&
    (record.inheritedTurnCount ?? 0) === 0 &&
    (record.injectedTurnPrefixes?.length ?? 0) === 0
  );
}

/** Host-persisted usage telemetry for an unloaded External Thread without opening its Session. */
export function persistedThreadUsage(record: StoredThreadRecordV1): HostUsage | null {
  const savedSnapshot = validPersistedUsageSnapshot(record)?.values ?? null;
  let measurementsUsage: HostUsage | null = null;
  if (record.usageMeasurements) {
    const meter = new UsageMeter();
    restoreUsageMeasurements(meter, record);
    measurementsUsage = meter.derive(null, EMPTY_PRICE_LOOKUP);
  }
  return mergePersistedUsageSnapshot(savedSnapshot, measurementsUsage);
}

export { deriveExternalThreadUsage };

export class ExternalThreadRuntime {
  readonly idleRelease: ExternalThreadIdleRelease;
  readonly #cachedCatalog:
    ((harnessId: string) => Promise<HarnessModelCatalog | undefined>) | undefined;
  readonly #adapters: Map<ExternalHarnessId, HarnessAdapter>;
  readonly #consumeOutputs: (thread: ExternalThread) => Promise<void>;
  readonly #diagnose: (error: unknown) => void;
  readonly #environment: NodeJS.ProcessEnv;
  readonly #repository: ExternalThreadRepository;
  readonly #lifecycle = new ExternalThreadLifecycle();
  readonly #hasRunningDescendants: (threadId: string) => boolean;
  readonly #historyCapabilities = new Map<
    ExternalHarnessId,
    HarnessSessionCapabilities["history"]
  >();
  readonly #persistentPlanHarnesses = new Set<ExternalHarnessId>();
  readonly #steeredTurnIds = new Map<string, Set<HostTurnId>>();
  readonly #subagentRunning: (threadId: string) => boolean;
  readonly #threads = new Map<string, ExternalThread>();
  readonly #liveFailures = new Map<string, Map<string, LiveFailedTurn>>();
  // Keep only the display hint while a Thread has no Session, never the Session itself.
  readonly #detachedPreviews = new Map<string, string>();
  // Retain unpersisted Turn identities across failed and partial reads after Session release.
  readonly #detachedPendingIdentityTurns = new Map<
    string,
    { nativeSessionRef: StoredThreadRecordV1["nativeSessionRef"]; turns: PendingIdentityTurn[] }
  >();
  // Only completed snapshots mutate this ledger; never hold this gate while
  // closing a Session (close drains its outputs).
  readonly #historyWrites = new DesktopRequestQueue();
  readonly #ephemeralRestoreGate: ConcurrencyGate;
  readonly #lookupModelPrices: () => Promise<UsagePriceLookup>;
  readonly #usageSnapshotFlushTimers = new Map<string, NodeJS.Timeout>();
  readonly #usageSnapshotWrites = new DesktopRequestQueue();
  readonly #retiredUsageThreads = new WeakSet<ExternalThread>();
  readonly #usageSnapshotClearEpochs = new WeakMap<ExternalThread, number>();
  readonly #pendingUsageSnapshotClears = new Map<string, NativeSessionRef>();
  #closed = false;
  readonly #onWorkspace: ((cwd: string) => void) | undefined;
  readonly #onHistoryHydrated: ((threadId: string) => void) | undefined;
  readonly #resolveProjectRoots: ProjectRootsResolver | undefined;
  readonly #coldHistoryCache: ColdHistoryCache;

  constructor(input: {
    adapters: Map<ExternalHarnessId, HarnessAdapter>;
    cachedCatalog?(harnessId: string): Promise<HarnessModelCatalog | undefined>;
    environment?: NodeJS.ProcessEnv;
    repository: ExternalThreadRepository;
    consumeOutputs(thread: ExternalThread): Promise<void>;
    onWorkspace?(cwd: string): void;
    onHistoryHydrated?(threadId: string): void;
    resolveProjectRoots?: ProjectRootsResolver;
    diagnose(error: unknown): void;
    subagentRunning?(threadId: string): boolean;
    hasRunningDescendants?(threadId: string): boolean;
    ephemeralRestoreWaitTimeoutMs?: number;
    ephemeralRestoreGate?: ConcurrencyGate;
    coldHistoryCache?: ColdHistoryCacheOptions;
    lookupModelPrices?: () => Promise<UsagePriceLookup>;
    idleRelease?: {
      queue: DesktopRequestQueue;
      canRelease(thread: ExternalThread): boolean;
      onClosed?(thread: ExternalThread): Promise<void>;
      removeDraft?(thread: ExternalThread): Promise<void>;
    };
  }) {
    this.#coldHistoryCache = new ColdHistoryCache(input.coldHistoryCache);
    this.#adapters = input.adapters;
    this.#cachedCatalog = input.cachedCatalog;
    this.#environment = input.environment ?? process.env;
    this.#repository = input.repository;
    this.#consumeOutputs = input.consumeOutputs;
    this.#onWorkspace = input.onWorkspace;
    this.#onHistoryHydrated = input.onHistoryHydrated;
    this.#resolveProjectRoots = input.resolveProjectRoots;
    this.#diagnose = input.diagnose;
    this.#subagentRunning = input.subagentRunning ?? (() => false);
    this.#hasRunningDescendants = input.hasRunningDescendants ?? (() => false);
    this.#ephemeralRestoreGate =
      input.ephemeralRestoreGate ??
      new ConcurrencyGate(MAX_CONCURRENT_EPHEMERAL_RESTORES, input.ephemeralRestoreWaitTimeoutMs);
    this.#lookupModelPrices = input.lookupModelPrices ?? (async () => EMPTY_PRICE_LOOKUP);
    this.idleRelease = new ExternalThreadIdleRelease({
      threads: () => this.values(),
      get: (id) => this.get(id),
      // Idle release detaches only the Native Session. Host Thread state survives restoration.
      remove: (id) => this.#detach(id),
      ...(input.idleRelease?.removeDraft ? { removeDraft: input.idleRelease.removeDraft } : {}),
      queue: input.idleRelease?.queue ?? new DesktopRequestQueue(),
      canRelease: (thread) =>
        !thread.sessionUnavailable &&
        !this.#lifecycle.busy(thread.id) &&
        (input.idleRelease?.canRelease(thread) ?? false),
      onClosed: async (thread) => {
        await this.persistUsageTelemetry(thread);
        await this.#retireSubagents(thread);
        await input.idleRelease?.onClosed?.(thread);
      },
      diagnose: input.diagnose,
    });
  }

  get(threadId: string): ExternalThread | undefined {
    return this.#threads.get(threadId);
  }

  noteHistoryCapabilities(
    harnessId: ExternalHarnessId,
    history: HarnessSessionCapabilities["history"],
  ): void {
    this.#historyCapabilities.set(harnessId, history);
  }

  knownHistoryCapabilities(
    harnessId: ExternalHarnessId,
  ): HarnessSessionCapabilities["history"] | undefined {
    return this.#historyCapabilities.get(harnessId);
  }

  detachedPreview(threadId: string): string | undefined {
    return this.#detachedPreviews.get(threadId);
  }

  #detach(threadId: string): void {
    this.#cancelUsageSnapshotFlush(threadId);
    const thread = this.#threads.get(threadId);
    if (
      thread?.usageSnapshotCleared &&
      thread.record.nativeSessionRef &&
      thread.record.usageSnapshot
    ) {
      this.#pendingUsageSnapshotClears.set(threadId, thread.record.nativeSessionRef);
    }
    if (thread?.retainedPreview && thread.record.preview === undefined) {
      this.#detachedPreviews.set(threadId, thread.retainedPreview);
      if (this.#detachedPreviews.size > MAX_DETACHED_PREVIEWS) {
        const oldest = this.#detachedPreviews.keys().next().value;
        if (oldest !== undefined) this.#detachedPreviews.delete(oldest);
      }
    }
    if (!this.#closed && thread?.pendingIdentityTurns.length) {
      const pending = new Map(
        [...this.#detachedIdentities(thread.record), ...thread.pendingIdentityTurns].map(
          (entry) => [entry.hostTurnId, entry],
        ),
      );
      this.#keepDetachedIdentities(thread.record, [...pending.values()]);
    }
    this.#threads.delete(threadId);
    if (!thread || thread.steeredTurnIds.size === 0) this.#steeredTurnIds.delete(threadId);
  }

  /**
   * Clears unread steer markers for settled Turns that a client history view actually received
   * from hydrated (or cold-aligned) native history.
   */
  markSteeredHistoryRead(
    threadId: string,
    turns: readonly Readonly<Record<string, unknown>>[],
    options?: { allowCold?: boolean },
  ): void {
    const steered = this.#steeredTurnIds.get(threadId);
    if (!steered || steered.size === 0) return;
    const loaded = this.#threads.get(threadId);
    if (loaded) {
      if (!loaded.historyHydrated) return;
    } else if (!options?.allowCold) {
      return;
    }
    const activeTurnId = loaded?.activeTurnId ?? null;
    for (const turnId of steered) {
      if (
        turnId !== activeTurnId &&
        turns.some(
          (turn) =>
            turn.id === turnId &&
            (turn.status === "completed" ||
              turn.status === "failed" ||
              turn.status === "interrupted"),
        )
      ) {
        steered.delete(turnId);
      }
    }
    if (!loaded && steered.size === 0) {
      this.#steeredTurnIds.delete(threadId);
    }
  }

  values(): ExternalThread[] {
    return [...this.#threads.values()];
  }

  remove(threadId: string): void {
    this.#cancelUsageSnapshotFlush(threadId);
    this.#pendingUsageSnapshotClears.delete(threadId);
    this.#liveFailures.delete(threadId);
    this.#detachedPreviews.delete(threadId);
    this.#detachedPendingIdentityTurns.delete(threadId);
    this.#threads.delete(threadId);
    this.#steeredTurnIds.delete(threadId);
    this.#coldHistoryCache.delete(threadId);
  }

  async deleteThread(hostThreadId: ExternalThread["id"], ready = () => true, checkOnly = false) {
    return this.#withLifecycle(hostThreadId, async () => {
      const t = this.#threads.get(hostThreadId);
      if (t?.record.attachedToThreadId && !t.sessionUnavailable && t.session.readBackgroundWork) {
        if (!ready() || !this.#idleForRestore(t)) return false;
        // A Broker read can fail or yield while new work arrives. Require a definite idle reply.
        if ((await t.session.readBackgroundWork().catch(() => true)) !== false) return false;
      }
      if (!ready() || (t?.record.attachedToThreadId && !this.#idleForRestore(t))) return false;
      if (checkOnly) return true;
      if (t) {
        t.sessionUnavailable = true;
        t.stateObserver.fault(new Error("External Thread is being deleted"));
        await this.#lifecycle.release(hostThreadId, t.session, t.outputTask, () => {
          if (this.#threads.get(hostThreadId) === t) this.#detach(hostThreadId);
        });
      }
      await this.#repository.removeThread(hostThreadId);
      this.remove(hostThreadId);
      return true;
    });
  }

  /**
   * Interrupt any running Turns and detach all loaded Sessions for one external Harness so an
   * account switch or active sign-out takes effect immediately without leaving old CLI processes
   * pinned to prior credentials. Persisted Thread records remain intact for transparent resume.
   */
  async interruptAndReleaseHarnessSessions(
    harnessId: ExternalHarnessId,
    onInterruptTurn?: (threadId: StoredThreadRecordV1["hostThreadId"], turnId: HostTurnId) => void,
  ): Promise<{ readonly interruptedTurnCount: number; readonly releasedSessionCount: number }> {
    const targets = [...this.#threads.values()].filter((thread) => thread.harnessId === harnessId);
    if (targets.length === 0) {
      return { interruptedTurnCount: 0, releasedSessionCount: 0 };
    }
    let interruptedTurnCount = 0;
    let releasedSessionCount = 0;
    const cancelGraceMs = 1_500;
    const results = await Promise.allSettled(
      targets.map(async (thread) => {
        const activeTurnId = thread.activeTurnId ?? thread.admittingTurnId;
        if (activeTurnId !== null) {
          interruptedTurnCount += 1;
          onInterruptTurn?.(thread.id, activeTurnId);
          let cancelTimer: NodeJS.Timeout | undefined;
          await Promise.race([
            thread.session
              .execute({ type: "turn.cancel", turnId: activeTurnId })
              .catch(() => undefined),
            new Promise<void>((resolve) => {
              cancelTimer = setTimeout(resolve, cancelGraceMs);
              cancelTimer.unref?.();
            }),
          ]);
          if (cancelTimer) clearTimeout(cancelTimer);
        } else if (thread.running) {
          interruptedTurnCount += 1;
        }
        await this.#withLifecycle(thread.id, async () => {
          if (this.#threads.get(thread.id) !== thread) return;
          thread.sessionUnavailable = true;
          await this.#lifecycle.release(thread.id, thread.session, thread.outputTask);
          if (this.#threads.get(thread.id) !== thread) return;
          await this.#retireSubagents(thread).catch(() => undefined);
          this.#detach(thread.id);
          releasedSessionCount += 1;
        });
      }),
    );
    const rejected = results.filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (rejected.length > 0) {
      const releaseFailure = rejected.find(
        (result) => result.reason instanceof ExternalSessionReleaseError,
      );
      throw releaseFailure?.reason ?? rejected[0]!.reason;
    }
    return { interruptedTurnCount, releasedSessionCount };
  }

  get coldHistoryCacheStats(): ColdHistoryCacheStats {
    return this.#coldHistoryCache.stats();
  }

  close(): void {
    this.#closed = true;
    this.#coldHistoryCache.clear();
    this.#detachedPendingIdentityTurns.clear();
    this.#cancelAllUsageSnapshotFlushes();
    this.#ephemeralRestoreGate.close();
  }

  clear(): void {
    this.#cancelAllUsageSnapshotFlushes();
    this.#coldHistoryCache.clear();
    this.#pendingUsageSnapshotClears.clear();
    this.#liveFailures.clear();
    this.#detachedPreviews.clear();
    this.#detachedPendingIdentityTurns.clear();
    this.#threads.clear();
    this.#steeredTurnIds.clear();
  }

  async drain(): Promise<void> {
    await this.#lifecycle.drain();
    await this.#usageSnapshotWrites.drain();
  }

  /** Keep sanitized native resume/create failures in the Runtime log for diagnosis. */
  #diagnoseFailure(
    threadId: string,
    operation: "create" | "resume",
    error: ExternalThreadRpcError,
  ): void {
    if (!error.diagnostic) return;
    this.#diagnose(
      `External Thread ${operation} failed (threadId=${threadId}, externalThreadCode=${error.code}): ${error.diagnostic}`,
    );
  }

  async adoptImported(record: StoredThreadRecordV1, session: HarnessSession): Promise<void> {
    await this.#withLifecycle(record.hostThreadId, async () => {
      if (this.#threads.has(record.hostThreadId)) {
        await session.close();
        return;
      }
      await this.#restore(record, session);
    });
  }

  #withLifecycle<T>(
    threadId: string,
    operation: () => Promise<T>,
    options?: { retryRelease: boolean },
  ): Promise<T> {
    return this.#lifecycle.run(
      threadId,
      async () => {
        // Idle release may already own the Session. New idle releases are excluded by busy().
        await this.idleRelease.waitForClose(threadId);
        const thread = this.#threads.get(threadId);
        const failure = thread && this.idleRelease.failure(thread);
        if (
          options?.retryRelease !== false &&
          thread &&
          failure &&
          !(await this.idleRelease.retryFailedRelease(thread))
        ) {
          throw new ExternalSessionReleaseError(undefined, failure);
        }
        return operation();
      },
      options,
    );
  }

  markSessionUnavailable(thread: ExternalThread): void {
    thread.sessionUnavailable = true;
  }

  #idleForRestore(thread: ExternalThread): boolean {
    if (thread.running || thread.activeTurnId !== null || thread.admittingTurnId !== null)
      return false;
    if (thread.session.hasBackgroundWork?.()) return false;
    return !this.#hasRunningDescendants(thread.id) && !hasOpenDetachedCommands(thread);
  }

  async #dropIdleSession(thread: ExternalThread): Promise<void> {
    if (this.#threads.get(thread.id) !== thread) return;
    thread.sessionUnavailable = true;
    await this.#lifecycle.release(thread.id, thread.session, thread.outputTask);
    if (this.#threads.get(thread.id) !== thread) return;
    await this.persistUsageTelemetry(thread);
    await this.#retireSubagents(thread);
    if (this.#threads.get(thread.id) === thread) this.#detach(thread.id);
  }

  /** Called without awaiting from the output consumer: release itself drains that consumer. */
  async discardUnavailableIdle(thread: ExternalThread): Promise<void> {
    const session = thread.session;
    try {
      await this.#withLifecycle(thread.id, async () => {
        // A queued discard must not close a Session revived in place by an earlier operation.
        // A Turn identity known only to this loaded Thread must survive until history names it.
        if (
          this.#threads.get(thread.id) !== thread ||
          thread.session !== session ||
          !thread.sessionUnavailable ||
          !this.#idleForRestore(thread) ||
          thread.pendingIdentityTurns.length > 0
        )
          return;
        await this.#dropIdleSession(thread);
      });
    } catch (error) {
      // Preserve the owner and the release blocker; the next request can retry confirmation.
      this.#diagnose(error);
    }
  }

  register(input: {
    record: StoredThreadRecordV1;
    session: HarnessSession;
    sessionId: string;
    thread: JsonObject;
    turns: JsonObject[];
    historicalPlans?: ReadonlyMap<string, TodoPlan>;
    requestedModel?: HarnessModelRef;
    requestedThinkingOptionId?: HarnessThinkingOptionId;
    requestedPermissionModeId?: HarnessPermissionModeId;
    transportModelId?: string;
    restoredState?: HarnessSessionState;
    unsubmittedPrewarm?: boolean;
    preserveStoredModelOnFallback?: boolean;
    pendingStoredThinkingOptionId?: HarnessThinkingOptionId | undefined;
    pendingStoredModel?: HarnessModelRef | undefined;
    historyHydrated?: boolean;
  }): ExternalThread {
    const harnessId = input.record.harnessId as ExternalHarnessId;
    if (!this.#adapters.has(harnessId)) {
      throw new Error(`External Harness '${input.record.harnessId}' is not registered`);
    }
    const initialState = input.restoredState ?? input.session.initialState;
    const effectiveModel = initialState.effectiveModel ?? input.requestedModel;
    const effectiveThinkingOptionId =
      initialState.effectiveThinkingOptionId ??
      (initialState.availableThinkingOptions !== undefined
        ? undefined
        : input.requestedThinkingOptionId);
    const effectivePermissionModeId =
      initialState.effectivePermissionModeId ?? input.requestedPermissionModeId;
    const observerState: HarnessSessionState = {
      ...initialState,
      ...(effectiveModel ? { effectiveModel } : {}),
      ...(effectiveThinkingOptionId ? { effectiveThinkingOptionId } : {}),
      ...(effectivePermissionModeId ? { effectivePermissionModeId } : {}),
    };
    // A Subagent Thread can be opened while its Subagent is still running. Its
    // live status lives in the Host, not in the stored record, so seed it here
    // instead of publishing a Thread that claims to be idle.
    const running = this.#subagentRunning(input.record.hostThreadId);
    let steeredTurnIds = this.#steeredTurnIds.get(input.record.hostThreadId);
    if (!steeredTurnIds) {
      steeredTurnIds = new Set();
      this.#steeredTurnIds.set(input.record.hostThreadId, steeredTurnIds);
    }
    const pendingClearRef = this.#pendingUsageSnapshotClears.get(input.record.hostThreadId);
    this.#pendingUsageSnapshotClears.delete(input.record.hostThreadId);
    const hasInitialPersistedUsage =
      extractPersistedUsageValues(input.session.initialUsage) !== null;
    const preservePendingClear =
      pendingClearRef !== undefined &&
      input.record.nativeSessionRef !== undefined &&
      JSON.stringify(pendingClearRef) === JSON.stringify(input.record.nativeSessionRef) &&
      Boolean(input.record.usageSnapshot);
    const externalThread: ExternalThread = {
      id: input.record.hostThreadId,
      cwd: input.record.cwd,
      harnessId,
      session: input.session,
      outputTask: Promise.resolve(),
      ...(effectiveModel ? { requestedModel: effectiveModel } : {}),
      ...(effectiveThinkingOptionId
        ? { requestedThinkingOptionId: effectiveThinkingOptionId }
        : {}),
      ...(effectivePermissionModeId
        ? { requestedPermissionModeId: effectivePermissionModeId }
        : {}),
      record: input.record,
      unsubmittedPrewarm: input.unsubmittedPrewarm === true,
      sessionId: input.sessionId,
      stateObserver: new SessionStateObserver(observerState),
      thread: running
        ? { ...input.thread, status: { type: "active", activeFlags: [] } }
        : input.thread,
      transportModelId: input.transportModelId ?? input.record.transportModelId,
      turns: input.turns,
      historicalPlans: input.historicalPlans ?? new Map(),
      hasLoadedHistory: input.historyHydrated ?? true,
      historyHydrated: input.historyHydrated ?? true,
      running,
      activeTurnId: null,
      admittingTurnId: null,
      autonomousTurnSequence: 0,
      latestUsage: input.session.initialUsage,
      restoredUsageSnapshot: preservePendingClear
        ? null
        : initialRestoredUsageSnapshot(input.record, input.session.initialUsage),
      usageSnapshotCleared: preservePendingClear && !hasInitialPersistedUsage,
      usageHistoryComplete: null,
      hasLiveUsageObservation: false,
      hasCompletedLiveTurn: false,
      livePlan: null,
      usageMeter: new UsageMeter(),
      usageTurnId: null,
      projectedTurns: new Map(),
      responseGates: new Map(),
      pendingSteerProjections: new Set(),
      ephemeralTurnIds: new Set(),
      pendingIdentityTurns: [],
      persistenceError: null,
      projectedTerminalTurnId: null,
      ignoredInteractionIds: new Set(),
      sessionUnavailable: false,
      preserveStoredModelOnFallback: input.preserveStoredModelOnFallback === true,
      pendingStoredThinkingOptionId: input.pendingStoredThinkingOptionId,
      pendingStoredModel: input.pendingStoredModel,
      steeredTurnIds,
    };
    if (!input.record.subagent) {
      this.#historyCapabilities.set(harnessId, input.session.capabilities.history);
      if (input.session.capabilities.persistentPlan === true) {
        this.#persistentPlanHarnesses.add(harnessId);
      }
    }
    this.#restoreUsageMeasurements(externalThread);
    const preview = this.#detachedPreviews.get(externalThread.id);
    if (preview && input.record.preview === undefined) externalThread.retainedPreview = preview;
    this.#detachedPreviews.delete(externalThread.id);
    this.#adoptPendingIdentityTurns(externalThread);
    this.#threads.set(externalThread.id, externalThread);
    if (preservePendingClear) {
      this.scheduleUsageSnapshotFlush(externalThread);
    }
    this.idleRelease.touch(externalThread);
    externalThread.outputTask = this.#consumeOutputs(externalThread);
    this.#onWorkspace?.(externalThread.cwd);
    return externalThread;
  }

  /** Commit before executing user work; return whether a Thread can now be published. */
  async submitPrewarm(thread: ExternalThread): Promise<boolean> {
    if (!thread.unsubmittedPrewarm) return false;
    const nativeRef = thread.stateObserver.state.nativeRef;
    if (nativeRef) {
      thread.record = await this.#repository.commitNative(thread.id, nativeRef);
    }
    // Deferred identity is committed by a later Session event; it need not block Turn output.
    // Keep the draft hidden on persistence failure, without executing user work.
    thread.unsubmittedPrewarm = false;
    return thread.record.state === "ready";
  }

  async replace(
    current: ExternalThread,
    input: {
      record: StoredThreadRecordV1;
      session: HarnessSession;
      sessionId: string;
      thread: JsonObject;
      turns: JsonObject[];
      historicalPlans: ReadonlyMap<string, TodoPlan>;
      restoredState?: HarnessSessionState;
      preserveStoredModelOnFallback?: boolean;
      removedFailedTurnIds?: ReadonlySet<string>;
    },
  ): Promise<ExternalThread> {
    if (
      current.running ||
      current.admittingTurnId !== null ||
      this.#threads.get(current.id) !== current ||
      input.record.hostThreadId !== current.id
    ) {
      throw new Error("External Thread runtime cannot replace an active or stale Session");
    }
    // Rollback callers have already committed input.record and own the replacement.
    // Retire the replaced Session's usage persistence before draining its outputs so no
    // delayed flush can race with the rollback boundary.
    this.#retiredUsageThreads.add(current);
    this.#cancelUsageSnapshotFlush(current.id);
    try {
      await current.session.close();
      await current.outputTask;
    } catch (error) {
      this.#diagnose(error);
    }
    await this.#usageSnapshotWrites.run(current.id, async () => undefined);
    this.#cancelUsageSnapshotFlush(current.id);
    await this.#retireSubagents(current, true);
    const live = this.#liveFailures.get(current.id);
    pruneLiveFailures(
      live,
      current.record.turnMappings,
      input.record.turnMappings,
      input.removedFailedTurnIds,
    );
    if (live?.size === 0) this.#liveFailures.delete(current.id);
    const preserveStoredModelOnFallback =
      input.preserveStoredModelOnFallback ?? current.preserveStoredModelOnFallback;
    const replacementState = input.restoredState ?? input.session.initialState;
    const recordSelection = decodeExternalTransportSelection(
      input.record.harnessId,
      input.record.transportModelId,
    );
    const liveSelection = replacementState.effectiveModel
      ? {
          model: replacementState.effectiveModel,
          ...(replacementState.effectiveThinkingOptionId
            ? { thinkingOptionId: replacementState.effectiveThinkingOptionId }
            : {}),
          ...(replacementState.effectivePermissionModeId
            ? { permissionModeId: replacementState.effectivePermissionModeId }
            : recordSelection?.permissionModeId
              ? { permissionModeId: recordSelection.permissionModeId }
              : {}),
        }
      : null;
    const transportModelId = liveSelection
      ? encodeExternalTransportSelection(input.record.harnessId, liveSelection)
      : input.record.transportModelId;
    const turns = this.#mergeFailedTurns(input.record, input.turns);
    this.#cancelUsageSnapshotFlush(current.id);
    this.#pendingUsageSnapshotClears.delete(current.id);
    this.#threads.delete(current.id);
    return this.register({
      ...input,
      transportModelId,
      preserveStoredModelOnFallback,
      pendingStoredModel:
        input.preserveStoredModelOnFallback === false ? undefined : current.pendingStoredModel,
      pendingStoredThinkingOptionId: current.pendingStoredThinkingOptionId,
      turns,
      thread: { ...input.thread, turns: ownTurns(input.record, turns) },
    });
  }

  failedTurnStatus(thread: ExternalThread, turnId: string): HostFailedTurnStatus {
    return classifyHostFailedTurn(thread.record, this.#liveFailures.get(thread.id), turnId);
  }

  async pruneHostFailedTurns(
    current: ExternalThread,
    ids: readonly HostTurnId[],
  ): Promise<JsonObject | null> {
    const expected = current.record;
    return this.#withLifecycle(current.id, () =>
      this.#historyWrites.run(current.id, async () => {
        if (
          this.#threads.get(current.id) !== current ||
          current.record.revision !== expected.revision ||
          current.running ||
          current.admittingTurnId !== null
        )
          return null;
        const record = await this.#repository.removeFailedTurns(expected, ids);
        const live = this.#liveFailures.get(current.id);
        const running = this.#hasRunningDescendants(current.id) || hasOpenDetachedCommands(current);
        const thread = applyHostFailedTurnPrune(current, record, live, ids, running);
        if (live?.size === 0) this.#liveFailures.delete(current.id);
        this.#coldHistoryCache.delete(current.id);
        return thread;
      }),
    );
  }

  async #retireSubagents(parent: ExternalThread, bestEffort = false): Promise<void> {
    const parentId = parent.id;
    const ancestors = new Map<string, Promise<StoredThreadRecordV1 | null>>();
    const descendant = async (record: StoredThreadRecordV1 | null): Promise<boolean> => {
      const visited = new Set<string>();
      let ownerId = record?.subagent?.parentHostThreadId;
      while (ownerId && !visited.has(ownerId)) {
        if (ownerId === parentId) return true;
        visited.add(ownerId);
        let ancestor = ancestors.get(ownerId);
        if (!ancestor) {
          ancestor = this.#repository.find(ownerId);
          ancestors.set(ownerId, ancestor);
        }
        ownerId = (await ancestor)?.subagent?.parentHostThreadId;
      }
      return false;
    };
    // A descendant may be open without its intermediate parent loaded. Follow
    // stored ancestry, including in-flight restores, not just loaded children.
    for (const [id, pending] of this.#lifecycle.pending()) {
      if (id !== parentId && (await descendant(await this.#repository.find(id)))) await pending;
    }
    for (const child of [...this.#threads.values()]) {
      if (!(await descendant(child.record))) continue;
      const retire = async () => {
        if (this.#threads.get(parentId) !== parent || this.#threads.get(child.id) !== child) return;
        if (bestEffort) {
          this.remove(child.id);
          await child.session.close();
          await child.outputTask;
        } else {
          child.sessionUnavailable = true;
          await this.#lifecycle.release(child.id, child.session, child.outputTask);
          if (this.#threads.get(child.id) === child) this.remove(child.id);
        }
      };
      if (bestEffort) await retire().catch(this.#diagnose);
      else await this.#withLifecycle(child.id, retire);
    }
  }

  async locate(threadId: string): Promise<ExternalThreadLocation> {
    try {
      return await this.#withLifecycle(threadId, () => this.#locate(threadId));
    } catch (error) {
      return { kind: "error", error: recoveryError(error) };
    }
  }

  async renameTitle(
    threadId: string,
    title: string,
  ): Promise<
    | { kind: "official" }
    | { kind: "error"; error: ExternalThreadRpcError }
    | { kind: "readOnly" }
    | { kind: "persistFailed" }
    | { kind: "renamed"; record: StoredThreadRecordV1 }
  > {
    try {
      return await this.#withLifecycle(threadId, async () => {
        const location = await this.#locate(threadId);
        if (location.kind !== "external") return location;
        if (location.record.subagent) return { kind: "readOnly" };
        let record: StoredThreadRecordV1;
        try {
          record = await this.#repository.setTitle(location.record.hostThreadId, title, {
            ifUnnamed: false,
          });
        } catch {
          return { kind: "persistFailed" };
        }
        if (location.thread) {
          location.thread.record = record;
          location.thread.thread.name = record.title;
          location.thread.thread.updatedAt = Math.floor(Date.now() / 1000);
        }
        return { kind: "renamed", record };
      });
    } catch (error) {
      return { kind: "error", error: recoveryError(error) };
    }
  }

  async #locate(threadId: string): Promise<ExternalThreadLocation> {
    const loaded = this.#threads.get(threadId);
    if (loaded) return { kind: "external", record: loaded.record, thread: loaded };
    let record: StoredThreadRecordV1 | null;
    try {
      record = await this.#repository.find(threadId);
    } catch {
      return {
        kind: "error",
        error: { code: -32081, message: "External Thread ownership could not be read" },
      };
    }
    if (!record) return { kind: "official" };
    if (
      (record.state !== "ready" || !record.nativeSessionRef) &&
      !isDeferredPendingRecord(record)
    ) {
      return {
        kind: "error",
        error: { code: -32079, message: "External Native Session is unavailable" },
      };
    }
    return { kind: "external", record, thread: null };
  }

  async resolve(
    threadId: string,
    options?: {
      touch?: boolean;
      preserveUpdatedAt?: boolean;
      skipInitialSnapshot?: boolean;
      cwd?: string;
      recreateEmptySessionOnNotFound?: boolean;
    },
  ): Promise<ExternalThreadResolution> {
    try {
      return await this.#withLifecycle(threadId, async () => {
        // Read after admission, never act on a location captured before another recovery.
        const location = await this.#locate(threadId);
        if (location.kind !== "external") return location;
        if (location.thread) {
          if (location.thread.sessionUnavailable && this.#idleForRestore(location.thread)) {
            await this.#dropIdleSession(location.thread);
            // register/remove can be used by other Host lifecycle owners. A late close must
            // neither remove their replacement nor open a second owner over it.
            const current = this.#threads.get(threadId);
            if (current) return { kind: "external", thread: current, historyFresh: false };
          } else {
            if (options?.touch !== false) this.idleRelease.touch(location.thread);
            return { kind: "external", thread: location.thread, historyFresh: false };
          }
        }
        return this.#restore(location.record, undefined, options);
      });
    } catch (error) {
      return { kind: "error", error: recoveryError(error) };
    }
  }

  /**
   * Read-only history lookup that never resets idle-release timers on already-loaded Sessions,
   * uses stateless Adapter snapshots when available, and optionally performs a bounded ephemeral
   * resume-and-close fallback without registering a resident Session.
   */
  async readCold(
    threadId: string,
    options?: ReadColdExternalThreadOptions,
  ): Promise<ExternalThreadColdRead> {
    try {
      const project = (
        record: StoredThreadRecordV1,
        snapshot: HostThreadSnapshot,
        failures?: StoredThreadRecordV1["failedTurns"],
      ) =>
        options?.readOnlyProjection
          ? this.#repository.projectStoredSnapshot(record, snapshot)
          : this.#alignDetachedSnapshot(record, snapshot, failures, { preserveUpdatedAt: true });
      // Read-only projection must never trigger a release retry on a pending close.
      if (options?.readOnlyProjection && this.#lifecycle.isReleasing(threadId)) {
        return { kind: "unsupported" };
      }
      const initial = await this.#withLifecycle(
        threadId,
        async (): Promise<ExternalThreadColdRead | { kind: "ephemeral-needed" }> => {
          let location: ExternalThreadLocation | undefined;
          let cacheHistory = true;
          // Looking up a released Session via the ordinary path can retire its owner and persist usage.
          if (options?.readOnlyProjection) {
            if (this.#lifecycle.isReleasing(threadId)) return { kind: "unsupported" };
            const loaded = this.#threads.get(threadId);
            if (loaded) {
              if (loaded.sessionUnavailable || this.idleRelease.failure(loaded))
                return { kind: "unsupported" };
              if (loaded.hasLoadedHistory) return { kind: "loaded", thread: loaded };
              // A live Session may still be waiting on its original history. Try the
              // stateless projection below without restoring or changing that Session.
              const record = await this.#repository.find(threadId);
              if (record?.state !== "ready" || record.subagent) return { kind: "unsupported" };
              cacheHistory = false;
              location = { kind: "external", record, thread: null };
            }
          }
          location ??= await this.#locate(threadId);
          if (location.kind !== "external") return location;
          if (location.thread) {
            if (location.thread.sessionUnavailable && this.#idleForRestore(location.thread)) {
              await this.#dropIdleSession(location.thread);
              const current = this.#threads.get(threadId);
              if (current) return { kind: "loaded", thread: current };
            } else {
              return { kind: "loaded", thread: location.thread };
            }
          }
          const record = location.record;
          if (!record.nativeSessionRef) return { kind: "unsupported" };
          const harnessId = record.harnessId as ExternalHarnessId;
          const adapter = this.#adapters.get(harnessId);
          if (record.subagent) {
            if (
              !adapter?.subagents ||
              (options?.readOnlyProjection
                ? adapter.subagents.supportsAvailableOnly !== true
                : this.#subagentRunning(record.hostThreadId))
            ) {
              return { kind: "unsupported" };
            }
            const readSubagentCold = async (
              current: StoredThreadRecordV1,
              attempt = 0,
            ): Promise<ExternalThreadColdRead> => {
              const subagent = current.subagent;
              const parent = current.nativeSessionRef as NativeSessionRef | undefined;
              if (!subagent || !parent || !adapter.subagents) return { kind: "unsupported" };
              const snapshot = await adapter.subagents.readSnapshot({
                parent,
                nativeSubagentId: subagent.nativeSubagentId,
                cwd: current.cwd,
                ...(options?.readOnlyProjection ? { availableOnly: true } : {}),
              });
              const latest = await this.#repository.find(current.hostThreadId);
              if (options?.readOnlyProjection && latest?.revision !== current.revision) {
                return { kind: "unsupported" };
              }
              if (
                attempt < 2 &&
                latest?.state === "ready" &&
                latest.subagent &&
                latest.nativeSessionRef &&
                JSON.stringify(latest.nativeSessionRef) !== JSON.stringify(parent)
              ) {
                return readSubagentCold(latest, attempt + 1);
              }
              if (!snapshot.ok) {
                if (snapshot.error.code === "unsupported") return { kind: "unsupported" };
                return {
                  kind: "error",
                  error: mapExternalThreadHarnessError(snapshot.error, "read"),
                };
              }
              const aligned = await project(current, snapshot.value);
              if (!aligned) return { kind: "unsupported" };
              const { effectiveModel, effectiveThinkingOptionId, effectivePermissionModeId } =
                await this.#snapshotSelection(
                  aligned.record,
                  snapshot.value.state,
                  aligned.record.transportModelId,
                  options?.readOnlyProjection,
                );
              const sessionId = await this.#repository.sessionTreeId(aligned.record);
              const thread = externalThreadValue({
                record: aligned.record,
                turns: aligned.turns,
                sessionId,
              });
              return {
                kind: "cold",
                record: aligned.record,
                sessionId,
                thread,
                turns: aligned.turns,
                historicalPlans: aligned.historicalPlans,
                persistentPlan:
                  snapshot.value.persistentPlan === true ||
                  this.#persistentPlanHarnesses.has(harnessId),
                configuration: {
                  ...(effectiveModel ? { effectiveModel } : {}),
                  ...(effectiveThinkingOptionId ? { effectiveThinkingOptionId } : {}),
                  ...(effectivePermissionModeId ? { effectivePermissionModeId } : {}),
                },
              };
            };
            return readSubagentCold(record);
          }
          if (adapter?.readSnapshot) {
            const snapshot = await adapter.readSnapshot({
              nativeRef: record.nativeSessionRef as NativeSessionRef,
              cwd: record.cwd,
            });
            if (snapshot.ok) {
              const aligned = await project(record, snapshot.value, this.#failedTurns(record));
              if (!aligned) return { kind: "unsupported" };
              return this.#buildColdRead(aligned, harnessId, snapshot.value, {
                cacheHistory,
                readOnlyProjection: options?.readOnlyProjection === true,
              });
            }
            if (snapshot.error.code !== "unsupported") {
              return {
                kind: "error",
                error: mapExternalThreadHarnessError(snapshot.error, "read"),
              };
            }
          }
          if (options?.readOnlyProjection || !options?.allowEphemeralRestore)
            return { kind: "unsupported" };
          if (!adapter) {
            return {
              kind: "error",
              error: { code: -32077, message: "External Harness is unavailable" },
            };
          }
          return { kind: "ephemeral-needed" };
        },
        { retryRelease: options?.readOnlyProjection !== true },
      );
      if (initial.kind !== "ephemeral-needed") return initial;
      // Acquire the restore slot outside the per-Thread lifecycle lane so gate saturation or
      // unconfirmed closes on other Threads never deadlock unrelated Threads' resolve()/turn/start.
      const lease = await this.#ephemeralRestoreGate.acquire();
      return await this.#readColdWithEphemeralLease(threadId, lease);
    } catch (error) {
      return { kind: "error", error: recoveryError(error) };
    }
  }

  async #snapshotSelection(
    record: StoredThreadRecordV1,
    state: HostThreadSnapshot["state"],
    transportModelId: string,
    _readOnly = false,
  ) {
    const saved = decodeExternalTransportSelection(record.harnessId, transportModelId);
    const catalog =
      this.#threads.get(record.hostThreadId)?.session.modelCatalog?.() ??
      (await this.#cachedCatalog?.(record.harnessId).catch(() => undefined));
    const adapter = this.#adapters.get(record.harnessId as ExternalHarnessId);
    const selection = await normalizeAdapterSelection(
      catalog ? adapter : undefined,
      {
        model: state?.effectiveModel ?? saved?.model,
        thinkingOptionId: state?.effectiveThinkingOptionId ?? saved?.thinkingOptionId,
      },
      record.cwd,
      catalog,
    );
    return {
      effectiveModel: selection.model,
      effectiveThinkingOptionId: selection.thinkingOptionId,
      effectivePermissionModeId: state?.effectivePermissionModeId ?? saved?.permissionModeId,
    };
  }

  async #buildColdRead(
    aligned: Awaited<ReturnType<ExternalThreadRepository["alignSnapshot"]>>,
    harnessId: ExternalHarnessId,
    snapshot: HostThreadSnapshot,
    {
      transportModelId = aligned.record.transportModelId,
      persistentPlanCapability = false,
      cacheHistory = true,
      readOnlyProjection = false,
    }: {
      transportModelId?: string;
      persistentPlanCapability?: boolean;
      cacheHistory?: boolean;
      readOnlyProjection?: boolean;
    } = {},
  ): Promise<Extract<ExternalThreadColdRead, { kind: "cold" }>> {
    const { effectiveModel, effectiveThinkingOptionId, effectivePermissionModeId } =
      await this.#snapshotSelection(
        aligned.record,
        snapshot.state,
        transportModelId,
        readOnlyProjection,
      );
    const sessionId = await this.#repository.sessionTreeId(aligned.record);
    const historical = this.#mergeFailedTurns(aligned.record, aligned.turns);
    const turns = readOnlyProjection
      ? historical
      : this.#overlayPendingIdentityTurns(historical, this.#detachedIdentities(aligned.record));
    const thread = externalThreadValue({
      record: aligned.record,
      turns,
      sessionId,
      fallbackPreview: this.#detachedPreviews.get(aligned.record.hostThreadId),
    });
    if (cacheHistory) {
      this.#coldHistoryCache.set(aligned.record.hostThreadId, {
        revision: aligned.record.revision,
        turns: historical,
        historicalPlans: new Map(aligned.historicalPlans),
      });
    }
    return {
      kind: "cold",
      record: aligned.record,
      sessionId,
      thread,
      turns,
      historicalPlans: aligned.historicalPlans,
      persistentPlan:
        snapshot.persistentPlan === true ||
        persistentPlanCapability ||
        this.#persistentPlanHarnesses.has(harnessId),
      configuration: {
        ...(effectiveModel ? { effectiveModel } : {}),
        ...(effectiveThinkingOptionId ? { effectiveThinkingOptionId } : {}),
        ...(effectivePermissionModeId ? { effectivePermissionModeId } : {}),
      },
    };
  }

  async #readColdWithEphemeralLease(
    threadId: string,
    lease: ConcurrencyLease,
  ): Promise<ExternalThreadColdRead> {
    const callerResult = Promise.withResolvers<ExternalThreadColdRead>();
    let settledForCaller = false;
    const settleCaller = (result: ExternalThreadColdRead) => {
      if (settledForCaller) return;
      settledForCaller = true;
      callerResult.resolve(result);
    };

    let leaseOwnedByRelease = false;
    const lifecycleTask = this.#withLifecycle(
      threadId,
      async (): Promise<ExternalThreadColdRead> => {
        let session: HarnessSession | null = null;
        try {
          if (this.#ephemeralRestoreGate.closed) {
            throw this.#ephemeralRestoreGate.closedError();
          }
          const location = await this.#locate(threadId);
          if (location.kind !== "external") return location;
          if (location.thread) {
            if (location.thread.sessionUnavailable && this.#idleForRestore(location.thread)) {
              await this.#dropIdleSession(location.thread);
              const current = this.#threads.get(threadId);
              if (current) return { kind: "loaded", thread: current };
            } else {
              return { kind: "loaded", thread: location.thread };
            }
          }
          const record = location.record;
          if (!record.nativeSessionRef || record.subagent) return { kind: "unsupported" };
          const harnessId = record.harnessId as ExternalHarnessId;
          const adapter = this.#adapters.get(harnessId);
          if (!adapter) {
            return {
              kind: "error",
              error: { code: -32077, message: "External Harness is unavailable" },
            };
          }

          const restore = await this.#ephemeralRestoreGate.raceWithClose(
            this.#storedSelection(adapter, record),
          );
          const restoredSelection = restore.selection;
          if (this.#ephemeralRestoreGate.closed) {
            throw this.#ephemeralRestoreGate.closedError();
          }
          const openPromise = openWithMissingCwdRecovery({
            record,
            operation: "resume",
            open: (target) =>
              adapter.open({
                kind: "resume",
                cwd: target.cwd,
                environment: threadDelegationEnvironment(this.#environment, target.hostThreadId),
                nativeRef: target.nativeSessionRef as NativeSessionRef,
                knownTurnRefs: target.turnMappings.map(({ nativeTurnRef }) => nativeTurnRef),
                ...(restoredSelection?.model ? { model: restoredSelection.model } : {}),
                ...(restoredSelection?.thinkingOptionId
                  ? { thinkingOptionId: restoredSelection.thinkingOptionId }
                  : {}),
                ...(restoredSelection?.permissionModeId
                  ? { permissionModeId: restoredSelection.permissionModeId }
                  : {}),
              }),
            persistCwd: (hostThreadId, cwd, conditions) =>
              this.#repository.updateMetadata(hostThreadId, { cwd }, conditions),
            releaseSession: async (openedSession) => {
              // Hand off to the enclosing finally block so release uses #lifecycle with lease ownership.
              session = openedSession;
            },
            ...(this.#resolveProjectRoots
              ? { resolveProjectRoots: this.#resolveProjectRoots }
              : {}),
          });

          let opened: Awaited<typeof openPromise>;
          try {
            opened = await this.#ephemeralRestoreGate.raceWithClose(openPromise);
          } catch (error) {
            if (this.#ephemeralRestoreGate.closed) {
              // Fail fast for the caller so shutdown request drains do not stall, while keeping
              // this Thread's lifecycle barrier and drain() active until the late open settles
              // and any late Session is released.
              const shutdownResult: ExternalThreadColdRead = {
                kind: "error",
                error: recoveryError(error),
              };
              settleCaller(shutdownResult);
              try {
                const late = await openPromise;
                if (late.ok) session = late.session;
              } catch {
                // Late open rejected; nothing to close.
              }
              return shutdownResult;
            }
            throw error;
          }

          if (!opened.ok) {
            this.#diagnoseFailure(threadId, "resume", opened.error);
            return {
              kind: "error",
              error: opened.error,
            };
          }
          const activeRecord = opened.record;
          session = opened.session;

          let snapshot: Awaited<ReturnType<HarnessSession["readSnapshot"]>>;
          try {
            snapshot = await this.#ephemeralRestoreGate.raceWithClose(session.readSnapshot());
          } catch (error) {
            if (this.#ephemeralRestoreGate.closed) {
              const shutdownResult: ExternalThreadColdRead = {
                kind: "error",
                error: recoveryError(error),
              };
              settleCaller(shutdownResult);
              return shutdownResult;
            }
            throw error;
          }

          if (!snapshot.ok) {
            return {
              kind: "error",
              error: mapExternalThreadHarnessError(snapshot.error, "read"),
            };
          }
          let aligned = await this.#alignDetachedSnapshot(
            activeRecord,
            snapshot.value,
            this.#failedTurns(activeRecord),
            { preserveUpdatedAt: true },
          );
          const restoredState = snapshot.value.state;
          const effectiveState = this.#effectiveRestoredState(restoredState, session.initialState);
          const projected = await this.#restoredTransport(aligned.record, restore, effectiveState);
          aligned = { ...aligned, record: projected.record };
          return await this.#buildColdRead(aligned, harnessId, snapshot.value, {
            transportModelId: projected.transportModelId,
            persistentPlanCapability: session.capabilities.persistentPlan === true,
          });
        } finally {
          if (session) {
            leaseOwnedByRelease = true;
            await this.#lifecycle
              .release(threadId, session, Promise.resolve(), () => lease.release())
              .catch((error: unknown) => {
                if (!settledForCaller && !this.#ephemeralRestoreGate.closed) throw error;
                this.#diagnose(error);
              });
          } else {
            lease.release();
          }
        }
      },
    );

    void lifecycleTask.then(
      (result) => settleCaller(result),
      (error) => {
        if (!leaseOwnedByRelease) lease.release();
        settleCaller({ kind: "error", error: recoveryError(error) });
      },
    );

    try {
      return await this.#ephemeralRestoreGate.raceWithClose(callerResult.promise);
    } catch (error) {
      const shutdownResult: ExternalThreadColdRead = {
        kind: "error",
        error: recoveryError(error),
      };
      settleCaller(shutdownResult);
      return shutdownResult;
    }
  }

  async refresh(
    thread: ExternalThread,
    options?: { preserveUpdatedAt?: boolean },
  ): Promise<ExternalThreadRpcError | null> {
    try {
      return await this.#withLifecycle(thread.id, () => this.#refresh(thread, options));
    } catch (error) {
      return recoveryError(error);
    }
  }

  async #refresh(
    thread: ExternalThread,
    options?: { preserveUpdatedAt?: boolean },
  ): Promise<ExternalThreadRpcError | null> {
    if (this.#threads.get(thread.id) !== thread) {
      return {
        code: -32076,
        message: "External Session changed during recovery; retry the request",
      };
    }
    if (thread.sessionUnavailable && this.#idleForRestore(thread)) {
      const revived = await this.#reviveIdleSession(thread, options);
      if (revived) return revived;
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      let recordAtRead = thread.record;
      let snapshot = await thread.session.readSnapshot();
      if (!snapshot.ok) {
        // A faulted/closed Session stays registered until it can be revived in place.
        if (
          snapshot.error.code !== "invalidState" ||
          !this.#idleForRestore(thread) ||
          this.#threads.get(thread.id) !== thread
        ) {
          return mapExternalThreadHarnessError(snapshot.error, "read");
        }
        const revived = await this.#reviveIdleSession(thread, options);
        if (revived) return revived;
        recordAtRead = thread.record;
        snapshot = await thread.session.readSnapshot();
        if (!snapshot.ok) return mapExternalThreadHarnessError(snapshot.error, "read");
      }
      const read = snapshot.value;
      let stale = false;
      try {
        await this.#historyWrites.run(thread.id, async () => {
          // A live append may have installed newer history. Retry instead of losing either
          // that mapping or older native Turns discovered by this read.
          if (thread.record.revision !== recordAtRead.revision) {
            stale = true;
            return;
          }
          const aligned = await this.#repository.alignSnapshot(
            thread.record,
            read,
            this.#failedTurns(thread.record),
            {
              ...(options?.preserveUpdatedAt ? { preserveUpdatedAt: true } : {}),
              ...(thread.pendingIdentityTurns.length
                ? { pendingIdentityTurns: thread.pendingIdentityTurns }
                : {}),
            },
          );
          thread.pendingIdentityTurns = this.#unmappedPendingIdentities(
            aligned.record,
            thread.pendingIdentityTurns,
          );
          // Before native identity exists, an empty Snapshot cannot reconcile the
          // failed or cancelled Turns retained only in this loaded Host Thread.
          const turns =
            aligned.record.state === "creating" &&
            !aligned.record.nativeSessionRef &&
            read.turns.length === 0
              ? thread.turns
              : this.#overlayPendingIdentityTurns(
                  this.#reconcileHistoryTurns(
                    thread,
                    this.#mergeFailedTurns(aligned.record, aligned.turns),
                  ),
                  thread.pendingIdentityTurns,
                );
          thread.record = aligned.record;
          if (turns !== thread.turns) {
            thread.livePlan = null;
            thread.historicalPlans = aligned.historicalPlans;
          }
          thread.turns = turns;
          thread.hasLoadedHistory = true;
          thread.historyHydrated = thread.pendingIdentityTurns.length === 0;
          const activeStatus =
            thread.running ||
            this.#hasRunningDescendants(thread.id) ||
            hasOpenDetachedCommands(thread);
          thread.thread = externalThreadValue({
            record: aligned.record,
            turns,
            sessionId: thread.sessionId,
            running: activeStatus,
          });
        });
      } catch {
        return { code: -32081, message: "External Thread history could not be persisted" };
      }
      if (!stale) return null;
    }
    return {
      code: -32081,
      message: "External Thread history changed during read; retry the request",
    };
  }

  #failedTurns(record: StoredThreadRecordV1) {
    return orderedFailedTurns(record, this.#liveFailures.get(record.hostThreadId));
  }

  #mergeFailedTurns(record: StoredThreadRecordV1, native: JsonObject[]): JsonObject[] {
    const live = this.#liveFailures.get(record.hostThreadId);
    return withFailedTurns(native, orderedFailedTurns(record, live), live);
  }

  /** Native mapping positions count toward the range even if their contents are unavailable. */
  async retainedFailure(threadId: string) {
    const loaded = this.get(threadId);
    const record = loaded?.record ?? (await this.#repository.find(threadId));
    if (!record || loaded?.activeTurnId || loaded?.admittingTurnId) return;
    const turns = ownTurns(
      record,
      this.#mergeFailedTurns(
        record,
        record.turnMappings.map(({ hostTurnId }) => ({ id: hostTurnId })),
      ),
    );
    const latest = turns.at(-1);
    if (latest?.status !== "failed" || (loaded && loaded.projectedTerminalTurnId !== latest.id))
      return;
    return { record, turns: turns.map((turn) => (turn.status === "failed" ? turn : undefined)) };
  }

  #unmappedPendingIdentities(
    record: StoredThreadRecordV1,
    pending: PendingIdentityTurn[],
  ): PendingIdentityTurn[] {
    if (!pending.length) return pending;
    const mappedIds = new Set(record.turnMappings.map(({ hostTurnId }) => hostTurnId));
    return pending.filter(({ hostTurnId }) => !mappedIds.has(hostTurnId));
  }

  #detachedIdentities(record: StoredThreadRecordV1): PendingIdentityTurn[] {
    const detached = this.#detachedPendingIdentityTurns.get(record.hostThreadId);
    const ref = record.nativeSessionRef;
    if (
      detached &&
      detached.nativeSessionRef?.harnessId === ref?.harnessId &&
      detached.nativeSessionRef?.nativeSessionId === ref?.nativeSessionId
    ) {
      return detached.turns;
    }
    return [];
  }

  #keepDetachedIdentities(record: StoredThreadRecordV1, pending: PendingIdentityTurn[]): void {
    const turns = this.#unmappedPendingIdentities(record, pending);
    if (turns.length) {
      this.#detachedPendingIdentityTurns.set(record.hostThreadId, {
        nativeSessionRef: record.nativeSessionRef,
        turns,
      });
    } else {
      this.#detachedPendingIdentityTurns.delete(record.hostThreadId);
    }
  }

  #alignDetachedSnapshot(
    record: StoredThreadRecordV1,
    snapshot: HostThreadSnapshot,
    failures: StoredThreadRecordV1["failedTurns"],
    options?: { preserveUpdatedAt?: boolean },
  ) {
    return this.#historyWrites.run(record.hostThreadId, async () => {
      const pending = this.#detachedIdentities(record);
      const aligned = await this.#repository.alignSnapshot(
        record,
        snapshot,
        failures,
        pending.length ? { ...options, pendingIdentityTurns: pending } : options,
      );
      // A concurrent registration or shutdown may have taken ownership while alignment wrote.
      if (pending.length && this.#detachedIdentities(aligned.record) === pending) {
        this.#keepDetachedIdentities(aligned.record, pending);
      }
      return aligned;
    });
  }

  #overlayPendingIdentityTurns(
    turns: JsonObject[],
    pendingTurns: readonly PendingIdentityTurn[],
  ): JsonObject[] {
    if (!pendingTurns.length) return turns;
    const insertedAfter = new Map<string | undefined, string>();
    let overlaid = turns;
    for (const pending of pendingTurns) {
      if (!pending.turn || overlaid.some(({ id }) => id === pending.hostTurnId)) continue;
      if (overlaid === turns) overlaid = [...turns];
      const anchor = insertedAfter.get(pending.afterHostTurnId) ?? pending.afterHostTurnId;
      const boundary = anchor === undefined ? -1 : overlaid.findIndex(({ id }) => id === anchor);
      if (anchor === undefined || boundary >= 0) {
        overlaid.splice(boundary + 1, 0, pending.turn);
      } else {
        overlaid.push(pending.turn);
      }
      insertedAfter.set(pending.afterHostTurnId, pending.hostTurnId);
    }
    return overlaid;
  }

  /** Keep still-unmapped live Turn identities on a restored Thread until history names them. */
  #adoptPendingIdentityTurns(thread: ExternalThread): void {
    const pending = this.#detachedIdentities(thread.record);
    this.#detachedPendingIdentityTurns.delete(thread.id);
    thread.pendingIdentityTurns = this.#unmappedPendingIdentities(thread.record, pending);
    if (!thread.pendingIdentityTurns.length) return;
    thread.turns = this.#overlayPendingIdentityTurns(thread.turns, thread.pendingIdentityTurns);
    thread.historyHydrated = false;
    thread.thread = externalThreadValue({
      record: thread.record,
      turns: thread.turns,
      sessionId: thread.sessionId,
      running: thread.running,
    });
  }

  #reconcileHistoryTurns(thread: ExternalThread, turns: JsonObject[]): JsonObject[] {
    const previous = thread.turns.map((turn) => {
      const background = thread.projectedTurns
        .get(turn.id as HostTurnId)
        ?.projector.backgroundWireItems();
      if (!background?.size || !Array.isArray(turn.items)) return turn;
      // The background replay overlay owns reconciliation of post-Turn text.
      // Settled background Items can also be present in the cached snapshot.
      const backgroundIds = new Set<unknown>(background.keys());
      for (const item of background.values()) backgroundIds.add(item.id);
      const items = turn.items.filter(
        (item) =>
          !(item && typeof item === "object" && !Array.isArray(item) && backgroundIds.has(item.id)),
      );
      return { ...turn, items };
    });
    return reconcileExternalTurnItemIds(previous, turns);
  }

  #effectiveRestoredState(
    restoredState: HarnessSessionState | undefined,
    initialState: HarnessSessionState,
  ): HarnessSessionState {
    if (!restoredState) {
      return initialState;
    }
    if (restoredState.effectiveModel) {
      return {
        ...restoredState,
        ...(restoredState.effectivePermissionModeId
          ? {}
          : initialState.effectivePermissionModeId
            ? { effectivePermissionModeId: initialState.effectivePermissionModeId }
            : {}),
      };
    }
    const { effectiveThinkingOptionId: _ignoredInitialThinking, ...baseInitialState } =
      initialState;
    return {
      ...baseInitialState,
      ...restoredState,
      ...(initialState.effectiveModel ? { effectiveModel: initialState.effectiveModel } : {}),
      ...(restoredState.effectivePermissionModeId
        ? { effectivePermissionModeId: restoredState.effectivePermissionModeId }
        : initialState.effectivePermissionModeId
          ? { effectivePermissionModeId: initialState.effectivePermissionModeId }
          : {}),
    };
  }

  async #storedSelection(
    adapter: HarnessAdapter,
    record: StoredThreadRecordV1,
  ): Promise<RestoreSelection> {
    const saved = decodeExternalTransportSelection(record.harnessId, record.transportModelId);
    if (!saved?.model && !saved?.thinkingOptionId) {
      return {
        selection: saved,
        thinkingVerified: false,
        migrated: false,
        unmatchedStoredModel: false,
        catalogUnavailable: false,
      };
    }
    const catalog = await storedModelCatalog(adapter, { cwd: record.cwd });
    if (!catalog) {
      return {
        selection: saved,
        thinkingVerified: false,
        migrated: false,
        unmatchedStoredModel: false,
        catalogUnavailable: true,
      };
    }
    const {
      model,
      thinkingOptionId,
      unmatchedStoredModel,
      thinkingVerified,
      deferredThinkingValidation,
    } = await normalizeStoredSelection(saved, catalog, record.harnessId, adapter, true, "unknown");
    const migrated =
      !sameHarnessModelRef(model, saved.model) || thinkingOptionId !== saved.thinkingOptionId;
    const selection: ExternalConfigurationSelection = {
      ...(saved.permissionModeId ? { permissionModeId: saved.permissionModeId } : {}),
      ...(!unmatchedStoredModel && model ? { model } : {}),
      ...(thinkingOptionId && (thinkingVerified || deferredThinkingValidation)
        ? { thinkingOptionId }
        : {}),
    };
    return {
      selection,
      migrated,
      thinkingVerified,
      unmatchedStoredModel,
      catalogUnavailable: false,
    };
  }

  async #restoredTransport(
    record: StoredThreadRecordV1,
    restore: RestoreSelection,
    state: HarnessSessionState | undefined,
  ) {
    const {
      selection: saved,
      migrated,
      unmatchedStoredModel,
      catalogUnavailable,
      thinkingVerified,
    } = restore;
    const persisted = decodeExternalTransportSelection(record.harnessId, record.transportModelId);
    const preservedPermissionModeId =
      state?.effectivePermissionModeId ?? saved?.permissionModeId ?? persisted?.permissionModeId;
    const selection =
      state?.effectiveModel || state?.effectiveThinkingOptionId
        ? {
            ...(state.effectiveModel ? { model: state.effectiveModel } : {}),
            ...(state.effectiveThinkingOptionId
              ? { thinkingOptionId: state.effectiveThinkingOptionId }
              : {}),
            ...(preservedPermissionModeId ? { permissionModeId: preservedPermissionModeId } : {}),
          }
        : migrated && !unmatchedStoredModel
          ? saved
          : null;
    const transportModelId = selection
      ? encodeExternalTransportSelection(record.harnessId, selection)
      : record.transportModelId;
    const expectedThinking = saved?.thinkingOptionId ?? persisted?.thinkingOptionId;
    // A native snapshot may supersede a *known* catalog selection. An alias or
    // an unobserved target needs an exact confirmation before replacing storage.
    const nativeSelection =
      thinkingVerified && !migrated && state?.effectiveModel && state.effectiveThinkingOptionId;
    const pendingStoredThinkingOptionId =
      !nativeSelection &&
      persisted?.thinkingOptionId &&
      state?.effectiveThinkingOptionId !== expectedThinking
        ? expectedThinking
        : undefined;
    const preserveStoredModelOnFallback =
      (unmatchedStoredModel || (catalogUnavailable && !!persisted?.model)) &&
      !sameHarnessModelRef(state?.effectiveModel, persisted?.model);
    const pendingStoredModel =
      persisted?.model &&
      (preserveStoredModelOnFallback || migrated || !state?.effectiveModel) &&
      !sameHarnessModelRef(state?.effectiveModel, saved?.model ?? persisted.model)
        ? (saved?.model ?? persisted.model)
        : undefined;
    const changed =
      selection &&
      (!sameHarnessModelRef(selection.model, saved?.model) ||
        selection.thinkingOptionId !== saved?.thinkingOptionId ||
        selection.permissionModeId !== saved?.permissionModeId);
    const confirmedCanonicalMigration =
      migrated &&
      (!saved?.model || sameHarnessModelRef(state?.effectiveModel, saved.model)) &&
      (!saved?.thinkingOptionId || state?.effectiveThinkingOptionId === saved.thinkingOptionId);
    const canPersist =
      !preserveStoredModelOnFallback &&
      !pendingStoredThinkingOptionId &&
      !pendingStoredModel &&
      !catalogUnavailable &&
      (!persisted?.model || !!state?.effectiveModel);
    if (
      canPersist &&
      ((!migrated && changed) || confirmedCanonicalMigration) &&
      transportModelId !== record.transportModelId
    ) {
      try {
        record = await this.#repository.setTransportModelId(record.hostThreadId, transportModelId);
      } catch (error) {
        this.#diagnose(error);
      }
    }
    return {
      record,
      transportModelId,
      preserveStoredModelOnFallback,
      pendingStoredThinkingOptionId,
      pendingStoredModel,
    };
  }

  async #reviveIdleSession(
    thread: ExternalThread,
    options?: { preserveUpdatedAt?: boolean },
  ): Promise<ExternalThreadRpcError | null> {
    thread.sessionUnavailable = true;
    const harnessId = thread.record.harnessId as ExternalHarnessId;
    const adapter = this.#adapters.get(harnessId);
    const isDeferredCreate = isDeferredPendingRecord(thread.record);
    if (!adapter || (!thread.record.nativeSessionRef && !isDeferredCreate)) {
      await this.#dropIdleSession(thread);
      return { code: -32077, message: "External Harness is unavailable" };
    }
    await this.#lifecycle.release(thread.id, thread.session, thread.outputTask);
    if (this.#threads.get(thread.id) !== thread) {
      return { code: -32076, message: "External Thread recovery failed" };
    }
    // Flush pending telemetry (including deferred updates or explicit clears) before replacing the Session.
    await this.persistUsageTelemetry(thread);
    await this.#retireSubagents(thread);
    if (this.#threads.get(thread.id) !== thread) {
      return { code: -32076, message: "External Thread recovery failed" };
    }
    const restore = await this.#storedSelection(adapter, thread.record);
    const restoredSelection = restore.selection;
    const opened = await openWithMissingCwdRecovery({
      record: thread.record,
      operation: isDeferredCreate ? "create" : "resume",
      open: (target) =>
        isDeferredCreate
          ? adapter.open({
              kind: "create",
              cwd: target.cwd,
              environment: threadDelegationEnvironment(this.#environment, target.hostThreadId),
              ...(restoredSelection?.model ? { model: restoredSelection.model } : {}),
              ...(restoredSelection?.thinkingOptionId
                ? { thinkingOptionId: restoredSelection.thinkingOptionId }
                : {}),
              ...(restoredSelection?.permissionModeId
                ? { permissionModeId: restoredSelection.permissionModeId }
                : {}),
            })
          : adapter.open({
              kind: "resume",
              cwd: target.cwd,
              environment: threadDelegationEnvironment(this.#environment, target.hostThreadId),
              nativeRef: target.nativeSessionRef as NativeSessionRef,
              knownTurnRefs: target.turnMappings.map(({ nativeTurnRef }) => nativeTurnRef),
              ...(restoredSelection?.model ? { model: restoredSelection.model } : {}),
              ...(restoredSelection?.thinkingOptionId
                ? { thinkingOptionId: restoredSelection.thinkingOptionId }
                : {}),
              ...(restoredSelection?.permissionModeId
                ? { permissionModeId: restoredSelection.permissionModeId }
                : {}),
            }),
      persistCwd: (hostThreadId, cwd, conditions) =>
        this.#repository.updateMetadata(hostThreadId, { cwd }, conditions),
      releaseSession: (session) => this.#lifecycle.release(thread.id, session, Promise.resolve()),
      ...(this.#resolveProjectRoots ? { resolveProjectRoots: this.#resolveProjectRoots } : {}),
    });
    if (!opened.ok) {
      this.#diagnoseFailure(thread.id, isDeferredCreate ? "create" : "resume", opened.error);
      await this.#dropIdleSession(thread);
      return opened.error;
    }
    const session = opened.session;
    if (this.#threads.get(thread.id) !== thread) {
      await this.#lifecycle.release(thread.id, session, Promise.resolve());
      return { code: -32076, message: "External Thread recovery failed" };
    }
    try {
      let currentRecord = opened.record;
      if (isDeferredCreate && session.initialState.nativeRef) {
        currentRecord = await this.#repository.commitNative(
          currentRecord.hostThreadId,
          session.initialState.nativeRef,
        );
      }
      const snapshot = await session.readSnapshot();
      if (!snapshot.ok) {
        await this.#lifecycle.release(thread.id, session, Promise.resolve());
        await this.#dropIdleSession(thread);
        return mapExternalThreadHarnessError(snapshot.error, "read");
      }
      let aligned = await this.#repository.alignSnapshot(
        currentRecord,
        snapshot.value,
        this.#failedTurns(currentRecord),
        {
          ...(options?.preserveUpdatedAt ? { preserveUpdatedAt: true } : {}),
          ...(thread.pendingIdentityTurns.length
            ? { pendingIdentityTurns: thread.pendingIdentityTurns }
            : {}),
        },
      );
      if (this.#threads.get(thread.id) !== thread) {
        await this.#lifecycle.release(thread.id, session, Promise.resolve());
        return { code: -32076, message: "External Thread recovery failed" };
      }
      const restoredState = snapshot.value.state;
      const effectiveState = this.#effectiveRestoredState(restoredState, session.initialState);
      const effectiveModel = restoredState
        ? effectiveState.effectiveModel
        : (effectiveState.effectiveModel ?? restoredSelection?.model);
      const effectiveThinkingOptionId = restoredState
        ? restoredState.effectiveThinkingOptionId
        : (effectiveState.effectiveThinkingOptionId ??
          (effectiveState.availableThinkingOptions !== undefined
            ? undefined
            : restoredSelection?.thinkingOptionId));
      const effectivePermissionModeId = restoredState
        ? restoredState.effectivePermissionModeId
        : (effectiveState.effectivePermissionModeId ?? restoredSelection?.permissionModeId);
      const projected = await this.#restoredTransport(aligned.record, restore, effectiveState);
      aligned = { ...aligned, record: projected.record };
      const { transportModelId, preserveStoredModelOnFallback } = projected;
      if (this.#threads.get(thread.id) !== thread) {
        await this.#lifecycle.release(thread.id, session, Promise.resolve());
        return { code: -32076, message: "External Thread recovery failed" };
      }
      const observerState: HarnessSessionState = {
        ...effectiveState,
        ...(effectiveModel ? { effectiveModel } : {}),
        ...(effectiveThinkingOptionId ? { effectiveThinkingOptionId } : {}),
        ...(effectivePermissionModeId ? { effectivePermissionModeId } : {}),
      };
      thread.pendingIdentityTurns = this.#unmappedPendingIdentities(
        aligned.record,
        thread.pendingIdentityTurns,
      );
      const turns = this.#overlayPendingIdentityTurns(
        this.#reconcileHistoryTurns(thread, this.#mergeFailedTurns(aligned.record, aligned.turns)),
        thread.pendingIdentityTurns,
      );
      const previousNativeSessionRef = thread.record.nativeSessionRef;
      thread.session = session;
      thread.record = aligned.record;
      thread.cwd = aligned.record.cwd;
      thread.turns = turns;
      thread.historicalPlans = aligned.historicalPlans;
      thread.livePlan = null;
      thread.hasLoadedHistory = true;
      thread.historyHydrated = thread.pendingIdentityTurns.length === 0;
      thread.sessionUnavailable = false;
      thread.preserveStoredModelOnFallback = preserveStoredModelOnFallback;
      thread.pendingStoredThinkingOptionId = projected.pendingStoredThinkingOptionId;
      thread.pendingStoredModel = projected.pendingStoredModel;
      thread.persistenceError = null;
      thread.transportModelId = transportModelId;
      if (effectiveModel) thread.requestedModel = effectiveModel;
      else delete thread.requestedModel;
      if (effectiveThinkingOptionId) thread.requestedThinkingOptionId = effectiveThinkingOptionId;
      else delete thread.requestedThinkingOptionId;
      if (effectivePermissionModeId) thread.requestedPermissionModeId = effectivePermissionModeId;
      thread.stateObserver = new SessionStateObserver(observerState);
      this.#cancelUsageSnapshotFlush(thread.id);
      const hasInitialPersistedUsage = extractPersistedUsageValues(session.initialUsage) !== null;
      const preservePendingClear =
        previousNativeSessionRef !== undefined &&
        thread.record.nativeSessionRef !== undefined &&
        JSON.stringify(previousNativeSessionRef) ===
          JSON.stringify(thread.record.nativeSessionRef) &&
        thread.usageSnapshotCleared &&
        Boolean(thread.record.usageSnapshot);
      thread.latestUsage = session.initialUsage;
      thread.restoredUsageSnapshot = preservePendingClear
        ? null
        : initialRestoredUsageSnapshot(thread.record, session.initialUsage);
      thread.usageSnapshotCleared = preservePendingClear && !hasInitialPersistedUsage;
      thread.usageHistoryComplete = null;
      thread.hasLiveUsageObservation = false;
      thread.hasCompletedLiveTurn = false;
      thread.usageMeter = new UsageMeter();
      this.#restoreUsageMeasurements(thread);
      thread.usageTurnId = null;
      if (preservePendingClear) {
        this.scheduleUsageSnapshotFlush(thread);
      }
      thread.thread = externalThreadValue({
        record: aligned.record,
        turns,
        sessionId: thread.sessionId,
        running: thread.running,
      });
      thread.outputTask = this.#consumeOutputs(thread);
      this.idleRelease.clearOutputFailed(thread);
      return null;
    } catch (error) {
      if (error instanceof ExternalSessionReleaseError) throw error;
      await this.#lifecycle.release(thread.id, session, Promise.resolve());
      this.#diagnose(error);
      await this.#dropIdleSession(thread);
      return { code: -32081, message: "External Thread history could not be persisted" };
    }
  }

  /** Only confirmed successful work may provide a durable live preview. */
  async captureCompletedPreview(thread: ExternalThread, turn: JsonObject): Promise<void> {
    if (
      thread.record.preview !== undefined ||
      (thread.record.turnMappings.at(-1)?.hostTurnId !== turn.id &&
        !thread.pendingIdentityTurns.some((entry) => entry.hostTurnId === turn.id))
    )
      return;
    try {
      thread.record = await this.#repository.updatePreview(thread.record, [turn]);
      thread.thread.preview = thread.record.preview ?? "";
    } catch (error) {
      this.#diagnose(error);
    }
  }

  #restoreUsageMeasurements(thread: ExternalThread): void {
    restoreUsageMeasurements(thread.usageMeter, thread.record);
  }

  #usageMeasurementsSnapshotFor(
    thread: ExternalThread,
    turnId?: HostTurnId,
  ): UsageMeasurementsSnapshot | undefined {
    if (this.#threads.get(thread.id) !== thread || thread.record.state !== "ready")
      return undefined;
    const snapshot = thread.usageMeter.measurementSnapshot(
      thread.latestUsage,
      turnId ?? thread.usageTurnId ?? thread.record.turnMappings.at(-1)?.hostTurnId,
    );
    const previous = thread.record.usageMeasurements;
    if (
      previous &&
      JSON.stringify(previous.nativeSessionRef) === JSON.stringify(thread.record.nativeSessionRef)
    ) {
      for (const field of ["outputTokensPerSecond", "timeToFirstOutputMs"] as const) {
        const before = previous.values[field],
          next = snapshot[field];
        if (before && next && before.value === next.value && before.turnId === next.turnId)
          snapshot[field] = before;
      }
    }
    if (!Object.keys(snapshot).length && !previous) return undefined;
    return snapshot;
  }

  /** Update live usage state, reconcile reconnect continuity, and schedule throttled persistence. */
  noteUsageChanged(
    thread: ExternalThread,
    usage: HostUsage | null,
    options?: { readonly observedForTurnId?: HostTurnId },
  ): void {
    thread.latestUsage = usage;
    if (usage === null) {
      thread.restoredUsageSnapshot = null;
      thread.usageSnapshotCleared = true;
      this.#usageSnapshotClearEpochs.set(
        thread,
        (this.#usageSnapshotClearEpochs.get(thread) ?? 0) + 1,
      );
    } else {
      if (extractPersistedUsageValues(usage) !== null) {
        thread.usageSnapshotCleared = false;
        if (
          thread.activeTurnId !== null ||
          options?.observedForTurnId !== undefined ||
          thread.hasCompletedLiveTurn
        ) {
          thread.hasLiveUsageObservation = true;
        }
      }
      thread.restoredUsageSnapshot = nextRestoredUsageSnapshotAfterLiveUsage(
        thread.restoredUsageSnapshot,
        usage,
      );
    }
    if (isIncompleteUsageReplayForConfirmedSnapshot(thread)) {
      this.#cancelUsageSnapshotFlush(thread.id);
      return;
    }
    this.scheduleUsageSnapshotFlush(thread);
  }

  /** Record a live (non-historical) metered request observation and schedule persistence. */
  noteUsageRequest(thread: ExternalThread): void {
    thread.hasLiveUsageObservation = true;
    this.scheduleUsageSnapshotFlush(thread);
  }

  /** Record `usage.history` completeness and avoid overwriting confirmed snapshots with incomplete replays. */
  noteUsageHistory(thread: ExternalThread, complete: boolean): void {
    thread.usageHistoryComplete = complete;
    if (isIncompleteUsageReplayForConfirmedSnapshot(thread)) {
      this.#cancelUsageSnapshotFlush(thread.id);
      return;
    }
    this.scheduleUsageSnapshotFlush(thread);
  }

  /** Coalesce frequent live usage updates into bounded sidecar writes. */
  scheduleUsageSnapshotFlush(thread: ExternalThread): void {
    if (
      this.#closed ||
      this.#retiredUsageThreads.has(thread) ||
      this.#threads.get(thread.id) !== thread ||
      thread.record.state !== "ready" ||
      !thread.record.nativeSessionRef ||
      this.#usageSnapshotFlushTimers.has(thread.id)
    ) {
      return;
    }
    const timer = setTimeout(() => {
      if (this.#usageSnapshotFlushTimers.get(thread.id) === timer) {
        this.#usageSnapshotFlushTimers.delete(thread.id);
      }
      if (
        this.#closed ||
        this.#retiredUsageThreads.has(thread) ||
        this.#threads.get(thread.id) !== thread
      )
        return;
      void this.persistUsageSnapshot(thread);
    }, USAGE_SNAPSHOT_FLUSH_DEBOUNCE_MS);
    timer.unref();
    this.#usageSnapshotFlushTimers.set(thread.id, timer);
  }

  #cancelUsageSnapshotFlush(threadId: string): void {
    const timer = this.#usageSnapshotFlushTimers.get(threadId);
    if (!timer) return;
    clearTimeout(timer);
    this.#usageSnapshotFlushTimers.delete(threadId);
  }

  #cancelAllUsageSnapshotFlushes(): void {
    for (const timer of this.#usageSnapshotFlushTimers.values()) clearTimeout(timer);
    this.#usageSnapshotFlushTimers.clear();
  }

  async #usageSnapshotFor(
    thread: ExternalThread,
    options?: { skipIfUnchanged?: boolean },
  ): Promise<{ values: PersistedThreadUsageValues | null; clearEpoch: number } | undefined> {
    if (
      this.#threads.get(thread.id) !== thread ||
      thread.record.state !== "ready" ||
      !thread.record.nativeSessionRef
    ) {
      return undefined;
    }
    let prices: UsagePriceLookup = EMPTY_PRICE_LOOKUP;
    try {
      prices = await this.#lookupModelPrices();
    } catch (error) {
      this.#diagnose(error);
    }
    if (
      this.#threads.get(thread.id) !== thread ||
      thread.record.state !== "ready" ||
      !thread.record.nativeSessionRef
    ) {
      return undefined;
    }
    if (isIncompleteUsageReplayForConfirmedSnapshot(thread)) {
      return undefined;
    }
    const clearEpoch = this.#usageSnapshotClearEpochs.get(thread) ?? 0;
    const derived = deriveExternalThreadUsage(thread, prices);
    const values = extractPersistedUsageValues(derived);
    if (values === null) {
      return (thread.usageSnapshotCleared || thread.latestUsage?.tokenUsageUnknown === true) &&
        thread.record.usageSnapshot
        ? { values: null, clearEpoch }
        : undefined;
    }
    if (options?.skipIfUnchanged !== false) {
      const previous = thread.record.usageSnapshot;
      const lastHostTurnId = thread.record.turnMappings.at(-1)?.hostTurnId;
      if (
        previous &&
        JSON.stringify(previous.nativeSessionRef) ===
          JSON.stringify(thread.record.nativeSessionRef) &&
        previous.turnCount === thread.record.turnMappings.length &&
        previous.lastHostTurnId === lastHostTurnId &&
        JSON.stringify(previous.values) === JSON.stringify(values)
      ) {
        return undefined;
      }
    }
    return { values, clearEpoch };
  }

  /** Save the latest derived usage snapshot serially per Thread; optional failures cannot fail native work. */
  persistUsageSnapshot(thread: ExternalThread): Promise<void> {
    this.#cancelUsageSnapshotFlush(thread.id);
    return this.#usageSnapshotWrites.run(thread.id, async () => {
      this.#cancelUsageSnapshotFlush(thread.id);
      if (this.#retiredUsageThreads.has(thread)) return;
      const captured = await this.#usageSnapshotFor(thread);
      if (captured === undefined || this.#retiredUsageThreads.has(thread)) return;
      const recordAtCapture = thread.record;
      try {
        const saved = await this.#repository.saveUsageSnapshot(recordAtCapture, captured.values);
        if (
          this.#retiredUsageThreads.has(thread) ||
          this.#threads.get(thread.id) !== thread ||
          JSON.stringify(saved.nativeSessionRef) !==
            JSON.stringify(thread.record.nativeSessionRef) ||
          saved.turnMappings.length !== thread.record.turnMappings.length ||
          saved.turnMappings.at(-1)?.hostTurnId !== thread.record.turnMappings.at(-1)?.hostTurnId
        )
          return;
        if (saved.usageSnapshot) {
          thread.record = { ...thread.record, usageSnapshot: saved.usageSnapshot };
        } else {
          const next = { ...thread.record };
          delete next.usageSnapshot;
          thread.record = next;
        }
        if (
          (this.#usageSnapshotClearEpochs.get(thread) ?? 0) === captured.clearEpoch &&
          (captured.values === null ? !saved.usageSnapshot : Boolean(saved.usageSnapshot))
        ) {
          thread.usageSnapshotCleared = false;
        }
      } catch (error) {
        this.#diagnose(error);
      }
    });
  }

  /** Flush both display speed measurements and the read-only usage snapshot at unload/shutdown. */
  async persistUsageTelemetry(thread: ExternalThread): Promise<void> {
    await this.persistUsageMeasurements(thread);
    await this.persistUsageSnapshot(thread);
  }

  /** Save display telemetry at lifecycle boundaries; optional failures cannot fail native work. */
  async persistUsageMeasurements(thread: ExternalThread): Promise<void> {
    const snapshot = this.#usageMeasurementsSnapshotFor(thread);
    if (!snapshot) return;
    try {
      const saved = await this.#repository.saveUsageMeasurements(thread.record, snapshot);
      if (
        this.#threads.get(thread.id) !== thread ||
        JSON.stringify(saved.nativeSessionRef) !== JSON.stringify(thread.record.nativeSessionRef)
      )
        return;
      if (saved.usageMeasurements)
        thread.record = { ...thread.record, usageMeasurements: saved.usageMeasurements };
      else delete thread.record.usageMeasurements;
    } catch (error) {
      this.#diagnose(error);
    }
  }

  async appendAutonomousTurn(
    thread: ExternalThread,
    snapshot: HostTurnSnapshot,
  ): Promise<JsonObject | undefined> {
    let turn: JsonObject | undefined;
    await this.#historyWrites.run(thread.id, async () => {
      const key = nativeTurnKey(snapshot);
      const existing = thread.record.turnMappings.find((mapping) => nativeTurnKey(mapping) === key);
      if (existing && thread.turns.some(({ id }) => id === existing.hostTurnId)) return;
      const turnId = existing?.hostTurnId ?? hostTurnIdSchema.parse(randomUUID());
      const timing =
        snapshot.startedAtMs !== undefined &&
        snapshot.completedAtMs !== undefined &&
        snapshot.completedAtMs >= snapshot.startedAtMs
          ? { startedAtMs: snapshot.startedAtMs, completedAtMs: snapshot.completedAtMs }
          : undefined;
      thread.record = await this.#repository.persistTurn(
        thread.record,
        turnId,
        snapshot.nativeTurnRef,
        snapshot.checkpoint,
        timing,
      );
      const record = thread.record;
      const projected = await projectExternalTurn(
        record,
        turnId,
        snapshot,
        (child) => this.#repository.materializeSubagent(record, child, { notify: true }),
        undefined,
        record.turnTimes?.[turnId],
      );
      thread.turns.push(projected);
      const updatedAt = Math.floor(Date.now() / 1000);
      thread.thread.updatedAt = updatedAt;
      thread.thread.recencyAt = updatedAt;
      if (!thread.activeTurnId) thread.projectedTerminalTurnId = turnId;
      if (thread.clientCommand) thread.clientCommand.subsequentTurnId ??= turnId;
      thread.hasCompletedLiveTurn = true;
      turn = projected;
    });
    return turn;
  }

  /** Finds an autonomous Turn already installed in memory by a concurrent history read. */
  findInstalledAutonomousTurn(
    thread: ExternalThread,
    snapshot: HostTurnSnapshot,
  ): JsonObject | undefined {
    const key = nativeTurnKey(snapshot);
    const existing = thread.record.turnMappings.find((mapping) => nativeTurnKey(mapping) === key);
    if (!existing) return undefined;
    return thread.turns.find(({ id }) => id === existing.hostTurnId);
  }

  /**
   * Marks a Turn starting or ending as Thread activity. Status notifications reach only the
   * connection that runs the Turn; other clients' thread catalogs re-read only rows whose
   * updatedAt moved past what they have seen.
   */
  async touch(thread: ExternalThread): Promise<void> {
    try {
      thread.record = await this.#repository.touch(thread.id);
      const updatedAt = Math.floor(Date.parse(thread.record.updatedAt) / 1_000);
      if (typeof thread.thread.updatedAt !== "number" || updatedAt > thread.thread.updatedAt)
        thread.thread.updatedAt = updatedAt;
      if (typeof thread.thread.recencyAt !== "number" || updatedAt > thread.thread.recencyAt)
        thread.thread.recencyAt = updatedAt;
    } catch (error) {
      this.#diagnose(error);
    }
  }

  async retainFailedTurn(
    thread: ExternalThread,
    event: TurnCompletedEvent,
    turn: JsonObject,
  ): Promise<void> {
    if (event.outcome.status !== "failed") return;
    const { code, message } = event.outcome.error;
    const error = code === "authenticationRequired" ? "authenticationRequired" : "executionFailed";
    await this.#historyWrites.run(thread.id, async () => {
      const afterTurnId = thread.record.turnMappings.findLast(
        ({ hostTurnId }) => hostTurnId !== event.turnId,
      )?.hostTurnId;
      const nativeTurnRef =
        thread.record.turnMappings.find(({ hostTurnId }) => hostTurnId === event.turnId)
          ?.nativeTurnRef ?? event.nativeTurnRef;
      const submissionId =
        !nativeTurnRef && typeof event.identityPending === "object"
          ? event.identityPending.submissionId
          : undefined;
      const failure = {
        hostTurnId: event.turnId,
        afterTurnId,
        nativeTurnRef,
        ...(submissionId ? { submissionId } : {}),
        error,
      } as const;
      const live = this.#liveFailures.get(thread.id) ?? new Map<string, LiveFailedTurn>();
      live.set(event.turnId, { failure, items: liveFailedTurnItems(turn), error: { message } });
      this.#liveFailures.set(thread.id, live);
      this.#diagnose(
        `External Turn failed (harnessId=${thread.harnessId}, threadId=${thread.id}, turnId=${event.turnId}, phase=execute, code=${code})`,
      );
      try {
        thread.record = await this.#repository.saveFailedTurn(thread.record, failure);
        const updatedAt = Math.floor(Date.parse(thread.record.updatedAt) / 1_000);
        if (typeof thread.thread.updatedAt !== "number" || updatedAt > thread.thread.updatedAt)
          thread.thread.updatedAt = updatedAt;
        if (typeof thread.thread.recencyAt !== "number" || updatedAt > thread.thread.recencyAt)
          thread.thread.recencyAt = updatedAt;
      } catch {
        this.#diagnose(
          `Failed Turn metadata could not be saved (threadId=${thread.id}, turnId=${event.turnId})`,
        );
      }
    });
  }

  async persistTerminalIdentity(
    thread: ExternalThread,
    event: TurnCompletedEvent,
    timing?: { startedAtMs: number; completedAtMs: number },
    preview?: string,
  ): Promise<Error | null> {
    const nativeTurnRef = event.nativeTurnRef;
    if (!nativeTurnRef) {
      await this.persistUsageTelemetry(thread);
      if (event.identityPending && event.outcome.status === "succeeded") {
        if (!thread.pendingIdentityTurns.some((entry) => entry.hostTurnId === event.turnId)) {
          const mappedOrPendingIds = new Set<string>([
            ...thread.record.turnMappings.map(({ hostTurnId }) => hostTurnId),
            ...thread.pendingIdentityTurns.map(({ hostTurnId }) => hostTurnId),
          ]);
          const lastKnownTurn = thread.turns.findLast(
            ({ id }) => typeof id === "string" && mappedOrPendingIds.has(id),
          );
          const afterHostTurnId =
            (lastKnownTurn?.id as HostTurnId | undefined) ??
            thread.record.turnMappings.at(-1)?.hostTurnId;
          thread.pendingIdentityTurns.push({
            hostTurnId: event.turnId,
            ...(event.identityPending === true
              ? {}
              : { submissionId: event.identityPending.submissionId }),
            ...(afterHostTurnId ? { afterHostTurnId } : {}),
            ...(timing ? { timing } : {}),
          });
        }
        thread.hasCompletedLiveTurn = true;
        return null;
      }
      return event.outcome.status === "succeeded"
        ? new Error("Successful external Turn has no Native Turn identity")
        : null;
    }
    try {
      this.#cancelUsageSnapshotFlush(thread.id);
      const usageMeasurements = this.#usageMeasurementsSnapshotFor(
        thread,
        thread.usageTurnId ?? event.turnId,
      );
      const capturedUsageSnapshot = await this.#usageSnapshotFor(thread, {
        skipIfUnchanged: false,
      });
      const metadataPatch =
        event.outcome.status === "succeeded" &&
        preview !== undefined &&
        thread.record.preview === undefined
          ? { preview }
          : undefined;
      await this.#historyWrites.run(thread.id, async () => {
        thread.record = await this.#repository.persistTurn(
          thread.record,
          event.turnId,
          nativeTurnRef,
          event.outcome.checkpoint,
          timing,
          {
            ...(event.outcome.status !== "failed" ? { liveOutcome: event.outcome.status } : {}),
            ...(usageMeasurements ? { usageMeasurements } : {}),
            ...(capturedUsageSnapshot !== undefined
              ? { usageSnapshot: capturedUsageSnapshot.values }
              : {}),
            ...(metadataPatch ? { metadataPatch } : {}),
          },
        );
        if (
          capturedUsageSnapshot !== undefined &&
          (this.#usageSnapshotClearEpochs.get(thread) ?? 0) === capturedUsageSnapshot.clearEpoch &&
          (capturedUsageSnapshot.values === null
            ? !thread.record.usageSnapshot
            : Boolean(thread.record.usageSnapshot))
        ) {
          thread.usageSnapshotCleared = false;
        }
        if (thread.record.preview !== undefined) {
          thread.thread.preview = thread.record.preview;
        }
        const updatedAt = Math.floor(Date.parse(thread.record.updatedAt) / 1_000);
        if (typeof thread.thread.updatedAt !== "number" || updatedAt > thread.thread.updatedAt)
          thread.thread.updatedAt = updatedAt;
        if (typeof thread.thread.recencyAt !== "number" || updatedAt > thread.thread.recencyAt)
          thread.thread.recencyAt = updatedAt;
      });
      thread.hasCompletedLiveTurn = true;
      thread.persistenceError = null;
      return null;
    } catch (error) {
      const failure = new Error(
        `External Turn identity could not be persisted: ${errorMessage(error)}`,
        { cause: error },
      );
      thread.persistenceError = failure;
      thread.stateObserver.fault(failure);
      this.#diagnose(failure);
      return failure;
    }
  }

  async #hydrateColdHistoryInBackground(
    thread: ExternalThread,
    adapter: HarnessAdapter,
    nativeRef: NativeSessionRef,
  ): Promise<void> {
    if (!adapter.readSnapshot) return;
    try {
      const snapshot = await adapter.readSnapshot({
        cwd: thread.cwd,
        nativeRef,
        environment: threadDelegationEnvironment(this.#environment, thread.id),
      });
      if (!snapshot.ok) return;
      let populated = false;
      await this.#historyWrites.run(thread.id, async () => {
        if (this.#threads.get(thread.id) !== thread || thread.historyHydrated) return;
        const aligned = await this.#repository.alignSnapshot(
          thread.record,
          snapshot.value,
          this.#failedTurns(thread.record),
          {
            preserveUpdatedAt: true,
            ...(thread.pendingIdentityTurns.length
              ? { pendingIdentityTurns: thread.pendingIdentityTurns }
              : {}),
          },
        );
        if (this.#threads.get(thread.id) !== thread) {
          const detached = this.#detachedIdentities(aligned.record);
          if (detached.length) this.#keepDetachedIdentities(aligned.record, detached);
          return;
        }
        const historical = this.#mergeFailedTurns(aligned.record, aligned.turns);
        const liveById = new Map(thread.turns.map((turn) => [turn.id, turn]));
        thread.pendingIdentityTurns = this.#unmappedPendingIdentities(
          aligned.record,
          thread.pendingIdentityTurns,
        );
        const historicalOrPendingIds = new Set([
          ...historical.map(({ id }) => id),
          ...thread.pendingIdentityTurns.map(({ hostTurnId }) => hostTurnId),
        ]);
        // Include live anchors that are newer than the snapshot before inserting pending Turns.
        const mergedTurns = this.#overlayPendingIdentityTurns(
          [
            ...historical.map((turn) => liveById.get(turn.id) ?? turn),
            ...thread.turns.filter(({ id }) => !historicalOrPendingIds.has(id)),
          ],
          thread.pendingIdentityTurns.map((pending) => {
            const live = liveById.get(pending.hostTurnId);
            return live ? { ...pending, turn: live } : pending;
          }),
        );
        thread.record = aligned.record;
        thread.turns = mergedTurns;
        thread.historicalPlans = aligned.historicalPlans;
        thread.hasLoadedHistory = true;
        thread.historyHydrated = thread.pendingIdentityTurns.length === 0;
        thread.thread = externalThreadValue({
          record: aligned.record,
          turns: mergedTurns,
          sessionId: thread.sessionId,
          running: thread.running,
        });
        populated = historical.length > 0;
      });
      if (populated) this.#onHistoryHydrated?.(thread.id);
    } catch {
      // Background hydration is opportunistic; subsequent reads retry if still unhydrated.
    }
  }

  async #restore(
    record: StoredThreadRecordV1,
    preparedSession?: HarnessSession,
    options?: {
      preserveUpdatedAt?: boolean;
      skipInitialSnapshot?: boolean;
      cwd?: string;
      recreateEmptySessionOnNotFound?: boolean;
    },
  ): Promise<Extract<ExternalThreadResolution, { kind: "external" }>> {
    const harnessId = record.harnessId as ExternalHarnessId;
    const adapter = this.#adapters.get(harnessId);
    const isDeferredCreate = isDeferredPendingRecord(record);
    if (!adapter || (!record.nativeSessionRef && !isDeferredCreate)) {
      throw new ExternalThreadOpenError({
        code: -32077,
        message: "External Harness is unavailable",
      });
    }
    if (record.subagent) {
      const subagents = adapter.subagents;
      if (!subagents) {
        throw new ExternalThreadOpenError({
          code: -32077,
          message: "External Harness Subagent history is unavailable",
        });
      }
      const subagent = record.subagent;
      const parent = record.nativeSessionRef as NativeSessionRef;
      const snapshot = await subagents.readSnapshot({
        parent,
        nativeSubagentId: subagent.nativeSubagentId,
        cwd: record.cwd,
      });
      const latest = await this.#repository.find(record.hostThreadId);
      if (
        latest?.state === "ready" &&
        latest.nativeSessionRef &&
        JSON.stringify(latest.nativeSessionRef) !== JSON.stringify(parent)
      ) {
        return this.#restore(latest, undefined, options);
      }
      if (!snapshot.ok) {
        throw new ExternalThreadOpenError(mapExternalThreadHarnessError(snapshot.error, "read"));
      }
      const session = new ReadonlySnapshotSession(
        record.harnessId,
        record.nativeSessionRef as NativeSessionRef,
        snapshot.value,
        () =>
          subagents.readSnapshot({
            parent,
            nativeSubagentId: subagent.nativeSubagentId,
            cwd: record.cwd,
          }),
      );
      const aligned = await this.#alignDetachedSnapshot(record, snapshot.value, undefined, options);
      const sessionId = await this.#repository.sessionTreeId(aligned.record);
      const thread = this.register({
        record: aligned.record,
        session,
        sessionId,
        thread: externalThreadValue({ record: aligned.record, turns: aligned.turns, sessionId }),
        turns: aligned.turns,
        historicalPlans: aligned.historicalPlans,
        ...(snapshot.value.state ? { restoredState: snapshot.value.state } : {}),
      });
      return { kind: "external", thread, historyFresh: true };
    }
    const restore = await this.#storedSelection(adapter, record);
    const restoredSelection = restore.selection;
    const openCreate = (target: StoredThreadRecordV1) =>
      adapter.open({
        kind: "create",
        cwd: target.cwd,
        environment: threadDelegationEnvironment(this.#environment, target.hostThreadId),
        ...(restoredSelection?.model ? { model: restoredSelection.model } : {}),
        ...(restoredSelection?.thinkingOptionId
          ? { thinkingOptionId: restoredSelection.thinkingOptionId }
          : {}),
        ...(restoredSelection?.permissionModeId
          ? { permissionModeId: restoredSelection.permissionModeId }
          : {}),
      });
    const openResume = (target: StoredThreadRecordV1) =>
      adapter.open({
        kind: "resume",
        cwd: target.cwd,
        environment: threadDelegationEnvironment(this.#environment, target.hostThreadId),
        nativeRef: target.nativeSessionRef as NativeSessionRef,
        knownTurnRefs: target.turnMappings.map(({ nativeTurnRef }) => nativeTurnRef),
        ...(restoredSelection?.model ? { model: restoredSelection.model } : {}),
        ...(restoredSelection?.thinkingOptionId
          ? { thinkingOptionId: restoredSelection.thinkingOptionId }
          : {}),
        ...(restoredSelection?.permissionModeId
          ? { permissionModeId: restoredSelection.permissionModeId }
          : {}),
      });
    const openSession = (operation: "create" | "resume") =>
      openWithMissingCwdRecovery({
        record,
        operation,
        open: operation === "create" ? openCreate : openResume,
        persistCwd: (hostThreadId, cwd, conditions) =>
          this.#repository.updateMetadata(hostThreadId, { cwd }, conditions),
        releaseSession: (session) =>
          this.#lifecycle.release(record.hostThreadId, session, Promise.resolve()),
        ...(options?.cwd ? { requestedCwd: options.cwd } : {}),
        ...(this.#resolveProjectRoots ? { resolveProjectRoots: this.#resolveProjectRoots } : {}),
      });
    let recreatedEmpty = false;
    let opened = preparedSession
      ? { ok: true as const, session: preparedSession, record }
      : await openSession(isDeferredCreate ? "create" : "resume");
    if (
      !opened.ok &&
      !preparedSession &&
      !isDeferredCreate &&
      options?.recreateEmptySessionOnNotFound === true &&
      opened.error.code === -32079 &&
      isRecreateableEmptyRecord(record)
    ) {
      opened = await openSession("create");
      if (opened.ok) recreatedEmpty = true;
    }
    if (!opened.ok) {
      this.#diagnoseFailure(
        record.hostThreadId,
        isDeferredCreate ? "create" : "resume",
        opened.error,
      );
      throw new ExternalThreadOpenError(opened.error);
    }
    const session = opened.session;
    try {
      let currentRecord = opened.record;
      const createdNewSession = isDeferredCreate || recreatedEmpty;
      if (createdNewSession && session.initialState.nativeRef) {
        currentRecord = await this.#repository.commitNative(
          currentRecord.hostThreadId,
          session.initialState.nativeRef,
        );
      } else if (recreatedEmpty) {
        throw new ExternalThreadOpenError({
          code: -32079,
          message: "External Native Session is unavailable",
        });
      }
      // Establish the historical Turn identities before admitting live work on an unmapped Session.
      const canHydrateInBackground =
        currentRecord.turnMappings.length > 0 &&
        adapter.readSnapshot !== undefined &&
        session.supportsIndependentSnapshotRead !== false;
      if (options?.skipInitialSnapshot && (createdNewSession || canHydrateInBackground)) {
        const effectiveState = session.initialState;
        const effectiveModel = effectiveState.effectiveModel ?? restoredSelection?.model;
        const effectiveThinkingOptionId =
          effectiveState.effectiveThinkingOptionId ??
          (effectiveState.availableThinkingOptions !== undefined
            ? undefined
            : restoredSelection?.thinkingOptionId);
        const effectivePermissionModeId =
          effectiveState.effectivePermissionModeId ?? restoredSelection?.permissionModeId;
        const projected = await this.#restoredTransport(currentRecord, restore, effectiveState);
        const finalRecord = projected.record;
        const { transportModelId, preserveStoredModelOnFallback } = projected;
        const sessionId = await this.#repository.sessionTreeId(finalRecord);
        const cachedCold = this.#coldHistoryCache.take(finalRecord.hostThreadId);
        const reuseCached = cachedCold && cachedCold.revision === finalRecord.revision;
        const turns = reuseCached ? [...cachedCold.turns] : [];
        const historicalPlans = reuseCached ? new Map(cachedCold.historicalPlans) : new Map();
        const historyHydrated = Boolean(reuseCached) || createdNewSession;
        const thread = this.register({
          record: finalRecord,
          session,
          sessionId,
          thread: externalThreadValue({ record: finalRecord, turns, sessionId }),
          turns,
          historicalPlans,
          historyHydrated,
          ...(effectiveModel ? { requestedModel: effectiveModel } : {}),
          ...(effectiveThinkingOptionId
            ? { requestedThinkingOptionId: effectiveThinkingOptionId }
            : {}),
          ...(effectivePermissionModeId
            ? { requestedPermissionModeId: effectivePermissionModeId }
            : {}),
          transportModelId,
          preserveStoredModelOnFallback,
          pendingStoredThinkingOptionId: projected.pendingStoredThinkingOptionId,
          pendingStoredModel: projected.pendingStoredModel,
        });
        if (!thread.historyHydrated && canHydrateInBackground && finalRecord.nativeSessionRef) {
          void this.#hydrateColdHistoryInBackground(thread, adapter, finalRecord.nativeSessionRef);
        }
        return { kind: "external", thread, historyFresh: false };
      }
      const snapshot = await session.readSnapshot();
      if (!snapshot.ok) {
        throw new ExternalThreadOpenError(mapExternalThreadHarnessError(snapshot.error, "read"));
      }
      let aligned = await this.#alignDetachedSnapshot(
        currentRecord,
        snapshot.value,
        this.#failedTurns(currentRecord),
        options,
      );
      const restoredState = snapshot.value.state;
      const effectiveState = this.#effectiveRestoredState(restoredState, session.initialState);
      const effectiveModel = restoredState
        ? effectiveState.effectiveModel
        : (effectiveState.effectiveModel ?? restoredSelection?.model);
      const effectiveThinkingOptionId = restoredState
        ? restoredState.effectiveThinkingOptionId
        : (effectiveState.effectiveThinkingOptionId ??
          (effectiveState.availableThinkingOptions !== undefined
            ? undefined
            : restoredSelection?.thinkingOptionId));
      const effectivePermissionModeId = restoredState
        ? restoredState.effectivePermissionModeId
        : (effectiveState.effectivePermissionModeId ?? restoredSelection?.permissionModeId);
      const projected = await this.#restoredTransport(aligned.record, restore, effectiveState);
      aligned = { ...aligned, record: projected.record };
      const { transportModelId, preserveStoredModelOnFallback } = projected;
      const sessionId = await this.#repository.sessionTreeId(aligned.record);
      const turns = this.#mergeFailedTurns(aligned.record, aligned.turns);
      const thread = this.register({
        record: aligned.record,
        session,
        sessionId,
        thread: externalThreadValue({ record: aligned.record, turns, sessionId }),
        turns,
        historicalPlans: aligned.historicalPlans,
        ...(effectiveModel ? { requestedModel: effectiveModel } : {}),
        ...(effectiveThinkingOptionId
          ? { requestedThinkingOptionId: effectiveThinkingOptionId }
          : {}),
        ...(effectivePermissionModeId
          ? { requestedPermissionModeId: effectivePermissionModeId }
          : {}),
        ...(restoredState ? { restoredState: effectiveState } : {}),
        transportModelId,
        preserveStoredModelOnFallback,
        pendingStoredThinkingOptionId: projected.pendingStoredThinkingOptionId,
        pendingStoredModel: projected.pendingStoredModel,
      });
      return { kind: "external", thread, historyFresh: true };
    } catch (error) {
      if (error instanceof ExternalSessionReleaseError) throw error;
      await this.#lifecycle.release(record.hostThreadId, session, Promise.resolve());
      throw error;
    }
  }
}
