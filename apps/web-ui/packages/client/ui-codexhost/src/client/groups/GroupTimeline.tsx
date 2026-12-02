/** Public Group Chat timeline: human bubbles, Morandi ambient Agent cards, system dividers, and live running strip. */
import { useEffect, useMemo, useRef, type CSSProperties, type ReactNode } from "react";
import clsx from "clsx";
import {
  GROUP_MEMBER_MENTION_ALL_TARGET,
  splitGroupMentionSegments,
  stripGroupMentionLinks,
  type GroupMember,
  type GroupMessage,
  type GroupRoom,
} from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { MarkdownText, StateDot } from "@deepseek-ai/dsh-client-ui-primitives";
import { RoleHarnessIcon } from "../roles/RoleHarnessIcon.tsx";
import { GroupAvatarStack, MemberAvatar, resolveMemberAccent } from "./GroupAvatarStack.tsx";
import { formatMessageClock } from "./derive.ts";
import { groupMarkdownLabels } from "./locales.ts";
import css from "./GroupChatPage.module.css";

export interface GroupTimelineProps {
  readonly room: GroupRoom;
  readonly messages: readonly GroupMessage[];
  readonly hasMore: boolean;
  readonly loadingOlder: boolean;
  readonly runningMembers: readonly GroupMember[];
  readonly harnessLabelOf: (harnessId: string) => string;
  readonly onLoadEarlier: () => void;
  readonly onJumpThread: (threadId: string) => void;
  readonly onReply: (message: GroupMessage) => void;
  readonly t: TranslateNS<"codexhostGroups">;
}

