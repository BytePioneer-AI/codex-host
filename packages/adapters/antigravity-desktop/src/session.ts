import {
  HarnessOutputChannel,
  sanitizeDiagnosticTail,
  unsupportedSteer,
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
  type HostThreadSnapshot,
  type HostTurnSnapshot,
  type ThinkingSelectCommand,
  type ThinkingSelectCompleted,
  type TurnStartAccepted,
  type TurnStartCommand,
} from "@codexhost/harness-adapter";
import {
  harnessIdSchema,
  hostItemIdSchema,
  hostTurnIdSchema,
  type HostTurnId,
  type NativeSessionRef,
} from "@codexhost/shared-contracts";

import type { Bridge, DesktopTurn } from "./bridge.js";
import type { Selection, DesktopModels } from "./model-catalog.js";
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

// Use the same persisted request key for live completion and every subsequent history read.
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
        text: turn.reply,
        ...(turn.status === "succeeded" ? { phase: "final_answer" } : {}),
      },
      outcome,
    });
  }
  return {
    nativeTurnRef: {
      harnessId,
      formatVersion: 1,
      nativeSessionId: ref.nativeSessionId,
      nativeTurnKey: turn.requestId,
    },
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
  #starting = false;
  #usageComplete: boolean;
  #active: HostTurnId | undefined;
  #ref: NativeSessionRef | undefined;

  constructor(
    private readonly bridge: Bridge,
    private readonly cwd: string,
    ref: NativeSessionRef | undefined,
    private readonly onClose: () => void,
    private readonly catalog: DesktopModels,
    private selection: Selection,
    previous: DesktopTurn[] = [],
  ) {
    this.#ref = ref;
    this.#usageComplete = previous.every((t) => !!t.requests?.length && !t.incompleteUsage);
    for (const turn of previous) this.#meter(turn, true);
    if (previous.some((t) => t.requests?.length))
      this.#emit({
        type: "usage.history",
        complete: this.#usageComplete,
      });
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
    try {
      const history = await this.bridge.history(ref.nativeSessionId, this.cwd);
      return {
        ok: true,
        value: {
          turns: history.map((turn) => projectTurn(ref, turn)),
          state: this.#state(),
        },
      };
    } catch (cause) {
      return { ok: false, error: bridgeError(cause) };
    }
  }

  execute(command: TurnStartCommand): Promise<HarnessResult<TurnStartAccepted>>;
  execute(command: ModelSelectCommand): Promise<HarnessResult<ModelSelectCompleted>>;
  execute(command: ThinkingSelectCommand): Promise<HarnessResult<ThinkingSelectCompleted>>;
  execute(
    command: Exclude<HostCommand, TurnStartCommand | ModelSelectCommand | ThinkingSelectCommand>,
  ): Promise<HarnessResult<never>>;
  async execute(
    command: HostCommand,
  ): Promise<HarnessResult<TurnStartAccepted | ModelSelectCompleted>> {
    const { signal } = this.#lifetime;
    if (signal.aborted) return failure("invalidState", "Desktop session is closed.");
    if (command.type === "turn.cancel") {
      if (this.#active !== command.turnId)
        return failure("invalidState", "No matching active Turn.");
      return failure(
        "unsupported",
        "Stop this Turn in Antigravity Desktop. agentapi cannot cancel it.",
      );
    }
    if (command.type === "turn.steer") return unsupportedSteer("Antigravity Desktop");
    if (command.type === "model.select" || command.type === "thinking.select") {
      if (this.#starting || this.#active)
        return failure("sessionBusy", "Wait for the current Desktop Turn.", true);
      const choice =
        command.type === "model.select"
          ? this.catalog.resolve(command.model)
          : this.catalog.resolve(this.selection.model, command.thinkingOptionId);
      if (!choice) return failure("unsupported", "Unknown Desktop model or effort.");
      this.selection = choice;
      this.#emit({ type: "session.state.changed", state: this.#state() });
      return { ok: true, value: { completed: true } };
    }
    if (command.type !== "turn.start") {
      return failure("unsupported", "Manage settings and interactions in Antigravity Desktop.");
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
    this.#starting = true;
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
      );
      if (signal.aborted)
        return failure("invalidState", "Desktop session closed during submission.");
      if (!isId(conversationId) || !isId(requestId) || (target && conversationId !== target)) {
        return failure("protocolError", "Unexpected Antigravity Desktop submission identity.");
      }
      this.#active = turnId;
      this.#emit({ type: "turn.started", turnId });
      if (!this.#ref) {
        this.#ref = { harnessId, formatVersion: 1, nativeSessionId: conversationId };
        this.#emit({
          type: "session.state.changed",
          state: this.#state(),
        });
      }
      void this.#finish(turnId, this.#ref, requestId);
      return { ok: true, value: { turnId } };
    } catch (cause) {
      return { ok: false, error: bridgeError(cause) };
    } finally {
      this.#starting = false;
    }
  }

  #meter(turn: DesktopTurn, historical: boolean) {
    for (const request of turn.requests ?? [])
      this.#emit({
        type: "usage.request",
        request: { ...request, ...(historical ? { historical: true } : {}) },
      });
  }

  async #finish(turnId: HostTurnId, ref: NativeSessionRef, requestId: string): Promise<void> {
    try {
      const published = new Set<string>();
      const turn = await this.bridge.wait(requestId, this.#lifetime.signal, (name) => {
        if (this.#lifetime.signal.aborted) return;
        const item = toolMessage(requestId, published.size, name);
        published.add(item.itemId);
        this.#emit({ type: "item.started", turnId, item });
        this.#emit({
          type: "item.completed",
          turnId,
          snapshot: { item, outcome: { status: "succeeded" } },
        });
      });
      if (this.#lifetime.signal.aborted) return;
      if (turn.requestId !== requestId) throw new Error("Unexpected Antigravity Desktop response.");
      const { items, nativeTurnRef, outcome } = projectTurn(ref, turn);
      this.#meter(turn, false);
      this.#usageComplete &&= !!turn.requests?.length && !turn.incompleteUsage;
      if (turn.requests?.length || turn.incompleteUsage)
        this.#emit({
          type: "usage.history",
          complete: this.#usageComplete,
        });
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
        this.#emit({
          type: "turn.completed",
          turnId,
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

  async close(): Promise<void> {
    if (this.#lifetime.signal.aborted) return;
    this.#lifetime.abort();
    if (this.#active) {
      this.#emit({
        type: "turn.completed",
        turnId: this.#active,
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
