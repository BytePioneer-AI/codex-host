/** Compact `← Back to Group` return pill shown atop any active Group Chat member's Thread or delegated descendant. */
import { useCallback, useSyncExternalStore, type ReactNode } from "react";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { HostObservable, PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import {
  IconCloseOutlineRegular,
  IconRefreshOutlineRegular,
  IconWarningOutlineRegular,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { resolveThreadGroupOrigin } from "./derive.ts";
import { GroupAvatarStack } from "./GroupAvatarStack.tsx";
import type { GroupStore } from "./store.ts";
import css from "./ReturnToGroupBanner.module.css";

const NOOP_SUBSCRIBE = () => () => {};
const EMPTY_SESSION_LIST: SessionListState = {
  ids: [],
  byId: {},
  phase: "ready",
  projectionsBySession: {},
};

export interface ReturnToGroupBannerFace {
  readonly groupStore: GroupStore;
  readonly sessionsList?: HostObservable<SessionListState> | undefined;
  readonly retryFailedJoin?: ((threadId: string) => Promise<void>) | undefined;
}

export function ReturnToGroupBanner({
  sessionId,
  groupStore,
  sessionsList,
  retryFailedJoin,
  t,
}: PropsRuntime<"conversation.header.notice"> &
  ReturnToGroupBannerFace &
  PropsLocale<"codexhostGroups">): ReactNode {
  const subscribeGroup = useCallback(
    (fn: () => void) => groupStore.store.subscribe(fn),
    [groupStore],
  );
  const getGroup = useCallback(() => groupStore.store.getSnapshot(), [groupStore]);
  const subscribeSessions = useCallback(
    (fn: () => void) => (sessionsList ? sessionsList.subscribe(fn) : NOOP_SUBSCRIBE()),
    [sessionsList],
  );
  const getSessions = useCallback(
    () => (sessionsList ? sessionsList.getSnapshot() : EMPTY_SESSION_LIST),
    [sessionsList],
  );

  const state = useSyncExternalStore(subscribeGroup, getGroup, getGroup);
  const sessionList = useSyncExternalStore(subscribeSessions, getSessions, getSessions);

  if (sessionId === undefined) return null;

  const sid = String(sessionId);
  const pendingRoomId = state.pendingDraftRooms[sid];
  if (pendingRoomId !== undefined) {
    const pendingRoom = state.rooms.find((r) => r.roomId === pendingRoomId);
    if (pendingRoom !== undefined) {
      const pendingLabel = t("returnBanner.pendingJoin", { title: pendingRoom.title });
      return (
        <div className={css.banner} role="status" data-pending-group-draft={pendingRoom.roomId}>
          <button
            type="button"
            className={css.pill}
            onClick={() => groupStore.openRoom(pendingRoom.roomId)}
          >
            <GroupAvatarStack members={pendingRoom.members} size="xs" />
            <span className={css.label} title={pendingLabel}>
              {pendingLabel}
            </span>
          </button>
          <button
            type="button"
            className={css.dismiss}
            aria-label={t("returnBanner.cancelJoin")}
            onClick={() => groupStore.clearPendingDraftRoom(sessionId)}
          >
            <IconCloseOutlineRegular size={12} />
          </button>
        </div>
      );
    }
  }

  const failedJoin = state.failedDraftJoins[sid];
  if (failedJoin !== undefined) {
    const failedRoom = state.rooms.find((r) => r.roomId === failedJoin.roomId);
    const roomTitle = failedRoom?.title || failedJoin.roomTitle;
    const failedLabel = roomTitle
      ? t("returnBanner.failedJoin", { title: roomTitle })
      : t("returnBanner.failedJoinUnknown");
    return (
      <div
        className={`${css.banner} ${css.bannerError}`}
        role="alert"
        data-failed-group-join={failedJoin.roomId}
      >
        <div className={css.errorInfo} title={failedJoin.errorMessage}>
          <IconWarningOutlineRegular size={14} className={css.errorIcon} />
          <span className={css.errorText}>
            <span className={css.label}>{failedLabel}</span>
            {failedJoin.errorMessage && (
              <span className={css.errorDetail}>{failedJoin.errorMessage}</span>
            )}
          </span>
        </div>
        <div className={css.actions}>
          {retryFailedJoin !== undefined && (
            <button
              type="button"
              className={css.retryButton}
              disabled={failedJoin.retrying}
              data-failed-group-join-retry=""
              onClick={() => {
                void retryFailedJoin(sid);
              }}
            >
              <IconRefreshOutlineRegular size={12} />
              <span>{failedJoin.retrying ? t("returnBanner.retryingJoin") : t("retry")}</span>
            </button>
          )}
          <button
            type="button"
            className={css.dismiss}
            aria-label={t("returnBanner.dismiss")}
            onClick={() => groupStore.clearFailedDraftJoin(sid)}
          >
            <IconCloseOutlineRegular size={12} />
          </button>
        </div>
      </div>
    );
  }

  const preferredRoomId =
    state.returnToGroupRoomId !== null &&
    (state.returnToGroupThreadId === null || state.returnToGroupThreadId === sessionId)
      ? state.returnToGroupRoomId
      : null;

  const origin = resolveThreadGroupOrigin(state.rooms, sessionId, sessionList, preferredRoomId);

  if (origin === undefined) return null;
  const { room, delegatedByMember } = origin;
  if (state.dismissedReturnKeys.includes(`${room.roomId}:${sessionId}`)) return null;

  const backLabel =
    delegatedByMember !== undefined
      ? t("returnBanner.backDelegated", {
          title: room.title,
          member: delegatedByMember.displayName,
        })
      : t("returnBanner.back", { title: room.title });

  return (
    <div
      className={css.banner}
      role="navigation"
      data-return-to-group={room.roomId}
      {...(delegatedByMember !== undefined
        ? { "data-return-delegated-by": delegatedByMember.memberId }
        : {})}
    >
      <button type="button" className={css.pill} onClick={() => groupStore.openRoom(room.roomId)}>
        <GroupAvatarStack members={room.members} size="xs" />
        <span className={css.label} title={backLabel}>
          {backLabel}
        </span>
      </button>
      <button
        type="button"
        className={css.dismiss}
        aria-label={t("returnBanner.dismiss")}
        onClick={() => groupStore.dismissReturnBanner(room.roomId, sessionId)}
      >
        <IconCloseOutlineRegular size={12} />
      </button>
    </div>
  );
}
