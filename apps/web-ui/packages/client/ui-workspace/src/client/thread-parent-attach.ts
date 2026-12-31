/** Shared Thread-parent attachment types and workspace recency helper. */
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { WorkspaceId, WorkspaceView } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";

export type ThreadParentAttachOutcome =
  "attached" | "unchanged" | "cycle" | "peerForbidden" | "unsupported" | "failed";

export type ThreadParentAttachHandler = (
  sessionId: SessionId,
  parentSessionId: SessionId,
) => Promise<ThreadParentAttachOutcome>;

export interface ThreadParentAttachCapability {
  /** Register the Host-backed handler that attaches a local Session under a target parent Session. */
  setThreadParentAttachHandler?(handler: ThreadParentAttachHandler): () => void;
  /** Attach a local Session under a target parent Session when a handler is registered. */
  attachThreadParent?(
    sessionId: SessionId,
    parentSessionId: SessionId,
  ): Promise<ThreadParentAttachOutcome>;
}

/** Stable tie-breaking follows Host Workspace order. */
export function recentWorkspace(
  workspaces: readonly WorkspaceView[],
  sessions: SessionListState["byId"],
): WorkspaceId | undefined {
  let selected: WorkspaceId | undefined;
  let selectedTime = Number.NEGATIVE_INFINITY;
  for (const workspace of workspaces) {
    let latest = Number.NEGATIVE_INFINITY;
    for (const sessionId of workspace.sessionIds) {
      const session = sessions[sessionId];
      if (session !== undefined) latest = Math.max(latest, session.updatedAt);
    }
    if (latest === Number.NEGATIVE_INFINITY) latest = Date.parse(workspace.createdAt);
    if (selected === undefined || latest > selectedTime) {
      selected = workspace.workspaceId;
      selectedTime = latest;
    }
  }
  return selected;
}
