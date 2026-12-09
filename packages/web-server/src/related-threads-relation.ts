/**
 * Unified classification, visibility, and direct-relationship rules for hidden related Threads
 * (direct native/external subagents and persistent attached Desktop Side Chats).
 *
 * Reused identically across directory listing, probe, read, follow, and `ch-sessions.ts`
 * targeted `session/list({ sessionId })` anti-pollution guards.
 */
import {
  RELATED_THREAD_HIDDEN_ERROR_CODE,
  isArchivedOfficialThread,
  type RelatedThreadKind,
  type RelatedThreadTarget,
} from "@codexhost/shared-contracts";
import type { ChThread } from "./ch-thread-view.ts";
import { isRecord, nonEmptyString } from "./collab-tool-normalize.ts";
import { RpcError } from "./transport.ts";

export const LOCAL_HOST_ID = "local";

/** Direct spawn source kind used when listing parent-scoped subagents. */
export const SUBAGENT_LIST_SOURCE_KINDS = ["subAgentThreadSpawn"] as const;

const INTERNAL_NON_SPAWN_THREAD_SOURCES = new Set([
  "subAgentReview",
  "subAgentCompact",
  "subAgentOther",
  "guardian_review",
  "guardian",
  "memory_consolidation",
]);

/** Extract direct parent ID from `source.subAgent.thread_spawn.parent_thread_id` if present. */
export function extractSpawnParentThreadId(source: unknown): string | undefined {
  if (!isRecord(source)) return undefined;
  const subAgent = source.subAgent;
  if (!isRecord(subAgent)) return undefined;
  const spawn = subAgent.thread_spawn;
  if (!isRecord(spawn)) return undefined;
  return nonEmptyString(spawn.parent_thread_id);
}

/** Check whether a Thread carries an internal non-spawn subagent marker (guardian/review/compact/etc.). */
export function isInternalNonSpawnSubagent(
  thread: Pick<ChThread, "source" | "threadSource">,
): boolean {
  if (
    typeof thread.threadSource === "string" &&
    INTERNAL_NON_SPAWN_THREAD_SOURCES.has(thread.threadSource)
  ) {
    return true;
  }
  if (typeof thread.source === "string") {
    return INTERNAL_NON_SPAWN_THREAD_SOURCES.has(thread.source);
  }
  if (isRecord(thread.source) && thread.source.subAgent !== undefined) {
    const subAgent = thread.source.subAgent;
    if (typeof subAgent === "string") {
      // e.g. "review", "compact", "memory_consolidation", "guardian"
      return subAgent !== "thread_spawn";
    }
    if (isRecord(subAgent)) {
      if (isRecord(subAgent.thread_spawn)) return false;
      // e.g. { other: "guardian" }, { other: "guardian_review" }, { review: ... }, etc.
      return true;
    }
    return true;
  }
  return false;
}

/** Check whether a Thread carries any subagent source marker (spawn or internal). */
export function hasSubagentSource(thread: Pick<ChThread, "source" | "threadSource">): boolean {
  if (
    typeof thread.threadSource === "string" &&
    (thread.threadSource === "subAgent" ||
      thread.threadSource === "subagent" ||
      thread.threadSource === "subAgentThreadSpawn" ||
      INTERNAL_NON_SPAWN_THREAD_SOURCES.has(thread.threadSource))
  ) {
    return true;
  }
  if (typeof thread.source === "string") {
    return (
      thread.source.toLowerCase().startsWith("subagent") ||
      INTERNAL_NON_SPAWN_THREAD_SOURCES.has(thread.source)
    );
  }
  if (isRecord(thread.source) && thread.source.subAgent !== undefined) {
    return true;
  }
  return false;
}

/** True only when the Thread explicitly marks a direct `thread_spawn` subagent (not guardian/review/compact). */
export function hasDirectSpawnMarker(thread: Pick<ChThread, "source" | "threadSource">): boolean {
  if (isInternalNonSpawnSubagent(thread)) return false;
  if (extractSpawnParentThreadId(thread.source) !== undefined) return true;
  if (thread.threadSource === "subAgentThreadSpawn") return true;
  if (
    isRecord(thread.source) &&
    isRecord(thread.source.subAgent) &&
    isRecord(thread.source.subAgent.thread_spawn)
  ) {
    return true;
  }
  return false;
}

export function sourceKindLabel(thread: Pick<ChThread, "source" | "threadSource">): string | null {
  if (typeof thread.threadSource === "string" && thread.threadSource.length > 0) {
    return thread.threadSource;
  }
  if (typeof thread.source === "string" && thread.source.length > 0) {
    return thread.source;
  }
  if (isRecord(thread.source) && isRecord(thread.source.subAgent)) {
    if (isRecord(thread.source.subAgent.thread_spawn)) return "subAgentThreadSpawn";
    if (typeof thread.source.subAgent.other === "string") return thread.source.subAgent.other;
    const keys = Object.keys(thread.source.subAgent);
    if (keys[0]) return keys[0];
  }
  if (isRecord(thread.source) && typeof thread.source.subAgent === "string") {
    return thread.source.subAgent;
  }
  return null;
}

