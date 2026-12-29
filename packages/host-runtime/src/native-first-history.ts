/** Bounded re-reads for a just-created official Codex Thread whose first-turn history is not readable yet. */
import type { JsonObject } from "@codexhost/protocol-core";

export type NativeFirstHistoryMode = "new" | "turnSeen";

/** One deadline shared by the native reads of a single snapshot (monotonic clock). */
export const FIRST_HISTORY_DEADLINE_MS = 10_000;
const FIRST_HISTORY_BACKOFF_STEPS_MS = [50, 100, 200, 400] as const;
const FIRST_HISTORY_MAX_BACKOFF_MS = 500;
export const FIRST_HISTORY_NOT_READY_MESSAGE = "First-turn history is not ready yet";
const NOT_MATERIALIZED_ERROR = (threadId: string) =>
  `thread ${threadId} is not materialized yet; thread/turns/list is unavailable before first user message`;
/** Official app-server's refusal while a Thread has no persisted Turn history (yet). */
export const EPHEMERAL_TURNS_UNSUPPORTED_ERROR =
  "ephemeral threads do not support thread/turns/list";

/** Initial-page `-32600` replies that mean "no readable history yet", not a failed read. */
export function isUnmaterializedTurnsError(
  threadId: string,
  error: { code: number; message: string },
  options?: { readonly allowEphemeral?: boolean },
): boolean {
  if (error.code !== -32600) return false;
  return (
    error.message === NOT_MATERIALIZED_ERROR(threadId) ||
    (options?.allowEphemeral === true && error.message === EPHEMERAL_TURNS_UNSUPPORTED_ERROR)
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export class NativeFirstHistoryRead {
  #deadlineAt: number | undefined;

  constructor(readonly mode: NativeFirstHistoryMode) {}

  /** The first retry starts the shared deadline; later calls keep it. */
  #remainingMs(): number {
    this.#deadlineAt ??= performance.now() + FIRST_HISTORY_DEADLINE_MS;
    return this.#deadlineAt - performance.now();
  }

  /** Waits out the next progressive backoff step; false when the deadline cannot cover it. */
  async wait(attempt: number): Promise<boolean> {
    const ms = FIRST_HISTORY_BACKOFF_STEPS_MS[attempt] ?? FIRST_HISTORY_MAX_BACKOFF_MS;
    if (this.#remainingMs() <= ms) return false;
    await sleep(ms);
    return true;
  }

  /** Runs one native read inside the deadline; undefined when it expires first, and the late reply is ignored. */
  async within<T>(work: Promise<T>): Promise<{ value: T } | undefined> {
    const remaining = this.#remainingMs();
    if (remaining <= 0) return undefined;
    work.catch(() => {});
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        work.then((value) => ({ value })),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), remaining);
        }),
      ]);
    } finally {
      clearTimeout(timer);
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
  return (
    mode === "turnSeen" &&
    isUnmaterializedTurnsError(threadId, reply.error, { allowEphemeral: true })
  );
}
