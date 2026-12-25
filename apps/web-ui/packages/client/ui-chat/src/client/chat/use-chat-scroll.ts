/**
 * `@tanstack/react-virtual` scroll controller for the primary Chat transcript.
 *
 * Ownership boundaries:
 * - Following mode: `follow-policy` (`canWriteFollow`) is the sole bottom writer via `useLayoutEffect`.
 * - Released mode: TanStack anchors rows across resizes and prepends. On width changes
 *   the live reading anchor corrects residual drift inside the rewrapped row.
 * - Native `overflow-anchor: none; scroll-behavior: auto` is enforced unconditionally.
 * - All programmatic writes pass through `markedElementScroll` / `writeScrollTop` using
 *   bounded target matching (`ProgrammaticScrollMarks`, never time-window suppression).
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import {
  defaultRangeExtractor,
  elementScroll,
  measureElement as defaultMeasureElement,
  useVirtualizer,
  type Range,
  type Virtualizer,
} from "@tanstack/react-virtual";
import {
  useConversationScrollHost,
  type DraftResponseAnnotation,
} from "@deepseek-ai/dsh-client-ui-conversation/client";
import {
  measureVirtualRowHeight,
  readResizeObserverBoxSize,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { SessionSeq } from "@deepseek-ai/dsh-session/types";
import type { ChatScrollPosition, ChatViewSlotProps } from "../contract/slots.ts";
import type { ChatSnapshot } from "../contract/snapshot.ts";
import {
  canWriteFollow,
  computePreSubmitDistanceFromBottom,
  createFollowPolicyState,
  hasUnseenScrollWrite,
  OWN_INPUT_FOLLOW_THRESHOLD_PX,
  ProgrammaticScrollMarks,
  reduceFollowPolicy,
  shouldAdjustForRowResize,
  type FollowMetrics,
  type FollowPolicyAction,
  type FollowPolicyState,
  type ScrollCause,
  type ScrollDirection,
} from "./follow-policy.ts";
import { locateResponseAnnotation } from "./response-selection.ts";
import { captureReadingAnchor, readingAnchorDelta, type ReadingAnchor } from "./reading-anchor.ts";
import {
  normalizedScrollMetrics,
  registerReflowScrollWriter,
  scrollMetrics,
} from "./scroll-metrics.ts";
import { isEditableTarget, listenForCommandOpen } from "./scroll-input.ts";
import { sessionRowSizeCache } from "./session-row-sizes.ts";
import type { TurnRailItem } from "./turn-rail-items.ts";
import { estimateChatRowSize, type ChatRowLayout, type ChatVirtualRow } from "./virtual-rows.ts";
import { WideTableRegistry } from "./wide-table-registry.ts";

export { computePreSubmitDistanceFromBottom, OWN_INPUT_FOLLOW_THRESHOLD_PX };

const READING_PERSIST_IDLE_MS = 500;
/** Breathing room between the last transcript row and the floating composer top edge. */
const CHAT_BOTTOM_CLEARANCE_PX = 40;
/** IntersectionObserver rootMargin above top for prefetching older history. */
const OLDER_HISTORY_PREFETCH_PX = 600;
/** Keep virtual overscan tight to avoid burst measurements. */
const VIRTUAL_WINDOW_OVERSCAN = 6;
const TOUCH_UPWARD_RELEASE_DELTA_PX = 4;
const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);
const UPWARD_KEYS = new Set(["ArrowUp", "PageUp", "Home"]);

function readRowLayout(width?: number): ChatRowLayout {
  if (typeof window === "undefined") return { width: 748, fontSize: 14, coarsePointer: false };
  const size = document.body.style.getPropertyValue("--dsh-content-font-size");
  return {
    // Before the column mounts, allow for the scrollport and composer side padding.
    width: width ?? Math.min(748, Math.max(1, window.innerWidth - 64)),
    fontSize: Number.parseFloat(size) || 14,
    coarsePointer: window.matchMedia?.("(pointer: coarse)").matches ?? false,
  };
}

function innerScrollerCanConsumeVertical(
  target: EventTarget | null,
  stopAt: HTMLElement,
  direction: "up" | "down",
): boolean {
  if (!(target instanceof Element)) return false;
  let node: Element | null = target;
  while (node !== null && node !== stopAt) {
    if (node instanceof HTMLElement && typeof getComputedStyle === "function") {
      const overflowY = getComputedStyle(node).overflowY;
      if (overflowY === "auto" || overflowY === "scroll") {
        const metrics = normalizedScrollMetrics(node);
        if (metrics.floor > 0.5) {
          if (
            direction === "up" ? metrics.distanceFromTop > 0.5 : metrics.distanceFromBottom > 0.5
          ) {
            return true;
          }
        }
      }
    }
    node = node.parentElement;
  }
  return false;
}

