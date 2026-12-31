/**
 * `@tanstack/react-virtual` row-level virtualizer and stable data-index
 * controller for `ReadOnlyChatView` (`conversation.chat.readonly`,
 * `conversation.chat.preview`, and `conversation.chat.readonly.sidechat`).
 *
 * Keeps short transcripts (`<= READ_ONLY_VIRTUALIZE_THRESHOLD` rows) or
 * unbounded scroll hosts in natural direct flow without height collapse,
 * while virtualizing larger transcripts inside bounded scroll containers and
 * pinning active cross-viewport text selection rows via `rangeExtractor`.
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
  defaultRangeExtractor,
  elementScroll,
  measureElement as defaultMeasureElement,
  useVirtualizer,
  type Range,
  type Virtualizer,
} from "@tanstack/react-virtual";
import {
  hasUnseenScrollWrite,
  isIOSWebKitBrowser,
  layoutMotionFor,
  measureVirtualRowHeight,
  createVerticalViewportObserver,
  readResizeObserverBoxSize,
  sessionRowSizeCache,
  useRetainedKeySequence,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { TurnNavigationItem } from "../contract/snapshot.ts";
import { shouldAdjustForRowResize } from "./follow-policy.ts";
import {
  captureReadingAnchor,
  createWidthResizeSettler,
  pruneOffscreenVirtualSizes,
  readingAnchorDelta,
  type ReadingAnchor,
} from "./reading-anchor.ts";
import {
  buildReadOnlyRowIndex,
  clampReadOnlyScrollTop,
  extractReadOnlyVirtualRange,
  findReadOnlyAnchorRowIndex,
  isBoundedScrollElement,
  readReadOnlyRowLayout,
  refineReadOnlyRowScrollPosition,
  refineReadOnlyTurnOffsetScrollPosition,
  resolveReadOnlySelectionRowRange,
  resolveReadOnlyTurnOffsetTarget,
  resolveReadOnlyVisibleRowAtOffset,
  resolveReadOnlyVisibleTurn,
  sameReadOnlySelectionRange,
  shouldVirtualizeReadOnlyRows,
  type ReadOnlyRowIndex,
  type ReadOnlySelectionRange,
  type ReadOnlyTurnScrollOptions,
  type ReadOnlyVisibleRowSnapshot,
} from "./read-only-row-index.ts";
import { estimateChatRowSize, type ChatRowLayout, type ChatVirtualRow } from "./virtual-rows.ts";

export {
  buildReadOnlyRowIndex,
  extractReadOnlyVirtualRange,
  findReadOnlyAnchorRowIndex,
  findReadOnlyTurnRowIndex,
  isBoundedScrollElement,
  matchesReadOnlyTargetElement,
  READ_ONLY_VIRTUALIZE_THRESHOLD,
  readOnlyRowAnchorKey,
  resolveReadOnlyFindTarget,
  resolveReadOnlySelectionRowRange,
  resolveReadOnlyVisibleRowAtOffset,
  resolveReadOnlyVisibleTurn,
  searchReadOnlyRows,
  selectReadOnlyActiveDomMatch,
  shouldHandleReadOnlyFindKeyEvent,
  shouldVirtualizeReadOnlyRows,
  type ReadOnlyFindHitGroup,
  type ReadOnlyFindMatchTarget,
  type ReadOnlyFindResult,
  type ReadOnlyRowIndex,
  type ReadOnlySelectionRange,
  type ReadOnlyTurnRange,
  type ReadOnlyTurnScrollOptions,
  type ReadOnlyVisibleRowSnapshot,
} from "./read-only-row-index.ts";

/** Tight overscan window (4-6) balancing scroll smoothness and DOM footprint. */
export const READ_ONLY_VIRTUAL_OVERSCAN = 5;
/** Matches `.scroll` vertical padding (`padding: 16px ... 36px`) in `ChatView.module.css`. */
export const READ_ONLY_PADDING_START_PX = 16;
export const READ_ONLY_PADDING_END_PX = 36;
const DEFAULT_TURN_TOP_INSET_PX = 24;
const MAX_POST_MOUNT_ALIGN_FRAMES = 4;
const WIDTH_RESIZE_SETTLE_MS = 140;

