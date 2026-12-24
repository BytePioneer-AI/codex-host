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
import clsx from "clsx";
import { MessageMultiple02Icon } from "@hugeicons/core-free-icons";
import { stripGroupMentionLinks } from "@codexhost/shared-contracts/group-chat";
import type {
  GroupAttachment,
  GroupMember,
  GroupMessage,
  GroupRoom,
} from "@codexhost/shared-contracts";
import type { WorkspaceSnapshot } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  DisclosureRow,
  IconChevronDownOutlineRegular,
  ImageLightboxGalleryProvider,
  isEditableScrollTarget,
  locateResponseAnnotation,
  SelectionActions,
  UiIcon,
  writeClipboard,
  type ImageLightboxGalleryContextValue,
  type SelectionAnnotationDraft,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  canUploadGroupAttachments,
  groupAttachmentDownloadUrl,
  groupAttachmentImageUrl,
  hasCustomGroupRpcTransport,
  isDirectGroupAttachmentId,
  isGroupAttachmentsEnabled,
} from "./api.ts";
import { peekGroupAttachmentImage, type GroupAttachmentImageSource } from "./attachment-images.ts";
import {
  collaborationFoldRowKey,
  foldCollaboration,
  foldingLeaderId,
  foldSenderNames,
  groupCollaborationFoldState,
  observeUserTimelineScroll,
  resolveHiddenSavedFoldAnchorId,
  type CollaborationFold,
} from "./collaboration-folds.ts";
import { remoteSessionHostIdOf, resolveMemberHost, type RemotePeerSummaryLike } from "./derive.ts";
import { MAX_GROUP_COMPOSER_ATTACHMENTS, type GroupDraftAnnotation } from "./composer-drafts.ts";
import {
  GroupAvatarStack,
  PLAIN_HARNESS_ACCENT,
  resolveMemberAccent,
} from "./GroupAvatarStack.tsx";
import { FilterFunnelIcon } from "./GroupChatHeader.tsx";
import { GroupLinkMenu, type GroupPreviewImageState } from "./GroupLinkMenu.tsx";
import { GroupLiveStack } from "./GroupLiveStack.tsx";
import {
  isSafeGroupFilePath,
  resolveGroupFileImageUrl,
  type GroupLinkMenuState,
  type GroupOpenFileHandler,
  type GroupOpenFileOptions,
} from "./GroupMessageMarkdown.tsx";
import {
  collectGroupLightboxEntries,
  leaseGroupAttachmentImage,
  resolveGroupGalleryFileEntry,
} from "./group-gallery.ts";
import {
  formatGroupPrivateVisibilityLabel,
  GroupTimelineRow,
  type GroupTimelineMemberVisual,
} from "./GroupTimelineRow.tsx";
import {
  collectInlineSteerReceipts,
  extractInlineSteerReceipt,
  formatGroupSystemNotice,
  type GroupSteerReceiptRecord,
} from "./group-system-notice.ts";
import type { GroupLiveMemberEntry, GroupLiveObserver } from "./live-observer.ts";
import {
  groupAnnotationLabels,
  groupImageAnnotatorLabels,
  groupMarkdownLabels,
  groupSelectionLabels,
} from "./locales.ts";
import { GroupFileOpenTimeoutError, GroupSidebarUnavailableError } from "./open-file.ts";
import {
  buildAgentReplyAnnotationsMap,
  EMPTY_GROUP_ANNOTATIONS,
  parseGroupAnnotatedContent,
} from "./response-annotations.tsx";
import {
  EMPTY_SENDER_FILTER,
  EMPTY_SENDER_FILTER_OPTIONS,
  filterGroupLiveEntries,
  filterGroupMessages,
  matchesSenderFilter,
  serializeSenderFilterKey,
  type GroupSenderFilterOption,
} from "./sender-filter.ts";
import { GroupFindBar } from "./GroupFindBar.tsx";
import type { GroupStore } from "./store.ts";
import {
  GROUP_OWN_MESSAGE_FOLLOW_THRESHOLD_PX,
  useGroupTimelineScroll,
} from "./use-group-timeline-scroll.ts";
import type { MemberPreviewControl } from "./GroupMemberPreview.tsx";
import { GroupPendingCardDock } from "../ui-cards/PendingCardDock.tsx";
import { roomCardScopeKey, uiCardsStore } from "../ui-cards/ui-cards-store.ts";
import css from "./GroupChatPage.module.css";

export {
  GROUP_OWN_MESSAGE_FOLLOW_THRESHOLD_PX,
  isSafeGroupFilePath,
  resolveGroupFileImageUrl,
  type GroupOpenFileHandler,
  type GroupOpenFileOptions,
};

export interface GroupRevealAnnotationRequest {
  readonly roomId: string;
  readonly annotation: GroupDraftAnnotation;
  readonly seq: number;
}

export interface GroupTimelineProps {
  readonly preview?: MemberPreviewControl | undefined;
  readonly room: GroupRoom;
  readonly messages: readonly GroupMessage[];
  readonly steerReceiptsBySeq?:
    Readonly<Record<number, readonly GroupSteerReceiptRecord[]>> | undefined;
  readonly hasMore: boolean;
  readonly loadingOlder: boolean;
  readonly liveEntries?: readonly GroupLiveMemberEntry[] | undefined;
  readonly liveObserver?: GroupLiveObserver | undefined;
  readonly hasLiveEntries?: boolean | undefined;
  readonly harnessLabelOf: (harnessId: string) => string;
  readonly workspacesSnapshot?: Pick<WorkspaceSnapshot, "items"> | undefined;
  readonly peersByHostId?: ReadonlyMap<string, RemotePeerSummaryLike> | undefined;
  readonly cwdOfThread?: ((threadId: string) => string | undefined) | undefined;
  readonly groupStore: GroupStore;
  readonly revealAnnotationRequest?: GroupRevealAnnotationRequest | null | undefined;
  readonly onLoadEarlier: () => void | boolean | Promise<void | boolean>;
  readonly onJumpThread: (threadId: string) => void;
  readonly onStopMember?: ((memberId: string, threadId: string) => void) | undefined;
  readonly stoppingMemberIds?: ReadonlySet<string> | undefined;
  readonly onReply: (message: GroupMessage) => void;
  readonly onFollowingTailChange?: ((followingTail: boolean) => void) | undefined;
  readonly onOpenFile?: GroupOpenFileHandler | undefined;
  readonly hideLocalFileActions?: boolean | undefined;
  readonly selectedSenderIds?: ReadonlySet<string> | undefined;
  readonly selectedSenderSummary?: string | undefined;
  readonly senderFilterOptions?: readonly GroupSenderFilterOption[] | undefined;
  readonly onClearSenderFilter?: (() => void) | undefined;
  readonly onAdjustRelayLimit?: ((message: GroupMessage) => void) | undefined;
  readonly t: TranslateNS<"codexhostGroups">;
}