export function GroupTimeline({
  room,
  messages,
  hasMore,
  loadingOlder,
  runningMembers,
  harnessLabelOf,
  onLoadEarlier,
  onJumpThread,
  onReply,
  t,
}: GroupTimelineProps): ReactNode {
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const lastRoomIdRef = useRef(room.roomId);
  const lastSeqRef = useRef<number>(messages[messages.length - 1]?.seq ?? 0);

  const mdLabels = useMemo(() => groupMarkdownLabels(t), [t]);
  const memberById = useMemo(
    () => new Map(room.members.map((m) => [m.memberId, m])),
    [room.members],
  );
  const messageBySeq = useMemo(() => new Map(messages.map((m) => [m.seq, m])), [messages]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const latestSeq = messages[messages.length - 1]?.seq ?? 0;
    const switchedRoom = lastRoomIdRef.current !== room.roomId;
    const appendedNew = latestSeq > lastSeqRef.current;
    lastRoomIdRef.current = room.roomId;
    lastSeqRef.current = latestSeq;
    if (switchedRoom || (appendedNew && stickToBottomRef.current)) {
      el.scrollTop = el.scrollHeight;
    }
  }, [room.roomId, messages]);

  const handleScroll = (): void => {
    const el = scrollRef.current;
    if (!el) return;
    stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 96;
  };

  const renderReplyQuote = (replyToSeq: number | undefined): ReactNode => {
    if (replyToSeq === undefined) return null;
    const target = messageBySeq.get(replyToSeq);
    const targetMember =
      target?.senderMemberId !== undefined ? memberById.get(target.senderMemberId) : undefined;
    const sender =
      target === undefined
        ? `#${String(replyToSeq)}`
        : target.senderType === "user"
          ? t("timeline.you")
          : (targetMember?.displayName ?? target.senderName ?? `#${String(replyToSeq)}`);
    const excerpt = target
      ? stripGroupMentionLinks(target.content).replace(/\s+/gu, " ").slice(0, 72)
      : "";
    return (
      <div className={css.replyQuote}>
        <span>{t("timeline.replyingTo", { seq: String(replyToSeq), sender })}</span>
        {excerpt && <span>· {excerpt}</span>}
      </div>
    );
  };

  return (
    <div ref={scrollRef} className={css.timelineScroll} onScroll={handleScroll}>
      <div className={css.timelineInner}>
        {hasMore && (
          <div className={css.loadEarlierWrap}>
            <button
              type="button"
              className={css.loadEarlierBtn}
              disabled={loadingOlder}
              onClick={onLoadEarlier}
            >
              {loadingOlder ? t("timeline.loadingEarlier") : t("timeline.loadEarlier")}
            </button>
          </div>
        )}

        {messages.length === 0 && runningMembers.length === 0 && (
          <div className={css.emptyTimeline}>
            <GroupAvatarStack members={room.members} size="md" />
            <h2 className={css.emptyTitle}>{t("timeline.emptyTitle")}</h2>
            <p className={css.emptyBody}>{t("timeline.emptyBody")}</p>
          </div>
        )}

        {messages.map((msg) => {
          if (msg.senderType === "system") {
            return (
              <div key={msg.messageId} className={css.systemRow} data-group-msg-seq={msg.seq}>
                <span className={css.systemPill}>{msg.content}</span>
              </div>
            );
          }

          const clock = formatMessageClock(msg.createdAt);

          if (msg.senderType === "user") {
            const segments = splitGroupMentionSegments(msg.content);
            return (
              <div key={msg.messageId} className={css.userRow} data-group-msg-seq={msg.seq}>
                <div className={css.userBubble}>
                  {renderReplyQuote(msg.replyToSeq)}
                  <div>
                    {segments.map((segment, index) =>
                      segment.kind === "mention" ? (
                        <span
                          key={index}
                          className={clsx(
                            css.mentionChip,
                            segment.target.toLowerCase() === GROUP_MEMBER_MENTION_ALL_TARGET &&
                              css.mentionChipAll,
                          )}
                          data-group-mention={segment.target}
                        >
                          @{segment.label}
                        </span>
                      ) : (
                        <span key={index}>{segment.text}</span>
                      ),
                    )}
                  </div>
                </div>
                {clock && <div className={css.userMeta}>{clock}</div>}
              </div>
            );
          }

          const member = msg.senderMemberId ? memberById.get(msg.senderMemberId) : undefined;
          const displayName = member?.displayName ?? msg.senderName ?? "Agent";
          const harnessId = member?.harnessId ?? "codex";
          const threadId = msg.senderThreadId ?? member?.threadId;
          const accent = resolveMemberAccent(member);

          return (
            <article
              key={msg.messageId}
              className={css.agentRow}
              style={{ ["--member-accent" as string]: accent } as CSSProperties}
              data-group-msg-seq={msg.seq}
            >
              <div className={css.agentAvatarCol}>
                <MemberAvatar
                  member={
                    member ?? {
                      displayName,
                      harnessId,
                    }
                  }
                  size={28}
                />
              </div>
              <div className={css.agentCard}>
                <div className={css.agentHeader}>
                  <span className={css.agentName}>{displayName}</span>
                  <span className={css.agentHarnessBadge}>
                    <RoleHarnessIcon harnessId={harnessId} size={11} />
                    <span>{harnessLabelOf(harnessId)}</span>
                  </span>
                  {clock && <span className={css.msgTime}>· {clock}</span>}
                </div>
                {renderReplyQuote(msg.replyToSeq)}
                <div className={css.agentBody}>
                  <MarkdownText text={msg.content} breaks labels={mdLabels} />
                </div>
                <div className={css.agentFooter}>
                  {threadId && (
                    <button
                      type="button"
                      className={css.msgActionBtn}
                      onClick={() => onJumpThread(threadId)}
                    >
                      {t("timeline.viewExecution")}
                    </button>
                  )}
                  <button type="button" className={css.msgActionBtn} onClick={() => onReply(msg)}>
                    {t("timeline.reply")}
                  </button>
                </div>
              </div>
            </article>
          );
        })}

        {runningMembers.length > 0 && (
          <div className={css.runningStatusRow} role="status">
            <span className={css.runningLeft}>
              <StateDot state="ongoing" />
              <span>
                {runningMembers.length === 1
                  ? t("timeline.runningOne", { name: runningMembers[0]!.displayName })
                  : t("timeline.runningMany", {
                      names: runningMembers.map((m) => m.displayName).join("、"),
                    })}
              </span>
            </span>
            <span className={css.runningLinks}>
              {runningMembers.map((member) => (
                <button
                  key={member.memberId}
                  type="button"
                  className={css.inspectLinkBtn}
                  onClick={() => onJumpThread(member.threadId)}
                >
                  {runningMembers.length === 1
                    ? t("timeline.inspectThread")
                    : `${member.displayName} ↗`}
                </button>
              ))}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
