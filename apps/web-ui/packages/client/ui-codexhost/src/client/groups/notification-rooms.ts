import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import type { BadgeRoomStatus } from "../shell-badge.ts";
import { hasUnreadGroupMessages, roomTimestampMs } from "./derive.ts";
import type { GroupStoreCore, GroupStoreState } from "./store-core.ts";

export function isWindowFocused(): boolean {
  return (
    typeof document === "undefined" ||
    (document.visibilityState === "visible" && document.hasFocus())
  );
}

/** Shell and mobile can subscribe before the group plugin mounts, even with the sidebar hidden. */
export function createNotificationRooms() {
  const rooms = createSnapshotStore<readonly BadgeRoomStatus[]>([]);
  function bind(groups: GroupStoreCore) {
    let previous: Pick<GroupStoreState, "rooms" | "lastReadSeqByRoom" | "activeRoomId"> | undefined;
    const sync = () => {
      const state = groups.store.getSnapshot();
      if (
        previous?.rooms === state.rooms &&
        previous.lastReadSeqByRoom === state.lastReadSeqByRoom &&
        previous.activeRoomId === state.activeRoomId
      )
        return;
      previous = {
        rooms: state.rooms,
        lastReadSeqByRoom: state.lastReadSeqByRoom,
        activeRoomId: state.activeRoomId,
      };
      rooms.set(
        state.rooms.map((room) => ({
          roomId: room.roomId,
          title: room.title,
          updatedAt: roomTimestampMs(room.updatedAt),
          unread: hasUnreadGroupMessages(room, state.lastReadSeqByRoom[room.roomId]),
        })),
      );
    };
    const onFocus = () => {
      const state = groups.store.getSnapshot();
      const id = state.activeRoomId ?? state.rooms[0]?.roomId;
      if (id && isWindowFocused() && groups.isViewingRoom(id)) groups.markGroupRoomsRead([id]);
    };
    const off = groups.store.subscribe(sync);
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    sync();
    return () => {
      off();
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
      rooms.set([]);
    };
  }
  return { rooms, bind };
}
