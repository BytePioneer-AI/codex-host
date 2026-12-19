import type { WorkspaceArchiveError } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { ArchiveChildrenRequest } from "../contract/slots.ts";
import {
  archiveCandidates,
  runningSubagentsInThreadSubtree,
  unloadedArchiveDescendantCount,
} from "../thread-tree-catalog.ts";

export interface ArchiveSubtreeDeps {
  archiveSession: (
    sessionId: SessionId,
    options?: { readonly stopActivity?: boolean; readonly scope?: "single" | "tree" },
  ) => Promise<void>;
  archivedSessionIds: () => readonly SessionId[];
  sessionList: () => SessionListState;
}

export interface ArchiveSubtreeOutcome {
  archived: boolean;
  failedChildren: number;
}

/**
 * Extract failed descendant IDs from a Host `session/archive-partial` error, or
 * undefined for any other failure. Matches by error name because client plugin
 * bundles do not share class identity.
 */
export function partialArchiveFailedIds(reason: unknown): readonly string[] | undefined {
  if (!(reason instanceof Error) || reason.name !== "WorkspaceArchiveError") return undefined;
  const { rpcError } = reason as WorkspaceArchiveError;
  if (rpcError.code !== "session/archive-partial") return undefined;
  const details = rpcError.details as { failedSessionIds?: unknown } | undefined;
  if (!Array.isArray(details?.failedSessionIds)) return [];
  return details.failedSessionIds.filter((id): id is string => typeof id === "string");
}

/**
 * Build the parent-archive confirmation payload when either loaded descendants
 * or unloaded server-side delegation descendants exist.
 */
export function buildArchiveChildrenRequest(
  list: SessionListState,
  sessionId: SessionId,
  archived: ReadonlySet<SessionId>,
): ArchiveChildrenRequest | null {
  const children = archiveCandidates(list, sessionId, archived);
  const unloadedCount = unloadedArchiveDescendantCount(list, sessionId, archived);
  if (!children.length && unloadedCount === 0) return null;
  return {
    sessionId,
    title: list.byId[sessionId]?.displayTitle ?? sessionId,
    children,
    ...(unloadedCount > 0 ? { unloadedCount } : {}),
  };
}

/**
 * Archive a session and, when `includeChildren` is true, delegate full tree
 * archival to the server (`scope: "tree"`) so descendants outside the loaded
 * sidebar page are archived too. Any remaining loaded candidates not handled by
 * the server delegation tree (for example unpinned fork children) are archived
 * individually without double-counting server-reported partial failures.
 */
export async function archiveParentWithChildren(
  deps: ArchiveSubtreeDeps,
  sessionId: SessionId,
  children: readonly SessionId[],
  options: { readonly stopActivity?: boolean; readonly includeChildren?: boolean } = {},
): Promise<ArchiveSubtreeOutcome> {
  const stopActivity = options.stopActivity === true;
  const includeChildren = options.includeChildren ?? children.length > 0;
  const serverFailedIds = new Set<string>();
  let failedChildren = 0;
  let partialArchive = false;
  try {
    await deps.archiveSession(sessionId, {
      stopActivity,
      ...(includeChildren ? { scope: "tree" } : {}),
    });
  } catch (reason: unknown) {
    const failedIds = partialArchiveFailedIds(reason);
    if (failedIds === undefined) throw reason;
    partialArchive = true;
    for (const id of failedIds) serverFailedIds.add(id);
    failedChildren = Math.max(1, serverFailedIds.size);
  }
  const archived = partialArchive || deps.archivedSessionIds().includes(sessionId);
  if (includeChildren) {
    for (const child of children) {
      if (serverFailedIds.has(child) || deps.archivedSessionIds().includes(child)) {
        continue;
      }
      try {
        const list = deps.sessionList();
        if (list.byId[child]?.running || runningSubagentsInThreadSubtree(list, child, []).length)
          throw new Error("Child Session is active");
        await deps.archiveSession(child);
      } catch {
        failedChildren++;
      }
    }
  }
  return { archived, failedChildren };
}
