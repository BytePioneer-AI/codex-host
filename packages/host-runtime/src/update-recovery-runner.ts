import { AsyncLocalStorage } from "node:async_hooks";
import {
  AUTO_RESUME_AFTER_UPDATE_EXTERNAL_TEXT,
  AUTO_RESUME_AFTER_UPDATE_NATIVE_INPUT,
  UPDATE_ERROR_MAX_LENGTH,
  type UpdateRecoveryDismissResult,
  type UpdateRecoveryRecord,
  type UpdateRecoveryState,
  type UpdateRecoveryThreadState,
  type UpdateRecoveryThreadStatus,
} from "@codexhost/shared-contracts";
import type { JsonValue } from "@codexhost/protocol-core";
import type { ExternalThreadQueue } from "./external-thread-queue.js";
import type {
  ExternalThread,
  ExternalThreadLocation,
  ExternalThreadResolution,
} from "./external-thread-runtime.js";
import {
  consumeUpdateRecoveryManifest,
  type UpdateRecoveryManifest,
  type UpdateRecoveryThreadSnapshot,
} from "./update-recovery-manifest.js";
import type { UpdateRecoveryStatusProbe } from "./delegation-watch-notifications.js";
import type { HostUpdateRecoveryStateSource } from "./update-rpc.js";

export const UPDATE_RECOVERY_STALE_MANIFEST_MS = 10 * 60 * 1000;
export const UPDATE_RECOVERY_MAX_CONCURRENCY = 2;

export type UpdateRecoveryThreadResumeOutcome =
  | { status: "resumed"; resumedTurnId?: string }
  | { status: "skipped"; reason?: string }
  | { status: "failed"; error: string };

export interface UpdateRecoveryResumeContext {
  isCancelled(): boolean;
}

export interface UpdateRecoveryRunnerOptions {
  dataDirectory: string;
  maxConcurrency?: number;
  staleManifestMs?: number;
  now?: () => number;
  consumeManifest?: (dataDirectory: string) => Promise<UpdateRecoveryManifest | null>;
  resumeThread: (
    thread: UpdateRecoveryThreadSnapshot,
    context?: UpdateRecoveryResumeContext,
  ) => Promise<UpdateRecoveryThreadResumeOutcome>;
  onStateChanged?: (state: UpdateRecoveryState) => void;
  diagnose?: (error: unknown, context?: string) => void;
}

export interface UpdateRecoveryPrepareResult {
  manifest: UpdateRecoveryManifest | null;
  /** True only when a non-stale manifest requested automatic resume. */
  autoResumeActive: boolean;
  /** Interrupted threads queued for automatic invisible resume. */
  autoResumingThreadIds: Set<string>;
  /** Interrupted threads left for manual confirmation (e.g. awaiting approval/question or stale). */
  manualThreadIds: Set<string>;
}

export function buildAutoResumeTurnInput(harnessId: string) {
  return harnessId === "codex"
    ? [AUTO_RESUME_AFTER_UPDATE_NATIVE_INPUT]
    : [{ type: "text", text: AUTO_RESUME_AFTER_UPDATE_EXTERNAL_TEXT, text_elements: [] }];
}

function boundedRecoveryError(error: unknown): string {
  const message =
    error instanceof Error ? error.message : typeof error === "string" ? error : String(error);
  const trimmed = message.replace(/\s+/gu, " ").trim();
  return (trimmed || "Auto-resume failed").slice(0, UPDATE_ERROR_MAX_LENGTH);
}

/**
 * Claims `<dataDir>/update-recovery-v1.json` once on Host startup and schedules
 * bounded-concurrency invisible resume Turns while tracking per-thread status.
 */
export class UpdateRecoveryRunner implements HostUpdateRecoveryStateSource {
  readonly #options: UpdateRecoveryRunnerOptions;
  readonly #maxConcurrency: number;
  readonly #staleManifestMs: number;
  readonly #now: () => number;
  readonly #consumeManifest: (dataDirectory: string) => Promise<UpdateRecoveryManifest | null>;

  #prepared = false;
  #started = false;
  #closed = false;
  #record: UpdateRecoveryRecord | null = null;
  #pendingSnapshots: UpdateRecoveryThreadSnapshot[] = [];
  readonly #resumedTurnIds = new Map<string, string>();
  readonly #cancelledThreadIds = new Set<string>();
  #activeRun: Promise<void> | null = null;
  #extraTasks: Promise<void>[] = [];

