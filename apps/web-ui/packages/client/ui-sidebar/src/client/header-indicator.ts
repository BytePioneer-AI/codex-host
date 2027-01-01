import type { SessionSummary } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SidebarGroupRoomItem } from "@deepseek-ai/dsh-client-ui-workspace/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";

export function headerIndicator(
  sessions: readonly Pick<SessionSummary, "id" | "blank" | "retainedBy">[],
  statuses: ReadonlyMap<SessionId, { completionUnread: boolean; pendingInteraction?: unknown }>,
  archived: readonly SessionId[],
  rooms: readonly Pick<SidebarGroupRoomItem, "hasUnreadMessages">[],
): "warning" | "done" | undefined {
  let unread = false;
  for (const { id, blank, retainedBy } of sessions) {
    if (blank || (retainedBy.mainView ?? 0) > 0 || archived.includes(id)) continue;
    const status = statuses.get(id);
    if (status?.pendingInteraction !== undefined) return "warning";
    if (status?.completionUnread) unread = true;
  }
  return unread || rooms.some((room) => room.hasUnreadMessages) ? "done" : undefined;
}
