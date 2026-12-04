/** Public Group Chat timeline: human bubbles, Morandi ambient Agent cards, system dividers, and live process awareness. */
import {
  memo,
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
import { createPortal } from "react-dom";
import clsx from "clsx";
import {
  GROUP_MEMBER_MENTION_ALL_TARGET,
  REMOTE_PEER_FILE_PROXY_PATH,
  splitGroupMentionSegments,
  stripGroupMentionLinks,
  type GroupAttachment,
  type GroupMessage,
  type GroupRoom,
} from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { fileMediaUrl, resolveWorkspacePath } from "@deepseek-ai/dsh-util-workspace-path";
import {
  classifyLinkPath,
  IconCloseOutlineRegular,
  IconFolderOpenOutlineMedium,
  IconLinkOutlineMedium,
  IconRightUpOutlineMedium,
  IconWarningOutlineRegular,
  LinkIconMedium,
  MarkdownDelegateProvider,
  MarkdownText,
  Menu,
  MenuItemButton,
  Toast,
  Tooltip,
  usePortalContainer,
  writeClipboard,
  type MarkdownFileMentions,
  type MarkdownLabels,
  type MarkdownLinkMenuTarget,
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
import { formatLiveActivityPhrase, formatWorkDuration } from "./live-activity.ts";
import type { GroupLiveMemberEntry } from "./live-observer.ts";
import { groupMarkdownLabels } from "./locales.ts";
import type { GroupStore } from "./store.ts";
import css from "./GroupChatPage.module.css";

export interface GroupOpenFileOptions {
  readonly line?: number | undefined;
  readonly external?: boolean | undefined;
  readonly reveal?: boolean | undefined;
  readonly threadId?: string | undefined;
  readonly cwd?: string | undefined;
}

export type GroupOpenFileHandler = (
  path: string,
  options?: GroupOpenFileOptions,
) => Promise<void> | void;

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
const INLINE_PREVIEW_IMAGE_EXT = /\.(?:png|jpe?g|webp|gif)$/iu;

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

/** Resolve a local or remote-peer image path to a previewable URL for Group Chat messages. */
export function resolveGroupFileImageUrl(options: {
  readonly baseUri: string | undefined;
  readonly room: Pick<GroupRoom, "defaultCwd" | "remote">;
  readonly remoteProxySessionId: string | undefined;
  readonly cwd: string | undefined;
  readonly rawPath: string;
}): string | undefined {
  const { baseUri, room, remoteProxySessionId, cwd, rawPath } = options;
  if (!baseUri) return undefined;
  if (room.remote !== undefined) {
    if (room.remote.filePreview !== true || remoteProxySessionId === undefined) {
      return undefined;
    }
    return remotePeerFileMediaUrl(baseUri, remoteProxySessionId, rawPath);
  }
  const effectiveCwd = cwd || room.defaultCwd;
  return fileMediaUrl(baseUri, resolveWorkspacePath(effectiveCwd, rawPath));
}

function fileNameOfPath(rawPath: string): string {
  const trimmed = rawPath.replace(/[/\\]+$/u, "");
  return trimmed.split(/[/\\]/u).pop() || rawPath;
}

function isInlinePreviewableImagePath(rawPath: string): boolean {
  return classifyLinkPath(rawPath) === "image" && INLINE_PREVIEW_IMAGE_EXT.test(rawPath);
}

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

interface GroupLinkMenuState {
  readonly target: MarkdownLinkMenuTarget;
  readonly threadId: string | undefined;
  readonly cwd: string | undefined;
}

const AgentMessageMarkdown = memo(function AgentMessageMarkdown({
  content,
  room,
  remoteProxySessionId,
  threadId,
  cwd,
  mdLabels,
  imageLabels,
  expandCodeLabel,
  collapseCodeLabel,
  onOpenExternalLink,
  onOpenFileLink,
  onOpenContextMenu,
}: {
  readonly content: string;
  readonly room: GroupRoom;
  readonly remoteProxySessionId: string | undefined;
  readonly threadId: string | undefined;
  readonly cwd: string | undefined;
  readonly mdLabels: MarkdownLabels;
  readonly imageLabels: {
    readonly open: string;
    readonly loading: string;
    readonly failed: string;
    readonly dialog: string;
    readonly close: string;
  };
  readonly expandCodeLabel: (count: number) => string;
  readonly collapseCodeLabel: string;
  readonly onOpenExternalLink: (href: string) => void;
  readonly onOpenFileLink: (
    path: string,
    options: {
      readonly line?: number | undefined;
      readonly external?: boolean | undefined;
      readonly threadId: string | undefined;
      readonly cwd: string | undefined;
    },
  ) => void;
  readonly onOpenContextMenu: (state: GroupLinkMenuState) => void;
}): ReactNode {
  const fileImages = useMemo(
    () => ({
      resolve: (rawPath: string) =>
        resolveGroupFileImageUrl({
          baseUri: typeof document === "undefined" ? undefined : document.baseURI,
          room,
          remoteProxySessionId,
          cwd,
          rawPath,
        }),
      labels: imageLabels,
    }),
    [room, remoteProxySessionId, cwd, imageLabels],
  );
  const pathImages = useMemo<MarkdownPathImages>(
    () => ({
      resolve: (value: string) => {
        let decoded: string;
        try {
          decoded = decodeURIComponent(value.split(/[?#]/u)[0] ?? "");
        } catch {
          return undefined;
        }
        return fileImages.resolve(decoded);
      },
    }),
    [fileImages],
  );
  const openFile = useCallback(
    (path: string, options?: { line?: number; external?: boolean }) => {
      onOpenFileLink(path, {
        ...(options?.line === undefined ? {} : { line: options.line }),
        ...(options?.external === undefined ? {} : { external: options.external }),
        threadId,
        cwd,
      });
    },
    [onOpenFileLink, threadId, cwd],
  );
  const fileCitations = useMemo<MarkdownFileMentions>(
    () => ({
      resolve: (path: string) => {
        if (path.trim() === "") return undefined;
        return {
          open: () => {
            openFile(path);
          },
          label: path,
          title: path,
        };
      },
    }),
    [openFile],
  );
  const handleContextMenu = useCallback(
    (target: MarkdownLinkMenuTarget) => {
      onOpenContextMenu({ target, threadId, cwd });
    },
    [onOpenContextMenu, threadId, cwd],
  );

  return (
    <MarkdownDelegateProvider
      collapsibleCodeBlocks
      expandCodeLabel={expandCodeLabel}
      collapseCodeLabel={collapseCodeLabel}
      fileImages={fileImages}
      openFile={openFile}
      openExternalLink={onOpenExternalLink}
      onLinkContextMenu={handleContextMenu}
    >
      <MarkdownText
        text={content}
        breaks
        labels={mdLabels}
        pathImages={pathImages}
        fileCitations={fileCitations}
      />
    </MarkdownDelegateProvider>
  );
});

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
  const portalContainer = usePortalContainer();
  const [previewImage, setPreviewImage] = useState<{
    readonly url: string;
    readonly name: string;
  } | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [linkMenu, setLinkMenu] = useState<GroupLinkMenuState | null>(null);
  const [toast, setToast] = useState<{ readonly id: number; readonly text: string } | null>(null);
  const toastSeqRef = useRef(0);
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

  const showToast = useCallback((text: string) => {
    toastSeqRef.current += 1;
    setToast({ id: toastSeqRef.current, text });
  }, []);

  const closeLinkMenu = useCallback(() => setLinkMenu(null), []);
  const getLinkMenuAnchorRect = useCallback(() => linkMenu?.target.position ?? null, [linkMenu]);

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
  const expandCodeLabel = useCallback(
    (count: number) => t("markdown.codeBlock.expand", { count }),
    [t],
  );
  const collapseCodeLabel = t("markdown.codeBlock.collapse");
  const defaultMemberThreadId = useMemo(
    () => room.members.find((m) => m.status !== "removed")?.threadId ?? room.members[0]?.threadId,
    [room.members],
  );
  const remoteProxySessionId = room.remote !== undefined ? defaultMemberThreadId : undefined;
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
  const invokeOpenFile = useCallback(
    (path: string, options?: GroupOpenFileOptions) => {
      const effectiveCwd = options?.cwd ?? room.defaultCwd;
      if (!options?.external && !options?.reveal && isInlinePreviewableImagePath(path)) {
        const imageUrl = resolveGroupFileImageUrl({
          baseUri: typeof document === "undefined" ? undefined : document.baseURI,
          room,
          remoteProxySessionId,
          cwd: effectiveCwd,
          rawPath: path,
        });
        if (imageUrl !== undefined) {
          setPreviewImage({ url: imageUrl, name: fileNameOfPath(path) });
          return;
        }
      }
      if (onOpenFile === undefined) {
        copyText(path, t("markdown.fileOpen.copiedFallback"));
        return;
      }
      void Promise.resolve(
        onOpenFile(path, {
          ...options,
          threadId: options?.threadId ?? defaultMemberThreadId,
          cwd: effectiveCwd,
        }),
      ).catch((error: unknown) => {
        const message = error instanceof Error && error.message ? error.message : String(error);
        showToast(t("markdown.fileOpen.failed", { message }));
      });
    },
    [room, remoteProxySessionId, onOpenFile, copyText, defaultMemberThreadId, showToast, t],
  );
  const invokeOpenFileBypassLightbox = useCallback(
    (path: string, options?: GroupOpenFileOptions) => {
      if (onOpenFile === undefined) {
        copyText(path, t("markdown.fileOpen.copiedFallback"));
        return;
      }
      const effectiveCwd = options?.cwd ?? room.defaultCwd;
      void Promise.resolve(
        onOpenFile(path, {
          ...options,
          threadId: options?.threadId ?? defaultMemberThreadId,
          cwd: effectiveCwd,
        }),
      ).catch((error: unknown) => {
        const message = error instanceof Error && error.message ? error.message : String(error);
        showToast(t("markdown.fileOpen.failed", { message }));
      });
    },
    [room.defaultCwd, onOpenFile, copyText, defaultMemberThreadId, showToast, t],
  );
  const openAttachmentContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLElement>, item: GroupAttachment) => {
      event.preventDefault();
      setLinkMenu({
        target: {
          kind: "file",
          href: item.path,
          path: item.path,
          position: pointRect(event.clientX, event.clientY),
          trigger: event.currentTarget,
        },
        threadId: defaultMemberThreadId,
        cwd: room.defaultCwd,
      });
    },
    [defaultMemberThreadId, room.defaultCwd],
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

  const menuImagePreviewUrl =
    linkMenu?.target.kind === "file" && isInlinePreviewableImagePath(linkMenu.target.path)
      ? resolveGroupFileImageUrl({
          baseUri: typeof document === "undefined" ? undefined : document.baseURI,
          room,
          remoteProxySessionId,
          cwd: linkMenu.cwd,
          rawPath: linkMenu.target.path,
        })
      : undefined;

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
                          return (
                            <button
                              key={item.attachmentId}
                              type="button"
                              className={clsx(css.msgFileCard, css.msgFileCardBtn)}
                              title={item.path}
                              onClick={(event) =>
                                invokeOpenFile(item.path, {
                                  external: event.ctrlKey || event.metaKey,
                                  cwd: room.defaultCwd,
                                })
                              }
                              onContextMenu={(event) => openAttachmentContextMenu(event, item)}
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
                            </button>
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
                        <button
                          key={item.attachmentId}
                          type="button"
                          className={clsx(css.msgFileCard, css.msgFileCardBtn)}
                          title={item.path}
                          onClick={(event) =>
                            invokeOpenFile(item.path, {
                              external: event.ctrlKey || event.metaKey,
                              cwd: room.defaultCwd,
                            })
                          }
                          onContextMenu={(event) => openAttachmentContextMenu(event, item)}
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
                        </button>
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
            const messageCwd = (threadId ? cwdOfThread?.(threadId) : undefined) ?? room.defaultCwd;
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
                      cwd={messageCwd}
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
                            cwd={cwdOfThread?.(member.threadId) ?? room.defaultCwd}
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
      <Menu
        anchor={null}
        open={linkMenu !== null}
        portal
        compact
        autoFocus
        listClassName={css.linkMenu}
        getAnchorRect={getLinkMenuAnchorRect}
        focusReturnTarget={linkMenu?.target.trigger}
        onClose={closeLinkMenu}
      >
        {linkMenu !== null && (
          <>
            {linkMenu.target.kind === "file" && menuImagePreviewUrl !== undefined && (
              <MenuItemButton
                icon={<LinkIconMedium kind="image" />}
                onSelect={() => {
                  const targetPath = linkMenu.target.kind === "file" ? linkMenu.target.path : "";
                  closeLinkMenu();
                  setPreviewImage({ url: menuImagePreviewUrl, name: fileNameOfPath(targetPath) });
                }}
              >
                {t("markdown.linkMenu.previewImage")}
              </MenuItemButton>
            )}
            {linkMenu.target.kind === "file" && onOpenFile !== undefined && (
              <MenuItemButton
                icon={<LinkIconMedium kind={classifyLinkPath(linkMenu.target.path)} />}
                onSelect={() => {
                  const { target, threadId, cwd } = linkMenu;
                  closeLinkMenu();
                  if (target.kind === "file") {
                    invokeOpenFileBypassLightbox(target.path, {
                      ...(target.line === undefined ? {} : { line: target.line }),
                      threadId,
                      cwd,
                    });
                  }
                }}
              >
                {t("markdown.linkMenu.openInCodexhost")}
              </MenuItemButton>
            )}
            <MenuItemButton
              icon={<IconLinkOutlineMedium />}
              onSelect={() => {
                const { target } = linkMenu;
                closeLinkMenu();
                copyText(
                  target.kind === "file" ? target.path : target.href,
                  t("markdown.linkMenu.copied"),
                );
              }}
            >
              {t(
                linkMenu.target.kind === "file"
                  ? "markdown.linkMenu.copyPath"
                  : "markdown.linkMenu.copyLink",
              )}
            </MenuItemButton>
            {(linkMenu.target.kind === "web" ||
              (!hideLocalFileActions && onOpenFile !== undefined)) && (
              <MenuItemButton
                icon={<IconRightUpOutlineMedium />}
                onSelect={() => {
                  const { target, threadId, cwd } = linkMenu;
                  closeLinkMenu();
                  if (target.kind === "web") {
                    openExternalLink(target.href);
                  } else {
                    invokeOpenFileBypassLightbox(target.path, {
                      external: true,
                      ...(target.line === undefined ? {} : { line: target.line }),
                      threadId,
                      cwd,
                    });
                  }
                }}
              >
                {t(
                  linkMenu.target.kind === "web"
                    ? "markdown.linkMenu.openBrowser"
                    : "markdown.linkMenu.openFile",
                )}
              </MenuItemButton>
            )}
            {linkMenu.target.kind === "file" &&
              !hideLocalFileActions &&
              onOpenFile !== undefined && (
                <MenuItemButton
                  icon={<IconFolderOpenOutlineMedium />}
                  onSelect={() => {
                    const { target, threadId, cwd } = linkMenu;
                    closeLinkMenu();
                    if (target.kind === "file") {
                      invokeOpenFileBypassLightbox(target.path, {
                        reveal: true,
                        threadId,
                        cwd,
                      });
                    }
                  }}
                >
                  {t("markdown.linkMenu.openFolder")}
                </MenuItemButton>
              )}
          </>
        )}
      </Menu>
      {toast !== null && <Toast key={toast.id} text={toast.text} onDone={() => setToast(null)} />}
    </>
  );
}
