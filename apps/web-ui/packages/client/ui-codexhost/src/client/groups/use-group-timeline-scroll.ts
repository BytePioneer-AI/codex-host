/**
 * `@tanstack/react-virtual` scroll controller for the Group Chat timeline.
 *
 * Mirrors the single-session Chat architecture using shared primitives from
 * `@deepseek-ai/dsh-client-ui-primitives`:
 * - Following mode: `follow-policy` (`canWriteFollow`) is the sole bottom writer.
 * - Released mode: TanStack Virtual owns row-resize/prepend compensation with
 *   `anchorTo: "end"`, `scrollEndThreshold: -1`, `hasUnseenScrollWrite`, and
 *   upstream iOS `_holdOffset` support.
 * - Out-of-flow 600px `IntersectionObserver` top sentinel autoloads older history
 *   one page at a time (paused while dragging the desktop scrollbar thumb).
 * - Width-scoped `SessionRowSizeCache` + `scrollToIndex` restores room positions
 *   accurately across room switches without letting sender-filter views overwrite
 *   the room's primary scroll position.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import {
  elementScroll,
  measureElement as defaultMeasureElement,
  useVirtualizer,
  type Virtualizer,
} from "@tanstack/react-virtual";
import type { GroupMessage } from "@codexhost/shared-contracts";
import {
  canWriteFollow,
  computePreSubmitDistanceFromBottom,
  createFollowPolicyState,
  estimateMarkdownVisualLines,
  hasUnseenScrollWrite,
  installTopOverscanMeasureSync,
  isEditableScrollTarget,
  isIOSWebKitBrowser,
  measureVirtualRowHeight,
  OLDER_HISTORY_PREFETCH_PX,
  OWN_INPUT_FOLLOW_THRESHOLD_PX,
  ProgrammaticScrollMarks,
  readResizeObserverBoxSize,
  reduceFollowPolicy,
  scrollMetrics,
  SessionRowSizeCache,
  shouldAdjustForRowResize,
  useRetainedKeySequence,
  VIRTUAL_WINDOW_OVERSCAN,
  type FollowMetrics,
  type FollowPolicyAction,
  type FollowPolicyState,
  type ScrollCause,
  type ScrollDirection,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { GroupScrollState, GroupStore } from "./store.ts";

export { OWN_INPUT_FOLLOW_THRESHOLD_PX as GROUP_OWN_MESSAGE_FOLLOW_THRESHOLD_PX };

const READING_PERSIST_IDLE_MS = 500;
const TOUCH_UPWARD_RELEASE_DELTA_PX = 4;
const ROW_GAP_PX = 20;
const PADDING_START_DESKTOP_PX = 20;
const PADDING_END_DESKTOP_PX = 24;
const PADDING_START_MOBILE_PX = 14;
const PADDING_END_MOBILE_PX = 18;
const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);
const UPWARD_KEYS = new Set(["ArrowUp", "PageUp", "Home"]);

export const groupRowSizeCache = new SessionRowSizeCache();

/** O(1) content-aware row height estimate to minimize first-paint drift before DOM measure. */
export function estimateGroupMessageSize(msg: GroupMessage): number {
  if (msg.senderType === "system") {
    return 36;
  }
  if (msg.interactionAnswer !== undefined) {
    const itemCount = msg.interactionAnswer.items.length;
    let height = 74 + itemCount * 52;
    if (msg.replyToSeq !== undefined) height += 34;
    if (msg.visibleToMemberIds && msg.visibleToMemberIds.length > 0) height += 22;
    return Math.max(88, Math.min(height, 1_600)) + ROW_GAP_PX;
  }
  const isUser = msg.senderType === "user";
  const charsPerLine = isUser ? 48 : 68;
  const lines = estimateMarkdownVisualLines(msg.content, charsPerLine);
  let height = (isUser ? 44 : 64) + lines * 22;
  if (msg.replyToSeq !== undefined) height += 34;
  if (msg.visibleToMemberIds && msg.visibleToMemberIds.length > 0) height += 22;
  const attachmentCount = msg.attachments?.length ?? 0;
  if (attachmentCount > 0) {
    const hasImages = msg.attachments!.some((item) => item.kind === "image");
    height += hasImages ? 220 : Math.min(attachmentCount, 3) * 44;
  }
  return Math.max(48, Math.min(height, 1_600)) + ROW_GAP_PX;
}

interface SavedAnchorPosition {
  readonly anchorKey: string;
  readonly anchorSeq: number;
  readonly offsetInRow: number;
}

export interface GroupTimelineScrollInput {
  readonly roomId: string;
  readonly viewKey: string;
  readonly isFilterActive: boolean;
  readonly messages: readonly GroupMessage[];
  readonly allMessages: readonly GroupMessage[];
  /** Known height of a row that does not render its message, such as a collapsed fold. */
  readonly fixedRowSize?: ((msg: GroupMessage) => number | undefined) | undefined;
  /** Optional representation-scoped row key so collapsed/expanded rows never reuse stale heights. */
  readonly rowKey?: ((msg: GroupMessage) => string) | undefined;
  readonly activeFilterIds: ReadonlySet<string>;
  readonly matchesFilter: (msg: GroupMessage, filter: ReadonlySet<string>) => boolean;
  readonly hasMore: boolean;
  readonly loadingOlder: boolean;
  readonly hasLiveEntries: boolean;
  readonly groupStore: GroupStore;
  readonly onLoadEarlier: () => void | boolean | Promise<void | boolean>;
  readonly onFollowingTailChange?: ((followingTail: boolean) => void) | undefined;
}

export interface GroupTimelineScrollController {
  readonly virtualizer: Virtualizer<HTMLDivElement, HTMLDivElement>;
  readonly scrollRef: RefObject<HTMLDivElement | null>;
  readonly innerRef: RefObject<HTMLDivElement | null>;
  readonly olderSentinelRef: (node: HTMLDivElement | null) => void;
  readonly initialized: boolean;
  readonly followingTail: boolean;
  readonly showReturnButton: boolean;
  readonly loadEarlier: () => void;
  readonly returnToBottom: () => void;
  readonly notifyTailGrowth: () => void;
  readonly revealMessageBySeq: (seq: number, align?: "start" | "center") => boolean;
  readonly scrollToNavigationTop: (targetTop: number) => void;
}

function resolveSavedRestoreTarget(
  messages: readonly GroupMessage[],
  saved: GroupScrollState | undefined,
): { readonly index: number; readonly offsetInRow: number } | null {
  if (saved === undefined || saved.followingTail) return null;
  if (saved.anchorKey !== undefined) {
    const idx = messages.findIndex((msg) => msg.messageId === saved.anchorKey);
    if (idx >= 0) {
      return { index: idx, offsetInRow: Math.max(0, saved.offsetInRow ?? 0) };
    }
  }
  if (saved.anchorSeq !== undefined && saved.anchorSeq > 0) {
    const idx = messages.findIndex((msg) => msg.seq === saved.anchorSeq);
    if (idx >= 0) {
      const fallbackOffset =
        saved.offsetInRow !== undefined
          ? Math.max(0, saved.offsetInRow)
          : Math.max(0, -(saved.anchorOffsetTop ?? 0));
      return { index: idx, offsetInRow: fallbackOffset };
    }
  }
  return null;
}

