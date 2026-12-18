/** Bounded re-reads for a just-created official Codex Thread whose first-turn history is not readable yet. */
import { setTimeout as delay } from "node:timers/promises";
import type { JsonObject } from "@codexhost/protocol-core";

export type NativeFirstHistoryMode = "new" | "turnSeen";

/** One deadline shared by the native reads of a single snapshot (trial value, monotonic clock). */
const FIRST_HISTORY_DEADLINE_MS = 2000;
export const FIRST_HISTORY_NOT_READY_MESSAGE = "First-turn history is not ready yet";
const NOT_MATERIALIZED_ERROR = (threadId: string) =>
  `thread ${threadId} is not materialized yet; thread/turns/list is unavailable before first user message`;

export class NativeFirstHistoryRead {
  #deadlineAt: number | undefined;

  constructor(readonly mode: NativeFirstHistoryMode) {}

  /** The first retry starts the shared deadline; later calls keep it. */
  #remainingMs(): number {
    this.#deadlineAt ??= performance.now() + FIRST_HISTORY_DEADLINE_MS;
    return this.#deadlineAt - performance.now();
  }

  /** Waits out one backoff step; false when the deadline cannot cover it. */
  async wait(ms: number): Promise<boolean> {
    if (this.#remainingMs() <= ms) return false;
    await delay(ms);
    return true;
  }

  /** Runs one native read inside the deadline; undefined when it expires first, and the late reply is ignored. */
  async within<T>(work: Promise<T>): Promise<{ value: T } | undefined> {
    const remaining = this.#remainingMs();
    if (remaining <= 0) return undefined;
    const timer = new AbortController();
    work.catch(() => {});
    try {
      return await Promise.race([
        work.then((value) => ({ value })),
        delay(remaining, undefined, { signal: timer.signal }).then(
          () => undefined,
          () => undefined,
        ),
      ]);
    } finally {
      timer.abort();
    }
  }
}

/** Initial turns page holding only an empty legal page (after a Turn is known) or one empty running Turn shell. */
function openingPageIsPending(result: unknown, mode: NativeFirstHistoryMode): boolean {
  const page = typeof result === "object" && result !== null ? (result as JsonObject) : undefined;
  const data = page?.data;
  if (!Array.isArray(data)) return false;
  if (data.length === 0) return mode === "turnSeen" && (page?.nextCursor ?? null) === null;
  const turn = data[0];
  if (data.length !== 1 || typeof turn !== "object" || turn === null) return false;
  const { status, items } = turn as JsonObject;
  return status === "inProgress" && Array.isArray(items) && items.length === 0;
}

/** Initial-page replies that only the first-turn scope retries, beyond the always-on empty-rollout retry. */
export function firstHistoryPending(
  mode: NativeFirstHistoryMode,
  threadId: string,
  reply: { result: unknown } | { error: { code: number; message: string } },
  isPaginationUnsupported: (message: string) => boolean,
): boolean {
  if ("result" in reply) return openingPageIsPending(reply.result, mode);
  const { code, message } = reply.error;
  if (code === -32601) return isPaginationUnsupported(message);
  return mode === "turnSeen" && code === -32600 && message === NOT_MATERIALIZED_ERROR(threadId);
}
