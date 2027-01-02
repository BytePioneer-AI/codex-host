/** Memoized historical message rows for GroupTimeline so live updates and new messages never re-render unchanged history. */
import {
  memo,
  useCallback,
  useEffect,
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
  ClipboardCheckIcon,
  ClockCircleIcon,
  GlobalIcon,
  SelectionIcon,
} from "@solar-icons/react/linear";
import {
  browserAnnotationHost,
  browserAnnotationLabel,
  splitBrowserAnnotationsPrompt,
  type BrowserElementAnnotation,
} from "@codexhost/shared-contracts/browser-annotation";
import {
  GROUP_MEMBER_MENTION_ALL_TARGET,
  splitGroupMentionSegments,
  stripGroupMentionLinks,
} from "@codexhost/shared-contracts/group-chat";
import { resolveRemotePeerColor } from "@codexhost/shared-contracts/remote-peers";
import type {
  GroupAttachment,
  GroupMember,
  GroupMessage,
  ResponseAnnotation,
} from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  clampMultiClickSelection,
  hasCoarsePrimaryPointer,
  IconCheckOutlineRegular,
  IconCopyOutlineRegular,
  freshImageUrl,
  InlineImageLoading,
  isControlledSameOriginImageUrl,
  nextImageLoad,
  isInsideAnnotationMark,
  observeControlledImageViewport,
  ResponseAnnotationChip,
  selectionAnswerClassName,
  Tooltip,
  useControlledImagePreview,
  useInlineImage,
  useDismissOnOutsidePointer,
  type MarkdownLabels,
  type MarkdownResponseAnnotations,
  type ResponseAnnotationLabels,
  UiIcon,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { startUnifiedUrlDownload } from "../download-dispatch.ts";
import { RoleHarnessIcon } from "../roles/RoleHarnessIcon.tsx";
import { UiCardView } from "../ui-cards/UiCardView.tsx";
import type { ArtifactStreamEvent } from "@codexhost/shared-contracts/artifacts";
import { GroupArtifactEventCards } from "../artifacts/entry/GroupArtifactEvents.tsx";
import {
  formatAttachmentBytes,
  groupAttachmentDownloadUrl,
  groupAttachmentImageUrl,
  hasCustomGroupRpcTransport,
  isDirectGroupAttachmentId,
  isGroupAttachmentsEnabled,
} from "./api.ts";
import { useGroupAttachmentImage, type GroupAttachmentImageSource } from "./attachment-images.ts";
import type { GroupComposerDraftStore } from "./composer-drafts.ts";
import { MemberAvatar } from "./GroupAvatarStack.tsx";
import type {
  FormattedGroupSystemNotice,
  InlineSteerReceiptSummary,
} from "./group-system-notice.ts";
import { formatMessageClock } from "./derive.ts";
import type { GroupPreviewImageState } from "./GroupLinkMenu.tsx";
import {
  AgentMessageMarkdown,
  isSafeGroupFilePath,
  remotePeerFileMediaUrl,
  type GroupLinkMenuState,
  type GroupMarkdownImageLabels,
  type GroupOpenFileOptions,
} from "./GroupMessageMarkdown.tsx";
import type { SessionCatalogLookup } from "../chat-links.ts";
import { formatWorkDuration } from "./live-activity.ts";
import {
  EMPTY_GROUP_ANNOTATIONS,
  groupAnswerKey,
  GroupResponseAnnotationMarks,
  parseGroupAnnotatedContent,
} from "./response-annotations.tsx";
import css from "./GroupChatPage.module.css";
import browserChipCss from "./GroupBrowserAnnotationChips.module.css";

const EMPTY_GROUP_BROWSER_ANNOTATIONS: readonly BrowserElementAnnotation[] = [];

