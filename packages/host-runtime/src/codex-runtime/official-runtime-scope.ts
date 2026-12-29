import { AsyncLocalStorage } from "node:async_hooks";
import type { Writable } from "node:stream";

import { parseJsonFrame, type JsonObject } from "@codexhost/protocol-core";

interface OfficialStatusProbeState {
  skippedHistory: boolean;
}
const officialStatusProbeContext = new AsyncLocalStorage<OfficialStatusProbeState>();
/** Maximum age before an active watch performs a bounded full Turn history reconciliation. */
const OFFICIAL_HISTORY_SYNC_MAX_AGE_MS = 60_000;

/**
 * Mark an ongoing watch observation as a lightweight status probe: `OfficialRuntimeClient`
 * uses `thread/read` with `includeTurns: false` only after Turn history has been reconciled in the
 * current official generation, falling back to full history when terminal, waiting, updated, or stale.
 */
export function runInOfficialStatusProbe<T>(operation: () => Promise<T>): Promise<T> {
  return officialStatusProbeContext.run({ skippedHistory: false }, operation);
}

/** True when the enclosing lightweight status probe intentionally omitted Turn history. */
export function wasOfficialStatusProbeHistorySkipped(): boolean {
  return officialStatusProbeContext.getStore()?.skippedHistory === true;
}

import type { OfficialAppServerConnection } from "../official-app-server-connection.js";
import { officialStartupReason } from "../official-process-lifecycle.js";
import { NativeAsyncQuestions } from "../native-async-questions.js";
import type { CodexRuntimeOutput } from "./codex-runtime.js";
import type { RoleInsertion } from "./official-role-replay.js";
import {
  OfficialRuntimeOwner,
  type OfficialClientSession,
  type OwnedOfficialBackend,
  type OfficialRuntimeOwnerOptions,
} from "./official-runtime-owner.js";
import { OfficialAdmissionError, OfficialWorkGate } from "./official-work-gate.js";

/** Automatic replacement of a failed official generation for long-lived Host deployments. */
export interface OfficialRuntimeRecoveryOptions {
  /** Backoff before each consecutive restart attempt; the last delay repeats. */
  delaysMs?: readonly number[];
  /** A generation that stayed ready this long resets the backoff. */
  stableMs?: number;
}

/** Scoped stop/start handles usable inside `OfficialRuntimeScope.withMaintenance`. */
export interface OfficialRuntimeMaintenanceControl {
  start(options?: { readonly publishReady?: boolean }): Promise<void>;
  /** Release the ready gate after `start({ publishReady: false })` verification succeeds. */
  publishReady(): void;
  stop(): Promise<void>;
}

const DEFAULT_RECOVERY_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 30_000] as const;
const DEFAULT_RECOVERY_STABLE_MS = 60_000;

/** Process ownership shared by all AppServerHost clients in one Host deployment. */
export class OfficialRuntimeScope {
  readonly asyncQuestions = new NativeAsyncQuestions();
  /** Per-account in-flight reset-credit redemptions shared by all Host instances on this Scope. */
  readonly resetCreditConsumesInFlight = new Set<string>();
  readonly owner: OfficialRuntimeOwner;
  readonly gate: OfficialWorkGate;
  readonly permanentHome: string;
  readonly #diagnosticOutput: Writable;
  readonly #recovery: { delaysMs: readonly number[]; stableMs: number } | undefined;
  readonly #shouldReplaceIdleBackend: (() => boolean) | undefined;
  readonly #recoverMissingExecutable: (() => Promise<boolean>) | undefined;
  #starting: Promise<void> | undefined;
  #stopping: Promise<void> | undefined;
  #maintenance: Promise<void> | undefined;
  #started = false;
  #closed = false;
  #readyAt = 0;
  #recoveryAttempt = 0;
  #recoveryTimer: ReturnType<typeof setTimeout> | undefined;
  #lastRecoveryLogKey: string | undefined;
  #sameRecoveryLogCount = 0;

