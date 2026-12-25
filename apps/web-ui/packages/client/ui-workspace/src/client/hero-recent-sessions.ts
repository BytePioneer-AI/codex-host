/**
 * Pure derivation for the Hero "Continue where you left off" resume list.
 * Reuses the existing Session and Workspace snapshots with no extra RPCs.
 */
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { WorkspaceView } from "@deepseek-ai/dsh-api-workspace-controller/client";
import { workspaceDisplayTitle } from "@deepseek-ai/dsh-api-workspace-controller/default-workspace";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { orderByRecency, threadTreeParentOf, workspaceLabel } from "./tree.ts";

/** Maximum recent Sessions displayed beneath the Hero composer. */
export const HERO_RECENT_LIMIT = 3;

export interface HeroRecentItem {
  readonly id: SessionId;
  readonly title: string;
  readonly projectName: string | undefined;
  readonly updatedAt: number;
}

/**
 * Derive at most {@link limit} recent non-blank, unarchived top-level Sessions
 * from existing client stores, newest first.
 */
export function selectHeroRecentSessions(
  list: SessionListState,
  workspaces: readonly WorkspaceView[],
  archivedSessionIds: readonly SessionId[],
  defaultWorkspaceName: string,
  limit = HERO_RECENT_LIMIT,
): HeroRecentItem[] {
  if (limit <= 0) return [];
  const archived = new Set(archivedSessionIds);
  const workspaceBySession = new Map<SessionId, string>();
  for (const workspace of workspaces) {
    const label = workspaceDisplayTitle(workspace.title, defaultWorkspaceName).trim();
    if (label === "") continue;
    for (const id of workspace.sessionIds) {
      if (!workspaceBySession.has(id)) {
        workspaceBySession.set(id, label);
      }
    }
  }

  const candidateIds = Object.values(list.byId)
    .filter((summary) => {
      if (summary.blank || summary.origin === "subagent") return false;
      if (archived.has(summary.id)) return false;
      if (threadTreeParentOf(summary, list) !== null) return false;
      return true;
    })
    .map((summary) => summary.id);

  const orderedIds = orderByRecency(candidateIds, list.byId).slice(0, limit);
  return orderedIds.map((id) => {
    const summary = list.byId[id]!;
    const title = (summary.title?.trim() || summary.displayTitle?.trim() || "").trim();
    const projectName = workspaceBySession.get(id) ?? (workspaceLabel(summary.cwd) || undefined);
    return {
      id,
      title,
      projectName,
      updatedAt: summary.updatedAt,
    };
  });
}