function isSameKeySequence(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * TanStack Virtual rebuilds all row geometry whenever
 * `getItemKey` changes identity. Keep the exact same key array reference whenever
 * the ordered key sequence has not changed. Settled column resizes deliberately
 * invalidate the getter once to rebuild the estimates for the new width.
 */
function useRetainedKeySequence(itemKeys: readonly string[]): readonly string[] {
  const retainedRef = useRef<readonly string[]>(itemKeys);
  if (!isSameKeySequence(retainedRef.current, itemKeys)) {
    retainedRef.current = itemKeys;
  }
  return retainedRef.current;
}

const EMPTY_HOST_GEOMETRY = {
  composerHeight: 0,
  viewportHeight: 0,
  headerInset: 0,
};
const NOOP_SUBSCRIBE = (): (() => void) => () => {};

interface PendingTurnJump {
  readonly turn: number;
  readonly seq: SessionSeq;
  settled: boolean;
  repageHead: SessionSeq | null;
}

export interface ChatScrollInput {
  readonly sessionId: string;
  readonly rows: readonly ChatVirtualRow[];
  readonly pinnedRowKeys: readonly string[];
  readonly displayReady: boolean;
  readonly historyReady: boolean;
  readonly firstSeq: SessionSeq | null;
  readonly hasMore: boolean;
  readonly loadingOlder: boolean;
  readonly olderFailed: boolean;
  readonly running: boolean;
  readonly steeringId: string | null;
  readonly submissionId: string | null;
  readonly loadedTurns: ReturnType<ChatSnapshot["navigation"]["items"]>;
  readonly chatScroll: ChatViewSlotProps["chatScroll"];
  readonly loadOlder: ChatViewSlotProps["loadOlder"];
  readonly loadThrough: ChatViewSlotProps["loadThrough"];
}

export interface ChatScrollController {
  readonly virtualizer: Virtualizer<HTMLDivElement, HTMLDivElement>;
  readonly listRef: RefObject<HTMLDivElement | null>;
  readonly columnRef: RefObject<HTMLDivElement | null>;
  readonly topChromeRef: RefObject<HTMLDivElement | null>;
  readonly olderSentinelRef: (node: HTMLDivElement | null) => void;
  readonly headerInset: number;
  readonly paddingStart: number;
  readonly paddingEnd: number;
  readonly scrollMargin: number;
  readonly initialized: boolean;
  readonly followingTail: boolean;
  readonly showReturnButton: boolean;
  readonly activeTurn: number | null;
  readonly busyTurn: number | null;
  readonly registerWideTable: (element: HTMLElement) => () => void;
  readonly navigateToTurn: (item: TurnRailItem) => void;
  readonly revealRowByKey: (rowKey: string, align?: "start" | "center") => boolean;
  readonly revealResponseAnnotation: (annotation: DraftResponseAnnotation) => boolean;
  readonly loadEarlier: () => void;
  readonly returnToBottom: () => void;
}

function isIOSWebKit(): boolean {
  if (typeof navigator === "undefined") return false;
  if (/iP(hone|od|ad)/u.test(navigator.userAgent)) return true;
  return navigator.platform === "MacIntel" && navigator.maxTouchPoints > 0;
}

function findRowIndexForTurn(
  rows: readonly ChatVirtualRow[],
  turn: number,
  atOrAfter = false,
): number {
  for (let i = 0; i < rows.length; i += 1) {
    const rowTurn = rows[i]!.turn;
    if (rowTurn === null) continue;
    if (atOrAfter ? rowTurn >= turn : rowTurn === turn) return i;
  }
  return -1;
}

function resolveTurnAtReadingLine(
  virtualizer: Virtualizer<HTMLDivElement, HTMLDivElement>,
  rows: readonly ChatVirtualRow[],
  scrollTop: number,
  viewportHeight: number,
): number | null {
  if (rows.length === 0) return null;
  const readingY = scrollTop + Math.min(96, viewportHeight * 0.2);
  const hit = virtualizer.getVirtualItemForOffset(readingY);
  const startIndex = hit?.index ?? 0;
  for (let i = startIndex; i >= 0; i -= 1) {
    const turn = rows[i]?.turn;
    if (turn !== null && turn !== undefined) return turn;
  }
  for (let i = startIndex + 1; i < rows.length; i += 1) {
    const turn = rows[i]?.turn;
    if (turn !== null && turn !== undefined) return turn;
  }
  return null;
}

export function useChatScroll(input: ChatScrollInput): ChatScrollController {
  const {
    sessionId,
    rows,
    pinnedRowKeys,
    displayReady,
    historyReady,
    firstSeq,
    hasMore,
    loadingOlder,
    olderFailed,
    running,
    steeringId,
    submissionId,
    loadedTurns,
    chatScroll,
    loadOlder,
    loadThrough,
  } = input;

  const scrollHost = useConversationScrollHost();
  const hostGeometry = useSyncExternalStore(
    scrollHost?.geometry.subscribe ?? NOOP_SUBSCRIBE,
    scrollHost?.geometry.getSnapshot ?? (() => EMPTY_HOST_GEOMETRY),
    () => EMPTY_HOST_GEOMETRY,
  );
  const composerHeight = hostGeometry.composerHeight;
  const headerInset = hostGeometry.headerInset;
  const paddingStart = 16 + headerInset;
  const paddingEnd = CHAT_BOTTOM_CLEARANCE_PX + composerHeight;

  const listRef = useRef<HTMLDivElement | null>(null);
  const columnRef = useRef<HTMLDivElement | null>(null);
  const topChromeRef = useRef<HTMLDivElement | null>(null);
  const [olderSentinel, setOlderSentinel] = useState<HTMLDivElement | null>(null);
  const [scrollbarDragging, setScrollbarDragging] = useState(false);
  const [restorePaddingStart, setRestorePaddingStart] = useState<number | null>(null);
  const [topChromeHeight, setTopChromeHeight] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(hostGeometry.viewportHeight);
  const [wideTables] = useState(() => new WideTableRegistry());

  // Authoritative synchronous follow policy ref + minimal React state mirror.
  const policyRef = useRef<FollowPolicyState>(
    createFollowPolicyState({
      initialMode: chatScroll.read() === null ? "following" : "released",
    }),
  );
  const [uiState, setUiState] = useState<{
    readonly initialized: boolean;
    readonly followingTail: boolean;
    readonly inputHeld: boolean;
    readonly showReturnButton: boolean;
    readonly activeTurn: number | null;
    readonly followGeneration: number;
  }>(() => ({
    initialized: false,
    followingTail: policyRef.current.mode === "following",
    inputHeld: policyRef.current.inputHeld,
    showReturnButton: policyRef.current.showReturnButton,
    activeTurn: loadedTurns.at(-1)?.turn ?? null,
    followGeneration: 0,
  }));
  const [autoPagingArmedFor, setAutoPagingArmedFor] = useState<string | null>(null);
  const autoPagingArmed = autoPagingArmedFor === sessionId;
  const [busyTurn, setBusyTurn] = useState<number | null>(null);

  const initializedRef = useRef(false);
  const rowsRef = useRef(rows);
  const inputRef = useRef(input);
  const latestTurnRef = useRef<number | null>(loadedTurns.at(-1)?.turn ?? null);

  const marksRef = useRef(new ProgrammaticScrollMarks());
  const activeWriteCauseRef = useRef<Exclude<ScrollCause, "reader"> | null>(null);
  const virtualizerNavActiveRef = useRef(false);
  const navigationSupersededRef = useRef(false);
  const lastObservedTopRef = useRef<number | null>(null);
  const baselineMetricsRef = useRef<FollowMetrics | null>(null);
  const suppressedSubmissionIdRef = useRef<string | null>(null);
  const prevSubmissionRef = useRef<{ submissionId: string | null; steeringId: string | null }>({
    submissionId: null,
    steeringId: null,
  });
  const pendingJumpRef = useRef<PendingTurnJump | null>(null);
  const requestedOlderHeadRef = useRef<SessionSeq | null | undefined>(undefined);
  const persistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const captureRafRef = useRef<number | null>(null);
  const cachedReadingRef = useRef<{
    readonly sessionId: string;
    readonly position: ChatScrollPosition | null;
  } | null>(null);
  const activeTurnRafRef = useRef<number | null>(null);
  const layoutMetricsRafRef = useRef<number | null>(null);
  const justInitializedInCommitRef = useRef(false);
  const deferredMeasureKeysRef = useRef<Set<string | number | bigint>>(new Set());
  const widthResizeAnchorRef = useRef<ReadingAnchor | null>(null);
  const [settledWidth, setSettledWidth] = useState<number | null>(null);
  const widthResizeSettleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastColumnWidthRef = useRef<number | null>(null);
  const rowLayoutRef = useRef<ChatRowLayout | null>(null);
  const prevPaddingStartRef = useRef(paddingStart);
  const virtualizerRef = useRef<Virtualizer<HTMLDivElement, HTMLDivElement> | null>(null);

  // Detect in-place session swap BEFORE overwriting refs so the outgoing session's
  // reading position and measured row heights are persisted before incoming state takes over.
  const prevSessionIdRef = useRef(sessionId);
  const swappingSession = prevSessionIdRef.current !== sessionId;
  if (swappingSession) {
    const outgoingSessionId = prevSessionIdRef.current;
    if (initializedRef.current) {
      if (policyRef.current.mode === "following") {
        inputRef.current.chatScroll.save(null);
      } else {
        let outgoingPos: ChatScrollPosition | null = null;
        const el = listRef.current;
        const v = virtualizerRef.current;
        const prevRows = rowsRef.current;
        if (el !== null && v !== null && prevRows.length > 0) {
          const offset = v.scrollOffset ?? el.scrollTop;
          const item = v.getVirtualItemForOffset(offset);
          const row = item === undefined ? undefined : prevRows[item.index];
          if (item !== undefined && row !== undefined) {
            outgoingPos = { anchorKey: row.key, offsetInRow: Math.max(0, offset - item.start) };
          }
        }
        if (outgoingPos === null) {
          const cached = cachedReadingRef.current;
          outgoingPos =
            cached !== null && cached.sessionId === outgoingSessionId ? cached.position : null;
        }
        if (outgoingPos !== null) {
          inputRef.current.chatScroll.save(outgoingPos);
        }
      }
      const v = virtualizerRef.current;
      const colWidth =
        lastColumnWidthRef.current ??
        Math.round((columnRef.current ?? listRef.current)?.getBoundingClientRect().width ?? 0);
      if (v !== null && colWidth > 0) {
        sessionRowSizeCache.capture(
          outgoingSessionId,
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
          !sessionRowSizeCache.seed(sessionId, seedWidth, v.itemSizeCache, `${sessionId}:`)
        ) {
          v.itemSizeCache.clear();
        }
      }
    }
    if (layoutMetricsRafRef.current !== null) {
      cancelAnimationFrame(layoutMetricsRafRef.current);
      layoutMetricsRafRef.current = null;
    }
    if (widthResizeSettleTimerRef.current !== null) {
      clearTimeout(widthResizeSettleTimerRef.current);
      widthResizeSettleTimerRef.current = null;
    }
    widthResizeAnchorRef.current = null;
    justInitializedInCommitRef.current = false;
    rowLayoutRef.current = readRowLayout(lastColumnWidthRef.current || undefined);
    prevSessionIdRef.current = sessionId;
    initializedRef.current = false;
    pendingJumpRef.current = null;
    virtualizerNavActiveRef.current = false;
    navigationSupersededRef.current = false;
    requestedOlderHeadRef.current = undefined;
    suppressedSubmissionIdRef.current = null;
    lastObservedTopRef.current = null;
    baselineMetricsRef.current = null;
    cachedReadingRef.current = null;
    marksRef.current.clear();
    const saved = chatScroll.read();
    policyRef.current = createFollowPolicyState({
      initialMode: saved === null ? "following" : "released",
    });
  }

  rowsRef.current = rows;
  inputRef.current = input;
  latestTurnRef.current = loadedTurns.at(-1)?.turn ?? null;

  // Avoid queuing a second ChatView render after the virtualizer's synchronous scroll render.
  const publishedUi = useRef(uiState);
  const publishUiState = useCallback(
    (overrides?: { readonly initialized?: boolean; readonly activeTurn?: number | null }) => {
      const policy = policyRef.current;
      const nextInitialized = overrides?.initialized ?? initializedRef.current;
      const prev = publishedUi.current;
      const activeTurn =
        overrides?.activeTurn !== undefined ? overrides.activeTurn : prev.activeTurn;
      const followingTail = policy.mode === "following";
      if (
        prev.initialized === nextInitialized &&
        prev.followingTail === followingTail &&
        prev.inputHeld === policy.inputHeld &&
        prev.showReturnButton === policy.showReturnButton &&
        prev.activeTurn === activeTurn &&
        prev.followGeneration === policy.generation
      ) {
        return;
      }
      publishedUi.current = {
        initialized: nextInitialized,
        followingTail,
        inputHeld: policy.inputHeld,
        showReturnButton: policy.showReturnButton,
        activeTurn,
        followGeneration: policy.generation,
      };
      setUiState(publishedUi.current);
    },
    [],
  );

  const dispatchPolicy = useCallback(
    (
      action: FollowPolicyAction,
      overrides?: { readonly initialized?: boolean; readonly activeTurn?: number | null },
    ): FollowPolicyState => {
      const prev = policyRef.current;
      const next = reduceFollowPolicy(prev, action);
      policyRef.current = next;
      if (next.mode === "released" && prev.mode === "following") {
        marksRef.current.clearFollowMarks();
      }
      const el = listRef.current;
      if (el !== null && prev.mode !== next.mode) {
        const wantFollowing = next.mode === "following";
        if (el.hasAttribute("data-chat-following-tail") !== wantFollowing) {
          el.toggleAttribute("data-chat-following-tail", wantFollowing);
        }
      }
      publishUiState(overrides);
      return next;
    },
    [publishUiState],
  );

  const rowKeyToIndex = useMemo(() => {
    const map = new Map<string, number>();
    for (let i = 0; i < rows.length; i += 1) {
      map.set(rows[i]!.key, i);
    }
    return map;
  }, [rows]);

  const pinnedIndexes = useMemo(() => {
    if (pinnedRowKeys.length === 0) return [];
    const out: number[] = [];
    for (const key of pinnedRowKeys) {
      const idx = rowKeyToIndex.get(key);
      if (idx !== undefined) out.push(idx);
    }
    return out;
  }, [pinnedRowKeys, rowKeyToIndex]);

  const rawRowKeys = useMemo(() => rows.map((row) => row.key), [rows]);
  const stableRowKeys = useRetainedKeySequence(rawRowKeys);

  const getScrollElement = useCallback(() => listRef.current, []);
  // Namespace item keys by `sessionId` so two sessions sharing `RENDER_ORIGIN`-based
  // local seqs never collide in `virtualizer.itemSizeCache` on in-place session swaps.
  const getItemKey = useCallback(
    (index: number) => {
      const key = stableRowKeys[index];
      return key === undefined ? `${sessionId}:${index}` : `${sessionId}:${key}`;
    },
    // A new key getter makes TanStack rebuild offscreen estimates while
    // anchoring the current row. The keys themselves must stay unchanged.
    [sessionId, stableRowKeys, settledWidth],
  );
  const estimateSize = useCallback((index: number) => {
    const row = rowsRef.current[index];
    if (row === undefined) return 96;
    rowLayoutRef.current ??= readRowLayout();
    return (
      sessionRowSizeCache.getSize(
        inputRef.current.sessionId,
        row.key,
        lastColumnWidthRef.current,
      ) ?? estimateChatRowSize(row, rowLayoutRef.current)
    );
  }, []);

  const rangeExtractor = useCallback(
    (range: Range): number[] => {
      const indexes = defaultRangeExtractor(range);
      if (pinnedIndexes.length === 0) return indexes;
      let added = false;
      for (const pinned of pinnedIndexes) {
        if (pinned >= 0 && pinned < range.count && !indexes.includes(pinned)) {
          indexes.push(pinned);
          added = true;
        }
      }
      if (added) indexes.sort((a, b) => a - b);
      return indexes;
    },
    [pinnedIndexes],
  );

  const markedElementScroll = useCallback(
    (
      offset: number,
      options: { adjustments?: number; behavior?: "auto" | "smooth" | "instant" },
      instance: Virtualizer<HTMLDivElement, HTMLDivElement>,
    ): void => {
      // Only suppress stale `scrollToIndex` reconciliation writes (which pass an
      // explicit `behavior`), NEVER `anchorTo: "end"` prepend anchoring or
      // clamped-adjustment retries (which pass `behavior: undefined`).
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

  const measureRowElement = useCallback(
    (
      element: HTMLDivElement,
      entry: ResizeObserverEntry | undefined,
      instance: Virtualizer<HTMLDivElement, HTMLDivElement>,
    ): number =>
      measureVirtualRowHeight(element, entry, instance, deferredMeasureKeysRef.current, () =>
        defaultMeasureElement(element, entry, instance),
      ),
    [],
  );

  const virtualizer = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    count: rows.length,
    getScrollElement,
    getItemKey,
    estimateSize,
    measureElement: measureRowElement,
    lanes: 1,
    gap: 0,
    overscan: VIRTUAL_WINDOW_OVERSCAN,
    paddingStart,
    paddingEnd,
    scrollMargin: topChromeHeight,
    scrollPaddingStart: restorePaddingStart ?? 24 + headerInset,
    scrollPaddingEnd: CHAT_BOTTOM_CLEARANCE_PX + composerHeight,
    // Switch `anchorTo` to "start" during swaps so an in-place session swap
    // never tries to end-anchor an outgoing session's row inside the incoming session.
    anchorTo: swappingSession ? "start" : "end",
    followOnAppend: false,
    scrollEndThreshold: -1,
    scrollToFn: markedElementScroll,
    useCachedMeasurements: false,
    useAnimationFrameWithResizeObserver: false,
    useScrollendEvent: false,
    directDomUpdates: false,
    rangeExtractor,
  });

  // Instance property (not an option) on TanStack Virtualizer.
  // 1. When `virtual-core >= 3.22.2` is holding corrections in `_holdOffset` during active
  //    iOS touch/scroll, `applyScrollAdjustment` never writes `el.scrollTop` (it only folds
  //    `delta` into `_holdOffset`), so an unseen touch move must NOT block compensation.
  // 2. Otherwise (desktop or idle), subtract any active `holdOffset` before running the
  //    `hasUnseenScrollWrite` guard so stale `scrollOffset + delta` never overwrites live scroll.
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
    const el = listRef.current;
    const iosHoldingGesture =
      isIOSWebKit() && (instance.isScrolling || policyRef.current.inputHeld);
    if (!iosHoldingGesture) {
      const elementMax = el === null ? 0 : Math.max(0, el.scrollHeight - el.clientHeight);
      const holdOffset = el === null ? 0 : instance.getMaxScrollOffset() - elementMax;
      if (hasUnseenScrollWrite(offset - holdOffset, el)) {
        return false;
      }
    }
    return true;
  };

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
      const el = listRef.current;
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
      const el = listRef.current;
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
   * Bottom landing/follow via `virtualizer.scrollToEnd({ behavior: "auto" })`
   * so TanStack Virtual's internal `scrollOffset` and `_holdOffset` stay 100% synced with
   * the DOM floor (preventing stale `scrollOffset` from later pulling initial mount upward).
   */
  const scrollToEndFollow = useCallback((): FollowMetrics | null => {
    cancelLayoutMetricsSync();
    const el = listRef.current;
    if (el === null) return null;
    const v = virtualizerRef.current;
    if (v !== null && v.scrollElement !== null && rowsRef.current.length > 0) {
      virtualizerNavActiveRef.current = true;
      navigationSupersededRef.current = false;
      activeWriteCauseRef.current = "follow";
      v.scrollToEnd({ behavior: "auto" });
      activeWriteCauseRef.current = null;
      const landed = scrollMetrics(el);
      lastObservedTopRef.current = landed.top;
      baselineMetricsRef.current = landed;
      return landed;
    }
    const floor = Math.max(0, el.scrollHeight - el.clientHeight);
    return writeScrollTop(floor, "follow");
  }, [cancelLayoutMetricsSync, writeScrollTop]);

  const captureReadingPosition = useCallback((): ChatScrollPosition | null => {
    const el = listRef.current;
    const v = virtualizerRef.current;
    const currentRows = rowsRef.current;
    if (el === null || v === null || currentRows.length === 0) return null;
    const offset = v.scrollOffset ?? el.scrollTop;
    const item = v.getVirtualItemForOffset(offset);
    if (item === undefined) return null;
    const row = currentRows[item.index];
    if (row === undefined) return null;
    return {
      anchorKey: row.key,
      offsetInRow: Math.max(0, offset - item.start),
    };
  }, []);

  const persistReadingPosition = useCallback((): void => {
    if (persistTimerRef.current !== null) {
      clearTimeout(persistTimerRef.current);
      persistTimerRef.current = null;
    }
    if (!initializedRef.current) return;
    const currentSessionId = inputRef.current.sessionId;
    if (policyRef.current.mode === "following") {
      cachedReadingRef.current = { sessionId: currentSessionId, position: null };
      inputRef.current.chatScroll.save(null);
      return;
    }
    const pos = captureReadingPosition();
    if (pos !== null) {
      cachedReadingRef.current = { sessionId: currentSessionId, position: pos };
      inputRef.current.chatScroll.save(pos);
    }
  }, [captureReadingPosition]);

  const scheduleCaptureReadingPosition = useCallback((): void => {
    if (captureRafRef.current !== null) return;
    const run = (): void => {
      captureRafRef.current = null;
      if (!initializedRef.current) return;
      const currentSessionId = inputRef.current.sessionId;
      if (policyRef.current.mode === "following") {
        cachedReadingRef.current = { sessionId: currentSessionId, position: null };
        return;
      }
      const pos = captureReadingPosition();
      if (pos !== null) {
        cachedReadingRef.current = { sessionId: currentSessionId, position: pos };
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
  }, []);

  const cancelPendingNavigation = useCallback((): void => {
    if (virtualizerNavActiveRef.current) {
      navigationSupersededRef.current = true;
      virtualizerNavActiveRef.current = false;
    }
    setRestorePaddingStart((prev) => (prev === null ? prev : null));
    if (pendingJumpRef.current !== null) {
      pendingJumpRef.current = null;
      setBusyTurn(null);
    }
    if (policyRef.current.navigationOwnsPosition) {
      dispatchPolicy({ type: "set-navigation-owns", owns: false });
    }
  }, [dispatchPolicy]);

  const refreshActiveTurnNow = useCallback((): void => {
    if (activeTurnRafRef.current !== null) {
      cancelAnimationFrame(activeTurnRafRef.current);
      activeTurnRafRef.current = null;
    }
    if (policyRef.current.mode === "following") {
      publishUiState({ activeTurn: latestTurnRef.current });
      return;
    }
    const el = listRef.current;
    const v = virtualizerRef.current;
    if (el === null || v === null) return;
    const activeTurn = resolveTurnAtReadingLine(
      v,
      rowsRef.current,
      v.scrollOffset ?? el.scrollTop,
      el.clientHeight,
    );
    publishUiState({ activeTurn });
  }, [publishUiState]);

  const scheduleRefreshActiveTurn = useCallback((): void => {
    if (activeTurnRafRef.current !== null) return;
    if (typeof requestAnimationFrame !== "function") {
      refreshActiveTurnNow();
      return;
    }
    activeTurnRafRef.current = requestAnimationFrame(() => {
      activeTurnRafRef.current = null;
      refreshActiveTurnNow();
    });
  }, [refreshActiveTurnNow]);

  const loadEarlier = useCallback((): void => {
    const current = inputRef.current;
    if (!current.historyReady || !current.hasMore || current.loadingOlder) return;
    requestedOlderHeadRef.current = current.firstSeq;
    cancelPendingNavigation();
    const el = listRef.current;
    const metrics = el === null ? undefined : scrollMetrics(el);
    dispatchPolicy({ type: "pause", metrics });
    current.loadOlder();
  }, [cancelPendingNavigation, dispatchPolicy]);

  const maybeAutoLoadEarlier = useCallback((): void => {
    const current = inputRef.current;
    if (initializedRef.current && current.hasMore) {
      setAutoPagingArmedFor(current.sessionId);
    }
    if (
      !initializedRef.current ||
      !current.historyReady ||
      !current.hasMore ||
      current.loadingOlder ||
      current.olderFailed ||
      pendingJumpRef.current !== null ||
      requestedOlderHeadRef.current === current.firstSeq
    ) {
      return;
    }
    const el = listRef.current;
    if (el === null) return;
    // Fallback for short conversations (no scroll range yet) or environments without IntersectionObserver.
    const shortContent = el.scrollHeight <= el.clientHeight + 4;
    if (!shortContent && typeof IntersectionObserver !== "undefined") return;
    const top = virtualizerRef.current?.scrollOffset ?? el.scrollTop;
    if (top > OLDER_HISTORY_PREFETCH_PX) return;
    loadEarlier();
  }, [loadEarlier]);

  const triggerReaderRelease = useCallback((): void => {
    cancelPendingNavigation();
    cancelWidthResizeRecovery();
    const el = listRef.current;
    const metrics = el === null ? undefined : scrollMetrics(el);
    dispatchPolicy({ type: "reader-release", metrics });
    schedulePersistReadingPosition();
  }, [
    cancelPendingNavigation,
    cancelWidthResizeRecovery,
    dispatchPolicy,
    schedulePersistReadingPosition,
  ]);

  const handleForwardedReaderIntent = useCallback(
    (deltaY: number): void => {
      cancelPendingNavigation();
      cancelWidthResizeRecovery();
      if (deltaY < 0) {
        triggerReaderRelease();
        maybeAutoLoadEarlier();
      }
    },
    [
      cancelPendingNavigation,
      cancelWidthResizeRecovery,
      maybeAutoLoadEarlier,
      triggerReaderRelease,
    ],
  );

  // Register inner scrollport with ConversationContent host + reflow writer registry.
  useLayoutEffect(() => {
    const el = listRef.current;
    if (el === null) return;
    scrollHost?.registerScrollport(el, handleForwardedReaderIntent);
    const unregisterReflow = registerReflowScrollWriter(el, (nextTop) => {
      writeScrollTop(nextTop, "reflow");
    });
    return () => {
      unregisterReflow();
      scrollHost?.registerScrollport(null);
    };
  }, [handleForwardedReaderIntent, scrollHost, writeScrollTop]);

  // Observe topChrome (loading / open-error / older banner) height for `scrollMargin`.
  useLayoutEffect(() => {
    const chrome = topChromeRef.current;
    if (chrome === null) {
      setTopChromeHeight(0);
      return;
    }
    if (typeof ResizeObserver === "undefined") {
      const next =
        chrome.childElementCount === 0 ? 0 : Math.round(chrome.getBoundingClientRect().height);
      setTopChromeHeight((prev) => (prev === next ? prev : next));
      return;
    }
    if (chrome.childElementCount === 0) {
      setTopChromeHeight((prev) => (prev === 0 ? prev : 0));
    }
    const observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      const box = entry !== undefined ? readResizeObserverBoxSize(entry, "border-box") : null;
      const next = Math.round(
        box !== null
          ? box.blockSize
          : chrome.childElementCount === 0
            ? 0
            : chrome.getBoundingClientRect().height,
      );
      setTopChromeHeight((prev) => (prev === next ? prev : next));
    });
    observer.observe(chrome);
    return () => {
      observer.disconnect();
    };
  }, [hasMore, displayReady, olderFailed]);

  // ResizeObserver runs after wrapping has changed. Sample the old line while
  // idle, or just before an immediate sidebar toggle after a scroll.
  useEffect(() => {
    const el = listRef.current;
    if (!el || !uiState.initialized || uiState.followingTail || uiState.inputHeld) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const capture = (): void => {
      clearTimeout(timer);
      const v = virtualizerRef.current;
      if (!v || policyRef.current.mode !== "released" || policyRef.current.inputHeld) {
        return;
      }
      if (widthResizeSettleTimerRef.current !== null && widthResizeAnchorRef.current) return;
      const item = v.getVirtualItemForOffset((v.scrollOffset ?? el.scrollTop) + headerInset);
      const row = item && v.elementsCache.get(item.key);
      if (!row?.isConnected) return;
      const top = el.getBoundingClientRect().top + headerInset;
      const previous = widthResizeAnchorRef.current;
      // Keep the same character through repeated toggles. Re-sampling the
      // beginning of each newly wrapped line would creep backwards.
      if (previous?.row === row && !previous.glyph?.collapsed) {
        const delta = readingAnchorDelta(previous, top);
        if (delta !== null && Math.abs(delta) <= 0.5) return;
      }
      widthResizeAnchorRef.current = captureReadingAnchor(row, top);
    };
    const schedule = (): void => {
      clearTimeout(timer);
      timer = setTimeout(capture, 60);
    };
    const beforeInteraction = (event: Event): void => {
      if (
        !widthResizeAnchorRef.current &&
        event.target instanceof Node &&
        !el.contains(event.target)
      ) {
        capture();
      }
    };
    schedule();
    el.addEventListener("scroll", schedule, { passive: true });
    document.addEventListener("pointerdown", beforeInteraction, true);
    document.addEventListener("keydown", beforeInteraction, true);
    return () => {
      clearTimeout(timer);
      el.removeEventListener("scroll", schedule);
      document.removeEventListener("pointerdown", beforeInteraction, true);
      document.removeEventListener("keydown", beforeInteraction, true);
      widthResizeAnchorRef.current = null;
    };
  }, [headerInset, sessionId, uiState.initialized, uiState.followingTail, uiState.inputHeld]);

  // Mounted rows are already observed by TanStack. Preserve their measurements
  // throughout a drag and re-estimate only the offscreen rows once it stops.
  useLayoutEffect(() => {
    const el = listRef.current;
    const col = columnRef.current;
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

      // Read viewport padding-box geometry (matching `wideTables` CSS padding deduction)
      // and any missing column width BEFORE mutating CSS custom properties or React state.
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
        wideTables.setViewportWidth(nextViewportWidth);
      }

      if (nextColWidth === null) return;
      const prevColWidth = lastColumnWidthRef.current;
      if (nextColWidth <= 0 || prevColWidth === nextColWidth) return;
      lastColumnWidthRef.current = nextColWidth;
      rowLayoutRef.current = readRowLayout(nextColWidth);
      if (prevColWidth === null || !initializedRef.current) return;

      const anchor = widthResizeAnchorRef.current;
      if (canWriteFollow(policyRef.current)) {
        scrollToEndFollow();
      } else if (
        anchor &&
        policyRef.current.mode === "released" &&
        !policyRef.current.inputHeld &&
        !policyRef.current.navigationOwnsPosition
      ) {
        const delta = readingAnchorDelta(anchor, el.getBoundingClientRect().top + headerInset);
        if (delta !== null && Math.abs(delta) > 0.5) {
          writeScrollTop(el.scrollTop + delta, "reflow");
        }
      }

      if (widthResizeSettleTimerRef.current !== null)
        clearTimeout(widthResizeSettleTimerRef.current);
      widthResizeSettleTimerRef.current = setTimeout(() => {
        widthResizeSettleTimerRef.current = null;
        const v = virtualizerRef.current;
        if (v === null) return;
        for (const key of v.itemSizeCache.keys()) {
          if (!v.elementsCache.has(key)) {
            v.itemSizeCache.delete(key);
            deferredMeasureKeysRef.current.delete(key);
          }
        }
        setSettledWidth(nextColWidth);
        if (policyRef.current.mode === "released") schedulePersistReadingPosition();
      }, 140);
    };

    const observer = new ResizeObserver(handleResize);
    observer.observe(el);
    if (col !== null) observer.observe(col);
    return () => {
      observer.disconnect();
      if (widthResizeSettleTimerRef.current !== null)
        clearTimeout(widthResizeSettleTimerRef.current);
      widthResizeSettleTimerRef.current = null;
    };
  }, [headerInset, schedulePersistReadingPosition, scrollToEndFollow, wideTables, writeScrollTop]);

  useLayoutEffect(() => () => wideTables.clear(), [wideTables]);

  // Native input and scroll attribution listeners on the real `.scroll` element.
  useEffect(() => {
    const el = listRef.current;
    if (el === null) return;
    let touchStartY: number | null = null;
    let touchLastY: number | null = null;
    let touchReleased = false;
    let scrollbarHeld = false;

    const releaseScrollbarHold = (): void => {
      if (!scrollbarHeld) return;
      scrollbarHeld = false;
      setScrollbarDragging(false);
      dispatchPolicy({ type: "input-hold-end" });
      window.removeEventListener("pointerup", releaseScrollbarHold, true);
      window.removeEventListener("pointercancel", releaseScrollbarHold, true);
    };

    const stopCommandListener = listenForCommandOpen(el, () => {
      if (policyRef.current.mode !== "following") return;
      cancelPendingNavigation();
      cancelWidthResizeRecovery();
      dispatchPolicy({ type: "pause", metrics: scrollMetrics(el) });
      schedulePersistReadingPosition();
    });
    const onWheel = (event: WheelEvent): void => {
      if (event.ctrlKey || event.deltaY === 0) return;
      if (innerScrollerCanConsumeVertical(event.target, el, event.deltaY < 0 ? "up" : "down")) {
        return;
      }
      cancelPendingNavigation();
      cancelWidthResizeRecovery();
      if (event.deltaY < 0) {
        triggerReaderRelease();
        maybeAutoLoadEarlier();
      }
    };

    const onTouchStart = (event: TouchEvent): void => {
      if (event.touches.length !== 1) return;
      const y = event.touches[0]!.clientY;
      touchReleased = false;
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
      // Once the outer list owns this drag, scroll events drive subsequent paging.
      if (touchReleased && policyRef.current.mode === "released") return;
      // Finger dragging downward scrolls the viewport upward toward older history.
      if (
        deltaFromStart > TOUCH_UPWARD_RELEASE_DELTA_PX ||
        deltaStep > TOUCH_UPWARD_RELEASE_DELTA_PX
      ) {
        if (innerScrollerCanConsumeVertical(event.target, el, "up")) return;
        triggerReaderRelease();
        touchReleased = policyRef.current.mode === "released";
        maybeAutoLoadEarlier();
      }
    };

    const onTouchEnd = (): void => {
      if (touchStartY === null) return;
      touchStartY = null;
      touchLastY = null;
      dispatchPolicy({ type: "input-hold-end" });
    };

    const onPointerDown = (event: PointerEvent): void => {
      if (event.pointerType === "touch") return;
      cancelPendingNavigation();
      if (event.button !== 0) return;
      // Click on vertical scrollbar track.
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
      if (!SCROLL_KEYS.has(event.key) || isEditableTarget(event.target)) return;
      cancelPendingNavigation();
      cancelWidthResizeRecovery();
      if (UPWARD_KEYS.has(event.key) || (event.key === " " && event.shiftKey)) {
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
        if (direction !== "none") cancelWidthResizeRecovery();
        if (nextPolicy.mode === "following") {
          if (persistTimerRef.current !== null) {
            clearTimeout(persistTimerRef.current);
            persistTimerRef.current = null;
          }
          cachedReadingRef.current = { sessionId: inputRef.current.sessionId, position: null };
          inputRef.current.chatScroll.save(null);
          publishUiState({ activeTurn: latestTurnRef.current });
        } else {
          scheduleCaptureReadingPosition();
          schedulePersistReadingPosition();
          scheduleRefreshActiveTurn();
          if (direction === "up") {
            maybeAutoLoadEarlier();
          }
        }
      } else if (nextPolicy.mode === "following") {
        cachedReadingRef.current = { sessionId: inputRef.current.sessionId, position: null };
        publishUiState({ activeTurn: latestTurnRef.current });
      } else {
        scheduleCaptureReadingPosition();
        scheduleRefreshActiveTurn();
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
      stopCommandListener();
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
    dispatchPolicy,
    maybeAutoLoadEarlier,
    publishUiState,
    scheduleCaptureReadingPosition,
    schedulePersistReadingPosition,
    scheduleRefreshActiveTurn,
    triggerReaderRelease,
  ]);

  // Flush reading position, measured row sizes, and timers on unmount (when `ChatView`
  // itself unmounts rather than swapping `sessionId` in place).
  useLayoutEffect(() => {
    const outgoingSessionId = sessionId;
    const outgoingSave = chatScroll.save;
    return () => {
      if (persistTimerRef.current !== null) {
        clearTimeout(persistTimerRef.current);
        persistTimerRef.current = null;
      }
      if (captureRafRef.current !== null) {
        cancelAnimationFrame(captureRafRef.current);
        captureRafRef.current = null;
      }
      if (activeTurnRafRef.current !== null) {
        cancelAnimationFrame(activeTurnRafRef.current);
        activeTurnRafRef.current = null;
      }
      if (layoutMetricsRafRef.current !== null) {
        cancelAnimationFrame(layoutMetricsRafRef.current);
        layoutMetricsRafRef.current = null;
      }
      if (prevSessionIdRef.current === outgoingSessionId && initializedRef.current) {
        if (policyRef.current.mode === "following") {
          outgoingSave(null);
        } else {
          const livePos = captureReadingPosition();
          const cached = cachedReadingRef.current;
          const pos =
            livePos ??
            (cached !== null && cached.sessionId === outgoingSessionId ? cached.position : null);
          if (pos !== null) {
            outgoingSave(pos);
          }
        }
        const v = virtualizerRef.current;
        const colWidth =
          lastColumnWidthRef.current ??
          Math.round((columnRef.current ?? listRef.current)?.getBoundingClientRect().width ?? 0);
        if (v !== null && colWidth > 0) {
          sessionRowSizeCache.capture(
            outgoingSessionId,
            colWidth,
            v.itemSizeCache,
            deferredMeasureKeysRef.current,
          );
        }
        deferredMeasureKeysRef.current.clear();
      }
      cancelWidthResizeRecovery();
      pendingJumpRef.current = null;
      marksRef.current.clear();
      if (prevSessionIdRef.current === outgoingSessionId) {
        initializedRef.current = false;
      }
    };
  }, [sessionId, chatScroll.save, cancelWidthResizeRecovery, captureReadingPosition]);

  // IntersectionObserver older-history autoload: observes the out-of-flow
  // top sentinel with a 600px prefetch rootMargin once the reader is released.
  // ChatView positions the sentinel at the drawn history start, including held prepends.
  useEffect(() => {
    const root = listRef.current;
    if (
      root === null ||
      olderSentinel === null ||
      typeof IntersectionObserver === "undefined" ||
      !uiState.initialized ||
      uiState.followingTail ||
      !autoPagingArmed ||
      !historyReady ||
      !hasMore ||
      loadingOlder ||
      olderFailed ||
      scrollbarDragging ||
      pendingJumpRef.current !== null ||
      requestedOlderHeadRef.current === firstSeq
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
    autoPagingArmed,
    historyReady,
    hasMore,
    loadingOlder,
    olderFailed,
    scrollbarDragging,
    firstSeq,
    sessionId,
    loadEarlier,
  ]);

  // Initial open landing + own-input active send policy.
  useLayoutEffect(() => {
    const el = listRef.current;
    if (el === null) return;

    if (displayReady && !initializedRef.current) {
      initializedRef.current = true;
      justInitializedInCommitRef.current = true;
      const wantFollowing = policyRef.current.mode === "following";
      if (el.hasAttribute("data-chat-following-tail") !== wantFollowing) {
        el.toggleAttribute("data-chat-following-tail", wantFollowing);
      }
      // Materialize measurements (already backed by `sessionRowSizeCache.getSize` during render)
      // before computing the restore landing offset.
      virtualizer.getTotalSize();

      const saved = chatScroll.read();
      if (saved === null) {
        setRestorePaddingStart((prev) => (prev === null ? prev : null));
        const landed = scrollToEndFollow();
        cachedReadingRef.current = { sessionId, position: null };
        dispatchPolicy(
          { type: "follow-explicit", metrics: landed ?? undefined },
          { initialized: true, activeTurn: latestTurnRef.current },
        );
        chatScroll.save(null);
      } else {
        const idx = rows.findIndex((row) => row.key === saved.anchorKey);
        if (idx >= 0) {
          // Target the anchor row by index
          // with `scrollPaddingStart = -saved.offsetInRow` so TanStack Virtual's own
          // `reconcileScroll()` automatically absorbs any unmeasured-row height deltas or
          // post-mount mobile `headerInset` changes while landing on the exact saved pixel.
          const restorePad = -saved.offsetInRow;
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
          virtualizer.scrollToIndex(idx, { align: "start", behavior: "auto" });
          activeWriteCauseRef.current = null;
          cachedReadingRef.current = { sessionId, position: saved };
          const metrics = scrollMetrics(el);
          setAutoPagingArmedFor((prev) => (prev === sessionId ? null : prev));
          dispatchPolicy(
            { type: "restore-landed", metrics },
            {
              initialized: true,
              activeTurn: resolveTurnAtReadingLine(virtualizer, rows, metrics.top, metrics.height),
            },
          );
        } else {
          setRestorePaddingStart((prev) => (prev === null ? prev : null));
          const landed = scrollToEndFollow();
          cachedReadingRef.current = { sessionId, position: null };
          dispatchPolicy(
            { type: "follow-explicit", metrics: landed ?? undefined },
            { initialized: true, activeTurn: latestTurnRef.current },
          );
          chatScroll.save(null);
        }
      }
      prevSubmissionRef.current = { submissionId, steeringId };
      return;
    }

    // Own-input send policy: active idle send within 300px pre-submit distance re-attaches follow.
    const prevSub = prevSubmissionRef.current;
    prevSubmissionRef.current = { submissionId, steeringId };
    const newSubmission =
      submissionId !== null &&
      submissionId !== prevSub.submissionId &&
      submissionId !== prevSub.steeringId;
    const activeIdleSubmission =
      newSubmission && !running && submissionId !== suppressedSubmissionIdRef.current;
    if (activeIdleSubmission) {
      const currentMetrics = scrollMetrics(el);
      const preSubmitDistance = computePreSubmitDistanceFromBottom(
        baselineMetricsRef.current,
        currentMetrics,
      );
      const shouldFollowOwnInput =
        policyRef.current.mode === "following" ||
        (preSubmitDistance !== null && preSubmitDistance <= OWN_INPUT_FOLLOW_THRESHOLD_PX);
      if (shouldFollowOwnInput) {
        cancelPendingNavigation();
        const landed = scrollToEndFollow();
        dispatchPolicy(
          { type: "follow-explicit", metrics: landed ?? undefined },
          { activeTurn: latestTurnRef.current },
        );
        chatScroll.save(null);
      } else {
        suppressedSubmissionIdRef.current = submissionId;
      }
    }
  }, [
    cancelPendingNavigation,
    chatScroll,
    dispatchPolicy,
    displayReady,
    paddingStart,
    rows,
    running,
    scrollToEndFollow,
    sessionId,
    steeringId,
    submissionId,
    virtualizer,
  ]);

  // Streaming & layout bottom-follow reconciliation (sole bottom writer) +
  // `paddingStart` delta compensation (e.g. mobile liquid-glass `headerInset`
  // settling 0 -> 88px right after mount, or mobile tab bar collapsing 88 <-> 46px).
  const totalSize = virtualizer.getTotalSize();
  useLayoutEffect(() => {
    const prevPadStart = prevPaddingStartRef.current;
    prevPaddingStartRef.current = paddingStart;
    if (justInitializedInCommitRef.current) {
      justInitializedInCommitRef.current = false;
      return;
    }
    const el = listRef.current;
    if (el === null || !initializedRef.current) return;
    if (!canWriteFollow(policyRef.current)) {
      const padDelta = paddingStart - prevPadStart;
      if (
        padDelta !== 0 &&
        restorePaddingStart === null &&
        el.scrollTop > 0 &&
        policyRef.current.mode === "released"
      ) {
        const nextTop = Math.max(0, el.scrollTop + padDelta);
        const v = virtualizerRef.current;
        if (v !== null && v.scrollElement !== null) {
          activeWriteCauseRef.current = "reflow";
          navigationSupersededRef.current = false;
          v.scrollToOffset(nextTop, { align: "start", behavior: "auto" });
          activeWriteCauseRef.current = null;
          navigationSupersededRef.current = true;
        } else {
          writeScrollTop(nextTop, "reflow");
        }
        cancelLayoutMetricsSync();
        const metrics = scrollMetrics(el);
        baselineMetricsRef.current = metrics;
        dispatchPolicy({ type: "layout-metrics", metrics });
        return;
      }
      // Coalesce released-mode baseline metrics sync into the next frame to avoid
      // per-commit forced reflows; idle own-input sends (!running) accept this
      // single-frame baseline window rather than forcing synchronous layout reads.
      scheduleLayoutMetricsSync();
      return;
    }
    const floor = Math.max(0, el.scrollHeight - el.clientHeight);
    if (Math.abs(floor - el.scrollTop) > 0.5) {
      const landed = scrollToEndFollow();
      if (landed !== null) {
        dispatchPolicy(
          { type: "layout-metrics", metrics: landed },
          { activeTurn: latestTurnRef.current },
        );
      }
    } else {
      publishUiState({ activeTurn: latestTurnRef.current });
    }
  }, [
    totalSize,
    viewportHeight,
    paddingStart,
    paddingEnd,
    restorePaddingStart,
    composerHeight,
    rows.length,
    uiState.followGeneration,
    uiState.inputHeld,
    displayReady,
    cancelLayoutMetricsSync,
    dispatchPolicy,
    publishUiState,
    scheduleLayoutMetricsSync,
    scrollToEndFollow,
    writeScrollTop,
  ]);

  // Clear the init-commit marker after every commit so it cannot stick across
  // an empty-session swap whose reconcile deps stayed equal and skip the next follow.
  useLayoutEffect(() => {
    justInitializedInCommitRef.current = false;
  });

  // Reconcile pending unloaded turn jump as older history pages arrive.
  useLayoutEffect(() => {
    const jump = pendingJumpRef.current;
    if (jump === null || !historyReady) return;
    const exactIndex = findRowIndexForTurn(rows, jump.turn, false);
    if (exactIndex >= 0) {
      virtualizerNavActiveRef.current = true;
      navigationSupersededRef.current = false;
      activeWriteCauseRef.current = "navigate";
      virtualizer.scrollToIndex(exactIndex, { align: "start", behavior: "auto" });
      activeWriteCauseRef.current = null;
      if (jump.settled && !loadingOlder) {
        pendingJumpRef.current = null;
        setBusyTurn(null);
        const el = listRef.current;
        if (el !== null) {
          dispatchPolicy(
            { type: "navigate-landed", metrics: scrollMetrics(el) },
            { activeTurn: jump.turn },
          );
          persistReadingPosition();
        }
      }
      return;
    }
    if (!jump.settled || loadingOlder) return;
    const uncovered = firstSeq === null || firstSeq > jump.seq;
    if (uncovered && hasMore && jump.repageHead !== firstSeq) {
      jump.repageHead = firstSeq;
      jump.settled = false;
      void loadThrough(jump.seq).then(
        () => {
          if (pendingJumpRef.current === jump) {
            jump.settled = true;
            setBusyTurn((current) => (current === jump.turn ? jump.turn : current));
          }
        },
        () => {
          if (pendingJumpRef.current === jump) {
            jump.settled = true;
            setBusyTurn(null);
          }
        },
      );
      return;
    }
    // Fallback to nearest turn at or after requested turn.
    const fallbackIndex = findRowIndexForTurn(rows, jump.turn, true);
    pendingJumpRef.current = null;
    setBusyTurn(null);
    if (fallbackIndex >= 0) {
      virtualizerNavActiveRef.current = true;
      navigationSupersededRef.current = false;
      activeWriteCauseRef.current = "navigate";
      virtualizer.scrollToIndex(fallbackIndex, { align: "start", behavior: "auto" });
      activeWriteCauseRef.current = null;
      const el = listRef.current;
      if (el !== null) {
        dispatchPolicy(
          { type: "navigate-landed", metrics: scrollMetrics(el) },
          { activeTurn: rows[fallbackIndex]!.turn },
        );
        persistReadingPosition();
      }
    } else {
      dispatchPolicy({ type: "set-navigation-owns", owns: false });
    }
  }, [
    dispatchPolicy,
    firstSeq,
    hasMore,
    historyReady,
    loadingOlder,
    loadThrough,
    persistReadingPosition,
    rows,
    virtualizer,
  ]);

  const navigateToTurn = useCallback(
    (item: TurnRailItem): void => {
      cancelWidthResizeRecovery();
      if (item.anchor.kind === "loaded") {
        cancelPendingNavigation();
        const index = findRowIndexForTurn(rowsRef.current, item.turn, false);
        if (index < 0) return;
        const v = virtualizerRef.current;
        const navPad = 24 + headerInset;
        if (v !== null && v.options.scrollPaddingStart !== navPad) {
          v.setOptions({ ...v.options, scrollPaddingStart: navPad });
        }
        virtualizerNavActiveRef.current = true;
        navigationSupersededRef.current = false;
        dispatchPolicy({ type: "navigate-start" });
        activeWriteCauseRef.current = "navigate";
        virtualizerRef.current?.scrollToIndex(index, { align: "start", behavior: "auto" });
        activeWriteCauseRef.current = null;
        const el = listRef.current;
        if (el !== null) {
          dispatchPolicy(
            { type: "navigate-landed", metrics: scrollMetrics(el) },
            { activeTurn: item.turn },
          );
          persistReadingPosition();
        }
        return;
      }
      if (!inputRef.current.historyReady) return;
      cancelPendingNavigation();
      virtualizerNavActiveRef.current = true;
      navigationSupersededRef.current = false;
      dispatchPolicy({ type: "navigate-start" });
      const jump: PendingTurnJump = {
        turn: item.turn,
        seq: item.anchor.seq,
        settled: false,
        repageHead: null,
      };
      pendingJumpRef.current = jump;
      setBusyTurn(jump.turn);
      void inputRef.current.loadThrough(jump.seq).then(
        () => {
          if (pendingJumpRef.current !== jump) return;
          jump.settled = true;
          // Trigger reconciliation even if rows identity did not change.
          const exactIndex = findRowIndexForTurn(rowsRef.current, jump.turn, false);
          if (exactIndex >= 0) {
            activeWriteCauseRef.current = "navigate";
            virtualizerRef.current?.scrollToIndex(exactIndex, { align: "start", behavior: "auto" });
            activeWriteCauseRef.current = null;
            pendingJumpRef.current = null;
            setBusyTurn(null);
            const el = listRef.current;
            if (el !== null) {
              dispatchPolicy(
                { type: "navigate-landed", metrics: scrollMetrics(el) },
                { activeTurn: jump.turn },
              );
              persistReadingPosition();
            }
          } else {
            publishUiState({});
          }
        },
        () => {
          if (pendingJumpRef.current !== jump) return;
          pendingJumpRef.current = null;
          setBusyTurn(null);
          dispatchPolicy({ type: "set-navigation-owns", owns: false });
        },
      );
    },
    [
      cancelPendingNavigation,
      cancelWidthResizeRecovery,
      dispatchPolicy,
      headerInset,
      persistReadingPosition,
      publishUiState,
    ],
  );

  const revealRowByKey = useCallback(
    (rowKey: string, align: "start" | "center" = "center"): boolean => {
      const idx = rowsRef.current.findIndex((row) => row.key === rowKey);
      if (idx < 0) return false;
      cancelPendingNavigation();
      cancelWidthResizeRecovery();
      const v = virtualizerRef.current;
      const navPad = 24 + headerInset;
      if (v !== null && v.options.scrollPaddingStart !== navPad) {
        v.setOptions({ ...v.options, scrollPaddingStart: navPad });
      }
      virtualizerNavActiveRef.current = true;
      navigationSupersededRef.current = false;
      dispatchPolicy({ type: "navigate-start" });
      activeWriteCauseRef.current = "navigate";
      virtualizerRef.current?.scrollToIndex(idx, { align, behavior: "auto" });
      activeWriteCauseRef.current = null;
      const el = listRef.current;
      if (el !== null) {
        const metrics = scrollMetrics(el);
        dispatchPolicy(
          { type: "navigate-landed", metrics },
          { activeTurn: rowsRef.current[idx]?.turn ?? null },
        );
        persistReadingPosition();
      }
      return true;
    },
    [
      cancelPendingNavigation,
      cancelWidthResizeRecovery,
      dispatchPolicy,
      headerInset,
      persistReadingPosition,
    ],
  );

  const revealResponseAnnotation = useCallback(
    (annotation: DraftResponseAnnotation): boolean => {
      const el = listRef.current;
      const column = columnRef.current;
      const anchor = annotation.anchor;
      if (el === null || column === null || anchor === undefined) return false;
      const located = locateResponseAnnotation(column, anchor, annotation.text);
      if (located === undefined) return false;
      const rect =
        Array.from(located.range.getClientRects()).find(
          (candidate) => candidate.width !== 0 || candidate.height !== 0,
        ) ??
        (() => {
          const fallback = located.range.getBoundingClientRect();
          return fallback.width === 0 && fallback.height === 0 ? undefined : fallback;
        })();
      if (rect === undefined) return false;
      cancelPendingNavigation();
      cancelWidthResizeRecovery();
      const metrics = scrollMetrics(el);
      const viewportTop = el.getBoundingClientRect().top;
      const target = metrics.top + rect.top - viewportTop - metrics.height * 0.3;
      const turnRow = located.host.closest<HTMLElement>("[data-chat-turn]");
      const turnValue = turnRow?.getAttribute("data-chat-turn");
      const turnNumber = turnValue === null || turnValue === undefined ? NaN : Number(turnValue);
      const turn = Number.isSafeInteger(turnNumber) ? turnNumber : null;
      const landed = writeScrollTop(target, "navigate");
      if (landed === null) return false;
      dispatchPolicy({ type: "navigate-landed", metrics: landed }, { activeTurn: turn });
      persistReadingPosition();
      return true;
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
    cachedReadingRef.current = { sessionId: inputRef.current.sessionId, position: null };
    dispatchPolicy(
      { type: "follow-explicit", metrics: landed ?? undefined },
      { activeTurn: latestTurnRef.current },
    );
    inputRef.current.chatScroll.save(null);
  }, [cancelPendingNavigation, cancelWidthResizeRecovery, dispatchPolicy, scrollToEndFollow]);

  return {
    virtualizer,
    listRef,
    columnRef,
    topChromeRef,
    olderSentinelRef: setOlderSentinel,
    headerInset,
    paddingStart,
    paddingEnd,
    scrollMargin: topChromeHeight,
    initialized: uiState.initialized,
    followingTail: uiState.followingTail,
    showReturnButton: uiState.showReturnButton,
    activeTurn: uiState.activeTurn,
    busyTurn,
    registerWideTable: wideTables.register,
    navigateToTurn,
    revealRowByKey,
    revealResponseAnnotation,
    loadEarlier,
    returnToBottom,
  };
}
