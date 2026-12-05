/** Public Group Chat timeline: human bubbles, Morandi ambient Agent cards, system dividers, and live process awareness. */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";
import {
  GROUP_MEMBER_MENTION_ALL_TARGET,
  splitGroupMentionSegments,
  stripGroupMentionLinks,
  type GroupAttachment,
  type GroupMessage,
  type GroupRoom,
} from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  IconWarningOutlineRegular,
  Tooltip,
  writeClipboard,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { RoleHarnessIcon } from "../roles/RoleHarnessIcon.tsx";
import {
  formatAttachmentBytes,
  groupAttachmentImageUrl,
  isGroupAttachmentsEnabled,
} from "./api.ts";
import { GroupAvatarStack, MemberAvatar, resolveMemberAccent } from "./GroupAvatarStack.tsx";
import { formatMessageClock } from "./derive.ts";
import {
  GroupLinkMenu,
  GroupMediaLightbox,
  type GroupMediaLightboxLabels,
  type GroupPreviewMediaState,
} from "./GroupLinkMenu.tsx";
import {
  AgentMessageMarkdown,
  fileNameOfPath,
  isInlinePreviewableImagePath,
  isInlinePreviewableVideoPath,
  isSafeGroupFilePath,
  remotePeerFileMediaUrl,
  resolveGroupFileImageUrl,
  resolveGroupFileVideoUrl,
  type GroupLinkMenuState,
  type GroupOpenFileHandler,
  type GroupOpenFileOptions,
} from "./GroupMessageMarkdown.tsx";
import { formatLiveActivityPhrase, formatWorkDuration } from "./live-activity.ts";
import type { GroupLiveMemberEntry } from "./live-observer.ts";
import { groupMarkdownLabels } from "./locales.ts";
import { GroupFileOpenTimeoutError } from "./open-file.ts";
import type { GroupStore } from "./store.ts";
import css from "./GroupChatPage.module.css";

export {
  isInlinePreviewableVideoPath,
  isSafeGroupFilePath,
  resolveGroupFileImageUrl,
  resolveGroupFileVideoUrl,
  type GroupOpenFileHandler,
  type GroupOpenFileOptions,
};

export interface GroupTimelineProps {
  readonly room: GroupRoom;
  readonly messages: readonly GroupMessage[];
  readonly hasMore: boolean;
  readonly loadingOlder: boolean;
  readonly liveEntries: readonly GroupLiveMemberEntry[];
  readonly harnessLabelOf: (harnessId: string) => string;
  readonly cwdOfThread?: ((threadId: string) => string | undefined) | undefined;
  readonly groupStore: GroupStore;
  readonly onLoadEarlier: () => void;
  readonly onJumpThread: (threadId: string) => void;
  readonly onStopMember?: ((memberId: string, threadId: string) => void) | undefined;
  readonly stoppingMemberIds?: ReadonlySet<string> | undefined;
  readonly onReply: (message: GroupMessage) => void;
  readonly onFollowingTailChange?: ((followingTail: boolean) => void) | undefined;
  readonly onOpenFile?: GroupOpenFileHandler | undefined;
  readonly hideLocalFileActions?: boolean | undefined;
  readonly t: TranslateNS<"codexhostGroups">;
}

const FOLLOW_TAIL_THRESHOLD_PX = 48;

function pointRect(x: number, y: number): DOMRect {
  return {
    x,
    y,
    top: y,
    bottom: y,
    left: x,
    right: x,
    width: 0,
    height: 0,
    toJSON: () => ({ x, y, top: y, bottom: y, left: x, right: x, width: 0, height: 0 }),
  } as DOMRect;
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

function StopSquareIcon({ size = 9 }: { readonly size?: number }): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 12 12" fill="none" aria-hidden="true">
      <rect x="2" y="2" width="8" height="8" rx="2" fill="currentColor" />
    </svg>
  );
}

