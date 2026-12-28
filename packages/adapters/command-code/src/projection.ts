import type { SessionNotification } from "@agentclientprotocol/sdk";
import {
  AcpTurnOutput,
  acpFileChanges,
  type AcpToolProjection,
  type AcpToolState,
} from "@codexhost/adapter-acp";
import type { HostEvent, HostItemOutcome, HostItemSnapshot } from "@codexhost/harness-adapter";
import { jsonValueSchema, type HostTurnId } from "@codexhost/shared-contracts";
import { record } from "./native.js";

export function classifyCommandCodeTool(state: AcpToolState): AcpToolProjection {
  const input = record(state.rawInput) ?? {};
  const command = typeof input.command === "string" ? input.command.trim() : "";
  if (state.kind === "execute" || command) {
    const cwd = typeof input.cwd === "string" && input.cwd.trim() ? input.cwd : undefined;
    return {
      type: "commandExecution",
      command: command || state.title || "Command",
      ...(cwd ? { cwd } : {}),
    };
  }
  if (state.kind === "edit") {
    return { type: "fileChange", changes: acpFileChanges(state.content ?? []) };
  }
  const parsed = jsonValueSchema.safeParse(state.rawInput ?? {});
  return {
    type: "toolExecution",
    toolName: state.title ?? state.kind ?? "Tool",
    arguments: parsed.success ? parsed.data : {},
  };
}

export class CommandCodeTurnProjection {
  readonly items: HostItemSnapshot[] = [];
  readonly #output: AcpTurnOutput;

  constructor(
    readonly turnId: HostTurnId,
    readonly emit: (event: HostEvent) => void,
  ) {
    this.#output = new AcpTurnOutput({
      turnId,
      classifyTool: classifyCommandCodeTool,
      emit: (event) => this.#forward(event),
    });
  }

  update(notification: SessionNotification): void {
    this.#output.update(notification);
  }

  finish(outcome: HostItemOutcome): void {
    this.#output.finish(outcome);
  }

  #forward(event: HostEvent): void {
    this.emit(event);
    if (event.type === "item.completed") this.items.push(event.snapshot);
  }
}
