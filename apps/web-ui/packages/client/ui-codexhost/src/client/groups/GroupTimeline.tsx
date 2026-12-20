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
  IconChevronDownOutlineRegular,
  locateResponseAnnotation,
  SelectionActions,
  writeClipboard,
  type SelectionAnnotationDraft,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { resolveWorkspacePath } from "@deepseek-ai/dsh-util-workspace-path";
import {
  canUploadGroupAttachments,
  groupAttachmentDownloadUrl,
  groupAttachmentImageUrl,
  hasCustomGroupRpcTransport,
  isDirectGroupAttachmentId,
  isGroupAttachmentsEnabled,
} from "./api.ts";
import { peekGroupAttachmentImage, type GroupAttachmentImageSource } from "./attachment-images.ts";
import { remoteSessionHostIdOf, resolveMemberHost, type RemotePeerSummaryLike } from "./derive.ts";
import { MAX_GROUP_COMPOSER_ATTACHMENTS, type GroupDraftAnnotation } from "./composer-drafts.ts";
import {
  GroupAvatarStack,
  PLAIN_HARNESS_ACCENT,
  resolveMemberAccent,
} from "./GroupAvatarStack.tsx";
import { FilterFunnelIcon } from "./GroupChatHeader.tsx";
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
import {
  formatGroupPrivateVisibilityLabel,
  GroupTimelineRow,
  type GroupTimelineMemberVisual,
} from "./GroupTimelineRow.tsx";
import { formatGroupSystemNotice } from "./group-system-notice.ts";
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
  filterGroupLiveEntries,
  filterGroupMessages,
  matchesSenderFilter,
  serializeSenderFilterKey,
} from "./sender-filter.ts";
import { roomTaskSourceRevealTarget } from "./room-tasks-model.ts";
import type { GroupStore } from "./store.ts";
import { useGroupTailHydration } from "./tail-hydration.ts";
import {
  classifyResizeScrollEvent,
  computeAnchorScrollAdjustment,
  createResizeAnchorLock,
  evaluateTailResize,
  resolveActiveResizeAnchor,
  USER_GESTURE_GRACE_MS,
  type ResizeAnchorLock,
} from "./resize-scroll-anchor.ts";
import css from "./GroupChatPage.module.css";

