import { randomUUID } from "node:crypto";

import {
  hostItemIdSchema,
  restoreHarnessCommandMentions,
  THREAD_STEER_DELIVERY_PARAM,
  THREAD_STEER_STRICT_TARGET_PARAM,
  threadSteerDeliverySchema,
  type HarnessSessionCapabilities,
  type HostTurnId,
  type ThreadSteerDelivery,
} from "@codexhost/shared-contracts";
import type { JsonObject } from "@codexhost/protocol-core";
import type {
  HarnessErrorCode,
  HarnessResult,
  HarnessSession,
  HostTextInput,
  HostUserMessageItem,
  TurnCancelAccepted,
  TurnCancelCommand,
  TurnOutcome,
  TurnSteerAccepted,
  TurnSteerCommand,
} from "@codexhost/harness-adapter";

import { rewriteDelegationMentionText } from "./delegation-mention-rewrite.js";
import { isExternalCommandCandidate } from "./external-command-routing.js";
import { externalTurnInputText } from "./external-turn-input.js";
import type { TurnProjectionGate } from "./external-thread-runtime.js";

interface SteeringThread {
  id: string;
  running: boolean;
  activeTurnId: HostTurnId | null;
  admittingTurnId?: HostTurnId | null;
  ephemeralTurnIds?: ReadonlySet<HostTurnId>;
  persistenceError: Error | null;
  session: {
    readonly capabilities: Pick<HarnessSessionCapabilities, "steer" | "confirmedSteer">;
    readonly commands?: HarnessSession["commands"];
    readCapabilities?: HarnessSession["readCapabilities"];
    execute(command: TurnCancelCommand): Promise<HarnessResult<TurnCancelAccepted>>;
  };
}

/** A Thread whose Session can take native same-Turn input. */
export interface NativeSteeringThread {
  pendingSteerProjections: Set<Promise<void>>;
  steeredTurnIds: Set<HostTurnId>;
  ephemeralTurnIds?: ReadonlySet<HostTurnId>;
  session: {
    executeQueuedSteer?: HarnessSession["executeQueuedSteer"];
    execute(command: TurnSteerCommand): Promise<HarnessResult<TurnSteerAccepted>>;
  };
}

/** Ephemeral command Turns render via command cards, never as steerable conversation Turns. */
function isEphemeralActiveTurn(
  thread: Pick<SteeringThread, "activeTurnId" | "ephemeralTurnIds">,
): boolean {
  return thread.activeTurnId !== null && thread.ephemeralTurnIds?.has(thread.activeTurnId) === true;
}

/** A Harness command keeps the stop-then-start path, which resolves and runs commands. */
function isHarnessCommand(thread: SteeringThread, text: string): boolean {
  return (
    thread.session.commands !== undefined &&
    isExternalCommandCandidate(restoreHarnessCommandMentions(text))
  );
}

/**
 * The delivery a steer submitted now would use. Native delivery needs the Session to report it
 * can take input into the running Turn now; commands and every other case stop and restart.
 */
export function externalSteeringDelivery(
  thread: SteeringThread,
  text?: string,
): ThreadSteerDelivery | Promise<ThreadSteerDelivery> {
  if (isEphemeralActiveTurn(thread)) return "newTurn";
  if (text !== undefined && isHarnessCommand(thread, text)) return "newTurn";
  if (thread.session.readCapabilities) {
    return thread.session
      .readCapabilities()
      .then((capabilities) => (capabilities.steer === true ? "activeTurn" : "newTurn"));
  }
  return thread.session.capabilities.steer === true ? "activeTurn" : "newTurn";
}

/** Group delivery must not consume a wake on a submission-only receipt. */
export async function canConfirmGroupSteer(
  thread: SteeringThread,
  hasImages: boolean,
): Promise<boolean> {
  if (isEphemeralActiveTurn(thread)) return false;
  const capabilities = thread.session.readCapabilities
    ? await thread.session.readCapabilities({ requireConfirmation: true })
    : thread.session.capabilities;
  return (
    capabilities.steer === true &&
    (capabilities.confirmedSteer === "textAndImages" ||
      (!hasImages && capabilities.confirmedSteer === "text"))
  );
}

