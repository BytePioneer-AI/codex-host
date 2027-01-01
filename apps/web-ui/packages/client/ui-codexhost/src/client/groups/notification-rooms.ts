import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import { createSnapshotStore, type ObservableSnapshot } from "@deepseek-ai/dsh-client-store";
import type { SessionStatusSnapshot } from "@deepseek-ai/dsh-client-ui-session/client";
import type { GroupRoom } from "@codexhost/shared-contracts";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { BadgeRoomStatus } from "../shell-badge.ts";
import { hasUnreadGroupMessages, roomTimestampMs } from "./derive.ts";
import { groupThreadTarget } from "./subsessions.ts";
import type { GroupStoreCore, GroupStoreState } from "./store-core.ts";

export function isWindowFocused(): boolean {
  return (
    typeof document === "undefined" ||
    (document.visibilityState === "visible" && document.hasFocus())
  );
}

export function isRoomRunning(
  room: GroupRoom,
  sessionList?: SessionListState,
  statuses?: SessionStatusSnapshot,
): boolean {
  if ((room.pendingWakes?.length ?? 0) > 0 || (room.steerTargets?.length ?? 0) > 0) return true;
  if (sessionList === undefined && statuses === undefined) return false;
  for (const member of room.members) {
    if (member.status === "removed") continue;
    const target = groupThreadTarget(room, member.threadId);
    if (target === undefined) continue;
    const sessionId = target as SessionId;
    const status = statuses?.get(sessionId);
    const summary = sessionList?.byId[sessionId];
    if ((status?.running ?? summary?.running) === true) return true;
  }
  return false;
}

/** Shell and mobile can subscribe before the group plugin mounts, even with the sidebar hidden. */
export function createNotificationRooms() {
  const rooms = createSnapshotStore<readonly BadgeRoomStatus[]>([]);
  function bind(
    groups: GroupStoreCore,
    sessionsList?: ObservableSnapshot<SessionListState>,
    sessionStatuses?: ObservableSnapshot<SessionStatusSnapshot>,
  ) {
    let previous:
      | (Pick<GroupStoreState, "rooms" | "lastReadSeqByRoom" | "activeRoomId"> & {
          readonly sessions?: SessionListState | undefined;
          readonly statuses?: SessionStatusSnapshot | undefined;
        })
      | undefined;
    let lastSerialized: string | undefined;
    const sync = () => {
      const state = groups.store.getSnapshot();
      const sessions = sessionsList?.getSnapshot();
      const statuses = sessionStatuses?.getSnapshot();
      if (
        previous?.rooms === state.rooms &&
        previous.lastReadSeqByRoom === state.lastReadSeqByRoom &&
        previous.activeRoomId === state.activeRoomId &&
        previous.sessions === sessions &&
        previous.statuses === statuses
      )
        return;
      previous = {
        rooms: state.rooms,
        lastReadSeqByRoom: state.lastReadSeqByRoom,
        activeRoomId: state.activeRoomId,
        sessions,
        statuses,
      };
      const next = state.rooms.map((room) => ({
        roomId: room.roomId,
        title: room.title,
        updatedAt: roomTimestampMs(room.updatedAt),
        unread: hasUnreadGroupMessages(room, state.lastReadSeqByRoom[room.roomId]),
        running: isRoomRunning(room, sessions, statuses),
      }));
      const serialized = JSON.stringify(next);
      if (serialized === lastSerialized) return;
      lastSerialized = serialized;
      rooms.set(next);
    };
    const onFocus = () => {
      const state = groups.store.getSnapshot();
      const id = state.activeRoomId ?? state.rooms[0]?.roomId;
      if (id && isWindowFocused() && groups.isViewingRoom(id)) groups.markGroupRoomsRead([id]);
    };
    const offs = [groups.store.subscribe(sync)];
    if (sessionsList) offs.push(sessionsList.subscribe(sync));
    if (sessionStatuses) offs.push(sessionStatuses.subscribe(sync));
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    sync();
    return () => {
      for (const off of offs) off();
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
      lastSerialized = undefined;
      rooms.set([]);
    };
  }
  return { rooms, bind };
}
