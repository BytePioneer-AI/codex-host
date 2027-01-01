import type { GroupMember, GroupRoom } from "@codexhost/shared-contracts";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { ObservableSnapshot } from "@deepseek-ai/dsh-client-store";
import type { SessionStatusSnapshot, UiSession } from "@deepseek-ai/dsh-client-ui-session/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { delegatedSeatOwner, resolveSidebarRoom } from "./subsessions.ts";

function seatRoots(rooms: readonly GroupRoom[]): Map<string, GroupMember> {
  const roots = new Map<string, GroupMember>();
  for (const room of rooms) {
    for (const seat of resolveSidebarRoom(room).seats) {
      for (const id of [seat.threadId, ...seat.formerThreadIds]) {
        roots.set(`${seat.hostId}\0${id}`, seat.member);
      }
    }
  }
  return roots;
}

export function isGroupDelegatedSession(
  sessionId: SessionId,
  rooms: readonly GroupRoom[],
  list: SessionListState,
): boolean {
  const summary = list.byId[sessionId];
  if (!summary?.projectionValues?.threadTreeParent || rooms.length === 0) return false;
  return delegatedSeatOwner(summary, list, seatRoots(rooms)) !== undefined;
}

/** True when `sessionId` is a non-removed group member seat (current or former) or a delegated descendant of one. */
export function isGroupMemberSession(
  sessionId: SessionId,
  rooms: readonly GroupRoom[],
  list: SessionListState,
): boolean {
  if (rooms.length === 0) return false;
  const roots = seatRoots(rooms);
  const summary = list.byId[sessionId];
  if (summary !== undefined) {
    const hostId =
      summary.projectionValues?.threadReference?.hostId ??
      summary.projectionValues?.remoteHost?.hostId ??
      "local";
    if (roots.has(`${hostId}\0${sessionId}`)) return true;
    if (
      summary.projectionValues?.threadTreeParent &&
      delegatedSeatOwner(summary, list, roots) !== undefined
    ) {
      return true;
    }
  }
  for (const room of rooms) {
    for (const seat of resolveSidebarRoom(room).seats) {
      if (seat.threadId === sessionId || seat.formerThreadIds.includes(sessionId)) return true;
    }
  }
  return false;
}

function delegatedUnreadIds(
  rooms: readonly GroupRoom[],
  list: SessionListState,
  archived: readonly SessionId[],
  statuses: SessionStatusSnapshot,
): SessionId[] {
  const candidates: SessionId[] = [];
  for (const [id, status] of statuses) {
    if (
      status.completionUnread &&
      list.byId[id]?.projectionValues?.threadTreeParent &&
      !archived.includes(id)
    ) {
      candidates.push(id);
    }
  }
  if (!candidates.length) return [];
  const roots = seatRoots(rooms);
  return candidates.filter((id) => delegatedSeatOwner(list.byId[id]!, list, roots));
}

export function watchDelegatedUnread(
  groups: ObservableSnapshot<{ readonly rooms: readonly GroupRoom[] }>,
  sessions: ObservableSnapshot<SessionListState>,
  workspaces: ObservableSnapshot<{ readonly archivedSessionIds: readonly SessionId[] }>,
  ui: Pick<UiSession, "sessionStatus" | "markAutomaticCompletionsRead">,
): () => void {
  const sync = () => {
    const rooms = groups.getSnapshot().rooms;
    if (!rooms.length) return;
    const ids = delegatedUnreadIds(
      rooms,
      sessions.getSnapshot(),
      workspaces.getSnapshot().archivedSessionIds,
      ui.sessionStatus.getSnapshot(),
    );
    if (ids.length) ui.markAutomaticCompletionsRead(ids);
  };
  const offs = [groups, sessions, workspaces, ui.sessionStatus].map((source) =>
    source.subscribe(sync),
  );
  sync();
  return () => offs.forEach((off) => off());
}