const OLDER_LOADING_LABEL_DELAY_MS = 200;
/** Header (24px on fine pointers, 44px on coarse pointers) plus the 20px row gap. */
const COLLAPSED_FOLD_ROW_PX = 44;
const COLLAPSED_FOLD_ROW_COARSE_PX = 64;
const COARSE_POINTER_QUERY = "(pointer: coarse)";
const EMPTY_EXPANDED_IDS: ReadonlySet<string> = new Set();
const MAX_FOLD_SENDER_NAMES = 3;

/** Delay the loading label by 200ms so fast local pages finish silently without flicker. */
function DelayedOlderLoadingLabel({ label }: { readonly label: string }): ReactNode {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setVisible(true), OLDER_LOADING_LABEL_DELAY_MS);
    return () => clearTimeout(timer);
  }, []);
  if (!visible) return null;
  return (
    <span className={css.olderLoadingLabel} role="status">
      {label}
    </span>
  );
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
  preview,
  room,
  messages,
  steerReceiptsBySeq,
  hasMore,
  loadingOlder,
  liveEntries,
  liveObserver,
  hasLiveEntries,
  harnessLabelOf,
  workspacesSnapshot,
  peersByHostId,
  cwdOfThread,
  groupStore,
  revealAnnotationRequest = null,
  onLoadEarlier,
  onJumpThread,
  onStopMember,
  stoppingMemberIds,
  onReply,
  onFollowingTailChange,
  onOpenFile,
  hideLocalFileActions = false,
  selectedSenderIds,
  selectedSenderSummary,
  senderFilterOptions = EMPTY_SENDER_FILTER_OPTIONS,
  onClearSenderFilter,
  onAdjustRelayLimit,
  t,
}: GroupTimelineProps): ReactNode {
  const timelineFrameRef = useRef<HTMLDivElement | null>(null);
  const galleryRef = useRef<ImageLightboxGalleryContextValue | null>(null);
  const [linkMenu, setLinkMenu] = useState<GroupLinkMenuState | null>(null);
  const activeFilterIds = selectedSenderIds ?? EMPTY_SENDER_FILTER;
  const isFilterActive = activeFilterIds.size > 0;
  const filterKey = useMemo(() => serializeSenderFilterKey(activeFilterIds), [activeFilterIds]);
  const viewKey = filterKey === "" ? room.roomId : `${room.roomId}::${filterKey}`;
  const filteredMessages = useMemo(
    () => filterGroupMessages(messages, activeFilterIds),
    [messages, activeFilterIds],
  );
  const conversationMessages = useMemo(() => {
    const foldableTargetSeqs = new Set(
      filteredMessages.filter((row) => row.senderType !== "system").map((row) => row.seq),
    );
    return filteredMessages.filter((msg) => {
      const inlineReceipt = extractInlineSteerReceipt(msg, t);
      return !(inlineReceipt !== null && foldableTargetSeqs.has(inlineReceipt.targetSeq));
    });
  }, [filteredMessages, t]);
  const messageBySeq = useMemo(() => new Map(messages.map((m) => [m.seq, m])), [messages]);
  const [, setFoldStateVersion] = useState(0);
  const [isCoarsePointer, setIsCoarsePointer] = useState<boolean>(
    () =>
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia(COARSE_POINTER_QUERY).matches,
  );
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia(COARSE_POINTER_QUERY);
    const onChange = (): void => setIsCoarsePointer(mql.matches);
    onChange();
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);
  const seededViewKeyRef = useRef<string | null>(null);
  const pendingFoldFocusIdRef = useRef<string | null>(null);
  const isRestoringView = seededViewKeyRef.current !== viewKey;
  const storedExpandedIds = groupCollaborationFoldState.getExpanded(room.roomId);
  // A sender filter is an explicit request for those messages, so it shows them unfolded.
  const foldLeaderId = isFilterActive ? undefined : foldingLeaderId(room);
  const savedScrollForSeed =
    isRestoringView && !isFilterActive ? groupStore.getScrollState(room.roomId) : undefined;
  const savedFoldAnchorId = resolveHiddenSavedFoldAnchorId(
    savedScrollForSeed,
    conversationMessages,
    foldLeaderId,
    messageBySeq,
  );
  const expandedMessageIds = useMemo(() => {
    const base = storedExpandedIds ?? EMPTY_EXPANDED_IDS;
    if (savedFoldAnchorId === undefined || base.has(savedFoldAnchorId)) return base;
    return new Set([...base, savedFoldAnchorId]);
  }, [storedExpandedIds, savedFoldAnchorId]);
  // Merge any hidden restored reading anchor into the room's expansion cache once during initial
  // restoration so later incoming messages never re-read saved anchors and open collapsed folds.
  useLayoutEffect(() => {
    if (seededViewKeyRef.current === viewKey) return;
    if (
      savedScrollForSeed !== undefined &&
      savedScrollForSeed.followingTail !== true &&
      messages.length === 0
    ) {
      return;
    }
    seededViewKeyRef.current = viewKey;
    if (
      savedFoldAnchorId !== undefined &&
      groupCollaborationFoldState.mergeExpanded(room.roomId, savedFoldAnchorId)
    ) {
      setFoldStateVersion((v) => v + 1);
    }
  }, [viewKey, room.roomId, savedFoldAnchorId, savedScrollForSeed, messages.length]);
  const folds = useMemo(
    () => foldCollaboration(conversationMessages, foldLeaderId, messageBySeq, expandedMessageIds),
    [conversationMessages, foldLeaderId, messageBySeq, expandedMessageIds],
  );
  const displayMessages = folds.rows;
  const toggleFold = useCallback(
    (fold: CollaborationFold) => {
      const next = new Set(expandedMessageIds);
      for (const msg of fold.messages) {
        if (fold.expanded) next.delete(msg.messageId);
        else next.add(msg.messageId);
      }
      groupCollaborationFoldState.setExpanded(room.roomId, next);
      setFoldStateVersion((v) => v + 1);
    },
    [room.roomId, expandedMessageIds],
  );
  const collapsedFoldRowPx = isCoarsePointer ? COLLAPSED_FOLD_ROW_COARSE_PX : COLLAPSED_FOLD_ROW_PX;
  const fixedRowSize = useCallback(
    (msg: GroupMessage) =>
      folds.foldByRowId.get(msg.messageId)?.expanded === false ? collapsedFoldRowPx : undefined,
    [folds.foldByRowId, collapsedFoldRowPx],
  );
  const rowKey = useCallback(
    (msg: GroupMessage) => collaborationFoldRowKey(msg, folds.foldByRowId, isCoarsePointer),
    [folds.foldByRowId, isCoarsePointer],
  );
  const effectiveHasLiveEntries =
    hasLiveEntries ??
    (liveEntries !== undefined && filterGroupLiveEntries(liveEntries, activeFilterIds).length > 0);

  const scroll = useGroupTimelineScroll({
    roomId: room.roomId,
    viewKey,
    isFilterActive,
    messages: displayMessages,
    allMessages: messages,
    fixedRowSize,
    rowKey,
    activeFilterIds,
    matchesFilter: matchesSenderFilter,
    hasMore,
    loadingOlder,
    hasLiveEntries: effectiveHasLiveEntries,
    groupStore,
    onLoadEarlier,
    onFollowingTailChange,
  });

  const displayMessagesRef = useRef(displayMessages);
  displayMessagesRef.current = displayMessages;

  useEffect(() => {
    return uiCardsStore.registerScopeLocator(roomCardScopeKey(room.roomId), (cardId) => {
      const index = displayMessagesRef.current.findIndex((item) => item.uiCardId === cardId);
      if (index < 0) return false;
      scroll.virtualizer.scrollToIndex(index, { align: "center" });
      return true;
    });
  }, [room.roomId, scroll.virtualizer]);

  const showToast = useCallback(
    (text: string) => {
      groupStore.showNotice(text);
    },
    [groupStore],
  );

  const closeLinkMenu = useCallback(() => setLinkMenu(null), []);

  const mdLabels = useMemo(() => groupMarkdownLabels(t), [t]);
  const selectionLabels = useMemo(() => groupSelectionLabels(t), [t]);
  const annotationLabels = useMemo(() => groupAnnotationLabels(t), [t]);
  const replyAnnotationsBySeq = useMemo(() => buildAgentReplyAnnotationsMap(messages), [messages]);
  const lastHandledRevealSeqRef = useRef(0);
  const pendingRevealRef = useRef<{
    readonly annotation: GroupDraftAnnotation;
    attempts: number;
  } | null>(null);
  const [revealRetryTick, setRevealRetryTick] = useState(0);
  const revealHoverTimerRef = useRef<number | null>(null);

  const handleAddSelection = useCallback(
    (draft: SelectionAnnotationDraft, host: Element): boolean => {
      const from = host.getAttribute("data-selection-from")?.trim() || undefined;
      const rawSeq = host.getAttribute("data-selection-seq");
      const seq = rawSeq !== null && /^\d+$/u.test(rawSeq) ? Number(rawSeq) : undefined;
      return groupStore.composerDrafts.addAnnotation(room.roomId, {
        ...draft,
        ...(from !== undefined ? { from } : {}),
        ...(seq !== undefined ? { seq } : {}),
      });
    },
    [groupStore, room.roomId],
  );
  const annotatorLabels = useMemo(() => groupImageAnnotatorLabels(t), [t]);
  const imageLabels = useMemo(
    () => ({
      open: t("markdown.image.open"),
      loading: t("markdown.image.loading"),
      failed: t("markdown.image.failed"),
      dialog: t("markdown.image.dialog"),
      close: t("markdown.image.close"),
      annotator: annotatorLabels,
    }),
    [annotatorLabels, t],
  );
  const canInsertAnnotatedImage = canUploadGroupAttachments(room);
  const insertAnnotatedImage = useCallback(
    (file: File): boolean => {
      if (!canInsertAnnotatedImage) return false;
      const { added, limitExceeded } = groupStore.composerDrafts.enqueueFiles(room.roomId, [file]);
      if (limitExceeded) {
        showToast(t("composer.attachmentLimit", { max: String(MAX_GROUP_COMPOSER_ATTACHMENTS) }));
      }
      if (added > 0) {
        showToast(t("image.annotator.toastInserted"));
        return true;
      }
      return false;
    },
    [canInsertAnnotatedImage, groupStore, room.roomId, showToast, t],
  );
  const expandCodeLabel = useCallback(
    (count: number) => t("markdown.codeBlock.expand", { count }),
    [t],
  );
  const collapseCodeLabel = t("markdown.codeBlock.collapse");
  const isRemoteRoom = room.remote !== undefined;
  const remoteAttachments = room.remote?.attachments === true;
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
    (value: string, successText?: string): Promise<boolean> =>
      writeClipboard(value).then((copied) => {
        if (!copied) {
          showToast(t("markdown.linkMenu.copyFailed"));
        } else if (successText) {
          showToast(successText);
        }
        return copied;
      }),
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
  const isRemoteFileContext = useCallback(
    (threadId?: string): boolean => {
      if (isRemoteRoom) return true;
      if (threadId === undefined) return false;
      if (remoteSessionHostIdOf(threadId) !== undefined) return true;
      const matchedMember = room.members.find((m) => m.threadId === threadId);
      return (
        matchedMember !== undefined &&
        resolveMemberHost(matchedMember, room, workspacesSnapshot, peersByHostId).isRemote
      );
    },
    [isRemoteRoom, room, workspacesSnapshot, peersByHostId],
  );
  const galleryLabels = useMemo(
    () => ({
      dialog: t("markdown.image.dialog"),
      close: t("close"),
      previous: t("markdown.image.previous"),
      next: t("markdown.image.next"),
      loading: t("markdown.image.loading"),
      failed: t("markdown.image.failed"),
      annotator: annotatorLabels,
    }),
    [annotatorLabels, t],
  );
  const collectGalleryItems = useCallback(
    () =>
      collectGroupLightboxEntries({
        room,
        messages: filteredMessages,
        liveEntries: liveEntries ?? liveObserver?.getSnapshot().entries,
        isRemoteRoom,
        remoteAttachments,
        remoteFilePreview,
        remoteProxySessionId,
        cwdOfThread,
        workspacesSnapshot,
        peersByHostId,
        baseUri: typeof document === "undefined" ? undefined : document.baseURI,
      }),
    [
      cwdOfThread,
      filteredMessages,
      isRemoteRoom,
      liveEntries,
      liveObserver,
      peersByHostId,
      remoteAttachments,
      remoteFilePreview,
      remoteProxySessionId,
      room,
      workspacesSnapshot,
    ],
  );
  const resolveGalleryFilePath = useCallback(
    (path: string) =>
      resolveGroupGalleryFileEntry({
        room,
        rawPath: path,
        isRemoteRoom,
        remoteFilePreview,
        remoteProxySessionId,
        workspacesSnapshot,
        peersByHostId,
        baseUri: typeof document === "undefined" ? undefined : document.baseURI,
      }),
    [
      isRemoteRoom,
      peersByHostId,
      remoteFilePreview,
      remoteProxySessionId,
      room,
      workspacesSnapshot,
    ],
  );
  const openPreviewInGallery = useCallback((image: GroupPreviewImageState): void => {
    const rpcSource = image.rpcSource;
    const directUrl = rpcSource !== undefined ? undefined : image.url;
    const rpcPeeked = rpcSource !== undefined ? peekGroupAttachmentImage(rpcSource) : undefined;
    const fallbackKey =
      image.galleryKey ??
      (rpcSource !== undefined
        ? "attachmentId" in rpcSource
          ? `group-att:${rpcSource.attachmentId}`
          : `group-path:${rpcSource.path}`
        : image.url !== undefined
          ? `url:${image.url}`
          : `group-name:${image.name}`);
    galleryRef.current?.openImage({
      key: image.galleryKey,
      src: directUrl,
      alt: image.name,
      fileName: image.name,
      filePath: image.filePath,
      returnFocusTarget: image.returnFocusTarget,
      fallbackEntry: {
        key: fallbackKey,
        src: directUrl ?? rpcPeeked ?? "",
        alt: image.name,
        fileName: image.name,
        filePath: image.filePath,
        loadOriginal:
          rpcSource !== undefined ? () => leaseGroupAttachmentImage(rpcSource) : undefined,
        returnFocusTarget: image.returnFocusTarget,
      },
    });
  }, []);
  const openImageLightbox = useCallback(
    (path: string, effectiveCwd: string, threadId?: string): boolean => {
      const entry = resolveGroupGalleryFileEntry({
        room,
        rawPath: path,
        effectiveCwd,
        threadId,
        isRemoteRoom,
        remoteFilePreview,
        remoteProxySessionId,
        workspacesSnapshot,
        peersByHostId,
        baseUri: typeof document === "undefined" ? undefined : document.baseURI,
      });
      if (entry === undefined) return false;
      return (
        galleryRef.current?.openImage({
          key: entry.key,
          src: entry.src || undefined,
          alt: entry.alt,
          fileName: entry.fileName,
          filePath: entry.filePath,
          fallbackEntry: entry,
        }) === true
      );
    },
    [
      room,
      isRemoteRoom,
      remoteFilePreview,
      remoteProxySessionId,
      workspacesSnapshot,
      peersByHostId,
    ],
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
      const bypassHostLocalOpen =
        hasCustomGroupRpcTransport() && isRemoteFileContext(options?.threadId);
      if (canOpenFiles && onOpenFile !== undefined && !bypassHostLocalOpen) {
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
      isRemoteFileContext,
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
      if (
        onOpenFile === undefined ||
        (hasCustomGroupRpcTransport() && isRemoteFileContext(options?.threadId))
      ) {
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
      isRemoteFileContext,
      copyText,
      defaultMemberThreadId,
      reportOpenFileFailure,
      showToast,
      t,
    ],
  );
  const openAttachmentContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLElement>, item: GroupAttachment) => {
      const useCustomRpc = hasCustomGroupRpcTransport();
      const downloadUrl =
        !useCustomRpc &&
        isGroupAttachmentsEnabled() &&
        isDirectGroupAttachmentId(item.attachmentId) &&
        (!isRemoteRoom || remoteAttachments)
          ? groupAttachmentDownloadUrl(item.attachmentId, {
              ...(isRemoteRoom ? { roomId: room.roomId } : {}),
              name: item.name,
            })
          : undefined;
      const previewImageSource: GroupAttachmentImageSource | undefined =
        useCustomRpc && !isRemoteRoom && item.kind === "image"
          ? item.attachmentId.startsWith("web-image:")
            ? { roomId: room.roomId, attachmentId: item.attachmentId }
            : isSafeGroupFilePath(item.path)
              ? { roomId: room.roomId, path: item.path }
              : undefined
          : undefined;
      const previewImageUrl =
        previewImageSource === undefined &&
        !useCustomRpc &&
        item.kind === "image" &&
        isGroupAttachmentsEnabled() &&
        item.attachmentId.startsWith("web-image:") &&
        (!isRemoteRoom || remoteAttachments)
          ? groupAttachmentImageUrl(item.attachmentId, isRemoteRoom ? room.roomId : undefined)
          : undefined;
      const canOpenAttachment =
        canOpenFiles &&
        isSafeGroupFilePath(item.path) &&
        (!isRemoteRoom || remoteProxySessionId !== undefined);
      if (
        isRemoteRoom &&
        !canOpenAttachment &&
        downloadUrl === undefined &&
        previewImageUrl === undefined &&
        previewImageSource === undefined
      ) {
        return;
      }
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
        ...(previewImageUrl !== undefined ? { previewImageUrl } : {}),
        ...(previewImageSource !== undefined ? { previewImageSource } : {}),
        ...(downloadUrl !== undefined ? { downloadUrl, downloadName: item.name } : {}),
      });
    },
    [
      isRemoteRoom,
      remoteAttachments,
      canOpenFiles,
      remoteProxySessionId,
      room.roomId,
      defaultMemberThreadId,
      room.defaultCwd,
    ],
  );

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
      const host = resolveMemberHost(member, room, workspacesSnapshot, peersByHostId);
      const hostId = !isRemoteRoom && host.isRemote ? host.hostId : undefined;
      const hostDisplayName = hostId !== undefined ? host.displayName : undefined;
      const hostColor = hostId !== undefined ? host.color : undefined;
      const prev = prevCache.get(member.memberId);
      if (
        prev !== undefined &&
        prev.displayName === member.displayName &&
        prev.harnessId === member.harnessId &&
        prev.hostId === hostId &&
        prev.hostDisplayName === hostDisplayName &&
        prev.hostColor === hostColor &&
        prev.roleSlug === member.roleSlug &&
        prev.accent === accent &&
        sameRoleSnapshotVisual(prev.roleSnapshot, member.roleSnapshot)
      ) {
        nextCache.set(member.memberId, prev);
      } else {
        nextCache.set(member.memberId, {
          displayName: member.displayName,
          harnessId: member.harnessId,
          ...(hostId !== undefined ? { hostId } : {}),
          ...(hostDisplayName !== undefined ? { hostDisplayName } : {}),
          ...(hostColor !== undefined ? { hostColor } : {}),
          ...(member.roleSlug !== undefined ? { roleSlug: member.roleSlug } : {}),
          ...(member.roleSnapshot !== undefined ? { roleSnapshot: member.roleSnapshot } : {}),
          accent,
        });
      }
    }
    memberVisualCacheRef.current = nextCache;
    return nextCache;
  }, [room, isRemoteRoom, workspacesSnapshot, peersByHostId]);

  const inlineSteerReceipts = useMemo(
    () =>
      collectInlineSteerReceipts({
        messages,
        room,
        recordedReceiptsBySeq: steerReceiptsBySeq,
        t,
      }),
    [messages, room, steerReceiptsBySeq, t],
  );

  useLayoutEffect(() => {
    if (!isFilterActive) return;
    return groupStore.acquireSenderFilterProtection(room.roomId);
  }, [groupStore, room.roomId, isFilterActive]);

  const flashAnnotationHighlight = useCallback(
    (annotationId: string) => {
      groupStore.composerDrafts.setHoveredAnnotation(room.roomId, annotationId);
      if (revealHoverTimerRef.current !== null) {
        window.clearTimeout(revealHoverTimerRef.current);
      }
      const targetRoomId = room.roomId;
      revealHoverTimerRef.current = window.setTimeout(() => {
        revealHoverTimerRef.current = null;
        if (
          groupStore.composerDrafts.getSnapshot(targetRoomId).hoveredAnnotationId === annotationId
        ) {
          groupStore.composerDrafts.setHoveredAnnotation(targetRoomId, null);
        }
      }, 1_400);
    },
    [groupStore, room.roomId],
  );

  const alignMountedAnnotation = useCallback(
    (annotation: GroupDraftAnnotation): boolean => {
      const scrollEl = scroll.scrollRef.current;
      const innerEl = scroll.innerRef.current;
      if (scrollEl === null || innerEl === null) return false;
      const scrollTopEdge = scrollEl.getBoundingClientRect().top;
      let targetTop: number | null = null;
      if (annotation.anchor !== undefined) {
        const located = locateResponseAnnotation(innerEl, annotation.anchor, annotation.text);
        if (located !== undefined) {
          const rect =
            Array.from(located.range.getClientRects()).find(
              (candidate) => candidate.width !== 0 || candidate.height !== 0,
            ) ??
            (() => {
              const fallback = located.range.getBoundingClientRect();
              return fallback.width === 0 && fallback.height === 0 ? undefined : fallback;
            })();
          if (rect !== undefined) {
            targetTop = Math.max(
              0,
              scrollEl.scrollTop + rect.top - scrollTopEdge - scrollEl.clientHeight * 0.3,
            );
          }
        }
      }
      if (targetTop === null && annotation.seq !== undefined) {
        const row = innerEl.querySelector<HTMLElement>(
          `[data-group-msg-seq="${String(annotation.seq)}"]`,
        );
        if (row !== null) {
          targetTop = Math.max(
            0,
            scrollEl.scrollTop +
              row.getBoundingClientRect().top -
              scrollTopEdge -
              scrollEl.clientHeight * 0.25,
          );
        }
      }
      if (targetTop === null) return false;
      scroll.scrollToNavigationTop(targetTop);
      flashAnnotationHighlight(annotation.id);
      return true;
    },
    [flashAnnotationHighlight, scroll],
  );

  useEffect(() => {
    pendingRevealRef.current = null;
    pendingFoldFocusIdRef.current = null;
    return () => {
      if (revealHoverTimerRef.current !== null) {
        window.clearTimeout(revealHoverTimerRef.current);
        revealHoverTimerRef.current = null;
      }
    };
  }, [room.roomId]);

  // Clear a pending tail-return mark once the user actively scrolls away after opening a fold;
  // programmatic scroll writes (fold hold or room restore) leave the mark intact.
  useEffect(() => {
    const scrollEl = scroll.scrollRef.current;
    if (scrollEl === null) return;
    return observeUserTimelineScroll(scrollEl, isEditableScrollTarget, () => {
      groupCollaborationFoldState.clearResumeFollow(room.roomId);
    });
  }, [room.roomId, scroll.scrollRef]);

  // Representation-scoped row keys remount a fold header when toggled; restore focus for keyboard
  // users without scrolling the viewport away from the new position.
  useLayoutEffect(() => {
    const targetRowId = pendingFoldFocusIdRef.current;
    if (targetRowId === null) return;
    pendingFoldFocusIdRef.current = null;
    const innerEl = scroll.innerRef.current;
    if (innerEl === null) return;
    for (const row of innerEl.querySelectorAll<HTMLElement>("[data-collaboration-fold-row-id]")) {
      if (row.getAttribute("data-collaboration-fold-row-id") !== targetRowId) continue;
      row.querySelector<HTMLElement>("[data-disclosure-row]")?.focus({ preventScroll: true });
      break;
    }
  }, [displayMessages, folds.foldByRowId, scroll.innerRef]);

  useEffect(() => {
    if (
      revealAnnotationRequest === null ||
      revealAnnotationRequest.roomId !== room.roomId ||
      revealAnnotationRequest.seq === lastHandledRevealSeqRef.current
    ) {
      return;
    }
    lastHandledRevealSeqRef.current = revealAnnotationRequest.seq;
    const target = revealAnnotationRequest.annotation;
    const hiddenFold = target.seq !== undefined ? folds.foldBySeq.get(target.seq) : undefined;
    if (hiddenFold !== undefined && !hiddenFold.expanded) {
      toggleFold(hiddenFold);
      pendingRevealRef.current = { annotation: target, attempts: 0 };
      setRevealRetryTick((n) => n + 1);
      return;
    }
    if (alignMountedAnnotation(target)) return;
    if (target.seq !== undefined && scroll.revealMessageBySeq(target.seq, "center")) {
      pendingRevealRef.current = { annotation: target, attempts: 0 };
      setRevealRetryTick((n) => n + 1);
      return;
    }
    showToast(t("annotation.revealUnavailable"));
  }, [
    revealAnnotationRequest,
    room.roomId,
    folds.foldBySeq,
    toggleFold,
    alignMountedAnnotation,
    scroll,
    showToast,
    t,
  ]);

  useLayoutEffect(() => {
    const pending = pendingRevealRef.current;
    if (pending === null) return;
    if (alignMountedAnnotation(pending.annotation)) {
      pendingRevealRef.current = null;
      return;
    }
    if (pending.attempts < 2) {
      pending.attempts += 1;
      if (pending.annotation.seq !== undefined) {
        scroll.revealMessageBySeq(pending.annotation.seq, "center");
      }
      setRevealRetryTick((n) => n + 1);
      return;
    }
    pendingRevealRef.current = null;
    showToast(t("annotation.revealUnavailable"));
  }, [revealRetryTick, displayMessages, alignMountedAnnotation, scroll, showToast, t]);

  const virtualItems = scroll.virtualizer.getVirtualItems();
  const totalSize = scroll.virtualizer.getTotalSize();
  const firstItem = virtualItems[0];
  const lastItem = virtualItems.at(-1);
  // Top spacer geometry with negative lead margin for `@tanstack/virtual-core >= 3.22.2`
  // iOS `_holdOffset` corrections.
  const beforeOffset = firstItem === undefined ? 0 : firstItem.start;
  const beforeSpacerHeight = Math.max(0, beforeOffset);
  const negativeLeadMargin = beforeOffset < 0 ? beforeOffset : 0;
  const afterSpacerHeight = Math.max(0, totalSize - (lastItem?.end ?? 0));

  const renderMessageRow = (msg: GroupMessage): ReactNode => {
    const member = msg.senderMemberId ? memberById.get(msg.senderMemberId) : undefined;
    const memberVisual = msg.senderMemberId ? memberVisualById.get(msg.senderMemberId) : undefined;
    const harnessId = memberVisual?.harnessId ?? "codex";
    const resolvedThreadId = msg.senderThreadId ?? member?.threadId;
    const senderHost =
      member !== undefined
        ? resolveMemberHost(member, room, workspacesSnapshot, peersByHostId)
        : undefined;
    const rowIsRemoteSender =
      isRemoteRoom ||
      senderHost?.isRemote === true ||
      msg.senderHostId !== undefined ||
      (resolvedThreadId !== undefined && remoteSessionHostIdOf(resolvedThreadId) !== undefined);
    const rowRemoteFilePreview = isRemoteRoom
      ? remoteFilePreview
      : senderHost?.filePreview === true;
    const rowCanOpenFiles =
      msg.senderType === "user" ? canOpenFiles : !rowIsRemoteSender || rowRemoteFilePreview;
    const rowHideLocalFileActions =
      msg.senderType === "user"
        ? effectiveHideLocalFileActions
        : effectiveHideLocalFileActions || rowIsRemoteSender;
    const messageCwd =
      (resolvedThreadId ? cwdOfThread?.(resolvedThreadId) : undefined) ??
      member?.cwd ??
      room.defaultCwd;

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
            : (targetMember?.displayName ?? target.senderName ?? `#${String(msg.replyToSeq)}`);
      const parsedTarget =
        target !== undefined && target.senderType === "user"
          ? parseGroupAnnotatedContent(target.content)
          : null;
      const excerptSource =
        parsedTarget !== null
          ? parsedTarget.body || parsedTarget.annotations[0]?.text || ""
          : (target?.content ?? "");
      const textExcerpt = excerptSource
        ? stripGroupMentionLinks(excerptSource).replace(/\s+/gu, " ").trim().slice(0, 72)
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

    const systemNotice =
      msg.senderType === "system"
        ? formatGroupSystemNotice(msg, room, t, workspacesSnapshot, peersByHostId)
        : undefined;
    const privateVisibilityLabel =
      formatGroupPrivateVisibilityLabel(
        msg.visibleToMemberIds,
        (memberId) =>
          memberVisualById.get(memberId)?.displayName ?? memberById.get(memberId)?.displayName,
        t,
      ) ?? undefined;

    const interactionAnswerMemberName =
      msg.interactionAnswer === undefined
        ? undefined
        : ((msg.interactionAnswer.memberId !== undefined
            ? (memberVisualById.get(msg.interactionAnswer.memberId)?.displayName ??
              memberById.get(msg.interactionAnswer.memberId)?.displayName)
            : undefined) ?? msg.interactionAnswer.memberName);

    return (
      <GroupTimelineRow
        msg={msg}
        deliveryReceipt={inlineSteerReceipts.get(msg.seq)}
        privateVisibilityLabel={privateVisibilityLabel}
        interactionAnswerMemberName={interactionAnswerMemberName}
        systemNotice={systemNotice}
        memberVisual={memberVisual}
        fallbackAccent={PLAIN_HARNESS_ACCENT}
        resolvedThreadId={resolvedThreadId}
        harnessLabel={harnessLabelOf(harnessId)}
        messageCwd={messageCwd}
        replyToSender={replyToSender}
        replyToExcerpt={replyToExcerpt}
        defaultCwd={room.defaultCwd}
        isRemoteRoom={isRemoteRoom}
        roomHostId={room.remote?.hostId}
        isRemoteSender={rowIsRemoteSender}
        remoteAttachments={remoteAttachments}
        remoteFilePreview={rowRemoteFilePreview}
        remoteProxySessionId={
          rowIsRemoteSender ? (resolvedThreadId ?? remoteProxySessionId) : remoteProxySessionId
        }
        canOpenFiles={rowCanOpenFiles}
        effectiveHideLocalFileActions={rowHideLocalFileActions}
        mdLabels={mdLabels}
        annotationLabels={annotationLabels}
        draftStore={groupStore.composerDrafts}
        replyAnnotations={
          msg.senderType === "agent"
            ? (replyAnnotationsBySeq.get(msg.seq) ?? EMPTY_GROUP_ANNOTATIONS)
            : EMPTY_GROUP_ANNOTATIONS
        }
        imageLabels={imageLabels}
        onInsertAnnotatedImage={canInsertAnnotatedImage ? insertAnnotatedImage : undefined}
        expandCodeLabel={expandCodeLabel}
        collapseCodeLabel={collapseCodeLabel}
        onJumpThread={onJumpThread}
        onReply={onReply}
        onCopyMessage={copyText}
        onOpenExternalLink={openExternalLink}
        onOpenFileLink={invokeOpenFile}
        onOpenAttachmentContextMenu={openAttachmentContextMenu}
        onOpenContextMenu={setLinkMenu}
        onPreviewImage={openPreviewInGallery}
        onImageLoad={scroll.notifyTailGrowth}
        onAdjustRelayLimit={onAdjustRelayLimit}
        t={t}
      />
    );
  };

  // Opening a fold while following the tail would push its header out of view, so hold the reading
  // position until that fold closes again.
  const handleFoldToggle = (fold: CollaborationFold): void => {
    const foldHeaderId = fold.messages[0]?.messageId;
    const activeEl = typeof document === "undefined" ? null : document.activeElement;
    const focusedFoldRow =
      activeEl instanceof HTMLElement
        ? activeEl.closest<HTMLElement>("[data-collaboration-fold-row-id]")
        : null;
    if (
      foldHeaderId !== undefined &&
      focusedFoldRow?.getAttribute("data-collaboration-fold-row-id") === foldHeaderId
    ) {
      pendingFoldFocusIdRef.current = foldHeaderId;
    }
    const scrollTop = scroll.scrollRef.current?.scrollTop;
    const foldIds = fold.messages.map((msg) => msg.messageId);
    if (!fold.expanded) {
      if (scroll.followingTail && scrollTop !== undefined) {
        scroll.scrollToNavigationTop(scrollTop);
        groupCollaborationFoldState.markResumeFollow(room.roomId, foldIds);
      } else {
        // Opening another fold while browsing history supersedes any earlier tail-return mark.
        groupCollaborationFoldState.clearResumeFollow(room.roomId);
      }
    } else if (groupCollaborationFoldState.consumeResumeFollow(room.roomId, foldIds)) {
      scroll.returnToBottom();
    }
    toggleFold(fold);
  };

  const renderFoldHeader = (fold: CollaborationFold): ReactNode => {
    const names = foldSenderNames(fold, (msg) =>
      msg.senderMemberId === undefined
        ? msg.senderName
        : (memberVisualById.get(msg.senderMemberId)?.displayName ??
          memberById.get(msg.senderMemberId)?.displayName ??
          msg.senderName),
    );
    const shown = names.slice(0, MAX_FOLD_SENDER_NAMES).join("、");
    return (
      <DisclosureRow
        icon={<UiIcon icon={MessageMultiple02Icon} size={14} />}
        title={t(
          names.length > MAX_FOLD_SENDER_NAMES ? "timeline.fold.titleMore" : "timeline.fold.title",
          {
            count: fold.messages.length,
            names: shown,
            people: names.length,
            more: names.length - MAX_FOLD_SENDER_NAMES,
          },
        )}
        open={fold.expanded}
        expandable
        expandOnRowClick
        onToggle={() => handleFoldToggle(fold)}
        className={clsx(css.collaborationFold, fold.expanded && css.collaborationFoldOpen)}
        rowClassName={css.collaborationFoldRow}
      />
    );
  };

  return (
    <ImageLightboxGalleryProvider
      scopeKey={room.roomId}
      containerRef={timelineFrameRef}
      galleryRef={galleryRef}
      collectItems={collectGalleryItems}
      resolveFilePath={resolveGalleryFilePath}
      labels={galleryLabels}
      onInsertAnnotatedImage={canInsertAnnotatedImage ? insertAnnotatedImage : null}
    >
      <div ref={timelineFrameRef} className={css.timelineFrame} data-group-virtualized="">
        <GroupFindBar
          roomId={room.roomId}
          messages={filteredMessages}
          senderFilterOptions={senderFilterOptions}
          selectedSenderIds={selectedSenderIds}
          hasMore={hasMore}
          loadingOlder={loadingOlder}
          onLoadEarlier={scroll.loadEarlier}
          scopeRef={timelineFrameRef}
          scrollRef={scroll.scrollRef}
          innerRef={scroll.innerRef}
          revealMessageBySeq={scroll.revealMessageBySeq}
          scrollToNavigationTop={scroll.scrollToNavigationTop}
          t={t}
        />
        <div
          ref={scroll.scrollRef}
          className={css.timelineScroll}
          data-group-timeline-scroll=""
          data-group-room-id={room.roomId}
          data-group-view-key={viewKey}
        >
          <div ref={scroll.innerRef} className={css.timelineInner}>
            {hasMore &&
              !(isFilterActive && filteredMessages.length === 0 && !effectiveHasLiveEntries) && (
                <div
                  ref={scroll.olderSentinelRef}
                  className={css.olderSentinel}
                  data-group-older-sentinel=""
                >
                  {loadingOlder && (
                    <DelayedOlderLoadingLabel label={t("timeline.loadingEarlier")} />
                  )}
                </div>
              )}

            {!isFilterActive && messages.length === 0 && !effectiveHasLiveEntries && (
              <div className={css.emptyTimeline}>
                <GroupAvatarStack
                  members={room.members}
                  avatar={room.avatar}
                  hostId={room.remote?.hostId}
                  size="md"
                />
                <h2 className={css.emptyTitle}>{t("timeline.emptyTitle")}</h2>
                <p className={css.emptyBody}>{t("timeline.emptyBody")}</p>
              </div>
            )}

            {isFilterActive && filteredMessages.length === 0 && !effectiveHasLiveEntries && (
              <div className={css.emptyTimeline} data-group-filter-empty="">
                <span className={css.filterEmptyIconWrap} aria-hidden="true">
                  <FilterFunnelIcon size={20} />
                </span>
                <h2 className={css.emptyTitle}>{t("filter.emptyTitle")}</h2>
                <p className={css.emptyBody}>
                  {t(hasMore ? "filter.emptyBodyHasMore" : "filter.emptyBody", {
                    names: selectedSenderSummary ?? "",
                  })}
                </p>
                <div className={css.filterEmptyActions}>
                  {hasMore && (
                    <button
                      type="button"
                      className={clsx(css.filterEmptyAction, css.filterEmptyPrimaryAction)}
                      disabled={loadingOlder}
                      data-group-filter-empty-load-earlier=""
                      onClick={scroll.loadEarlier}
                    >
                      {loadingOlder ? t("timeline.loadingEarlier") : t("timeline.loadEarlier")}
                    </button>
                  )}
                  {onClearSenderFilter !== undefined && (
                    <button
                      type="button"
                      className={css.filterEmptyAction}
                      data-group-filter-empty-clear=""
                      onClick={onClearSenderFilter}
                    >
                      {t("filter.clearFilter")}
                    </button>
                  )}
                </div>
              </div>
            )}

            {displayMessages.length > 0 && (
              <>
                {beforeSpacerHeight > 0 && (
                  <div style={{ height: beforeSpacerHeight }} aria-hidden="true" />
                )}
                {virtualItems.map((virtualItem, i) => {
                  const msg = displayMessages[virtualItem.index];
                  if (msg === undefined) return null;
                  const fold = folds.foldByRowId.get(msg.messageId);
                  return (
                    <div
                      key={virtualItem.key}
                      data-index={virtualItem.index}
                      data-collaboration-fold-row-id={
                        fold !== undefined ? msg.messageId : undefined
                      }
                      ref={scroll.virtualizer.measureElement}
                      className={css.virtualRow}
                      style={
                        i === 0 && negativeLeadMargin < 0
                          ? { marginTop: negativeLeadMargin }
                          : undefined
                      }
                    >
                      {fold !== undefined && renderFoldHeader(fold)}
                      {fold?.expanded !== false && renderMessageRow(msg)}
                    </div>
                  );
                })}
                {afterSpacerHeight > 0 && (
                  <div style={{ height: afterSpacerHeight }} aria-hidden="true" />
                )}
              </>
            )}

            <GroupLiveStack
              preview={preview}
              roomId={room.roomId}
              roomRemote={room.remote}
              workspacesSnapshot={workspacesSnapshot}
              peersByHostId={peersByHostId}
              liveObserver={liveObserver}
              liveEntries={liveEntries}
              selectedSenderIds={activeFilterIds}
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
              onInsertAnnotatedImage={canInsertAnnotatedImage ? insertAnnotatedImage : undefined}
              expandCodeLabel={expandCodeLabel}
              collapseCodeLabel={collapseCodeLabel}
              onOpenExternalLink={openExternalLink}
              onOpenFileLink={invokeOpenFile}
              onOpenContextMenu={setLinkMenu}
              onTailGrowth={scroll.notifyTailGrowth}
              t={t}
            />
          </div>
        </div>
        {scroll.showReturnButton && (
          <div className={css.toBottomSlot}>
            <button
              type="button"
              className={css.toBottom}
              aria-label={t("timeline.toBottom")}
              data-group-scroll-to-bottom=""
              onClick={scroll.returnToBottom}
            >
              <IconChevronDownOutlineRegular />
            </button>
          </div>
        )}
        <GroupPendingCardDock roomId={room.roomId} hostId={room.remote?.hostId} />
      </div>
      <SelectionActions
        key={room.roomId}
        labels={selectionLabels}
        onAdd={handleAddSelection}
        container={scroll.innerRef}
      />
      {linkMenu !== null && (
        <GroupLinkMenu
          linkMenu={linkMenu}
          room={room}
          remoteProxySessionId={remoteProxySessionId}
          canOpenFiles={canOpenFiles}
          hideLocalFileActions={effectiveHideLocalFileActions}
          onOpenFile={hasCustomGroupRpcTransport() && isRemoteRoom ? undefined : onOpenFile}
          onClose={closeLinkMenu}
          onPreviewImage={openPreviewInGallery}
          onOpenFileBypassLightbox={invokeOpenFileBypassLightbox}
          onOpenExternalLink={openExternalLink}
          onCopyText={copyText}
          t={t}
        />
      )}
    </ImageLightboxGalleryProvider>
  );
});
