/**
 * Pure normalization for native Codex and external Harness `collabAgentToolCall` items.
 * Shared by `ch-thread-view.ts` (inline timeline cards) and `related-threads-history.ts`
 * (read-only right-sidebar projection) without coupling either to `RelatedThreadsService`.
 */
import type { RelatedThreadCollabItem } from "@codexhost/shared-contracts";
import type { ChItem } from "./ch-thread-view.ts";

export const MAX_RELATED_ITEM_TEXT = 64_000;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function truncateText(value: string, limit = MAX_RELATED_ITEM_TEXT): string {
  if (value.length <= limit) return value;
  return `${value.slice(0, limit)}\n… [truncated ${value.length - limit} chars]`;
}

/** Normalize a raw `collabAgentToolCall` item (native Codex or external Harness) into a stable payload. */
export function normalizeCollabAgentToolCall(item: ChItem): RelatedThreadCollabItem {
  const tool = nonEmptyString(item.tool) ?? "spawnAgent";
  const status = nonEmptyString(item.status) ?? "completed";
  const senderThreadId = typeof item.senderThreadId === "string" ? item.senderThreadId : "";
  const receiverThreadIds: string[] = [];
  const seenReceivers = new Set<string>();
  const addReceiver = (value: unknown) => {
    const id = nonEmptyString(value);
    if (id && !seenReceivers.has(id)) {
      seenReceivers.add(id);
      receiverThreadIds.push(id);
    }
  };
  if (Array.isArray(item.receiverThreadIds)) {
    for (const id of item.receiverThreadIds) addReceiver(id);
  }
  if (typeof item.receiverThreadId === "string") {
    addReceiver(item.receiverThreadId);
  }
  const agentsStates = new Map<string, { status: string; message: string | null }>();
  if (isRecord(item.agentsStates)) {
    for (const [id, rawState] of Object.entries(item.agentsStates)) {
      const normalizedId = nonEmptyString(id);
      if (!normalizedId) continue;
      addReceiver(normalizedId);
      if (isRecord(rawState)) {
        const stateStatus = nonEmptyString(rawState.status) ?? "unknown";
        const message =
          typeof rawState.message === "string"
            ? truncateText(rawState.message, 8_000)
            : typeof rawState.resultSummary === "string"
              ? truncateText(rawState.resultSummary, 8_000)
              : null;
        agentsStates.set(normalizedId, { status: stateStatus, message });
      } else {
        agentsStates.set(normalizedId, { status: "unknown", message: null });
      }
    }
  }
  return {
    type: "collabAgentToolCall",
    itemId: item.id,
    tool,
    status,
    senderThreadId,
    receiverThreadIds,
    prompt: typeof item.prompt === "string" ? truncateText(item.prompt, 8_000) : null,
    model: typeof item.model === "string" ? item.model : null,
    reasoningEffort: typeof item.reasoningEffort === "string" ? item.reasoningEffort : null,
    agentsStates: Object.fromEntries(agentsStates),
  };
}

/** Map the official spawn event to the shared collaboration card payload. */
export function normalizeNativeSubAgentSpawn(item: ChItem): RelatedThreadCollabItem | undefined {
  const childId = nonEmptyString(item.agentThreadId);
  if (item.kind !== "started" || !childId || item.agentPath === "/root") return undefined;
  return normalizeCollabAgentToolCall({
    id: item.id,
    type: "collabAgentToolCall",
    tool: "spawnAgent",
    status: "completed",
    receiverThreadIds: [childId],
    model: item.model,
    reasoningEffort: item.reasoningEffort,
  });
}