export class ExternalSteerError extends Error {
  constructor(
    readonly code: number,
    message: string,
    /** Set only where this operation proves the submitted input was not taken. */
    readonly notStarted = false,
    /** Harness rejection code when the Harness explicitly refused the request. */
    readonly harnessErrorCode?: HarnessErrorCode,
  ) {
    super(message);
  }
}

/** The Harness did not take native same-Turn input, so stopping and restarting is still safe. */
export class ExternalSteerNotTakenError extends ExternalSteerError {
  constructor(message: string) {
    super(-32074, message, true);
  }
}

/** The Harness may have taken the input; automatic replay could duplicate its effects. */
export class ExternalSteerOutcomeUnknownError extends ExternalSteerError {
  constructor(cause: unknown) {
    super(-32074, cause instanceof Error ? cause.message : "Native steering outcome is unknown");
    this.cause = cause;
  }
}

interface SteeringInput {
  expectedTurnId: string;
  strictTarget: boolean;
  clientUserMessageId?: string;
  text: string;
  /** The delivery a Renderer already presented; absent for clients without one. */
  delivery?: ThreadSteerDelivery;
}

function parseInput(params: JsonObject): SteeringInput {
  if (typeof params.expectedTurnId !== "string" || !params.expectedTurnId.trim()) {
    throw new ExternalSteerError(-32602, "External steering requires expectedTurnId");
  }
  let text: string;
  try {
    text = externalTurnInputText(params.input);
  } catch (error) {
    throw new ExternalSteerError(-32602, error instanceof Error ? error.message : String(error));
  }
  const clientUserMessageId = params.clientUserMessageId;
  if (
    clientUserMessageId != null &&
    (typeof clientUserMessageId !== "string" || !clientUserMessageId.trim())
  ) {
    throw new ExternalSteerError(-32602, "External steering message identity is invalid");
  }
  const delivery = params[THREAD_STEER_DELIVERY_PARAM];
  const parsedDelivery =
    delivery == null ? undefined : threadSteerDeliverySchema.safeParse(delivery);
  if (parsedDelivery && !parsedDelivery.success) {
    throw new ExternalSteerError(-32602, "External steering delivery is invalid");
  }
  return {
    expectedTurnId: params.expectedTurnId,
    strictTarget: params[THREAD_STEER_STRICT_TARGET_PARAM] === true,
    text,
    ...(typeof clientUserMessageId === "string" ? { clientUserMessageId } : {}),
    ...(parsedDelivery ? { delivery: parsedDelivery.data } : {}),
  };
}

export interface NativeSteerInput {
  turnId: HostTurnId;
  text: string;
  clientUserMessageId?: string;
  /** Room context is already packed. Do not rewrite it as a direct delegation request. */
  group?: { imagePaths?: readonly string[]; beforeSend?: () => void };
}

