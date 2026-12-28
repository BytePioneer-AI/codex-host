import type {
  HostAgentMessageItem,
  HostEvent,
  HostItemOutcome,
  HostReasoningItem,
  HostTextInput,
  HostTurnSnapshot,
  TurnOutcome,
} from "@codexhost/harness-adapter";
import { hostItemIdSchema, type HostTurnId } from "@codexhost/shared-contracts";

import type { KimiWireStreamEvent } from "./history.js";
import {
  canonicalizeKimiToolName,
  createHostItemFromToolState,
  KimiToolCallAccumulator,
} from "./projection.js";

function itemOutcomeFromTurn(outcome: TurnOutcome): HostItemOutcome {
  if (outcome.status === "failed") return { status: "failed", error: outcome.error };
  if (outcome.status === "cancelled")
    return {
      status: "cancelled",
      ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
    };
  return { status: "succeeded" };
}

function turnOutcomeFromSnapshot(snapshot: HostTurnSnapshot): TurnOutcome {
  const checkpoint = snapshot.checkpoint ? { checkpoint: snapshot.checkpoint } : {};
  switch (snapshot.outcome.status) {
    case "succeeded":
      return { status: "succeeded", ...checkpoint };
    case "failed":
      return { status: "failed", error: snapshot.outcome.error, ...checkpoint };
    case "cancelled":
      return {
        status: "cancelled",
        ...(snapshot.outcome.reason !== undefined ? { reason: snapshot.outcome.reason } : {}),
        ...checkpoint,
      };
    case "unknown":
      return {
        status: "failed",
        error: { code: "protocolError", message: snapshot.outcome.reason, retryable: false },
        ...checkpoint,
      };
  }
}

/** Projects one live Kimi notification Turn from native wire records to Host events. */
export class KimiAutonomousTurnStream {
  readonly turnId: HostTurnId;
  readonly input: HostTextInput[];
  #cwd: string | undefined;
  #emit: (event: HostEvent) => void;
  #cursor = 0;
  #reasoning: HostReasoningItem | null = null;
  #reasoningIndex = 0;
  #message: HostAgentMessageItem | null = null;
  #messageIndex = 0;
  #hasToolCalls = false;
  #tools = new KimiToolCallAccumulator();
  #finished = false;

  constructor(options: {
    turnId: HostTurnId;
    input: HostTextInput[];
    cwd?: string;
    emit: (event: HostEvent) => void;
  }) {
    this.turnId = options.turnId;
    this.input = options.input;
    this.#cwd = options.cwd;
    this.#emit = options.emit;
  }

  start(): void {
    this.#emit({ type: "turn.autonomous.started", turnId: this.turnId, input: this.input });
    this.#emit({ type: "turn.started", turnId: this.turnId });
  }

  consume(events: readonly KimiWireStreamEvent[]): void {
    if (this.#finished) return;
    for (; this.#cursor < events.length; this.#cursor += 1) {
      const event = events[this.#cursor];
      if (event) this.#apply(event);
    }
  }

  #apply(event: KimiWireStreamEvent): void {
    switch (event.type) {
      case "text": {
        this.#completeReasoning();
        this.#appendAgentText(event.text);
        break;
      }
      case "thought": {
        if (this.#message) this.#completeAgentMessage("commentary");
        this.#appendReasoningText(event.text);
        break;
      }
      case "tool.call": {
        const existing = this.#tools.get(event.toolCallId);
        if (existing && (existing.status === "completed" || existing.status === "failed")) break;
        let state = existing;
        if (!state) {
          this.#hasToolCalls = true;
          this.#completeReasoning();
          if (this.#message) this.#completeAgentMessage("commentary");
          state = this.#tools.getOrCreate(event.toolCallId, this.turnId, event.name);
          state.name = canonicalizeKimiToolName(event.name, state.kind, event.args);
          state.rawInput = event.args;
          state.itemStartedEmitted = true;
          this.#emit({
            type: "item.started",
            turnId: this.turnId,
            item: createHostItemFromToolState(state, this.#cwd),
          });
        }
        break;
      }
      case "tool.result": {
        const state = this.#tools.get(event.toolCallId);
        if (!state || state.status === "completed" || state.status === "failed") break;
        state.status = "completed";
        state.rawOutput = event.result;
        if (!state.itemStartedEmitted) {
          state.itemStartedEmitted = true;
          this.#emit({
            type: "item.started",
            turnId: this.turnId,
            item: createHostItemFromToolState(state, this.#cwd),
          });
        }
        this.#emit({
          type: "item.completed",
          turnId: this.turnId,
          snapshot: {
            item: createHostItemFromToolState(state, this.#cwd),
            outcome: { status: "succeeded" },
          },
        });
        break;
      }
    }
  }

