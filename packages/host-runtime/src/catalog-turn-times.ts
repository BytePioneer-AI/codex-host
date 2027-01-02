import type { JsonValue } from "@codexhost/protocol-core";
import type { ConsoleHostReply } from "./app-server-host.js";
import { object } from "./shared-thread-peer.js";

// Only a bounded Thread id and two Unix timestamps are retained per entry.
const MAX_THREADS = 2_048;
const MAX_ID_LENGTH = 1_024;
const MAX_DATE_SECONDS = 8.64e12;

type TurnTimes = {
  codexhostLastStartedAt?: number;
  codexhostLastCompletedAt?: number;
};

function seconds(value: unknown): number | undefined {
  return typeof value === "number" && value >= 0 && value <= MAX_DATE_SECONDS ? value : undefined;
}

/** Per-Host evidence for metadata-only reads. Never infer a Turn time from delivery or writes. */
export class CatalogTurnTimes {
  readonly #times = new Map<string, TurnTimes>();

  observe(value: JsonValue): void {
    if (!object(value)) return;
    const method = value.method;
    if (method !== "turn/started" && method !== "turn/completed" && method !== "thread/deleted")
      return;
    if (!object(value.params)) return;
    const { thread, turn } = value.params;
    const threadId =
      value.params.threadId ??
      (object(thread) ? thread.id : undefined) ??
      (object(turn) ? turn.threadId : undefined);
    if (typeof threadId !== "string" || !threadId || threadId.length > MAX_ID_LENGTH) return;
    if (method === "thread/deleted") {
      this.forget(threadId);
      return;
    }
    if (!object(turn) || typeof turn.id !== "string" || !turn.id) return;
    const start = seconds(turn.startedAt);
    let end: number | undefined;
    if (method === "turn/completed") {
      const { status } = turn;
      if (
        (status !== "completed" && status !== "failed" && status !== "interrupted") ||
        (object(turn.codexhostTurnOutcome) && turn.codexhostTurnOutcome.status === "unknown")
      )
        return;
      end = seconds(turn.completedAt);
      if (start !== undefined && end !== undefined && end < start) return;
    }
    if (start === undefined && end === undefined) return;
    const times: TurnTimes = this.#times.get(threadId) ?? {};
    if (start !== undefined && start > (times.codexhostLastStartedAt ?? -1))
      times.codexhostLastStartedAt = start;
    if (end !== undefined && end > (times.codexhostLastCompletedAt ?? -1))
      times.codexhostLastCompletedAt = end;
    this.#times.delete(threadId);
    this.#times.set(threadId, times);
    if (this.#times.size > MAX_THREADS) {
      const oldest = this.#times.keys().next().value;
      if (oldest !== undefined) this.#times.delete(oldest);
    }
  }

  forget(threadId: string): void {
    this.#times.delete(threadId);
  }

  get(threadId: string): Readonly<TurnTimes> | undefined {
    return this.#times.get(threadId);
  }

  projectRead(reply: ConsoleHostReply): ConsoleHostReply {
    if (!("result" in reply) || !object(reply.result)) return reply;
    const thread = reply.result.thread;
    if (!object(thread) || typeof thread.id !== "string") return reply;
    const times = this.get(thread.id);
    return times ? { result: { ...reply.result, thread: { ...thread, ...times } } } : reply;
  }
}