export function useGroupTimelineScroll(
  input: GroupTimelineScrollInput,
): GroupTimelineScrollController {
  const {
    roomId,
    viewKey,
    isFilterActive,
    messages,
    allMessages,
    rowKey,
    activeFilterIds,
    matchesFilter,
    hasMore,
    loadingOlder,
    hasLiveEntries,
    groupStore,
    onLoadEarlier,
    onFollowingTailChange,
  } = input;

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const innerRef = useRef<HTMLDivElement | null>(null);
  const [olderSentinel, setOlderSentinel] = useState<HTMLDivElement | null>(null);
  const [scrollbarDragging, setScrollbarDragging] = useState(false);
  const [restorePaddingStart, setRestorePaddingStart] = useState<number | null>(null);
  const [viewportHeight, setViewportHeight] = useState(0);
  const [compactPadding, setCompactPadding] = useState(false);
  const [tailGrowthTick, setTailGrowthTick] = useState(0);
  const [olderRetryTick, setOlderRetryTick] = useState(0);

  const initialSaved = isFilterActive ? undefined : groupStore.getScrollState(roomId);
  const policyRef = useRef<FollowPolicyState>(
    createFollowPolicyState({
      initialMode:
        initialSaved !== undefined && !initialSaved.followingTail ? "released" : "following",
    }),
  );

  const [uiState, setUiState] = useState<{
    readonly initialized: boolean;
    readonly followingTail: boolean;
    readonly showReturnButton: boolean;
    readonly followGeneration: number;
  }>(() => ({
    initialized: false,
    followingTail: policyRef.current.mode === "following",
    showReturnButton: policyRef.current.showReturnButton,
    followGeneration: 0,
  }));

  const initializedRef = useRef(false);
  const messagesRef = useRef(messages);
  const inputRef = useRef(input);
  const marksRef = useRef(new ProgrammaticScrollMarks());
  const activeWriteCauseRef = useRef<Exclude<ScrollCause, "reader"> | null>(null);
  const virtualizerNavActiveRef = useRef(false);
  const navigationSupersededRef = useRef(false);
  const lastObservedTopRef = useRef<number | null>(null);
  const baselineMetricsRef = useRef<FollowMetrics | null>(null);
  const requestedOlderFirstSeqRef = useRef<number | null | undefined>(undefined);
  const failedOlderFirstSeqRef = useRef<number | null | undefined>(undefined);
  const lastAllLatestSeqRef = useRef<number>(allMessages.at(-1)?.seq ?? 0);
  const persistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const captureRafRef = useRef<number | null>(null);
  const layoutMetricsRafRef = useRef<number | null>(null);
  const justInitializedInCommitRef = useRef(false);
  const deferredMeasureKeysRef = useRef<Set<string | number | bigint>>(new Set());
  const cachedReadingRef = useRef<{
    readonly viewKey: string;
    readonly position: SavedAnchorPosition | null;
    readonly scrollTop: number;
  } | null>(null);
  const widthResizeAnchorRef = useRef<SavedAnchorPosition | null>(null);
  const widthResizeRafRef = useRef<number | null>(null);
  const widthResizeSettleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastColumnWidthRef = useRef<number | null>(null);
  const reportedFollowingTailRef = useRef<boolean | null>(null);
  const virtualizerRef = useRef<Virtualizer<HTMLDivElement, HTMLDivElement> | null>(null);
  const baseMeasureElementRef = useRef<((node: HTMLDivElement | null) => void) | null>(null);
  const syncMeasuringTopOverscanRef = useRef(false);

  const onFollowingTailChangeRef = useRef(onFollowingTailChange);
  onFollowingTailChangeRef.current = onFollowingTailChange;

  const notifyFollowingTail = useCallback((following: boolean, force = false): void => {
    const el = scrollRef.current;
    if (el !== null && el.hasAttribute("data-group-following-tail") !== following) {
      el.toggleAttribute("data-group-following-tail", following);
    }
    if (!inputRef.current.isFilterActive) {
      inputRef.current.groupStore.setFollowingTail(inputRef.current.roomId, following);
    }
    if (!force && reportedFollowingTailRef.current === following) return;
    reportedFollowingTailRef.current = following;
    onFollowingTailChangeRef.current?.(following);
  }, []);

  // Detect in-place room or sender-filter view swap BEFORE overwriting refs so the outgoing
  // room's reading position and measured row heights are persisted before incoming state takes over.
  const prevViewRef = useRef<{
    readonly roomId: string;
    readonly viewKey: string;
    readonly isFilterActive: boolean;
  }>({ roomId, viewKey, isFilterActive });

  const swappingView = prevViewRef.current.viewKey !== viewKey;
  if (swappingView) {
    const outgoing = prevViewRef.current;
    if (initializedRef.current) {
      const el = scrollRef.current;
      const v = virtualizerRef.current;
      const prevMessages = messagesRef.current;
      if (!outgoing.isFilterActive) {
        if (policyRef.current.mode === "following") {
          const floor = el === null ? 0 : Math.max(0, el.scrollHeight - el.clientHeight);
          inputRef.current.groupStore.saveScrollState(outgoing.roomId, {
            scrollTop: floor,
            followingTail: true,
          });
        } else {
          let outgoingPos: SavedAnchorPosition | null = null;
          let outgoingTop = el?.scrollTop ?? 0;
          if (el !== null && v !== null && prevMessages.length > 0) {
            const offset = v.scrollOffset ?? el.scrollTop;
            outgoingTop = offset;
            const item = v.getVirtualItemForOffset(offset);
            const msg = item === undefined ? undefined : prevMessages[item.index];
            if (item !== undefined && msg !== undefined) {
              outgoingPos = {
                anchorKey: msg.messageId,
                anchorSeq: msg.seq,
                offsetInRow: Math.max(0, offset - item.start),
              };
            }
          }
          if (outgoingPos === null) {
            const cached = cachedReadingRef.current;
            if (cached !== null && cached.viewKey === outgoing.viewKey) {
              outgoingPos = cached.position;
              outgoingTop = cached.scrollTop;
            }
          }
          inputRef.current.groupStore.saveScrollState(outgoing.roomId, {
            scrollTop: outgoingTop,
            followingTail: false,
            ...(outgoingPos === null
              ? {}
              : {
                  anchorKey: outgoingPos.anchorKey,
                  anchorSeq: outgoingPos.anchorSeq,
                  offsetInRow: outgoingPos.offsetInRow,
                  anchorOffsetTop: -outgoingPos.offsetInRow,
                }),
          });
        }
      }
      const colWidth =
        lastColumnWidthRef.current ??
        Math.round((innerRef.current ?? el)?.getBoundingClientRect().width ?? 0);
      if (v !== null && colWidth > 0) {
        groupRowSizeCache.capture(
          outgoing.viewKey,
          colWidth,
          v.itemSizeCache,
          deferredMeasureKeysRef.current,
        );
      }
      deferredMeasureKeysRef.current.clear();
      if (v !== null) {
        const seedWidth = lastColumnWidthRef.current;
        if (
          seedWidth === null ||
          !groupRowSizeCache.seed(viewKey, seedWidth, v.itemSizeCache, `${viewKey}:`)
        ) {
          v.itemSizeCache.clear();
        }
      }
    }
    if (layoutMetricsRafRef.current !== null) {
      cancelAnimationFrame(layoutMetricsRafRef.current);
      layoutMetricsRafRef.current = null;
    }
    justInitializedInCommitRef.current = false;
    prevViewRef.current = { roomId, viewKey, isFilterActive };
    initializedRef.current = false;
    virtualizerNavActiveRef.current = false;
    navigationSupersededRef.current = false;
    requestedOlderFirstSeqRef.current = undefined;
    failedOlderFirstSeqRef.current = undefined;
    lastAllLatestSeqRef.current = allMessages.at(-1)?.seq ?? 0;
    lastObservedTopRef.current = null;
    baselineMetricsRef.current = null;
    cachedReadingRef.current = null;
    reportedFollowingTailRef.current = null;
    marksRef.current.clear();
    const nextSaved = isFilterActive ? undefined : groupStore.getScrollState(roomId);
    policyRef.current = createFollowPolicyState({
      initialMode: nextSaved !== undefined && !nextSaved.followingTail ? "released" : "following",
    });
  }

  messagesRef.current = messages;
  inputRef.current = input;

  const allFirstSeq = allMessages[0]?.seq ?? null;

  const publishUiState = useCallback((overrides?: { readonly initialized?: boolean }) => {
    const policy = policyRef.current;
    const nextInitialized = overrides?.initialized ?? initializedRef.current;
    setUiState((prev) => {
      const followingTail = policy.mode === "following";
      const showReturnButton = policy.showReturnButton;
      const followGeneration = policy.generation;
      if (
        prev.initialized === nextInitialized &&
        prev.followingTail === followingTail &&
        prev.showReturnButton === showReturnButton &&
        prev.followGeneration === followGeneration
      ) {
        return prev;
      }
      return {
        initialized: nextInitialized,
        followingTail,
        showReturnButton,
        followGeneration,
      };
    });
  }, []);

  const dispatchPolicy = useCallback(
    (
      action: FollowPolicyAction,
      overrides?: { readonly initialized?: boolean; readonly forceNotify?: boolean },
    ): FollowPolicyState => {
      const prev = policyRef.current;
      const next = reduceFollowPolicy(prev, action);
      policyRef.current = next;
      if (next.mode === "released" && prev.mode === "following") {
        marksRef.current.clearFollowMarks();
      }
      notifyFollowingTail(next.mode === "following", overrides?.forceNotify === true);
      publishUiState(overrides);
      return next;
    },
    [notifyFollowingTail, publishUiState],
  );

  const rawRowKeys = useMemo(
    () => messages.map((msg) => rowKey?.(msg) ?? msg.messageId),
    [messages, rowKey],
  );
  const stableRowKeys = useRetainedKeySequence(rawRowKeys);

  const getScrollElement = useCallback(() => scrollRef.current, []);
  const getItemKey = useCallback(
    (index: number) => {
      const key = stableRowKeys[index];
      return key === undefined ? `${viewKey}:${index}` : `${viewKey}:${key}`;
    },
    [viewKey, stableRowKeys],
  );
  const estimateSize = useCallback((index: number) => {
    const msg = messagesRef.current[index];
    if (msg === undefined) return 88;
    const key = inputRef.current.rowKey?.(msg) ?? msg.messageId;
    return (
      inputRef.current.fixedRowSize?.(msg) ??
      groupRowSizeCache.getSize(inputRef.current.viewKey, key, lastColumnWidthRef.current) ??
      estimateGroupMessageSize(msg)
    );
  }, []);

  const markedElementScroll = useCallback(
    (
      offset: number,
      options: { adjustments?: number; behavior?: "auto" | "smooth" | "instant" },
      instance: Virtualizer<HTMLDivElement, HTMLDivElement>,
    ): void => {
      if (
        navigationSupersededRef.current &&
        options.adjustments === undefined &&
        options.behavior !== undefined
      ) {
        return;
      }
      const target = Math.max(0, offset + (options.adjustments ?? 0));
      const cause: Exclude<ScrollCause, "reader"> =
        options.adjustments !== undefined || options.behavior === undefined
          ? "reflow"
          : (activeWriteCauseRef.current ?? "navigate");
      marksRef.current.record(target, cause, policyRef.current.generation);
      elementScroll(offset, options, instance);
      const landedTop = instance.scrollElement?.scrollTop ?? target;
      if (Math.abs(landedTop - target) > 0.5) {
        marksRef.current.record(landedTop, cause, policyRef.current.generation);
      }
      lastObservedTopRef.current = landedTop;
    },
    [],
  );

  const paddingStart = compactPadding ? PADDING_START_MOBILE_PX : PADDING_START_DESKTOP_PX;
  const paddingEnd = hasLiveEntries
    ? 0
    : compactPadding
      ? 0
      : Math.max(0, PADDING_END_DESKTOP_PX - ROW_GAP_PX);

  const measureRowElement = useCallback(
    (
      element: HTMLDivElement,
      entry: ResizeObserverEntry | undefined,
      instance: Virtualizer<HTMLDivElement, HTMLDivElement>,
    ): number =>
      measureVirtualRowHeight(
        element,
        entry,
        instance,
        deferredMeasureKeysRef.current,
        () => defaultMeasureElement(element, entry, instance),
        { syncTopOverscan: policyRef.current.mode === "released" },
      ),
    [],
  );

  const virtualizer = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    count: messages.length,
    getScrollElement,
    getItemKey,
    estimateSize,
    measureElement: measureRowElement,
    lanes: 1,
    gap: 0,
    overscan: VIRTUAL_WINDOW_OVERSCAN,
    paddingStart,
    paddingEnd,
    scrollPaddingStart: restorePaddingStart ?? paddingStart,
    scrollPaddingEnd: compactPadding ? PADDING_END_MOBILE_PX : PADDING_END_DESKTOP_PX,
    anchorTo: swappingView ? "start" : "end",
    followOnAppend: false,
    scrollEndThreshold: -1,
    scrollToFn: markedElementScroll,
    useCachedMeasurements: false,
    useAnimationFrameWithResizeObserver: false,
    useScrollendEvent: false,
    directDomUpdates: false,
  });

  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) => {
    const offset = instance.scrollOffset ?? 0;
    if (
      !shouldAdjustForRowResize(policyRef.current, item, offset, {
        isFirstMeasure: !instance.itemSizeCache.has(item.key),
        scrollDirection: instance.scrollDirection,
      })
    ) {
      return false;
    }
    const el = scrollRef.current;
    const iosHoldingGesture =
      isIOSWebKitBrowser() &&
      (instance.isScrolling || syncMeasuringTopOverscanRef.current || policyRef.current.inputHeld);
    if (!iosHoldingGesture) {
      const elementMax = el === null ? 0 : Math.max(0, el.scrollHeight - el.clientHeight);
      const holdOffset = el === null ? 0 : instance.getMaxScrollOffset() - elementMax;
      if (hasUnseenScrollWrite(offset - holdOffset, el)) {
        return false;
      }
    }
    return true;
  };

  installTopOverscanMeasureSync(
    virtualizer,
    baseMeasureElementRef,
    syncMeasuringTopOverscanRef,
    () => policyRef.current.mode === "released",
  );

  virtualizerRef.current = virtualizer;

  const cancelLayoutMetricsSync = useCallback((): void => {
    if (layoutMetricsRafRef.current !== null) {
      cancelAnimationFrame(layoutMetricsRafRef.current);
      layoutMetricsRafRef.current = null;
    }
  }, []);

  const scheduleLayoutMetricsSync = useCallback((): void => {
    const sync = (): void => {
      layoutMetricsRafRef.current = null;
      const el = scrollRef.current;
      if (el === null || !initializedRef.current || canWriteFollow(policyRef.current)) return;
      const metrics = scrollMetrics(el);
      baselineMetricsRef.current = metrics;
      dispatchPolicy({ type: "layout-metrics", metrics });
    };
    if (typeof requestAnimationFrame !== "function") {
      sync();
      return;
    }
    if (layoutMetricsRafRef.current !== null) return;
    layoutMetricsRafRef.current = requestAnimationFrame(sync);
  }, [dispatchPolicy]);

  const writeScrollTop = useCallback(
    (target: number, cause: Exclude<ScrollCause, "reader">): FollowMetrics | null => {
      cancelLayoutMetricsSync();
      const el = scrollRef.current;
      if (el === null) return null;
      const metrics = scrollMetrics(el);
      const clamped = Math.max(0, Math.min(metrics.floor, target));
      marksRef.current.record(clamped, cause, policyRef.current.generation);
      if (Math.abs(el.scrollTop - clamped) > 0.01) {
        el.scrollTop = clamped;
      }
      lastObservedTopRef.current = clamped;
      const landed: FollowMetrics = { ...metrics, top: clamped };
      baselineMetricsRef.current = landed;
      return landed;
    },
    [cancelLayoutMetricsSync],
  );

  /**
   * Sync TanStack Virtual's internal `scrollOffset` / `_holdOffset` via `scrollToEnd`,
   * then align to the real DOM floor so live streaming cards rendered below virtualized
   * history rows (`GroupLiveStack`) stay pinned cleanly at the bottom.
   */
  const scrollToEndFollow = useCallback(
    (direct = false): FollowMetrics | null => {
      cancelLayoutMetricsSync();
      const el = scrollRef.current;
      if (el === null) return null;
      const v = virtualizerRef.current;
      const floor = Math.max(0, el.scrollHeight - el.clientHeight);
      const needsCommand =
        !direct ||
        Math.abs(floor - (v?.scrollOffset ?? el.scrollTop)) > Math.max(el.clientHeight * 0.5, 400);
      if (
        needsCommand &&
        v !== null &&
        v.scrollElement !== null &&
        messagesRef.current.length > 0
      ) {
        virtualizerNavActiveRef.current = true;
        navigationSupersededRef.current = false;
        activeWriteCauseRef.current = "follow";
        v.scrollToEnd({ behavior: "auto" });
        activeWriteCauseRef.current = null;
      } else {
        v?.cancelScroll();
      }
      const latestFloor = Math.max(0, el.scrollHeight - el.clientHeight);
      if (Math.abs(el.scrollTop - latestFloor) > 0.5) {
        return writeScrollTop(latestFloor, "follow");
      }
      const landed = scrollMetrics(el);
      lastObservedTopRef.current = landed.top;
      baselineMetricsRef.current = landed;
      return landed;
    },
    [cancelLayoutMetricsSync, writeScrollTop],
  );

  const notifyTailGrowth = useCallback((): void => {
    if (!canWriteFollow(policyRef.current)) return;
    const el = scrollRef.current;
    if (el !== null && initializedRef.current) {
      const floor = Math.max(0, el.scrollHeight - el.clientHeight);
      if (Math.abs(floor - el.scrollTop) > 0.5) {
        const landed = scrollToEndFollow(true);
        if (landed !== null) {
          dispatchPolicy({ type: "layout-metrics", metrics: landed });
        }
        return;
      }
    }
    setTailGrowthTick((n) => n + 1);
  }, [dispatchPolicy, scrollToEndFollow]);

  const clearOlderFailureForRetry = useCallback((): void => {
    if (failedOlderFirstSeqRef.current === undefined) return;
    failedOlderFirstSeqRef.current = undefined;
    setOlderRetryTick((n) => n + 1);
  }, []);

  const captureReadingPosition = useCallback((): {
    readonly position: SavedAnchorPosition;
    readonly scrollTop: number;
  } | null => {
    const el = scrollRef.current;
    const v = virtualizerRef.current;
    const currentMessages = messagesRef.current;
    if (el === null || v === null || currentMessages.length === 0) return null;
    const offset = v.scrollOffset ?? el.scrollTop;
    const item = v.getVirtualItemForOffset(offset);
    if (item === undefined) return null;
    const msg = currentMessages[item.index];
    if (msg === undefined) return null;
    return {
      position: {
        anchorKey: msg.messageId,
        anchorSeq: msg.seq,
        offsetInRow: Math.max(0, offset - item.start),
      },
      scrollTop: offset,
    };
  }, []);

  const persistReadingPosition = useCallback((): void => {
    if (persistTimerRef.current !== null) {
      clearTimeout(persistTimerRef.current);
      persistTimerRef.current = null;
    }
    if (!initializedRef.current) return;
    const current = inputRef.current;
    const el = scrollRef.current;
    if (policyRef.current.mode === "following") {
      const floor = el === null ? 0 : Math.max(0, el.scrollHeight - el.clientHeight);
      cachedReadingRef.current = { viewKey: current.viewKey, position: null, scrollTop: floor };
      if (!current.isFilterActive) {
        current.groupStore.saveScrollState(current.roomId, {
          scrollTop: floor,
          followingTail: true,
        });
      }
      return;
    }
    const captured = captureReadingPosition();
    if (captured !== null) {
      cachedReadingRef.current = {
        viewKey: current.viewKey,
        position: captured.position,
        scrollTop: captured.scrollTop,
      };
      if (!current.isFilterActive) {
        current.groupStore.saveScrollState(current.roomId, {
          scrollTop: captured.scrollTop,
          followingTail: false,
          anchorKey: captured.position.anchorKey,
          anchorSeq: captured.position.anchorSeq,
          offsetInRow: captured.position.offsetInRow,
          anchorOffsetTop: -captured.position.offsetInRow,
        });
      }
    }
  }, [captureReadingPosition]);

  const scheduleCaptureReadingPosition = useCallback((): void => {
    if (captureRafRef.current !== null) return;
    const run = (): void => {
      captureRafRef.current = null;
      if (!initializedRef.current) return;
      const current = inputRef.current;
      if (policyRef.current.mode === "following") {
        const el = scrollRef.current;
        const floor = el === null ? 0 : Math.max(0, el.scrollHeight - el.clientHeight);
        cachedReadingRef.current = { viewKey: current.viewKey, position: null, scrollTop: floor };
        return;
      }
      const captured = captureReadingPosition();
      if (captured !== null) {
        cachedReadingRef.current = {
          viewKey: current.viewKey,
          position: captured.position,
          scrollTop: captured.scrollTop,
        };
      }
    };
    if (typeof requestAnimationFrame !== "function") {
      run();
      return;
    }
    captureRafRef.current = requestAnimationFrame(run);
  }, [captureReadingPosition]);

  const schedulePersistReadingPosition = useCallback((): void => {
    if (persistTimerRef.current !== null) clearTimeout(persistTimerRef.current);
    persistTimerRef.current = setTimeout(() => {
      persistTimerRef.current = null;
      persistReadingPosition();
    }, READING_PERSIST_IDLE_MS);
  }, [persistReadingPosition]);

  const cancelWidthResizeRecovery = useCallback((): void => {
    widthResizeAnchorRef.current = null;
    if (widthResizeRafRef.current !== null) {
      cancelAnimationFrame(widthResizeRafRef.current);
      widthResizeRafRef.current = null;
    }
    if (widthResizeSettleTimerRef.current !== null) {
      clearTimeout(widthResizeSettleTimerRef.current);
      widthResizeSettleTimerRef.current = null;
    }
  }, []);

  const cancelPendingNavigation = useCallback((): void => {
    if (virtualizerNavActiveRef.current) {
      navigationSupersededRef.current = true;
      virtualizerNavActiveRef.current = false;
    }
    virtualizerRef.current?.cancelScroll();
    setRestorePaddingStart((prev) => (prev === null ? prev : null));
    if (policyRef.current.navigationOwnsPosition) {
      dispatchPolicy({ type: "set-navigation-owns", owns: false });
    }
  }, [dispatchPolicy]);

  const loadEarlier = useCallback((): void => {
    const current = inputRef.current;
    if (!current.hasMore || current.loadingOlder) return;
    const requestViewKey = current.viewKey;
    const requestHeadSeq = current.allMessages[0]?.seq ?? null;
    requestedOlderFirstSeqRef.current = requestHeadSeq;
    failedOlderFirstSeqRef.current = undefined;
    cancelPendingNavigation();
    const el = scrollRef.current;
    const metrics = el === null ? undefined : scrollMetrics(el);
    dispatchPolicy({ type: "pause", metrics });
    const markFailedIfUnchanged = (): void => {
      if (
        prevViewRef.current.viewKey === requestViewKey &&
        requestedOlderFirstSeqRef.current === requestHeadSeq
      ) {
        requestedOlderFirstSeqRef.current = undefined;
        failedOlderFirstSeqRef.current = requestHeadSeq;
      }
    };
    try {
      const result = current.onLoadEarlier();
      if (result === false) {
        markFailedIfUnchanged();
      } else if (
        result !== null &&
        typeof result === "object" &&
        "then" in result &&
        typeof result.then === "function"
      ) {
        void Promise.resolve(result).then(
          (ok) => {
            if (ok === false) markFailedIfUnchanged();
          },
          () => {
            markFailedIfUnchanged();
          },
        );
      }
    } catch {
      markFailedIfUnchanged();
    }
  }, [cancelPendingNavigation, dispatchPolicy]);

  const maybeAutoLoadEarlier = useCallback((): void => {
    const current = inputRef.current;
    const headSeq = current.allMessages[0]?.seq ?? null;
    if (
      !initializedRef.current ||
      !current.hasMore ||
      current.loadingOlder ||
      messagesRef.current.length === 0 ||
      requestedOlderFirstSeqRef.current === headSeq
    ) {
      return;
    }
    const el = scrollRef.current;
    if (el === null) return;
    const shortContent = el.scrollHeight <= el.clientHeight + 4;
    if (!shortContent && typeof IntersectionObserver !== "undefined") return;
    if (el.scrollTop > OLDER_HISTORY_PREFETCH_PX) return;
    loadEarlier();
  }, [loadEarlier]);

  const triggerReaderRelease = useCallback((): void => {
    cancelPendingNavigation();
    cancelWidthResizeRecovery();
    const el = scrollRef.current;
    const metrics = el === null ? undefined : scrollMetrics(el);
    dispatchPolicy({ type: "reader-release", metrics });
    schedulePersistReadingPosition();
  }, [
    cancelPendingNavigation,
    cancelWidthResizeRecovery,
    dispatchPolicy,
    schedulePersistReadingPosition,
  ]);

  // Observe scrollport height & column width for compact padding and width-change anchor recovery.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const col = innerRef.current;
    if (el === null || typeof ResizeObserver === "undefined") return;

    const colTarget = col ?? el;
    const handleResize = (entries: readonly ResizeObserverEntry[]): void => {
      let nextViewportHeight: number | null = null;
      let nextViewportWidth: number | null = null;
      let nextColWidth: number | null = null;
      let sawViewport = false;
      let sawCol = false;

      for (const entry of entries) {
        if (entry.target === el) {
          sawViewport = true;
        }
        if (entry.target === colTarget) {
          sawCol = true;
          const borderBox = readResizeObserverBoxSize(entry, "border-box");
          if (borderBox !== null) {
            nextColWidth = Math.round(borderBox.inlineSize);
          }
        }
      }

      // Read viewport padding-box geometry (preserving the 768px compact-padding breakpoint)
      // and any missing column width BEFORE updating React state.
      if (sawViewport) {
        nextViewportHeight = Math.round(el.clientHeight);
        nextViewportWidth = Math.round(el.clientWidth);
      }
      if (sawCol && nextColWidth === null) {
        nextColWidth = Math.round(colTarget.getBoundingClientRect().width);
      }

      if (nextViewportHeight !== null) {
        setViewportHeight((prev) => (prev === nextViewportHeight ? prev : nextViewportHeight));
      }
      if (nextViewportWidth !== null) {
        const nextCompact = nextViewportWidth > 0 && nextViewportWidth <= 768;
        setCompactPadding((prev) => (prev === nextCompact ? prev : nextCompact));
      }

      if (nextColWidth === null) return;
      const prevColWidth = lastColumnWidthRef.current;
      lastColumnWidthRef.current = nextColWidth;

      if (prevColWidth === null || Math.abs(nextColWidth - prevColWidth) < 1) {
        return;
      }
      if (!initializedRef.current) return;

      if (policyRef.current.mode === "following") {
        if (widthResizeRafRef.current !== null) cancelAnimationFrame(widthResizeRafRef.current);
        widthResizeRafRef.current = requestAnimationFrame(() => {
          widthResizeRafRef.current = null;
          deferredMeasureKeysRef.current.clear();
          virtualizerRef.current?.measure();
          if (canWriteFollow(policyRef.current)) {
            scrollToEndFollow();
          }
        });
        return;
      }

      if (widthResizeAnchorRef.current === null) {
        widthResizeAnchorRef.current = captureReadingPosition()?.position ?? null;
      }
      const restoreAnchor = (): void => {
        const anchor = widthResizeAnchorRef.current;
        const v = virtualizerRef.current;
        if (anchor === null || v === null || policyRef.current.mode === "following") return;
        deferredMeasureKeysRef.current.clear();
        v.measure();
        const idx = messagesRef.current.findIndex((msg) => msg.messageId === anchor.anchorKey);
        if (idx >= 0) {
          const measurement = v.getMeasurements()[idx];
          if (measurement !== undefined) {
            writeScrollTop(measurement.start + anchor.offsetInRow, "reflow");
          }
        }
      };
      if (widthResizeRafRef.current !== null) cancelAnimationFrame(widthResizeRafRef.current);
      widthResizeRafRef.current = requestAnimationFrame(() => {
        widthResizeRafRef.current = null;
        restoreAnchor();
      });
      if (widthResizeSettleTimerRef.current !== null) {
        clearTimeout(widthResizeSettleTimerRef.current);
      }
      widthResizeSettleTimerRef.current = setTimeout(() => {
        widthResizeSettleTimerRef.current = null;
        restoreAnchor();
        widthResizeAnchorRef.current = null;
        persistReadingPosition();
      }, 140);
    };

    const observer = new ResizeObserver(handleResize);
    observer.observe(el);
    if (col !== null) observer.observe(col);
    return () => {
      observer.disconnect();
      cancelWidthResizeRecovery();
    };
  }, [
    cancelWidthResizeRecovery,
    captureReadingPosition,
    persistReadingPosition,
    scrollToEndFollow,
    writeScrollTop,
  ]);

  // Native input & scroll attribution listeners on `.timelineScroll`.
  useEffect(() => {
    const el = scrollRef.current;
    if (el === null) return;
    let touchStartY: number | null = null;
    let touchLastY: number | null = null;
    let scrollbarHeld = false;

    const releaseScrollbarHold = (): void => {
      if (!scrollbarHeld) return;
      scrollbarHeld = false;
      setScrollbarDragging(false);
      dispatchPolicy({ type: "input-hold-end" });
      window.removeEventListener("pointerup", releaseScrollbarHold, true);
      window.removeEventListener("pointercancel", releaseScrollbarHold, true);
    };

    const onWheel = (event: WheelEvent): void => {
      if (event.ctrlKey || event.deltaY === 0) return;
      cancelPendingNavigation();
      cancelWidthResizeRecovery();
      if (event.deltaY < 0) {
        clearOlderFailureForRetry();
        triggerReaderRelease();
        maybeAutoLoadEarlier();
      }
    };

    const onTouchStart = (event: TouchEvent): void => {
      if (event.touches.length !== 1) return;
      const y = event.touches[0]!.clientY;
      touchStartY = y;
      touchLastY = y;
      cancelPendingNavigation();
      cancelWidthResizeRecovery();
      dispatchPolicy({ type: "input-hold-start" });
    };

    const onTouchMove = (event: TouchEvent): void => {
      if (touchStartY === null || event.touches.length !== 1) return;
      const y = event.touches[0]!.clientY;
      const deltaFromStart = y - touchStartY;
      const deltaStep = touchLastY === null ? 0 : y - touchLastY;
      touchLastY = y;
      if (
        deltaFromStart > TOUCH_UPWARD_RELEASE_DELTA_PX ||
        deltaStep > TOUCH_UPWARD_RELEASE_DELTA_PX
      ) {
        clearOlderFailureForRetry();
        triggerReaderRelease();
        maybeAutoLoadEarlier();
      }
    };

    const onTouchEnd = (): void => {
      if (touchStartY === null) return;
      touchStartY = null;
      touchLastY = null;
      dispatchPolicy({ type: "input-hold-end" });
      notifyTailGrowth();
    };

    const onPointerDown = (event: PointerEvent): void => {
      if (event.pointerType === "touch") return;
      cancelPendingNavigation();
      cancelWidthResizeRecovery();
      if (event.button !== 0) return;
      if (el.clientWidth > 0 && event.clientX >= el.getBoundingClientRect().left + el.clientWidth) {
        scrollbarHeld = true;
        setScrollbarDragging(true);
        dispatchPolicy({ type: "input-hold-start" });
        triggerReaderRelease();
        window.addEventListener("pointerup", releaseScrollbarHold, true);
        window.addEventListener("pointercancel", releaseScrollbarHold, true);
      }
    };

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (!SCROLL_KEYS.has(event.key) || isEditableScrollTarget(event.target)) return;
      cancelPendingNavigation();
      cancelWidthResizeRecovery();
      if (UPWARD_KEYS.has(event.key) || (event.key === " " && event.shiftKey)) {
        clearOlderFailureForRetry();
        triggerReaderRelease();
        maybeAutoLoadEarlier();
      }
    };

    const onScroll = (): void => {
      cancelLayoutMetricsSync();
      const metrics = scrollMetrics(el);
      const prevTop = lastObservedTopRef.current;
      lastObservedTopRef.current = metrics.top;
      baselineMetricsRef.current = metrics;

      const matched = marksRef.current.consume(metrics.top, metrics.floor);
      const cause: ScrollCause = matched ?? "reader";
      let direction: ScrollDirection = "none";
      if (prevTop !== null) {
        if (metrics.top < prevTop - 0.5) direction = "up";
        else if (metrics.top > prevTop + 0.5) direction = "down";
      }

      const nextPolicy = dispatchPolicy({ type: "scroll", cause, metrics, direction });
      if (cause === "reader") {
        if (nextPolicy.mode === "following") {
          if (persistTimerRef.current !== null) {
            clearTimeout(persistTimerRef.current);
            persistTimerRef.current = null;
          }
          cachedReadingRef.current = {
            viewKey: inputRef.current.viewKey,
            position: null,
            scrollTop: metrics.floor,
          };
          if (!inputRef.current.isFilterActive) {
            inputRef.current.groupStore.saveScrollState(inputRef.current.roomId, {
              scrollTop: metrics.floor,
              followingTail: true,
            });
          }
        } else {
          scheduleCaptureReadingPosition();
          schedulePersistReadingPosition();
          if (direction === "up") {
            clearOlderFailureForRetry();
            maybeAutoLoadEarlier();
          }
        }
      } else if (nextPolicy.mode === "following") {
        cachedReadingRef.current = {
          viewKey: inputRef.current.viewKey,
          position: null,
          scrollTop: metrics.floor,
        };
      } else {
        scheduleCaptureReadingPosition();
      }
    };

    el.addEventListener("wheel", onWheel, { passive: true });
    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: true });
    el.addEventListener("touchend", onTouchEnd, { passive: true });
    el.addEventListener("touchcancel", onTouchEnd, { passive: true });
    el.addEventListener("pointerdown", onPointerDown, { passive: true });
    el.addEventListener("keydown", onKeyDown, { passive: true });
    el.addEventListener("scroll", onScroll, { passive: true });

    return () => {
      releaseScrollbarHold();
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", onTouchEnd);
      el.removeEventListener("touchcancel", onTouchEnd);
      el.removeEventListener("pointerdown", onPointerDown);
      el.removeEventListener("keydown", onKeyDown);
      el.removeEventListener("scroll", onScroll);
    };
  }, [
    cancelLayoutMetricsSync,
    cancelPendingNavigation,
    cancelWidthResizeRecovery,
    clearOlderFailureForRetry,
    dispatchPolicy,
    maybeAutoLoadEarlier,
    notifyTailGrowth,
    scheduleCaptureReadingPosition,
    schedulePersistReadingPosition,
    triggerReaderRelease,
  ]);

  // Flush reading position and measured row heights on unmount.
  useLayoutEffect(() => {
    const outgoingRoomId = roomId;
    const outgoingViewKey = viewKey;
    const outgoingFilterActive = isFilterActive;
    const store = groupStore;
    return () => {
      if (persistTimerRef.current !== null) {
        clearTimeout(persistTimerRef.current);
        persistTimerRef.current = null;
      }
      if (captureRafRef.current !== null) {
        cancelAnimationFrame(captureRafRef.current);
        captureRafRef.current = null;
      }
      if (layoutMetricsRafRef.current !== null) {
        cancelAnimationFrame(layoutMetricsRafRef.current);
        layoutMetricsRafRef.current = null;
      }
      if (prevViewRef.current.viewKey === outgoingViewKey && initializedRef.current) {
        const el = scrollRef.current;
        if (!outgoingFilterActive) {
          if (policyRef.current.mode === "following") {
            const floor = el === null ? 0 : Math.max(0, el.scrollHeight - el.clientHeight);
            store.saveScrollState(outgoingRoomId, { scrollTop: floor, followingTail: true });
          } else {
            const live = captureReadingPosition();
            const cached = cachedReadingRef.current;
            const pos =
              live?.position ??
              (cached !== null && cached.viewKey === outgoingViewKey ? cached.position : null);
            const top =
              live?.scrollTop ??
              (cached !== null && cached.viewKey === outgoingViewKey
                ? cached.scrollTop
                : (el?.scrollTop ?? 0));
            store.saveScrollState(outgoingRoomId, {
              scrollTop: top,
              followingTail: false,
              ...(pos === null
                ? {}
                : {
                    anchorKey: pos.anchorKey,
                    anchorSeq: pos.anchorSeq,
                    offsetInRow: pos.offsetInRow,
                    anchorOffsetTop: -pos.offsetInRow,
                  }),
            });
          }
        }
        const v = virtualizerRef.current;
        const colWidth =
          lastColumnWidthRef.current ??
          Math.round((innerRef.current ?? el)?.getBoundingClientRect().width ?? 0);
        if (v !== null && colWidth > 0) {
          groupRowSizeCache.capture(
            outgoingViewKey,
            colWidth,
            v.itemSizeCache,
            deferredMeasureKeysRef.current,
          );
        }
        deferredMeasureKeysRef.current.clear();
      }
      cancelWidthResizeRecovery();
      marksRef.current.clear();
      if (prevViewRef.current.viewKey === outgoingViewKey) {
        initializedRef.current = false;
      }
    };
  }, [
    roomId,
    viewKey,
    isFilterActive,
    groupStore,
    cancelWidthResizeRecovery,
    captureReadingPosition,
  ]);

  // Out-of-flow 600px IntersectionObserver top sentinel for seamless older-history autoload.
  useEffect(() => {
    const root = scrollRef.current;
    if (
      root === null ||
      olderSentinel === null ||
      typeof IntersectionObserver === "undefined" ||
      !uiState.initialized ||
      uiState.followingTail ||
      !hasMore ||
      loadingOlder ||
      scrollbarDragging ||
      messages.length === 0 ||
      requestedOlderFirstSeqRef.current === allFirstSeq ||
      failedOlderFirstSeqRef.current === allFirstSeq
    ) {
      return;
    }
    let fired = false;
    const observer = new IntersectionObserver(
      (entries) => {
        if (fired) return;
        if (!entries.some((entry) => entry.isIntersecting)) return;
        if (policyRef.current.mode === "following") return;
        fired = true;
        observer.disconnect();
        loadEarlier();
      },
      { root, rootMargin: `${OLDER_HISTORY_PREFETCH_PX}px 0px 0px 0px` },
    );
    observer.observe(olderSentinel);
    return () => {
      observer.disconnect();
    };
  }, [
    olderSentinel,
    uiState.initialized,
    uiState.followingTail,
    hasMore,
    loadingOlder,
    scrollbarDragging,
    messages.length,
    allFirstSeq,
    olderRetryTick,
    viewKey,
    loadEarlier,
  ]);

  // Initial landing + own-message send auto-follow policy.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el === null) return;

    const latestAllSeq = allMessages.at(-1)?.seq ?? 0;

    if (!initializedRef.current) {
      initializedRef.current = true;
      justInitializedInCommitRef.current = true;
      virtualizer.getTotalSize();

      const saved = isFilterActive ? undefined : groupStore.getScrollState(roomId);
      const restoreTarget = resolveSavedRestoreTarget(messages, saved);
      if (restoreTarget === null) {
        setRestorePaddingStart((prev) => (prev === null ? prev : null));
        const landed = scrollToEndFollow();
        cachedReadingRef.current = {
          viewKey,
          position: null,
          scrollTop: landed?.floor ?? 0,
        };
        dispatchPolicy(
          { type: "follow-explicit", metrics: landed ?? undefined },
          { initialized: true, forceNotify: true },
        );
        if (!isFilterActive) {
          groupStore.saveScrollState(roomId, {
            scrollTop: landed?.floor ?? 0,
            followingTail: true,
          });
        }
      } else {
        const restorePad = -restoreTarget.offsetInRow;
        if (virtualizer.options.scrollPaddingStart !== restorePad) {
          virtualizer.setOptions({
            ...virtualizer.options,
            scrollPaddingStart: restorePad,
          });
        }
        setRestorePaddingStart(restorePad);
        virtualizerNavActiveRef.current = true;
        navigationSupersededRef.current = false;
        activeWriteCauseRef.current = "restore";
        virtualizer.scrollToIndex(restoreTarget.index, { align: "start", behavior: "auto" });
        activeWriteCauseRef.current = null;
        const msg = messages[restoreTarget.index]!;
        const metrics = scrollMetrics(el);
        cachedReadingRef.current = {
          viewKey,
          position: {
            anchorKey: msg.messageId,
            anchorSeq: msg.seq,
            offsetInRow: restoreTarget.offsetInRow,
          },
          scrollTop: metrics.top,
        };
        dispatchPolicy(
          { type: "restore-landed", metrics },
          { initialized: true, forceNotify: true },
        );
      }
      lastAllLatestSeqRef.current = latestAllSeq;
      return;
    }

    const prevLatestSeq = lastAllLatestSeqRef.current;
    lastAllLatestSeqRef.current = latestAllSeq;
    if (latestAllSeq > prevLatestSeq) {
      let appendedUserMessage = false;
      for (let i = allMessages.length - 1; i >= 0; i -= 1) {
        const msg = allMessages[i]!;
        if (msg.seq <= prevLatestSeq) break;
        if (msg.senderType === "user" && matchesFilter(msg, activeFilterIds)) {
          appendedUserMessage = true;
          break;
        }
      }
      if (appendedUserMessage) {
        const preSubmitDistance = computePreSubmitDistanceFromBottom(
          baselineMetricsRef.current,
          scrollMetrics(el),
        );
        const shouldFollowOwnInput =
          policyRef.current.mode === "following" ||
          (preSubmitDistance !== null && preSubmitDistance <= OWN_INPUT_FOLLOW_THRESHOLD_PX);
        if (shouldFollowOwnInput) {
          cancelPendingNavigation();
          const landed = scrollToEndFollow();
          dispatchPolicy({ type: "follow-explicit", metrics: landed ?? undefined });
          if (!isFilterActive) {
            groupStore.saveScrollState(roomId, {
              scrollTop: landed?.floor ?? 0,
              followingTail: true,
            });
          }
        }
      }
    }
  }, [
    activeFilterIds,
    allMessages,
    cancelPendingNavigation,
    dispatchPolicy,
    groupStore,
    isFilterActive,
    matchesFilter,
    messages,
    roomId,
    scrollToEndFollow,
    viewKey,
    virtualizer,
  ]);

  // Sole bottom-follow layout reconciliation (handles streaming GroupLiveStack growth,
  // newly appended messages, async image loads, and viewport height changes).
  const totalSize = virtualizer.getTotalSize();
  useLayoutEffect(() => {
    if (justInitializedInCommitRef.current) {
      justInitializedInCommitRef.current = false;
      return;
    }
    const el = scrollRef.current;
    if (el === null || !initializedRef.current) return;
    if (!canWriteFollow(policyRef.current)) {
      scheduleLayoutMetricsSync();
      return;
    }
    const floor = Math.max(0, el.scrollHeight - el.clientHeight);
    if (Math.abs(floor - el.scrollTop) > 0.5) {
      const landed = scrollToEndFollow(true);
      if (landed !== null) {
        dispatchPolicy({ type: "layout-metrics", metrics: landed });
      }
    }
  }, [
    totalSize,
    viewportHeight,
    paddingStart,
    paddingEnd,
    hasLiveEntries,
    messages.length,
    tailGrowthTick,
    uiState.followGeneration,
    dispatchPolicy,
    scheduleLayoutMetricsSync,
    scrollToEndFollow,
  ]);

  // Clear the init-commit marker after every commit so it cannot stick across
  // an empty-view swap whose reconcile deps stayed equal and skip the next follow.
  useLayoutEffect(() => {
    justInitializedInCommitRef.current = false;
  });

  const revealMessageBySeq = useCallback(
    (seq: number, align: "start" | "center" = "center"): boolean => {
      const idx = messagesRef.current.findIndex((msg) => msg.seq === seq);
      if (idx < 0) return false;
      cancelPendingNavigation();
      cancelWidthResizeRecovery();
      const v = virtualizerRef.current;
      const navPad = compactPadding ? PADDING_START_MOBILE_PX : PADDING_START_DESKTOP_PX;
      if (v !== null && v.options.scrollPaddingStart !== navPad) {
        v.setOptions({ ...v.options, scrollPaddingStart: navPad });
      }
      virtualizerNavActiveRef.current = true;
      navigationSupersededRef.current = false;
      dispatchPolicy({ type: "navigate-start" });
      activeWriteCauseRef.current = "navigate";
      v?.scrollToIndex(idx, { align, behavior: "auto" });
      activeWriteCauseRef.current = null;
      const el = scrollRef.current;
      if (el !== null) {
        dispatchPolicy({ type: "navigate-landed", metrics: scrollMetrics(el) });
        persistReadingPosition();
      }
      return true;
    },
    [
      cancelPendingNavigation,
      cancelWidthResizeRecovery,
      compactPadding,
      dispatchPolicy,
      persistReadingPosition,
    ],
  );

  const scrollToNavigationTop = useCallback(
    (targetTop: number): void => {
      cancelPendingNavigation();
      cancelWidthResizeRecovery();
      const landed = writeScrollTop(targetTop, "navigate");
      if (landed !== null) {
        dispatchPolicy({ type: "navigate-landed", metrics: landed });
        persistReadingPosition();
      }
    },
    [
      cancelPendingNavigation,
      cancelWidthResizeRecovery,
      dispatchPolicy,
      persistReadingPosition,
      writeScrollTop,
    ],
  );

  const returnToBottom = useCallback((): void => {
    cancelPendingNavigation();
    cancelWidthResizeRecovery();
    const landed = scrollToEndFollow();
    cachedReadingRef.current = {
      viewKey: inputRef.current.viewKey,
      position: null,
      scrollTop: landed?.floor ?? 0,
    };
    dispatchPolicy({ type: "follow-explicit", metrics: landed ?? undefined });
    if (!inputRef.current.isFilterActive) {
      inputRef.current.groupStore.saveScrollState(inputRef.current.roomId, {
        scrollTop: landed?.floor ?? 0,
        followingTail: true,
      });
    }
  }, [cancelPendingNavigation, cancelWidthResizeRecovery, dispatchPolicy, scrollToEndFollow]);

  return {
    virtualizer,
    scrollRef,
    innerRef,
    olderSentinelRef: setOlderSentinel,
    initialized: uiState.initialized,
    followingTail: uiState.followingTail,
    showReturnButton: uiState.showReturnButton,
    loadEarlier,
    returnToBottom,
    notifyTailGrowth,
    revealMessageBySeq,
    scrollToNavigationTop,
  };
}
