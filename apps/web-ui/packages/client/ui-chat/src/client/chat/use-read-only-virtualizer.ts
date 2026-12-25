/**
 * `@tanstack/react-virtual` row-level virtualizer and stable data-index
 * controller for `ReadOnlyChatView` (`conversation.chat.readonly`,
 * `conversation.chat.preview`, and `conversation.chat.readonly.sidechat`).
 *
 * Keeps short transcripts (`<= READ_ONLY_VIRTUALIZE_THRESHOLD` rows) or
 * unbounded scroll hosts in natural direct flow without height collapse,
 * while virtualizing larger transcripts inside bounded scroll containers.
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
import {
  hasUnseenScrollWrite,
  isIOSWebKitBrowser,
  measureVirtualRowHeight,
  readResizeObserverBoxSize,
  sessionRowSizeCache,
  useRetainedKeySequence,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { TurnNavigationItem } from "../contract/snapshot.ts";
import { captureReadingAnchor, readingAnchorDelta, type ReadingAnchor } from "./reading-anchor.ts";
import { estimateChatRowSize, type ChatRowLayout, type ChatVirtualRow } from "./virtual-rows.ts";

/** Keep small read-only transcripts in natural direct flow with zero virtualization overhead. */
export const READ_ONLY_VIRTUALIZE_THRESHOLD = 16;
/** Tight overscan window (4-6) balancing scroll smoothness and DOM footprint. */
export const READ_ONLY_VIRTUAL_OVERSCAN = 5;
/** Matches `.scroll` vertical padding (`padding: 16px ... 36px`) in `ChatView.module.css`. */
export const READ_ONLY_PADDING_START_PX = 16;
export const READ_ONLY_PADDING_END_PX = 36;
const DEFAULT_TURN_TOP_INSET_PX = 24;
const MAX_POST_MOUNT_ALIGN_FRAMES = 4;
const WIDTH_RESIZE_SETTLE_MS = 140;

export interface ReadOnlyTurnRange {
  readonly turn: number;
  readonly firstIndex: number;
  readonly lastIndex: number;
}

export interface ReadOnlyRowIndex {
  readonly rows: readonly ChatVirtualRow[];
  readonly keyToIndex: ReadonlyMap<string, number>;
  readonly anchorKeyToIndex: ReadonlyMap<string, number>;
  readonly turnRanges: ReadonlyMap<number, ReadOnlyTurnRange>;
}

export interface ReadOnlyVisibleRowSnapshot {
  readonly index: number;
  readonly row: ChatVirtualRow;
  readonly anchorKey: string;
  readonly turn: number | null;
  /** Distance from viewport top to this row's top edge (`rowTop - viewportTop`). */
  readonly offsetFromViewportTop: number;
  /** Distance from viewport top to the first row of `turn`, when `turn !== null`. */
  readonly turnOffsetFromViewportTop?: number | undefined;
}

export interface ReadOnlyTurnScrollOptions {
  /** Desired gap between viewport top and the turn's first row (default 24px). */
  readonly insetPx?: number | undefined;
  /**
   * Optional reading offset inside the turn (positive px scrolled past the turn's start).
   * Clamped to the turn's top if the turn folded shorter than the requested offset.
   */
  readonly offsetInTurnPx?: number | undefined;
  /** Optional navigation anchor key fallback if `turn` is not directly mapped. */
  readonly anchorKey?: string | undefined;
  readonly onAligned?: (() => void) | undefined;
}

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

/**
 * Canonical anchor key matching `data-chat-anchor-key` rendered by `ChatNodeSeat`
 * and `ChatGroupSeat` so model indices and DOM queries speak the same identity.
 */
export function readOnlyRowAnchorKey(row: ChatVirtualRow): string {
  switch (row.kind) {
    case "node":
      return row.groupPart === undefined || row.groupPart === "response"
        ? row.nodeKey
        : JSON.stringify([row.nodeKey, row.groupPart]);
    case "group":
      return `group:${row.groupKey}`;
    default:
      return row.key;
  }
}

