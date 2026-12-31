import { isDeepStrictEqual } from "node:util";

import type {
  HarnessResult,
  TurnCancelAccepted,
  TurnSteerAccepted,
  TurnSteerCommand,
} from "@codexhost/harness-adapter";
import type { HostTurnId } from "@codexhost/shared-contracts";

import { closedError, invalidState, remoteFailure } from "./session-errors.js";
import type { ModernRemoteFailure } from "./wire.js";

export const MODERN_STEER_CONFIRMATION_TIMEOUT_MS = 15_000;

type SteerWaitOutcome =
  { readonly kind: "confirmed" } | { readonly kind: "unknown"; readonly message: string };

interface PendingSteer {
  readonly requestId: string;
  readonly turnId: HostTurnId;
  readonly nativeTurn: number;
  readonly expectedTexts: readonly string[];
  readonly abort: AbortController;
  admissionObserved: boolean;
  confirmed: boolean;
  settled: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
  readonly resolve: (outcome: SteerWaitOutcome) => void;
  readonly promise: Promise<SteerWaitOutcome>;
}

export interface SteerActiveTurnState {
  readonly turnId: HostTurnId;
  readonly nativeTurn: number;
  readonly terminal: boolean;
  readonly cancelAcknowledged: boolean;
  readonly cancelPromise?: Promise<HarnessResult<TurnCancelAccepted>>;
  readonly interactions: ReadonlySet<unknown>;
  readonly compaction?: unknown;
}

export interface SteerSessionContext {
  readonly sessionId: string;
  readonly randomUUID: () => string;
  readonly callPrompt: (
    request: {
      readonly requestId: string;
      readonly sessionId: string;
      readonly mode: "steer";
      readonly content: readonly { readonly type: "text"; readonly text: string }[];
    },
    signal: AbortSignal,
  ) => Promise<
    | { readonly ok: true; readonly value: unknown }
    | { readonly ok: false; readonly error: ModernRemoteFailure }
  >;
  readonly callAbortable: <T>(promise: Promise<T>, signal: AbortSignal) => Promise<T>;
  readonly acceptedValue: (value: unknown) => boolean;
  readonly operationControllers: Set<AbortController>;
  readonly isClosedOrClosing: () => boolean;
  readonly isFaulted: () => boolean;
  readonly getActiveTurn: () => SteerActiveTurnState | undefined;
  readonly isBufferCompacting: () => boolean;
  readonly hasActiveCommand: () => boolean;
  readonly isRequestIdUsed: (requestId: string) => boolean;
  readonly markRequestIdBound: (requestId: string) => void;
}

/** Coordinates active-Turn native steer submission, confirmation waiting, and lifecycle settlement. */
export class ModernSteerCoordinator {
  readonly #timeoutMs: number;
  readonly #context: SteerSessionContext;
  readonly #pendingByRequestId = new Map<string, PendingSteer>();

  constructor(timeoutMs: number, context: SteerSessionContext) {
    this.#timeoutMs = timeoutMs;
    this.#context = context;
  }

  get size(): number {
    return this.#pendingByRequestId.size;
  }

  has(requestId: string): boolean {
    return this.#pendingByRequestId.has(requestId);
  }