function GroupBrowserAnnotationChips({
  annotations,
  t,
}: {
  readonly annotations: readonly BrowserElementAnnotation[];
  readonly t: TranslateNS<"codexhostGroups">;
}): ReactNode {
  const [openState, setOpenState] = useState<{
    readonly index: number;
    readonly mode: "hover" | "click";
  } | null>(null);
  const chipRefs = useRef(new Map<number, HTMLButtonElement>());
  const cardRef = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<HTMLElement | null>(null);
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [position, setPosition] = useState<{
    readonly left: number;
    readonly top?: number;
    readonly bottom?: number;
    readonly width: number;
    readonly maxHeight: number;
  } | null>(null);

  const clearHoverTimer = useCallback((): void => {
    if (hoverTimerRef.current !== undefined) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = undefined;
    }
  }, []);
  useEffect(() => clearHoverTimer, [clearHoverTimer]);

  const showHost = useMemo(() => {
    const hosts = new Set(
      annotations.map((item) => browserAnnotationHost(item.url)).filter((host) => host !== ""),
    );
    return hosts.size > 1;
  }, [annotations]);

  const closePopover = useCallback(() => {
    clearHoverTimer();
    setOpenState(null);
  }, [clearHoverTimer]);

  const activeItem = openState === null ? undefined : annotations[openState.index];
  anchorRef.current = openState === null ? null : (chipRefs.current.get(openState.index) ?? null);
  useDismissOnOutsidePointer(anchorRef, openState?.mode === "click", closePopover, cardRef);

  useEffect(() => {
    if (openState === null || anchorRef.current === null) {
      setPosition(null);
      return;
    }
    const place = (): void => {
      const anchor = anchorRef.current;
      if (anchor === null || !anchor.isConnected) return;
      const rect = anchor.getBoundingClientRect();
      const width = Math.min(296, window.innerWidth - 16);
      const left = Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8));
      const above = Math.max(0, rect.top - 14);
      const below = Math.max(0, window.innerHeight - rect.bottom - 14);
      const preferAbove = above >= 180 || above >= below;
      setPosition({
        left,
        width,
        maxHeight: Math.max(120, preferAbove ? above : below),
        ...(preferAbove
          ? { bottom: Math.max(8, window.innerHeight - rect.top + 6) }
          : { top: Math.max(8, rect.bottom + 6) }),
      });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    const onEscape = (event: KeyboardEvent): void => {
      if (openState.mode === "click" && event.key === "Escape" && !event.isComposing) {
        event.preventDefault();
        closePopover();
      }
    };
    window.addEventListener("keydown", onEscape);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("keydown", onEscape);
    };
  }, [openState, closePopover]);

  if (annotations.length === 0) return null;

  const scheduleHoverOpen = (index: number): void => {
    if (hasCoarsePrimaryPointer()) return;
    clearHoverTimer();
    hoverTimerRef.current = setTimeout(() => {
      setOpenState((cur) => (cur?.mode === "click" ? cur : { index, mode: "hover" }));
    }, 180);
  };
  const scheduleHoverClose = (): void => {
    clearHoverTimer();
    hoverTimerRef.current = setTimeout(() => {
      setOpenState((cur) => (cur?.mode === "hover" ? null : cur));
    }, 140);
  };

  return (
    <div
      className={browserChipCss.row}
      role="list"
      aria-label={t("browserAnnotation.rail")}
      data-message-browser-annotations=""
    >
      {annotations.map((item, index) => {
        const label = browserAnnotationLabel(item);
        const host = showHost ? browserAnnotationHost(item.url) : "";
        const hasNote = Boolean(item.note?.trim());
        const isOpen = openState?.index === index && openState.mode === "click";
        return (
          <button
            key={`${String(index)}:${item.url}:${item.selector}`}
            ref={(el) => {
              if (el === null) chipRefs.current.delete(index);
              else chipRefs.current.set(index, el);
            }}
            type="button"
            role="listitem"
            className={clsx(
              browserChipCss.chip,
              hasNote && browserChipCss.chipWithNote,
              isOpen && browserChipCss.chipActive,
            )}
            aria-expanded={isOpen}
            aria-label={t("browserAnnotation.inspectHint", { label })}
            data-sent-browser-annotation-chip=""
            onMouseEnter={() => scheduleHoverOpen(index)}
            onMouseLeave={scheduleHoverClose}
            onClick={() => {
              clearHoverTimer();
              setOpenState((cur) =>
                cur?.index === index && cur.mode === "click" ? null : { index, mode: "click" },
              );
            }}
          >
            <UiIcon
              icon={SelectionIcon}
              size={12}
              strokeWidth={1.65}
              className={browserChipCss.chipIcon}
              aria-hidden="true"
            />
            <span className={browserChipCss.chipLabel}>{label}</span>
            {host !== "" && <span className={browserChipCss.chipHost}>{host}</span>}
            {hasNote && (
              <span
                className={browserChipCss.noteDot}
                title={item.note}
                aria-label={t("browserAnnotation.hasNote")}
              />
            )}
          </button>
        );
      })}
      {openState !== null &&
        activeItem !== undefined &&
        position !== null &&
        createPortal(
          <div
            ref={cardRef}
            className={browserChipCss.popover}
            role={openState.mode === "click" ? "dialog" : "tooltip"}
            aria-label={browserAnnotationLabel(activeItem)}
            data-hover-card=""
            onMouseEnter={clearHoverTimer}
            onMouseLeave={() => {
              if (openState.mode === "hover") scheduleHoverClose();
            }}
            style={{
              left: position.left,
              width: position.width,
              maxHeight: position.maxHeight,
              ...(position.top === undefined ? {} : { top: position.top }),
              ...(position.bottom === undefined ? {} : { bottom: position.bottom }),
            }}
          >
            <div className={browserChipCss.previewPage}>
              <UiIcon
                icon={GlobalIcon}
                size={12}
                strokeWidth={1.65}
                className={browserChipCss.previewGlobe}
                aria-hidden="true"
              />
              <div className={browserChipCss.previewPageMeta}>
                {activeItem.pageTitle && (
                  <div className={browserChipCss.previewPageTitle}>{activeItem.pageTitle}</div>
                )}
                <div className={browserChipCss.previewUrl}>{activeItem.url}</div>
              </div>
            </div>
            <div className={browserChipCss.locatorBlock}>
              <div className={browserChipCss.locatorMeta}>
                <span>{t("browserAnnotation.selector")}</span>
                <span className={browserChipCss.metaLine}>
                  {[
                    `<${activeItem.tag}>`,
                    activeItem.role && activeItem.role !== activeItem.tag ? activeItem.role : null,
                    activeItem.rect.width > 0 || activeItem.rect.height > 0
                      ? `${String(Math.round(activeItem.rect.width))} × ${String(Math.round(activeItem.rect.height))}`
                      : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              </div>
              <code className={browserChipCss.selectorWell}>{activeItem.selector}</code>
            </div>
            {activeItem.text &&
              activeItem.text.trim() !== browserAnnotationLabel(activeItem).trim() && (
                <blockquote className={browserChipCss.excerpt}>{activeItem.text}</blockquote>
              )}
            {Object.entries(activeItem.attributes).some(
              (entry) => typeof entry[1] === "string" && entry[1] !== "",
            ) && (
              <div className={browserChipCss.attrRow}>
                {Object.entries(activeItem.attributes).map(([key, value]) =>
                  typeof value === "string" && value !== "" ? (
                    <span key={key} className={browserChipCss.attrPair}>
                      <span className={browserChipCss.attrKey}>{`${key}=`}</span>
                      <span className={browserChipCss.attrVal}>{JSON.stringify(value)}</span>
                    </span>
                  ) : null,
                )}
              </div>
            )}
            {activeItem.note && (
              <div className={browserChipCss.noteFoot}>
                <div className={browserChipCss.noteText}>{activeItem.note}</div>
              </div>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}

export interface GroupTimelineMemberVisual {
  readonly displayName: string;
  readonly harnessId: string;
  readonly hostId?: string | undefined;
  readonly hostDisplayName?: string | undefined;
  readonly hostColor?: string | undefined;
  readonly roleSlug?: string | undefined;
  readonly roleSnapshot?: GroupMember["roleSnapshot"] | undefined;
  readonly accent: string;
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

function PrivateLockIcon({ size = 11 }: { readonly size?: number }): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect
        x="3.25"
        y="7.25"
        width="9.5"
        height="6.5"
        rx="1.75"
        stroke="currentColor"
        strokeWidth="1.45"
      />
      <path
        d="M5.5 7.25V5.25a2.5 2.5 0 0 1 5 0v2"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** Clean trailing colons/whitespace from an interaction prompt so question marks never collide with colons. */
export function formatInteractionAnswerPrompt(prompt: string): string {
  return prompt
    .trim()
    .replace(/[:：]+$/u, "")
    .trim();
}

function resolveRpcImageSource(
  roomId: string,
  item: GroupAttachment,
): GroupAttachmentImageSource | null {
  if (item.attachmentId.startsWith("web-image:")) {
    return { roomId, attachmentId: item.attachmentId };
  }
  if (isSafeGroupFilePath(item.path)) {
    return { roomId, path: item.path };
  }
  return null;
}

interface AttachmentImageProps {
  readonly roomId: string;
  readonly item: GroupAttachment;
  readonly imageLabels: GroupMarkdownImageLabels;
  readonly onPreviewImage: (image: GroupPreviewImageState) => void;
  readonly onOpenAttachmentContextMenu: (
    event: ReactMouseEvent<HTMLElement>,
    item: GroupAttachment,
  ) => void;
  readonly onImageLoad: () => void;
}

function GroupImageButton({
  item,
  imageLabels,
  onPreviewImage,
  onOpenAttachmentContextMenu,
  onImageLoad,
  observe,
  preview,
  src,
  failed,
  onError,
  retry,
}: AttachmentImageProps & {
  readonly observe: (node: Element | null) => void;
  readonly preview: Pick<GroupPreviewImageState, "url" | "thumbnailSrc" | "rpcSource">;
  readonly src: string | undefined;
  readonly failed: boolean;
  readonly onError: () => void;
  readonly retry: () => void;
}): ReactNode {
  const image = useInlineImage(src, onError, onImageLoad);
  const loading = !failed && image.loading;
  const failureLabel = [imageLabels.failed, imageLabels.retry].filter(Boolean).join(" · ");
  return (
    <button
      ref={observe}
      type="button"
      className={css.msgImageBtn}
      title={item.name}
      aria-busy={loading || undefined}
      aria-label={
        failed ? `${failureLabel}: ${item.name}` : loading ? imageLabels.loading : item.name
      }
      onClick={(event) => {
        if (failed) return retry();
        if (src === undefined) return;
        onPreviewImage({
          ...preview,
          name: item.name,
          galleryKey: `group-att:${item.attachmentId}`,
          ...(isSafeGroupFilePath(item.path) ? { filePath: item.path } : {}),
          returnFocusTarget: event.currentTarget,
        });
      }}
      onContextMenu={(event) => onOpenAttachmentContextMenu(event, item)}
    >
      {failed ? (
        <span className={css.msgImageFailure}>{failureLabel}</span>
      ) : (
        <>
          {loading && <InlineImageLoading label={imageLabels.loading} />}
          <img
            key={src}
            ref={image.ref}
            src={src}
            alt={item.name}
            className={clsx(css.msgImage, image.className)}
            loading="lazy"
            decoding="async"
          />
        </>
      )}
    </button>
  );
}

const DesktopGroupAttachmentImage = memo(function DesktopGroupAttachmentImage(
  props: AttachmentImageProps & { readonly fallback: ReactNode },
): ReactNode {
  const { roomId, item, fallback } = props;
  const source = useMemo(() => resolveRpcImageSource(roomId, item), [roomId, item]);
  const [observedEl, setObservedEl] = useState<Element | null>(null);
  const [inViewport, setInViewport] = useState<boolean>(
    () => typeof IntersectionObserver === "undefined",
  );
  useEffect(() => {
    if (typeof IntersectionObserver === "undefined") {
      setInViewport(true);
      return;
    }
    if (observedEl === null) return;
    return observeControlledImageViewport(observedEl, (visible) => {
      setInViewport(visible);
    });
  }, [observedEl]);
  const { url, status, retry } = useGroupAttachmentImage(source, { enabled: inViewport });
  const [invalid, setInvalid] = useState(false);
  if (source === null || status === "idle") return <div ref={setObservedEl}>{fallback}</div>;
  return (
    <>
      <GroupImageButton
        {...props}
        observe={setObservedEl}
        src={url}
        preview={{ url, rpcSource: source }}
        failed={invalid || status === "error"}
        onError={() => setInvalid(true)}
        retry={() => {
          setInvalid(false);
          retry();
        }}
      />
      {status === "error" && fallback}
    </>
  );
});

const HttpGroupAttachmentImage = memo(function HttpGroupAttachmentImage(
  props: AttachmentImageProps & { readonly originalUrl: string },
): ReactNode {
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  const originalUrl = freshImageUrl(props.originalUrl, attempt);
  const { roomId } = props;
  const [thumbnailFailedSrc, setThumbnailFailedSrc] = useState<string | null>(null);
  const controlledEligible = isControlledSameOriginImageUrl(originalUrl);
  const preview = useControlledImagePreview({
    originalUrl,
    enabled: controlledEligible,
    scopeKey: roomId,
    displayWidthPx: 220,
    maxLongEdgePx: 480,
  });
  const useThumbnail =
    controlledEligible && preview.url !== undefined && thumbnailFailedSrc !== preview.url;
  const displaySrc = !controlledEligible
    ? originalUrl
    : useThumbnail
      ? preview.url
      : preview.fallbackToDirect || thumbnailFailedSrc !== null
        ? originalUrl
        : undefined;

  return (
    <GroupImageButton
      {...props}
      observe={preview.observeRef}
      src={displaySrc}
      preview={{ url: originalUrl, thumbnailSrc: useThumbnail ? displaySrc : undefined }}
      failed={failed}
      onError={() => {
        if (useThumbnail && preview.url !== undefined) setThumbnailFailedSrc(preview.url);
        else setFailed(true);
      }}
      retry={() => {
        setThumbnailFailedSrc(null);
        setAttempt(nextImageLoad());
        setFailed(false);
      }}
    />
  );
});

/** Format compact visibility label for a private group message; gracefully falls back when any recipient is missing from the roster. */
export function formatGroupPrivateVisibilityLabel(
  visibleToMemberIds: readonly string[] | undefined,
  resolveMemberName: (memberId: string) => string | undefined,
  t: TranslateNS<"codexhostGroups">,
): string | null {
  if (visibleToMemberIds === undefined || visibleToMemberIds.length === 0) return null;
  const names: string[] = [];
  for (const memberId of visibleToMemberIds) {
    const name = resolveMemberName(memberId)?.trim();
    if (!name) return t("timeline.privateBadge");
    names.push(`@${name}`);
  }
  return t("timeline.privateVisibleTo", {
    names: names.join(t("timeline.nameSeparator")),
  });
}

export interface GroupTimelineRowProps {
  readonly msg: GroupMessage;
  readonly artifactEvents?: readonly ArtifactStreamEvent[] | undefined;
  readonly deliveryReceipt?: InlineSteerReceiptSummary | undefined;
  readonly privateVisibilityLabel?: string | undefined;
  readonly interactionAnswerMemberName?: string | undefined;
  readonly systemNotice?: FormattedGroupSystemNotice | undefined;
  readonly memberVisual: GroupTimelineMemberVisual | undefined;
  readonly fallbackAccent: string;
  readonly resolvedThreadId: string | undefined;
  readonly harnessLabel: string;
  readonly messageCwd: string;
  readonly replyToSender: string | undefined;
  readonly replyToExcerpt: string | undefined;
  readonly defaultCwd: string;
  readonly isRemoteRoom: boolean;
  readonly roomHostId?: string | undefined;
  readonly isRemoteSender?: boolean | undefined;
  readonly remoteAttachments?: boolean | undefined;
  readonly remoteFilePreview: boolean;
  readonly remoteProxySessionId: string | undefined;
  readonly canOpenFiles: boolean;
  readonly effectiveHideLocalFileActions: boolean;
  readonly mdLabels: MarkdownLabels;
  readonly annotationLabels: ResponseAnnotationLabels;
  readonly draftStore?: GroupComposerDraftStore | undefined;
  readonly replyAnnotations?: readonly ResponseAnnotation[] | undefined;
  readonly imageLabels: GroupMarkdownImageLabels;
  readonly onInsertAnnotatedImage?: ((file: File) => boolean | void) | undefined;
  readonly expandCodeLabel: (count: number) => string;
  readonly collapseCodeLabel: string;
  readonly onJumpThread: (threadId: string, fallbackThreadId?: string) => void;
  readonly sessionCatalog?: SessionCatalogLookup | undefined;
  readonly onReply: (message: GroupMessage) => void;
  readonly onCopyMessage?: ((text: string) => boolean | Promise<boolean> | void) | undefined;
  readonly onOpenExternalLink: (href: string) => void;
  readonly onOpenFileLink: (path: string, options?: GroupOpenFileOptions) => void;
  readonly onOpenAttachmentContextMenu: (
    event: ReactMouseEvent<HTMLElement>,
    item: GroupAttachment,
  ) => void;
  readonly onOpenContextMenu: (state: GroupLinkMenuState) => void;
  readonly onPreviewImage: (image: GroupPreviewImageState) => void;
  readonly onImageLoad: () => void;
  readonly onAdjustRelayLimit?: ((message: GroupMessage) => void) | undefined;
  readonly t: TranslateNS<"codexhostGroups">;
}

export const GroupTimelineRow = memo(function GroupTimelineRow({
  msg,
  artifactEvents,
  deliveryReceipt,
  privateVisibilityLabel,
  interactionAnswerMemberName,
  systemNotice,
  memberVisual,
  fallbackAccent,
  resolvedThreadId,
  harnessLabel,
  messageCwd,
  replyToSender,
  replyToExcerpt,
  defaultCwd,
  isRemoteRoom,
  roomHostId,
  isRemoteSender,
  remoteAttachments = false,
  remoteFilePreview,
  remoteProxySessionId,
  canOpenFiles,
  effectiveHideLocalFileActions,
  mdLabels,
  annotationLabels,
  draftStore,
  replyAnnotations = EMPTY_GROUP_ANNOTATIONS,
  imageLabels,
  onInsertAnnotatedImage,
  expandCodeLabel,
  collapseCodeLabel,
  onJumpThread,
  sessionCatalog,
  onReply,
  onCopyMessage,
  onOpenExternalLink,
  onOpenFileLink,
  onOpenAttachmentContextMenu,
  onOpenContextMenu,
  onPreviewImage,
  onImageLoad,
  onAdjustRelayLimit,
  t,
}: GroupTimelineRowProps): ReactNode {
  const answerRef = useRef<HTMLDivElement>(null);
  const userParsed = useMemo(() => {
    if (msg.senderType !== "user") return null;
    const browserSplit = splitBrowserAnnotationsPrompt(msg.content);
    const parsed = parseGroupAnnotatedContent(browserSplit ? browserSplit.text : msg.content);
    return {
      ...parsed,
      browserAnnotations: browserSplit?.annotations ?? EMPTY_GROUP_BROWSER_ANNOTATIONS,
    };
  }, [msg.senderType, msg.content]);
  const userSegments = useMemo(
    () => (userParsed !== null ? splitGroupMentionSegments(userParsed.body) : null),
    [userParsed],
  );
  const replyCitations = useMemo<MarkdownResponseAnnotations | undefined>(
    () =>
      replyAnnotations.length === 0
        ? undefined
        : {
            labels: annotationLabels,
            resolve: (index) => replyAnnotations[index - 1],
          },
    [annotationLabels, replyAnnotations],
  );
  const onAnswerClick = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.detail >= 2 && answerRef.current !== null) {
      clampMultiClickSelection(answerRef.current, isInsideAnnotationMark);
    }
  }, []);
  const [copiedSeq, setCopiedSeq] = useState<number | null>(null);
  const copied = copiedSeq === msg.seq;
  const mountedRef = useRef(true);
  const copyTimerRef = useRef<number | null>(null);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);
  const triggerCopy = useCallback(
    (text: string) => {
      if (!text) return;
      const targetSeq = msg.seq;
      const run = async (): Promise<boolean> => {
        if (onCopyMessage) {
          const outcome = await onCopyMessage(text);
          return outcome !== false;
        }
        if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
          try {
            await navigator.clipboard.writeText(text);
            return true;
          } catch {
            return false;
          }
        }
        return false;
      };
      void run().then((ok) => {
        if (!ok || !mountedRef.current) return;
        setCopiedSeq(targetSeq);
        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = window.setTimeout(() => {
          if (mountedRef.current) setCopiedSeq((cur) => (cur === targetSeq ? null : cur));
          copyTimerRef.current = null;
        }, 1600);
      });
    },
    [msg.seq, onCopyMessage],
  );
  const avatarMember = useMemo(
    () =>
      memberVisual ?? {
        displayName: msg.senderName ?? "Agent",
        harnessId: "codex",
      },
    [memberVisual, msg.senderName],
  );

  const isPrivate = privateVisibilityLabel !== undefined;

  if (msg.senderType === "system") {
    const systemText = systemNotice?.text ?? msg.content;
    const isErrorSystem = systemNotice?.isError === true;
    const isRelayLimit = systemNotice?.kind === "relay_limit";
    return (
      <div
        className={css.systemRow}
        data-group-msg-seq={msg.seq}
        data-group-msg-private={isPrivate ? "true" : undefined}
        data-group-system-kind={systemNotice?.kind}
      >
        {isPrivate && (
          <span
            className={css.privateBadge}
            title={privateVisibilityLabel}
            data-group-msg-private-badge=""
          >
            <PrivateLockIcon size={11} />
            <span className={css.privateBadgeText}>{privateVisibilityLabel}</span>
          </span>
        )}
        <span
          className={clsx(
            css.systemPill,
            isErrorSystem && css.systemPillError,
            isRelayLimit && css.systemPillWarn,
          )}
        >
          <span className={isRelayLimit ? css.systemPillWarnText : undefined}>{systemText}</span>
          {isRelayLimit && onAdjustRelayLimit !== undefined && (
            <button
              type="button"
              className={css.systemPillAction}
              data-group-relay-limit-adjust=""
              onClick={() => onAdjustRelayLimit(msg)}
            >
              {t("timeline.adjustRelayLimit")}
            </button>
          )}
        </span>
        {artifactEvents !== undefined && artifactEvents.length > 0 && (
          <GroupArtifactEventCards
            events={artifactEvents}
            hostId={roomHostId}
            className={css.groupUiCard}
          />
        )}
      </div>
    );
  }

  const clock = formatMessageClock(msg.createdAt);
  const receiptNodes =
    deliveryReceipt && deliveryReceipt.parts.length > 0
      ? deliveryReceipt.parts.map((part, idx) => (
          <span
            key={idx}
            className={part.isError ? css.deliveryReceiptError : undefined}
            data-group-steer-receipt={part.isError ? "error" : "ok"}
          >
            {clock || idx > 0 ? " · " : ""}
            {part.text}
          </span>
        ))
      : null;
  const replyQuoteNode =
    msg.replyToSeq !== undefined && replyToSender !== undefined ? (
      <div className={css.replyQuote}>
        <span>
          {t("timeline.replyingTo", { seq: String(msg.replyToSeq), sender: replyToSender })}
        </span>
        {replyToExcerpt && <span>· {replyToExcerpt}</span>}
      </div>
    ) : null;

  const renderAttachments = (): ReactNode => {
    if (msg.attachments === undefined || msg.attachments.length === 0) return null;
    const imageAttachments = msg.attachments.filter((item) => item.kind === "image");
    const fileAttachments =
      msg.senderType === "user" ? msg.attachments.filter((item) => item.kind === "file") : [];
    const useCustomRpc = hasCustomGroupRpcTransport();
    const attachmentDownloadUrl = (item: GroupAttachment): string | undefined =>
      !useCustomRpc &&
      isGroupAttachmentsEnabled() &&
      isDirectGroupAttachmentId(item.attachmentId) &&
      (!isRemoteRoom || remoteAttachments)
        ? groupAttachmentDownloadUrl(item.attachmentId, {
            ...(isRemoteRoom ? { roomId: msg.roomId } : {}),
            name: item.name,
          })
        : undefined;
    const renderAttachmentCard = (item: GroupAttachment): ReactNode => {
      const cardContent = (
        <>
          <span className={css.msgFileIcon}>
            <TimelineFileIcon />
          </span>
          <span className={css.msgFileMeta}>
            <span className={css.msgFileName}>{item.name}</span>
            <span className={css.msgFileSize}>{formatAttachmentBytes(item.bytes)}</span>
          </span>
        </>
      );
      const canOpenAttachment =
        canOpenFiles &&
        isSafeGroupFilePath(item.path) &&
        (!isRemoteRoom || remoteProxySessionId !== undefined);
      const downloadUrl = attachmentDownloadUrl(item);
      if (canOpenAttachment) {
        return (
          <button
            key={item.attachmentId}
            type="button"
            className={clsx(css.msgFileCard, css.msgFileCardBtn)}
            title={item.path}
            onClick={(event) =>
              onOpenFileLink(item.path, {
                external: !effectiveHideLocalFileActions && (event.ctrlKey || event.metaKey),
                cwd: defaultCwd,
              })
            }
            onContextMenu={(event) => onOpenAttachmentContextMenu(event, item)}
          >
            {cardContent}
          </button>
        );
      }
      if (downloadUrl !== undefined) {
        return (
          <a
            key={item.attachmentId}
            href={downloadUrl}
            download={item.name}
            rel="noopener"
            className={clsx(css.msgFileCard, css.msgFileCardBtn)}
            title={item.path}
            onClick={(event) => {
              if (
                event.metaKey ||
                event.ctrlKey ||
                event.shiftKey ||
                event.altKey ||
                event.button !== 0
              ) {
                return;
              }
              event.preventDefault();
              void startUnifiedUrlDownload({
                url: downloadUrl,
                fileName: item.name,
                sizeBytes: item.bytes,
                isRemote: isRemoteRoom,
              }).catch(() => undefined);
            }}
            onContextMenu={(event) => onOpenAttachmentContextMenu(event, item)}
          >
            {cardContent}
          </a>
        );
      }
      return (
        <div key={item.attachmentId} className={css.msgFileCard} title={item.path}>
          {cardContent}
        </div>
      );
    };
    return (
      <>
        {imageAttachments.length > 0 && (
          <div className={css.msgImageGrid}>
            {imageAttachments.map((item) => {
              if (useCustomRpc && !isRemoteRoom) {
                return (
                  <DesktopGroupAttachmentImage
                    imageLabels={imageLabels}
                    key={item.attachmentId}
                    roomId={msg.roomId}
                    item={item}
                    onPreviewImage={onPreviewImage}
                    onOpenAttachmentContextMenu={onOpenAttachmentContextMenu}
                    onImageLoad={onImageLoad}
                    fallback={renderAttachmentCard(item)}
                  />
                );
              }
              const url = isRemoteRoom
                ? !useCustomRpc &&
                  remoteAttachments &&
                  isGroupAttachmentsEnabled() &&
                  item.attachmentId.startsWith("web-image:")
                  ? groupAttachmentImageUrl(item.attachmentId, msg.roomId)
                  : remoteFilePreview &&
                      remoteProxySessionId !== undefined &&
                      typeof document !== "undefined"
                    ? remotePeerFileMediaUrl(document.baseURI, remoteProxySessionId, item.path)
                    : undefined
                : isGroupAttachmentsEnabled()
                  ? groupAttachmentImageUrl(item.attachmentId)
                  : undefined;
              if (url === undefined) {
                return renderAttachmentCard(item);
              }
              return (
                <HttpGroupAttachmentImage
                  imageLabels={imageLabels}
                  key={`${item.attachmentId}:${url}`}
                  roomId={msg.roomId}
                  item={item}
                  originalUrl={url}
                  onPreviewImage={onPreviewImage}
                  onOpenAttachmentContextMenu={onOpenAttachmentContextMenu}
                  onImageLoad={onImageLoad}
                />
              );
            })}
          </div>
        )}
        {fileAttachments.length > 0 && (
          <div className={css.msgFileList}>{fileAttachments.map(renderAttachmentCard)}</div>
        )}
      </>
    );
  };

  if (msg.senderType === "user") {
    const segments = userSegments ?? [];
    const userAnnotations = userParsed?.annotations ?? EMPTY_GROUP_ANNOTATIONS;
    const userBrowserAnnotations =
      userParsed?.browserAnnotations ?? EMPTY_GROUP_BROWSER_ANNOTATIONS;
    const interactionAnswer = msg.interactionAnswer;
    const receiptMemberName =
      interactionAnswer !== undefined
        ? interactionAnswerMemberName?.trim() || interactionAnswer.memberName
        : undefined;
    const hasText = (userParsed?.body.trim().length ?? 0) > 0;
    return (
      <div
        className={css.userRow}
        data-group-msg-seq={msg.seq}
        data-group-msg-private={isPrivate ? "true" : undefined}
      >
        {msg.schedule !== undefined && (
          <div
            className={clsx(css.scheduleBadge, css.scheduleBadgeUser)}
            title={t("timeline.scheduleBadge", { name: msg.schedule.name })}
            data-group-msg-schedule={msg.schedule.id}
          >
            <UiIcon icon={ClockCircleIcon} size={11} />
            <span className={css.scheduleBadgeText}>
              {t("timeline.scheduleBadge", { name: msg.schedule.name })}
            </span>
          </div>
        )}
        {isPrivate && (
          <div
            className={clsx(css.privateBadge, css.privateBadgeUser)}
            title={privateVisibilityLabel}
            data-group-msg-private-badge=""
          >
            <PrivateLockIcon size={11} />
            <span className={css.privateBadgeText}>{privateVisibilityLabel}</span>
          </div>
        )}
        {userAnnotations.length > 0 && (
          <div className={css.annotationRow} data-message-annotations="">
            {userAnnotations.map((annotation, index) => (
              <ResponseAnnotationChip
                key={`${String(index)}:${annotation.text}`}
                index={index + 1}
                annotation={annotation}
                labels={annotationLabels}
              />
            ))}
          </div>
        )}
        {userBrowserAnnotations.length > 0 && (
          <GroupBrowserAnnotationChips annotations={userBrowserAnnotations} t={t} />
        )}
        {renderAttachments()}
        {interactionAnswer !== undefined && receiptMemberName !== undefined ? (
          <div
            className={clsx(css.interactionAnswerBubble, isPrivate && css.userBubblePrivate)}
            data-group-interaction-answer=""
          >
            {replyQuoteNode}
            <div className={css.interactionAnswerHeader}>
              <UiIcon icon={ClipboardCheckIcon} size={12} className={css.interactionAnswerIcon} />
              <span className={css.interactionAnswerTitle}>
                {t("timeline.interactionAnswerTitle", { name: receiptMemberName })}
              </span>
              <span className={css.interactionAnswerHint}>
                {t("timeline.interactionAnswerHint")}
              </span>
            </div>
            <dl className={css.interactionAnswerList}>
              {interactionAnswer.items.map((item, index) => {
                const isSkipped = item.skipped === true || item.answers.length === 0;
                return (
                  <div
                    key={`${String(index)}:${item.prompt}`}
                    className={css.interactionAnswerItem}
                  >
                    <dt className={css.interactionAnswerPrompt}>
                      {formatInteractionAnswerPrompt(item.prompt)}
                    </dt>
                    <dd
                      className={clsx(
                        css.interactionAnswerValue,
                        isSkipped && css.interactionAnswerSkipped,
                      )}
                    >
                      {isSkipped
                        ? t("interaction.skipped")
                        : item.answers.join(t("timeline.nameSeparator"))}
                    </dd>
                  </div>
                );
              })}
            </dl>
          </div>
        ) : (
          (hasText || msg.replyToSeq !== undefined) && (
            <div className={clsx(css.userBubble, isPrivate && css.userBubblePrivate)}>
              {replyQuoteNode}
              {hasText && (
                <div data-group-msg-body="">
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
              )}
            </div>
          )
        )}
        {msg.uiCardId !== undefined && msg.uiCardId.length > 0 && (
          <UiCardView
            cardId={msg.uiCardId}
            roomId={msg.roomId}
            hostId={roomHostId}
            className={hasText ? css.groupUiCardSpaced : css.groupUiCard}
          />
        )}
        {artifactEvents !== undefined && artifactEvents.length > 0 && (
          <GroupArtifactEventCards
            events={artifactEvents}
            hostId={roomHostId}
            className={hasText ? css.groupUiCardSpaced : css.groupUiCard}
          />
        )}
        {(clock || receiptNodes || (interactionAnswer === undefined && hasText)) && (
          <div className={css.userMeta}>
            {clock && <span>{clock}</span>}
            {receiptNodes}
            {interactionAnswer === undefined && hasText && (
              <Tooltip
                label={copied ? t("timeline.copied") : t("timeline.copy")}
                side="bottom"
                portal
              >
                <button
                  type="button"
                  className={css.msgActionBtn}
                  aria-label={copied ? t("timeline.copied") : t("timeline.copy")}
                  data-group-msg-copy=""
                  onClick={() =>
                    triggerCopy(stripGroupMentionLinks(userParsed?.body ?? msg.content))
                  }
                >
                  {copied ? (
                    <IconCheckOutlineRegular size={13} />
                  ) : (
                    <IconCopyOutlineRegular size={13} />
                  )}
                </button>
              </Tooltip>
            )}
          </div>
        )}
      </div>
    );
  }

  const displayName = memberVisual?.displayName ?? msg.senderName ?? "Agent";
  const harnessId = memberVisual?.harnessId ?? "codex";
  const accent = memberVisual?.accent ?? fallbackAccent;
  const senderHostId = memberVisual?.hostId ?? msg.senderHostId;
  const showSenderHostBadge =
    !isRemoteRoom && senderHostId !== undefined && memberVisual?.hostDisplayName !== undefined;
  const effectiveRemoteSender = isRemoteSender ?? (isRemoteRoom || senderHostId !== undefined);
  const answerKey = groupAnswerKey(msg.seq);
  const hasText = msg.content.trim().length > 0;

  return (
    <article
      className={clsx(css.agentRow, isPrivate && css.agentRowPrivate)}
      style={{ ["--member-accent" as string]: accent } as CSSProperties}
      data-group-msg-seq={msg.seq}
      data-group-msg-private={isPrivate ? "true" : undefined}
    >
      <div className={css.agentAvatarCol}>
        <MemberAvatar member={avatarMember} hostId={senderHostId} size={28} />
      </div>
      <div className={css.agentCard}>
        <div className={css.agentHeader}>
          <span className={css.agentName}>{displayName}</span>
          <span className={css.agentHarnessBadge}>
            <RoleHarnessIcon harnessId={harnessId} hostId={senderHostId} size={11} />
            <span>{harnessLabel}</span>
          </span>
          {showSenderHostBadge && senderHostId !== undefined && (
            <span
              className={clsx(css.remoteHostPill, css.memberHostTag)}
              data-color={resolveRemotePeerColor(senderHostId, memberVisual?.hostColor)}
              data-group-msg-host={senderHostId}
              title={memberVisual?.hostDisplayName}
            >
              <span className={css.remoteHostPillDot} aria-hidden="true" />
              <span className={css.remoteHostPillName}>{memberVisual?.hostDisplayName}</span>
            </span>
          )}
          {msg.schedule !== undefined && (
            <span
              className={css.scheduleBadge}
              title={t("timeline.scheduleBadge", { name: msg.schedule.name })}
              data-group-msg-schedule={msg.schedule.id}
            >
              <UiIcon icon={ClockCircleIcon} size={11} />
              <span className={css.scheduleBadgeText}>
                {t("timeline.scheduleBadge", { name: msg.schedule.name })}
              </span>
            </span>
          )}
          {isPrivate && (
            <span
              className={css.privateBadge}
              title={privateVisibilityLabel}
              data-group-msg-private-badge=""
            >
              <PrivateLockIcon size={11} />
              <span className={css.privateBadgeText}>{privateVisibilityLabel}</span>
            </span>
          )}
          {(clock || receiptNodes) && (
            <span className={css.msgTime}>
              · {clock}
              {receiptNodes}
            </span>
          )}
          {(msg.durationMs !== undefined || resolvedThreadId !== undefined) && (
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
              {resolvedThreadId !== undefined && (
                <>
                  <span aria-hidden="true">·</span>
                  <button
                    type="button"
                    className={css.msgProcessLink}
                    onClick={() => onJumpThread(resolvedThreadId)}
                  >
                    {t("timeline.viewProcess")}
                  </button>
                </>
              )}
            </span>
          )}
        </div>
        {replyQuoteNode}
        <div
          ref={answerRef}
          className={clsx(css.agentBody, selectionAnswerClassName)}
          data-group-msg-body=""
          data-selection-answer={answerKey}
          data-selection-from={displayName}
          data-selection-seq={String(msg.seq)}
          onClick={onAnswerClick}
        >
          {renderAttachments()}
          {(!msg.uiCardId || msg.uiCardId.length === 0) && hasText && (
            <AgentMessageMarkdown
              content={msg.content}
              localImagePreviews
              roomId={msg.roomId}
              defaultCwd={defaultCwd}
              isRemoteRoom={effectiveRemoteSender}
              remoteFilePreview={remoteFilePreview}
              remoteProxySessionId={
                effectiveRemoteSender
                  ? (resolvedThreadId ?? remoteProxySessionId)
                  : remoteProxySessionId
              }
              threadId={resolvedThreadId}
              cwd={messageCwd}
              canOpenFiles={canOpenFiles}
              hideLocalFileActions={effectiveHideLocalFileActions}
              mdLabels={mdLabels}
              imageLabels={imageLabels}
              onInsertAnnotatedImage={onInsertAnnotatedImage}
              responseAnnotations={replyCitations}
              expandCodeLabel={expandCodeLabel}
              collapseCodeLabel={collapseCodeLabel}
              onOpenExternalLink={onOpenExternalLink}
              onOpenFileLink={onOpenFileLink}
              onOpenContextMenu={onOpenContextMenu}
              onJumpThread={onJumpThread}
              sessionCatalog={sessionCatalog}
            />
          )}
          {msg.uiCardId !== undefined && msg.uiCardId.length > 0 && (
            <UiCardView
              cardId={msg.uiCardId}
              roomId={msg.roomId}
              hostId={senderHostId ?? roomHostId}
              recipientName={displayName}
              className={css.groupUiCard}
            />
          )}
          {artifactEvents !== undefined && artifactEvents.length > 0 && (
            <GroupArtifactEventCards
              events={artifactEvents}
              hostId={senderHostId ?? roomHostId}
              className={css.groupUiCard}
            />
          )}
          {draftStore !== undefined && (
            <GroupResponseAnnotationMarks
              answer={answerRef}
              roomId={msg.roomId}
              answerKey={answerKey}
              draftStore={draftStore}
              labels={annotationLabels}
            />
          )}
        </div>
        <div className={css.agentFooter}>
          {hasText && (
            <Tooltip
              label={copied ? t("timeline.copied") : t("timeline.copy")}
              side="bottom"
              portal
            >
              <button
                type="button"
                className={css.msgActionBtn}
                aria-label={copied ? t("timeline.copied") : t("timeline.copy")}
                data-group-msg-copy=""
                onClick={() => triggerCopy(stripGroupMentionLinks(msg.content))}
              >
                {copied ? (
                  <IconCheckOutlineRegular size={13} />
                ) : (
                  <IconCopyOutlineRegular size={13} />
                )}
              </button>
            </Tooltip>
          )}
          <Tooltip label={t("timeline.reply").replace(/^↩\s*/u, "")} side="bottom" portal>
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
});