export type ThreadVisibilityClassification =
  | { readonly visibility: "ordinary" }
  | {
      readonly visibility: "hidden-unviewable";
      readonly reason:
        "ephemeral" | "internal-subagent" | "relation-conflict" | "unverifiable-subagent";
    }
  | {
      readonly visibility: "viewable";
      readonly kind: RelatedThreadKind;
      readonly parentId: string;
    };

/**
 * Unified 3-way classification for a Thread row:
 * - `"ordinary"`: regular top-level or v0.39.0 delegated Thread (tree parent lives in `threadTreeParent`).
 * - `"hidden-unviewable"`: hidden from the main list AND NOT openable in the right-sidebar viewer
 *   (ephemeral Side Chat, internal guardian/review/compact, orphan subagent, or conflicting metadata).
 * - `"viewable"`: candidate direct spawn subagent or persistent attached Side Chat with a non-empty parentId
 *   (caller still verifies visible parent and current Native Session / host ownership).
 */
export function classifyThreadVisibility(thread: ChThread): ThreadVisibilityClassification {
  const attached = nonEmptyString(thread.attachedToThreadId);
  const directParent = nonEmptyString(thread.parentThreadId);
  const spawnParent = extractSpawnParentThreadId(thread.source);
  const subagentMarked = hasSubagentSource(thread);
  const internalNonSpawn = isInternalNonSpawnSubagent(thread);

  if (thread.ephemeral === true) {
    return { visibility: "hidden-unviewable", reason: "ephemeral" };
  }

  if (directParent !== undefined && spawnParent !== undefined && directParent !== spawnParent) {
    return { visibility: "hidden-unviewable", reason: "relation-conflict" };
  }

  const subagentParent = directParent ?? spawnParent;
  if ((subagentParent !== undefined || subagentMarked) && attached !== undefined) {
    return { visibility: "hidden-unviewable", reason: "relation-conflict" };
  }

  if (internalNonSpawn) {
    return { visibility: "hidden-unviewable", reason: "internal-subagent" };
  }

  if (subagentParent !== undefined || subagentMarked) {
    if (subagentParent === undefined || subagentParent === thread.id) {
      return {
        visibility: "hidden-unviewable",
        reason: subagentParent === thread.id ? "relation-conflict" : "unverifiable-subagent",
      };
    }
    if (!hasDirectSpawnMarker(thread)) {
      return { visibility: "hidden-unviewable", reason: "unverifiable-subagent" };
    }
    return { visibility: "viewable", kind: "subagent", parentId: subagentParent };
  }

  if (attached !== undefined) {
    if (attached === thread.id) {
      return { visibility: "hidden-unviewable", reason: "relation-conflict" };
    }
    return { visibility: "viewable", kind: "sidechat", parentId: attached };
  }

  return { visibility: "ordinary" };
}

/**
 * Throw a structured hidden-related-thread error when a targeted `session/list({ sessionId })`
 * hits ANY hidden Thread (viewable or unviewable) so it never leaks into `ChSessions.rows`.
 * Ordinary visible sessions — including v0.39.0 delegated Threads whose parent lives only in
 * `codexhost/thread/tree/read` (`threadTreeParent`) — pass through untouched.
 */
export function guardHiddenDirectSessionLookup(thread: ChThread): void {
  const classification = classifyThreadVisibility(thread);
  if (classification.visibility === "ordinary") return;
  if (classification.visibility === "hidden-unviewable") {
    throw new RpcError(
      RELATED_THREAD_HIDDEN_ERROR_CODE,
      "This Thread is hidden from the main conversation list and cannot be opened directly.",
      {
        relatedThread: null,
        reason: classification.reason,
      },
    );
  }
  throw new RpcError(
    RELATED_THREAD_HIDDEN_ERROR_CODE,
    "This Thread is hidden from the main list and must be viewed from its parent conversation.",
    {
      relatedThread: {
        hostId: LOCAL_HOST_ID,
        parentId: classification.parentId,
        childId: thread.id,
        kind: classification.kind,
      } satisfies RelatedThreadTarget,
    },
  );
}

/** Verify whether a Thread's metadata qualifies as a visible main-view parent conversation. */
export function isVisibleMainParentThread(thread: ChThread): boolean {
  if (isArchivedOfficialThread(thread) || thread.ephemeral === true) return false;
  return classifyThreadVisibility(thread).visibility === "ordinary";
}
