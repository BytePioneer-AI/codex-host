/** Pure offset, overlap, and auto-start helpers for O(1) live `item-delta` projection. */
import type { ClientChannelEvent } from "@codexhost/shared-contracts";
import type { HostItem } from "./projector.ts";

export type ChItemDeltaEvent = Extract<ClientChannelEvent, { type: "item-delta" }>;

export interface ChApplyItemDeltaOptions {
  /** Allow registering a newly started text/reasoning item on offset 0 before snapshot reconcile. */
  readonly allowStart?: boolean;
  /** Skip or trim prefix bytes already reflected in the local item (e.g. post-snapshot replay or held-back Markdown tokens). */
  readonly allowOverlap?: boolean;
  /** Invoked only when this call registers a previously unseen item via `allowStart`. */
  readonly onAutoStart?: () => void;
}

/** Create an initial HostItem when an announced `item/started` text/reasoning stream begins at offset 0. */
export function autoStartDeltaItem(
  event: ChItemDeltaEvent,
  context: {
    readonly harnessId: string;
    readonly hasProjectText: boolean;
    readonly deltaBlocked: boolean;
  },
): HostItem | undefined {
  if (event.offset !== 0 || (event.kind !== "text" && event.kind !== "reasoning")) {
    return undefined;
  }
  if (event.kind === "text") {
    if (context.hasProjectText || context.deltaBlocked) return undefined;
    if (
      context.harnessId === "codex" &&
      (event.delta.startsWith(":") || event.delta.includes("<"))
    ) {
      return undefined;
    }
    // Reconcile local Markdown image destinations via snapshot so Desktop-rewritten paths
    // never diverge from `codexhostNativeText` in the append-only journal.
    if (context.harnessId !== "codex" && event.delta.includes("![")) return undefined;
    return { type: "agentMessage", itemId: event.itemId, text: "" };
  }
  return { type: "reasoning", itemId: event.itemId, text: "" };
}

/** Validate that an existing item can safely receive this live delta without a snapshot fallback. */
export function canApplyDeltaToItem(
  event: ChItemDeltaEvent,
  existing: HostItem,
  context: {
    readonly harnessId: string;
    readonly hasProjectText: boolean;
    readonly deltaBlocked: boolean;
  },
): boolean {
  if (event.kind === "text") {
    if (existing.type !== "agentMessage" || context.hasProjectText || context.deltaBlocked) {
      return false;
    }
    const startsCommentary = existing.phase === "commentary" && event.offset === 0;
    const mayHaveHeartbeat = existing.phase == null || existing.phase === "final_answer";
    if (
      context.harnessId === "codex" &&
      ((startsCommentary && event.delta.startsWith(":")) ||
        (mayHaveHeartbeat && event.delta.includes("<")))
    ) {
      return false;
    }
    if (context.harnessId !== "codex" && event.delta.includes("![")) return false;
    return true;
  }
  if (event.kind === "reasoning") return existing.type === "reasoning";
  if (event.kind === "command") return existing.type === "commandExecution";
  return false;
}

/**
 * Resolve the exact suffix to append for an offset-checked delta.
 * Returns `null` on a gap or mismatched overlap, or a string (possibly empty when fully applied).
 */
export function resolveDeltaAppendText(
  event: ChItemDeltaEvent,
  existing: HostItem,
  trailingWhitespace: string,
  pendingChunks: readonly string[] | undefined,
  allowOverlap: boolean,
): string | null {
  const baseLength =
    event.kind === "command"
      ? existing.type === "commandExecution"
        ? (existing.output ?? "").length
        : -1
      : existing.type === "agentMessage" || existing.type === "reasoning"
        ? existing.text.length + trailingWhitespace.length
        : -1;
  if (baseLength < 0) return null;
  let pendingLength = 0;
  if (pendingChunks) {
    for (const chunk of pendingChunks) pendingLength += chunk.length;
  }
  const localLength = baseLength + pendingLength;
  if (localLength === event.offset) return event.delta;
  if (!allowOverlap || localLength < event.offset) return null;

  const baseText =
    event.kind === "command"
      ? existing.type === "commandExecution"
        ? (existing.output ?? "")
        : ""
      : existing.type === "agentMessage" || existing.type === "reasoning"
        ? existing.text + trailingWhitespace
        : "";
  const currentText = pendingChunks?.length ? baseText + pendingChunks.join("") : baseText;
  const overlap = localLength - event.offset;
  if (overlap >= event.delta.length) {
    return currentText.slice(event.offset, event.offset + event.delta.length) === event.delta
      ? ""
      : null;
  }
  if (currentText.slice(event.offset) !== event.delta.slice(0, overlap)) return null;
  return event.delta.slice(overlap);
}
