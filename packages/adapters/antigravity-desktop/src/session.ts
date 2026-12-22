import {
  HarnessOutputChannel,
  sanitizeDiagnosticTail,
  unsupportedSteer,
  validateHostQuestionResponse,
  type HarnessError,
  type HarnessErrorCode,
  type HarnessOutput,
  type ModelSelectCommand,
  type ModelSelectCompleted,
  type HarnessResult,
  type HarnessSession,
  type HarnessSessionCapabilities,
  type HarnessSessionState,
  type HostCommand,
  type HostEvent,
  type HostQuestionInteraction,
  type HostThreadSnapshot,
  type HostTurnSnapshot,
  type HostUsageRequest,
  type InteractionClosedEvent,
  type InteractionRespondAccepted,
  type InteractionRespondCommand,
  type ThinkingSelectCommand,
  type ThinkingSelectCompleted,
  type TurnCancelAccepted,
  type TurnCancelCommand,
  type TurnStartAccepted,
  type TurnStartCommand,
} from "@codexhost/harness-adapter";
import {
  harnessIdSchema,
  hostInteractionIdSchema,
  hostItemIdSchema,
  hostTurnIdSchema,
  nativeTurnRefSchema,
  type HostTurnId,
  type NativeSessionRef,
} from "@codexhost/shared-contracts";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import type { Bridge, DesktopTurn, PendingQuestion } from "./bridge.js";
import { DesktopModels, type Selection } from "./model-catalog.js";
import { isId } from "./paths.js";

export const harnessId = harnessIdSchema.parse("antigravity-desktop");
export const capabilities: HarnessSessionCapabilities = {
  configuration: {
    selectModel: true,
    selectThinkingOption: true,
    selectPermissionMode: false,
    permissionModeScope: "live",
  },
  history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
};

export function failure(code: HarnessErrorCode, message: string, retryable = false) {
  return { ok: false, error: { code, message, retryable } } as const;
}

export function bridgeError(cause: unknown): HarnessError {
  const code = cause instanceof Error && "code" in cause ? cause.code : undefined;
  const message =
    cause instanceof Error && cause.message
      ? sanitizeDiagnosticTail(cause.message)
      : "Antigravity Desktop did not return a result.";
  switch (code) {
    case "commandLineTooLong":
      return {
        code: "invalidRequest",
        message:
          "Shorten the message. After escaping, the Windows command line exceeds 32,767 UTF-16 units.",
        retryable: false,
      };
    case "unavailable":
    case "sessionBusy":
      return { code, message, retryable: true };
    case "notInstalled":
    case "authenticationRequired":
    case "configurationRequired":
    case "invalidState":
    case "unsupported":
    case "protocolError":
    case "invalidRequest":
    case "sessionNotFound":
      return { code, message, retryable: false };
    default:
      return { code: "nativeFailure", message, retryable: false };
  }
}

function toolMessage(id: string, index: number, name: string) {
  return {
    type: "agentMessage" as const,
    itemId: hostItemIdSchema.parse(id + "-tool-" + index),
    phase: "commentary" as const,
    text: "Antigravity · " + name,
  };
}

// The Host compares serialized references when a snapshot extends the thread.
function turnRef(ref: NativeSessionRef, requestId: string) {
  return nativeTurnRefSchema.parse({
    harnessId,
    nativeSessionId: ref.nativeSessionId,
    nativeTurnKey: requestId,
    formatVersion: 1,
  });
}