/** Build O(1) lookup tables mapping row keys, anchor keys, and Turns to virtual row indices. */
export function buildReadOnlyRowIndex(rows: readonly ChatVirtualRow[]): ReadOnlyRowIndex {
  const keyToIndex = new Map<string, number>();
  const anchorKeyToIndex = new Map<string, number>();
  const turnRanges = new Map<number, { turn: number; firstIndex: number; lastIndex: number }>();

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    keyToIndex.set(row.key, i);
    const anchorKey = readOnlyRowAnchorKey(row);
    if (!anchorKeyToIndex.has(anchorKey)) {
      anchorKeyToIndex.set(anchorKey, i);
    }
    if (!anchorKeyToIndex.has(row.key)) {
      anchorKeyToIndex.set(row.key, i);
    }
    if (row.turn !== null) {
      const existing = turnRanges.get(row.turn);
      if (existing === undefined) {
        turnRanges.set(row.turn, { turn: row.turn, firstIndex: i, lastIndex: i });
      } else {
        existing.lastIndex = i;
      }
    }
  }

  return { rows, keyToIndex, anchorKeyToIndex, turnRanges };
}

/** Resolve the first virtual row index for `turn`, or nearest later turn when `atOrAfter` is set. */
export function findReadOnlyTurnRowIndex(
  rowIndex: ReadOnlyRowIndex,
  turn: number,
  atOrAfter = false,
): number {
  const exact = rowIndex.turnRanges.get(turn);
  if (exact !== undefined) return exact.firstIndex;
  if (!atOrAfter) return -1;
  for (let i = 0; i < rowIndex.rows.length; i += 1) {
    const rowTurn = rowIndex.rows[i]!.turn;
    if (rowTurn !== null && rowTurn >= turn) return i;
  }
  return -1;
}

/** Resolve a virtual row index from either a DOM `data-chat-anchor-key` or virtual `row.key`. */
export function findReadOnlyAnchorRowIndex(rowIndex: ReadOnlyRowIndex, anchorKey: string): number {
  const byAnchor = rowIndex.anchorKeyToIndex.get(anchorKey);
  if (byAnchor !== undefined) return byAnchor;
  return rowIndex.keyToIndex.get(anchorKey) ?? -1;
}

/**
 * Determine whether a scroll element is a real bounded scrollport rather than
 * an unconstrained auto-height container. Non-scrolling overflow (`visible`,
 * `clip`, `hidden`) degrades to direct flow so content is never clipped or
 * collapsed to zero height.
 */
export function isBoundedScrollElement(element: HTMLElement | null): boolean {
  if (element === null) return true;
  if (typeof getComputedStyle !== "function") return true;
  const overflowY = getComputedStyle(element).overflowY;
  if (overflowY === "visible" || overflowY === "clip" || overflowY === "hidden") {
    return false;
  }
  return true;
}

export function shouldVirtualizeReadOnlyRows(
  rowCount: number,
  boundedScrollHost: boolean,
): boolean {
  return boundedScrollHost && rowCount > READ_ONLY_VIRTUALIZE_THRESHOLD;
}

function readRowLayout(width?: number): ChatRowLayout {
  if (typeof window === "undefined") return { width: 420, fontSize: 14, coarsePointer: false };
  const size = document.body?.style.getPropertyValue("--dsh-content-font-size") ?? "";
  return {
    width: width ?? Math.min(640, Math.max(240, window.innerWidth - 64)),
    fontSize: Number.parseFloat(size) || 14,
    coarsePointer: window.matchMedia?.("(pointer: coarse)").matches ?? false,
  };
}

function clampScrollTop(list: HTMLElement, target: number): number {
  const floor = Math.max(0, list.scrollHeight - list.clientHeight);
  return Math.max(0, Math.min(floor, target));
}

function findDirectRowElements(column: HTMLElement): HTMLElement[] {
  const rows: HTMLElement[] = [];
  for (const child of Array.from(column.children)) {
    const el = child as HTMLElement;
    if (el.hidden) continue;
    if (el.hasAttribute("data-virtual-spacer")) continue;
    if (el.hasAttribute("data-index")) {
      const inner = el.firstElementChild as HTMLElement | null;
      if (inner !== null && !inner.hidden) {
        rows.push(inner);
      } else {
        rows.push(el);
      }
      continue;
    }
    rows.push(el);
  }
  return rows;
}

function findMountedRowElement(
  column: HTMLElement | null,
  virtualizer: Virtualizer<HTMLDivElement, HTMLDivElement>,
  virtualized: boolean,
  index: number,
  row: ChatVirtualRow | undefined,
): HTMLElement | null {
  if (column === null || row === undefined) return null;
  if (virtualized) {
    const key = virtualizer.options.getItemKey(index);
    const cached = virtualizer.elementsCache.get(key);
    if (cached !== undefined && cached.isConnected) return cached;
    const byIndex = column.querySelector<HTMLElement>(`:scope > [data-index="${index}"]`);
    if (byIndex !== null) return byIndex;
  }
  const anchorKey = readOnlyRowAnchorKey(row);
  for (const el of findDirectRowElements(column)) {
    if (el.dataset.chatAnchorKey === anchorKey) return el;
  }
  if (row.turn !== null) {
    for (const el of findDirectRowElements(column)) {
      if (Number(el.dataset.chatTurn) === row.turn) return el;
    }
  }
  return null;
}