function awaitSteerWithShutdownSignal<T>(
  execution: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return execution;
  if (signal.aborted) {
    void execution.catch(() => undefined);
    return Promise.reject(new Error("Host is shutting down before steer confirmation arrived"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      void execution.catch(() => undefined);
      reject(new Error("Host is shutting down before steer confirmation arrived"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    execution.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Hands steered input to the Harness's native insertion primitive. Once the Harness takes it,
 * the Host shows it in that Turn: the Harness receives rewritten Delegation mentions, Desktop
 * shows what the user typed, as on the `turn/start` path. A Harness refusal means the input was
 * not taken and is reported as {@link ExternalSteerNotTakenError}.
 */
export async function insertNativeSteer(
  thread: NativeSteeringThread,
  input: NativeSteerInput,
  host: {
    rewriteMentions?: (text: string) => Promise<string>;
    beforeExecute?(): void;
    signal?: AbortSignal | undefined;
    project(
      turnId: HostTurnId,
      item: HostUserMessageItem,
      clientUserMessageId?: string,
    ): Promise<void>;
    diagnose(error: unknown): void;
  },
): Promise<void> {
  const restored = input.group ? input.text : restoreHarnessCommandMentions(input.text);
  const steered: HostTextInput[] = [
    {
      type: "text",
      text: host.rewriteMentions
        ? await host.rewriteMentions(restored)
        : rewriteDelegationMentionText(restored),
    },
  ];
  host.beforeExecute?.();
  if (thread.ephemeralTurnIds?.has(input.turnId)) {
    throw new ExternalSteerNotTakenError("External command Turn does not accept native steering");
  }
  if (host.signal?.aborted) {
    throw new ExternalSteerNotTakenError("Host is shutting down before steer submission");
  }
  const { session } = thread;
  let handedOff = false;
  const beforeSend = () => {
    if (host.signal?.aborted) {
      throw new ExternalSteerNotTakenError("Host is shutting down before steer submission");
    }
    input.group?.beforeSend?.();
    handedOff = true;
  };
  const displayed: HostTextInput[] = [{ type: "text", text: restored }];
  const projectionDone = Promise.withResolvers<undefined>();
  thread.pendingSteerProjections.add(projectionDone.promise);
  try {
    let result: HarnessResult<TurnSteerAccepted>;
    try {
      const command: TurnSteerCommand = {
        type: "turn.steer",
        turnId: input.turnId,
        input: steered,
        ...(input.group ? { requireConfirmation: true } : {}),
        ...(input.group?.imagePaths?.length ? { imagePaths: input.group.imagePaths } : {}),
      };
      if (input.group?.beforeSend && session.executeQueuedSteer) {
        result = await awaitSteerWithShutdownSignal(
          session.executeQueuedSteer(command, beforeSend),
          host.signal,
        );
      } else {
        beforeSend();
        result = await awaitSteerWithShutdownSignal(session.execute(command), host.signal);
      }
    } catch (error) {
      if (!handedOff)
        throw new ExternalSteerNotTakenError(
          error instanceof Error ? error.message : String(error),
        );
      throw new ExternalSteerOutcomeUnknownError(error);
    }
    if (!result.ok) throw new ExternalSteerNotTakenError(result.error.message);
    thread.steeredTurnIds.add(input.turnId);
    const item: HostUserMessageItem = {
      type: "userMessage",
      itemId: hostItemIdSchema.parse(randomUUID()),
      input: displayed,
    };
    try {
      await host.project(input.turnId, item, input.clientUserMessageId);
    } catch (error) {
      // Native delivery already succeeded. Reporting failure here would invite a duplicate retry.
      host.diagnose(error);
    }
  } finally {
    projectionDone.resolve(undefined);
    thread.pendingSteerProjections.delete(projectionDone.promise);
  }
}

export interface ExternalTurnAdmission {
  turnId: HostTurnId;
  gate: TurnProjectionGate;
}

/** `activeTurn`: native same-Turn input; `newTurn`: the previous Turn stopped and this one started. */
export type ExternalSteerStarted =
  | (ExternalTurnAdmission & { delivery: "activeTurn" })
  | (ReplacementTurnAdmission & { delivery: "newTurn" });

type ReplacementTurnAdmission = ExternalTurnAdmission & { turn: JsonObject };
type StartSteeredTurn = (
  text: string,
  assertActive: () => void,
) => Promise<ReplacementTurnAdmission>;
type InsertSteeredInput = (input: {
  turnId: HostTurnId;
  text: string;
  clientUserMessageId?: string;
}) => Promise<ExternalTurnAdmission>;

function steerFingerprint(params: JsonObject): string {
  return JSON.stringify([
    params.expectedTurnId,
    params[THREAD_STEER_STRICT_TARGET_PARAM] === true,
    params.input,
  ]);
}

interface PendingSteer {
  turnId: string;
  strictTarget: boolean;
  replacing: boolean;
  failed: boolean;
  beforeQueueAdvance: (() => void) | undefined;
  resolve(outcome: TurnOutcome): void;
  reject(error: Error): void;
}

/**
 * The Host's single steer operation. A Session declaring native steering takes the input into
 * its active Turn; otherwise the Host stops that Turn and starts the input as the next one.
 */
export class ExternalTurnSteering<Thread extends SteeringThread = SteeringThread> {
  readonly #pending = new Map<string, PendingSteer>();
  /** A user Stop applies to every pending steer for the same Turn. */
  readonly #interruptedTurns = new Set<string>();
  readonly #receipts = new Map<
    string,
    { fingerprint: string; settled: boolean; result: Promise<ExternalSteerStarted> }
  >();
  #closed = false;

  constructor(
    readonly timeoutMs = 20_000,
    private readonly admission?: {
      sharedHarnessDisabled(thread: Thread): Promise<boolean>;
      hasActiveAdapter(thread: Thread): boolean;
      isManualCompactionTurn?: (thread: Thread, turnId: HostTurnId) => boolean;
    },
  ) {}

  hasReceipt(threadId: string, clientUserMessageId: unknown): boolean {
    return (
      typeof clientUserMessageId === "string" &&
      this.#receipts.has(`${threadId}\u0000${clientUserMessageId}`)
    );
  }

  receipt(threadId: string, params: JsonObject): Promise<ExternalSteerStarted> | undefined {
    if (typeof params.clientUserMessageId !== "string") return undefined;
    const receipt = this.#receipts.get(`${threadId}\u0000${params.clientUserMessageId}`);
    if (receipt && receipt.fingerprint !== steerFingerprint(params)) {
      throw new ExternalSteerError(
        -32602,
        "External steering message identity was reused with different input",
      );
    }
    return receipt?.result;
  }

  hasPending(threadId?: string): boolean {
    return threadId === undefined ? this.#pending.size > 0 : this.#pending.has(threadId);
  }

  hasActiveReplacement(threadId: string): boolean {
    const pending = this.#pending.get(threadId);
    return pending !== undefined && pending.replacing && !pending.failed;
  }

  run(
    thread: Thread,
    params: JsonObject,
    start: StartSteeredTurn,
    insert: InsertSteeredInput,
    beforeQueueAdvance?: () => void,
    beforeDelivery?: () => Promise<void>,
  ): Promise<ExternalSteerStarted> {
    try {
      const input = parseInput(params);
      if (this.#closed)
        throw new ExternalSteerError(-32074, "External steering connection is closed");
      const key = input.clientUserMessageId
        ? `${thread.id}\u0000${input.clientUserMessageId}`
        : null;
      const previous = this.receipt(thread.id, params);
      if (previous) return previous;
      if (this.hasPending(thread.id))
        throw new ExternalSteerError(-32072, "External Thread is already changing direction", true);
      if (!thread.running || thread.activeTurnId !== input.expectedTurnId) {
        // Do not use Codex's mismatch wording: Desktop automatically retries it against another Turn.
        throw new ExternalSteerError(
          -32074,
          "External steering must reference the active Turn",
          true,
        );
      }
      if (this.admission?.isManualCompactionTurn?.(thread, thread.activeTurnId) === true) {
        throw new ExternalSteerError(
          -32074,
          "Cannot steer while context compaction is in progress",
          true,
        );
      }
      const result = this.#deliver(
        thread,
        input,
        start,
        insert,
        beforeQueueAdvance,
        beforeDelivery,
      );
      if (key) {
        const receipt = { fingerprint: steerFingerprint(params), result, settled: false };
        this.#receipts.set(key, receipt);
        const settle = (): void => {
          receipt.settled = true;
          // Bound completed receipts; never evict an in-flight delivery reservation.
          while (this.#receipts.size > 128) {
            const oldest = [...this.#receipts].find(([, entry]) => entry.settled)?.[0];
            if (oldest === undefined) break;
            this.#receipts.delete(oldest);
          }
        };
        void result.then(settle, (error: unknown) => {
          if (error instanceof ExternalSteerOutcomeUnknownError) settle();
          else this.#receipts.delete(key);
        });
      }
      return result;
    } catch (error) {
      return Promise.reject(error);
    }
  }

  /**
   * A Renderer that already presented a delivery gets exactly that one. Otherwise native delivery
   * is tried only when the Session can take the input now, and input the Harness did not take
   * falls back to stopping and restarting, so no case is worse than the stop-then-start path.
   */
  #deliver(
    thread: Thread,
    input: SteeringInput,
    start: StartSteeredTurn,
    insert: InsertSteeredInput,
    beforeQueueAdvance: (() => void) | undefined,
    beforeDelivery: (() => Promise<void>) | undefined,
  ): Promise<ExternalSteerStarted> {
    const delivery =
      input.delivery === "newTurn" || isHarnessCommand(thread, input.text)
        ? "newTurn"
        : (input.delivery ?? externalSteeringDelivery(thread));
    const deliver = (mode: ThreadSteerDelivery): Promise<ExternalSteerStarted> => {
      // A broker capability read may have yielded while the target ended or another request won.
      if (this.#closed || !thread.running || thread.activeTurnId !== input.expectedTurnId) {
        throw new ExternalSteerError(-32074, "External steering target is no longer active", true);
      }
      if (this.admission?.isManualCompactionTurn?.(thread, thread.activeTurnId) === true) {
        throw new ExternalSteerError(
          -32074,
          "Cannot steer while context compaction is in progress",
          true,
        );
      }
      if (this.hasPending(thread.id))
        throw new ExternalSteerError(-32072, "External Thread is already changing direction", true);
      if (mode === "newTurn") return this.#replace(thread, input, start, beforeQueueAdvance);
      const native = insert({
        turnId: thread.activeTurnId,
        text: input.text,
        ...(input.clientUserMessageId ? { clientUserMessageId: input.clientUserMessageId } : {}),
      }).then((admitted) => ({ ...admitted, delivery: "activeTurn" as const }));
      return native.catch(async (error: unknown) => {
        if (!(error instanceof ExternalSteerNotTakenError)) throw error;
        if (this.wasInterrupted(thread.id, input.expectedTurnId))
          throw new ExternalSteerError(
            -32074,
            "External steering target was stopped before the input could start",
            true,
          );
        if (input.delivery === "activeTurn") {
          // A presented steer waits for natural completion. A queued submission owns its replay.
          if (beforeQueueAdvance) throw error;
          return this.#startAfterNaturalEnd(thread, input, start, beforeQueueAdvance);
        }
        if (thread.running || thread.activeTurnId) return admit("newTurn");
        if (input.strictTarget)
          throw new ExternalSteerError(
            -32074,
            "External steering target is no longer active",
            true,
          );
        // The Turn ended meanwhile; nothing is left to stop, so start the input as the next Turn.
        const assertActive = (): void => {
          if (this.#closed)
            throw new ExternalSteerError(-32074, "External steering connection is closed");
        };
        return { ...(await start(input.text, assertActive)), delivery: "newTurn" as const };
      });
    };
    const admit = (
      candidate: ThreadSteerDelivery | Promise<ThreadSteerDelivery>,
    ): Promise<ExternalSteerStarted> => {
      if (typeof candidate === "string" && !this.admission && !beforeDelivery)
        return deliver(candidate);
      if (this.hasPending(thread.id))
        throw new ExternalSteerError(-32072, "External Thread is already changing direction", true);
      const failure = Promise.withResolvers<never>();
      let failureReason: Error | null = null;
      const pending: PendingSteer = {
        turnId: input.expectedTurnId,
        strictTarget: input.strictTarget,
        replacing: false,
        failed: false,
        beforeQueueAdvance,
        resolve: () => undefined,
        reject(error) {
          pending.failed = true;
          failureReason ??= error;
          failure.reject(error);
        },
      };
      this.#pending.set(thread.id, pending);
      const ready = Promise.resolve(candidate).then(async (mode) => {
        if (failureReason) throw failureReason;
        if (beforeDelivery) {
          try {
            await beforeDelivery();
          } catch {
            throw new ExternalSteerError(-32074, "Cannot save queued input before steering", true);
          }
        }
        if (await this.admission?.sharedHarnessDisabled(thread))
          throw new ExternalSteerError(-32070, "Harness is unavailable", true);
        return mode;
      });
      return Promise.race([ready, failure.promise])
        .then((mode) => {
          if (failureReason) throw failureReason;
          if (this.admission && !this.admission.hasActiveAdapter(thread))
            throw new ExternalSteerError(-32070, "Harness is unavailable", true);
          this.#pending.delete(thread.id);
          return deliver(mode);
        })
        .finally(() => {
          if (this.#pending.get(thread.id) === pending) this.#pending.delete(thread.id);
        });
    };
    return admit(delivery);
  }

  /**
   * A steer the Renderer presented as same-Turn input was not taken. Do not stop the Turn: wait for
   * its terminal, then start the input as the next Turn. Nothing is replayed while the Turn runs.
   */
  async #startAfterNaturalEnd(
    thread: SteeringThread,
    input: SteeringInput,
    start: StartSteeredTurn,
    beforeQueueAdvance: (() => void) | undefined,
  ): Promise<ExternalSteerStarted> {
    if (input.strictTarget)
      throw new ExternalSteerError(-32074, "External steering target is no longer active", true);
    let failureReason: Error | null = null;
    const assertActive = (): void => {
      if (failureReason) throw failureReason;
      if (this.#closed)
        throw new ExternalSteerError(-32074, "External steering connection is closed");
      if (thread.persistenceError)
        throw new ExternalSteerError(
          -32074,
          "Previous External Turn identity could not be persisted",
        );
    };
    if (!thread.running && !thread.activeTurnId) {
      // The Turn ended while the refusal travelled: nothing is left to stop.
      return { ...(await start(input.text, assertActive)), delivery: "newTurn" };
    }
    const turnId = thread.activeTurnId;
    if (!turnId)
      throw new ExternalSteerError(-32074, "External steering target is no longer active", true);
    const terminal = Promise.withResolvers<TurnOutcome>();
    const failure = Promise.withResolvers<never>();
    const pending: PendingSteer = {
      turnId: input.expectedTurnId,
      strictTarget: false,
      replacing: true,
      failed: false,
      beforeQueueAdvance,
      resolve: terminal.resolve,
      reject(error) {
        pending.failed = true;
        failureReason ??= error;
        failure.reject(error);
      },
    };
    if (this.hasPending(thread.id))
      throw new ExternalSteerError(-32072, "External Thread is already changing direction", true);
    this.#pending.set(thread.id, pending);
    const timeout = setTimeout(
      () =>
        pending.reject(
          new ExternalSteerError(
            -32074,
            "Timed out waiting for the active External Turn to end; the steered input was not started",
            true,
          ),
        ),
      this.timeoutMs,
    );
    try {
      const outcome = await Promise.race([terminal.promise, failure.promise]);
      clearTimeout(timeout);
      assertActive();
      if (outcome.status === "cancelled")
        throw new ExternalSteerError(
          -32074,
          "External Turn was stopped before the presented input could start",
          true,
        );
      if (outcome.status === "failed") throw new ExternalSteerError(-32074, outcome.error.message);
      if (thread.running || thread.activeTurnId || thread.admittingTurnId)
        throw new ExternalSteerError(
          -32072,
          "Another External Turn started before the steered input",
        );
      return { ...(await start(input.text, assertActive)), delivery: "newTurn" };
    } finally {
      clearTimeout(timeout);
      if (this.#pending.get(thread.id) === pending) this.#pending.delete(thread.id);
    }
  }

  /** Release the queue reservation when the target succeeds before steering can deliver. */
  finishPendingAdmission(threadId: string, turnId: string, outcome: TurnOutcome): void {
    const pending = this.#pending.get(threadId);
    if (outcome.status === "succeeded" && pending?.turnId === turnId && !pending.replacing) {
      this.terminal(threadId, turnId, outcome);
    }
  }

  /** Return whether steering owns the queue transition after this terminal event. */
  terminal(threadId: string, turnId: string, outcome: TurnOutcome): boolean {
    const pending = this.#pending.get(threadId);
    if (!pending) return false;
    if (pending.turnId !== turnId) return true;
    if (!pending.replacing || (pending.strictTarget && outcome.status === "succeeded")) {
      this.#pending.delete(threadId);
      if (outcome.status === "succeeded") pending.beforeQueueAdvance?.();
      pending.reject(
        new ExternalSteerError(-32074, "External steering target is no longer active", true),
      );
      return false;
    }
    pending.resolve(outcome);
    return true;
  }

  /** Whether a user Stop targeted this Turn before its terminal event arrived. */
  wasInterrupted(threadId: string, turnId: string): boolean {
    return this.#interruptedTurns.has(`${threadId}\u0000${turnId}`);
  }

  interrupt(threadId: string, turnId: string): void {
    this.#interruptedTurns.add(`${threadId}\u0000${turnId}`);
    if (this.#pending.get(threadId)?.turnId === turnId) {
      this.fault(
        threadId,
        new ExternalSteerError(-32074, "External replacement was stopped before starting", true),
      );
    }
  }

  fault(threadId: string, error: Error): void {
    this.#pending.get(threadId)?.reject(error);
  }

  close(): void {
    this.#closed = true;
    this.#interruptedTurns.clear();
    for (const pending of this.#pending.values()) {
      pending.reject(
        new ExternalSteerError(-32074, "External steering connection closed before replacement"),
      );
    }
    this.#receipts.clear();
  }

  async #replace(
    thread: SteeringThread,
    input: SteeringInput,
    start: StartSteeredTurn,
    beforeQueueAdvance: (() => void) | undefined,
  ): Promise<ExternalSteerStarted> {
    const turnId = thread.activeTurnId;
    if (!turnId)
      throw new ExternalSteerError(-32074, "External steering must reference the active Turn");
    const terminal = Promise.withResolvers<TurnOutcome>();
    const failure = Promise.withResolvers<never>();
    let failureReason: Error | null = null;
    const pending: PendingSteer = {
      turnId: input.expectedTurnId,
      strictTarget: input.strictTarget,
      replacing: true,
      failed: false,
      beforeQueueAdvance,
      resolve: terminal.resolve,
      reject(error) {
        pending.failed = true;
        failureReason ??= error;
        failure.reject(error);
      },
    };
    // Register before cancel: an Adapter may publish its terminal event synchronously.
    if (this.hasPending(thread.id))
      throw new ExternalSteerError(-32072, "External Thread is already changing direction", true);
    this.#pending.set(thread.id, pending);
    const timeout = setTimeout(
      () =>
        pending.reject(
          new ExternalSteerError(
            -32074,
            "Timed out waiting for the previous External Turn to stop; replacement was not started",
            true,
          ),
        ),
      this.timeoutMs,
    );
    try {
      const cancelled = await Promise.race([
        thread.session.execute({ type: "turn.cancel", turnId }),
        failure.promise,
      ]);
      // A Turn that is already ending (for example after its native steer was not taken) refuses
      // the cancel as inactive; its terminal still follows, so keep waiting for it.
      if (!cancelled.ok && cancelled.error.code === "invalidState" && input.strictTarget)
        throw new ExternalSteerError(-32074, "External steering target is no longer active", true);
      if (!cancelled.ok && cancelled.error.code !== "invalidState") {
        throw new ExternalSteerError(-32074, cancelled.error.message);
      }
      const outcome = await Promise.race([terminal.promise, failure.promise]);
      clearTimeout(timeout);
      // A terminal and a stop/fault may both settle before the await continuation.
      // Promise.race alone would prefer the already-fulfilled terminal in that case.
      const assertActive = (): void => {
        if (failureReason) throw failureReason;
        if (this.#closed)
          throw new ExternalSteerError(-32074, "External steering connection is closed");
      };
      assertActive();
      if (outcome.status === "failed") throw new ExternalSteerError(-32074, outcome.error.message);
      if (thread.persistenceError)
        throw new ExternalSteerError(
          -32074,
          "Previous External Turn identity could not be persisted",
        );
      if (thread.running || thread.activeTurnId || thread.admittingTurnId) {
        throw new ExternalSteerError(-32072, "Another External Turn started before replacement");
      }
      // Command discovery can await native data. Recheck cancellation after
      // that await, immediately before the replacement actually executes.
      return { ...(await start(input.text, assertActive)), delivery: "newTurn" };
    } finally {
      clearTimeout(timeout);
      if (this.#pending.get(thread.id) === pending) this.#pending.delete(thread.id);
    }
  }
}