  canSteer(turnId?: HostTurnId): boolean {
    if (this.#context.isClosedOrClosing() || this.#context.isFaulted()) return false;
    const active = this.#context.getActiveTurn();
    if (!active || active.terminal) return false;
    if (turnId !== undefined && active.turnId !== turnId) return false;
    if (active.cancelAcknowledged || active.cancelPromise) return false;
    if (active.interactions.size > 0) return false;
    if (active.compaction || this.#context.isBufferCompacting()) return false;
    if (this.#context.hasActiveCommand()) return false;
    return true;
  }

  async execute(command: TurnSteerCommand): Promise<HarnessResult<TurnSteerAccepted>> {
    if (this.#context.isClosedOrClosing()) return { ok: false, error: closedError() };
    if (command.imagePaths?.length) {
      return {
        ok: false,
        error: invalidState("DeepSeek Harness native steer does not support image attachments"),
      };
    }
    if (
      !Array.isArray(command.input) ||
      command.input.length === 0 ||
      command.input.some((part) => part.type !== "text" || typeof part.text !== "string") ||
      !command.input.some(({ text }) => text.trim().length > 0)
    ) {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "DeepSeek Harness steer input must contain text",
          retryable: false,
        },
      };
    }
    const active = this.#context.getActiveTurn();
    if (!active || active.terminal || active.turnId !== command.turnId) {
      return {
        ok: false,
        error: invalidState("DeepSeek Harness steer target is not the active Turn"),
      };
    }
    if (active.cancelAcknowledged || active.cancelPromise) {
      return {
        ok: false,
        error: invalidState("DeepSeek Harness steer target is being cancelled"),
      };
    }
    if (active.interactions.size > 0) {
      return {
        ok: false,
        error: invalidState("DeepSeek Harness steer target has pending interactions"),
      };
    }
    if (active.compaction || this.#context.isBufferCompacting()) {
      return {
        ok: false,
        error: invalidState("DeepSeek Harness steer target is compacting"),
      };
    }
    if (this.#context.hasActiveCommand()) {
      return {
        ok: false,
        error: invalidState("DeepSeek Harness has an active command"),
      };
    }

    const requestId = this.#context.randomUUID();
    if (
      !requestId ||
      this.#pendingByRequestId.has(requestId) ||
      this.#context.isRequestIdUsed(requestId)
    ) {
      return {
        ok: false,
        error: {
          code: "internalError",
          message: "DeepSeek Harness request identity generation failed",
          retryable: false,
        },
      };
    }

    let resolve!: (outcome: SteerWaitOutcome) => void;
    const promise = new Promise<SteerWaitOutcome>((settle) => {
      resolve = settle;
    });
    const abort = new AbortController();
    const pendingSteer: PendingSteer = {
      requestId,
      turnId: active.turnId,
      nativeTurn: active.nativeTurn,
      expectedTexts: command.input.map(({ text }) => text),
      abort,
      admissionObserved: false,
      confirmed: false,
      settled: false,
      timer: undefined,
      resolve,
      promise,
    };
    this.#pendingByRequestId.set(requestId, pendingSteer);
    this.#context.operationControllers.add(abort);
    try {
      const rpcPromise = this.#context.callPrompt(
        {
          requestId,
          sessionId: this.#context.sessionId,
          mode: "steer",
          content: command.input.map(({ text }) => ({ type: "text", text })),
        },
        abort.signal,
      );
      void rpcPromise.catch(() => undefined);
      const response = await this.#context.callAbortable(rpcPromise, abort.signal);
      if (!response.ok) {
        if (pendingSteer.confirmed) {
          return { ok: true, value: { accepted: true } };
        }
        if (pendingSteer.admissionObserved) {
          this.#settle(pendingSteer, {
            kind: "unknown",
            message: "DeepSeek Harness session/prompt steer rejected after admission was observed",
          });
          throw new Error(
            "DeepSeek Harness session/prompt steer rejected after admission was observed",
          );
        }
        this.#settle(pendingSteer, {
          kind: "unknown",
          message: "DeepSeek Harness session/prompt steer was rejected",
        });
        return { ok: false, error: remoteFailure("session/prompt", response.error) };
      }
      if (!this.#context.acceptedValue(response.value)) {
        if (pendingSteer.confirmed) {
          return { ok: true, value: { accepted: true } };
        }
        const message = "DeepSeek Harness session/prompt steer returned an invalid receipt";
        this.#settle(pendingSteer, { kind: "unknown", message });
        throw new Error(message);
      }
      pendingSteer.admissionObserved = true;
    } catch (error) {
      if (pendingSteer.confirmed) {
        return { ok: true, value: { accepted: true } };
      }
      if (pendingSteer.settled) {
        const outcome = await pendingSteer.promise;
        if (outcome.kind === "confirmed") {
          return { ok: true, value: { accepted: true } };
        }
        throw new Error(outcome.message);
      }
      if (!this.#isTurnActiveForConfirmation(active)) {
        const message = active.cancelAcknowledged
          ? "DeepSeek Harness Turn was cancelled before steer confirmation arrived"
          : error instanceof Error
            ? error.message
            : "DeepSeek Harness steer outcome remained unknown";
        this.#settle(pendingSteer, { kind: "unknown", message });
        throw new Error(message);
      }
      // If inbox admission was already observed, wait for the active Turn's step boundary
      // instead of timing out early; otherwise keep a bounded fallback window so an
      // unadmitted transport failure cannot hang indefinitely.
      const outcome = await this.#awaitConfirmation(pendingSteer, !pendingSteer.admissionObserved);
      if (outcome.kind === "confirmed") {
        return { ok: true, value: { accepted: true } };
      }
      throw new Error(outcome.message);
    } finally {
      this.#context.operationControllers.delete(abort);
    }

    // RPC ack confirms gateway admission; keep waiting for a matching durable user/message
    // in the same nativeTurn without a short fixed timeout while the target Turn stays active.
    if (pendingSteer.confirmed) {
      return { ok: true, value: { accepted: true } };
    }
    if (pendingSteer.settled) {
      const outcome = await pendingSteer.promise;
      if (outcome.kind === "confirmed") {
        return { ok: true, value: { accepted: true } };
      }
      throw new Error(outcome.message);
    }
    if (!this.#isTurnActiveForConfirmation(active)) {
      const message = active.cancelAcknowledged
        ? "DeepSeek Harness Turn was cancelled before steer confirmation arrived"
        : "DeepSeek Harness Turn ended before steer confirmation arrived";
      this.#settle(pendingSteer, { kind: "unknown", message });
      throw new Error(message);
    }
    const outcome = await this.#awaitConfirmation(pendingSteer, false);
    if (outcome.kind === "confirmed") {
      return { ok: true, value: { accepted: true } };
    }
    throw new Error(outcome.message);
  }

  /** Returns true when `rpcId` belonged to a pending steer request. */
  observeUserMessage(
    rpcId: string,
    bufferNativeTurn: number,
    bufferCompacting: boolean,
    active: SteerActiveTurnState | undefined,
    observedTexts: readonly string[],
  ): boolean {
    const pendingSteer = this.#pendingByRequestId.get(rpcId);
    if (!pendingSteer) return false;
    if (
      bufferNativeTurn === pendingSteer.nativeTurn &&
      active !== undefined &&
      active.turnId === pendingSteer.turnId &&
      !active.terminal &&
      !active.cancelAcknowledged &&
      !active.cancelPromise &&
      !bufferCompacting &&
      !active.compaction &&
      isDeepStrictEqual(observedTexts, pendingSteer.expectedTexts)
    ) {
      pendingSteer.admissionObserved = true;
      pendingSteer.confirmed = true;
      this.#context.markRequestIdBound(rpcId);
      this.#settle(pendingSteer, { kind: "confirmed" });
    } else {
      this.#settle(pendingSteer, {
        kind: "unknown",
        message: "DeepSeek Harness steer echo did not satisfy active-Turn confirmation invariants",
      });
    }
    return true;
  }

  /** Returns true when `rpcId` belonged to a pending steer request. */
  observeInboxAdmission(rpcId: string): boolean {
    const pendingSteer = this.#pendingByRequestId.get(rpcId);
    if (!pendingSteer) return false;
    pendingSteer.admissionObserved = true;
    if (!pendingSteer.settled && pendingSteer.timer !== undefined) {
      const active = this.#context.getActiveTurn();
      if (
        active !== undefined &&
        active.turnId === pendingSteer.turnId &&
        this.#isTurnActiveForConfirmation(active)
      ) {
        clearTimeout(pendingSteer.timer);
        pendingSteer.timer = undefined;
      }
    }
    return true;
  }

  settleForTurn(nativeTurn: number, message: string): void {
    for (const pendingSteer of [...this.#pendingByRequestId.values()]) {
      if (pendingSteer.nativeTurn === nativeTurn) {
        this.#settle(pendingSteer, { kind: "unknown", message });
      }
    }
  }

  settleAll(message: string): void {
    for (const pendingSteer of [...this.#pendingByRequestId.values()]) {
      this.#settle(pendingSteer, { kind: "unknown", message });
    }
  }

  #isTurnActiveForConfirmation(active: SteerActiveTurnState): boolean {
    return (
      !this.#context.isClosedOrClosing() &&
      !this.#context.isFaulted() &&
      this.#context.getActiveTurn() === active &&
      !active.terminal &&
      !active.cancelAcknowledged
    );
  }

  #awaitConfirmation(pendingSteer: PendingSteer, bounded: boolean): Promise<SteerWaitOutcome> {
    if (bounded && !pendingSteer.settled && pendingSteer.timer === undefined) {
      const timer = setTimeout(() => {
        if (pendingSteer.timer !== timer) return;
        this.#settle(pendingSteer, {
          kind: "unknown",
          message:
            "DeepSeek Harness steer outcome was not confirmed in the active Turn before timeout",
        });
      }, this.#timeoutMs);
      pendingSteer.timer = timer;
    }
    return pendingSteer.promise;
  }

  #settle(pendingSteer: PendingSteer, outcome: SteerWaitOutcome): void {
    if (pendingSteer.settled) return;
    pendingSteer.settled = true;
    if (pendingSteer.timer !== undefined) {
      clearTimeout(pendingSteer.timer);
      pendingSteer.timer = undefined;
    }
    if (this.#pendingByRequestId.get(pendingSteer.requestId) === pendingSteer) {
      this.#pendingByRequestId.delete(pendingSteer.requestId);
    }
    pendingSteer.resolve(outcome);
    if (!pendingSteer.abort.signal.aborted) {
      pendingSteer.abort.abort();
    }
  }
}
