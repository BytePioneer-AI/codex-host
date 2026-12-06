import type { JsonObject } from "@codexhost/protocol-core";

function isItem(item: unknown): item is JsonObject {
  return typeof item === "object" && item !== null && !Array.isArray(item);
}

/** True when a Turn contains follow-up user messages (e.g. a private native steer). */
export function isSteeredGroupTurn(items: readonly unknown[]): boolean {
  let userMessages = 0;
  for (const item of items) {
    if (isItem(item) && item.type === "userMessage" && ++userMessages > 1) return true;
  }
  return false;
}

/** Use only public-facing assistant items, not reasoning, commentary, or tool items. */
export function groupFinalText(items: readonly unknown[]): string | undefined {
  let final: string | undefined;
  let unphased: string | undefined;
  let userMessages = 0;
  for (const item of items) {
    if (!isItem(item)) continue;
    // A user may steer an existing Turn from its native Thread. Its reply is private.
    if (item.type === "userMessage" && ++userMessages > 1) return undefined;
    if (item.type !== "agentMessage" || typeof item.text !== "string" || !item.text.trim())
      continue;
    if (item.phase === "final_answer" || item.phase === "final") final = item.text;
    else if (item.phase == null) unphased = item.text;
  }
  return final ?? unphased;
}
