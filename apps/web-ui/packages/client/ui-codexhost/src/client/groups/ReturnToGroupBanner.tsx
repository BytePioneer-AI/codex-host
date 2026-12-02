/** Compact `← Back to Group` return pill shown atop a member's native Thread when jumped from a Group Chat. */
import { useSyncExternalStore, type ReactNode } from "react";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import { IconCloseOutlineRegular } from "@deepseek-ai/dsh-client-ui-primitives";
import { GroupAvatarStack } from "./GroupAvatarStack.tsx";
import type { GroupStore } from "./store.ts";
import css from "./ReturnToGroupBanner.module.css";

export interface ReturnToGroupBannerFace {
  readonly groupStore: GroupStore;
}

export function ReturnToGroupBanner({
  sessionId,
  groupStore,
  t,
}: PropsRuntime<"conversation.header.notice"> &
  ReturnToGroupBannerFace &
  PropsLocale<"codexhostGroups">): ReactNode {
  const state = useSyncExternalStore(
    (fn) => groupStore.store.subscribe(fn),
    () => groupStore.store.getSnapshot(),
  );

  if (state.returnToGroupRoomId === null || sessionId === undefined) return null;
  if (state.returnToGroupThreadId !== null && state.returnToGroupThreadId !== sessionId) {
    return null;
  }

  const room = state.rooms.find((item) => item.roomId === state.returnToGroupRoomId);
  if (room === undefined) return null;

  return (
    <div className={css.banner} role="navigation" data-return-to-group={room.roomId}>
      <button type="button" className={css.pill} onClick={() => groupStore.returnToGroup()}>
        <GroupAvatarStack members={room.members} size="xs" />
        <span className={css.label}>{t("returnBanner.back", { title: room.title })}</span>
      </button>
      <button
        type="button"
        className={css.dismiss}
        aria-label={t("returnBanner.dismiss")}
        onClick={() => groupStore.clearReturnToGroup()}
      >
        <IconCloseOutlineRegular size={12} />
      </button>
    </div>
  );
}
