import { HARNESS_BROKER_MAX_PENDING_REQUESTS, type HarnessBrokerMethod } from "./protocol.js";
import { sessionExecuteParamsSchema } from "./validation.js";

type Order = "urgent" | "serial" | { sessionId: string; confirmation: boolean };

export function brokerRequestOrder(method: HarnessBrokerMethod, params: unknown): Order {
  if (method === "adapter.auth.handle" || method === "adapter.auth.preflightMutation")
    return "urgent";
  if (method === "session.execute") {
    const parsed = sessionExecuteParamsSchema.safeParse(params);
    if (!parsed.success) return "serial";
    const { command, sessionId } = parsed.data;
    if (command.type === "turn.cancel" || command.type === "interaction.respond") return "urgent";
    return {
      sessionId,
      confirmation: command.type === "turn.steer" && command.requireConfirmation === true,
    };
  }
  if (
    method.startsWith("session.") &&
    params &&
    typeof params === "object" &&
    "sessionId" in params &&
    typeof params.sessionId === "string"
  ) {
    return { sessionId: params.sessionId, confirmation: false };
  }
  return "serial";
}

/** Both ends of a connection serialize ordinary RPCs. A native receipt and the requests
 * behind it wait on their own Session so unrelated Sessions can keep making progress. */
export class BrokerRequestQueue {
  #tail: Promise<void> = Promise.resolve();
  readonly #receipts = new Map<string, Promise<void>>();

  clientLimit(order: Order): number {
    // Leave room for Stop or an interaction answer even if reads pile up behind a receipt.
    const reserve =
      order !== "urgent" &&
      (this.#receipts.size > 0 || (typeof order === "object" && order.confirmation));
    return HARNESS_BROKER_MAX_PENDING_REQUESTS - (reserve ? 1 : 0);
  }

  async run<T>(order: Order, work: () => Promise<T>): Promise<T> {
    if (order === "urgent") return work();
    const sessionId =
      order !== "serial" && (order.confirmation || this.#receipts.has(order.sessionId))
        ? order.sessionId
        : undefined;
    const previous = (sessionId && this.#receipts.get(sessionId)) || this.#tail;
    const next = Promise.withResolvers<void>();
    if (sessionId) this.#receipts.set(sessionId, next.promise);
    else this.#tail = next.promise;
    try {
      await previous;
      return await work();
    } finally {
      if (sessionId && this.#receipts.get(sessionId) === next.promise)
        this.#receipts.delete(sessionId);
      next.resolve();
    }
  }
}