export interface ReadOnlyScrollController {
  readonly virtualized: boolean;
  readonly rowIndex: ReadOnlyRowIndex;
  readonly virtualizer: Virtualizer<HTMLDivElement, HTMLDivElement>;
  readonly scrollMargin: number;
  readonly totalSize: number;
  getVisibleRowAtOffset(viewportInsetPx?: number): ReadOnlyVisibleRowSnapshot | null;
  getVisibleTurn(turns: readonly TurnNavigationItem[]): number | null;
  scrollToRowIndex(
    index: number,
    options?: {
      readonly insetPx?: number | undefined;
      readonly align?: "start" | "center" | "end" | undefined;
      readonly onAligned?: (() => void) | undefined;
    },
  ): boolean;
  scrollToTurn(turn: number, options?: ReadOnlyTurnScrollOptions): boolean;
  scrollToAnchorKey(
    anchorKey: string,
    offsetFromViewportTop: number,
    options?: { readonly onAligned?: (() => void) | undefined },
  ): boolean;
  scrollToBottom(): void;
  remeasure(): void;
  cancelPendingAlign(): void;
}

export interface UseReadOnlyVirtualizerInput {
  readonly readOnlyId: string;
  readonly rows: readonly ChatVirtualRow[];
  readonly listRef: RefObject<HTMLDivElement | null>;
  readonly columnRef: RefObject<HTMLDivElement | null>;
  readonly topChromeRef: RefObject<HTMLDivElement | null>;
  readonly hasTopChrome: boolean;
  /** Optional ref reporting whether live preview is currently following the bottom tail. */
  readonly isFollowingTailRef?: RefObject<boolean> | undefined;
  /** Optional callback invoked after width-resize settling remeasures offscreen rows. */
  readonly onWidthResize?: (() => void) | undefined;
  /** Optional callback invoked before a non-bottom programmatic jump (`scrollToRowIndex` / `scrollToTurn` / `scrollToAnchorKey`). */
  readonly onProgrammaticScrollStart?: (() => void) | undefined;
  /** Optional callback invoked after post-mount alignment for a programmatic jump completes. */
  readonly onProgrammaticScrollEnd?: (() => void) | undefined;
  /** Optional callback invoked whenever the virtualizer writes `scrollTop` programmatically. */
  readonly onScrollWrite?:
    ((target: number, cause: "follow" | "navigate" | "reflow") => void) | undefined;
}

export function resolveReadOnlyScrollWriteCause(
  options: { readonly adjustments?: number; readonly behavior?: "auto" | "smooth" | "instant" },
  activeCause: "follow" | "navigate" | null,
  isFollowing: boolean | undefined,
): "follow" | "navigate" | "reflow" {
  if (options.adjustments !== undefined) return "reflow";
  return activeCause ?? (isFollowing ? "follow" : "navigate");
}

