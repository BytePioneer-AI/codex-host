import {
  HARNESS_BROKER_MAX_PENDING_REQUESTS,
  isAccountRead,
  type HarnessBrokerMethod,
} from "./protocol.js";
import { sessionExecuteParamsSchema } from "./validation.js";

type Order =
  | "auth"
  | "turn.cancel"
  | "interaction.respond"
  | "account"
  | "serial"
  | { sessionId: string; confirmation: boolean };

export function brokerRequestOrder(method: HarnessBrokerMethod, params: unknown): Order {
  if (method === "adapter.auth.handle" || method === "adapter.auth.preflightMutation")
    return "auth";
  if (isAccountRead(method)) return "account";
  if (method === "session.execute") {
    const parsed = sessionExecuteParamsSchema.safeParse(params);
    if (!parsed.success) return "serial";
    const { command, sessionId } = parsed.data;
    if (command.type === "turn.cancel" || command.type === "interaction.respond")
      return command.type;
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
  #accountTail: Promise<void> = Promise.resolve();
  readonly #receipts = new Map<string, Promise<void>>();

  readonly #active = { "turn.cancel": 0, "interaction.respond": 0 };

  clientLimit(order: Order): number {
    if (!this.#receipts.size && !(typeof order === "object" && order.confirmation))
      return HARNESS_BROKER_MAX_PENDING_REQUESTS;
    // Keep one slot per missing control kind. A pending answer must not consume
    // the cancellation slot, or vice versa. The wire cap remains unchanged.
    const reserveCancel = order !== "turn.cancel" && !this.#active["turn.cancel"];
    const reserveAnswer = order !== "interaction.respond" && !this.#active["interaction.respond"];
    return HARNESS_BROKER_MAX_PENDING_REQUESTS - Number(reserveCancel) - Number(reserveAnswer);
  }

  async run<T>(order: Order, work: () => Promise<T>): Promise<T> {
    if (order === "auth") return work();
    if (order === "turn.cancel" || order === "interaction.respond") {
      this.#active[order]++;
      try {
        return await work();
      } finally {
        this.#active[order]--;
      }
    }
    if (order === "account") {
      const previous = this.#accountTail;
      const next = Promise.withResolvers<void>();
      this.#accountTail = next.promise;
      try {
        await previous;
        return await work();
      } finally {
        next.resolve();
      }
    }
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
