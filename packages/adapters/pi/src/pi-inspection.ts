import path from "node:path";

import type { HarnessError, InspectHarnessInput } from "@codexhost/harness-adapter";
import { sanitizeDiagnosticTail } from "@codexhost/harness-adapter";
import type { HarnessInspection, HarnessThinkingOptionId } from "@codexhost/shared-contracts";

import { isTrustedPiInspectDirectory, resolvePiInspectCwd } from "./command.js";
import {
  normalizePiModelCatalog,
  type PiNativeModel,
  type PiNativeModelRef,
} from "./pi-model-catalog.js";
import {
  PiRpcFaultError,
  type PiRpcSessionOptions,
  type PiSessionState,
} from "./pi-rpc-session.js";

export const DEFAULT_PI_INSPECTION_TIMEOUT_MS = 20_000;
export const DEFAULT_PI_INSPECTION_CLEANUP_TIMEOUT_MS = 15_000;

export interface PiInspectionTransport {
  readonly state: PiSessionState;
  readonly stderrTail?: string;
  readonly processId?: number | null;
  start(): Promise<unknown>;
  getAvailableModels(): Promise<PiNativeModel[]>;
  getAvailableThinkingLevels(): Promise<HarnessThinkingOptionId[] | null>;
  supportsFastMode?(): Promise<boolean>;
  close(): Promise<void>;
}

export interface PiInspectionCoordinatorOptions {
  createTransport(options: PiRpcSessionOptions): PiInspectionTransport;
  normalizeError(error: unknown, fallbackCode: HarnessError["code"]): HarnessError;
  trackTransport?(transport: PiInspectionTransport): () => void;
  onReady?(inspection: Extract<HarnessInspection, { status: "ready" }>): void;
  timeoutMs?: number;
  cleanupTimeoutMs?: number;
  environment?: NodeJS.ProcessEnv;
}

type ReadyInspection = Extract<HarnessInspection, { status: "ready" }>;

interface InFlightInspection {
  readonly refresh: boolean;
  promise: Promise<HarnessInspection>;
}

interface PendingCleanup {
  readonly transport: PiInspectionTransport;
  readonly untrack?: () => void;
  closePromise?: Promise<void>;
  released?: boolean;
}

const INSPECTION_TIMEOUT = Symbol("pi-inspection-timeout");
const CLEANUP_TIMEOUT = Symbol("pi-inspection-cleanup-timeout");

function nativeModelFromState(state: PiSessionState): PiNativeModelRef | null {
  if (state.provider === null && state.modelId === null) return null;
  if (state.provider === null || state.modelId === null) {
    throw new PiRpcFaultError("protocolError", "Pi state contains a partial Model identity");
  }
  return { provider: state.provider, id: state.modelId };
}

function unavailableInspection(): HarnessInspection {
  return {
    status: "unavailable",
    error: {
      code: "invalidState",
      message: "Pi Adapter is closed",
      retryable: false,
    },
  };
}

function redactSessionPath(sessionFile: string | null | undefined): string | null {
  if (!sessionFile) return null;
  const home = process.env.USERPROFILE || process.env.HOME;
  const display =
    home && sessionFile.startsWith(home) ? `~${sessionFile.slice(home.length)}` : sessionFile;
  return sanitizeDiagnosticTail(display);
}

/** One compact structured line for session transport replacement diagnostics. */
export function logPiSessionLifecycle(
  reason: "idle-release" | "catalog-refresh" | "fault-recovery" | "resume",
  sessionFile: string | null | undefined,
  previousPid: number | null | undefined,
  pid: number | null | undefined,
  sessionId?: string | null,
): void {
  try {
    process.stderr.write(
      `[pi-session] ${JSON.stringify({
        event: "pi-session-transport",
        reason,
        sessionFile: redactSessionPath(sessionFile),
        sessionId: sessionId ?? null,
        previousPid: previousPid ?? null,
        pid: pid ?? null,
      })}\n`,
    );
  } catch {
    // Diagnostic emission must never affect session startup or teardown.
  }
}

/**
 * Per-cwd inspection cache and single-flight owner. At most one ephemeral
 * `pi --mode rpc` probe runs for a cwd at a time; refresh invalidates only its
 * target cwd and chains behind an ordinary in-flight probe instead of overlapping it.
 */
export class PiInspectionCoordinator {
  readonly #cache = new Map<string, ReadyInspection>();
  readonly #inFlight = new Map<string, InFlightInspection>();
  readonly #pendingCleanup = new Map<string, PendingCleanup>();
  readonly #closedGate = Promise.withResolvers<HarnessInspection>();
  readonly #timeoutMs: number;
  readonly #cleanupTimeoutMs: number;
  #defaultInspectCwd: string | undefined;
  #epoch = 0;
  #closed = false;

