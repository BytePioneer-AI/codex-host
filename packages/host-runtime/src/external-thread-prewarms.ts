import type { JsonRpcRequest } from "@codexhost/shared-contracts";
import type { ExternalThread } from "./external-thread-runtime.js";

const ADOPTING_METHODS = new Set([
  "turn/start",
  "turn/steer",
  "thread/resume",
  "thread/fork",
  "thread/revert",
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

/** Host-owned draft leases. Adoption and discard run on the same per-Thread request queue. */
export class ExternalThreadPrewarms {
  readonly #threads = new Map<string, ExternalThread>();
  /** Leases whose native Session is being closed; they stay in `#threads` until the close is certain. */
  readonly #closing = new Set<string>();

  register(thread: ExternalThread): void {
    this.#threads.set(thread.id, thread);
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
      if (adopts) this.#threads.delete(params.threadId);
    }
    return null;
  }

  forget(threadId: string): void {
    this.#threads.delete(threadId);
  }

  clear(): void {
    this.#threads.clear();
  }

  async discard(
    threadId: string,
    options: {
      get(id: string): ExternalThread | undefined;
      remove(thread: ExternalThread): Promise<void>;
    },
  ): Promise<boolean> {
    const thread = this.#threads.get(threadId);
    if (!thread) return false;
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
    return { discarded, skipped };
  }
}