  constructor(options: UpdateRecoveryRunnerOptions) {
    this.#options = options;
    this.#maxConcurrency = Math.max(
      1,
      Math.floor(options.maxConcurrency ?? UPDATE_RECOVERY_MAX_CONCURRENCY),
    );
    this.#staleManifestMs = Math.max(
      0,
      options.staleManifestMs ?? UPDATE_RECOVERY_STALE_MANIFEST_MS,
    );
    this.#now = options.now ?? (() => Date.now());
    this.#consumeManifest = options.consumeManifest ?? consumeUpdateRecoveryManifest;
  }

  /** Atomically claims the manifest and establishes initial thread statuses without starting Turns yet. */
  async prepare(): Promise<UpdateRecoveryPrepareResult> {
    if (this.#prepared) {
      return this.#currentPrepareResult(null);
    }
    this.#prepared = true;
    let manifest: UpdateRecoveryManifest | null = null;
    try {
      manifest = await this.#consumeManifest(this.#options.dataDirectory);
    } catch (error) {
      this.#options.diagnose?.(error, "Failed to claim update recovery manifest");
      manifest = null;
    }
    if (!manifest) {
      this.#record = null;
      this.#pendingSnapshots = [];
      return this.#currentPrepareResult(null);
    }
    const ageMs = this.#now() - manifest.createdAtMs;
    const stale = ageMs > this.#staleManifestMs;
    const autoResumeActive = manifest.autoResume && !stale;
    const pendingSnapshots: UpdateRecoveryThreadSnapshot[] = [];
    const threads: UpdateRecoveryThreadState[] = manifest.threads.map((snapshot) => {
      const shouldAutoResume = autoResumeActive && !snapshot.wasWaitingForInteraction;
      if (shouldAutoResume) pendingSnapshots.push(snapshot);
      return {
        threadId: snapshot.threadId,
        harnessId: snapshot.harnessId,
        title: snapshot.title,
        turnId: snapshot.turnId,
        parentThreadId: snapshot.parentThreadId,
        wasWaitingForInteraction: snapshot.wasWaitingForInteraction,
        status: shouldAutoResume ? "pending" : "manual",
      };
    });
    this.#pendingSnapshots = pendingSnapshots;
    this.#record = {
      fromVersion: manifest.fromVersion,
      toVersion: manifest.toVersion,
      createdAtMs: manifest.createdAtMs,
      autoResume: manifest.autoResume,
      dismissed: false,
      threads,
    };
    this.#notifyChanged();
    return this.#currentPrepareResult(manifest, autoResumeActive);
  }

  /** Starts bounded-concurrency auto-resume execution for prepared pending threads. */
  begin(): Promise<void> {
    if (this.#started) return this.#activeRun ?? Promise.resolve();
    this.#started = true;
    const queue = [...this.#pendingSnapshots];
    this.#pendingSnapshots = [];
    if (queue.length === 0 || this.#closed) {
      this.#activeRun = Promise.resolve();
      return this.#activeRun;
    }
    let cursor = 0;
    const workerCount = Math.min(this.#maxConcurrency, queue.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (!this.#closed) {
        const snapshot = queue[cursor++];
        if (!snapshot) break;
        await this.#runOne(snapshot);
      }
    });
    this.#activeRun = Promise.all(workers).then(() => undefined);
    return this.#activeRun;
  }

  /** Convenience helper that prepares recovery state and starts auto-resume in background. */
  async start(): Promise<UpdateRecoveryPrepareResult> {
    const result = await this.prepare();
    void this.begin();
    return result;
  }

  /** Runs an auxiliary startup recovery task (such as draining idle persisted queues) tracked by whenIdle(). */
  trackAuxiliary(task: Promise<void>): void {
    const settled = task.catch((error: unknown) => {
      this.#options.diagnose?.(error, "Update recovery auxiliary task failed");
    });
    this.#extraTasks.push(settled);
  }

  async whenIdle(): Promise<void> {
    await (this.#activeRun ?? Promise.resolve());
    if (this.#extraTasks.length > 0) {
      await Promise.allSettled([...this.#extraTasks]);
    }
  }

  getState(): UpdateRecoveryState {
    return { recovery: this.#record ? structuredClone(this.#record) : null };
  }

  dismiss(): UpdateRecoveryDismissResult {
    if (!this.#record) return { dismissed: false };
    if (!this.#record.dismissed) {
      this.#record.dismissed = true;
      this.#notifyChanged();
    }
    return { dismissed: true };
  }

  threadStatus(threadId: string): UpdateRecoveryThreadStatus | null {
    if (!this.#record) return null;
    const entry = this.#record.threads.find((thread) => thread.threadId === threadId);
    return entry?.status ?? null;
  }

  threadProbe(threadId: string): ReturnType<UpdateRecoveryStatusProbe> {
    const status = this.threadStatus(threadId);
    if (!status) return null;
    const resumedTurnId = status === "resumed" ? this.#resumedTurnIds.get(threadId) : undefined;
    return resumedTurnId ? { status, resumedTurnId } : { status };
  }

  /**
   * Cancels or skips auto-resume for a thread when a manual Turn starts first.
   * Removes pending entries immediately and marks resuming entries cancelled so
   * the worker skips issuing a duplicate `turn/start`.
   */
  cancelPendingThread(threadId: string): boolean {
    if (!this.#record) return false;
    const index = this.#record.threads.findIndex((thread) => thread.threadId === threadId);
    if (index < 0) return false;
    const entry = this.#record.threads[index]!;
    if (entry.status === "pending") {
      this.#cancelledThreadIds.add(threadId);
      this.#record.threads.splice(index, 1);
      this.#notifyChanged();
      return true;
    }
    if (entry.status === "resuming") {
      this.#cancelledThreadIds.add(threadId);
      return true;
    }
    return false;
  }

  isAutoResumingThread(threadId: string): boolean {
    if (this.#closed) return false;
    const status = this.threadStatus(threadId);
    return status === "pending" || status === "resuming";
  }

  close(): void {
    this.#closed = true;
  }

  #currentPrepareResult(
    manifest: UpdateRecoveryManifest | null,
    autoResumeActiveOverride?: boolean,
  ): UpdateRecoveryPrepareResult {
    const autoResumingThreadIds = new Set<string>();
    const manualThreadIds = new Set<string>();
    for (const thread of this.#record?.threads ?? []) {
      if (thread.status === "pending" || thread.status === "resuming") {
        autoResumingThreadIds.add(thread.threadId);
      } else if (thread.status === "manual") {
        manualThreadIds.add(thread.threadId);
      }
    }
    const autoResumeActive =
      autoResumeActiveOverride ??
      Boolean(
        this.#record &&
        this.#record.autoResume &&
        this.#now() - this.#record.createdAtMs <= this.#staleManifestMs,
      );
    return { manifest, autoResumeActive, autoResumingThreadIds, manualThreadIds };
  }

  async #runOne(snapshot: UpdateRecoveryThreadSnapshot): Promise<void> {
    const entry = this.#record?.threads.find((thread) => thread.threadId === snapshot.threadId);
    if (!entry || entry.status !== "pending") return;
    if (this.#cancelledThreadIds.has(snapshot.threadId)) {
      if (this.#record) {
        const index = this.#record.threads.indexOf(entry);
        if (index >= 0) this.#record.threads.splice(index, 1);
      }
      this.#notifyChanged();
      return;
    }
    entry.status = "resuming";
    delete entry.error;
    this.#notifyChanged();
    const context: UpdateRecoveryResumeContext = {
      isCancelled: () => this.#closed || this.#cancelledThreadIds.has(snapshot.threadId),
    };
    try {
      const outcome = await this.#options.resumeThread(snapshot, context);
      if (outcome.status === "resumed") {
        entry.status = "resumed";
        if (outcome.resumedTurnId) {
          this.#resumedTurnIds.set(snapshot.threadId, outcome.resumedTurnId);
        } else {
          this.#resumedTurnIds.delete(snapshot.threadId);
        }
        delete entry.error;
      } else if (outcome.status === "skipped" || this.#cancelledThreadIds.has(snapshot.threadId)) {
        if (this.#record) {
          const index = this.#record.threads.indexOf(entry);
          if (index >= 0) this.#record.threads.splice(index, 1);
        }
      } else {
        entry.status = "failed";
        entry.error = boundedRecoveryError(outcome.error);
      }
    } catch (error) {
      if (this.#cancelledThreadIds.has(snapshot.threadId)) {
        if (this.#record) {
          const index = this.#record.threads.indexOf(entry);
          if (index >= 0) this.#record.threads.splice(index, 1);
        }
      } else {
        this.#options.diagnose?.(error, `Auto-resume failed for thread ${snapshot.threadId}`);
        entry.status = "failed";
        entry.error = boundedRecoveryError(error);
      }
    }
    this.#notifyChanged();
  }

  #notifyChanged(): void {
    if (!this.#options.onStateChanged) return;
    try {
      this.#options.onStateChanged(this.getState());
    } catch (error) {
      this.#options.diagnose?.(error, "Update recovery state listener failed");
    }
  }
}

type HostClientRequestReply = { result: JsonValue } | { error: { code: number; message: string } };

export interface HostUpdateRecoveryAdapters {
  dataDirectory: string;
  queue: ExternalThreadQueue;
  waitForPlugins(): Promise<void>;
  locateExternalThread(threadId: string): Promise<ExternalThreadLocation>;
  resolveExternalThread(threadId: string): Promise<ExternalThreadResolution>;
  startNextQueuedExternalTurn(thread: ExternalThread): Promise<void>;
  publishExternalQueue(threadId: string): Promise<void>;
  handleClientRequest(method: string, params: unknown): Promise<HostClientRequestReply>;
  handleOfficialRequest?(method: string, params: unknown): Promise<HostClientRequestReply>;
  registerWatchProbe(probe: UpdateRecoveryStatusProbe | undefined): void;
  diagnose(error: unknown, context?: string): void;
}

function replyErrorMessage(reply: HostClientRequestReply): string | null {
  if ("error" in reply) return reply.error.message || "Host request failed";
  return null;
}

function replyTurnId(reply: HostClientRequestReply): string | undefined {
  if ("error" in reply) return undefined;
  const result = reply.result;
  if (typeof result !== "object" || result === null || Array.isArray(result)) return undefined;
  const turn = (result as { turn?: unknown }).turn;
  if (typeof turn === "object" && turn !== null && !Array.isArray(turn)) {
    const id = (turn as { id?: unknown }).id;
    if (typeof id === "string" && id.trim().length > 0) return id;
  }
  const turnId = (result as { turnId?: unknown }).turnId;
  if (typeof turnId === "string" && turnId.trim().length > 0) return turnId;
  return undefined;
}

function isThreadArchivedOrMissingReply(reply: HostClientRequestReply): boolean {
  if ("error" in reply) {
    const lower = reply.error.message.toLowerCase();
    return (
      reply.error.code === -32074 ||
      lower.includes("not found") ||
      lower.includes("missing") ||
      lower.includes("archived") ||
      lower.includes("unavailable")
    );
  }
  const result = reply.result;
  if (typeof result === "object" && result !== null && !Array.isArray(result)) {
    const thread = (result as { thread?: unknown }).thread;
    if (typeof thread === "object" && thread !== null && !Array.isArray(thread)) {
      if ((thread as { archived?: unknown }).archived === true) return true;
    }
  }
  return false;
}

async function runBoundedConcurrency<T>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let cursor = 0;
  const count = Math.min(Math.max(1, limit), items.length);
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (cursor < items.length) {
        const item = items[cursor++];
        if (item === undefined) break;
        await work(item);
      }
    }),
  );
}

/**
 * Coordinates startup recovery for a primary AppServerHost:
 * 1. Claims the update recovery manifest once and registers the Watch status probe.
 * 2. Restores persisted external queues with auto-resume vs paused semantics.
 * 3. Schedules low-concurrency invisible auto-resume Turns and idle-queue drains.
 */
export function createHostUpdateRecoveryRunner(adapters: HostUpdateRecoveryAdapters): {
  runner: UpdateRecoveryRunner;
  start(): Promise<void>;
  noteExternalTurnStart(threadId: string): boolean;
  close(): void;
} {
  let closed = false;
  const selfStarting = new AsyncLocalStorage<string>();
  const requestForHarness = (
    harnessId: string,
    method: string,
    params: unknown,
  ): Promise<HostClientRequestReply> =>
    harnessId === "codex" && adapters.handleOfficialRequest
      ? adapters.handleOfficialRequest(method, params)
      : adapters.handleClientRequest(method, params);
  const startRecoveryTurn = async (
    threadId: string,
    harnessId: string,
    context?: UpdateRecoveryResumeContext,
  ): Promise<UpdateRecoveryThreadResumeOutcome> => {
    if (closed || context?.isCancelled()) {
      return { status: "skipped", reason: "Cancelled before auto-resume Turn started" };
    }
    const startReply = await selfStarting.run(threadId, () =>
      requestForHarness(harnessId, "turn/start", {
        threadId,
        turnTrigger: "resume_interrupted_task",
        input: buildAutoResumeTurnInput(harnessId),
      }),
    );
    const startErr = replyErrorMessage(startReply);
    if (startErr) return { status: "failed", error: startErr };
    const resumedTurnId = replyTurnId(startReply);
    return resumedTurnId ? { status: "resumed", resumedTurnId } : { status: "resumed" };
  };
  const runner = new UpdateRecoveryRunner({
    dataDirectory: adapters.dataDirectory,
    diagnose: adapters.diagnose,
    resumeThread: async (snapshot, context) => {
      if (closed || context?.isCancelled()) {
        return { status: "skipped", reason: "Host is closing or manually resumed" };
      }
      if (snapshot.harnessId === "codex") {
        const readReply = await requestForHarness("codex", "thread/read", {
          threadId: snapshot.threadId,
          includeTurns: false,
        });
        if (isThreadArchivedOrMissingReply(readReply)) {
          return { status: "skipped", reason: "Thread is archived or missing" };
        }
        const readErr = replyErrorMessage(readReply);
        if (readErr) return { status: "failed", error: readErr };
        if (closed || context?.isCancelled()) {
          return { status: "skipped", reason: "Cancelled before thread/resume" };
        }
        const resumeReply = await requestForHarness("codex", "thread/resume", {
          threadId: snapshot.threadId,
        });
        const resumeErr = replyErrorMessage(resumeReply);
        if (resumeErr) return { status: "failed", error: resumeErr };
        return startRecoveryTurn(snapshot.threadId, "codex", context);
      }

      await adapters.waitForPlugins();
      if (closed || context?.isCancelled()) {
        return { status: "skipped", reason: "Host is closing or manually resumed" };
      }
      const location = await adapters.locateExternalThread(snapshot.threadId);
      if (location.kind !== "external" || location.record.archived) {
        return { status: "skipped", reason: "External Thread is archived or missing" };
      }
      if (closed || context?.isCancelled()) {
        return { status: "skipped", reason: "Cancelled before thread/resume" };
      }
      const resumeReply = await adapters.handleClientRequest("thread/resume", {
        threadId: snapshot.threadId,
      });
      const resumeErr = replyErrorMessage(resumeReply);
      if (resumeErr) return { status: "failed", error: resumeErr };
      return startRecoveryTurn(snapshot.threadId, snapshot.harnessId, context);
    },
  });

  const startIdleQueuedThreads = async (threadIds: readonly string[]): Promise<void> => {
    if (threadIds.length === 0 || closed) return;
    await adapters.waitForPlugins();
    await runBoundedConcurrency(threadIds, UPDATE_RECOVERY_MAX_CONCURRENCY, async (threadId) => {
      if (closed || !adapters.queue.has(threadId) || adapters.queue.isPaused(threadId)) return;
      try {
        const location = await adapters.locateExternalThread(threadId);
        if (location.kind !== "external" || location.record.archived) return;
        const resolved = await adapters.resolveExternalThread(threadId);
        if (resolved.kind !== "external") {
          if (adapters.queue.pause(threadId, "failed")) {
            await adapters.publishExternalQueue(threadId);
          }
          return;
        }
        await adapters.startNextQueuedExternalTurn(resolved.thread);
      } catch (error) {
        adapters.diagnose(error, `Failed to drain recovered queue for thread ${threadId}`);
        if (adapters.queue.pause(threadId, "failed")) {
          await adapters.publishExternalQueue(threadId).catch(() => undefined);
        }
      }
    });
  };

  return {
    runner,
    async start(): Promise<void> {
      const prepared = await runner.prepare();
      adapters.registerWatchProbe((threadId) => runner.threadProbe(threadId));
      const queueLoaded = await adapters.queue.loadFromPersistence({
        autoResume: prepared.autoResumeActive,
        interruptedThreadIds: prepared.autoResumingThreadIds,
        manualThreadIds: prepared.manualThreadIds,
      });
      for (const threadId of queueLoaded.loadedThreadIds) {
        await adapters.publishExternalQueue(threadId).catch(() => undefined);
      }
      if (closed) return;
      void runner.begin();
      if (prepared.autoResumeActive && queueLoaded.autoStartThreadIds.length > 0) {
        runner.trackAuxiliary(startIdleQueuedThreads(queueLoaded.autoStartThreadIds));
      }
    },
    noteExternalTurnStart(threadId: string): boolean {
      if (selfStarting.getStore() === threadId) return false;
      return runner.cancelPendingThread(threadId);
    },
    close(): void {
      closed = true;
      runner.close();
      adapters.registerWatchProbe(undefined);
    },
  };
}
