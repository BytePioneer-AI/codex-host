import type { JsonRpcRequest } from "@codexhost/protocol-core";
import {
  DESKTOP_PROJECT_SYNC_METHOD,
  EXTERNAL_SIDE_CHAT_DELETE_METHOD,
  ROLES_SET_THREAD_METHOD,
} from "@codexhost/shared-contracts";

/** Client requests sharing the Desktop Thread's write order. */
export const serializedThreadMethods = new Set([
  "thread/delete",
  "thread/inject_items",
  EXTERNAL_SIDE_CHAT_DELETE_METHOD,
  ROLES_SET_THREAD_METHOD,
  "thread/archive",
  "thread/unarchive",
  "codexhost/thread/model/select",
  "codexhost/thread/thinking/select",
  "codexhost/thread/permission-mode/select",
  "codexhost/thread/rewind",
  "thread/revert",
  "thread/rollback",
  "turn/start",
  "thread/queue/add",
]);

export function isPassiveThreadInspectMethod(method: string): boolean {
  return (
    method === DESKTOP_PROJECT_SYNC_METHOD ||
    method === "codexhost/thread/inspect" ||
    method === "codexhost/thread/usage/inspect" ||
    method === "thread/read" ||
    method === "thread/turns/list" ||
    method === "thread/items/list"
  );
}

/** Orders request routing within a Thread, without serializing unrelated requests or active Turns. */
export class DesktopRequestQueue {
  readonly #threads = new Map<string, Promise<void>>();
  readonly #pending = new Set<Promise<void>>();
  readonly #interruptibleSteers = new Map<string, Set<{ turnId: string }>>();
  readonly #activeGroupSteers = new Map<string, Set<{ turnId: string }>>();

  /** An interrupt for the exact Turn must reach the Adapter while it is still
   * confirming an input (both group steers and forwarded direct Desktop steers);
   * passive Thread reads bypass an actively waiting group steer so multi-minute
   * confirmation does not freeze read-only inspection. Other Desktop mutations
   * retain their usual order. */
  routingKey(request: JsonRpcRequest, threadId: string | undefined): string | undefined {
    if (request.method === "codexhost/thread/usage/inspect") return undefined;
    if (
      threadId &&
      (this.#activeGroupSteers.get(threadId)?.size ?? 0) > 0 &&
      isPassiveThreadInspectMethod(request.method)
    )
      return undefined;
    const { params } = request;
    if (
      threadId &&
      request.method === "turn/interrupt" &&
      params &&
      typeof params === "object" &&
      "turnId" in params &&
      typeof params.turnId === "string" &&
      this.#hasInterruptibleSteer(threadId, params.turnId)
    )
      return undefined;
    return threadId;
  }

  #hasInterruptibleSteer(threadId: string, turnId: string): boolean {
    const entries = this.#interruptibleSteers.get(threadId);
    if (!entries) return false;
    for (const entry of entries) {
      if (entry.turnId === turnId) return true;
    }
    return false;
  }

  #trackSteer(
    map: Map<string, Set<{ turnId: string }>>,
    threadId: string,
    entry: { turnId: string },
  ): () => void {
    let entries = map.get(threadId);
    if (!entries) {
      entries = new Set();
      map.set(threadId, entries);
    }
    entries.add(entry);
    return () => {
      const current = map.get(threadId);
      if (!current) return;
      current.delete(entry);
      if (current.size === 0) map.delete(threadId);
    };
  }

  async directSteer<T>(threadId: string, turnId: string, operation: () => Promise<T>): Promise<T> {
    const entry = { turnId };
    const release = this.#trackSteer(this.#interruptibleSteers, threadId, entry);
    try {
      return await this.run(threadId, operation);
    } finally {
      release();
    }
  }

  async groupSteer<T>(threadId: string, turnId: string, operation: () => Promise<T>): Promise<T> {
    // Resolve routing when the interrupt arrives, even if earlier Thread work is still running.
    const queued = { turnId };
    const releaseQueued = this.#trackSteer(this.#interruptibleSteers, threadId, queued);
    try {
      return await this.run(threadId, async () => {
        const releaseActive = this.#trackSteer(this.#activeGroupSteers, threadId, queued);
        try {
          return await operation();
        } finally {
          releaseActive();
        }
      });
    } finally {
      releaseQueued();
    }
  }

  run<T>(threadId: string | undefined, operation: () => Promise<T>): Promise<T> {
    const previous = threadId === undefined ? undefined : this.#threads.get(threadId);
    const task = (previous ?? Promise.resolve()).then(operation);
    // A failed request must not poison the Thread's queue. The caller still receives its error.
    const settled = task.then(
      () => undefined,
      () => undefined,
    );
    this.#pending.add(settled);
    if (threadId !== undefined) this.#threads.set(threadId, settled);
    void settled.then(() => {
      this.#pending.delete(settled);
      if (threadId !== undefined && this.#threads.get(threadId) === settled) {
        this.#threads.delete(threadId);
      }
    });
    return task;
  }

  /** Call after admission stops, before taking the Session snapshot for shutdown. */
  async drain(): Promise<void> {
    await Promise.all(this.#pending);
  }
}