  constructor(private readonly options: PiInspectionCoordinatorOptions) {
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_PI_INSPECTION_TIMEOUT_MS;
    this.#cleanupTimeoutMs = options.cleanupTimeoutMs ?? DEFAULT_PI_INSPECTION_CLEANUP_TIMEOUT_MS;
  }

  clearCache(): void {
    this.#cache.clear();
    this.#epoch += 1;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#defaultInspectCwd = undefined;
    this.#cache.clear();
    this.#epoch += 1;
    this.#closedGate.resolve(unavailableInspection());
  }

  #isUsableDefaultCwd(cwd: string): boolean {
    if (isTrustedPiInspectDirectory(cwd)) return true;
    this.#defaultInspectCwd = undefined;
    this.#cache.delete(cwd);
    return false;
  }

  #resolveInspectCwd(inputCwd: string | undefined): string {
    if (typeof inputCwd === "string" && inputCwd.length > 0) {
      const resolved = path.resolve(inputCwd);
      if (resolved !== path.parse(resolved).root) {
        return resolvePiInspectCwd(inputCwd, this.options.environment);
      }
    }
    const cached = this.#defaultInspectCwd;
    if (cached !== undefined && this.#isUsableDefaultCwd(cached)) return cached;
    const resolved = resolvePiInspectCwd(inputCwd, this.options.environment);
    this.#defaultInspectCwd = resolved;
    return resolved;
  }

  inspect(input: InspectHarnessInput = {}): Promise<HarnessInspection> {
    if (this.#closed) return Promise.resolve(unavailableInspection());
    let cwd: string;
    try {
      cwd = this.#resolveInspectCwd(input.cwd);
    } catch (error) {
      const normalized = this.options.normalizeError(error, "unavailable");
      return Promise.resolve({
        status: normalized.code === "notInstalled" ? "notInstalled" : "error",
        error: { ...normalized, stage: "startup" },
      });
    }
    if (input.refresh) {
      this.#cache.delete(cwd);
      const existing = this.#inFlight.get(cwd);
      if (existing?.refresh) return existing.promise;
      const epoch = ++this.#epoch;
      if (existing) return this.#chainRefresh(cwd, existing.promise, epoch);
      return this.#start(cwd, true, epoch);
    }
    const existing = this.#inFlight.get(cwd);
    if (existing) return existing.promise;
    const cached = this.#cache.get(cwd);
    if (cached && !this.#pendingCleanup.has(cwd)) return Promise.resolve(cached);
    return this.#start(cwd, false, this.#epoch);
  }

  #start(cwd: string, refresh: boolean, epoch: number): Promise<HarnessInspection> {
    const entry = { refresh } as InFlightInspection;
    const promise = Promise.race([this.#runAndCache(cwd, epoch), this.#closedGate.promise]).finally(
      () => {
        if (this.#inFlight.get(cwd) === entry) this.#inFlight.delete(cwd);
      },
    );
    entry.promise = promise;
    this.#inFlight.set(cwd, entry);
    return promise;
  }

  #chainRefresh(
    cwd: string,
    previous: Promise<HarnessInspection>,
    epoch: number,
  ): Promise<HarnessInspection> {
    const entry = { refresh: true } as InFlightInspection;
    const promise = Promise.race([
      previous.catch(() => undefined).then(() => this.#runAndCache(cwd, epoch)),
      this.#closedGate.promise,
    ]).finally(() => {
      if (this.#inFlight.get(cwd) === entry) this.#inFlight.delete(cwd);
    });
    entry.promise = promise;
    this.#inFlight.set(cwd, entry);
    return promise;
  }

  #runAndCache(cwd: string, epoch: number): Promise<HarnessInspection> {
    if (this.#closed) return Promise.resolve(unavailableInspection());
    const startedAt = Date.now();
    const deadline = startedAt + this.#timeoutMs + this.#cleanupTimeoutMs;
    const pending = this.#pendingCleanup.get(cwd);
    if (pending === undefined) return this.#runProbeAndCache(cwd, epoch, startedAt, deadline);
    return this.#retryPendingCleanup(cwd, pending, startedAt, deadline).then((failure) => {
      if (failure !== undefined) return failure;
      if (this.#closed) return unavailableInspection();
      if (deadline - Date.now() <= 0) return this.#deadlineExceededInspection(startedAt);
      return this.#runProbeAndCache(cwd, epoch, startedAt, deadline);
    });
  }

  #runProbeAndCache(
    cwd: string,
    epoch: number,
    startedAt: number,
    deadline: number,
  ): Promise<HarnessInspection> {
    return this.#runProbe(cwd, startedAt, deadline).then((inspection) => {
      if (!this.#closed && inspection.status === "ready" && epoch === this.#epoch) {
        this.#cache.set(cwd, inspection);
        this.options.onReady?.(inspection);
      }
      return inspection;
    });
  }

  #releasePendingCleanup(cwd: string, pending: PendingCleanup): void {
    if (pending.released !== true) {
      pending.released = true;
      pending.untrack?.();
    }
    if (this.#pendingCleanup.get(cwd) === pending) this.#pendingCleanup.delete(cwd);
  }

  async #retryPendingCleanup(
    cwd: string,
    pending: PendingCleanup,
    startedAt: number,
    deadline: number,
  ): Promise<HarnessInspection | undefined> {
    const waitBudgetMs = Math.min(this.#cleanupTimeoutMs, Math.max(0, deadline - Date.now()));
    if (waitBudgetMs <= 0) return this.#cleanupTimeoutInspection(startedAt, waitBudgetMs);
    let closePromise = pending.closePromise;
    if (closePromise === undefined) {
      closePromise = Promise.resolve().then(() => pending.transport.close());
      pending.closePromise = closePromise;
      void closePromise.then(
        () => {
          this.#releasePendingCleanup(cwd, pending);
        },
        () => {
          if (this.#pendingCleanup.get(cwd) === pending) delete pending.closePromise;
        },
      );
    }
    let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
    const cleanupDeadline = new Promise<typeof CLEANUP_TIMEOUT>((resolve) => {
      cleanupTimer = setTimeout(() => resolve(CLEANUP_TIMEOUT), waitBudgetMs);
      cleanupTimer.unref?.();
    });
    try {
      const outcome = await Promise.race([
        closePromise.then(
          () => ({ kind: "closed" as const }),
          (error: unknown) => ({ kind: "failed" as const, error }),
        ),
        cleanupDeadline,
      ]);
      if (outcome === CLEANUP_TIMEOUT) {
        return this.#cleanupTimeoutInspection(startedAt, waitBudgetMs);
      }
      if (outcome.kind === "failed") {
        return this.#cleanupFailure(pending.transport, outcome.error);
      }
      this.#releasePendingCleanup(cwd, pending);
      return undefined;
    } finally {
      if (cleanupTimer !== undefined) clearTimeout(cleanupTimer);
    }
  }

  #normalizedFailure(
    transport: PiInspectionTransport,
    normalized: HarnessError,
    stage: string,
    startedAt: number,
  ): HarnessInspection {
    return {
      status: normalized.code === "notInstalled" ? "notInstalled" : "error",
      error: {
        ...normalized,
        stage,
        durationMs: Date.now() - startedAt,
        ...(normalized.stderrTail || !transport.stderrTail
          ? {}
          : { stderrTail: transport.stderrTail }),
      },
    };
  }

  #cleanupTimeoutInspection(
    startedAt: number,
    budgetMs: number = this.#cleanupTimeoutMs,
  ): HarnessInspection {
    return {
      status: "error",
      error: {
        code: "unavailable",
        message: `Pi inspection cleanup timed out after ${budgetMs}ms`,
        retryable: true,
        stage: "cleanup",
        durationMs: Date.now() - startedAt,
      },
    };
  }

  #deadlineExceededInspection(startedAt: number): HarnessInspection {
    return {
      status: "error",
      error: {
        code: "unavailable",
        message: `Pi inspection timed out after ${this.#timeoutMs + this.#cleanupTimeoutMs}ms`,
        retryable: true,
        stage: "cleanup",
        durationMs: Date.now() - startedAt,
      },
    };
  }

  #cleanupFailure(transport: PiInspectionTransport, error: unknown): HarnessInspection {
    const normalized = this.options.normalizeError(error, "unavailable");
    return {
      status: normalized.code === "notInstalled" ? "notInstalled" : "error",
      error: {
        ...normalized,
        stage: "cleanup",
        ...(normalized.stderrTail || !transport.stderrTail
          ? {}
          : { stderrTail: transport.stderrTail }),
      },
    };
  }

  async #runProbe(cwd: string, startedAt: number, deadline: number): Promise<HarnessInspection> {
    const probeTimeoutMs = Math.min(this.#timeoutMs, Math.max(0, deadline - Date.now()));
    if (probeTimeoutMs <= 0) return this.#deadlineExceededInspection(startedAt);
    let stage = "spawn";
    const transport = this.options.createTransport({ cwd, onFault: () => undefined });
    const untrack = this.options.trackTransport?.(transport);
    const rememberCloseFailure = (): void => {
      this.#pendingCleanup.set(cwd, {
        transport,
        ...(untrack === undefined ? {} : { untrack }),
      });
    };
    const rememberInFlightClose = (inFlight: Promise<void>): void => {
      const pending: PendingCleanup = {
        transport,
        ...(untrack === undefined ? {} : { untrack }),
        closePromise: inFlight,
      };
      this.#pendingCleanup.set(cwd, pending);
      void inFlight.then(
        () => {
          this.#releasePendingCleanup(cwd, pending);
        },
        () => {
          if (this.#pendingCleanup.get(cwd) === pending) delete pending.closePromise;
        },
      );
    };
    let closePromise: Promise<void> | undefined;
    let closeSucceeded = false;
    const closeOnce = (): Promise<void> => {
      closePromise ??= Promise.resolve()
        .then(() => transport.close())
        .then(() => {
          closeSucceeded = true;
        });
      return closePromise;
    };
    const flow = (async (): Promise<HarnessInspection> => {
      try {
        stage = "startup";
        await transport.start();
        stage = "model-catalog";
        const models = await transport.getAvailableModels();
        stage = "capabilities";
        const thinkingLevels = await transport.getAvailableThinkingLevels();
        const catalog = normalizePiModelCatalog(
          models,
          nativeModelFromState(transport.state),
          thinkingLevels,
          transport.state.thinkingLevel,
          transport.state.modelReasoning ?? null,
          await transport.supportsFastMode?.(),
        );
        try {
          await closeOnce();
        } catch (error) {
          stage = "cleanup";
          throw error;
        }
        return {
          status: "ready",
          catalog,
          capabilities: {
            configuration: {
              selectModel: true,
              selectThinkingOption: thinkingLevels !== null,
              selectPermissionMode: false,
              permissionModeScope: "live",
            },
            history: { fork: true, forkAcrossCwd: true, rollbackLastTurn: true },
            autonomousTurns: { observe: true },
            subagents: { observe: true, readTranscript: true },
          },
        };
      } catch (error) {
        try {
          await closeOnce();
        } catch {
          rememberCloseFailure();
        }
        return this.#normalizedFailure(
          transport,
          this.options.normalizeError(error, "unavailable"),
          stage,
          startedAt,
        );
      }
    })();
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<typeof INSPECTION_TIMEOUT>((resolve) => {
      timeoutHandle = setTimeout(() => resolve(INSPECTION_TIMEOUT), probeTimeoutMs);
      timeoutHandle.unref?.();
    });
    try {
      const outcome = await Promise.race([flow, timeout]);
      if (outcome === INSPECTION_TIMEOUT) {
        const closeCall = closeOnce();
        const cleanupBudgetMs = Math.min(
          this.#cleanupTimeoutMs,
          Math.max(0, deadline - Date.now()),
        );
        if (cleanupBudgetMs <= 0) {
          stage = "cleanup";
          rememberInFlightClose(closeCall);
          return this.#cleanupTimeoutInspection(startedAt, cleanupBudgetMs);
        }
        let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
        const cleanupDeadline = new Promise<{ readonly kind: "cleanup-timeout" }>((resolve) => {
          cleanupTimer = setTimeout(() => resolve({ kind: "cleanup-timeout" }), cleanupBudgetMs);
          cleanupTimer.unref?.();
        });
        try {
          const cleanupOutcome = await Promise.race([
            closeCall.then(
              () => ({ kind: "closed" as const }),
              (error: unknown) => ({ kind: "failed" as const, error }),
            ),
            cleanupDeadline,
          ]);
          if (cleanupOutcome.kind === "cleanup-timeout") {
            stage = "cleanup";
            rememberInFlightClose(closeCall);
            return this.#cleanupTimeoutInspection(startedAt, cleanupBudgetMs);
          }
          if (cleanupOutcome.kind === "failed") {
            stage = "cleanup";
            rememberCloseFailure();
            return this.#normalizedFailure(
              transport,
              this.options.normalizeError(cleanupOutcome.error, "unavailable"),
              stage,
              startedAt,
            );
          }
          return {
            status: "error",
            error: {
              code: "unavailable",
              message: `Pi inspection timed out after ${probeTimeoutMs}ms`,
              retryable: true,
              stage,
              durationMs: Date.now() - startedAt,
            },
          };
        } finally {
          if (cleanupTimer !== undefined) clearTimeout(cleanupTimer);
        }
      }
      return outcome;
    } finally {
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
      if (closeSucceeded) {
        untrack?.();
        if (this.#pendingCleanup.get(cwd)?.transport === transport) {
          this.#pendingCleanup.delete(cwd);
        }
      }
    }
  }
}
