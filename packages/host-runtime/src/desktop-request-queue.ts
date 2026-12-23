import type { JsonRpcRequest } from "@codexhost/protocol-core";

/** Orders request routing within a Thread, without serializing unrelated requests or active Turns. */
export class DesktopRequestQueue {
  readonly #threads = new Map<string, Promise<void>>();
  readonly #pending = new Set<Promise<void>>();
  readonly #groupSteers = new Map<string, string>();

  /** An interrupt for the exact Turn must reach the Adapter while it is still
   * confirming an input. Other Desktop mutations retain their usual order. */
  routingKey(request: JsonRpcRequest, threadId: string | undefined): string | undefined {
    if (request.method === "codexhost/thread/usage/inspect") return undefined;
    const { params } = request;
    if (
      threadId &&
      request.method === "turn/interrupt" &&
      params &&
      typeof params === "object" &&
      "turnId" in params &&
      typeof params.turnId === "string" &&
      this.#groupSteers.get(threadId) === params.turnId
    )
      return undefined;
    return threadId;
  }

  groupSteer<T>(threadId: string, turnId: string, operation: () => Promise<T>): Promise<T> {
    return this.run(threadId, async () => {
      this.#groupSteers.set(threadId, turnId);
      try {
        return await operation();
      } finally {
        this.#groupSteers.delete(threadId);
      }
    });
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
