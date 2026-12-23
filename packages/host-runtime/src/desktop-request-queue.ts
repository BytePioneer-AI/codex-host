import { EXTERNAL_SIDE_CHAT_DELETE_METHOD } from "@codexhost/shared-contracts";

/** Client requests sharing the Desktop Thread's write order. */
export const serializedThreadMethods = new Set([
  "thread/delete",
  EXTERNAL_SIDE_CHAT_DELETE_METHOD,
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
