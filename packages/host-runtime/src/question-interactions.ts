import { randomUUID } from "node:crypto";
import type { JsonObject, JsonValue, RoutedHarnessId } from "@codexhost/protocol-core";

import { DelegationControlError } from "./delegation-types.js";
import type { PendingClientInteraction } from "./client-channel-host.js";
import type {
  DelegationPendingQuestion,
  ThreadAnswerInput,
  ThreadAnswerResult,
} from "./delegation-types.js";

interface QuestionRequest {
  requestId: string | number;
  threadId: string;
  turnId: string;
  harnessId: RoutedHarnessId;
  /** Native question data; its protocol owner interprets and validates replies. */
  request: JsonObject;
  nativeInteractionId?: string;
  client?: PendingClientInteraction;
  expiresAt?: string;
  respond(reply: JsonObject): Promise<void>;
  retire?(): void;
}

interface PendingQuestion extends QuestionRequest {
  interactionId: string;
  timer?: NodeJS.Timeout;
}

/** One pending request shared by Desktop and delegation; reply semantics stay with its owner. */
export class QuestionInteractions {
  readonly #pending = new Map<string | number, PendingQuestion>();
  readonly #identityPrefix = randomUUID();
  #nextIdentity = 0;

  constructor(
    readonly effects: {
      run<T>(threadId: string, operation: () => Promise<T>): Promise<T>;
      resolved(threadId: string, requestId: string | number): Promise<void>;
      diagnose(error: unknown): void;
    },
  ) {}

  register(request: QuestionRequest): void {
    if (this.#pending.has(request.requestId)) return;
    const pending: PendingQuestion = {
      ...request,
      interactionId: `${this.#identityPrefix}:${++this.#nextIdentity}`,
    };
    this.#pending.set(request.requestId, pending);
    const deadline = Date.parse(request.expiresAt ?? "");
    if (Number.isFinite(deadline)) {
      pending.timer = setTimeout(
        () => void this.#expire(pending),
        Math.max(0, deadline - Date.now()),
      );
    }
  }

  read(threadId: string): DelegationPendingQuestion[] {
    return [...this.#pending.values()]
      .filter((request) => request.threadId === threadId)
      .map(({ interactionId, turnId, expiresAt, request }) => ({
        interactionId,
        kind: "requestUserInput",
        turnId,
        ...(expiresAt ? { expiresAt } : {}),
        request,
      }));
  }

  clientQuestions(): ReadonlyMap<number, PendingClientInteraction> {
    return new Map(
      [...this.#pending.values()].flatMap((request) =>
        request.client && typeof request.requestId === "number"
          ? [[request.requestId, request.client] as const]
          : [],
      ),
    );
  }

  nativeQuestionRequests(threadId: string): readonly {
    readonly requestId: string | number;
    readonly threadId: string;
    readonly turnId: string;
    readonly request: JsonObject;
  }[] {
    return [...this.#pending.values()]
      .filter((request) => !request.client && request.threadId === threadId)
      .map(({ requestId, threadId: id, turnId, request }) => ({
        requestId,
        threadId: id,
        turnId,
        request,
      }));
  }

  hasPending(requestId: string | number, threadId: string): boolean {
    const pending = this.#pending.get(requestId);
    return pending !== undefined && pending.threadId === threadId;
  }

  async answer(input: ThreadAnswerInput): Promise<ThreadAnswerResult> {
    if (typeof input.threadId !== "string" || !input.threadId.trim()) {
      throw new DelegationControlError("INVALID_ARGUMENT", "Thread identifier is required");
    }
    if (typeof input.interactionId !== "string" || !input.interactionId.trim()) {
      throw new DelegationControlError("INVALID_ARGUMENT", "Interaction identifier is required");
    }
    const request = [...this.#pending.values()].find(
      ({ interactionId }) => interactionId === input.interactionId,
    );
    if (!request) throw this.#notPending();
    if (request.threadId !== input.threadId) {
      throw new DelegationControlError("INVALID_ARGUMENT", "Question belongs to another Thread");
    }
    if (input.result === undefined) {
      throw new DelegationControlError("INVALID_ARGUMENT", "Question reply result is required");
    }
    await this.effects.run(request.threadId, () =>
      this.#send(request, { result: input.result }, true),
    );
    return {
      threadId: request.threadId,
      turnId: request.turnId,
      interactionId: request.interactionId,
      harnessId: request.harnessId,
      status: "running",
      next: {
        read: `codexhost thread read ${request.threadId}`,
        wait: `codexhost thread wait ${request.threadId} --timeout-ms 30000`,
      },
    };
  }

  /** Clients sharing Threads must also dismiss the request answered by another client. */
  async handleDesktopResponse(
    value: JsonValue,
    sharedClients: boolean,
    options?: { readonly rethrow?: boolean },
  ): Promise<boolean> {
    if (!value || typeof value !== "object" || Array.isArray(value) || "method" in value)
      return false;
    if (typeof value.id !== "string" && typeof value.id !== "number") return false;
    const request = this.#pending.get(value.id);
    if (!request) return false;
    try {
      await this.effects.run(request.threadId, () => this.#send(request, value, sharedClients));
    } catch (error) {
      this.effects.diagnose(error);
      if (options?.rethrow) throw error;
    }
    return true;
  }

  async closeWhere(matches: (request: QuestionRequest) => boolean): Promise<void> {
    await Promise.all(
      [...this.#pending.values()].filter(matches).map((request) => this.close(request.requestId)),
    );
  }

  async close(requestId: string | number, notify = true): Promise<void> {
    const request = this.#pending.get(requestId);
    if (!request) return;
    this.#pending.delete(requestId);
    if (request.timer) clearTimeout(request.timer);
    await this.#retire(request, notify);
  }

  #take(request: PendingQuestion): void {
    if (this.#pending.get(request.requestId) !== request) throw this.#notPending();
    this.#pending.delete(request.requestId);
    if (request.timer) clearTimeout(request.timer);
  }

  async #retire(request: PendingQuestion, notify: boolean): Promise<void> {
    request.retire?.();
    if (notify)
      await this.effects.resolved(request.threadId, request.requestId).catch(this.effects.diagnose);
  }

  async #send(request: PendingQuestion, reply: JsonObject, notify: boolean): Promise<void> {
    if (Date.parse(request.expiresAt ?? "") <= Date.now()) {
      await this.#expire(request);
      throw this.#notPending();
    }
    // Claim before calling the existing reply handler; failures cannot invite a duplicate send.
    this.#take(request);
    try {
      await request.respond(reply);
    } finally {
      await this.#retire(request, notify);
    }
  }

  async #expire(request: PendingQuestion): Promise<void> {
    if (this.#pending.get(request.requestId) !== request) return;
    this.#take(request);
    // Keep the existing Desktop expiry order: dismiss first, then cancel at the source.
    await this.effects.resolved(request.threadId, request.requestId).catch(this.effects.diagnose);
    try {
      await this.effects.run(request.threadId, () => request.respond({ result: { answers: {} } }));
    } catch (error) {
      this.effects.diagnose(error);
    } finally {
      request.retire?.();
    }
  }

  #notPending(): DelegationControlError {
    return new DelegationControlError(
      "QUESTION_NOT_PENDING",
      "Question is no longer pending or is being answered",
    );
  }
}