export function GroupTimeline({
  room,
  messages,
  hasMore,
  loadingOlder,
  liveEntries,
  harnessLabelOf,
  cwdOfThread,
  groupStore,
  onLoadEarlier,
  onJumpThread,
  onStopMember,
  stoppingMemberIds,
  onReply,
  onFollowingTailChange,
  onOpenFile,
  hideLocalFileActions = false,
  t,
}: GroupTimelineProps): ReactNode {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [previewMedia, setPreviewMedia] = useState<GroupPreviewMediaState | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [linkMenu, setLinkMenu] = useState<GroupLinkMenuState | null>(null);
  const stickToBottomRef = useRef(true);
  const reportedFollowingTailRef = useRef(true);

  const reportFollowingTail = (next: boolean): void => {
    if (reportedFollowingTailRef.current === next) return;
    reportedFollowingTailRef.current = next;
    onFollowingTailChange?.(next);
  };

  useEffect(() => {
    if (liveEntries.length === 0) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [liveEntries.length]);

  const showToast = useCallback(
    (text: string) => {
      groupStore.showNotice(text);
    },
    [groupStore],
  );

  const closeLinkMenu = useCallback(() => setLinkMenu(null), []);
  const closePreviewMedia = useCallback(() => setPreviewMedia(null), []);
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
  const imageLabels = useMemo(
    () => ({
      open: t("markdown.image.open"),
      loading: t("markdown.image.loading"),
      failed: t("markdown.image.failed"),
      dialog: t("markdown.image.dialog"),
      close: t("markdown.image.close"),
    }),
    [t],
  );
  const lightboxLabels = useMemo<GroupMediaLightboxLabels>(
    () => ({
      close: t("close"),
      videoLoading: t("markdown.video.loading"),
      videoFailed: t("markdown.video.failed"),
      videoRetry: t("markdown.video.retry"),
      videoPreview: (name: string) => t("markdown.video.preview", { name }),
    }),
    [t],
  );
  const expandCodeLabel = useCallback(
    (count: number) => t("markdown.codeBlock.expand", { count }),
    [t],
  );
  const collapseCodeLabel = t("markdown.codeBlock.collapse");
  const isRemoteRoom = room.remote !== undefined;
  const canOpenFiles = !isRemoteRoom || room.remote?.filePreview === true;
  const effectiveHideLocalFileActions = hideLocalFileActions || isRemoteRoom;
  const defaultMemberThreadId = useMemo(
    () => room.members.find((m) => m.status !== "removed")?.threadId ?? room.members[0]?.threadId,
    [room.members],
  );
  const remoteProxySessionId = isRemoteRoom ? defaultMemberThreadId : undefined;
  const openExternalLink = useCallback((href: string) => {
    window.open(href, "_blank", "noopener,noreferrer");
  }, []);
  const copyText = useCallback(
    (value: string, successText?: string) => {
      void writeClipboard(value).then((copied) => {
        if (!copied) {
          showToast(t("markdown.linkMenu.copyFailed"));
        } else if (successText) {
          showToast(successText);
        }
      });
    },
    [showToast, t],
  );
  const reportOpenFileFailure = useCallback(
    (error: unknown) => {
      if (error instanceof GroupFileOpenTimeoutError) {
        showToast(t("markdown.fileOpen.sidebarTimeout"));
        return;
      }
      const message = error instanceof Error && error.message ? error.message : String(error);
      showToast(t("markdown.fileOpen.failed", { message }));
    },
    [showToast, t],
  );
  const invokeOpenFile = useCallback(
    (path: string, options?: GroupOpenFileOptions) => {
      if (!isSafeGroupFilePath(path)) {
        showToast(t("markdown.fileOpen.failed", { message: t("markdown.fileOpen.invalidPath") }));
        return;
      }
      const effectiveCwd = options?.cwd ?? room.defaultCwd;
      const effectiveExternal = effectiveHideLocalFileActions ? false : options?.external === true;
      const effectiveReveal = effectiveHideLocalFileActions ? false : options?.reveal === true;
      if (!effectiveExternal && !effectiveReveal && isInlinePreviewableImagePath(path)) {
        const imageUrl = resolveGroupFileImageUrl({
          baseUri: typeof document === "undefined" ? undefined : document.baseURI,
          room,
          senderThreadId: options?.threadId,
          remoteProxySessionId,
          cwd: effectiveCwd,
          rawPath: path,
        });
        if (imageUrl !== undefined) {
          setPreviewMedia({ kind: "image", url: imageUrl, name: fileNameOfPath(path) });
          return;
        }
      }
      if (!effectiveExternal && !effectiveReveal && isInlinePreviewableVideoPath(path)) {
        const videoCwd =
          options?.threadId !== undefined ? cwdOfThread?.(options.threadId) : options?.cwd;
        const videoUrl = resolveGroupFileVideoUrl({
          baseUri: typeof document === "undefined" ? undefined : document.baseURI,
          room,
          senderThreadId: options?.threadId,
          defaultMemberThreadId,
          cwd: videoCwd,
          rawPath: path,
        });
        if (videoUrl !== undefined) {
          setPreviewMedia({ kind: "video", url: videoUrl, name: fileNameOfPath(path) });
          return;
        }
      }
      if (!canOpenFiles) return;
      if (onOpenFile === undefined) {
        copyText(path, t("markdown.fileOpen.copiedFallback"));
        return;
      }
      void Promise.resolve(
        onOpenFile(path, {
          ...(options?.line === undefined ? {} : { line: options.line }),
          ...(effectiveExternal ? { external: true } : {}),
          ...(effectiveReveal ? { reveal: true } : {}),
          threadId: options?.threadId ?? defaultMemberThreadId,
          cwd: effectiveCwd,
        }),
      ).catch(reportOpenFileFailure);
    },
    [
      room,
      effectiveHideLocalFileActions,
      remoteProxySessionId,
      canOpenFiles,
      onOpenFile,
      copyText,
      cwdOfThread,
      defaultMemberThreadId,
      reportOpenFileFailure,
      showToast,
      t,
    ],
  );
  const invokeOpenFileBypassLightbox = useCallback(
    (path: string, options?: GroupOpenFileOptions) => {
      if (!isSafeGroupFilePath(path)) {
        showToast(t("markdown.fileOpen.failed", { message: t("markdown.fileOpen.invalidPath") }));
        return;
      }
      if (!canOpenFiles) return;
      if (onOpenFile === undefined) {
        copyText(path, t("markdown.fileOpen.copiedFallback"));
        return;
      }
      const effectiveCwd = options?.cwd ?? room.defaultCwd;
      const effectiveExternal = effectiveHideLocalFileActions ? false : options?.external === true;
      const effectiveReveal = effectiveHideLocalFileActions ? false : options?.reveal === true;
      void Promise.resolve(
        onOpenFile(path, {
          ...(options?.line === undefined ? {} : { line: options.line }),
          ...(effectiveExternal ? { external: true } : {}),
          ...(effectiveReveal ? { reveal: true } : {}),
          threadId: options?.threadId ?? defaultMemberThreadId,
          cwd: effectiveCwd,
        }),
      ).catch(reportOpenFileFailure);
    },
    [
      canOpenFiles,
      room.defaultCwd,
      effectiveHideLocalFileActions,
      onOpenFile,
      copyText,
      defaultMemberThreadId,
      reportOpenFileFailure,
      showToast,
      t,
    ],
  );
  const openAttachmentContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLElement>, item: GroupAttachment) => {
      if (isRemoteRoom) return;
      event.preventDefault();
      setLinkMenu({
        target: {
          kind: "file",
          href: item.path,
          path: item.path,
          position: pointRect(event.clientX, event.clientY),
          trigger: event.currentTarget,
        },
        threadId: undefined,
        threadCwd: room.defaultCwd,
        cwd: room.defaultCwd,
      });
    },
    [isRemoteRoom, room.defaultCwd],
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
        reportFollowingTail(false);
      } else {
        el.scrollTop = el.scrollHeight;
        stickToBottomRef.current = true;
        reportFollowingTail(true);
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
      reportFollowingTail(true);
    }

    lastFirstSeqRef.current = firstSeq;
    lastSeqRef.current = latestSeq;
    captureHeadAnchor(el, firstSeq);
  }, [room.roomId, messages, groupStore]);

  const liveTailSignature = liveEntries
    .map(
      (entry) =>
        `${entry.member.memberId}:${entry.activity.phase}:${String(entry.activity.streamingText?.length ?? 0)}`,
    )
    .join("|");

  // Follow live progress rows and streaming text only while the reader is already at the tail.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || liveEntries.length === 0 || !stickToBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [liveEntries.length, liveTailSignature]);

  const handleScroll = (): void => {
    const el = scrollRef.current;
    if (!el) return;
    const followingTail =
      el.scrollHeight - el.scrollTop - el.clientHeight < FOLLOW_TAIL_THRESHOLD_PX;
    stickToBottomRef.current = followingTail;
    reportFollowingTail(followingTail);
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
    <>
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

          {messages.length === 0 && liveEntries.length === 0 && (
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
                          const cardContent = (
                            <>
                              <span className={css.msgFileIcon}>
                                <TimelineFileIcon />
                              </span>
                              <span className={css.msgFileMeta}>
                                <span className={css.msgFileName}>{item.name}</span>
                                <span className={css.msgFileSize}>
                                  {formatAttachmentBytes(item.bytes)}
                                </span>
                              </span>
                            </>
                          );
                          if (isRemoteRoom || !isSafeGroupFilePath(item.path)) {
                            return (
                              <div
                                key={item.attachmentId}
                                className={css.msgFileCard}
                                title={item.path}
                              >
                                {cardContent}
                              </div>
                            );
                          }
                          return (
                            <button
                              key={item.attachmentId}
                              type="button"
                              className={clsx(css.msgFileCard, css.msgFileCardBtn)}
                              title={item.path}
                              onClick={(event) =>
                                invokeOpenFile(item.path, {
                                  external:
                                    !effectiveHideLocalFileActions &&
                                    (event.ctrlKey || event.metaKey),
                                  cwd: room.defaultCwd,
                                })
                              }
                              onContextMenu={(event) => openAttachmentContextMenu(event, item)}
                            >
                              {cardContent}
                            </button>
                          );
                        }
                        return (
                          <button
                            key={item.attachmentId}
                            type="button"
                            className={css.msgImageBtn}
                            title={item.name}
                            onClick={() => setPreviewMedia({ kind: "image", url, name: item.name })}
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
                      {fileAttachments.map((item) => {
                        const cardContent = (
                          <>
                            <span className={css.msgFileIcon}>
                              <TimelineFileIcon />
                            </span>
                            <span className={css.msgFileMeta}>
                              <span className={css.msgFileName}>{item.name}</span>
                              <span className={css.msgFileSize}>
                                {formatAttachmentBytes(item.bytes)}
                              </span>
                            </span>
                          </>
                        );
                        // Remote attachment cards stay read-only to match single-thread sent-file-open policy.
                        if (isRemoteRoom || !isSafeGroupFilePath(item.path)) {
                          return (
                            <div
                              key={item.attachmentId}
                              className={css.msgFileCard}
                              title={item.path}
                            >
                              {cardContent}
                            </div>
                          );
                        }
                        return (
                          <button
                            key={item.attachmentId}
                            type="button"
                            className={clsx(css.msgFileCard, css.msgFileCardBtn)}
                            title={item.path}
                            onClick={(event) =>
                              invokeOpenFile(item.path, {
                                external:
                                  !effectiveHideLocalFileActions &&
                                  (event.ctrlKey || event.metaKey),
                                cwd: room.defaultCwd,
                              })
                            }
                            onContextMenu={(event) => openAttachmentContextMenu(event, item)}
                          >
                            {cardContent}
                          </button>
                        );
                      })}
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
            const threadCwd = threadId ? cwdOfThread?.(threadId) : undefined;
            const messageCwd = threadCwd ?? room.defaultCwd;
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
                    {(msg.durationMs !== undefined || threadId !== undefined) && (
                      <span className={css.msgWorkMeta}>
                        {msg.durationMs !== undefined && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className={css.msgWorkDuration}>
                              {t("timeline.workedFor", {
                                duration: formatWorkDuration(msg.durationMs),
                              })}
                            </span>
                          </>
                        )}
                        {threadId !== undefined && (
                          <>
                            <span aria-hidden="true">·</span>
                            <button
                              type="button"
                              className={css.msgProcessLink}
                              onClick={() => onJumpThread(threadId)}
                            >
                              {t("timeline.viewProcess")}
                            </button>
                          </>
                        )}
                      </span>
                    )}
                  </div>
                  {renderReplyQuote(msg.replyToSeq)}
                  <div className={css.agentBody}>
                    <AgentMessageMarkdown
                      content={msg.content}
                      room={room}
                      remoteProxySessionId={remoteProxySessionId}
                      threadId={threadId}
                      threadCwd={threadCwd}
                      cwd={messageCwd}
                      canOpenFiles={canOpenFiles}
                      hideLocalFileActions={effectiveHideLocalFileActions}
                      mdLabels={mdLabels}
                      imageLabels={imageLabels}
                      expandCodeLabel={expandCodeLabel}
                      collapseCodeLabel={collapseCodeLabel}
                      onOpenExternalLink={openExternalLink}
                      onOpenFileLink={invokeOpenFile}
                      onOpenContextMenu={setLinkMenu}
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
                  </div>
                </div>
              </article>
            );
          })}

          {liveEntries.length > 0 && (
            <div className={css.liveStack} data-group-live-stack="">
              {liveEntries.map(({ member, activity, inGracePeriod }) => {
                const accent = resolveMemberAccent(member);
                const elapsed = formatWorkDuration(Math.max(0, nowMs - activity.startedAtMs));
                const canStop = !inGracePeriod && onStopMember !== undefined;
                const isStopping = stoppingMemberIds?.has(member.memberId) === true;
                const renderStopButton = (): ReactNode =>
                  canStop ? (
                    <button
                      type="button"
                      className={css.liveStopBtn}
                      disabled={isStopping}
                      aria-label={t("live.stopMember", { name: member.displayName })}
                      data-group-live-stop={member.memberId}
                      onClick={() => onStopMember(member.memberId, member.threadId)}
                    >
                      <StopSquareIcon size={9} />
                      <span>{isStopping ? t("live.stopping") : t("live.stop")}</span>
                    </button>
                  ) : null;

                if (activity.phase === "streaming" && activity.streamingText) {
                  return (
                    <article
                      key={member.memberId}
                      className={clsx(css.agentRow, css.streamingRow)}
                      style={{ ["--member-accent" as string]: accent } as CSSProperties}
                      data-group-live-member={member.memberId}
                      data-group-live-phase="streaming"
                    >
                      <div className={css.agentAvatarCol}>
                        <MemberAvatar member={member} size={28} />
                      </div>
                      <div className={css.agentCard}>
                        <div className={css.streamingHeader}>
                          <div className={css.streamingHeaderLeft}>
                            <span className={css.agentName}>{member.displayName}</span>
                            <span className={css.agentHarnessBadge}>
                              <RoleHarnessIcon harnessId={member.harnessId} size={11} />
                              <span>{harnessLabelOf(member.harnessId)}</span>
                            </span>
                            <span className={css.streamingStatus}>
                              <span
                                className={clsx(css.statusDot, css.statusRunning)}
                                aria-hidden="true"
                              />
                              <span>{t("live.replying")}</span>
                              <span aria-hidden="true">·</span>
                              <span className={css.liveElapsed}>{elapsed}</span>
                            </span>
                          </div>
                          <div className={css.liveActions}>
                            {renderStopButton()}
                            <button
                              type="button"
                              className={css.liveJumpBtn}
                              onClick={() => onJumpThread(member.threadId)}
                            >
                              {t("live.view")}
                            </button>
                          </div>
                        </div>
                        <div className={clsx(css.agentBody, css.streamingBody)}>
                          <AgentMessageMarkdown
                            content={activity.streamingText}
                            room={room}
                            remoteProxySessionId={remoteProxySessionId}
                            threadId={member.threadId}
                            threadCwd={cwdOfThread?.(member.threadId)}
                            cwd={cwdOfThread?.(member.threadId) ?? room.defaultCwd}
                            canOpenFiles={canOpenFiles}
                            hideLocalFileActions={effectiveHideLocalFileActions}
                            mdLabels={mdLabels}
                            imageLabels={imageLabels}
                            expandCodeLabel={expandCodeLabel}
                            collapseCodeLabel={collapseCodeLabel}
                            onOpenExternalLink={openExternalLink}
                            onOpenFileLink={invokeOpenFile}
                            onOpenContextMenu={setLinkMenu}
                          />
                          <span className={css.streamingCursor} aria-hidden="true" />
                        </div>
                      </div>
                    </article>
                  );
                }

                const phrase = formatLiveActivityPhrase(activity, t);
                if (activity.phase === "needs-you") {
                  return (
                    <div
                      key={member.memberId}
                      className={clsx(css.liveRow, css.liveRowNeedsYou)}
                      role="status"
                      data-group-live-member={member.memberId}
                      data-group-live-phase="needs-you"
                    >
                      <div className={css.liveRowMain}>
                        <IconWarningOutlineRegular size={14} className={css.liveNeedsYouIcon} />
                        <MemberAvatar member={member} size={20} />
                        <span className={css.liveMemberName}>{member.displayName}</span>
                        <span className={css.liveSep} aria-hidden="true">
                          ·
                        </span>
                        <span
                          className={clsx(css.livePhrase, css.livePhraseNeedsYou)}
                          title={phrase}
                        >
                          {phrase}
                        </span>
                      </div>
                      <div className={css.liveActions}>
                        {renderStopButton()}
                        <button
                          type="button"
                          className={clsx(css.liveJumpBtn, css.liveJumpBtnNeedsYou)}
                          onClick={() => onJumpThread(member.threadId)}
                        >
                          {t("live.handle")}
                        </button>
                      </div>
                    </div>
                  );
                }

                return (
                  <div
                    key={member.memberId}
                    className={css.liveRow}
                    role="status"
                    style={{ ["--member-accent" as string]: accent } as CSSProperties}
                    data-group-live-member={member.memberId}
                    data-group-live-phase={activity.phase}
                  >
                    <div className={css.liveRowMain}>
                      <MemberAvatar member={member} size={20} />
                      <span className={css.liveMemberName}>{member.displayName}</span>
                      <span className={css.liveSep} aria-hidden="true">
                        ·
                      </span>
                      <span className={clsx(css.statusDot, css.statusRunning)} aria-hidden="true" />
                      <span className={css.livePhrase} title={phrase}>
                        {phrase}
                      </span>
                      <span className={css.liveSep} aria-hidden="true">
                        ·
                      </span>
                      <span className={css.liveElapsed}>{elapsed}</span>
                    </div>
                    <div className={css.liveActions}>
                      {renderStopButton()}
                      <button
                        type="button"
                        className={css.liveJumpBtn}
                        onClick={() => onJumpThread(member.threadId)}
                      >
                        {t("live.view")}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
        {previewMedia !== null && (
          <GroupMediaLightbox
            media={previewMedia}
            labels={lightboxLabels}
            onClose={closePreviewMedia}
          />
        )}
      </div>
      {linkMenu !== null && (
        <GroupLinkMenu
          linkMenu={linkMenu}
          room={room}
          defaultMemberThreadId={defaultMemberThreadId}
          remoteProxySessionId={remoteProxySessionId}
          canOpenFiles={canOpenFiles}
          hideLocalFileActions={effectiveHideLocalFileActions}
          onOpenFile={onOpenFile}
          onClose={closeLinkMenu}
          onPreviewMedia={setPreviewMedia}
          onOpenFileBypassLightbox={invokeOpenFileBypassLightbox}
          onOpenExternalLink={openExternalLink}
          onCopyText={copyText}
          t={t}
        />
      )}
    </>
  );
}
