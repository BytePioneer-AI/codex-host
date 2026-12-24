import {
  HarnessOutputChannel,
  unsupportedSteer,
  type HarnessOutput,
  type ModelSelectCommand,
  type ModelSelectCompleted,
  type HarnessResult,
  type HarnessSession,
  type HarnessSessionCapabilities,
  type HarnessSessionState,
  type HostCommand,
  type HostEvent,
  type HostThreadSnapshot,
  type HostTurnSnapshot,
  type HostUsageRequest,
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
  hostItemIdSchema,
  hostTurnIdSchema,
  nativeTurnRefSchema,
  type NativeSessionRef,
} from "@codexhost/shared-contracts";
import { isDeepStrictEqual } from "node:util";

import { ActiveTurn } from "./active-turn.js";
import { failure, bridgeError } from "./desktop-errors.js";
import type { Bridge, DesktopTurn } from "./bridge.js";
import { DesktopModels, type Selection } from "./model-catalog.js";
import { isId } from "./paths.js";
import { readCredits } from "./quota.js";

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

export { failure, bridgeError } from "./desktop-errors.js";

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
    nativeTurnRef: turnRef(ref, turn.legacyTurnKey ?? turn.requestId),
    input: [{ type: "text", text: turn.text }],
    items,
    outcome,
  } satisfies HostTurnSnapshot;
}

type Lifecycle =
  | { kind: "idle" }
  | { kind: "submitting"; done: Promise<void> }
  | ActiveTurn
  | { kind: "recovering"; requestId: string }
  | { kind: "closed" };

export class DesktopSession implements HarnessSession {
  readonly harnessId = harnessId;
  readonly capabilities = capabilities;
  readonly initialUsage = null;
  readonly initialState: HarnessSessionState;
  readonly #channel = new HarnessOutputChannel<HarnessOutput>();
  readonly outputs = this.#channel.outputs;
  readonly #lifetime = new AbortController();
  #phase: Lifecycle = { kind: "idle" };
  #selecting = false;
  #closing: Promise<void> | undefined;
  readonly #meteredRequests = new Map<string, HostUsageRequest>();
  readonly #observedTurns = new Set<string>();
  #historyVersion = 0;
  #usageComplete: boolean | undefined;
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

  #busy() {
    return this.#phase.kind === "submitting" || this.#phase instanceof ActiveTurn;
  }

  async readAccountCredits() {
    const selection = this.selection;
    const credits = await readCredits(this.bridge, this.#lifetime.signal, selection.id);
    return selection === this.selection && !this.#closing ? credits : null;
  }

  async readSnapshot(): Promise<HarnessResult<HostThreadSnapshot>> {
    if (this.#lifetime.signal.aborted) return failure("invalidState", "Desktop session is closed.");
    if (this.#busy()) {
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
      if (this.#busy() || this.#historyVersion !== version)
        return failure("sessionBusy", "Desktop history changed. Retry shortly.", true);
      const turns = history.map((turn) => projectTurn(ref, turn));
      const phase = this.#phase;
      if (phase.kind === "recovering" && history.some((turn) => turn.requestId === phase.requestId))
        this.#phase = { kind: "idle" };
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
        !this.#busy() &&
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
    if (command.type === "interaction.respond" || command.type === "turn.cancel") {
      const active = this.#phase;
      if (!(active instanceof ActiveTurn))
        return failure("invalidState", "No matching active Turn.");
      if (command.type === "interaction.respond") return active.respond(command);
      if (active.turnId !== command.turnId)
        return failure("invalidState", "No matching active Turn.");
      return active.cancel();
    }
    if (command.type === "turn.steer") return unsupportedSteer("Antigravity Desktop");
    if (this.#selecting)
      return failure("sessionBusy", "Wait for Desktop model selection to finish.", true);
    if (command.type === "model.select" || command.type === "thinking.select") {
      // The current turn already captured its model. A change applies at
      // the next submission boundary, including while a card is open.
      if (this.#phase.kind === "submitting")
        return failure("sessionBusy", "Wait for Desktop submission to finish.", true);
      // The Desktop picker can recover or change while this session stays open.
      this.#selecting = true;
      let models: DesktopModels;
      try {
        models = new DesktopModels(await this.bridge.ping(signal));
      } catch (cause) {
        const error = bridgeError(cause);
        if (error.code === "configurationRequired") return { ok: false, error };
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
    if (this.#busy()) {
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
    if (this.#phase.kind === "recovering") {
      // A local wait failure does not authorize another native invocation.
      // Reconcile the accepted request with the journal before dispatch.
      const snapshot = await this.readSnapshot();
      if (!snapshot.ok) return snapshot;
      if (signal.aborted || this.#closing)
        return failure("invalidState", "Desktop session is closed.");
      if (this.#phase.kind === "recovering" || this.#busy() || this.#selecting)
        return failure("sessionBusy", "Waiting for the previously accepted Desktop Turn.", true);
    }
    const admission = Promise.withResolvers<void>();
    this.#phase = { kind: "submitting", done: admission.promise };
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
      const active = new ActiveTurn(turnId, requestId, this.#channel, (expected) =>
        this.bridge.cancel(requestId, signal, expected),
      );
      this.#phase = active;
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
      void this.#finish(active, this.#ref);
      return { ok: true, value: { turnId } };
    } catch (cause) {
      return { ok: false, error: bridgeError(cause) };
    } finally {
      if (this.#phase.kind === "submitting") this.#phase = { kind: "idle" };
      admission.resolve();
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

  async #finish(active: ActiveTurn, ref: NativeSessionRef): Promise<void> {
    const { turnId, requestId } = active;
    try {
      const published = new Set<string>();
      const turn = await this.bridge.wait(
        requestId,
        this.#lifetime.signal,
        (name) => {
          if (this.#phase !== active) return;
          const item = toolMessage(requestId, published.size, name);
          published.add(item.itemId);
          this.#emit({ type: "item.started", turnId, item });
          this.#emit({
            type: "item.completed",
            turnId,
            snapshot: { item, outcome: { status: "succeeded" } },
          });
        },
        (question) => {
          if (this.#phase === active) active.observe(question);
        },
      );
      if (this.#phase !== active) return;
      if (turn.requestId !== requestId) throw new Error("Unexpected Antigravity Desktop response.");
      active.settle(turn.status === "succeeded" ? "superseded" : "cancelled");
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
      this.#phase = { kind: "idle" };
      this.#emit({ type: "turn.completed", turnId, nativeTurnRef, outcome });
    } catch (cause) {
      if (this.#phase === active) {
        active.settle("cancelled");
        this.#phase = { kind: "recovering", requestId };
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
    if (this.#phase.kind === "submitting") await this.#phase.done;
    const active = this.#phase;
    this.#phase = { kind: "closed" };
    this.#lifetime.abort();
    if (active instanceof ActiveTurn && this.#ref) {
      active.settle("cancelled");
      this.#emit({
        type: "turn.completed",
        turnId: active.turnId,
        nativeTurnRef: turnRef(this.#ref, active.requestId),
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
