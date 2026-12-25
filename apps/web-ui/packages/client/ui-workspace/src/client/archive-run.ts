/** Archive a Session, cascading to its loaded descendants when the Host serves a tree write. */
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { WorkspaceArchiveError } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { RowToast } from "./contract/slots.ts";
import { runningSubagentsInThreadSubtree } from "./thread-tree-catalog.ts";

/** Host calls and projections `runArchiveSession` reports through. */
export interface ArchiveRunnerDeps {
  archiveSession(
    sessionId: SessionId,
    options?: { readonly stopActivity?: boolean; readonly scope?: "single" | "tree" },
  ): Promise<{ readonly failedSessionIds?: readonly SessionId[] }>;
  archivedSessionIds(): readonly SessionId[];
  sessions(): SessionListState;
  notify(toast: RowToast): void;
}

/**
 * Failed descendant count carried by a `session/archive-partial` failure;
 * missing or malformed details count as zero.
 */
function partialArchiveFailedChildren(details: unknown): number {
  if (typeof details !== "object" || details === null || !("failedSessionIds" in details)) return 0;
  const failed = (details as { failedSessionIds?: unknown }).failedSessionIds;
  return Array.isArray(failed) ? failed.length : 0;
}

/**
 * Archive one Session (and its loaded descendants with `scope: "tree"`), then
 * report the outcome. A Host without the tree cascade answers
 * `session/archive-invalid` and takes the per-Session loop; a remote Peer that
 * archived the root but left descendants answers `session/archive-partial`,
 * whose failed descendant count is reported without another write. Any other
 * failure rejects to the caller.
 */
export async function runArchiveSession(
  deps: ArchiveRunnerDeps,
  sessionId: SessionId,
  children: readonly SessionId[],
  stopActivity = false,
): Promise<void> {
  let failedChildren = 0;
  try {
    const result = await deps.archiveSession(sessionId, {
      stopActivity,
      ...(children.length ? { scope: "tree" as const } : {}),
    });
    failedChildren = result.failedSessionIds?.length ?? 0;
  } catch (reason) {
    if (!(reason instanceof Error) || reason.name !== "WorkspaceArchiveError") throw reason;
    const { rpcError } = reason as WorkspaceArchiveError;
    const code: string = rpcError.code;
    if (code === "session/archive-invalid") {
      await deps.archiveSession(sessionId, { stopActivity });
      for (const child of children) {
        if (deps.archivedSessionIds().includes(child)) continue;
        try {
          const list = deps.sessions();
          if (list.byId[child]?.running || runningSubagentsInThreadSubtree(list, child, []).length)
            throw new Error("Child Session is active");
          await deps.archiveSession(child);
        } catch {
          failedChildren++;
        }
      }
    } else if (code === "session/archive-partial") {
      failedChildren = partialArchiveFailedChildren(rpcError.details);
    } else {
      throw reason;
    }
  }
  const archived = deps.archivedSessionIds().includes(sessionId);
  deps.notify(
    archived
      ? { kind: stopActivity ? "stoppedAndArchived" : "archived", sessionId, failedChildren }
      : { kind: "deleted", ...(failedChildren > 0 ? { failedChildren } : {}) },
  );
}