export function useReadOnlyVirtualizer({
  readOnlyId,
  rows,
  listRef,
  columnRef,
  topChromeRef,
  hasTopChrome,
  isFollowingTailRef,
  onWidthResize,
  onProgrammaticScrollStart,
  onProgrammaticScrollEnd,
  onScrollWrite,
}: UseReadOnlyVirtualizerInput): ReadOnlyScrollController {
  const [boundedScrollHost, setBoundedScrollHost] = useState(true);
  const [topChromeHeight, setTopChromeHeight] = useState(0);
  const [settledWidth, setSettledWidth] = useState<number | null>(null);
  const [pinnedSelection, setPinnedSelection] = useState<ReadOnlySelectionRange | null>(null);

  const virtualized = shouldVirtualizeReadOnlyRows(rows.length, boundedScrollHost);
  const rowIndex = useMemo(() => buildReadOnlyRowIndex(rows), [rows]);

  const rowsRef = useRef(rows);
  const rowIndexRef = useRef(rowIndex);
  const virtualizedRef = useRef(virtualized);
  const readOnlyIdRef = useRef(readOnlyId);
  const onWidthResizeRef = useRef(onWidthResize);
  const onProgrammaticScrollStartRef = useRef(onProgrammaticScrollStart);
  const onProgrammaticScrollEndRef = useRef(onProgrammaticScrollEnd);
  const onScrollWriteRef = useRef(onScrollWrite);
  const activeWriteCauseRef = useRef<"follow" | "navigate" | null>(null);
  const pinnedSelectionRef = useRef<ReadOnlySelectionRange | null>(pinnedSelection);
  rowsRef.current = rows;
  rowIndexRef.current = rowIndex;
  virtualizedRef.current = virtualized;
  readOnlyIdRef.current = readOnlyId;
  onWidthResizeRef.current = onWidthResize;
  onProgrammaticScrollStartRef.current = onProgrammaticScrollStart;
  onProgrammaticScrollEndRef.current = onProgrammaticScrollEnd;
  onScrollWriteRef.current = onScrollWrite;
  pinnedSelectionRef.current = pinnedSelection;

  const deferredMeasureKeysRef = useRef<Set<string | number | bigint>>(new Set());
  const lastColumnWidthRef = useRef<number | null>(null);
  const rowLayoutRef = useRef<ChatRowLayout | null>(null);
  const widthResizeAnchorRef = useRef<ReadingAnchor | null>(null);
  const widthResizeSettleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const alignFrameRef = useRef<number | null>(null);
  const alignTokenRef = useRef(0);
  const virtualizerRef = useRef<Virtualizer<HTMLDivElement, HTMLDivElement> | null>(null);

  const rawRowKeys = useMemo(() => rows.map((row) => row.key), [rows]);
  const stableRowKeys = useRetainedKeySequence(rawRowKeys);

  const getScrollElement = useCallback(() => listRef.current, [listRef]);
  const getItemKey = useCallback(
    (index: number) => {
      const key = stableRowKeys[index];
      return key === undefined ? `${readOnlyId}:${index}` : `${readOnlyId}:${key}`;
    },
    [readOnlyId, stableRowKeys, settledWidth],
  );

  const estimateSize = useCallback((index: number) => {
    const row = rowsRef.current[index];
    if (row === undefined) return 96;
    rowLayoutRef.current ??= readReadOnlyRowLayout(lastColumnWidthRef.current ?? undefined);
    return (
      sessionRowSizeCache.getSize(readOnlyIdRef.current, row.key, lastColumnWidthRef.current) ??
      estimateChatRowSize(row, rowLayoutRef.current)
    );
  }, []);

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

  const rangeExtractor = useCallback(
    (range: Range): number[] =>
      extractReadOnlyVirtualRange(defaultRangeExtractor(range), pinnedSelection, range.count),
    [pinnedSelection],
  );

  const writeDirectScrollTop = useCallback(
    (el: HTMLDivElement, target: number, cause: "follow" | "navigate" | "reflow"): void => {
      const safeTarget = Math.max(0, target);
      onScrollWriteRef.current?.(safeTarget, cause);
      el.scrollTop = safeTarget;
      const landedTop = Math.max(0, el.scrollTop);
      if (Math.abs(landedTop - safeTarget) > 0.5) {
        onScrollWriteRef.current?.(landedTop, cause);
      }
    },
    [],
  );

  const markedElementScroll = useCallback(
    (
      offset: number,
      options: { adjustments?: number; behavior?: "auto" | "smooth" | "instant" },
      instance: Virtualizer<HTMLDivElement, HTMLDivElement>,
    ): void => {
      const target = Math.max(0, offset + (options.adjustments ?? 0));
      const cause = resolveReadOnlyScrollWriteCause(
        options,
        activeWriteCauseRef.current,
        isFollowingTailRef?.current,
      );
      onScrollWriteRef.current?.(target, cause);
      elementScroll(offset, options, instance);
      const landedTop = instance.scrollElement?.scrollTop ?? target;
      if (Math.abs(landedTop - target) > 0.5) {
        onScrollWriteRef.current?.(landedTop, cause);
      }
    },
    [isFollowingTailRef],
  );

  const paddingStart = topChromeHeight > 0 ? 6 : READ_ONLY_PADDING_START_PX;

  const virtualizer = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    count: rows.length,
    enabled: virtualized,
    getScrollElement,
    getItemKey,
    estimateSize,
    measureElement: measureRowElement,
    rangeExtractor,
    lanes: 1,
    gap: 0,
    overscan: READ_ONLY_VIRTUAL_OVERSCAN,
    paddingStart,
    paddingEnd: READ_ONLY_PADDING_END_PX,
    scrollMargin: topChromeHeight,
    scrollPaddingStart: DEFAULT_TURN_TOP_INSET_PX,
    scrollPaddingEnd: READ_ONLY_PADDING_END_PX,
    anchorTo: "end",
    followOnAppend: false,
    scrollEndThreshold: -1,
    scrollToFn: markedElementScroll,
    observeElementRect: createVerticalViewportObserver,
    useCachedMeasurements: false,
    useAnimationFrameWithResizeObserver: false,
    useScrollendEvent: false,
    directDomUpdates: false,
  });

  // Compensate measured row height changes above the viewport when reading
  // history, while never fighting bottom-follow or pushing scrollTop off 0.
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) => {
    if (isFollowingTailRef?.current) return false;
    const offset = instance.scrollOffset ?? 0;
    if (offset <= 0) return false;
    if (
      !shouldAdjustForRowResize({ mode: "released", navigationOwnsPosition: false }, item, offset, {
        isFirstMeasure: !instance.itemSizeCache.has(item.key),
        scrollDirection: instance.scrollDirection,
      })
    ) {
      return false;
    }
    const el = listRef.current;
    const iosHoldingGesture = isIOSWebKitBrowser() && instance.isScrolling;
    if (!iosHoldingGesture) {
      const elementMax = el === null ? 0 : Math.max(0, el.scrollHeight - el.clientHeight);
      const maxOffset =
        typeof (instance as { getMaxScrollOffset?: () => number }).getMaxScrollOffset === "function"
          ? (instance as unknown as { getMaxScrollOffset: () => number }).getMaxScrollOffset()
          : elementMax;
      const holdOffset = el === null ? 0 : maxOffset - elementMax;
      if (hasUnseenScrollWrite(offset - holdOffset, el)) {
        return false;
      }
    }
    return true;
  };

  virtualizerRef.current = virtualizer;

  // Pin virtual rows covered by an active text selection intersecting this read-only column
  // so dragging or copying across viewport boundaries never unmounts the selection anchor.
  useEffect(() => {
    if (!virtualized || typeof document === "undefined") {
      if (pinnedSelectionRef.current !== null) {
        pinnedSelectionRef.current = null;
        setPinnedSelection(null);
      }
      return;
    }

    const syncSelectionPin = (): void => {
      const next = resolveReadOnlySelectionRowRange(
        document.getSelection?.() ?? null,
        columnRef.current,
        rowsRef.current.length,
        pinnedSelectionRef.current?.anchorIndex ?? null,
      );
      if (sameReadOnlySelectionRange(pinnedSelectionRef.current, next)) return;
      pinnedSelectionRef.current = next;
      setPinnedSelection(next);
    };

    syncSelectionPin();
    document.addEventListener("selectionchange", syncSelectionPin);
    return () => {
      document.removeEventListener("selectionchange", syncSelectionPin);
      if (pinnedSelectionRef.current !== null) {
        pinnedSelectionRef.current = null;
        setPinnedSelection(null);
      }
    };
  }, [columnRef, readOnlyId, virtualized]);

  const cancelPendingAlign = useCallback((): void => {
    alignTokenRef.current += 1;
    if (alignFrameRef.current !== null) {
      cancelAnimationFrame(alignFrameRef.current);
      alignFrameRef.current = null;
    }
  }, []);

  // Verify the outer scroll host is actually bounded; degrade cleanly otherwise.
  useLayoutEffect(() => {
    const scroller = listRef.current;
    if (scroller === null) return;
    const bounded = isBoundedScrollElement(scroller);
    setBoundedScrollHost((prev) => (prev === bounded ? prev : bounded));
  }, [listRef, rows.length]);

  // Observe topChrome (banners / Load older button) height for `scrollMargin`.
  useLayoutEffect(() => {
    const chrome = topChromeRef.current;
    if (chrome === null) {
      setTopChromeHeight(0);
      return;
    }
    const readHeight = (entry?: ResizeObserverEntry): number => {
      if (chrome.childElementCount === 0) return 0;
      const box = entry !== undefined ? readResizeObserverBoxSize(entry, "border-box") : null;
      return Math.round(box !== null ? box.blockSize : chrome.getBoundingClientRect().height);
    };
    if (typeof ResizeObserver === "undefined") {
      const next = readHeight();
      setTopChromeHeight((prev) => (prev === next ? prev : next));
      return;
    }
    if (chrome.childElementCount === 0) {
      setTopChromeHeight((prev) => (prev === 0 ? prev : 0));
    }
    const observer = new ResizeObserver((entries) => {
      const next = readHeight(entries.at(-1));
      setTopChromeHeight((prev) => (prev === next ? prev : next));
    });
    observer.observe(chrome);
    return () => observer.disconnect();
  }, [topChromeRef, hasTopChrome, virtualized]);

  // Cancel any in-flight post-mount alignment immediately when the user interacts.
  useEffect(() => {
    const el = listRef.current;
    if (el === null) return;
    const onUserInput = (): void => {
      cancelPendingAlign();
      virtualizerRef.current?.cancelScroll();
      widthResizeAnchorRef.current = null;
    };
    el.addEventListener("wheel", onUserInput, { passive: true });
    el.addEventListener("touchstart", onUserInput, { passive: true });
    el.addEventListener("pointerdown", onUserInput, { passive: true });
    el.addEventListener("keydown", onUserInput, { passive: true });
    return () => {
      el.removeEventListener("wheel", onUserInput);
      el.removeEventListener("touchstart", onUserInput);
      el.removeEventListener("pointerdown", onUserInput);
      el.removeEventListener("keydown", onUserInput);
    };
  }, [listRef, cancelPendingAlign]);

  // Capture a live reading anchor while scrolled up so sidebar width resizes keep
  // the visible line stable, then re-estimate offscreen rows once dragging settles.
  useEffect(() => {
    const el = listRef.current;
    if (el === null || !virtualized) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const motion = layoutMotionFor(el);
    const capture = (): void => {
      clearTimeout(timer);
      const v = virtualizerRef.current;
      if (v === null || isFollowingTailRef?.current || el.scrollTop <= 0) {
        widthResizeAnchorRef.current = null;
        return;
      }
      if (
        (widthResizeSettleTimerRef.current !== null || motion.active) &&
        widthResizeAnchorRef.current
      )
        return;
      const item = v.getVirtualItemForOffset(v.scrollOffset ?? el.scrollTop);
      const rowEl = item && v.elementsCache.get(item.key);
      if (!rowEl?.isConnected) return;
      const top = el.getBoundingClientRect().top;
      const previous = widthResizeAnchorRef.current;
      if (previous?.row === rowEl && !previous.glyph?.collapsed) {
        const delta = readingAnchorDelta(previous, top);
        if (delta !== null && Math.abs(delta) <= 0.5) return;
      }
      widthResizeAnchorRef.current = captureReadingAnchor(rowEl, top);
    };
    const schedule = (): void => {
      clearTimeout(timer);
      timer = setTimeout(capture, 60);
    };
    schedule();
    el.addEventListener("scroll", schedule, { passive: true });
    return () => {
      clearTimeout(timer);
      el.removeEventListener("scroll", schedule);
      widthResizeAnchorRef.current = null;
    };
  }, [listRef, virtualized, readOnlyId, isFollowingTailRef]);

  // Observe column width changes to re-estimate offscreen rows and preserve reading position.
  useLayoutEffect(() => {
    const el = listRef.current;
    const col = columnRef.current;
    if (el === null || typeof ResizeObserver === "undefined") return;
    const colTarget = col ?? el;
    const settler = createWidthResizeSettler(
      el,
      WIDTH_RESIZE_SETTLE_MS,
      widthResizeSettleTimerRef,
      (settled) => {
        if (virtualizedRef.current) {
          pruneOffscreenVirtualSizes(virtualizerRef.current, deferredMeasureKeysRef.current);
          setSettledWidth(settled);
        }
        onWidthResizeRef.current?.();
      },
    );

    const observer = new ResizeObserver((entries) => {
      let nextColWidth: number | null = null;
      for (const entry of entries) {
        if (entry.target === colTarget) {
          const box = readResizeObserverBoxSize(entry, "border-box");
          if (box !== null) nextColWidth = Math.round(box.inlineSize);
        }
      }
      if (nextColWidth === null) {
        nextColWidth = Math.round(colTarget.getBoundingClientRect().width);
      }
      if (nextColWidth <= 0) return;

      const prevWidth = lastColumnWidthRef.current;
      if (prevWidth === nextColWidth) return;
      lastColumnWidthRef.current = nextColWidth;
      rowLayoutRef.current = readReadOnlyRowLayout(nextColWidth);
      if (prevWidth === null) return;

      const anchor = widthResizeAnchorRef.current;
      if (isFollowingTailRef?.current) {
        if (virtualizedRef.current && virtualizerRef.current?.scrollElement) {
          activeWriteCauseRef.current = "follow";
          try {
            virtualizerRef.current.scrollToEnd({ behavior: "auto" });
          } finally {
            activeWriteCauseRef.current = null;
          }
        } else {
          writeDirectScrollTop(el, Math.max(0, el.scrollHeight - el.clientHeight), "follow");
        }
      } else if (anchor && el.scrollTop > 0) {
        const delta = readingAnchorDelta(anchor, el.getBoundingClientRect().top);
        if (delta !== null && Math.abs(delta) > 0.5) {
          writeDirectScrollTop(el, clampReadOnlyScrollTop(el, el.scrollTop + delta), "reflow");
        }
      }

      settler.schedule(nextColWidth);
    });

    observer.observe(colTarget);
    return () => {
      settler.dispose();
      observer.disconnect();
    };
  }, [listRef, columnRef, isFollowingTailRef, writeDirectScrollTop]);

  // Persist measured row heights on unmount and tear down any pending frame/timers.
  useLayoutEffect(() => {
    const id = readOnlyId;
    return () => {
      cancelPendingAlign();
      virtualizerRef.current?.cancelScroll();
      if (widthResizeSettleTimerRef.current !== null) {
        clearTimeout(widthResizeSettleTimerRef.current);
        widthResizeSettleTimerRef.current = null;
      }
      const v = virtualizerRef.current;
      const colWidth =
        lastColumnWidthRef.current ??
        Math.round((columnRef.current ?? listRef.current)?.getBoundingClientRect().width ?? 0);
      if (v !== null && virtualizedRef.current && colWidth > 0) {
        sessionRowSizeCache.capture(id, colWidth, v.itemSizeCache, deferredMeasureKeysRef.current);
      }
      deferredMeasureKeysRef.current.clear();
    };
  }, [readOnlyId, cancelPendingAlign, columnRef, listRef]);

  const schedulePostMountAlign = useCallback(
    (step: () => boolean, onAligned?: () => void): void => {
      cancelPendingAlign();
      const token = alignTokenRef.current;
      if (typeof requestAnimationFrame !== "function") {
        step();
        onAligned?.();
        return;
      }
      let attempts = 0;
      const tick = (): void => {
        alignFrameRef.current = null;
        if (alignTokenRef.current !== token) return;
        attempts += 1;
        const settled = step();
        if (settled || attempts >= MAX_POST_MOUNT_ALIGN_FRAMES) {
          onAligned?.();
          return;
        }
        alignFrameRef.current = requestAnimationFrame(tick);
      };
      alignFrameRef.current = requestAnimationFrame(tick);
    },
    [cancelPendingAlign],
  );

  const getVisibleRowAtOffset = useCallback(
    (viewportInsetPx = 0): ReadOnlyVisibleRowSnapshot | null =>
      resolveReadOnlyVisibleRowAtOffset({
        list: listRef.current,
        column: columnRef.current,
        rowIndex: rowIndexRef.current,
        virtualized: virtualizedRef.current,
        virtualizer: virtualizerRef.current,
        viewportInsetPx,
      }),
    [listRef, columnRef],
  );

  const getVisibleTurn = useCallback(
    (turns: readonly TurnNavigationItem[]): number | null =>
      resolveReadOnlyVisibleTurn({
        scroller: listRef.current,
        column: columnRef.current,
        turns,
        rowIndex: rowIndexRef.current,
        virtualized: virtualizedRef.current,
        virtualizer: virtualizerRef.current,
      }),
    [listRef, columnRef],
  );

  const scrollToRowIndex = useCallback(
    (
      index: number,
      options?: {
        readonly insetPx?: number | undefined;
        readonly align?: "start" | "center" | "end" | undefined;
        readonly onAligned?: (() => void) | undefined;
      },
    ): boolean => {
      const list = listRef.current;
      const v = virtualizerRef.current;
      const currentRows = rowsRef.current;
      if (list === null || index < 0 || index >= currentRows.length) return false;
      const insetPx = options?.insetPx ?? 0;
      const align = options?.align ?? "start";
      const targetRow = currentRows[index]!;
      const finishAlign = (): void => {
        onProgrammaticScrollEndRef.current?.();
        options?.onAligned?.();
      };

      onProgrammaticScrollStartRef.current?.();

      const refineMounted = (): boolean =>
        refineReadOnlyRowScrollPosition({
          list: listRef.current,
          column: columnRef.current,
          virtualizer: virtualizerRef.current,
          virtualized: virtualizedRef.current,
          index,
          row: targetRow,
          align,
          insetPx,
        });

      if (virtualizedRef.current && v !== null && v.scrollElement !== null) {
        if (align === "start" && v.options.scrollPaddingStart !== insetPx) {
          v.setOptions({ ...v.options, scrollPaddingStart: insetPx });
        }
        v.scrollToIndex(index, { align, behavior: "auto" });
        schedulePostMountAlign(refineMounted, finishAlign);
        return true;
      }

      if (refineMounted()) {
        finishAlign();
        return true;
      }
      schedulePostMountAlign(refineMounted, finishAlign);
      return true;
    },
    [listRef, columnRef, schedulePostMountAlign],
  );

  const scrollToTurn = useCallback(
    (turn: number, options?: ReadOnlyTurnScrollOptions): boolean => {
      const list = listRef.current;
      const v = virtualizerRef.current;
      const currentIndex = rowIndexRef.current;
      if (list === null) return false;

      const range = currentIndex.turnRanges.get(turn);
      const fallbackIndex =
        range?.firstIndex ??
        (options?.anchorKey !== undefined
          ? findReadOnlyAnchorRowIndex(currentIndex, options.anchorKey)
          : -1);
      if (fallbackIndex < 0) return false;

      if (options?.offsetInTurnPx !== undefined) {
        const requestedOffset = Math.max(0, options.offsetInTurnPx);
        const firstIndex = range?.firstIndex ?? fallbackIndex;
        const lastIndex = range?.lastIndex ?? fallbackIndex;
        let resolvedTargetIndex = firstIndex;
        let resolvedPadStart = -requestedOffset;
        const finishAlign = (): void => {
          onProgrammaticScrollEndRef.current?.();
          options.onAligned?.();
        };

        onProgrammaticScrollStartRef.current?.();

        if (virtualizedRef.current && v !== null && v.scrollElement !== null) {
          v.getTotalSize();
          const resolved = resolveReadOnlyTurnOffsetTarget(
            v.measurementsCache,
            firstIndex,
            lastIndex,
            requestedOffset,
          );
          resolvedTargetIndex = resolved.targetIndex;
          resolvedPadStart = resolved.scrollPaddingStart;
        }

        const refineTurnOffset = (): boolean =>
          refineReadOnlyTurnOffsetScrollPosition({
            list: listRef.current,
            column: columnRef.current,
            virtualizer: virtualizerRef.current,
            virtualized: virtualizedRef.current,
            rows: rowsRef.current,
            firstIndex,
            lastIndex,
            resolvedTargetIndex,
            resolvedPadStart,
            requestedOffset,
          });

        if (virtualizedRef.current && v !== null && v.scrollElement !== null) {
          if (v.options.scrollPaddingStart !== resolvedPadStart) {
            v.setOptions({ ...v.options, scrollPaddingStart: resolvedPadStart });
          }
          v.scrollToIndex(resolvedTargetIndex, { align: "start", behavior: "auto" });
          schedulePostMountAlign(refineTurnOffset, finishAlign);
          return true;
        }

        if (refineTurnOffset()) {
          finishAlign();
          return true;
        }
        schedulePostMountAlign(refineTurnOffset, finishAlign);
        return true;
      }

      return scrollToRowIndex(fallbackIndex, {
        insetPx: options?.insetPx ?? DEFAULT_TURN_TOP_INSET_PX,
        align: "start",
        onAligned: options?.onAligned,
      });
    },
    [listRef, columnRef, scrollToRowIndex, schedulePostMountAlign],
  );

  const scrollToAnchorKey = useCallback(
    (
      anchorKey: string,
      offsetFromViewportTop: number,
      options?: { readonly onAligned?: (() => void) | undefined },
    ): boolean => {
      const idx = findReadOnlyAnchorRowIndex(rowIndexRef.current, anchorKey);
      if (idx < 0) return false;
      return scrollToRowIndex(idx, {
        insetPx: offsetFromViewportTop,
        align: "start",
        onAligned: options?.onAligned,
      });
    },
    [scrollToRowIndex],
  );

  const scrollToBottom = useCallback((): void => {
    cancelPendingAlign();
    const list = listRef.current;
    if (list === null) return;
    const v = virtualizerRef.current;
    if (
      virtualizedRef.current &&
      v !== null &&
      v.scrollElement !== null &&
      rowsRef.current.length > 0
    ) {
      activeWriteCauseRef.current = "follow";
      try {
        v.scrollToEnd({ behavior: "auto" });
      } finally {
        activeWriteCauseRef.current = null;
      }
      return;
    }
    writeDirectScrollTop(list, Math.max(0, list.scrollHeight - list.clientHeight), "follow");
  }, [cancelPendingAlign, listRef, writeDirectScrollTop]);

  const remeasure = useCallback((): void => {
    const v = virtualizerRef.current;
    if (v === null || !virtualizedRef.current) return;
    for (const key of v.itemSizeCache.keys()) {
      if (!v.elementsCache.has(key)) {
        v.itemSizeCache.delete(key);
        deferredMeasureKeysRef.current.delete(key);
      }
    }
    v.measure();
  }, []);

  const totalSize = virtualized ? virtualizer.getTotalSize() : 0;

  return useMemo<ReadOnlyScrollController>(
    () => ({
      virtualized,
      rowIndex,
      virtualizer,
      scrollMargin: topChromeHeight,
      totalSize,
      getVisibleRowAtOffset,
      getVisibleTurn,
      scrollToRowIndex,
      scrollToTurn,
      scrollToAnchorKey,
      scrollToBottom,
      remeasure,
      cancelPendingAlign,
    }),
    [
      virtualized,
      rowIndex,
      virtualizer,
      topChromeHeight,
      totalSize,
      getVisibleRowAtOffset,
      getVisibleTurn,
      scrollToRowIndex,
      scrollToTurn,
      scrollToAnchorKey,
      scrollToBottom,
      remeasure,
      cancelPendingAlign,
    ],
  );
}
