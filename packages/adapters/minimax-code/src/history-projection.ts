import type { SQLOutputValue } from "node:sqlite";
import type { HistoricalTurnOutcome, HostTurnSnapshot } from "@codexhost/harness-adapter";
import { nativeTurnRefSchema, type NativeTurnRef } from "@codexhost/shared-contracts";
import { HARNESS_ID, nativeError, nativeId, record } from "./native.js";
import { fileChangeItem, itemId, toolItems } from "./projection.js";

export type SqlRow = Record<string, SQLOutputValue>;

export function turnRef(id: string, key: string): NativeTurnRef {
  return nativeTurnRefSchema.parse({
    harnessId: HARNESS_ID,
    nativeSessionId: id,
    nativeTurnKey: key,
    formatVersion: 1,
  });
}

function historicalOutcome(status: SQLOutputValue | undefined): HistoricalTurnOutcome {
  if (status === "completed") return { status: "succeeded" };
  if (status === "aborted") return { status: "cancelled" };
  if (status === "failed") return { status: "failed", error: nativeError(undefined) };
  return {
    status: "unknown",
    reason: "MiniMax Code has no durable terminal outcome for this Turn",
  };
}

export function historyTurn(id: string, key: string, entry: SqlRow | undefined): HostTurnSnapshot {
  return {
    nativeTurnRef: turnRef(id, key),
    input: [],
    items: [],
    outcome: historicalOutcome(entry?.status),
    ...(typeof entry?.accepted_at_ms === "number" ? { startedAtMs: entry.accepted_at_ms } : {}),
    ...(typeof entry?.completed_at_ms === "number" ? { completedAtMs: entry.completed_at_ms } : {}),
  };
}

export function addHistoryText(
  turn: HostTurnSnapshot,
  type: "agentMessage" | "reasoning",
  id: string,
  text: unknown,
): void {
  if (typeof text === "string" && text !== "") {
    turn.items.push({
      item: { type, text, itemId: itemId(type, id) },
      outcome: { status: "succeeded" },
    });
  }
}

export function addHistoryTool(
  turn: HostTurnSnapshot,
  id: string,
  tool: {
    name: unknown;
    rawInput: unknown;
    rawOutput: Record<string, unknown> | undefined;
    status: string | undefined;
  },
  cwd: string,
  verifiedEdit: boolean,
): void {
  const { name, rawInput, rawOutput, status } = tool;
  const items = toolItems(id, { ...tool, kind: name === "bash" ? "execute" : undefined }, cwd);
  const filePath = record(rawInput)?.file_path;
  const patch = record(rawOutput?.details)?.patch;
  if (
    name === "edit" &&
    verifiedEdit &&
    status === "completed" &&
    nativeId(filePath) &&
    !/[\r\n]/u.test(filePath) &&
    typeof patch === "string" &&
    patch.startsWith(`--- ${filePath}\n+++ ${filePath}\n@@ `)
  ) {
    items.push(fileChangeItem(id, [{ path: filePath, kind: "update", unifiedDiff: patch }]));
  }
  for (const item of items) {
    const outcome =
      status === "completed"
        ? ({ status: "succeeded" } as const)
        : status === "failed"
          ? ({ status: "failed", error: nativeError(undefined) } as const)
          : ({ status: "cancelled" } as const);
    const previous = turn.items.findIndex(({ item: existing }) => existing.itemId === item.itemId);
    if (previous < 0) turn.items.push({ item, outcome });
    else turn.items[previous] = { item, outcome };
  }
}

export function addHistoryCompaction(turn: HostTurnSnapshot | undefined, id: string): void {
  turn?.items.push({
    item: { type: "contextCompaction", itemId: itemId("compaction", id) },
    outcome: { status: "succeeded" },
  });
}
