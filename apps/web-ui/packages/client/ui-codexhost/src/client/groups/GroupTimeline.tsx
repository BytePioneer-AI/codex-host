/** Public Group Chat timeline: human bubbles, Morandi ambient Agent cards, system dividers, and live process awareness. */
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import {
  stripGroupMentionLinks,
  type GroupAttachment,
  type GroupMember,
  type GroupMessage,
  type GroupRoom,
} from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  IconChevronDownOutlineRegular,
  writeClipboard,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  GroupAvatarStack,
  PLAIN_HARNESS_ACCENT,
  resolveMemberAccent,
} from "./GroupAvatarStack.tsx";
import {
  GroupImageLightbox,
  GroupLinkMenu,
  type GroupPreviewImageState,
} from "./GroupLinkMenu.tsx";
import { GroupLiveStack } from "./GroupLiveStack.tsx";
import {
  fileNameOfPath,
  isInlinePreviewableImagePath,
  isSafeGroupFilePath,
  resolveGroupFileImageUrl,
  type GroupLinkMenuState,
  type GroupOpenFileHandler,
  type GroupOpenFileOptions,
} from "./GroupMessageMarkdown.tsx";
import { GroupTimelineRow, type GroupTimelineMemberVisual } from "./GroupTimelineRow.tsx";
import type { GroupLiveMemberEntry, GroupLiveObserver } from "./live-observer.ts";
import { groupMarkdownLabels } from "./locales.ts";
import { GroupFileOpenTimeoutError, GroupSidebarUnavailableError } from "./open-file.ts";
import type { GroupStore } from "./store.ts";
import css from "./GroupChatPage.module.css";

export {
  isSafeGroupFilePath,
  resolveGroupFileImageUrl,
  type GroupOpenFileHandler,
  type GroupOpenFileOptions,
};

export interface GroupTimelineProps {
  readonly room: GroupRoom;
  readonly messages: readonly GroupMessage[];
  readonly hasMore: boolean;
  readonly loadingOlder: boolean;
  readonly liveEntries?: readonly GroupLiveMemberEntry[] | undefined;
  readonly liveObserver?: GroupLiveObserver | undefined;
  readonly hasLiveEntries?: boolean | undefined;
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

function isNearBottom(el: HTMLElement): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight < FOLLOW_TAIL_THRESHOLD_PX;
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

function sameRoleSnapshotVisual(
  a: GroupMember["roleSnapshot"],
  b: GroupMember["roleSnapshot"],
): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  return (
    a.name === b.name &&
    a.accentColor === b.accentColor &&
    JSON.stringify(a.avatar) === JSON.stringify(b.avatar)
  );
}