// Use the same key for live completion and replay.
export function projectTurn(ref: NativeSessionRef, turn: DesktopTurn) {
  const outcome =
    turn.status === "failed"
      ? { status: turn.status, error: bridgeError(new Error(turn.error || "Desktop Turn failed.")) }
      : { status: turn.status };
  const items: HostTurnSnapshot["items"] = [];
  for (const [index, name] of (turn.tools ?? []).entries()) {
    items.push({ item: toolMessage(turn.requestId, index, name), outcome });
  }
  if (turn.reply) {
    items.push({
      item: {
        type: "agentMessage",
        itemId: hostItemIdSchema.parse(turn.requestId),
        // Host summaries and group relays use just the last final item.
        text:
          turn.status === "succeeded" && turn.previousReplies
            ? [...turn.previousReplies, turn.reply].join("\n\n")
            : turn.reply,
        ...(turn.status === "succeeded" ? { phase: "final_answer" } : {}),
      },
      outcome,
    });
  }
  return {
    nativeTurnRef: turnRef(ref, turn.requestId),
    input: [{ type: "text", text: turn.text }],
    items,
    outcome,
  } satisfies HostTurnSnapshot;
}

export class DesktopSession implements HarnessSession {
  readonly harnessId = harnessId;
  readonly capabilities = capabilities;
  readonly initialUsage = null;
  readonly initialState: HarnessSessionState;
  readonly #channel = new HarnessOutputChannel<HarnessOutput>();
  readonly outputs = this.#channel.outputs;
  readonly #lifetime = new AbortController();
  #starting: Promise<void> | undefined;
  #selecting = false;
  #closing: Promise<void> | undefined;
  readonly #meteredRequests = new Map<string, HostUsageRequest>();
  readonly #observedTurns = new Set<string>();
  #historyVersion = 0;
  #usageComplete: boolean | undefined;
  #active: { turnId: HostTurnId; requestId: string; cancellation?: Promise<void> } | undefined;
  #question:
    | {
        interaction: HostQuestionInteraction;
        native: PendingQuestion;
        responding: boolean;
      }
    | undefined;
  #ref: NativeSessionRef | undefined;

  constructor(
    private readonly bridge: Bridge,
    private readonly cwd: string,
    ref: NativeSessionRef | undefined,
    private readonly onClose: () => void,
    private selection: Selection,
    previous: DesktopTurn[] = [],
  ) {
    this.#ref = ref;
    this.#meter(previous, true);
    this.initialState = this.#state();
  }
  #state(): HarnessSessionState {
    const { model, option, options } = this.selection;
    return {
      effectiveModel: model,
      availableThinkingOptions: options,
      ...(option ? { effectiveThinkingOptionId: option } : {}),
      ...(this.#ref ? { nativeRef: this.#ref } : {}),
    };
  }

