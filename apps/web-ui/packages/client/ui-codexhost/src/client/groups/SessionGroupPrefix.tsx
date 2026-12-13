/** Current group prefix or read-only former seats on a sidebar session row. */
import { memo, useCallback, useSyncExternalStore, type ReactNode } from "react";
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

export const SessionGroupPrefix = memo(function SessionGroupPrefix({
  sessionId,
  groupStore,
}: {
  readonly sessionId: SessionId;
  readonly groupStore: GroupStore;
}): ReactNode {
  const subscribe = useCallback(
    (fn: () => void) => groupStore.memberPrefixes.subscribe(fn),
    [groupStore],
  );
  const getPrefix = useCallback(
    () => groupStore.memberPrefixes.getSnapshot().get(sessionId),
    [groupStore, sessionId],
  );
  const prefix = useSyncExternalStore(subscribe, getPrefix, getPrefix);
  if (prefix === undefined) return null;
  if ("formerSeats" in prefix) {
    return prefix.formerSeats.map(({ roomId, memberId }) => (
      <span
        key={`${roomId}:${memberId}`}
        data-former-group-room-id={roomId}
        data-former-group-member-id={memberId}
        hidden
        aria-hidden="true"
      />
    ));
  }
  if (prefix.title.length === 0) return null;
  return (
    <span
      data-group-prefix=""
      data-group-room-id={prefix.roomId}
      className={css.prefix}
      title={prefix.title}
    >
      <span className={css.name}>{prefix.title}</span>
      <span className={css.slash} aria-hidden="true">
        /
      </span>
    </span>
  );
});
