import type { JsonRpcRequest } from "@codexhost/shared-contracts";
import type { ExternalThread } from "./external-thread-runtime.js";

const ADOPTING_METHODS = new Set([
  "turn/start",
  "turn/steer",
  "thread/resume",
  "thread/fork",
  "thread/revert",
  "codexhost/thread/rewind",
  "thread/rollback",
  "thread/delete",
  "codexhost/thread/fork",
  "codexhost/thread/command/execute",
]);

/** Draft configuration changes stay guarded while closing/faulted without revoking the prewarm lease. */
const GUARDED_DRAFT_METHODS = new Set([
  "codexhost/thread/model/select",
  "codexhost/thread/thinking/select",
  "codexhost/thread/permission-mode/select",
]);

export interface DiscardPrewarmsResult {
  readonly discarded: Array<{ readonly threadId: string; readonly harnessId: string }>;
  readonly skipped: Array<{ readonly threadId: string; readonly harnessId: string }>;
}

const MAX_SUSPENDED_PREWARMS = 64;

export interface SuspendedPrewarmDraft {
  readonly threadId: ExternalThread["record"]["hostThreadId"];
  readonly harnessId: ExternalThread["harnessId"];
  readonly record: ExternalThread["record"];
  readonly requestedModel?: ExternalThread["requestedModel"];
  readonly requestedThinkingOptionId?: ExternalThread["requestedThinkingOptionId"];
  readonly requestedPermissionModeId?: ExternalThread["requestedPermissionModeId"];
  readonly deferredCreateSelectionInspect?: boolean;
}

export type PrewarmRestoreResult =
  | { readonly ok: true; readonly thread: ExternalThread }
  | { readonly ok: false; readonly error: { readonly code: number; readonly message: string } };

/** Host-owned draft leases. Adoption and discard run on the same per-Thread request queue. */
export class ExternalThreadPrewarms {
  readonly #threads = new Map<string, ExternalThread>();
  /** Leases whose native Session is being closed; they stay in `#threads` until the close is certain. */
  readonly #closing = new Set<string>();
  /**
   * In-memory blueprints of idle-reclaimed prewarms (no Session, no stored record). They keep the
   * client-held Thread ID and its selected configuration so a later submission can rebuild it.
   */
  readonly #suspended = new Map<string, SuspendedPrewarmDraft>();
  /** Suspended drafts a submission already adopted; their rebuild must not become a lease again. */
  readonly #adoptedSuspended = new Set<string>();
  readonly #restoring = new Map<string, Promise<PrewarmRestoreResult>>();

  register(thread: ExternalThread): void {
    this.#suspended.delete(thread.id);
    this.#adoptedSuspended.delete(thread.id);
    this.#threads.set(thread.id, thread);
  }

