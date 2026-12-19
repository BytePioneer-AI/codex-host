/**
 * The complete account memberships a Pin order write reconciles against,
 * derived from the same Host snapshots the browser orders by, so the
 * UiWorkspace service can complete the write without the browser in the loop.
 */
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { WorkspaceView } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import {
  threadTreeOrderSource,
  workspaceTreeMembers,
  type ThreadTreeOrder,
} from "./thread-tree-order.ts";
import { owningGroupKey, type SessionRowState, UNGROUPED_KEY } from "./tree.ts";

/** What `pinSessionOrder` reconciles a pinned Session's accounts against. */
export interface PinOrderSource {
  members: Readonly<Record<string, readonly SessionId[]>>;
  summaries: SessionListState["byId"];
  rowState: Pick<SessionRowState, "pinnedSessionIds" | "archivedSessionIds">;
}

/**
 * Every account's complete membership: each Workspace and Ungrouped. A
 * Workspace's members are the roots the browser lists there, including the root of a tree
 * shown through a delegated child, so a pin write keeps that root's saved slot.
 * @param workspaces - current Host Workspaces.
 * @param list - current Session list snapshot.
 * @param rowState - registry-global pin and archive sets.
 * @returns the order source for one pin write.
 */
export function pinOrderSource(
  workspaces: readonly WorkspaceView[],
  list: SessionListState,
  rowState: PinOrderSource["rowState"] & Partial<Pick<SessionRowState, "archivedFilter">>,
  precomputedTreeOrder?: ThreadTreeOrder,
): PinOrderSource {
  const treeOrder =
    precomputedTreeOrder ??
    threadTreeOrderSource(list, {
      ...rowState,
      archivedFilter: rowState.archivedFilter ?? "default",
    });
  const rootMembers = (ids: readonly SessionId[]) =>
    ids.filter((id) => list.byId[id] === undefined || treeOrder.rootIds.has(id));
  const accounted = new Set(workspaces.flatMap((workspace) => workspace.sessionIds));
  return {
    members: Object.fromEntries([
      ...workspaces.map(
        (workspace) =>
          [
            workspace.workspaceId,
            workspaceTreeMembers(workspace.sessionIds, treeOrder).memberIds,
          ] as const,
      ),
      [
        UNGROUPED_KEY,
        rootMembers([...new Set([...list.ids, ...rowState.archivedSessionIds])]).filter(
          (id) => !accounted.has(id),
        ),
      ],
    ]),
    summaries: treeOrder.summaries,
    rowState,
  };
}

/**
 * The account a pinned Session leads: its owning Workspace group (or Ungrouped).
 * @param workspaces - current Host Workspaces.
 * @param sessionId - the Session being pinned.
 * @returns the account keys `pinSessionOrder` fronts.
 */
export function pinOrderAccounts(
  workspaces: readonly WorkspaceView[],
  sessionId: SessionId,
): readonly string[] {
  return [owningGroupKey(workspaces, sessionId)];
}
