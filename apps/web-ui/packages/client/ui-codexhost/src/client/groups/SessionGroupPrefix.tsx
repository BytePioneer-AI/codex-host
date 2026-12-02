/** Lightweight `GroupName /` prefix rendered in sidebar session rows for active Group Chat member Threads. */
import { useSyncExternalStore, type ReactNode } from "react";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { GroupStore } from "./store.ts";
import css from "./SessionGroupPrefix.module.css";

export function SessionGroupPrefix({
  sessionId,
  groupStore,
}: {
  readonly sessionId: SessionId;
  readonly groupStore: GroupStore;
}): ReactNode {
  const roomTitle = useSyncExternalStore(
    (fn) => groupStore.store.subscribe(fn),
    () => {
      const snapshot = groupStore.store.getSnapshot();
      if (!snapshot.showInSidebar) return null;
      for (const room of snapshot.rooms) {
        if (
          room.members.some(
            (member) => member.threadId === sessionId && member.status !== "removed",
          )
        ) {
          return room.title;
        }
      }
      return null;
    },
  );
  if (!roomTitle) return null;
  return (
    <span data-group-prefix="" className={css.prefix} title={roomTitle}>
      <span className={css.name}>{roomTitle}</span>
      <span className={css.slash} aria-hidden="true">
        /
      </span>
    </span>
  );
}