export const GroupTimeline = memo(function GroupTimeline({
  room,
  messages,
  hasMore,
  loadingOlder,
  liveEntries,
  liveObserver,
  hasLiveEntries,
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
  const innerRef = useRef<HTMLDivElement>(null);
  const [previewImage, setPreviewImage] = useState<GroupPreviewImageState | null>(null);
  const [linkMenu, setLinkMenu] = useState<GroupLinkMenuState | null>(null);
  const [showToBottom, setShowToBottom] = useState(false);
  const stickToBottomRef = useRef(true);
  const wasAwayFromBottomRef = useRef(false);
  const pendingLiveScrollRef = useRef(false);
  const reportedFollowingTailRef = useRef(true);
  const onFollowingTailChangeRef = useRef(onFollowingTailChange);
  onFollowingTailChangeRef.current = onFollowingTailChange;

  const updateFollowingTail = useCallback(
    (
      next: boolean,
      options?: { readonly forceNotify?: boolean; readonly awayFromBottom?: boolean },
    ): void => {
      stickToBottomRef.current = next;
      const away = next ? false : (options?.awayFromBottom ?? true);
      wasAwayFromBottomRef.current = away;
      setShowToBottom(away);
      if (options?.forceNotify !== true && reportedFollowingTailRef.current === next) return;
      reportedFollowingTailRef.current = next;
      onFollowingTailChangeRef.current?.(next);
    },
    [],
  );

  const showToast = useCallback(
    (text: string) => {
      groupStore.showNotice(text);
    },
    [groupStore],
  );

  const closeLinkMenu = useCallback(() => setLinkMenu(null), []);
  const closePreviewImage = useCallback(() => setPreviewImage(null), []);
  const hydratedRoomRef = useRef<string | null>(null);
  const lastFirstSeqRef = useRef<number>(messages[0]?.seq ?? 0);
  const lastSeqRef = useRef<number>(messages[messages.length - 1]?.seq ?? 0);
  const headAnchorRef = useRef<{ readonly seq: number; readonly top: number } | null>(null);
  const saveTimerRef = useRef<number | null>(null);
  const lastScrollSnapshotRef = useRef<{
    readonly roomId: string;
    readonly scrollTop: number;
    readonly followingTail: boolean;
  } | null>(null);

  const captureHeadAnchor = useCallback((el: HTMLDivElement, seq: number): void => {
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
  }, []);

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
  const isRemoteRoom = room.remote !== undefined;
  const remoteFilePreview = room.remote?.filePreview === true;
  const canOpenFiles = !isRemoteRoom || remoteFilePreview;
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
  const openImageLightbox = useCallback(
    (path: string, effectiveCwd: string, threadId?: string): boolean => {
      if (!isInlinePreviewableImagePath(path)) return false;
      const imageUrl = resolveGroupFileImageUrl({
        baseUri: typeof document === "undefined" ? undefined : document.baseURI,
        room: {
          defaultCwd: room.defaultCwd,
          ...(isRemoteRoom
            ? {
                remote: {
                  hostId: "",
                  displayName: "",
                  state: "connected",
                  ...(remoteFilePreview ? { filePreview: true } : {}),
                },
              }
            : {}),
        },
        senderThreadId: threadId,
        remoteProxySessionId,
        cwd: effectiveCwd,
        rawPath: path,
      });
      if (imageUrl === undefined) return false;
      setPreviewImage({ url: imageUrl, name: fileNameOfPath(path) });
      return true;
    },
    [room.defaultCwd, isRemoteRoom, remoteFilePreview, remoteProxySessionId],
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
      if (canOpenFiles && onOpenFile !== undefined) {
        void Promise.resolve(
          onOpenFile(path, {
            ...(options?.line === undefined ? {} : { line: options.line }),
            ...(effectiveExternal ? { external: true } : {}),
            ...(effectiveReveal ? { reveal: true } : {}),
            threadId: options?.threadId ?? defaultMemberThreadId,
            cwd: effectiveCwd,
          }),
        ).catch((error: unknown) => {
          if (
            !effectiveExternal &&
            !effectiveReveal &&
            error instanceof GroupSidebarUnavailableError &&
            openImageLightbox(path, effectiveCwd, options?.threadId)
          ) {
            return;
          }
          reportOpenFileFailure(error);
        });
        return;
      }
      if (
        !effectiveExternal &&
        !effectiveReveal &&
        openImageLightbox(path, effectiveCwd, options?.threadId)
      ) {
        return;
      }
      if (!canOpenFiles) return;
      copyText(path, t("markdown.fileOpen.copiedFallback"));
    },
    [
      room.defaultCwd,
      effectiveHideLocalFileActions,
      canOpenFiles,
      onOpenFile,
      openImageLightbox,
      copyText,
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
        threadId: defaultMemberThreadId,
        cwd: room.defaultCwd,
      });
    },
    [isRemoteRoom, defaultMemberThreadId, room.defaultCwd],
  );
  const handleImageLoad = useCallback(() => {
    const el = scrollRef.current;
    if (el && stickToBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, []);

  const memberById = useMemo(
    () => new Map(room.members.map((m) => [m.memberId, m])),
    [room.members],
  );

  // Stabilize per-member visual identity so non-visual updates (`lastDeliveredSeq`, etc.)
  // never break memoization of historical message rows.
  const memberVisualCacheRef = useRef<Map<string, GroupTimelineMemberVisual>>(new Map());
  const memberVisualById = useMemo(() => {
    const prevCache = memberVisualCacheRef.current;
    const nextCache = new Map<string, GroupTimelineMemberVisual>();
    for (const member of room.members) {
      const accent = resolveMemberAccent(member);
      const prev = prevCache.get(member.memberId);
      if (
        prev !== undefined &&
        prev.displayName === member.displayName &&
        prev.harnessId === member.harnessId &&
        prev.roleSlug === member.roleSlug &&
        prev.accent === accent &&
        sameRoleSnapshotVisual(prev.roleSnapshot, member.roleSnapshot)
      ) {
        nextCache.set(member.memberId, prev);
      } else {
        nextCache.set(member.memberId, {
          displayName: member.displayName,
          harnessId: member.harnessId,
          ...(member.roleSlug !== undefined ? { roleSlug: member.roleSlug } : {}),
          ...(member.roleSnapshot !== undefined ? { roleSnapshot: member.roleSnapshot } : {}),
          accent,
        });
      }
    }
    memberVisualCacheRef.current = nextCache;
    return nextCache;
  }, [room.members]);

  const messageBySeq = useMemo(() => new Map(messages.map((m) => [m.seq, m])), [messages]);

  // Persist current room scroll position on room switch or unmount.
  useLayoutEffect(() => {
    const roomId = room.roomId;
    return () => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      const snapshot = lastScrollSnapshotRef.current;
      if (snapshot === null || snapshot.roomId !== roomId || hydratedRoomRef.current !== roomId) {
        return;
      }
      groupStore.saveScrollState(roomId, {
        scrollTop: snapshot.scrollTop,
        followingTail: snapshot.followingTail,
      });
    };
  }, [room.roomId, groupStore]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver !== "function") return;
    const innerEl = innerRef.current;
    const observer = new ResizeObserver(() => {
      if (el.clientHeight === 0 || hydratedRoomRef.current !== room.roomId) return;
      if (stickToBottomRef.current) {
        if (el.scrollHeight - el.scrollTop - el.clientHeight > 1) {
          el.scrollTop = el.scrollHeight;
        }
        lastScrollSnapshotRef.current = {
          roomId: room.roomId,
          scrollTop: el.scrollTop,
          followingTail: true,
        };
        return;
      }
      const nearBottom = isNearBottom(el);
      if (!nearBottom) {
        wasAwayFromBottomRef.current = true;
        setShowToBottom(true);
        return;
      }
      if (wasAwayFromBottomRef.current) {
        updateFollowingTail(true);
        groupStore.setFollowingTail(room.roomId, true);
        lastScrollSnapshotRef.current = {
          roomId: room.roomId,
          scrollTop: el.scrollTop,
          followingTail: true,
        };
      }
    });
    observer.observe(el);
    if (innerEl !== null) observer.observe(innerEl);
    return () => observer.disconnect();
  }, [groupStore, room.roomId, updateFollowingTail]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const firstSeq = messages[0]?.seq ?? 0;
    const latestMessage = messages[messages.length - 1];
    const latestSeq = latestMessage?.seq ?? 0;

    if (hydratedRoomRef.current !== room.roomId) {
      if (messages.length === 0) {
        hydratedRoomRef.current = null;
        lastFirstSeqRef.current = 0;
        lastSeqRef.current = 0;
        headAnchorRef.current = null;
        lastScrollSnapshotRef.current = null;
        updateFollowingTail(true, { forceNotify: true });
        if (pendingLiveScrollRef.current) {
          pendingLiveScrollRef.current = false;
          el.scrollTop = el.scrollHeight;
        }
        return;
      }
      hydratedRoomRef.current = room.roomId;
      pendingLiveScrollRef.current = false;
      const saved = groupStore.getScrollState(room.roomId);
      if (saved !== undefined && !saved.followingTail) {
        const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
        el.scrollTop = Math.min(saved.scrollTop, maxTop);
        groupStore.setFollowingTail(room.roomId, false);
        // Keep the saved non-following intent across pre-image layout; only reveal the button
        // once the viewport is actually away from the tail.
        updateFollowingTail(false, { forceNotify: true, awayFromBottom: !isNearBottom(el) });
        lastScrollSnapshotRef.current = {
          roomId: room.roomId,
          scrollTop: el.scrollTop,
          followingTail: false,
        };
      } else {
        el.scrollTop = el.scrollHeight;
        groupStore.setFollowingTail(room.roomId, true);
        updateFollowingTail(true, { forceNotify: true });
        lastScrollSnapshotRef.current = {
          roomId: room.roomId,
          scrollTop: el.scrollTop,
          followingTail: true,
        };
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
      const nearBottom = isNearBottom(el);
      updateFollowingTail(nearBottom);
      groupStore.setFollowingTail(room.roomId, nearBottom);
      lastScrollSnapshotRef.current = {
        roomId: room.roomId,
        scrollTop: el.scrollTop,
        followingTail: nearBottom,
      };
    } else if (appendedNew && (stickToBottomRef.current || latestMessage?.senderType === "user")) {
      el.scrollTop = el.scrollHeight;
      groupStore.setFollowingTail(room.roomId, true);
      updateFollowingTail(true);
      lastScrollSnapshotRef.current = {
        roomId: room.roomId,
        scrollTop: el.scrollTop,
        followingTail: true,
      };
    } else if (pendingLiveScrollRef.current) {
      pendingLiveScrollRef.current = false;
      if (stickToBottomRef.current) {
        el.scrollTop = el.scrollHeight;
        lastScrollSnapshotRef.current = {
          roomId: room.roomId,
          scrollTop: el.scrollTop,
          followingTail: true,
        };
      }
    }

    lastFirstSeqRef.current = firstSeq;
    lastSeqRef.current = latestSeq;
    captureHeadAnchor(el, firstSeq);
  }, [room.roomId, messages, groupStore, updateFollowingTail, captureHeadAnchor]);

  const handleScroll = useCallback((): void => {
    const el = scrollRef.current;
    if (!el) return;
    const nearBottom = isNearBottom(el);
    updateFollowingTail(nearBottom);
    if (hydratedRoomRef.current === room.roomId) {
      groupStore.setFollowingTail(room.roomId, nearBottom);
      lastScrollSnapshotRef.current = {
        roomId: room.roomId,
        scrollTop: el.scrollTop,
        followingTail: nearBottom,
      };
    }
    if (hydratedRoomRef.current === room.roomId && saveTimerRef.current === null) {
      const roomId = room.roomId;
      saveTimerRef.current = window.setTimeout(() => {
        saveTimerRef.current = null;
        const snapshot = lastScrollSnapshotRef.current;
        if (snapshot === null || snapshot.roomId !== roomId || hydratedRoomRef.current !== roomId) {
          return;
        }
        groupStore.saveScrollState(roomId, {
          scrollTop: snapshot.scrollTop,
          followingTail: snapshot.followingTail,
        });
      }, 150);
    }
  }, [groupStore, room.roomId, updateFollowingTail]);

  const handleScrollToBottom = useCallback((): void => {
    const el = scrollRef.current;
    if (!el) return;
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    pendingLiveScrollRef.current = false;
    el.scrollTop = el.scrollHeight;
    updateFollowingTail(true);
    if (hydratedRoomRef.current === room.roomId) {
      groupStore.setFollowingTail(room.roomId, true);
      lastScrollSnapshotRef.current = {
        roomId: room.roomId,
        scrollTop: el.scrollTop,
        followingTail: true,
      };
      groupStore.saveScrollState(room.roomId, {
        scrollTop: el.scrollTop,
        followingTail: true,
      });
    }
  }, [groupStore, room.roomId, updateFollowingTail]);

  const handleLoadEarlier = useCallback((): void => {
    const el = scrollRef.current;
    if (el) captureHeadAnchor(el, lastFirstSeqRef.current);
    onLoadEarlier();
  }, [captureHeadAnchor, onLoadEarlier]);

  const effectiveHasLiveEntries = hasLiveEntries ?? (liveEntries?.length ?? 0) > 0;

  return (
    <>
      <div className={css.timelineFrame}>
        <div
          ref={scrollRef}
          className={css.timelineScroll}
          data-group-timeline-scroll=""
          onScroll={handleScroll}
        >
          <div ref={innerRef} className={css.timelineInner}>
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

            {messages.length === 0 && !effectiveHasLiveEntries && (
              <div className={css.emptyTimeline}>
                <GroupAvatarStack members={room.members} size="md" />
                <h2 className={css.emptyTitle}>{t("timeline.emptyTitle")}</h2>
                <p className={css.emptyBody}>{t("timeline.emptyBody")}</p>
              </div>
            )}

            {messages.map((msg) => {
              const member = msg.senderMemberId ? memberById.get(msg.senderMemberId) : undefined;
              const memberVisual = msg.senderMemberId
                ? memberVisualById.get(msg.senderMemberId)
                : undefined;
              const harnessId = memberVisual?.harnessId ?? "codex";
              const resolvedThreadId = msg.senderThreadId ?? member?.threadId;
              const messageCwd =
                (resolvedThreadId ? cwdOfThread?.(resolvedThreadId) : undefined) ?? room.defaultCwd;

              let replyToSender: string | undefined;
              let replyToExcerpt: string | undefined;
              if (msg.replyToSeq !== undefined) {
                const target = messageBySeq.get(msg.replyToSeq);
                const targetMember =
                  target?.senderMemberId !== undefined
                    ? memberVisualById.get(target.senderMemberId)
                    : undefined;
                replyToSender =
                  target === undefined
                    ? `#${String(msg.replyToSeq)}`
                    : target.senderType === "user"
                      ? t("timeline.you")
                      : (targetMember?.displayName ??
                        target.senderName ??
                        `#${String(msg.replyToSeq)}`);
                const textExcerpt = target
                  ? stripGroupMentionLinks(target.content).replace(/\s+/gu, " ").trim().slice(0, 72)
                  : "";
                const firstAttachment = target?.attachments?.[0];
                replyToExcerpt =
                  textExcerpt ||
                  (firstAttachment
                    ? firstAttachment.kind === "image"
                      ? t("timeline.attachmentImage")
                      : `${t("timeline.attachmentFile")} ${firstAttachment.name}`
                    : "");
              }

              return (
                <GroupTimelineRow
                  key={msg.messageId}
                  msg={msg}
                  memberVisual={memberVisual}
                  fallbackAccent={PLAIN_HARNESS_ACCENT}
                  resolvedThreadId={resolvedThreadId}
                  harnessLabel={harnessLabelOf(harnessId)}
                  messageCwd={messageCwd}
                  replyToSender={replyToSender}
                  replyToExcerpt={replyToExcerpt}
                  defaultCwd={room.defaultCwd}
                  isRemoteRoom={isRemoteRoom}
                  remoteFilePreview={remoteFilePreview}
                  remoteProxySessionId={remoteProxySessionId}
                  canOpenFiles={canOpenFiles}
                  effectiveHideLocalFileActions={effectiveHideLocalFileActions}
                  mdLabels={mdLabels}
                  imageLabels={imageLabels}
                  expandCodeLabel={expandCodeLabel}
                  collapseCodeLabel={collapseCodeLabel}
                  onJumpThread={onJumpThread}
                  onReply={onReply}
                  onOpenExternalLink={openExternalLink}
                  onOpenFileLink={invokeOpenFile}
                  onOpenAttachmentContextMenu={openAttachmentContextMenu}
                  onOpenContextMenu={setLinkMenu}
                  onPreviewImage={setPreviewImage}
                  onImageLoad={handleImageLoad}
                  t={t}
                />
              );
            })}

            <GroupLiveStack
              roomId={room.roomId}
              liveObserver={liveObserver}
              liveEntries={liveEntries}
              defaultCwd={room.defaultCwd}
              isRemoteRoom={isRemoteRoom}
              remoteFilePreview={remoteFilePreview}
              remoteProxySessionId={remoteProxySessionId}
              canOpenFiles={canOpenFiles}
              effectiveHideLocalFileActions={effectiveHideLocalFileActions}
              harnessLabelOf={harnessLabelOf}
              cwdOfThread={cwdOfThread}
              stoppingMemberIds={stoppingMemberIds}
              onJumpThread={onJumpThread}
              onStopMember={onStopMember}
              mdLabels={mdLabels}
              imageLabels={imageLabels}
              expandCodeLabel={expandCodeLabel}
              collapseCodeLabel={collapseCodeLabel}
              onOpenExternalLink={openExternalLink}
              onOpenFileLink={invokeOpenFile}
              onOpenContextMenu={setLinkMenu}
              scrollRef={scrollRef}
              stickToBottomRef={stickToBottomRef}
              pendingLiveScrollRef={pendingLiveScrollRef}
              t={t}
            />
          </div>
          {previewImage !== null && (
            <GroupImageLightbox
              image={previewImage}
              closeLabel={t("close")}
              onClose={closePreviewImage}
            />
          )}
        </div>
        {showToBottom && (
          <div className={css.toBottomSlot}>
            <button
              type="button"
              className={css.toBottom}
              aria-label={t("timeline.toBottom")}
              data-group-scroll-to-bottom=""
              onClick={handleScrollToBottom}
            >
              <IconChevronDownOutlineRegular />
            </button>
          </div>
        )}
      </div>
      {linkMenu !== null && (
        <GroupLinkMenu
          linkMenu={linkMenu}
          room={room}
          remoteProxySessionId={remoteProxySessionId}
          canOpenFiles={canOpenFiles}
          hideLocalFileActions={effectiveHideLocalFileActions}
          onOpenFile={onOpenFile}
          onClose={closeLinkMenu}
          onPreviewImage={setPreviewImage}
          onOpenFileBypassLightbox={invokeOpenFileBypassLightbox}
          onOpenExternalLink={openExternalLink}
          onCopyText={copyText}
          t={t}
        />
      )}
    </>
  );
});
