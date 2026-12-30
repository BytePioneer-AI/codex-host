import type { GroupRoom } from "@codexhost/shared-contracts";
import { IconWarningOutlineRegular } from "@deepseek-ai/dsh-client-ui-primitives";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import type { GroupStore } from "./store.ts";
import css from "./GroupChatPage.module.css";

export function GroupReplyWarning({
  room,
  groupStore,
  t,
}: {
  readonly room: GroupRoom;
  readonly groupStore: GroupStore;
  readonly t: TranslateNS<"codexhostGroups">;
}) {
  const member = room.members.find((m) => m.memberId === room.unmentionedMemberId);
  if (
    !member ||
    member.status !== "active" ||
    !member.replyFailure ||
    member.replyFailure.count < 2
  )
    return null;
  return (
    <div className={css.needsYouBar} role="status">
      <div className={css.needsYouItem}>
        <div className={css.needsYouInfo}>
          <IconWarningOutlineRegular size={14} style={{ flex: "none" }} />
          <span className={css.needsYouMemberName}>
            {t("member.replyWarning", {
              name: member.displayName,
              count: member.replyFailure.count,
            })}
          </span>
        </div>
        {!member.hostId && !room.remote && (
          <button
            type="button"
            className={css.needsYouAction}
            onClick={() => groupStore.jumpToMemberThread(room.roomId, member.threadId)}
          >
            {t("member.openThread")}
          </button>
        )}
      </div>
    </div>
  );
}
