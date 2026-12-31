import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import { threadTreeParentOf } from "../tree.ts";

export type RowDropZone = "before" | "after" | "under";

/** Outer band (top/bottom 25%) stays reorder; middle 50% nests under the target session. */
const REORDER_EDGE_RATIO = 0.25;

/**
 * Resolve which drop zone a pointer falls into over a sidebar session row.
 * When reorder and nest are both active on the row, the outer 25% edges reorder
 * and the middle 50% nests under the target. When only one applies, the full row
 * serves that action.
 */
export function rowDropZone(
  clientY: number,
  rect: { readonly top: number; readonly height: number },
  allowReorder: boolean,
  allowNest: boolean,
): RowDropZone | null {
  if (!allowReorder && !allowNest) return null;
  if (!allowReorder) return "under";
  if (rect.height <= 0) return allowNest ? "under" : "after";
  const fraction = (clientY - rect.top) / rect.height;
  if (allowNest && fraction >= REORDER_EDGE_RATIO && fraction <= 1 - REORDER_EDGE_RATIO) {
    return "under";
  }
  return fraction < 0.5 ? "before" : "after";
}

function isLocalNestableSummary(
  summary: SessionListState["byId"][SessionId] | undefined,
  archivedSet: ReadonlySet<SessionId>,
): boolean {
  if (summary === undefined || summary.blank === true) return false;
  if (archivedSet.has(summary.id)) return false;
  if (summary.origin === "subagent") return false;
  if (
    summary.projectionValues?.remoteHost != null ||
    String(summary.id).startsWith("web-remote:")
  ) {
    return false;
  }
  return true;
}

/** Whether a sidebar session row can start a drag-to-nest gesture. */
export function canDragSessionForNest(params: {
  readonly sessionId: SessionId;
  readonly list: SessionListState;
  readonly archivedSet: ReadonlySet<SessionId>;
}): boolean {
  return isLocalNestableSummary(params.list.byId[params.sessionId], params.archivedSet);
}

/**
 * Whether `sourceId` can be dropped directly under `targetId`.
 * Rejects self, blank/archived/remote/subagent rows, no-op drops onto the
 * current direct parent, and any drop that would create a cycle.
 */
export function canAttachSessionToParent(params: {
  readonly sourceId: SessionId;
  readonly targetId: SessionId;
  readonly list: SessionListState;
  readonly archivedSet: ReadonlySet<SessionId>;
  readonly sectionedSet?: ReadonlySet<SessionId>;
}): boolean {
  const { sourceId, targetId, list, archivedSet, sectionedSet } = params;
  if (sourceId === targetId) return false;
  const source = list.byId[sourceId];
  const target = list.byId[targetId];
  if (!isLocalNestableSummary(source, archivedSet)) return false;
  if (!isLocalNestableSummary(target, archivedSet)) return false;

  // Already a direct child of this target (and not lifted into a custom section): no-op.
  const currentParent = source !== undefined ? threadTreeParentOf(source, list) : null;
  if (currentParent === targetId && !sectionedSet?.has(sourceId)) return false;

  // Walk up from targetId to ensure sourceId is not already an ancestor (prevent cycles).
  const visited = new Set<SessionId>([sourceId]);
  let cursor: SessionId | null = targetId;
  while (cursor !== null) {
    if (visited.has(cursor)) return false;
    visited.add(cursor);
    const current = list.byId[cursor];
    if (current === undefined) break;
    const parent = threadTreeParentOf(current, list);
    cursor = parent === null ? null : SessionId(parent);
  }
  return true;
}
