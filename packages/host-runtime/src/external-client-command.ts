import type { HostTextInput } from "@codexhost/harness-adapter";
import { CodexTurnProjector, type JsonObject } from "@codexhost/protocol-core";
import type { HostThreadId, HostTurnId } from "@codexhost/shared-contracts";
import type { ProjectedTurn } from "./external-turn-projection.js";

export interface ExternalClientCommand {
  name: string;
  turn: JsonObject;
  subsequentTurnId?: HostTurnId;
  clientUserMessageId?: string;
}

export function isManualCompactionInvocation(invocation: string): boolean {
  return invocation === "/compact" || invocation === "/compress";
}

/** An agy prompt-backed command can settle as a persisted conversation Turn. */
export function externalCommandSnapshotInput(
  harnessId: string,
  invocation: string,
  argumentText: string,
  manualCompaction: boolean,
): HostTextInput[] | undefined {
  if (harnessId !== "antigravity" || manualCompaction) return undefined;
  return [
    {
      type: "text",
      text: argumentText ? `${invocation} ${argumentText}` : invocation,
    },
  ];
}

export function createExternalCommandProjection(params: {
  threadId: HostThreadId;
  turnId: HostTurnId;
  cwd: string;
  harnessId: string;
  invocation: string;
  arguments_?: JsonObject | undefined;
}): { manualCompaction: boolean; correlateInput: boolean; projection: ProjectedTurn } {
  const manualCompaction = isManualCompactionInvocation(params.invocation);
  const argumentText =
    typeof params.arguments_?.text === "string" ? params.arguments_.text.trim() : "";
  const snapshotInput = externalCommandSnapshotInput(
    params.harnessId,
    params.invocation,
    argumentText,
    manualCompaction,
  );
  const startedAtMs = Date.now();
  return {
    manualCompaction,
    // Keep typed arguments visible when no conversation input will carry them.
    correlateInput: snapshotInput !== undefined || (manualCompaction && !argumentText),
    projection: {
      startedAtMs,
      projector: new CodexTurnProjector({
        threadId: params.threadId,
        turnId: params.turnId,
        cwd: params.cwd,
        startedAtMs,
        ...(snapshotInput ? { snapshotInput } : {}),
      }),
    },
  };
}

export function createExternalClientCommand(
  invocation: string,
  turn: JsonObject,
  clientUserMessageId?: string,
): ExternalClientCommand {
  return {
    name: invocation.slice(1),
    ...(clientUserMessageId ? { clientUserMessageId } : {}),
    turn,
  };
}
