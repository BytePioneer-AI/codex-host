import { useRef, type PointerEvent, type ReactNode } from "react";
import clsx from "clsx";
import { resolveRemotePeerColor } from "@codexhost/shared-contracts/remote-peers";
import { resolveMemberHost } from "./derive.ts";
import { MemberAvatar } from "./GroupAvatarStack.tsx";
import type { GroupComposerProps } from "./GroupComposer.tsx";
import { SortableMemberList } from "./SortableMemberList.tsx";
import css from "./GroupChatPage.module.css";

interface GroupQuickMentionsProps extends Pick<
  GroupComposerProps,
  "room" | "memberOrder" | "workspacesSnapshot" | "peersByHostId" | "leaderMemberId" | "t"
> {
  readonly sending: boolean;
  readonly onMention: (label: string, target: string) => void;
  readonly children: ReactNode;
}

export function GroupQuickMentions({
  room,
  memberOrder,
  workspacesSnapshot,
  peersByHostId,
  leaderMemberId,
  sending,
  t,
  onMention,
  children,
}: GroupQuickMentionsProps) {
  const pan = useRef<{ id: number; x: number; y: number; left: number } | null>(null);
  const suppressClick = useRef(false);

  function beginPan(event: PointerEvent<HTMLDivElement>) {
    suppressClick.current = false;
    if (event.pointerType !== "mouse" || event.button !== 0) return;
    const target = event.target as Element;
    if (target.closest("[data-group-quick-sort]")) return;

    // Suppress the compatibility mousedown that would start dnd-kit's MouseSensor.
    // Capture on the original button so a stationary press still clicks it.
    event.preventDefault();
    const strip = event.currentTarget;
    (target.closest("button") ?? strip).setPointerCapture(event.pointerId);
    pan.current = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      left: strip.scrollLeft,
    };
  }

  function movePan(event: PointerEvent<HTMLDivElement>) {
    const start = pan.current;
    if (start?.id !== event.pointerId) return;
    const delta = start.x - event.clientX;
    if (!suppressClick.current) {
      if (Math.hypot(delta, event.clientY - start.y) < 6) return;
      suppressClick.current = true;
      event.currentTarget.dataset.panning = "";
    }
    event.currentTarget.scrollLeft = start.left + delta;
  }

  return (
    <div
      className={css.quickBar}
      onPointerDown={beginPan}
      onPointerMove={movePan}
      onLostPointerCapture={(event) => {
        if (pan.current?.id !== event.pointerId) return;
        pan.current = null;
        delete event.currentTarget.dataset.panning;
      }}
      onClickCapture={(event) => {
        if (!suppressClick.current || event.detail === 0) return;
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      <SortableMemberList
        room={room}
        order={memberOrder}
        t={t}
        activeOnly
        className={css.quickChips}
        leading={
          <>
            {children}
            <span className={css.quickDivider} aria-hidden="true" />
          </>
        }
      >
        {(member, drag) => {
          const isLeader = leaderMemberId === member.memberId;
          const memberHost = resolveMemberHost(member, room, workspacesSnapshot, peersByHostId);
          const showHostTag =
            room.remote === undefined && memberHost.isRemote && memberHost.hostId !== undefined;
          return (
            <span role="listitem" ref={drag.ref} style={drag.style} className={css.quickMember}>
              <button
                {...drag.handle}
                type="button"
                className={clsx(
                  css.quickChip,
                  isLeader && css.quickChipLeader,
                  showHostTag && !memberHost.online && css.memberPillOffline,
                )}
                disabled={sending}
                title={t("composer.mentionDragHint")}
                data-group-quick-member={member.memberId}
                onClick={() => onMention(member.displayName, member.memberId)}
              >
                <span className={css.quickHandle} data-group-quick-sort="">
                  <MemberAvatar member={member} size={16} />
                </span>
                <span>{member.displayName}</span>
                {showHostTag && memberHost.hostId !== undefined && (
                  <span
                    className={clsx(
                      css.remoteHostPill,
                      css.memberHostTag,
                      !memberHost.online && css.remoteHostPillOffline,
                    )}
                    data-color={resolveRemotePeerColor(memberHost.hostId, memberHost.color)}
                  >
                    <span className={css.remoteHostPillDot} aria-hidden="true" />
                    <span className={css.remoteHostPillName}>{memberHost.displayName}</span>
                  </span>
                )}
                {isLeader && (
                  <span
                    className={css.leaderBadge}
                    data-group-composer-leader-badge={member.memberId}
                  >
                    {t("member.leaderBadge")}
                  </span>
                )}
              </button>
            </span>
          );
        }}
      </SortableMemberList>
    </div>
  );
}