export {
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

export interface GroupRevealMessageRequest {
  readonly roomId: string;
  readonly messageSeq: number;
  readonly nonce: number;
}

export interface GroupTimelineProps {
  readonly room: GroupRoom;
  readonly messages: readonly GroupMessage[];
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
  readonly revealMessageRequest?: GroupRevealMessageRequest | null | undefined;
  readonly onRevealMessageMissing?: ((seq: number) => void) | undefined;
  readonly canCreateTask?: boolean | undefined;
  readonly onCreateTask?: ((message: GroupMessage) => void) | undefined;
  readonly onLoadEarlier: () => void;
  readonly onJumpThread: (threadId: string) => void;
  readonly onStopMember?: ((memberId: string, threadId: string) => void) | undefined;
  readonly stoppingMemberIds?: ReadonlySet<string> | undefined;
  readonly onReply: (message: GroupMessage) => void;
  readonly onFollowingTailChange?: ((followingTail: boolean) => void) | undefined;
  readonly onOpenFile?: GroupOpenFileHandler | undefined;
  readonly hideLocalFileActions?: boolean | undefined;
  readonly selectedSenderIds?: ReadonlySet<string> | undefined;
  readonly selectedSenderSummary?: string | undefined;
  readonly onClearSenderFilter?: (() => void) | undefined;
  readonly t: TranslateNS<"codexhostGroups">;
}

const FOLLOW_TAIL_THRESHOLD_PX = 48;
/** Maximum pre-submit distance from the floor that still triggers auto-follow on a new user message. */
export const GROUP_OWN_MESSAGE_FOLLOW_THRESHOLD_PX = 300;
const GROUP_PREPEND_GUARD_MIN_MS = 300;
const GROUP_PREPEND_GUARD_MAX_MS = 1000;
const GROUP_PREPEND_GUARD_MIN_FRAMES = 6;
const GROUP_PREPEND_GUARD_DOWNWARD_RELEASE_PX = 24;
const GROUP_UPWARD_GESTURE_BUDGET_TTL_MS = 120;
const GROUP_TOUCH_REVERSE_JITTER_PX = 20;

export interface GroupPrependGuard {
  readonly viewKey: string;
  readonly anchorSeq: number;
  readonly preTop: number;
  expectedTop: number;
  readonly delta: number;
  anchorOffsetTop: number;
  minExpiresAt: number;
  readonly maxExpiresAt: number;
  remainingFrames: number;
  frameId: number | null;
  upwardGestureBudget: number;
  upwardGestureBudgetExpiresAt: number;
}

export type GroupPrependScrollAction =
  | { readonly kind: "recover" }
  | { readonly kind: "clear" }
  | { readonly kind: "sync"; readonly nextExpectedTop: number }
  | { readonly kind: "noop" };

function monotonicNow(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

export function addGroupUpwardGestureBudget(
  guard: GroupPrependGuard,
  px: number,
  now = monotonicNow(),
): void {
  if (px <= 0) return;
  const base = now <= guard.upwardGestureBudgetExpiresAt ? guard.upwardGestureBudget : 0;
  guard.upwardGestureBudget = base + px;
  guard.upwardGestureBudgetExpiresAt = now + GROUP_UPWARD_GESTURE_BUDGET_TTL_MS;
}

export function evaluateGroupPrependScroll(
  guard: GroupPrependGuard,
  currentTop: number,
  now = monotonicNow(),
): GroupPrependScrollAction {
  const drop = guard.expectedTop - currentTop;
  if (drop <= 0.5) {
    return { kind: "noop" };
  }
  const budget = now <= guard.upwardGestureBudgetExpiresAt ? guard.upwardGestureBudget : 0;
  const unexplainedDrop = Math.max(0, drop - budget);
  const staleLargeDrop =
    unexplainedDrop > Math.max(200, guard.delta * 0.5) &&
    currentTop <= guard.preTop + Math.max(64, guard.delta * 0.25);
  const snappedBackToPreTop =
    unexplainedDrop > Math.max(40, guard.delta * 0.75) && currentTop <= guard.preTop + 16;
  if (staleLargeDrop || snappedBackToPreTop) {
    guard.upwardGestureBudget = 0;
    guard.upwardGestureBudgetExpiresAt = 0;
    return { kind: "recover" };
  }
  if (budget > 0) {
    const remaining = Math.max(0, budget - drop);
    guard.upwardGestureBudget = remaining;
    if (remaining === 0) {
      guard.upwardGestureBudgetExpiresAt = 0;
    }
  } else {
    guard.upwardGestureBudget = 0;
    guard.upwardGestureBudgetExpiresAt = 0;
  }
  if (currentTop <= guard.preTop - 16) {
    return { kind: "clear" };
  }
  return { kind: "sync", nextExpectedTop: currentTop };
}

function normalizeGroupWheelDeltaY(event: WheelEvent, el: HTMLElement): number {
  const raw = Math.abs(event.deltaY);
  if (event.deltaMode === 1) return raw * 40;
  if (event.deltaMode === 2) return raw * (el.clientHeight || 400);
  return raw;
}

function hasScrollableUpwardAncestor(target: EventTarget | null, scroller: HTMLElement): boolean {
  if (typeof Element === "undefined" || !(target instanceof Element)) return false;
  let node: HTMLElement | null = target instanceof HTMLElement ? target : target.parentElement;
  while (node !== null && node !== scroller) {
    if (node.scrollHeight > node.clientHeight && node.scrollTop > 0) {
      return true;
    }
    node = node.parentElement;
  }
  return false;
}

interface TimelineLayoutMetrics {
  readonly scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
}

/**
 * Resolve pre-submit distance from the floor using the last recorded layout baseline
 * so a newly mounted tall user bubble cannot inflate the measured distance.
 */
function computePreSubmitDistanceToBottom(
  baseline: TimelineLayoutMetrics | null,
  el: HTMLDivElement,
): number {
  const currentFloor = Math.max(0, el.scrollHeight - el.clientHeight);
  if (baseline === null) {
    return Math.max(0, currentFloor - el.scrollTop);
  }
  const baselineFloor = Math.max(0, baseline.scrollHeight - baseline.clientHeight);
  const clampedByFloorShrink =
    currentFloor < baseline.scrollTop && el.scrollTop <= currentFloor + 0.5;
  if (clampedByFloorShrink) {
    return Math.max(0, baselineFloor - baseline.scrollTop);
  }
  return Math.max(0, baselineFloor - el.scrollTop);
}

function captureVisibleScrollAnchor(
  el: HTMLDivElement,
): { readonly anchorSeq: number; readonly anchorOffsetTop: number } | undefined {
  const containerTop = el.getBoundingClientRect().top;
  const rows = el.querySelectorAll<HTMLElement>("[data-group-msg-seq]");
  const count = rows.length;
  if (count === 0) return undefined;
  let lo = 0;
  let hi = count;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (rows[mid]!.getBoundingClientRect().bottom > containerTop + 1) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  if (lo >= count) return undefined;
  const row = rows[lo]!;
  const rect = row.getBoundingClientRect();
  if (rect.bottom <= containerTop + 1) return undefined;
  const seq = Number(row.getAttribute("data-group-msg-seq"));
  if (!Number.isFinite(seq) || seq <= 0) return undefined;
  return { anchorSeq: seq, anchorOffsetTop: rect.top - containerTop };
}

function queryAnchorOffsetTop(el: HTMLDivElement, anchorSeq: number): number | null {
  const row = el.querySelector<HTMLElement>(`[data-group-msg-seq="${String(anchorSeq)}"]`);
  if (row === null) return null;
  return row.getBoundingClientRect().top - el.getBoundingClientRect().top;
}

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
  workspacesSnapshot,
  peersByHostId,
  cwdOfThread,
  groupStore,
  revealAnnotationRequest = null,
  revealMessageRequest = null,
  onRevealMessageMissing,
  canCreateTask = false,
  onCreateTask,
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
  onClearSenderFilter,
  t,
}: GroupTimelineProps): ReactNode {
  const scrollRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const [previewImage, setPreviewImage] = useState<GroupPreviewImageState | null>(null);
  const [linkMenu, setLinkMenu] = useState<GroupLinkMenuState | null>(null);
  const activeFilterIds = selectedSenderIds ?? EMPTY_SENDER_FILTER;
  const isFilterActive = activeFilterIds.size > 0;
  const filterKey = useMemo(() => serializeSenderFilterKey(activeFilterIds), [activeFilterIds]);
  const viewKey = filterKey === "" ? room.roomId : `${room.roomId}::${filterKey}`;
  const filteredMessages = useMemo(
    () => filterGroupMessages(messages, activeFilterIds),
    [messages, activeFilterIds],
  );
  const savedScroll = isFilterActive ? undefined : groupStore.getScrollState(room.roomId);
  const hasSavedNonTailScroll = savedScroll !== undefined && !savedScroll.followingTail;

  const [showToBottom, setShowToBottom] = useState(false);
  const stickToBottomRef = useRef(!hasSavedNonTailScroll);
  const pendingLiveScrollRef = useRef(false);
  const pendingUserScrollRef = useRef(false);
  const reportedFollowingTailRef = useRef<boolean | null>(null);
  const onFollowingTailChangeRef = useRef(onFollowingTailChange);
  onFollowingTailChangeRef.current = onFollowingTailChange;
  const roomIdRef = useRef(room.roomId);
  roomIdRef.current = room.roomId;

  const initializedViewKeyRef = useRef<string | null>(null);
  const hydratedViewKeyRef = useRef<string | null>(null);
  const headAnchorRef = useRef<{
    readonly seq: number;
    readonly top: number;
    readonly scrollTop: number;
    readonly userScrollDelta: number;
  } | null>(null);
  const prependGuardRef = useRef<GroupPrependGuard | null>(null);
  const pendingRestoreAnchorRef = useRef<{
    readonly roomId: string;
    readonly anchorSeq: number;
    readonly anchorOffsetTop: number;
  } | null>(null);
  const saveTimerRef = useRef<number | null>(null);
  const lastScrollTopRef = useRef<number>(0);
  const tailScrollTopRef = useRef<number>(0);
  const lastLayoutMetricsRef = useRef<TimelineLayoutMetrics | null>(null);
  const resizeAnchorLockRef = useRef<ResizeAnchorLock | null>(null);
  const pendingUserGestureUntilRef = useRef<number>(0);
  const lastClientWidthRef = useRef<number>(0);
  const lastInnerWidthRef = useRef<number>(0);
  const lastScrollSnapshotRef = useRef<{
    readonly roomId: string;
    readonly viewKey: string;
    readonly isFilterActive: boolean;
    readonly scrollTop: number;
    readonly followingTail: boolean;
    readonly anchorSeq?: number | undefined;
    readonly anchorOffsetTop?: number | undefined;
  } | null>(null);

  const recordLayoutMetrics = useCallback((el: HTMLDivElement): void => {
    if (el.clientHeight <= 0) return;
    lastLayoutMetricsRef.current = {
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    };
  }, []);

  const clearPrependGuard = useCallback((): void => {
    const guard = prependGuardRef.current;
    if (guard === null) return;
    if (guard.frameId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(guard.frameId);
    }
    prependGuardRef.current = null;
  }, []);

  const isGroupPrependGuardExpired = useCallback((guard: GroupPrependGuard): boolean => {
    const now = monotonicNow();
    if (now >= guard.maxExpiresAt) return true;
    return now >= guard.minExpiresAt && guard.remainingFrames <= 0;
  }, []);

  const recoverGroupPrependOverwrite = useCallback(
    (el: HTMLDivElement, guard: GroupPrependGuard): boolean => {
      const currentTop = el.scrollTop;
      const now = monotonicNow();
      const action = evaluateGroupPrependScroll(guard, currentTop, now);
      if (action.kind === "noop") {
        return false;
      }
      if (action.kind === "clear") {
        clearPrependGuard();
        return false;
      }
      if (action.kind === "sync") {
        guard.expectedTop = action.nextExpectedTop;
        const liveOffset = queryAnchorOffsetTop(el, guard.anchorSeq);
        if (liveOffset !== null) {
          guard.anchorOffsetTop = liveOffset;
        }
        return false;
      }
      const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
      const liveOffset = queryAnchorOffsetTop(el, guard.anchorSeq);
      const restoredTop = Math.max(
        0,
        Math.min(
          maxTop,
          liveOffset !== null ? currentTop + liveOffset - guard.anchorOffsetTop : guard.expectedTop,
        ),
      );
      el.scrollTop = restoredTop;
      lastScrollTopRef.current = restoredTop;
      guard.expectedTop = restoredTop;
      guard.minExpiresAt = Math.min(
        guard.maxExpiresAt,
        Math.max(guard.minExpiresAt, now + GROUP_PREPEND_GUARD_MIN_MS),
      );
      if (typeof requestAnimationFrame === "function") {
        guard.remainingFrames = Math.max(guard.remainingFrames, GROUP_PREPEND_GUARD_MIN_FRAMES);
      }
      recordLayoutMetrics(el);
      return true;
    },
    [clearPrependGuard, recordLayoutMetrics],
  );

  const armPrependGuard = useCallback(
    (
      el: HTMLDivElement,
      params: {
        readonly viewKey: string;
        readonly anchorSeq: number;
        readonly preTop: number;
        readonly expectedTop: number;
        readonly anchorOffsetTop: number;
      },
    ): void => {
      clearPrependGuard();
      const now = monotonicNow();
      const guard: GroupPrependGuard = {
        viewKey: params.viewKey,
        anchorSeq: params.anchorSeq,
        preTop: params.preTop,
        expectedTop: params.expectedTop,
        delta: params.expectedTop - params.preTop,
        anchorOffsetTop: params.anchorOffsetTop,
        minExpiresAt: now + GROUP_PREPEND_GUARD_MIN_MS,
        maxExpiresAt: now + GROUP_PREPEND_GUARD_MAX_MS,
        remainingFrames:
          typeof requestAnimationFrame === "function" ? GROUP_PREPEND_GUARD_MIN_FRAMES : 0,
        frameId: null,
        upwardGestureBudget: 0,
        upwardGestureBudgetExpiresAt: 0,
      };
      prependGuardRef.current = guard;
      if (typeof requestAnimationFrame !== "function") return;
      const step = (): void => {
        if (prependGuardRef.current !== guard) return;
        guard.frameId = null;
        if (!el.isConnected) {
          prependGuardRef.current = null;
          return;
        }
        if (guard.remainingFrames > 0) {
          guard.remainingFrames -= 1;
        }
        if (el.scrollTop > guard.expectedTop + GROUP_PREPEND_GUARD_DOWNWARD_RELEASE_PX) {
          clearPrependGuard();
          return;
        }
        recoverGroupPrependOverwrite(el, guard);
        if (prependGuardRef.current !== guard || isGroupPrependGuardExpired(guard)) {
          clearPrependGuard();
          return;
        }
        guard.frameId = requestAnimationFrame(step);
      };
      guard.frameId = requestAnimationFrame(step);
    },
    [clearPrependGuard, isGroupPrependGuardExpired, recoverGroupPrependOverwrite],
  );

  const scrollToTail = useCallback(
    (el: HTMLDivElement): void => {
      clearPrependGuard();
      el.scrollTop = el.scrollHeight;
      const clampedTop = Math.min(el.scrollTop, Math.max(0, el.scrollHeight - el.clientHeight));
      lastScrollTopRef.current = clampedTop;
      tailScrollTopRef.current = clampedTop;
      recordLayoutMetrics(el);
      if (hydratedViewKeyRef.current === viewKey) {
        lastScrollSnapshotRef.current = {
          roomId: roomIdRef.current,
          viewKey,
          isFilterActive,
          scrollTop: clampedTop,
          followingTail: true,
        };
      }
    },
    [clearPrependGuard, recordLayoutMetrics, viewKey, isFilterActive],
  );

  const applySavedAnchor = useCallback(
    (
      el: HTMLDivElement,
      anchorSeq: number,
      anchorOffsetTop: number,
    ): {
      readonly status: "applied" | "clamped" | "missing";
      readonly scrollTop: number;
      readonly wrote: boolean;
    } => {
      const anchorRow = el.querySelector<HTMLElement>(
        `[data-group-msg-seq="${String(anchorSeq)}"]`,
      );
      if (anchorRow === null) {
        return { status: "missing", scrollTop: el.scrollTop, wrote: false };
      }
      const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
      let clampedPre = false;
      if (el.scrollTop > maxTop) {
        el.scrollTop = maxTop;
        clampedPre = true;
      }
      const currentTop = anchorRow.getBoundingClientRect().top - el.getBoundingClientRect().top;
      const adjustment = computeAnchorScrollAdjustment({
        currentScrollTop: el.scrollTop,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        currentAnchorTop: currentTop,
        savedAnchorOffsetTop: anchorOffsetTop,
      });
      if (adjustment.shouldWrite) {
        el.scrollTop = adjustment.nextScrollTop;
      }
      return {
        status: adjustment.status,
        scrollTop: el.scrollTop,
        wrote: clampedPre || adjustment.shouldWrite,
      };
    },
    [],
  );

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
      scrollTop: el.scrollTop,
      userScrollDelta: 0,
    };
  }, []);

  const visibleFirstSeqRef = useRef<number>(0);
  const handleBeforePrependBatch = useCallback((): void => {
    if (stickToBottomRef.current) return;
    const el = scrollRef.current;
    if (el !== null && visibleFirstSeqRef.current > 0) {
      captureHeadAnchor(el, visibleFirstSeqRef.current);
    }
  }, [captureHeadAnchor]);

  const { visibleMessages, tailStartIndex, tailEndIndex, tailHydrating, flushTailHydration } =
    useGroupTailHydration({
      roomId: viewKey,
      messages: filteredMessages,
      hasSavedNonTailScroll,
      savedAnchorSeq: hasSavedNonTailScroll ? savedScroll?.anchorSeq : undefined,
      onBeforePrepend: handleBeforePrependBatch,
    });
  const tailHydratingRef = useRef(tailHydrating);
  tailHydratingRef.current = tailHydrating;
  const tailStartIndexRef = useRef(tailStartIndex);
  tailStartIndexRef.current = tailStartIndex;
  const tailEndIndexRef = useRef(tailEndIndex);
  tailEndIndexRef.current = tailEndIndex;
  visibleFirstSeqRef.current = visibleMessages[0]?.seq ?? 0;

  const syncFollowingTailAttr = useCallback((following: boolean): void => {
    scrollRef.current?.toggleAttribute("data-group-following-tail", following);
  }, []);

  const updateFollowingTail = useCallback(
    (
      next: boolean,
      options?: { readonly forceNotify?: boolean; readonly awayFromBottom?: boolean },
    ): void => {
      stickToBottomRef.current = next;
      syncFollowingTailAttr(next);
      setShowToBottom(next ? false : (options?.awayFromBottom ?? true));
      if (options?.forceNotify !== true && reportedFollowingTailRef.current === next) return;
      reportedFollowingTailRef.current = next;
      onFollowingTailChangeRef.current?.(next);
    },
    [syncFollowingTailAttr],
  );

  const showToast = useCallback(
    (text: string) => {
      groupStore.showNotice(text);
    },
    [groupStore],
  );

  const closeLinkMenu = useCallback(() => setLinkMenu(null), []);
  const closePreviewImage = useCallback(() => setPreviewImage(null), []);
  const lastFirstSeqRef = useRef<number>(visibleMessages[0]?.seq ?? 0);
  const lastFullSeqRef = useRef<number>(messages[messages.length - 1]?.seq ?? 0);

  const mdLabels = useMemo(() => groupMarkdownLabels(t), [t]);
  const selectionLabels = useMemo(() => groupSelectionLabels(t), [t]);
  const annotationLabels = useMemo(() => groupAnnotationLabels(t), [t]);
  const replyAnnotationsBySeq = useMemo(() => buildAgentReplyAnnotationsMap(messages), [messages]);
  const lastHandledRevealSeqRef = useRef(0);
  const lastHandledRevealMessageNonceRef = useRef(0);
  const pendingRevealMessageSeqRef = useRef<number | null>(null);
  const pendingRevealRef = useRef<GroupDraftAnnotation | null>(null);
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
  const openImageLightbox = useCallback(
    (path: string, effectiveCwd: string, threadId?: string): boolean => {
      if (!isInlinePreviewableImagePath(path)) return false;
      const matchedMember =
        threadId !== undefined ? room.members.find((m) => m.threadId === threadId) : undefined;
      const matchedMemberHost =
        matchedMember !== undefined
          ? resolveMemberHost(matchedMember, room, workspacesSnapshot, peersByHostId)
          : undefined;
      const threadRemoteHostId = threadId ? remoteSessionHostIdOf(threadId) : undefined;
      const isRemoteContext =
        isRemoteRoom || threadRemoteHostId !== undefined || matchedMemberHost?.isRemote === true;
      if (hasCustomGroupRpcTransport() && !isRemoteContext) {
        const resolvedPath = resolveWorkspacePath(effectiveCwd || room.defaultCwd, path);
        if (!isSafeGroupFilePath(resolvedPath)) return false;
        const rpcSource: GroupAttachmentImageSource = { roomId: room.roomId, path: resolvedPath };
        const cachedUrl = peekGroupAttachmentImage(rpcSource);
        setPreviewImage({
          ...(cachedUrl !== undefined ? { url: cachedUrl } : {}),
          rpcSource,
          name: fileNameOfPath(path),
        });
        return true;
      }
      const effectiveRemoteFilePreview = isRemoteRoom
        ? remoteFilePreview
        : matchedMemberHost?.filePreview === true;
      const imageUrl = resolveGroupFileImageUrl({
        baseUri: typeof document === "undefined" ? undefined : document.baseURI,
        room: {
          defaultCwd: room.defaultCwd,
          ...(isRemoteContext
            ? {
                remote: {
                  hostId: threadRemoteHostId ?? "",
                  displayName: "",
                  state: "connected",
                  ...(effectiveRemoteFilePreview ? { filePreview: true } : {}),
                },
              }
            : {}),
        },
        senderThreadId: threadId,
        remoteProxySessionId: isRemoteContext
          ? (threadId ?? remoteProxySessionId)
          : remoteProxySessionId,
        cwd: effectiveCwd,
        rawPath: path,
      });
      if (imageUrl === undefined) return false;
      setPreviewImage({ url: imageUrl, name: fileNameOfPath(path) });
      return true;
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
  const handleImageLoad = useCallback(() => {
    const el = scrollRef.current;
    if (el && stickToBottomRef.current) {
      scrollToTail(el);
    }
  }, [scrollToTail]);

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

  const messageBySeq = useMemo(() => new Map(messages.map((m) => [m.seq, m])), [messages]);

  useLayoutEffect(() => {
    if (!isFilterActive) return;
    return groupStore.acquireSenderFilterProtection(room.roomId);
  }, [groupStore, room.roomId, isFilterActive]);

  // Persist current room scroll position on room switch or unmount (never overwrite with filtered scroll).
  useLayoutEffect(() => {
    const roomId = room.roomId;
    const cleanupViewKey = viewKey;
    const cleanupFilterActive = isFilterActive;
    return () => {
      clearPrependGuard();
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      if (cleanupFilterActive) return;
      const snapshot = lastScrollSnapshotRef.current;
      if (
        snapshot === null ||
        snapshot.roomId !== roomId ||
        snapshot.viewKey !== cleanupViewKey ||
        hydratedViewKeyRef.current !== cleanupViewKey
      ) {
        return;
      }
      const lock = resizeAnchorLockRef.current;
      const lockedAnchor =
        !snapshot.followingTail &&
        lock !== null &&
        lock.roomId === roomId &&
        Date.now() <= lock.expiresAt
          ? { anchorSeq: lock.anchorSeq, anchorOffsetTop: lock.anchorOffsetTop }
          : undefined;
      const current = scrollRef.current;
      const domMatchesView =
        current !== null &&
        current.clientHeight > 0 &&
        current.getAttribute("data-group-room-id") === roomId &&
        current.getAttribute("data-group-view-key") === cleanupViewKey;
      const liveAnchor =
        snapshot.followingTail || lockedAnchor !== undefined || !domMatchesView
          ? undefined
          : captureVisibleScrollAnchor(current);
      const anchor =
        lockedAnchor ??
        liveAnchor ??
        (!snapshot.followingTail &&
        snapshot.anchorSeq !== undefined &&
        snapshot.anchorOffsetTop !== undefined
          ? { anchorSeq: snapshot.anchorSeq, anchorOffsetTop: snapshot.anchorOffsetTop }
          : undefined);
      groupStore.saveScrollState(roomId, {
        scrollTop: snapshot.scrollTop,
        followingTail: snapshot.followingTail,
        ...(anchor ?? {}),
      });
    };
  }, [room.roomId, viewKey, isFilterActive, groupStore, clearPrependGuard]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let touchY: number | null = null;
    let touchDownwardAccum = 0;
    const markUserGesture = (): void => {
      resizeAnchorLockRef.current = null;
      pendingUserGestureUntilRef.current = Date.now() + USER_GESTURE_GRACE_MS;
    };
    const onWheel = (event: WheelEvent): void => {
      if (event.deltaY === 0) return;
      markUserGesture();
      const guard = prependGuardRef.current;
      if (guard === null) return;
      if (event.deltaY < 0) {
        if (recoverGroupPrependOverwrite(el, guard)) return;
        if (!hasScrollableUpwardAncestor(event.target, el)) {
          addGroupUpwardGestureBudget(guard, normalizeGroupWheelDeltaY(event, el), monotonicNow());
        }
      } else if (event.deltaMode !== 0 || event.deltaY >= 4) {
        clearPrependGuard();
      }
    };
    const onTouchStart = (event: TouchEvent): void => {
      touchY = event.touches[0]?.clientY ?? null;
      touchDownwardAccum = 0;
    };
    const onTouchMove = (event: TouchEvent): void => {
      const y = event.touches[0]?.clientY;
      if (y === undefined || touchY === null) {
        touchY = y ?? null;
        return;
      }
      const deltaY = y - touchY;
      if (Math.abs(deltaY) < 2) return;
      touchY = y;
      markUserGesture();
      const guard = prependGuardRef.current;
      if (guard === null) return;
      if (deltaY > 0) {
        touchDownwardAccum = 0;
        if (recoverGroupPrependOverwrite(el, guard)) return;
        if (!hasScrollableUpwardAncestor(event.target, el)) {
          addGroupUpwardGestureBudget(guard, deltaY, monotonicNow());
        }
      } else {
        touchDownwardAccum += -deltaY;
        if (touchDownwardAccum >= GROUP_TOUCH_REVERSE_JITTER_PX) {
          clearPrependGuard();
        }
      }
    };
    const onTouchEnd = (): void => {
      touchY = null;
      touchDownwardAccum = 0;
    };
    const onPointerDown = (event: PointerEvent): void => {
      if (event.pointerType !== "touch" && event.target === el) {
        clearPrependGuard();
      }
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (
        event.target instanceof Element &&
        event.target.closest('input, textarea, [contenteditable="true"]')
      ) {
        return;
      }
      if (
        event.key === "ArrowUp" ||
        event.key === "ArrowDown" ||
        event.key === "PageUp" ||
        event.key === "PageDown" ||
        event.key === "Home" ||
        event.key === "End" ||
        event.key === " "
      ) {
        clearPrependGuard();
        markUserGesture();
      }
    };
    el.addEventListener("wheel", onWheel, { passive: true, capture: true });
    el.addEventListener("touchstart", onTouchStart, { passive: true, capture: true });
    el.addEventListener("touchmove", onTouchMove, { passive: true, capture: true });
    el.addEventListener("touchend", onTouchEnd, { passive: true, capture: true });
    el.addEventListener("touchcancel", onTouchEnd, { passive: true, capture: true });
    el.addEventListener("pointerdown", onPointerDown, { passive: true, capture: true });
    el.addEventListener("keydown", onKeyDown, true);
    return () => {
      el.removeEventListener("wheel", onWheel, true);
      el.removeEventListener("touchstart", onTouchStart, true);
      el.removeEventListener("touchmove", onTouchMove, true);
      el.removeEventListener("touchend", onTouchEnd, true);
      el.removeEventListener("touchcancel", onTouchEnd, true);
      el.removeEventListener("pointerdown", onPointerDown, true);
      el.removeEventListener("keydown", onKeyDown, true);
    };
  }, [clearPrependGuard, recoverGroupPrependOverwrite]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver !== "function") return;
    const innerEl = innerRef.current;
    if (lastClientWidthRef.current === 0 && el.clientWidth > 0) {
      lastClientWidthRef.current = el.clientWidth;
    }
    if (lastInnerWidthRef.current === 0 && innerEl !== null && innerEl.clientWidth > 0) {
      lastInnerWidthRef.current = innerEl.clientWidth;
    }
    const observer = new ResizeObserver(() => {
      if (el.clientHeight === 0 || hydratedViewKeyRef.current !== viewKey) return;
      const currentClientWidth = el.clientWidth;
      const currentInnerWidth = innerEl?.clientWidth ?? 0;
      const widthChanged =
        (lastClientWidthRef.current > 0 && currentClientWidth !== lastClientWidthRef.current) ||
        (lastInnerWidthRef.current > 0 && currentInnerWidth !== lastInnerWidthRef.current);
      lastClientWidthRef.current = currentClientWidth;
      lastInnerWidthRef.current = currentInnerWidth;
      if (stickToBottomRef.current && tailEndIndexRef.current === null) {
        resizeAnchorLockRef.current = null;
        const tailDecision = evaluateTailResize({
          scrollTop: el.scrollTop,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
          tailScrollTop: tailScrollTopRef.current,
        });
        if (tailDecision.shouldScrollToTail) {
          scrollToTail(el);
        } else {
          const clampedTop = Math.min(el.scrollTop, tailDecision.maxScrollTop);
          lastScrollTopRef.current = clampedTop;
          tailScrollTopRef.current = clampedTop;
          recordLayoutMetrics(el);
          lastScrollSnapshotRef.current = {
            roomId: room.roomId,
            viewKey,
            isFilterActive,
            scrollTop: clampedTop,
            followingTail: true,
          };
        }
        return;
      }

      const now = Date.now();
      if (
        now <= pendingUserGestureUntilRef.current &&
        Math.abs(el.scrollTop - lastScrollTopRef.current) > 0.5
      ) {
        lastScrollTopRef.current = el.scrollTop;
        recordLayoutMetrics(el);
        const gestureAnchor = captureVisibleScrollAnchor(el);
        lastScrollSnapshotRef.current = {
          roomId: room.roomId,
          viewKey,
          isFilterActive,
          scrollTop: el.scrollTop,
          followingTail: false,
          ...(gestureAnchor ?? {}),
        };
        setShowToBottom(tailEndIndexRef.current !== null || !isNearBottom(el));
        return;
      }

      const lockedAnchor = resolveActiveResizeAnchor({
        roomId: room.roomId,
        now,
        lock: resizeAnchorLockRef.current,
        snapshot: lastScrollSnapshotRef.current,
      });
      if (lockedAnchor !== null) {
        const result = applySavedAnchor(el, lockedAnchor.anchorSeq, lockedAnchor.anchorOffsetTop);
        if (result.status !== "missing") {
          lastScrollTopRef.current = result.scrollTop;
          const existingLock = resizeAnchorLockRef.current;
          if (
            now > pendingUserGestureUntilRef.current &&
            (widthChanged ||
              result.wrote ||
              (existingLock !== null &&
                existingLock.roomId === room.roomId &&
                now <= existingLock.expiresAt))
          ) {
            resizeAnchorLockRef.current = createResizeAnchorLock({
              roomId: room.roomId,
              anchorSeq: lockedAnchor.anchorSeq,
              anchorOffsetTop: lockedAnchor.anchorOffsetTop,
              expectedScrollTop: el.scrollTop,
              now,
            });
          }
          lastScrollSnapshotRef.current = {
            roomId: room.roomId,
            viewKey,
            isFilterActive,
            scrollTop: el.scrollTop,
            followingTail: false,
            anchorSeq: lockedAnchor.anchorSeq,
            anchorOffsetTop: lockedAnchor.anchorOffsetTop,
          };
        }
      }

      // Layout shifts alone never re-enable tail-following; only sync button visibility.
      recordLayoutMetrics(el);
      setShowToBottom(tailEndIndexRef.current !== null || !isNearBottom(el));
    });
    observer.observe(el);
    if (innerEl !== null) observer.observe(innerEl);
    return () => observer.disconnect();
  }, [room.roomId, viewKey, isFilterActive, applySavedAnchor, recordLayoutMetrics, scrollToTail]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const firstSeq = visibleMessages[0]?.seq ?? 0;
    const fullLatestMessage = messages[messages.length - 1];
    const fullLatestSeq = fullLatestMessage?.seq ?? 0;

    const viewNeedsInit = initializedViewKeyRef.current !== viewKey;
    if (viewNeedsInit) {
      initializedViewKeyRef.current = viewKey;
      hydratedViewKeyRef.current = null;
      pendingRestoreAnchorRef.current = null;
      resizeAnchorLockRef.current = null;
      pendingUserGestureUntilRef.current = 0;
      lastLayoutMetricsRef.current = null;
      lastClientWidthRef.current = el.clientWidth;
      lastInnerWidthRef.current = innerRef.current?.clientWidth ?? 0;
      headAnchorRef.current = null;
      clearPrependGuard();
      pendingUserScrollRef.current = false;
      lastScrollSnapshotRef.current = null;
      reportedFollowingTailRef.current = null;
    }

    if (hydratedViewKeyRef.current !== viewKey) {
      if (visibleMessages.length === 0) {
        lastFirstSeqRef.current = 0;
        lastFullSeqRef.current = fullLatestSeq;
        if (viewNeedsInit) {
          const savedEmpty = isFilterActive ? undefined : groupStore.getScrollState(room.roomId);
          updateFollowingTail(savedEmpty === undefined || savedEmpty.followingTail, {
            forceNotify: true,
          });
          if (pendingLiveScrollRef.current && stickToBottomRef.current) {
            pendingLiveScrollRef.current = false;
            scrollToTail(el);
          }
        } else if (pendingLiveScrollRef.current) {
          pendingLiveScrollRef.current = false;
          if (stickToBottomRef.current) {
            scrollToTail(el);
          }
        }
        recordLayoutMetrics(el);
        return;
      }
      hydratedViewKeyRef.current = viewKey;
      pendingLiveScrollRef.current = false;
      const saved = isFilterActive ? undefined : groupStore.getScrollState(room.roomId);
      if (saved !== undefined && !saved.followingTail) {
        let restoredByAnchor = false;
        if (saved.anchorSeq !== undefined && saved.anchorOffsetTop !== undefined) {
          const anchorResult = applySavedAnchor(el, saved.anchorSeq, saved.anchorOffsetTop);
          if (anchorResult.status === "applied") {
            restoredByAnchor = true;
          } else if (anchorResult.status === "clamped") {
            restoredByAnchor = true;
            if (tailHydratingRef.current) {
              pendingRestoreAnchorRef.current = {
                roomId: room.roomId,
                anchorSeq: saved.anchorSeq,
                anchorOffsetTop: saved.anchorOffsetTop,
              };
            }
          }
        }
        if (!restoredByAnchor) {
          const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
          el.scrollTop = Math.min(saved.scrollTop, maxTop);
        }
        lastScrollTopRef.current = el.scrollTop;
        tailScrollTopRef.current = el.scrollTop;
        groupStore.setFollowingTail(room.roomId, false);
        // Keep the saved non-following intent across pre-image layout; only reveal the button
        // once the viewport is actually away from the tail (or tail messages are still unmounted).
        updateFollowingTail(false, {
          forceNotify: true,
          awayFromBottom: tailEndIndexRef.current !== null || !isNearBottom(el),
        });
        const snapshotAnchor =
          (restoredByAnchor || pendingRestoreAnchorRef.current !== null) &&
          saved.anchorSeq !== undefined &&
          saved.anchorOffsetTop !== undefined
            ? { anchorSeq: saved.anchorSeq, anchorOffsetTop: saved.anchorOffsetTop }
            : el.clientHeight > 0
              ? captureVisibleScrollAnchor(el)
              : undefined;
        lastScrollSnapshotRef.current = {
          roomId: room.roomId,
          viewKey,
          isFilterActive,
          scrollTop: el.scrollTop,
          followingTail: false,
          ...(snapshotAnchor ?? {}),
        };
      } else if (!viewNeedsInit && !stickToBottomRef.current) {
        // Preserve upward reading state established while visibleMessages was empty (e.g. scrolling
        // up through a filtered live reply before the first matching historical message commits).
        if (!isFilterActive) {
          groupStore.setFollowingTail(room.roomId, false);
        }
        updateFollowingTail(false, {
          forceNotify: true,
          awayFromBottom: tailEndIndexRef.current !== null || !isNearBottom(el),
        });
        const snapshotAnchor = el.clientHeight > 0 ? captureVisibleScrollAnchor(el) : undefined;
        lastScrollSnapshotRef.current = {
          roomId: room.roomId,
          viewKey,
          isFilterActive,
          scrollTop: el.scrollTop,
          followingTail: false,
          ...(snapshotAnchor ?? {}),
        };
      } else {
        scrollToTail(el);
        if (!isFilterActive) {
          groupStore.setFollowingTail(room.roomId, true);
        }
        updateFollowingTail(true, { forceNotify: true });
      }
      lastFirstSeqRef.current = firstSeq;
      lastFullSeqRef.current = fullLatestSeq;
      headAnchorRef.current = null;
      recordLayoutMetrics(el);
      return;
    }

    const prependedOlder =
      firstSeq > 0 && lastFirstSeqRef.current > 0 && firstSeq < lastFirstSeqRef.current;
    const prevFullSeq = lastFullSeqRef.current;
    const appendedNew = fullLatestSeq > prevFullSeq;
    let appendedUserMessage = false;
    if (appendedNew) {
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const msg = messages[i]!;
        if (msg.seq <= prevFullSeq) break;
        if (msg.senderType === "user" && matchesSenderFilter(msg, activeFilterIds)) {
          appendedUserMessage = true;
          break;
        }
      }
    }
    if (appendedUserMessage) {
      const preSubmitDistance = computePreSubmitDistanceToBottom(lastLayoutMetricsRef.current, el);
      const canFollowOwnMessage =
        stickToBottomRef.current ||
        (tailEndIndexRef.current === null &&
          preSubmitDistance <= GROUP_OWN_MESSAGE_FOLLOW_THRESHOLD_PX);
      if (canFollowOwnMessage) {
        pendingUserScrollRef.current = true;
      }
    }
    const shouldScrollToUserTail = pendingUserScrollRef.current && tailEndIndexRef.current === null;
    if (shouldScrollToUserTail) {
      pendingRestoreAnchorRef.current = null;
    }

    const pendingRestore = pendingRestoreAnchorRef.current;
    if (
      pendingRestore !== null &&
      pendingRestore.roomId === room.roomId &&
      !stickToBottomRef.current &&
      !shouldScrollToUserTail
    ) {
      const anchorResult = applySavedAnchor(
        el,
        pendingRestore.anchorSeq,
        pendingRestore.anchorOffsetTop,
      );
      if (
        anchorResult.status === "applied" ||
        anchorResult.status === "missing" ||
        !tailHydratingRef.current
      ) {
        pendingRestoreAnchorRef.current = null;
      }
      lastScrollTopRef.current = el.scrollTop;
      const atBottom = tailEndIndexRef.current === null && isNearBottom(el);
      if (!atBottom) {
        updateFollowingTail(false);
        if (!isFilterActive) {
          groupStore.setFollowingTail(room.roomId, false);
        }
      } else {
        setShowToBottom(false);
      }
      lastScrollSnapshotRef.current = {
        roomId: room.roomId,
        viewKey,
        isFilterActive,
        scrollTop: el.scrollTop,
        followingTail: stickToBottomRef.current,
        anchorSeq: pendingRestore.anchorSeq,
        anchorOffsetTop: pendingRestore.anchorOffsetTop,
      };
      headAnchorRef.current = null;
    } else if (prependedOlder) {
      if (stickToBottomRef.current || shouldScrollToUserTail) {
        resizeAnchorLockRef.current = null;
        scrollToTail(el);
        pendingUserScrollRef.current = false;
        if (!isFilterActive) {
          groupStore.setFollowingTail(room.roomId, true);
        }
        updateFollowingTail(true);
      } else {
        const prevAnchor = headAnchorRef.current;
        if (prevAnchor !== null && prevAnchor.seq === lastFirstSeqRef.current) {
          const anchorRow = el.querySelector<HTMLElement>(
            `[data-group-msg-seq="${String(prevAnchor.seq)}"]`,
          );
          if (anchorRow !== null) {
            const currentTop =
              anchorRow.getBoundingClientRect().top - el.getBoundingClientRect().top;
            const expectedAnchorOffset = prevAnchor.top - prevAnchor.userScrollDelta;
            const delta = currentTop - expectedAnchorOffset;
            // Viewport-relative top compensation (adjusted for user scroll before commit)
            // stays idempotent with native overflow-anchor.
            if (Math.abs(delta) > 0.5) {
              const preTop = el.scrollTop;
              const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
              const targetTop = Math.max(0, Math.min(maxTop, preTop + delta));
              el.scrollTop = targetTop;
              lastScrollTopRef.current = targetTop;
              if (targetTop - preTop > 50) {
                armPrependGuard(el, {
                  viewKey,
                  anchorSeq: prevAnchor.seq,
                  preTop,
                  expectedTop: targetTop,
                  anchorOffsetTop: expectedAnchorOffset,
                });
              }
            }
          }
        }
        const atBottom = tailEndIndexRef.current === null && isNearBottom(el);
        if (!atBottom) {
          updateFollowingTail(false);
          if (!isFilterActive) {
            groupStore.setFollowingTail(room.roomId, false);
          }
        } else {
          setShowToBottom(false);
        }
        const nextAnchor =
          stickToBottomRef.current || el.clientHeight === 0
            ? undefined
            : captureVisibleScrollAnchor(el);
        lastScrollSnapshotRef.current = {
          roomId: room.roomId,
          viewKey,
          isFilterActive,
          scrollTop: el.scrollTop,
          followingTail: stickToBottomRef.current,
          ...(nextAnchor ?? {}),
        };
      }
      headAnchorRef.current = null;
    } else if (
      shouldScrollToUserTail ||
      (appendedNew && tailEndIndexRef.current === null && stickToBottomRef.current)
    ) {
      resizeAnchorLockRef.current = null;
      scrollToTail(el);
      pendingUserScrollRef.current = false;
      if (!isFilterActive) {
        groupStore.setFollowingTail(room.roomId, true);
      }
      updateFollowingTail(true);
    } else if (pendingLiveScrollRef.current) {
      pendingLiveScrollRef.current = false;
      if (stickToBottomRef.current && tailEndIndexRef.current === null) {
        scrollToTail(el);
      }
    }

    if (
      appendedNew &&
      !stickToBottomRef.current &&
      (tailEndIndexRef.current !== null || !isNearBottom(el))
    ) {
      setShowToBottom(true);
    }

    lastFirstSeqRef.current = firstSeq;
    lastFullSeqRef.current = fullLatestSeq;
    recordLayoutMetrics(el);
  }, [
    room.roomId,
    viewKey,
    isFilterActive,
    activeFilterIds,
    messages,
    visibleMessages,
    groupStore,
    applySavedAnchor,
    armPrependGuard,
    clearPrependGuard,
    recordLayoutMetrics,
    scrollToTail,
    updateFollowingTail,
  ]);

  const flushTailHydrationForUpwardRead = useCallback((): boolean => {
    if (!tailHydratingRef.current) return false;
    pendingUserScrollRef.current = false;
    pendingRestoreAnchorRef.current = null;
    const el = scrollRef.current;
    if (el !== null) {
      const awayFromBottom = tailEndIndexRef.current !== null || !isNearBottom(el);
      updateFollowingTail(false, { awayFromBottom });
      if (hydratedViewKeyRef.current === viewKey) {
        if (!isFilterActive) {
          groupStore.setFollowingTail(room.roomId, false);
        }
        const anchor = el.clientHeight > 0 ? captureVisibleScrollAnchor(el) : undefined;
        lastScrollSnapshotRef.current = {
          roomId: room.roomId,
          viewKey,
          isFilterActive,
          scrollTop: el.scrollTop,
          followingTail: false,
          ...(anchor ?? {}),
        };
      }
    }
    flushTailHydration();
    return true;
  }, [flushTailHydration, groupStore, isFilterActive, room.roomId, updateFollowingTail, viewKey]);

  useEffect(() => {
    if (!tailHydrating) return;
    const el = scrollRef.current;
    if (el === null) return;
    let touchY: number | null = null;
    const onWheel = (event: WheelEvent): void => {
      if (event.deltaY < 0) {
        pendingUserScrollRef.current = false;
        if (stickToBottomRef.current) {
          flushTailHydrationForUpwardRead();
        }
      }
    };
    const onTouchStart = (event: TouchEvent): void => {
      touchY = event.touches[0]?.clientY ?? null;
    };
    const onTouchMove = (event: TouchEvent): void => {
      const y = event.touches[0]?.clientY;
      if (y === undefined || touchY === null) {
        touchY = y ?? null;
        return;
      }
      const deltaY = y - touchY;
      if (Math.abs(deltaY) < 2) return;
      touchY = y;
      if (deltaY > 0) {
        pendingUserScrollRef.current = false;
        if (stickToBottomRef.current) {
          flushTailHydrationForUpwardRead();
        }
      }
    };
    const onTouchEnd = (): void => {
      touchY = null;
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (
        event.target instanceof Element &&
        event.target.closest('input, textarea, [contenteditable="true"]')
      ) {
        return;
      }
      if (
        event.key === "ArrowUp" ||
        event.key === "PageUp" ||
        event.key === "Home" ||
        (event.key === " " && event.shiftKey)
      ) {
        pendingUserScrollRef.current = false;
        if (stickToBottomRef.current) {
          flushTailHydrationForUpwardRead();
        }
      }
    };
    el.addEventListener("wheel", onWheel, { passive: true, capture: true });
    el.addEventListener("touchstart", onTouchStart, { passive: true, capture: true });
    el.addEventListener("touchmove", onTouchMove, { passive: true, capture: true });
    el.addEventListener("touchend", onTouchEnd, { passive: true, capture: true });
    el.addEventListener("touchcancel", onTouchEnd, { passive: true, capture: true });
    el.addEventListener("keydown", onKeyDown, true);
    return () => {
      el.removeEventListener("wheel", onWheel, true);
      el.removeEventListener("touchstart", onTouchStart, true);
      el.removeEventListener("touchmove", onTouchMove, true);
      el.removeEventListener("touchend", onTouchEnd, true);
      el.removeEventListener("touchcancel", onTouchEnd, true);
      el.removeEventListener("keydown", onKeyDown, true);
    };
  }, [tailHydrating, flushTailHydrationForUpwardRead]);

  const handleScroll = useCallback((): void => {
    const el = scrollRef.current;
    if (!el) return;
    const activeGuard = prependGuardRef.current;
    if (activeGuard !== null) {
      if (activeGuard.viewKey !== viewKey || isGroupPrependGuardExpired(activeGuard)) {
        clearPrependGuard();
      } else if (el.scrollTop > activeGuard.expectedTop + GROUP_PREPEND_GUARD_DOWNWARD_RELEASE_PX) {
        clearPrependGuard();
      } else if (recoverGroupPrependOverwrite(el, activeGuard)) {
        return;
      }
    }
    recordLayoutMetrics(el);
    const hasPendingUserGesture = Date.now() <= pendingUserGestureUntilRef.current;
    pendingUserGestureUntilRef.current = 0;
    const maxScrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
    if (tailScrollTopRef.current > maxScrollTop) {
      tailScrollTopRef.current = maxScrollTop;
    }
    const prevScrollTop = lastScrollTopRef.current;
    const currentScrollTop = el.scrollTop;
    const currentClientWidth = el.clientWidth;
    const prevClientWidth = lastClientWidthRef.current;
    const currentInnerWidth = innerRef.current?.clientWidth ?? 0;
    const prevInnerWidth = lastInnerWidthRef.current;
    const innerWidthChanged =
      currentInnerWidth > 0 && prevInnerWidth > 0 && currentInnerWidth !== prevInnerWidth;
    const effectiveCurrentWidth = innerWidthChanged ? currentInnerWidth : currentClientWidth;
    const effectivePrevWidth = innerWidthChanged ? prevInnerWidth : prevClientWidth;
    const distanceToBottom = maxScrollTop - currentScrollTop;
    const atBottom =
      tailEndIndexRef.current === null && distanceToBottom < FOLLOW_TAIL_THRESHOLD_PX;
    const scrolledUpFromTail = currentScrollTop < tailScrollTopRef.current - 2;
    // Ignore programmatic scroll notifications or async content growth (e.g. Mermaid/image height)
    // that did not move scrollTop upward relative to the tail high-water mark.
    if (stickToBottomRef.current && !atBottom && !scrolledUpFromTail) {
      lastClientWidthRef.current = currentClientWidth;
      if (currentInnerWidth > 0) lastInnerWidthRef.current = currentInnerWidth;
      return;
    }
    if (!stickToBottomRef.current && hydratedViewKeyRef.current === viewKey) {
      if (hasPendingUserGesture) {
        resizeAnchorLockRef.current = null;
      } else {
        const now = Date.now();
        const lock = resizeAnchorLockRef.current;
        const snapshot = lastScrollSnapshotRef.current;
        const savedAnchor =
          snapshot !== null &&
          snapshot.roomId === room.roomId &&
          !snapshot.followingTail &&
          snapshot.anchorSeq !== undefined &&
          snapshot.anchorOffsetTop !== undefined
            ? { anchorSeq: snapshot.anchorSeq, anchorOffsetTop: snapshot.anchorOffsetTop }
            : null;
        const candidateSeq =
          lock !== null && lock.roomId === room.roomId
            ? lock.anchorSeq
            : (savedAnchor?.anchorSeq ?? null);
        const shouldInspectAnchor =
          candidateSeq !== null &&
          (lock !== null ||
            prevScrollTop > maxScrollTop + 0.5 ||
            innerWidthChanged ||
            (currentClientWidth > 0 &&
              prevClientWidth > 0 &&
              currentClientWidth !== prevClientWidth));
        const currentAnchorOffsetTop =
          shouldInspectAnchor && candidateSeq !== null && el.clientHeight > 0
            ? queryAnchorOffsetTop(el, candidateSeq)
            : null;
        const classification = classifyResizeScrollEvent({
          roomId: room.roomId,
          now,
          lock,
          currentScrollTop,
          prevScrollTop,
          maxScrollTop,
          currentClientWidth: effectiveCurrentWidth,
          prevClientWidth: effectivePrevWidth,
          currentAnchorOffsetTop,
          savedAnchor,
        });
        if (classification.kind === "passive-resize") {
          resizeAnchorLockRef.current = classification.nextLock;
          lastScrollTopRef.current = currentScrollTop;
          lastClientWidthRef.current = currentClientWidth;
          if (currentInnerWidth > 0) lastInnerWidthRef.current = currentInnerWidth;
          setShowToBottom(tailEndIndexRef.current !== null || !isNearBottom(el));
          lastScrollSnapshotRef.current = {
            roomId: room.roomId,
            viewKey,
            isFilterActive,
            scrollTop: currentScrollTop,
            followingTail: false,
            anchorSeq: classification.nextLock.anchorSeq,
            anchorOffsetTop: classification.nextLock.anchorOffsetTop,
          };
          return;
        }
        resizeAnchorLockRef.current = null;
      }
    }
    lastClientWidthRef.current = currentClientWidth;
    if (currentInnerWidth > 0) lastInnerWidthRef.current = currentInnerWidth;
    lastScrollTopRef.current = currentScrollTop;
    if (Math.abs(currentScrollTop - prevScrollTop) > 1) {
      pendingRestoreAnchorRef.current = null;
    }
    if (headAnchorRef.current !== null) {
      headAnchorRef.current = {
        ...headAnchorRef.current,
        userScrollDelta: currentScrollTop - headAnchorRef.current.scrollTop,
      };
    }
    const scrolledUp =
      currentScrollTop < prevScrollTop - 2 || (stickToBottomRef.current && scrolledUpFromTail);
    if (scrolledUp || currentScrollTop < prevScrollTop) {
      pendingUserScrollRef.current = false;
    }
    const followingTail = atBottom;
    if (tailHydratingRef.current) {
      const approachingHiddenTop =
        tailStartIndexRef.current > 0 &&
        currentScrollTop < 600 &&
        (scrolledUp || !stickToBottomRef.current);
      const approachingHiddenBottom = tailEndIndexRef.current !== null && distanceToBottom < 600;
      if ((!followingTail && stickToBottomRef.current && scrolledUp) || approachingHiddenTop) {
        flushTailHydrationForUpwardRead();
        return;
      }
      if (approachingHiddenBottom) {
        if (scrolledUp || currentScrollTop < prevScrollTop) {
          flushTailHydrationForUpwardRead();
        } else {
          // Scrolling downward toward unmounted tail messages must flush without canceling
          // any pending scroll-to-user-tail intent.
          if (hydratedViewKeyRef.current === viewKey) {
            const scrollAnchor = el.clientHeight > 0 ? captureVisibleScrollAnchor(el) : undefined;
            lastScrollSnapshotRef.current = {
              roomId: room.roomId,
              viewKey,
              isFilterActive,
              scrollTop: currentScrollTop,
              followingTail: false,
              ...(scrollAnchor ?? {}),
            };
          }
          flushTailHydration();
        }
        return;
      }
    }
    const wasFollowingTail = stickToBottomRef.current;
    updateFollowingTail(followingTail, { awayFromBottom: !atBottom });
    if (followingTail) {
      tailScrollTopRef.current = wasFollowingTail
        ? Math.max(tailScrollTopRef.current, currentScrollTop)
        : currentScrollTop;
    }
    if (hydratedViewKeyRef.current === viewKey) {
      if (!isFilterActive) {
        groupStore.setFollowingTail(room.roomId, followingTail);
      }
      const scrollAnchor =
        followingTail || el.clientHeight === 0 ? undefined : captureVisibleScrollAnchor(el);
      lastScrollSnapshotRef.current = {
        roomId: room.roomId,
        viewKey,
        isFilterActive,
        scrollTop: currentScrollTop,
        followingTail,
        ...(scrollAnchor ?? {}),
      };
    }
    if (
      !isFilterActive &&
      hydratedViewKeyRef.current === viewKey &&
      saveTimerRef.current === null
    ) {
      const roomId = room.roomId;
      const scheduledViewKey = viewKey;
      saveTimerRef.current = window.setTimeout(() => {
        saveTimerRef.current = null;
        const snapshot = lastScrollSnapshotRef.current;
        if (
          snapshot === null ||
          snapshot.roomId !== roomId ||
          snapshot.viewKey !== scheduledViewKey ||
          snapshot.isFilterActive ||
          hydratedViewKeyRef.current !== scheduledViewKey
        ) {
          return;
        }
        const lock = resizeAnchorLockRef.current;
        const lockedAnchor =
          !snapshot.followingTail &&
          lock !== null &&
          lock.roomId === roomId &&
          Date.now() <= lock.expiresAt
            ? { anchorSeq: lock.anchorSeq, anchorOffsetTop: lock.anchorOffsetTop }
            : undefined;
        const current = scrollRef.current;
        const domMatchesRoom =
          current !== null &&
          current.clientHeight > 0 &&
          current.getAttribute("data-group-room-id") === roomId &&
          current.getAttribute("data-group-view-key") === scheduledViewKey;
        const liveAnchor =
          snapshot.followingTail || lockedAnchor !== undefined || !domMatchesRoom
            ? undefined
            : captureVisibleScrollAnchor(current);
        if (liveAnchor !== undefined) {
          lastScrollSnapshotRef.current = { ...snapshot, ...liveAnchor };
        }
        const anchor =
          lockedAnchor ??
          liveAnchor ??
          (!snapshot.followingTail &&
          snapshot.anchorSeq !== undefined &&
          snapshot.anchorOffsetTop !== undefined
            ? { anchorSeq: snapshot.anchorSeq, anchorOffsetTop: snapshot.anchorOffsetTop }
            : undefined);
        groupStore.saveScrollState(roomId, {
          scrollTop: snapshot.scrollTop,
          followingTail: snapshot.followingTail,
          ...(anchor ?? {}),
        });
      }, 150);
    }
  }, [
    clearPrependGuard,
    flushTailHydration,
    flushTailHydrationForUpwardRead,
    groupStore,
    isGroupPrependGuardExpired,
    recordLayoutMetrics,
    recoverGroupPrependOverwrite,
    isFilterActive,
    room.roomId,
    updateFollowingTail,
    viewKey,
  ]);

  const handleScrollToBottom = useCallback((): void => {
    const el = scrollRef.current;
    if (!el) return;
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    pendingLiveScrollRef.current = false;
    pendingRestoreAnchorRef.current = null;
    resizeAnchorLockRef.current = null;
    clearPrependGuard();
    pendingUserGestureUntilRef.current = 0;
    if (tailEndIndexRef.current !== null) {
      pendingUserScrollRef.current = true;
      updateFollowingTail(true);
      if (hydratedViewKeyRef.current === viewKey) {
        if (!isFilterActive) {
          groupStore.setFollowingTail(room.roomId, true);
        }
        lastScrollSnapshotRef.current = {
          roomId: room.roomId,
          viewKey,
          isFilterActive,
          scrollTop: el.scrollHeight,
          followingTail: true,
        };
        if (!isFilterActive) {
          groupStore.saveScrollState(room.roomId, {
            scrollTop: el.scrollHeight,
            followingTail: true,
          });
        }
      }
      flushTailHydration();
      return;
    }
    pendingUserScrollRef.current = false;
    scrollToTail(el);
    updateFollowingTail(true);
    if (hydratedViewKeyRef.current === viewKey && !isFilterActive) {
      groupStore.setFollowingTail(room.roomId, true);
      groupStore.saveScrollState(room.roomId, {
        scrollTop: Math.min(el.scrollTop, Math.max(0, el.scrollHeight - el.clientHeight)),
        followingTail: true,
      });
    }
  }, [
    clearPrependGuard,
    flushTailHydration,
    groupStore,
    isFilterActive,
    room.roomId,
    scrollToTail,
    updateFollowingTail,
    viewKey,
  ]);

  const handleLoadEarlier = useCallback((): void => {
    pendingRestoreAnchorRef.current = null;
    resizeAnchorLockRef.current = null;
    pendingUserGestureUntilRef.current = 0;
    if (tailHydratingRef.current) {
      flushTailHydrationForUpwardRead();
    }
    const el = scrollRef.current;
    if (el) captureHeadAnchor(el, visibleFirstSeqRef.current);
    onLoadEarlier();
  }, [captureHeadAnchor, flushTailHydrationForUpwardRead, onLoadEarlier]);

  const scrollToAnnotation = useCallback(
    (annotation: GroupDraftAnnotation): boolean => {
      const scrollEl = scrollRef.current;
      const innerEl = innerRef.current;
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
      pendingLiveScrollRef.current = false;
      pendingUserScrollRef.current = false;
      pendingRestoreAnchorRef.current = null;
      resizeAnchorLockRef.current = null;
      clearPrependGuard();
      updateFollowingTail(false, { awayFromBottom: true });
      groupStore.setFollowingTail(room.roomId, false);
      if (typeof scrollEl.scrollTo === "function") {
        scrollEl.scrollTo({ top: targetTop, behavior: "smooth" });
      } else {
        scrollEl.scrollTop = targetTop;
      }
      groupStore.composerDrafts.setHoveredAnnotation(room.roomId, annotation.id);
      if (revealHoverTimerRef.current !== null) {
        window.clearTimeout(revealHoverTimerRef.current);
      }
      const targetRoomId = room.roomId;
      const targetId = annotation.id;
      revealHoverTimerRef.current = window.setTimeout(() => {
        revealHoverTimerRef.current = null;
        if (groupStore.composerDrafts.getSnapshot(targetRoomId).hoveredAnnotationId === targetId) {
          groupStore.composerDrafts.setHoveredAnnotation(targetRoomId, null);
        }
      }, 1_400);
      return true;
    },
    [clearPrependGuard, groupStore, room.roomId, updateFollowingTail],
  );

  useEffect(() => {
    pendingRevealRef.current = null;
    return () => {
      if (revealHoverTimerRef.current !== null) {
        window.clearTimeout(revealHoverTimerRef.current);
        revealHoverTimerRef.current = null;
      }
    };
  }, [room.roomId]);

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
    if (scrollToAnnotation(target)) return;
    if (tailHydratingRef.current && (target.seq === undefined || messageBySeq.has(target.seq))) {
      pendingRevealRef.current = target;
      flushTailHydration();
      return;
    }
    showToast(t("annotation.revealUnavailable"));
  }, [
    revealAnnotationRequest,
    room.roomId,
    scrollToAnnotation,
    messageBySeq,
    flushTailHydration,
    showToast,
    t,
  ]);

  useLayoutEffect(() => {
    const pending = pendingRevealRef.current;
    if (pending === null || tailHydrating) return;
    pendingRevealRef.current = null;
    if (!scrollToAnnotation(pending)) {
      showToast(t("annotation.revealUnavailable"));
    }
  }, [tailHydrating, visibleMessages, scrollToAnnotation, showToast, t]);

  useEffect(() => {
    lastHandledRevealMessageNonceRef.current = 0;
    pendingRevealMessageSeqRef.current = null;
  }, [room.roomId]);

  const scrollToMessageRow = useCallback(
    (seq: number): boolean => {
      const scrollEl = scrollRef.current;
      const row =
        innerRef.current?.querySelector<HTMLElement>(`[data-group-msg-seq="${String(seq)}"]`) ??
        null;
      if (scrollEl === null || row === null) return false;
      // An explicit jump supersedes history-prepend anchoring, as other explicit navigation does.
      clearPrependGuard();
      const scrollTopEdge = scrollEl.getBoundingClientRect().top;
      const targetTop = Math.max(
        0,
        scrollEl.scrollTop +
          row.getBoundingClientRect().top -
          scrollTopEdge -
          scrollEl.clientHeight * 0.25,
      );
      pendingLiveScrollRef.current = false;
      pendingUserScrollRef.current = false;
      pendingRestoreAnchorRef.current = null;
      resizeAnchorLockRef.current = null;
      updateFollowingTail(false, { awayFromBottom: true });
      groupStore.setFollowingTail(room.roomId, false);
      if (typeof scrollEl.scrollTo === "function") {
        scrollEl.scrollTo({ top: targetTop, behavior: "smooth" });
      } else {
        scrollEl.scrollTop = targetTop;
      }
      row.setAttribute("data-group-msg-revealed", "true");
      window.setTimeout(() => {
        row.removeAttribute("data-group-msg-revealed");
      }, 1_400);
      return true;
    },
    [clearPrependGuard, groupStore, room.roomId, updateFollowingTail],
  );

  useEffect(() => {
    if (
      revealMessageRequest === null ||
      revealMessageRequest.roomId !== room.roomId ||
      revealMessageRequest.nonce === lastHandledRevealMessageNonceRef.current
    ) {
      return;
    }
    pendingRevealMessageSeqRef.current = null;
    const seq = revealMessageRequest.messageSeq;
    const target = roomTaskSourceRevealTarget(messageBySeq.get(seq), activeFilterIds);
    if (target === "filtered" && onClearSenderFilter) {
      // Keep the request live until the filtered row can mount.
      onClearSenderFilter();
      return;
    }
    lastHandledRevealMessageNonceRef.current = revealMessageRequest.nonce;
    if (scrollToMessageRow(seq)) return;
    if (target === "filtered") {
      showToast(t("tasks.sourceFiltered", { seq: String(seq) }));
      return;
    }
    if (target === "loaded" && tailHydratingRef.current) {
      pendingRevealMessageSeqRef.current = seq;
      flushTailHydration();
      return;
    }
    onRevealMessageMissing?.(seq);
  }, [
    activeFilterIds,
    flushTailHydration,
    messageBySeq,
    onClearSenderFilter,
    onRevealMessageMissing,
    revealMessageRequest,
    room.roomId,
    scrollToMessageRow,
    showToast,
    t,
  ]);

  useLayoutEffect(() => {
    const seq = pendingRevealMessageSeqRef.current;
    if (seq === null || tailHydrating) return;
    pendingRevealMessageSeqRef.current = null;
    if (!scrollToMessageRow(seq)) onRevealMessageMissing?.(seq);
  }, [tailHydrating, visibleMessages, scrollToMessageRow, onRevealMessageMissing]);

  const effectiveHasLiveEntries =
    hasLiveEntries ??
    (liveEntries !== undefined && filterGroupLiveEntries(liveEntries, activeFilterIds).length > 0);

  return (
    <>
      <div className={css.timelineFrame}>
        <div
          ref={scrollRef}
          className={css.timelineScroll}
          data-group-timeline-scroll=""
          data-group-room-id={room.roomId}
          data-group-view-key={viewKey}
          onScroll={handleScroll}
        >
          <div ref={innerRef} className={css.timelineInner}>
            {hasMore &&
              !(isFilterActive && filteredMessages.length === 0 && !effectiveHasLiveEntries) && (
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

            {!isFilterActive && messages.length === 0 && !effectiveHasLiveEntries && (
              <div className={css.emptyTimeline}>
                <GroupAvatarStack members={room.members} avatar={room.avatar} size="md" />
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
                      onClick={handleLoadEarlier}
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

            {visibleMessages.map((msg) => {
              const member = msg.senderMemberId ? memberById.get(msg.senderMemberId) : undefined;
              const memberVisual = msg.senderMemberId
                ? memberVisualById.get(msg.senderMemberId)
                : undefined;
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
                (resolvedThreadId !== undefined &&
                  remoteSessionHostIdOf(resolvedThreadId) !== undefined);
              const rowRemoteFilePreview = isRemoteRoom
                ? remoteFilePreview
                : senderHost?.filePreview === true;
              const rowCanOpenFiles =
                msg.senderType === "user"
                  ? canOpenFiles
                  : !rowIsRemoteSender || rowRemoteFilePreview;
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
                      : (targetMember?.displayName ??
                        target.senderName ??
                        `#${String(msg.replyToSeq)}`);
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
                  ? formatGroupSystemNotice(msg.content, room, t, workspacesSnapshot, peersByHostId)
                  : undefined;
              const privateVisibilityLabel =
                formatGroupPrivateVisibilityLabel(
                  msg.visibleToMemberIds,
                  (memberId) =>
                    memberVisualById.get(memberId)?.displayName ??
                    memberById.get(memberId)?.displayName,
                  t,
                ) ?? undefined;

              return (
                <GroupTimelineRow
                  key={msg.messageId}
                  msg={msg}
                  privateVisibilityLabel={privateVisibilityLabel}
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
                  isRemoteSender={rowIsRemoteSender}
                  remoteAttachments={remoteAttachments}
                  remoteFilePreview={rowRemoteFilePreview}
                  remoteProxySessionId={
                    rowIsRemoteSender
                      ? (resolvedThreadId ?? remoteProxySessionId)
                      : remoteProxySessionId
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
                  onInsertAnnotatedImage={
                    canInsertAnnotatedImage ? insertAnnotatedImage : undefined
                  }
                  expandCodeLabel={expandCodeLabel}
                  collapseCodeLabel={collapseCodeLabel}
                  onJumpThread={onJumpThread}
                  onReply={onReply}
                  canCreateTask={canCreateTask}
                  onCreateTask={onCreateTask}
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
              scrollRef={scrollRef}
              stickToBottomRef={stickToBottomRef}
              pendingLiveScrollRef={pendingLiveScrollRef}
              onScrollToTail={scrollToTail}
              t={t}
            />
          </div>
          {previewImage !== null && (
            <GroupImageLightbox
              image={previewImage}
              closeLabel={t("close")}
              loadingLabel={t("markdown.image.loading")}
              failedLabel={t("markdown.image.failed")}
              onClose={closePreviewImage}
              annotatorLabels={annotatorLabels}
              annotate={{
                fileName: previewImage.name,
                onInsert: canInsertAnnotatedImage ? insertAnnotatedImage : undefined,
              }}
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
      <SelectionActions
        key={room.roomId}
        labels={selectionLabels}
        onAdd={handleAddSelection}
        container={innerRef}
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