  /** Record a blueprint while removing an idle-reclaimed unsubmitted prewarm. */
  suspend(
    thread: ExternalThread,
    options?: { readonly deferredCreateSelectionInspect?: boolean },
  ): void {
    // A submission already removed its lease; keep the rebuilt draft out of the prewarm registry.
    if (this.#threads.delete(thread.id)) this.#adoptedSuspended.delete(thread.id);
    else this.#adoptedSuspended.add(thread.id);
    const observed = thread.stateObserver.state;
    const requestedModel = observed.effectiveModel ?? thread.requestedModel;
    const requestedThinkingOptionId =
      observed.effectiveThinkingOptionId ?? thread.requestedThinkingOptionId;
    const requestedPermissionModeId =
      observed.effectivePermissionModeId ?? thread.requestedPermissionModeId;
    this.#suspended.delete(thread.id);
    this.#suspended.set(thread.id, {
      threadId: thread.record.hostThreadId,
      harnessId: thread.harnessId,
      record: { ...thread.record, transportModelId: thread.transportModelId },
      ...(requestedModel ? { requestedModel } : {}),
      ...(requestedThinkingOptionId ? { requestedThinkingOptionId } : {}),
      ...(requestedPermissionModeId ? { requestedPermissionModeId } : {}),
      ...(options?.deferredCreateSelectionInspect ? { deferredCreateSelectionInspect: true } : {}),
    });
    if (this.#suspended.size > MAX_SUSPENDED_PREWARMS) {
      const oldest = this.#suspended.keys().next().value;
      if (oldest !== undefined) this.forget(oldest);
    }
  }

  getSuspended(threadId: string): SuspendedPrewarmDraft | undefined {
    return this.#suspended.get(threadId);
  }

  isSuspended(threadId: string): boolean {
    return this.#suspended.has(threadId) || this.#restoring.has(threadId);
  }

  /**
   * Rebuild a suspended draft once, sharing the in-flight rebuild between concurrent requests.
   * A failed rebuild keeps the blueprint so the client can retry the submission.
   */
  restore(
    threadId: string,
    rebuild: (draft: SuspendedPrewarmDraft) => Promise<PrewarmRestoreResult>,
  ): Promise<PrewarmRestoreResult> | undefined {
    const inFlight = this.#restoring.get(threadId);
    if (inFlight) return inFlight;
    const draft = this.#suspended.get(threadId);
    if (!draft) return undefined;
    const task = rebuild(draft)
      .then((result) => {
        if (result.ok) {
          const adopted = this.#adoptedSuspended.has(threadId);
          this.#suspended.delete(threadId);
          this.#adoptedSuspended.delete(threadId);
          if (!adopted) this.#threads.set(threadId, result.thread);
        } else {
          this.#adoptedSuspended.delete(threadId);
        }
        return result;
      })
      .finally(() => this.#restoring.delete(threadId));
    this.#restoring.set(threadId, task);
    return task;
  }

  /** Snapshot of the current leases in registration order, optionally for one Harness. */
  list(options?: { readonly harnessId?: string }): readonly ExternalThread[] {
    const threads = [...this.#threads.values()];
    return options?.harnessId === undefined
      ? threads
      : threads.filter((thread) => thread.harnessId === options.harnessId);
  }

  observe(request: JsonRpcRequest): Error | null {
    const adopts = ADOPTING_METHODS.has(request.method);
    if (!adopts && !GUARDED_DRAFT_METHODS.has(request.method)) return null;
    const params = request.params;
    if (
      params &&
      typeof params === "object" &&
      !Array.isArray(params) &&
      typeof params.threadId === "string"
    ) {
      if (this.#closing.has(params.threadId)) return new Error("External prewarm is closing");
      const thread = this.#threads.get(params.threadId);
      if (thread?.persistenceError) return thread.persistenceError;
      if (adopts) {
        this.#threads.delete(params.threadId);
        if (request.method !== "thread/delete" && this.isSuspended(params.threadId)) {
          this.#adoptedSuspended.add(params.threadId);
        }
      }
    }
    return null;
  }

  forget(threadId: string): void {
    this.#threads.delete(threadId);
    this.#suspended.delete(threadId);
    this.#adoptedSuspended.delete(threadId);
  }

  clear(): void {
    this.#threads.clear();
    this.#suspended.clear();
    this.#adoptedSuspended.clear();
  }

  async discard(
    threadId: string,
    options: {
      get(id: string): ExternalThread | undefined;
      remove(thread: ExternalThread): Promise<void>;
    },
  ): Promise<boolean> {
    const thread = this.#threads.get(threadId);
    if (!thread) {
      const suspended = this.#suspended.has(threadId);
      this.forget(threadId);
      return suspended;
    }
    if (this.#closing.has(threadId)) return false;
    if (options.get(threadId) !== thread) {
      this.#threads.delete(threadId);
      return false;
    }
    // Native work wins even if it originated outside the usual request path.
    if (
      thread.running ||
      thread.activeTurnId ||
      thread.admittingTurnId ||
      thread.turns.length ||
      thread.record.turnMappings.length ||
      thread.session.hasBackgroundWork?.()
    ) {
      this.#threads.delete(threadId);
      return false;
    }
    // Taken synchronously, before the first await, so `observe` cannot hand the lease to a
    // submission while the native Session is closing. The lease is only removed once the close
    // and the mapping removal both succeeded; a failed close leaves it faulted to block work.
    this.#closing.add(threadId);
    try {
      await thread.session.close();
      await thread.outputTask;
      await options.remove(thread);
      this.#threads.delete(threadId);
      return true;
    } catch (error) {
      // Never turn an uncertain close into permission to start another native writer.
      thread.persistenceError = error instanceof Error ? error : new Error(String(error));
      thread.stateObserver.fault(thread.persistenceError);
      throw error;
    } finally {
      this.#closing.delete(threadId);
    }
  }

  /**
   * Discards every lease, optionally for one Harness, one at a time through `discard`. A failed
   * close is reported and the lease stays faulted; the remaining leases are still discarded.
   * `discard` lets the caller supply the same close path the Desktop discard request uses.
   */
  async discardAll(options: {
    readonly harnessId?: string;
    discard(threadId: string): Promise<boolean>;
    diagnose?(error: unknown): void;
  }): Promise<DiscardPrewarmsResult> {
    const discarded: DiscardPrewarmsResult["discarded"] = [];
    const skipped: DiscardPrewarmsResult["skipped"] = [];
    const leases = this.list(
      options.harnessId === undefined ? undefined : { harnessId: options.harnessId },
    );
    for (const thread of leases) {
      const identity = { threadId: thread.id, harnessId: thread.harnessId };
      try {
        if (await options.discard(thread.id)) discarded.push(identity);
        else skipped.push(identity);
      } catch (error) {
        options.diagnose?.(error);
        skipped.push(identity);
      }
    }
    for (const [id, draft] of this.#suspended) {
      if (options.harnessId === undefined || draft.harnessId === options.harnessId) {
        this.forget(id);
      }
    }
    return { discarded, skipped };
  }
}