  #ensureReasoning(): HostReasoningItem {
    if (!this.#reasoning) {
      this.#reasoning = {
        type: "reasoning",
        itemId: hostItemIdSchema.parse(`item:${this.turnId}:reasoning:${this.#reasoningIndex++}`),
        text: "",
      };
      this.#emit({
        type: "item.started",
        turnId: this.turnId,
        item: { ...this.#reasoning },
      });
    }
    return this.#reasoning;
  }

  #appendReasoningText(text: string): void {
    if (!text) return;
    const reasoning = this.#ensureReasoning();
    reasoning.text += text;
    this.#emit({
      type: "item.updated",
      turnId: this.turnId,
      itemId: reasoning.itemId,
      update: { type: "text.append", text },
    });
  }

  #completeReasoning(): void {
    if (!this.#reasoning) return;
    if (this.#reasoning.text.length > 0) {
      const item: HostReasoningItem = {
        type: "reasoning",
        itemId: this.#reasoning.itemId,
        text: this.#reasoning.text,
      };
      this.#emit({
        type: "item.completed",
        turnId: this.turnId,
        snapshot: { item, outcome: { status: "succeeded" } },
      });
    }
    this.#reasoning = null;
  }

  #appendAgentText(text: string): void {
    if (!text) return;
    if (!this.#message) {
      this.#message = {
        type: "agentMessage",
        itemId: hostItemIdSchema.parse(`item:${this.turnId}:agent:${this.#messageIndex++}`),
        text: "",
      };
      this.#emit({
        type: "item.started",
        turnId: this.turnId,
        item: { ...this.#message },
      });
    }
    this.#message.text += text;
    this.#emit({
      type: "item.updated",
      turnId: this.turnId,
      itemId: this.#message.itemId,
      update: { type: "text.append", text },
    });
  }

  #completeAgentMessage(
    phase?: "commentary" | "final_answer",
    outcome: HostItemOutcome = { status: "succeeded" },
  ): void {
    if (!this.#message) return;
    const resolvedPhase = phase ?? this.#message.phase;
    const item: HostAgentMessageItem = {
      type: "agentMessage",
      itemId: this.#message.itemId,
      text: this.#message.text,
      ...(resolvedPhase !== undefined ? { phase: resolvedPhase } : {}),
    };
    this.#emit({
      type: "item.completed",
      turnId: this.turnId,
      snapshot: { item, outcome },
    });
    this.#message = null;
  }

  #finalizeItems(outcome: TurnOutcome): void {
    this.#completeReasoning();
    const itemOutcome = itemOutcomeFromTurn(outcome);
    for (const state of this.#tools.values()) {
      if (state.status === "completed" || state.status === "failed") continue;
      state.status = "failed";
      if (!state.itemStartedEmitted) {
        state.itemStartedEmitted = true;
        this.#emit({
          type: "item.started",
          turnId: this.turnId,
          item: createHostItemFromToolState(state, this.#cwd),
        });
      }
      this.#emit({
        type: "item.completed",
        turnId: this.turnId,
        snapshot: {
          item: createHostItemFromToolState(state, this.#cwd),
          outcome:
            outcome.status === "succeeded"
              ? {
                  status: "failed",
                  error: {
                    code: "nativeFailure",
                    message: "Tool execution did not complete",
                    retryable: false,
                  },
                }
              : itemOutcome,
        },
      });
    }
    if (this.#message) {
      this.#completeAgentMessage(
        outcome.status !== "succeeded"
          ? "commentary"
          : this.#hasToolCalls
            ? "final_answer"
            : undefined,
        itemOutcome,
      );
    }
  }

  finish(snapshot: HostTurnSnapshot): void {
    if (this.#finished) return;
    this.#finished = true;
    const outcome = turnOutcomeFromSnapshot(snapshot);
    this.#finalizeItems(outcome);
    for (const itemSnapshot of snapshot.items) {
      if (itemSnapshot.item.type !== "fileChange") continue;
      this.#emit({ type: "item.started", turnId: this.turnId, item: itemSnapshot.item });
      this.#emit({ type: "item.completed", turnId: this.turnId, snapshot: itemSnapshot });
    }
    this.#emit({
      type: "turn.completed",
      turnId: this.turnId,
      nativeTurnRef: snapshot.nativeTurnRef,
      outcome,
    });
  }

  /** The native Turn disappeared from active history (for example, an undone branch). */
  abandon(reason: string): void {
    if (this.#finished) return;
    this.#finished = true;
    const outcome: TurnOutcome = { status: "cancelled", reason };
    this.#finalizeItems(outcome);
    this.#emit({ type: "turn.completed", turnId: this.turnId, outcome, ephemeral: true });
  }
}
