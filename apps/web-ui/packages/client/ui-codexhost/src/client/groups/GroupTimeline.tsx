/** Public Group Chat timeline: human bubbles, Morandi ambient Agent cards, system dividers, and live running strip. */
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import {
  GROUP_MEMBER_MENTION_ALL_TARGET,
  REMOTE_PEER_FILE_PROXY_PATH,
  splitGroupMentionSegments,
  stripGroupMentionLinks,
  type GroupAttachment,
  type GroupMember,
  type GroupMessage,
  type GroupRoom,
} from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { fileMediaUrl, resolveWorkspacePath } from "@deepseek-ai/dsh-util-workspace-path";
import {
  IconCloseOutlineRegular,
  MarkdownDelegateProvider,
  MarkdownText,
  StateDot,
  Tooltip,
  usePortalContainer,
  type MarkdownPathImages,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { RoleHarnessIcon } from "../roles/RoleHarnessIcon.tsx";
import {
  formatAttachmentBytes,
  groupAttachmentImageUrl,
  isGroupAttachmentsEnabled,
} from "./api.ts";
import { GroupAvatarStack, MemberAvatar, resolveMemberAccent } from "./GroupAvatarStack.tsx";
import { formatMessageClock } from "./derive.ts";
import { groupMarkdownLabels } from "./locales.ts";
import type { GroupStore } from "./store.ts";
import css from "./GroupChatPage.module.css";

export interface GroupTimelineProps {
  readonly room: GroupRoom;
  readonly messages: readonly GroupMessage[];
  readonly hasMore: boolean;
  readonly loadingOlder: boolean;
  readonly runningMembers: readonly GroupMember[];
  readonly harnessLabelOf: (harnessId: string) => string;
  readonly groupStore: GroupStore;
  readonly onLoadEarlier: () => void;
  readonly onJumpThread: (threadId: string) => void;
  readonly onReply: (message: GroupMessage) => void;
  readonly t: TranslateNS<"codexhostGroups">;
}

const FOLLOW_TAIL_THRESHOLD_PX = 48;

function remotePeerFileMediaUrl(
  base: string,
  sessionId: string,
  rawPath: string,
): string | undefined {
  if (!/^https?:/u.test(base) || rawPath === "" || /[\u0000-\u001f\u007f]/u.test(rawPath)) {
    return undefined;
  }
  return new URL(
    `${REMOTE_PEER_FILE_PROXY_PATH}?sessionId=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(rawPath)}`,
    base,
  ).href;
}

function TimelineFileIcon(): ReactNode {
  return (
    <svg width={16} height={16} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M4 2.25h5l3.25 3.25v8.25a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3.25a1 1 0 0 1 1-1Z"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinejoin="round"
      />
      <path d="M9 2.25v3.25h3.25" stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" />
    </svg>
  );
}

function ReplyActionIcon(): ReactNode {
  return (
    <svg width={13} height={13} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M6.25 4.25 2.75 7.5l3.5 3.25M3.25 7.5h6.25a3.75 3.75 0 0 1 3.75 3.75v.5"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function OpenExecutionIcon(): ReactNode {
  return (
    <svg width={13} height={13} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M6.25 3.75H12.25v6M12 4 4.25 11.75"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function GroupTimeline({
  room,
  messages,
  hasMore,
  loadingOlder,
  runningMembers,
  harnessLabelOf,
  groupStore,
  onLoadEarlier,
  onJumpThread,
  onReply,
  t,
}: GroupTimelineProps): ReactNode {
  const scrollRef = useRef<HTMLDivElement>(null);
  const portalContainer = usePortalContainer();
  const [previewImage, setPreviewImage] = useState<{
    readonly url: string;
    readonly name: string;
  } | null>(null);
  const stickToBottomRef = useRef(true);

  useEffect(() => {
    if (!previewImage) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setPreviewImage(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [previewImage]);
  const hydratedRoomRef = useRef<string | null>(null);
  const lastFirstSeqRef = useRef<number>(messages[0]?.seq ?? 0);
  const lastSeqRef = useRef<number>(messages[messages.length - 1]?.seq ?? 0);
  const headAnchorRef = useRef<{ readonly seq: number; readonly top: number } | null>(null);
  const saveTimerRef = useRef<number | null>(null);

  const captureHeadAnchor = (el: HTMLDivElement, seq: number): void => {
    if (seq <= 0) {
      headAnchorRef.current = null;
      return;
    }
    const row = el.querySelector<HTMLElement>(`[data-group-msg-seq="${String(seq)}"]`);
    if (row === null) {
      headAnchorRef.current = null;
      return;
    }
    headAnchorRef.current = {
      seq,
      top: row.getBoundingClientRect().top - el.getBoundingClientRect().top,
    };
  };

  const mdLabels = useMemo(() => groupMarkdownLabels(t), [t]);
  const remoteProxySessionId =
    room.remote !== undefined ? (room.members[0]?.threadId ?? undefined) : undefined;
  const fileImages = useMemo(
    () => ({
      resolve: (path: string) => {
        if (typeof document === "undefined" || !isGroupAttachmentsEnabled()) return undefined;
        if (room.remote !== undefined) {
          if (room.remote.filePreview !== true || remoteProxySessionId === undefined) {
            return undefined;
          }
          return remotePeerFileMediaUrl(document.baseURI, remoteProxySessionId, path);
        }
        return fileMediaUrl(document.baseURI, resolveWorkspacePath(room.defaultCwd, path));
      },
      labels: {
        open: t("markdown.image.open"),
        loading: t("markdown.image.loading"),
        failed: t("markdown.image.failed"),
        dialog: t("markdown.image.dialog"),
        close: t("markdown.image.close"),
      },
    }),
    [room.defaultCwd, room.remote, remoteProxySessionId, t],
  );
  const pathImages = useMemo<MarkdownPathImages>(
    () => ({
      resolve: (value: string) => {
        let path: string;
        try {
          path = decodeURIComponent(value.split(/[?#]/u)[0] ?? "");
        } catch {
          return undefined;
        }
        return fileImages.resolve(path);
      },
    }),
    [fileImages],
  );
  const memberById = useMemo(
    () => new Map(room.members.map((m) => [m.memberId, m])),
    [room.members],
  );
  const messageBySeq = useMemo(() => new Map(messages.map((m) => [m.seq, m])), [messages]);

  // Persist current room scroll position on room switch or unmount.
  useLayoutEffect(() => {
    const roomId = room.roomId;
    return () => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      const el = scrollRef.current;
      if (!el || hydratedRoomRef.current !== roomId) return;
      groupStore.saveScrollState(roomId, {
        scrollTop: el.scrollTop,
        followingTail: el.scrollHeight - el.scrollTop - el.clientHeight < FOLLOW_TAIL_THRESHOLD_PX,
      });
    };
  }, [room.roomId, groupStore]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const firstSeq = messages[0]?.seq ?? 0;
    const latestMessage = messages[messages.length - 1];
    const latestSeq = latestMessage?.seq ?? 0;

    if (hydratedRoomRef.current !== room.roomId) {
      if (messages.length === 0) {
        lastFirstSeqRef.current = 0;
        lastSeqRef.current = 0;
        headAnchorRef.current = null;
        return;
      }
      hydratedRoomRef.current = room.roomId;
      const saved = groupStore.getScrollState(room.roomId);
      if (saved !== undefined && !saved.followingTail) {
        const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
        el.scrollTop = Math.min(saved.scrollTop, maxTop);
        stickToBottomRef.current = false;
      } else {
        el.scrollTop = el.scrollHeight;
        stickToBottomRef.current = true;
      }
      lastFirstSeqRef.current = firstSeq;
      lastSeqRef.current = latestSeq;
      captureHeadAnchor(el, firstSeq);
      return;
    }

    const prependedOlder =
      firstSeq > 0 && lastFirstSeqRef.current > 0 && firstSeq < lastFirstSeqRef.current;
    const appendedNew = latestSeq > lastSeqRef.current;

    if (prependedOlder) {
      const prevAnchor = headAnchorRef.current;
      if (prevAnchor !== null && prevAnchor.seq === lastFirstSeqRef.current) {
        const anchorRow = el.querySelector<HTMLElement>(
          `[data-group-msg-seq="${String(prevAnchor.seq)}"]`,
        );
        if (anchorRow !== null) {
          const currentTop = anchorRow.getBoundingClientRect().top - el.getBoundingClientRect().top;
          const delta = currentTop - prevAnchor.top;
          // Viewport-relative top compensation is idempotent with native overflow-anchor.
          if (Math.abs(delta) > 0.5) el.scrollTop += delta;
        }
      }
    } else if (appendedNew && (stickToBottomRef.current || latestMessage?.senderType === "user")) {
      el.scrollTop = el.scrollHeight;
      stickToBottomRef.current = true;
    }

    lastFirstSeqRef.current = firstSeq;
    lastSeqRef.current = latestSeq;
    captureHeadAnchor(el, firstSeq);
  }, [room.roomId, messages, groupStore]);

  // Keep the bottom "working…" status strip in view when the reader is already following the tail.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || runningMembers.length === 0 || !stickToBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [runningMembers.length]);

  const handleScroll = (): void => {
    const el = scrollRef.current;
    if (!el) return;
    const followingTail =
      el.scrollHeight - el.scrollTop - el.clientHeight < FOLLOW_TAIL_THRESHOLD_PX;
    stickToBottomRef.current = followingTail;
    captureHeadAnchor(el, lastFirstSeqRef.current);
    if (hydratedRoomRef.current === room.roomId && saveTimerRef.current === null) {
      const roomId = room.roomId;
      saveTimerRef.current = window.setTimeout(() => {
        saveTimerRef.current = null;
        const current = scrollRef.current;
        if (!current || hydratedRoomRef.current !== roomId) return;
        groupStore.saveScrollState(roomId, {
          scrollTop: current.scrollTop,
          followingTail:
            current.scrollHeight - current.scrollTop - current.clientHeight <
            FOLLOW_TAIL_THRESHOLD_PX,
        });
      }, 150);
    }
  };

  const handleLoadEarlier = (): void => {
    const el = scrollRef.current;
    if (el) captureHeadAnchor(el, lastFirstSeqRef.current);
    onLoadEarlier();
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
    const textExcerpt = target
      ? stripGroupMentionLinks(target.content).replace(/\s+/gu, " ").trim().slice(0, 72)
      : "";
    const firstAttachment = target?.attachments?.[0];
    const excerpt =
      textExcerpt ||
      (firstAttachment
        ? firstAttachment.kind === "image"
          ? t("timeline.attachmentImage")
          : `${t("timeline.attachmentFile")} ${firstAttachment.name}`
        : "");
    return (
      <div className={css.replyQuote}>
        <span>{t("timeline.replyingTo", { seq: String(replyToSeq), sender })}</span>
        {excerpt && <span>· {excerpt}</span>}
      </div>
    );
  };

  return (
    <MarkdownDelegateProvider fileImages={fileImages}>
      <div
        ref={scrollRef}
        className={css.timelineScroll}
        data-group-timeline-scroll=""
        onScroll={handleScroll}
      >
        <div className={css.timelineInner}>
          {hasMore && (
            <div className={css.loadEarlierWrap}>
              <button
                type="button"
                className={css.loadEarlierBtn}
                disabled={loadingOlder}
                onClick={handleLoadEarlier}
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
              const hopLimitMatch =
                /^Automatic relay reached the (\d+)-hop limit\. Waiting for human input\.$/u.exec(
                  msg.content.trim(),
                );
              const systemText = hopLimitMatch
                ? t("timeline.hopLimitReached", { hops: hopLimitMatch[1] ?? "" })
                : msg.content;
              return (
                <div key={msg.messageId} className={css.systemRow} data-group-msg-seq={msg.seq}>
                  <span className={css.systemPill}>{systemText}</span>
                </div>
              );
            }

            const clock = formatMessageClock(msg.createdAt);

            if (msg.senderType === "user") {
              const segments = splitGroupMentionSegments(msg.content);
              const msgAttachments = msg.attachments ?? [];
              const imageAttachments = msgAttachments.filter(
                (item): item is GroupAttachment => item.kind === "image",
              );
              const fileAttachments = msgAttachments.filter(
                (item): item is GroupAttachment => item.kind === "file",
              );
              const hasText = msg.content.trim().length > 0;
              return (
                <div key={msg.messageId} className={css.userRow} data-group-msg-seq={msg.seq}>
                  {imageAttachments.length > 0 && (
                    <div className={css.msgImageGrid}>
                      {imageAttachments.map((item) => {
                        const url =
                          room.remote !== undefined
                            ? room.remote.filePreview === true &&
                              remoteProxySessionId !== undefined &&
                              typeof document !== "undefined"
                              ? remotePeerFileMediaUrl(
                                  document.baseURI,
                                  remoteProxySessionId,
                                  item.path,
                                )
                              : undefined
                            : isGroupAttachmentsEnabled()
                              ? groupAttachmentImageUrl(item.attachmentId)
                              : undefined;
                        if (url === undefined) {
                          return (
                            <div
                              key={item.attachmentId}
                              className={css.msgFileCard}
                              title={item.path}
                            >
                              <span className={css.msgFileIcon}>
                                <TimelineFileIcon />
                              </span>
                              <span className={css.msgFileMeta}>
                                <span className={css.msgFileName}>{item.name}</span>
                                <span className={css.msgFileSize}>
                                  {formatAttachmentBytes(item.bytes)}
                                </span>
                              </span>
                            </div>
                          );
                        }
                        return (
                          <button
                            key={item.attachmentId}
                            type="button"
                            className={css.msgImageBtn}
                            title={item.name}
                            onClick={() => setPreviewImage({ url, name: item.name })}
                          >
                            <img
                              src={url}
                              alt={item.name}
                              className={css.msgImage}
                              loading="lazy"
                              onLoad={() => {
                                const el = scrollRef.current;
                                if (el && stickToBottomRef.current) {
                                  el.scrollTop = el.scrollHeight;
                                }
                              }}
                            />
                          </button>
                        );
                      })}
                    </div>
                  )}
                  {fileAttachments.length > 0 && (
                    <div className={css.msgFileList}>
                      {fileAttachments.map((item) => (
                        <div key={item.attachmentId} className={css.msgFileCard} title={item.path}>
                          <span className={css.msgFileIcon}>
                            <TimelineFileIcon />
                          </span>
                          <span className={css.msgFileMeta}>
                            <span className={css.msgFileName}>{item.name}</span>
                            <span className={css.msgFileSize}>
                              {formatAttachmentBytes(item.bytes)}
                            </span>
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                  {(hasText || msg.replyToSeq !== undefined) && (
                    <div className={css.userBubble}>
                      {renderReplyQuote(msg.replyToSeq)}
                      {hasText && (
                        <div>
                          {segments.map((segment, index) =>
                            segment.kind === "mention" ? (
                              <span
                                key={index}
                                className={clsx(
                                  css.mentionChip,
                                  segment.target.toLowerCase() ===
                                    GROUP_MEMBER_MENTION_ALL_TARGET && css.mentionChipAll,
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
                      )}
                    </div>
                  )}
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
                    <MarkdownText
                      text={msg.content}
                      breaks
                      labels={mdLabels}
                      pathImages={pathImages}
                    />
                  </div>
                  <div className={css.agentFooter}>
                    <Tooltip label={t("timeline.reply").replace(/^↩\s*/u, "")} side="bottom">
                      <button
                        type="button"
                        className={css.msgActionBtn}
                        aria-label={t("timeline.reply").replace(/^↩\s*/u, "")}
                        onClick={() => onReply(msg)}
                      >
                        <ReplyActionIcon />
                      </button>
                    </Tooltip>
                    {threadId && (
                      <Tooltip
                        label={t("timeline.viewExecution").replace(/\s*↗$/u, "")}
                        side="bottom"
                      >
                        <button
                          type="button"
                          className={css.msgActionBtn}
                          aria-label={t("timeline.viewExecution").replace(/\s*↗$/u, "")}
                          onClick={() => onJumpThread(threadId)}
                        >
                          <OpenExecutionIcon />
                        </button>
                      </Tooltip>
                    )}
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
                        names: runningMembers
                          .map((m) => m.displayName)
                          .join(t("timeline.nameSeparator")),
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
        {previewImage !== null &&
          typeof document !== "undefined" &&
          createPortal(
            <div
              className={css.imageLightbox}
              role="dialog"
              aria-modal="true"
              aria-label={previewImage.name}
              onClick={() => setPreviewImage(null)}
            >
              <button
                type="button"
                className={css.imageLightboxClose}
                aria-label={t("close")}
                onClick={() => setPreviewImage(null)}
              >
                <IconCloseOutlineRegular size={16} />
              </button>
              <img
                src={previewImage.url}
                alt={previewImage.name}
                className={css.imageLightboxImg}
                onClick={(event) => event.stopPropagation()}
              />
            </div>,
            portalContainer,
          )}
      </div>
    </MarkdownDelegateProvider>
  );
}
