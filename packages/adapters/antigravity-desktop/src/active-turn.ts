import { randomUUID } from "node:crypto";
import {
  validateHostQuestionResponse,
  type HarnessOutput,
  type HarnessOutputChannel,
  type HarnessResult,
  type HostQuestionInteraction,
  type InteractionClosedEvent,
  type InteractionRespondAccepted,
  type InteractionRespondCommand,
  type TurnCancelAccepted,
} from "@codexhost/harness-adapter";
import { hostInteractionIdSchema, type HostTurnId } from "@codexhost/shared-contracts";
import type { PendingQuestion } from "./bridge.js";
import { bridgeError, failure } from "./desktop-errors.js";

type Card = {
  interaction: HostQuestionInteraction;
  native: PendingQuestion;
  responding: boolean;
};

type Stop = {
  ack: Promise<void>;
  accepted?: boolean;
  update?: { question: PendingQuestion | undefined };
};

// Own every callback, question and cancellation for exactly one admission.
// An accepted interrupt still needs a native outcome before the next admission.
export class ActiveTurn {
  #card: Card | undefined;
  #stop: Stop | undefined;
  #settled = false;

  constructor(
    readonly turnId: HostTurnId,
    readonly requestId: string,
    private readonly output: HarnessOutputChannel<HarnessOutput>,
    private readonly interrupt: (expected?: PendingQuestion["target"]) => Promise<void>,
  ) {}

  get kind() {
    if (this.#stop) return "cancelling";
    return this.#card ? "waiting" : "running";
  }

  observe(native: PendingQuestion | undefined) {
    if (this.#settled) return;
    // Only a poll started after the acknowledgement can reopen the turn.
    if (this.#stop?.accepted && native?.afterStop && native.target) this.#stop = undefined;
    if (this.#stop) {
      // Native reads can finish during an interrupt. Apply only the last
      // observation if cancellation is refused.
      this.#stop.update = { question: native };
      return;
    }
    if (this.#card?.native === native) return;
    this.#closeCard("superseded");
    if (!native) return;
    const interaction: HostQuestionInteraction = {
      type: "question",
      interactionId: hostInteractionIdSchema.parse(randomUUID()),
      turnId: this.turnId,
      questions: native.questions,
    };
    this.#card = { interaction, native, responding: false };
    this.output.emit({ kind: "interaction", interaction });
  }

  #closeCard(reason: InteractionClosedEvent["reason"]) {
    if (!this.#card) return;
    const { interactionId, turnId } = this.#card.interaction;
    this.#card = undefined;
    this.output.emit({
      kind: "event",
      event: { type: "interaction.closed", interactionId, turnId, reason },
    });
  }

  settle(reason: InteractionClosedEvent["reason"]) {
    this.#settled = true;
    this.#closeCard(reason);
  }

  async cancel(): Promise<HarnessResult<TurnCancelAccepted>> {
    const target = this.#card?.native.target;
    const stop: Stop = (this.#stop ??= {
      ack: Promise.resolve().then(() => this.interrupt(target)),
    });
    try {
      await stop.ack;
      stop.accepted = true;
      if (this.#stop === stop) this.#closeCard("cancelled");
      return { ok: true, value: { cancellationRequested: true } };
    } catch (cause) {
      if (this.#stop === stop) {
        this.#stop = undefined;
        if (stop.update) this.observe(stop.update.question);
      }
      return { ok: false, error: bridgeError(cause) };
    }
  }

  async respond({
    interactionId,
    response,
  }: InteractionRespondCommand): Promise<HarnessResult<InteractionRespondAccepted>> {
    if (this.#stop) await this.#stop.ack.catch(() => {});
    const question = this.#card;
    if (
      !question ||
      question.interaction.interactionId !== interactionId ||
      question.responding ||
      this.#stop
    )
      return failure("invalidState", "Desktop question is no longer pending.");
    if (response.type !== "question")
      return failure("invalidRequest", "Expected a Desktop question response.");
    const error = validateHostQuestionResponse(question.interaction, response);
    if (error) return { ok: false, error };
    question.responding = true;
    try {
      await question.native.respond(response);
      if (this.#card === question) this.#closeCard(response.cancelled ? "cancelled" : "responded");
      return { ok: true, value: { accepted: true } };
    } catch (cause) {
      if (this.#card === question) this.#closeCard("superseded");
      return { ok: false, error: bridgeError(cause) };
    }
  }
}
