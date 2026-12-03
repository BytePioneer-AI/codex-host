/** Lightweight `GroupName /` prefix rendered in sidebar session rows for active Group Chat member Threads. */
import { useSyncExternalStore, type ReactNode } from "react";
import type { GroupRoom } from "@codexhost/shared-contracts";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { GroupStore } from "./store.ts";
import css from "./SessionGroupPrefix.module.css";

export function resolveSessionGroupPrefixRoom(
  rooms: readonly GroupRoom[],
  sessionId: SessionId,
  showInSidebar: boolean,
): GroupRoom | null {
  if (!showInSidebar) return null;
  for (const room of rooms) {
    if (
      room.members.some((member) => member.threadId === sessionId && member.status !== "removed")
    ) {
      return room;
    }
  }
  return null;
}

export function SessionGroupPrefix({
  sessionId,
  groupStore,
}: {
  readonly sessionId: SessionId;
  readonly groupStore: GroupStore;
}): ReactNode {
  const getRoom = (): GroupRoom | null => {
    const snapshot = groupStore.store.getSnapshot();
    return resolveSessionGroupPrefixRoom(snapshot.rooms, sessionId, snapshot.showInSidebar);
  };
  const room = useSyncExternalStore((fn) => groupStore.store.subscribe(fn), getRoom, getRoom);
  if (room === null || room.title.length === 0) return null;
  return (
    <span
      data-group-prefix=""
      data-group-room-id={room.roomId}
      className={css.prefix}
      title={room.title}
    >
      <span className={css.name}>{room.title}</span>
      <span className={css.slash} aria-hidden="true">
        /
      </span>
    </span>
  );
}