/**
 * Pure turn resolver using virtualizer geometry when available, falling back to
 * mounted DOM rows for short non-virtualized transcripts.
 */
export function resolveReadOnlyVisibleTurn(params: {
  readonly scroller: HTMLElement | null;
  readonly column: HTMLElement | null;
  readonly turns: readonly TurnNavigationItem[];
  readonly rowIndex: ReadOnlyRowIndex;
  readonly virtualized: boolean;
  readonly virtualizer?: Pick<
    Virtualizer<HTMLDivElement, HTMLDivElement>,
    "scrollOffset" | "getVirtualItemForOffset"
  > | null;
}): number | null {
  const { scroller, column, turns, rowIndex, virtualized, virtualizer } = params;
  if (scroller === null || turns.length === 0) return null;
  const floor = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  if (floor - scroller.scrollTop <= 4) {
    return turns.at(-1)?.turn ?? null;
  }
  const readingInset = Math.min(96, scroller.clientHeight * 0.2);

  if (virtualized && virtualizer && rowIndex.rows.length > 0) {
    const readingY = (virtualizer.scrollOffset ?? scroller.scrollTop) + readingInset;
    const hit = virtualizer.getVirtualItemForOffset(readingY);
    const startIndex = hit?.index ?? 0;
    for (let i = startIndex; i >= 0; i -= 1) {
      const turn = rowIndex.rows[i]?.turn;
      if (turn !== null && turn !== undefined) return turn;
    }
    for (let i = startIndex + 1; i < rowIndex.rows.length; i += 1) {
      const turn = rowIndex.rows[i]?.turn;
      if (turn !== null && turn !== undefined) return turn;
    }
    return turns.at(-1)?.turn ?? null;
  }

  if (column === null) return turns.at(-1)?.turn ?? null;
  const scrollerTop = scroller.getBoundingClientRect().top;
  const readingLine = scrollerTop + readingInset;
  let lastAbove: number | null = null;
  for (const row of findDirectRowElements(column)) {
    const rawTurn = row.dataset.chatTurn;
    if (rawTurn === undefined || rawTurn === "") continue;
    const turn = Number(rawTurn);
    if (!Number.isSafeInteger(turn)) continue;
    const rect = row.getBoundingClientRect();
    if (rect.height <= 0) continue;
    if (rect.top <= readingLine && rect.bottom >= readingLine) {
      return turn;
    }
    if (rect.top <= readingLine) {
      lastAbove = turn;
    } else if (lastAbove !== null) {
      return lastAbove;
    } else {
      return turn;
    }
  }
  return lastAbove ?? turns.at(-1)?.turn ?? null;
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
}: UseReadOnlyVirtualizerInput): ReadOnlyScrollController {
  const [boundedScrollHost, setBoundedScrollHost] = useState(true);
  const [topChromeHeight, setTopChromeHeight] = useState(0);
  const [settledWidth, setSettledWidth] = useState<number | null>(null);

  const virtualized = shouldVirtualizeReadOnlyRows(rows.length, boundedScrollHost);
  const rowIndex = useMemo(() => buildReadOnlyRowIndex(rows), [rows]);

  const rowsRef = useRef(rows);
  const rowIndexRef = useRef(rowIndex);
  const virtualizedRef = useRef(virtualized);
  const readOnlyIdRef = useRef(readOnlyId);
  const onWidthResizeRef = useRef(onWidthResize);
  rowsRef.current = rows;
  rowIndexRef.current = rowIndex;
  virtualizedRef.current = virtualized;
  readOnlyIdRef.current = readOnlyId;
  onWidthResizeRef.current = onWidthResize;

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
    rowLayoutRef.current ??= readRowLayout(lastColumnWidthRef.current ?? undefined);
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

  const paddingStart = topChromeHeight > 0 ? 6 : READ_ONLY_PADDING_START_PX;

  const virtualizer = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    count: rows.length,
    enabled: virtualized,
    getScrollElement,
    getItemKey,
    estimateSize,
    measureElement: measureRowElement,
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
    scrollToFn: elementScroll,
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
    if (item.start >= offset) return false;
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
    const capture = (): void => {
      clearTimeout(timer);
      const v = virtualizerRef.current;
      if (v === null || isFollowingTailRef?.current || el.scrollTop <= 0) {
        widthResizeAnchorRef.current = null;
        return;
      }
      if (widthResizeSettleTimerRef.current !== null && widthResizeAnchorRef.current) return;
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

    const observer = new ResizeObserver((entries) => {
      let nextColWidth: number | null = null;
      let sawCol = false;
      for (const entry of entries) {
        if (entry.target === colTarget) {
          sawCol = true;
          const box = readResizeObserverBoxSize(entry, "border-box");
          if (box !== null) nextColWidth = Math.round(box.inlineSize);
        }
      }
      if (sawCol && nextColWidth === null) {
        nextColWidth = Math.round(colTarget.getBoundingClientRect().width);
      }
      if (nextColWidth === null || nextColWidth <= 0) return;

      const prevWidth = lastColumnWidthRef.current;
      if (prevWidth === nextColWidth) return;
      lastColumnWidthRef.current = nextColWidth;
      rowLayoutRef.current = readRowLayout(nextColWidth);
      if (prevWidth === null) return;

      const anchor = widthResizeAnchorRef.current;
      if (isFollowingTailRef?.current) {
        if (virtualizedRef.current && virtualizerRef.current?.scrollElement) {
          virtualizerRef.current.scrollToEnd({ behavior: "auto" });
        } else {
          el.scrollTop = el.scrollHeight;
        }
      } else if (anchor && el.scrollTop > 0) {
        const delta = readingAnchorDelta(anchor, el.getBoundingClientRect().top);
        if (delta !== null && Math.abs(delta) > 0.5) {
          el.scrollTop = clampScrollTop(el, el.scrollTop + delta);
        }
      }

      if (widthResizeSettleTimerRef.current !== null) {
        clearTimeout(widthResizeSettleTimerRef.current);
      }
      widthResizeSettleTimerRef.current = setTimeout(() => {
        widthResizeSettleTimerRef.current = null;
        const v = virtualizerRef.current;
        if (v !== null && virtualizedRef.current) {
          for (const key of v.itemSizeCache.keys()) {
            if (!v.elementsCache.has(key)) {
              v.itemSizeCache.delete(key);
              deferredMeasureKeysRef.current.delete(key);
            }
          }
          setSettledWidth(nextColWidth);
        }
        onWidthResizeRef.current?.();
      }, WIDTH_RESIZE_SETTLE_MS);
    });

    observer.observe(colTarget);
    return () => {
      observer.disconnect();
      if (widthResizeSettleTimerRef.current !== null) {
        clearTimeout(widthResizeSettleTimerRef.current);
        widthResizeSettleTimerRef.current = null;
      }
    };
  }, [listRef, columnRef, isFollowingTailRef]);

  // Persist measured row heights on unmount and tear down any pending frame/timers.
  useLayoutEffect(() => {
    const id = readOnlyId;
    return () => {
      cancelPendingAlign();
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
    (viewportInsetPx = 0): ReadOnlyVisibleRowSnapshot | null => {
      const list = listRef.current;
      const column = columnRef.current;
      const currentIndex = rowIndexRef.current;
      const v = virtualizerRef.current;
      if (list === null || currentIndex.rows.length === 0) return null;

      if (virtualizedRef.current && v !== null) {
        const scrollTop = v.scrollOffset ?? list.scrollTop;
        const probeOffset = scrollTop + viewportInsetPx;
        const item = v.getVirtualItemForOffset(probeOffset) ?? v.getVirtualItems()[0];
        if (item === undefined) return null;
        const row = currentIndex.rows[item.index];
        if (row === undefined) return null;
        const listTop = list.getBoundingClientRect().top;
        const mounted = findMountedRowElement(column, v, true, item.index, row);
        const offsetFromViewportTop =
          mounted !== null && mounted.getBoundingClientRect().height > 0
            ? mounted.getBoundingClientRect().top - listTop
            : item.start - scrollTop;

        let turnOffsetFromViewportTop: number | undefined;
        if (row.turn !== null) {
          const range = currentIndex.turnRanges.get(row.turn);
          if (range !== undefined) {
            const firstRow = currentIndex.rows[range.firstIndex];
            const firstMounted = findMountedRowElement(column, v, true, range.firstIndex, firstRow);
            if (firstMounted !== null && firstMounted.getBoundingClientRect().height > 0) {
              turnOffsetFromViewportTop = firstMounted.getBoundingClientRect().top - listTop;
            } else {
              const firstMeasure = v.measurementsCache[range.firstIndex];
              if (firstMeasure !== undefined) {
                turnOffsetFromViewportTop = firstMeasure.start - scrollTop;
              }
            }
          }
        }
        return {
          index: item.index,
          row,
          anchorKey: readOnlyRowAnchorKey(row),
          turn: row.turn,
          offsetFromViewportTop,
          ...(turnOffsetFromViewportTop !== undefined ? { turnOffsetFromViewportTop } : {}),
        };
      }

      if (column === null) return null;
      const listTop = list.getBoundingClientRect().top;
      const probeTop = listTop + viewportInsetPx;
      const domRows = findDirectRowElements(column);
      for (const domRow of domRows) {
        const anchorKey = domRow.dataset.chatAnchorKey;
        const rawTurn = domRow.dataset.chatTurn;
        const parsedTurn =
          rawTurn !== undefined && rawTurn !== "" && Number.isFinite(Number(rawTurn))
            ? Number(rawTurn)
            : null;
        if (!anchorKey && parsedTurn === null) continue;
        const bounds = domRow.getBoundingClientRect();
        if (bounds.bottom <= probeTop || bounds.height <= 0) continue;
        const index =
          anchorKey !== undefined
            ? findReadOnlyAnchorRowIndex(currentIndex, anchorKey)
            : parsedTurn !== null
              ? findReadOnlyTurnRowIndex(currentIndex, parsedTurn)
              : -1;
        const row = index >= 0 ? currentIndex.rows[index] : undefined;
        if (row === undefined) continue;
        let turnOffsetFromViewportTop: number | undefined;
        if (parsedTurn !== null) {
          const firstOfTurn =
            domRows.find((candidate) => Number(candidate.dataset.chatTurn) === parsedTurn) ??
            domRow;
          turnOffsetFromViewportTop = firstOfTurn.getBoundingClientRect().top - listTop;
        }
        return {
          index,
          row,
          anchorKey: anchorKey ?? readOnlyRowAnchorKey(row),
          turn: row.turn ?? parsedTurn,
          offsetFromViewportTop: bounds.top - listTop,
          ...(turnOffsetFromViewportTop !== undefined ? { turnOffsetFromViewportTop } : {}),
        };
      }
      return null;
    },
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

      const refineMounted = (): boolean => {
        const el = listRef.current;
        const col = columnRef.current;
        const inst = virtualizerRef.current;
        if (el === null || inst === null) return true;
        const mounted = findMountedRowElement(col, inst, virtualizedRef.current, index, targetRow);
        if (mounted === null) {
          if (virtualizedRef.current && inst.scrollElement !== null) {
            inst.scrollToIndex(index, { align, behavior: "auto" });
          }
          return false;
        }
        const rect = mounted.getBoundingClientRect();
        if (rect.height <= 0) return false;
        const listRect = el.getBoundingClientRect();
        const desiredTop =
          align === "center"
            ? listRect.top + (el.clientHeight - rect.height) / 2
            : align === "end"
              ? listRect.bottom - rect.height - insetPx
              : listRect.top + insetPx;
        const delta = rect.top - desiredTop;
        const nextTop = clampScrollTop(el, el.scrollTop + delta);
        if (Math.abs(nextTop - el.scrollTop) > 0.5) {
          el.scrollTop = nextTop;
          return false;
        }
        return true;
      };

      if (virtualizedRef.current && v !== null && v.scrollElement !== null) {
        if (align === "start" && v.options.scrollPaddingStart !== insetPx) {
          v.setOptions({ ...v.options, scrollPaddingStart: insetPx });
        }
        v.scrollToIndex(index, { align, behavior: "auto" });
        schedulePostMountAlign(refineMounted, options?.onAligned);
        return true;
      }

      if (refineMounted()) {
        options?.onAligned?.();
        return true;
      }
      schedulePostMountAlign(refineMounted, options?.onAligned);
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

      // Reading-position restore within a turn: honor `offsetInTurnPx` unless the
      // turn folded shorter than that offset, in which case fall back to turn start.
      if (options?.offsetInTurnPx !== undefined) {
        const requestedOffset = Math.max(0, options.offsetInTurnPx);
        const firstIndex = range?.firstIndex ?? fallbackIndex;
        const lastIndex = range?.lastIndex ?? fallbackIndex;
        let resolvedTargetIndex = firstIndex;
        let resolvedPadStart = -requestedOffset;

        if (virtualizedRef.current && v !== null && v.scrollElement !== null) {
          v.getTotalSize();
          const firstM = v.measurementsCache[firstIndex];
          const lastM = v.measurementsCache[lastIndex];
          if (firstM !== undefined && lastM !== undefined) {
            const turnHeight = lastM.end - firstM.start;
            if (requestedOffset >= turnHeight) {
              resolvedTargetIndex = firstIndex;
              resolvedPadStart = 0;
            } else {
              const targetAbs = firstM.start + requestedOffset;
              for (let i = firstIndex; i <= lastIndex; i += 1) {
                const m = v.measurementsCache[i];
                if (m !== undefined && m.end > targetAbs) {
                  resolvedTargetIndex = i;
                  resolvedPadStart = -(targetAbs - m.start);
                  break;
                }
              }
            }
          }
        }

        const refineTurnOffset = (): boolean => {
          const el = listRef.current;
          const col = columnRef.current;
          const inst = virtualizerRef.current;
          if (el === null || inst === null) return true;
          const listTop = el.getBoundingClientRect().top;
          const firstRow = rowsRef.current[firstIndex];
          const lastRow = rowsRef.current[lastIndex];
          const firstEl = findMountedRowElement(
            col,
            inst,
            virtualizedRef.current,
            firstIndex,
            firstRow,
          );
          if (firstEl !== null) {
            const firstRect = firstEl.getBoundingClientRect();
            if (firstRect.height <= 0) return false;
            let turnBottom: number | undefined;
            const lastEl =
              lastIndex === firstIndex
                ? firstEl
                : findMountedRowElement(col, inst, virtualizedRef.current, lastIndex, lastRow);
            if (lastEl !== null && lastEl.getBoundingClientRect().height > 0) {
              turnBottom = lastEl.getBoundingClientRect().bottom;
            } else if (virtualizedRef.current) {
              const firstM = inst.measurementsCache[firstIndex];
              const lastM = inst.measurementsCache[lastIndex];
              if (firstM !== undefined && lastM !== undefined) {
                turnBottom = firstRect.top + (lastM.end - firstM.start);
              }
            }
            const readingPoint = firstRect.top + requestedOffset;
            const targetY =
              turnBottom !== undefined && readingPoint >= turnBottom ? firstRect.top : readingPoint;
            const nextTop = clampScrollTop(el, el.scrollTop + (targetY - listTop));
            if (Math.abs(nextTop - el.scrollTop) > 0.5) {
              el.scrollTop = nextTop;
              return false;
            }
            return true;
          }
          // Multi-row turn scrolled deep enough that its first row is above the
          // mounted window: align directly to the mounted target row within the turn.
          if (resolvedTargetIndex !== firstIndex) {
            const targetRow = rowsRef.current[resolvedTargetIndex];
            const targetEl = findMountedRowElement(
              col,
              inst,
              virtualizedRef.current,
              resolvedTargetIndex,
              targetRow,
            );
            if (targetEl === null) {
              if (virtualizedRef.current && inst.scrollElement !== null) {
                inst.scrollToIndex(resolvedTargetIndex, { align: "start", behavior: "auto" });
              }
              return false;
            }
            const targetRect = targetEl.getBoundingClientRect();
            if (targetRect.height <= 0) return false;
            const desiredTop = listTop + resolvedPadStart;
            const nextTop = clampScrollTop(el, el.scrollTop + (targetRect.top - desiredTop));
            if (Math.abs(nextTop - el.scrollTop) > 0.5) {
              el.scrollTop = nextTop;
              return false;
            }
            return true;
          }
          if (virtualizedRef.current && inst.scrollElement !== null) {
            inst.scrollToIndex(firstIndex, { align: "start", behavior: "auto" });
          }
          return false;
        };

        if (virtualizedRef.current && v !== null && v.scrollElement !== null) {
          if (v.options.scrollPaddingStart !== resolvedPadStart) {
            v.setOptions({ ...v.options, scrollPaddingStart: resolvedPadStart });
          }
          v.scrollToIndex(resolvedTargetIndex, { align: "start", behavior: "auto" });
          schedulePostMountAlign(refineTurnOffset, options.onAligned);
          return true;
        }

        if (refineTurnOffset()) {
          options.onAligned?.();
          return true;
        }
        schedulePostMountAlign(refineTurnOffset, options.onAligned);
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
      v.scrollToEnd({ behavior: "auto" });
      return;
    }
    list.scrollTop = list.scrollHeight;
  }, [cancelPendingAlign, listRef]);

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