  constructor(
    input: Omit<OfficialRuntimeOwnerOptions, "gate"> & {
      permanentHome: string;
      /** Only long-lived deployments opt in; others keep one generation per Scope start. */
      recovery?: OfficialRuntimeRecoveryOptions;
      shouldReplaceIdleBackend?: () => boolean;
      /** Attempt to re-resolve the official executable after an ENOENT launch failure. */
      recoverMissingExecutable?: () => Promise<boolean>;
    },
  ) {
    this.permanentHome = input.permanentHome;
    this.#diagnosticOutput = input.diagnosticOutput;
    this.#shouldReplaceIdleBackend = input.shouldReplaceIdleBackend;
    this.#recoverMissingExecutable = input.recoverMissingExecutable;
    const delaysMs = input.recovery?.delaysMs ?? DEFAULT_RECOVERY_DELAYS_MS;
    if (input.recovery && delaysMs.length === 0)
      throw new Error("Official runtime recovery requires at least one delay");
    this.#recovery = input.recovery
      ? { delaysMs, stableMs: input.recovery.stableMs ?? DEFAULT_RECOVERY_STABLE_MS }
      : undefined;
    this.gate = new OfficialWorkGate();
    this.owner = new OfficialRuntimeOwner({
      createBackend: () => {
        if (this.#closed) throw new OfficialAdmissionError("unavailable");
        return input.createBackend();
      },
      diagnosticOutput: input.diagnosticOutput,
      gate: this.gate,
    });
    this.gate.subscribe(() => {
      if (this.#started && this.gate.phase === "unavailable") this.#generationFailed();
    });
  }

  get closed(): boolean {
    return this.#closed;
  }

  start(): Promise<void> {
    if (this.#closed) return Promise.reject(new Error("Official Codex is unavailable"));
    if (this.#maintenance) return this.#maintenance.then(() => this.start());
    return this.#startCore();
  }

  #startCore(options?: { readonly publishReady?: boolean }): Promise<void> {
    const shouldPublishReady = options?.publishReady !== false;
    if (this.#closed) return Promise.reject(new Error("Official Codex is unavailable"));
    if (this.#stopping) return this.#stopping.then(() => this.#startCore(options));
    if (this.#starting) {
      return shouldPublishReady
        ? this.#starting.then(() => this.#publishReadyIfRunning())
        : this.#starting;
    }
    if (this.#started && (!this.#recovery || this.owner.running)) {
      if (shouldPublishReady) this.#publishReadyIfRunning();
      return Promise.resolve();
    }
    if (!this.#started && this.owner.running) {
      this.#started = true;
      if (shouldPublishReady) this.#publishReadyIfRunning();
      return Promise.resolve();
    }
    // A caller that needs Codex now (for example a reconnecting Desktop) skips
    // the remaining backoff; the attempt itself still proves the old exit first.
    this.#clearRecoveryTimer();
    const starting = (async () => {
      await this.#stopGeneration();
      if (this.#closed || this.#stopping) throw new OfficialAdmissionError("unavailable");
      try {
        await this.owner.start();
      } catch (error) {
        const cause = error instanceof OfficialAdmissionError ? error.cause : error;
        if (
          this.#closed ||
          this.#stopping ||
          !this.#recoverMissingExecutable ||
          officialStartupReason(cause) !== "ENOENT"
        )
          throw error;
        const recovered = await this.#recoverMissingExecutable().catch(() => false);
        if (!recovered || this.#closed || this.#stopping) throw error;
        await this.#stopGeneration();
        if (this.#closed || this.#stopping) throw error;
        await this.owner.start();
      }
      if (this.#closed || this.#stopping) throw new OfficialAdmissionError("unavailable");
      this.#started = true;
      this.#readyAt = Date.now();
      this.#lastRecoveryLogKey = undefined;
      this.#sameRecoveryLogCount = 0;
      if (shouldPublishReady) {
        this.gate.initialized();
      }
    })();
    this.#starting = starting;
    void starting.then(
      () => {
        if (this.#starting === starting) this.#starting = undefined;
        // The generation may already have failed while this start was settling.
        if (
          !this.#stopping &&
          (shouldPublishReady ? this.gate.phase === "unavailable" : !this.owner.running)
        ) {
          this.#scheduleRecovery();
        }
      },
      (error: unknown) => {
        if (this.#starting === starting) this.#starting = undefined;
        if (!this.#stopping) this.#scheduleRecovery(error);
      },
    );
    return starting;
  }

  #publishReadyIfRunning(): void {
    if (this.#closed || this.#stopping || !this.#started || !this.owner.running) return;
    if (this.gate.phase !== "ready") {
      this.gate.initialized();
    }
  }

  refreshBeforeRequest(): Promise<void> | undefined {
    if (this.#closed) return;
    if (this.#maintenance) {
      return this.#maintenance.then(() => this.refreshBeforeRequest());
    }
    if (!this.#shouldReplaceIdleBackend) return;
    let transition = this.#starting ?? this.#stopping;
    if (
      !transition &&
      this.owner.running &&
      !this.owner.busyForRestart &&
      this.#shouldReplaceIdleBackend()
    ) {
      transition = this.stop();
    }
    return transition?.then(() => this.start()).then(() => this.refreshBeforeRequest());
  }

  attach(output: CodexRuntimeOutput, onBackendStopped?: () => void): OfficialClientSession {
    return this.owner.attach(output, onBackendStopped);
  }

  /**
   * Run an exclusive runtime maintenance sequence (such as swapping live credentials around a
   * stop/start cycle). Concurrent external `start()`, `stop()`, and `refreshBeforeRequest()`
   * callers wait for this barrier to release, while `control` drives maintenance's own steps.
   */
  async withMaintenance<T>(
    operation: (control: OfficialRuntimeMaintenanceControl) => Promise<T>,
  ): Promise<T> {
    const previous = this.#maintenance;
    const release = Promise.withResolvers<void>();
    const current = release.promise;
    this.#maintenance = current;
    try {
      if (previous) await previous;
      let active = true;
      const control: OfficialRuntimeMaintenanceControl = {
        start: (options) => (active ? this.#startCore(options) : this.start()),
        publishReady: () => {
          if (active) this.#publishReadyIfRunning();
        },
        stop: () => (active ? this.#stopCore() : this.stop()),
      };
      try {
        return await operation(control);
      } finally {
        active = false;
        this.#publishReadyIfRunning();
      }
    } finally {
      if (this.#maintenance === current) {
        this.#maintenance = undefined;
      }
      release.resolve();
    }
  }

  /** An idle retirement must not stop work or a successor installed during maintenance. */
  stop(idleGeneration?: number): Promise<void> {
    if (this.#maintenance) return this.#maintenance.then(() => this.stop(idleGeneration));
    if (
      idleGeneration !== undefined &&
      (this.owner.generation !== idleGeneration || !this.owner.running || this.owner.busyForRestart)
    )
      return Promise.resolve();
    return this.#stopCore();
  }

  #stopCore(): Promise<void> {
    if (this.#stopping) return this.#stopping;
    const stopping = (async () => {
      if (this.#starting) await this.#starting.catch(() => undefined);
      this.#started = false;
      this.#clearRecoveryTimer();
      await this.#stopGeneration();
    })();
    this.#stopping = stopping;
    void stopping
      .finally(() => {
        if (this.#stopping === stopping) this.#stopping = undefined;
      })
      .catch(() => undefined);
    return stopping;
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#clearRecoveryTimer();
    // A failed close still owns a possibly live backend; allow stop retries.
    await this.#stopGeneration();
  }

  async #stopGeneration(): Promise<void> {
    await this.owner.stop();
    this.asyncQuestions.clear();
  }

  /** One ready generation became unavailable. The Scope, not each client, owns the response. */
  #generationFailed(): void {
    // Prove exit without closing the Scope or detaching clients: a transport
    // failure can leave the process alive, and a replacement needs it gone.
    // Deferred because the owner publishes unavailable from inside stop()
    // before that stop becomes joinable.
    queueMicrotask(() => {
      if (!this.#closed && this.gate.phase === "unavailable")
        void this.#stopGeneration().catch(() => undefined);
    });
    if (!this.#recovery || this.#closed) return;
    if (Date.now() - this.#readyAt >= this.#recovery.stableMs) this.#recoveryAttempt = 0;
    this.#scheduleRecovery();
  }

  #scheduleRecovery(error?: unknown): void {
    if (!this.#recovery || this.#closed || this.#recoveryTimer || this.#starting) return;
    const cause = error instanceof OfficialAdmissionError ? error.cause : error;
    const startupReason = error === undefined ? undefined : officialStartupReason(cause);
    if (startupReason === "no compatible Codex executable found") {
      if (this.#lastRecoveryLogKey !== startupReason) {
        this.#lastRecoveryLogKey = startupReason;
        this.#sameRecoveryLogCount = 1;
        this.#diagnosticOutput.write(
          `codexhost: official Codex is unavailable (${startupReason}); automatic restart skipped\n`,
        );
      }
      return;
    }
    const { delaysMs } = this.#recovery;
    const delay = delaysMs[Math.min(this.#recoveryAttempt, delaysMs.length - 1)] ?? 0;
    this.#recoveryAttempt++;
    const logKey = `${startupReason ?? ""}@${String(delay)}`;
    if (this.#lastRecoveryLogKey === logKey) {
      this.#sameRecoveryLogCount += 1;
    } else {
      this.#lastRecoveryLogKey = logKey;
      this.#sameRecoveryLogCount = 1;
    }
    if (this.#sameRecoveryLogCount <= 2) {
      const reason = startupReason === undefined ? "" : ` (${startupReason})`;
      const suppressed =
        this.#sameRecoveryLogCount === 2 && this.#recoveryAttempt >= delaysMs.length
          ? " (suppressing further identical retries)"
          : "";
      this.#diagnosticOutput.write(
        `codexhost: official Codex is unavailable${reason}; restarting in ${String(delay)}ms${suppressed}\n`,
      );
    }
    const timer = setTimeout(() => {
      this.#recoveryTimer = undefined;
      // Failure schedules the next attempt through start().
      this.start().catch(() => undefined);
    }, delay);
    timer.unref();
    this.#recoveryTimer = timer;
  }

  #clearRecoveryTimer(): void {
    if (this.#recoveryTimer) clearTimeout(this.#recoveryTimer);
    this.#recoveryTimer = undefined;
  }
}

/** Per-Desktop client facade. Account count never changes process count or Thread routing. */
export class OfficialRuntimeClient {
  readonly #scope: OfficialRuntimeScope;
  readonly #session: OfficialClientSession;
  readonly #refreshBeforeRequests: boolean;
  #closed = false;

  constructor(input: {
    scope: OfficialRuntimeScope;
    output: CodexRuntimeOutput;
    onBackendStopped?: () => void;
    refreshBeforeRequests?: boolean;
  }) {
    this.#scope = input.scope;
    this.#refreshBeforeRequests = input.refreshBeforeRequests ?? true;
    this.#session = input.scope.attach(input.output, input.onBackendStopped);
  }

  initialize(): Promise<void> {
    return this.#scope.start();
  }
  async initializeProtocol(params: JsonObject): Promise<JsonObject> {
    if (this.#closed || this.#scope.closed) throw new OfficialAdmissionError("unavailable");
    // Desktop initializes the Host transport, not backend readiness. Retain its
    // native negotiation while backend admission is unavailable.
    this.#session.configure(params);
    if (this.#scope.gate.phase === "ready") {
      try {
        return await this.#session.initialize(params);
      } catch (error) {
        if (this.#closed || this.#scope.closed || this.#scope.gate.phase === "ready") throw error;
      }
    }
    // These are Host-owned transport facts (InitializeResponse), not a fabricated
    // native capability or authentication result. Native requests remain gated.
    return {
      result: {
        userAgent: "codexhost",
        codexHome: this.#scope.permanentHome,
        platformFamily: process.platform === "win32" ? "windows" : "unix",
        platformOs:
          process.platform === "darwin"
            ? "macos"
            : process.platform === "win32"
              ? "windows"
              : process.platform,
      },
    };
  }
  knowsThread(threadId: string): boolean {
    return this.#session.knowsThread(threadId);
  }
  hasProtocolInitialization(): boolean {
    return !this.#closed && this.#session.hasProtocolInitialization();
  }
  /** Idle release has its own diagnostic deadline. Preserve the reply until it settles. */
  unsubscribeIdleThread(threadId: string): Promise<JsonObject> {
    return this.#session.unsubscribeIdleThread(threadId);
  }

  request(
    method: string,
    params: JsonObject,
    beforeSend?: () => void,
    onRequestId?: (id: string) => void,
    receipt?: RoleInsertion,
  ): Promise<JsonObject> {
    const dispatch = (): Promise<JsonObject> => {
      const probeState = officialStatusProbeContext.getStore();
      if (probeState !== undefined && method === "thread/read" && params.includeTurns === true) {
        return this.#probeOfficialThreadRead(params, probeState, beforeSend, onRequestId);
      }
      return this.#session.request(method, params, beforeSend, onRequestId, receipt);
    };
    if (this.#refreshBeforeRequests) {
      const refreshing = this.#scope.refreshBeforeRequest();
      if (refreshing) return refreshing.then(dispatch);
    }
    return dispatch();
  }

  async #probeOfficialThreadRead(
    params: JsonObject,
    probeState: OfficialStatusProbeState,
    beforeSend?: () => void,
    onRequestId?: (id: string) => void,
  ): Promise<JsonObject> {
    const threadId = typeof params.threadId === "string" ? params.threadId : undefined;
    if (
      threadId === undefined ||
      !this.#scope.asyncQuestions.hasFreshHistorySync(threadId, OFFICIAL_HISTORY_SYNC_MAX_AGE_MS)
    ) {
      probeState.skippedHistory = false;
      return this.#session.request("thread/read", params, beforeSend);
    }
    const lightReply = await this.#session.request(
      "thread/read",
      { ...params, includeTurns: false },
      beforeSend,
    );
    const result =
      typeof lightReply.result === "object" &&
      lightReply.result !== null &&
      !Array.isArray(lightReply.result)
        ? (lightReply.result as JsonObject)
        : undefined;
    const thread =
      result &&
      typeof result.thread === "object" &&
      result.thread !== null &&
      !Array.isArray(result.thread)
        ? (result.thread as JsonObject)
        : undefined;
    const status =
      thread &&
      typeof thread.status === "object" &&
      thread.status !== null &&
      !Array.isArray(thread.status)
        ? (thread.status as JsonObject)
        : undefined;
    const activeFlags = Array.isArray(status?.activeFlags) ? status.activeFlags : [];
    const hasPendingAsyncQuestion = this.#scope.asyncQuestions.pending(threadId, "").length > 0;
    const historyStillFresh = this.#scope.asyncQuestions.hasFreshHistorySync(
      threadId,
      OFFICIAL_HISTORY_SYNC_MAX_AGE_MS,
      thread?.updatedAt,
    );
    if (
      status?.type === "active" &&
      !activeFlags.includes("waitingOnUserInput") &&
      !activeFlags.includes("waitingOnApproval") &&
      !hasPendingAsyncQuestion &&
      historyStillFresh
    ) {
      probeState.skippedHistory = true;
      return lightReply;
    }
    probeState.skippedHistory = false;
    // Thread reached a terminal/interactive state or updated since last sync: fetch full turns.
    return this.#session.request("thread/read", params, beforeSend, onRequestId);
  }
  send(value: JsonObject, receipt?: RoleInsertion): Promise<void> {
    if (this.#closed) return Promise.reject(new Error("Official Codex is unavailable"));
    if (
      this.#refreshBeforeRequests &&
      typeof value.method === "string" &&
      (typeof value.id === "number" || typeof value.id === "string")
    ) {
      const refreshing = this.#scope.refreshBeforeRequest();
      if (refreshing) return refreshing.then(() => this.#session.send(value, receipt));
    }
    return this.#session.send(value, receipt);
  }
  async sendFrame(frame: Buffer<ArrayBufferLike>, receipt?: RoleInsertion): Promise<void> {
    if (this.#closed) throw new Error("Official Codex is unavailable");
    const value = parseJsonFrame(frame);
    if (typeof value !== "object" || value === null || Array.isArray(value))
      throw new Error("Official protocol frame must be an object");
    await this.send(value, receipt);
  }
  close(): Promise<void> {
    if (!this.#closed) {
      this.#closed = true;
      this.#session.close();
    }
    return Promise.resolve();
  }
}

export function createOwnedConnectionBackend(
  factory: () => OfficialAppServerConnection | Promise<OfficialAppServerConnection>,
): OwnedOfficialBackend {
  const closed = Promise.withResolvers<Awaited<OfficialAppServerConnection["closed"]>>();
  let connection: OfficialAppServerConnection | undefined;
  let claimed = false;
  return {
    get processId() {
      return connection?.processId;
    },
    closed: closed.promise,
    async start() {
      connection = await factory();
      void connection.closed.then(closed.resolve);
    },
    async connect() {
      if (!connection || claimed) throw new Error("Official connection is unavailable");
      claimed = true;
      return connection;
    },
    async stop() {
      if (!connection) {
        closed.resolve({ code: 0, signal: null });
        return;
      }
      if (connection.stopProcess) await connection.stopProcess();
      else {
        connection.close();
        await connection.closed;
      }
    },
  };
}