  async readSnapshot(): Promise<HarnessResult<HostThreadSnapshot>> {
    if (this.#lifetime.signal.aborted) return failure("invalidState", "Desktop session is closed.");
    if (this.#starting || this.#active) {
      return failure("sessionBusy", "A Desktop Turn is still active.", true);
    }
    const ref = this.#ref;
    if (!ref) return { ok: true, value: { turns: [] } };
    // A newer read or a newly accepted turn supersedes this snapshot, including
    // a late busy response that would otherwise invalidate settled usage.
    const version = ++this.#historyVersion;
    try {
      const history = await this.bridge.history(ref.nativeSessionId, this.cwd, "align");
      if (this.#lifetime.signal.aborted)
        return failure("invalidState", "Desktop session is closed.");
      if (this.#starting || this.#historyVersion !== version)
        return failure("sessionBusy", "Desktop history changed. Retry shortly.", true);
      const turns = history.map((turn) => projectTurn(ref, turn));
      this.#meter(history, true);
      return {
        ok: true,
        value: {
          turns,
          state: this.#state(),
        },
      };
    } catch (cause) {
      const error = bridgeError(cause);
      if (
        error.code === "sessionBusy" &&
        !this.#lifetime.signal.aborted &&
        !this.#starting &&
        this.#historyVersion === version &&
        this.#usageComplete
      ) {
        // Only a complete replay can restore totals after work started in the App.
        this.#usageComplete = false;
        this.#emit({ type: "usage.history", complete: false });
      }
      return { ok: false, error };
    }
  }

  execute(command: TurnStartCommand): Promise<HarnessResult<TurnStartAccepted>>;
  execute(command: TurnCancelCommand): Promise<HarnessResult<TurnCancelAccepted>>;
  execute(command: InteractionRespondCommand): Promise<HarnessResult<InteractionRespondAccepted>>;
  execute(command: ModelSelectCommand): Promise<HarnessResult<ModelSelectCompleted>>;
  execute(command: ThinkingSelectCommand): Promise<HarnessResult<ThinkingSelectCompleted>>;
  execute(
    command: Exclude<
      HostCommand,
      | TurnStartCommand
      | TurnCancelCommand
      | InteractionRespondCommand
      | ModelSelectCommand
      | ThinkingSelectCommand
    >,
  ): Promise<HarnessResult<never>>;
  async execute(
    command: HostCommand,
  ): Promise<
    HarnessResult<
      TurnStartAccepted | TurnCancelAccepted | InteractionRespondAccepted | ModelSelectCompleted
    >
  > {
    const { signal } = this.#lifetime;
    if (signal.aborted || this.#closing)
      return failure("invalidState", "Desktop session is closed.");
    if (command.type === "interaction.respond") return this.#respond(command);
    if (command.type === "turn.cancel") {
      const active = this.#active;
      if (!active || active.turnId !== command.turnId)
        return failure("invalidState", "No matching active Turn.");
      // The Hub acknowledges a request. Only the native Stop completes this turn.
      try {
        active.cancellation ??= this.bridge.cancel(active.requestId, signal);
        await active.cancellation;
        return { ok: true, value: { cancellationRequested: true } };
      } catch (cause) {
        delete active.cancellation;
        return { ok: false, error: bridgeError(cause) };
      }
    }
    if (command.type === "turn.steer") return unsupportedSteer("Antigravity Desktop");
    if (this.#selecting)
      return failure("sessionBusy", "Wait for Desktop model selection to finish.", true);
    if (command.type === "model.select" || command.type === "thinking.select") {
      if (this.#starting || this.#active)
        return failure("sessionBusy", "Wait for the current Desktop Turn.", true);
      // The Desktop picker can recover or change while this session stays open.
      this.#selecting = true;
      let models: DesktopModels;
      try {
        models = new DesktopModels(await this.bridge.ping());
      } catch {
        if (signal.aborted) return failure("invalidState", "Desktop session is closed.");
        return failure("unavailable", "Desktop model catalog is unavailable. Retry shortly.", true);
      } finally {
        this.#selecting = false;
      }
      if (signal.aborted) return failure("invalidState", "Desktop session is closed.");
      const choice =
        command.type === "model.select"
          ? models.resolve(command.model)
          : models.resolve(this.selection.model, command.thinkingOptionId);
      if (!choice && models.catalog.partial)
        return failure("unavailable", "Desktop model catalog is incomplete. Retry shortly.", true);
      if (!choice) return failure("unsupported", "Unknown Desktop model or effort.");
      this.selection = choice;
      this.#emit({ type: "session.state.changed", state: this.#state() });
      return { ok: true, value: { completed: true } };
    }
    if (command.type !== "turn.start") {
      return failure("unsupported", "Manage other settings in Antigravity Desktop.");
    }
    if (this.#starting || this.#active) {
      return failure("sessionBusy", "A Desktop Turn is still active.", true);
    }
    const { turnId, input } = command;
    if (!hostTurnIdSchema.safeParse(turnId).success || !Array.isArray(input)) {
      return failure("invalidRequest", "Invalid Desktop Turn.");
    }
    if (input.some((part) => part?.type !== "text" || typeof part.text !== "string")) {
      return failure("unsupported", "Antigravity Desktop accepts text only.");
    }
    const text = input.map((part) => part.text).join("\n");
    if (!text.trim() || text.includes("\0")) return failure("invalidRequest", "Invalid prompt.");
    const admission = Promise.withResolvers<void>();
    this.#starting = admission.promise;
    try {
      const target = this.#ref?.nativeSessionId;
      const { conversationId, requestId } = await this.bridge.start(
        {
          cwd: this.cwd,
          text,
          ...(this.selection.id === "default" ? {} : { model: this.selection.id }),
          ...(this.selection.planner ? { planner: this.selection.planner } : {}),
          ...(target ? { conversationId: target } : {}),
        },
        signal,
        turnId,
      );
      if (signal.aborted)
        return failure("invalidState", "Desktop session closed during submission.");
      if (!isId(conversationId) || !isId(requestId) || (target && conversationId !== target)) {
        return failure("protocolError", "Unexpected Antigravity Desktop submission identity.");
      }
      this.#active = { turnId, requestId };
      this.#historyVersion++;
      this.#emit({ type: "turn.started", turnId });
      if (!this.#ref) {
        this.#ref = { harnessId, formatVersion: 1, nativeSessionId: conversationId };
        this.#emit({
          type: "session.state.changed",
          state: this.#state(),
        });
      }
      // Hide stale costs while running. Preserve completeness of earlier turns
      // so the new request's usage can restore the total when it arrives.
      this.#emit({ type: "usage.history", complete: false });
      void this.#finish(turnId, this.#ref, requestId);
      return { ok: true, value: { turnId } };
    } catch (cause) {
      return { ok: false, error: bridgeError(cause) };
    } finally {
      this.#starting = undefined;
      admission.resolve();
    }
  }

  #showQuestion(requestId: string, native: PendingQuestion | undefined) {
    const active = this.#active;
    if (!active || active.requestId !== requestId || this.#lifetime.signal.aborted) return;
    this.#closeQuestion("superseded");
    if (!native) return;
    const interaction: HostQuestionInteraction = {
      type: "question",
      interactionId: hostInteractionIdSchema.parse(randomUUID()),
      turnId: active.turnId,
      questions: native.questions,
    };
    this.#question = { interaction, native, responding: false };
    this.#channel.emit({ kind: "interaction", interaction });
  }

  #closeQuestion(reason: InteractionClosedEvent["reason"]) {
    if (!this.#question) return;
    const { interactionId, turnId } = this.#question.interaction;
    this.#question = undefined;
    this.#emit({ type: "interaction.closed", turnId, interactionId, reason });
  }

  async #respond({
    interactionId,
    response,
  }: InteractionRespondCommand): Promise<HarnessResult<InteractionRespondAccepted>> {
    // A rejected Stop leaves its card actionable. Wait before claiming the reply.
    const stopping = this.#active?.cancellation;
    if (stopping) await stopping.catch(() => {});
    const question = this.#question;
    if (
      !question ||
      question.interaction.interactionId !== interactionId ||
      question.responding ||
      this.#active?.cancellation
    )
      return failure("invalidState", "Desktop question is no longer pending.");
    if (response.type !== "question")
      return failure("invalidRequest", "Expected a Desktop question response.");
    const error = validateHostQuestionResponse(question.interaction, response);
    if (error) return { ok: false, error };
    question.responding = true;
    try {
      await question.native.respond(response);
      if (this.#question === question)
        this.#closeQuestion(response.cancelled ? "cancelled" : "responded");
      return { ok: true, value: { accepted: true } };
    } catch (cause) {
      // Host consumes the card on submission. Only a fresh native observation
      // can offer a retry, and the failed card must not close its replacement.
      if (this.#question === question) this.#closeQuestion("superseded");
      return { ok: false, error: bridgeError(cause) };
    }
  }

  #meter(
    turns: Pick<DesktopTurn, "requestId" | "requests" | "incompleteUsage">[],
    historical: boolean,
  ) {
    let complete = historical || this.#usageComplete === true;
    let changed = false;
    let requests = 0;
    for (const turn of turns) {
      this.#observedTurns.add(turn.requestId);
      complete &&= !!turn.requests?.length && !turn.incompleteUsage;
      for (const request of turn.requests ?? []) {
        requests++;
        const recorded = this.#meteredRequests.get(request.requestId);
        if (recorded) {
          // The Host keeps the first record for this ID and cannot apply revisions.
          complete &&= isDeepStrictEqual(recorded, request);
          continue;
        }
        this.#meteredRequests.set(request.requestId, { ...request });
        this.#emit({
          type: "usage.request",
          request: { ...request, ...(historical ? { historical: true } : {}) },
        });
        changed = true;
      }
    }
    // A fresh read can supply missing usage, but a truncated log cannot undo
    // requests already recorded by the Host for this session.
    if (historical) {
      complete &&=
        turns.length === this.#observedTurns.size && requests === this.#meteredRequests.size;
    }
    // Replays announce added historical requests. Live turns already announced false.
    if (historical ? changed || complete !== this.#usageComplete : complete)
      this.#emit({ type: "usage.history", complete });
    this.#usageComplete = complete;
  }

  async #finish(turnId: HostTurnId, ref: NativeSessionRef, requestId: string): Promise<void> {
    try {
      const published = new Set<string>();
      const turn = await this.bridge.wait(
        requestId,
        this.#lifetime.signal,
        (name) => {
          if (this.#lifetime.signal.aborted) return;
          const item = toolMessage(requestId, published.size, name);
          published.add(item.itemId);
          this.#emit({ type: "item.started", turnId, item });
          this.#emit({
            type: "item.completed",
            turnId,
            snapshot: { item, outcome: { status: "succeeded" } },
          });
        },
        (question) => this.#showQuestion(requestId, question),
      );
      if (this.#lifetime.signal.aborted) return;
      if (turn.requestId !== requestId) throw new Error("Unexpected Antigravity Desktop response.");
      this.#closeQuestion(turn.status === "succeeded" ? "superseded" : "cancelled");
      const { items, nativeTurnRef, outcome } = projectTurn(ref, turn);
      this.#meter([turn], false);
      for (const snapshot of items) {
        const { item } = snapshot;
        if (item.type !== "agentMessage" || published.has(item.itemId)) continue;
        this.#emit({ type: "item.started", turnId, item: { ...item, text: "" } });
        this.#emit({
          type: "item.updated",
          turnId,
          itemId: item.itemId,
          update: { type: "text.append", text: item.text },
        });
        this.#emit({ type: "item.completed", turnId, snapshot });
      }
      this.#emit({ type: "turn.completed", turnId, nativeTurnRef, outcome });
    } catch (cause) {
      if (!this.#lifetime.signal.aborted) {
        this.#closeQuestion("cancelled");
        this.#meter([{ requestId }], false);
        this.#emit({
          type: "turn.completed",
          turnId,
          // Only a verified receipt can establish a durable failure. A timeout
          // or local read error must leave the native result recoverable.
          nativeTurnRef: turnRef(ref, requestId),
          ephemeral: true,
          outcome: { status: "failed", error: bridgeError(cause) },
        });
      }
    } finally {
      this.#active = undefined;
    }
  }

  #emit(event: HostEvent): void {
    this.#channel.emit({ kind: "event", event });
  }

  close(): Promise<void> {
    return (this.#closing ??= this.#close());
  }

  async #close(): Promise<void> {
    // Once sent, the App can accept even if the caller goes away. Keep the
    // output channel alive for the bounded admission, never for model work.
    if (this.#starting) await this.#starting;
    this.#lifetime.abort();
    this.#closeQuestion("cancelled");
    if (this.#active && this.#ref) {
      this.#emit({
        type: "turn.completed",
        turnId: this.#active.turnId,
        nativeTurnRef: turnRef(this.#ref, this.#active.requestId),
        // Keep the accepted request identifiable without persisting a local shutdown as its outcome.
        ephemeral: true,
        outcome: {
          status: "failed",
          error: {
            code: "invalidState",
            retryable: false,
            message:
              "Stopped waiting. The native Turn may still be running in Antigravity Desktop.",
          },
        },
      });
    }
    this.#channel.end();
    this.onClose();
  }
}
