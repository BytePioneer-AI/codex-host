/**
 * Pure row-index, anchor resolution, turn-visibility, selection row-pinning,
 * and model-level find helpers for `ReadOnlyChatView`.
 */
import type { Virtualizer } from "@tanstack/react-virtual";
import type {
  ConversationGroupedView,
  GroupKey,
} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { ChatNode } from "../contract/chat-nodes.ts";
import type { ChatNodeStore, TurnNavigationItem } from "../contract/snapshot.ts";
import { messageIdOfNode } from "./chat-row-visibility.ts";
import { hasBlockingOverlayAboveConversation } from "./find/find-dom.ts";
import { foldFindQuery } from "./find/find-model.ts";
import type { ChatRowLayout, ChatVirtualRow } from "./virtual-rows.ts";

/** Keep small read-only transcripts in natural direct flow with zero virtualization overhead. */
export const READ_ONLY_VIRTUALIZE_THRESHOLD = 16;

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

export interface ReadOnlySelectionRange {
  readonly start: number;
  readonly end: number;
  readonly anchorIndex: number;
}

export interface ReadOnlyFindHitGroup {
  readonly rowIndex: number;
  readonly rowKey: string;
  readonly anchorKey: string;
  readonly nodeKey: string;
  readonly groupPart?: string | undefined;
  readonly groupKeyToExpand?: GroupKey | undefined;
  readonly seq?: number | undefined;
  readonly messageId?: string | undefined;
  readonly matchCount: number;
}

export interface ReadOnlyFindMatchTarget {
  readonly rowIndex: number;
  readonly rowKey: string;
  readonly anchorKey: string;
  readonly nodeKey: string;
  readonly groupPart?: string | undefined;
  readonly groupKeyToExpand?: GroupKey | undefined;
  readonly seq?: number | undefined;
  readonly messageId?: string | undefined;
  readonly occurrenceInMessage: number;
}

export interface ReadOnlyFindResult {
  readonly hits: readonly ReadOnlyFindHitGroup[];
  readonly totalMatches: number;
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

export function readReadOnlyRowLayout(width?: number): ChatRowLayout {
  if (typeof window === "undefined") return { width: 420, fontSize: 14, coarsePointer: false };
  const size = document.body?.style.getPropertyValue("--dsh-content-font-size") ?? "";
  return {
    width: width ?? Math.min(640, Math.max(240, window.innerWidth - 64)),
    fontSize: Number.parseFloat(size) || 14,
    coarsePointer: window.matchMedia?.("(pointer: coarse)").matches ?? false,
  };
}

export function clampReadOnlyScrollTop(list: HTMLElement, target: number): number {
  const floor = Math.max(0, list.scrollHeight - list.clientHeight);
  return Math.max(0, Math.min(floor, target));
}

export function findDirectReadOnlyRowElements(column: HTMLElement): HTMLElement[] {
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

export function findMountedReadOnlyRowElement(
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
  for (const el of findDirectReadOnlyRowElements(column)) {
    if (el.dataset.chatAnchorKey === anchorKey) return el;
  }
  if (row.turn !== null) {
    for (const el of findDirectReadOnlyRowElements(column)) {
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
  for (const row of findDirectReadOnlyRowElements(column)) {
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

/** Resolve the currently visible row snapshot at `viewportInsetPx` from the viewport top. */
export function resolveReadOnlyVisibleRowAtOffset(params: {
  readonly list: HTMLElement | null;
  readonly column: HTMLElement | null;
  readonly rowIndex: ReadOnlyRowIndex;
  readonly virtualized: boolean;
  readonly virtualizer: Virtualizer<HTMLDivElement, HTMLDivElement> | null;
  readonly viewportInsetPx?: number | undefined;
}): ReadOnlyVisibleRowSnapshot | null {
  const { list, column, rowIndex, virtualized, virtualizer, viewportInsetPx = 0 } = params;
  if (list === null || rowIndex.rows.length === 0) return null;

  if (virtualized && virtualizer !== null) {
    const scrollTop = virtualizer.scrollOffset ?? list.scrollTop;
    const probeOffset = scrollTop + viewportInsetPx;
    const item =
      virtualizer.getVirtualItemForOffset(probeOffset) ?? virtualizer.getVirtualItems()[0];
    if (item === undefined) return null;
    const row = rowIndex.rows[item.index];
    if (row === undefined) return null;
    const listTop = list.getBoundingClientRect().top;
    const mounted = findMountedReadOnlyRowElement(column, virtualizer, true, item.index, row);
    const offsetFromViewportTop =
      mounted !== null && mounted.getBoundingClientRect().height > 0
        ? mounted.getBoundingClientRect().top - listTop
        : item.start - scrollTop;

    let turnOffsetFromViewportTop: number | undefined;
    if (row.turn !== null) {
      const range = rowIndex.turnRanges.get(row.turn);
      if (range !== undefined) {
        const firstRow = rowIndex.rows[range.firstIndex];
        const firstMounted = findMountedReadOnlyRowElement(
          column,
          virtualizer,
          true,
          range.firstIndex,
          firstRow,
        );
        if (firstMounted !== null && firstMounted.getBoundingClientRect().height > 0) {
          turnOffsetFromViewportTop = firstMounted.getBoundingClientRect().top - listTop;
        } else {
          const firstMeasure = virtualizer.measurementsCache[range.firstIndex];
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
  const domRows = findDirectReadOnlyRowElements(column);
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
        ? findReadOnlyAnchorRowIndex(rowIndex, anchorKey)
        : parsedTurn !== null
          ? findReadOnlyTurnRowIndex(rowIndex, parsedTurn)
          : -1;
    const row = index >= 0 ? rowIndex.rows[index] : undefined;
    if (row === undefined) continue;
    let turnOffsetFromViewportTop: number | undefined;
    if (parsedTurn !== null) {
      const firstOfTurn =
        domRows.find((candidate) => Number(candidate.dataset.chatTurn) === parsedTurn) ?? domRow;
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
}

/** Resolve target row index & start padding when restoring an offset inside a multi-row turn. */
export function resolveReadOnlyTurnOffsetTarget(
  measurementsCache: readonly { readonly start: number; readonly end: number }[],
  firstIndex: number,
  lastIndex: number,
  requestedOffset: number,
): { readonly targetIndex: number; readonly scrollPaddingStart: number } {
  const firstM = measurementsCache[firstIndex];
  const lastM = measurementsCache[lastIndex];
  if (firstM === undefined || lastM === undefined) {
    return { targetIndex: firstIndex, scrollPaddingStart: -requestedOffset };
  }
  const turnHeight = lastM.end - firstM.start;
  if (requestedOffset >= turnHeight) {
    return { targetIndex: firstIndex, scrollPaddingStart: 0 };
  }
  const targetAbs = firstM.start + requestedOffset;
  for (let i = firstIndex; i <= lastIndex; i += 1) {
    const m = measurementsCache[i];
    if (m !== undefined && m.end > targetAbs) {
      return { targetIndex: i, scrollPaddingStart: -(targetAbs - m.start) };
    }
  }
  return { targetIndex: firstIndex, scrollPaddingStart: -requestedOffset };
}

/** Post-mount alignment step for a single row index inside `scrollToRowIndex`. */
export function refineReadOnlyRowScrollPosition(params: {
  readonly list: HTMLElement | null;
  readonly column: HTMLElement | null;
  readonly virtualizer: Virtualizer<HTMLDivElement, HTMLDivElement> | null;
  readonly virtualized: boolean;
  readonly index: number;
  readonly row: ChatVirtualRow | undefined;
  readonly align: "start" | "center" | "end";
  readonly insetPx: number;
}): boolean {
  const { list, column, virtualizer, virtualized, index, row, align, insetPx } = params;
  if (list === null || virtualizer === null) return true;
  const mounted = findMountedReadOnlyRowElement(column, virtualizer, virtualized, index, row);
  if (mounted === null) {
    if (virtualized && virtualizer.scrollElement !== null) {
      virtualizer.scrollToIndex(index, { align, behavior: "auto" });
    }
    return false;
  }
  const rect = mounted.getBoundingClientRect();
  if (rect.height <= 0) return false;
  const listRect = list.getBoundingClientRect();
  const desiredTop =
    align === "center"
      ? listRect.top + (list.clientHeight - rect.height) / 2
      : align === "end"
        ? listRect.bottom - rect.height - insetPx
        : listRect.top + insetPx;
  const nextTop = clampReadOnlyScrollTop(list, list.scrollTop + (rect.top - desiredTop));
  if (Math.abs(nextTop - list.scrollTop) > 0.5) {
    list.scrollTop = nextTop;
    return false;
  }
  return true;
}

/** Post-mount alignment step for restoring an `offsetInTurnPx` inside a multi-row turn. */
export function refineReadOnlyTurnOffsetScrollPosition(params: {
  readonly list: HTMLElement | null;
  readonly column: HTMLElement | null;
  readonly virtualizer: Virtualizer<HTMLDivElement, HTMLDivElement> | null;
  readonly virtualized: boolean;
  readonly rows: readonly ChatVirtualRow[];
  readonly firstIndex: number;
  readonly lastIndex: number;
  readonly resolvedTargetIndex: number;
  readonly resolvedPadStart: number;
  readonly requestedOffset: number;
}): boolean {
  const {
    list,
    column,
    virtualizer,
    virtualized,
    rows,
    firstIndex,
    lastIndex,
    resolvedTargetIndex,
    resolvedPadStart,
    requestedOffset,
  } = params;
  if (list === null || virtualizer === null) return true;
  const listTop = list.getBoundingClientRect().top;
  const firstEl = findMountedReadOnlyRowElement(
    column,
    virtualizer,
    virtualized,
    firstIndex,
    rows[firstIndex],
  );
  if (firstEl !== null) {
    const firstRect = firstEl.getBoundingClientRect();
    if (firstRect.height <= 0) return false;
    let turnBottom: number | undefined;
    const lastEl =
      lastIndex === firstIndex
        ? firstEl
        : findMountedReadOnlyRowElement(
            column,
            virtualizer,
            virtualized,
            lastIndex,
            rows[lastIndex],
          );
    if (lastEl !== null && lastEl.getBoundingClientRect().height > 0) {
      turnBottom = lastEl.getBoundingClientRect().bottom;
    } else if (virtualized) {
      const firstM = virtualizer.measurementsCache[firstIndex];
      const lastM = virtualizer.measurementsCache[lastIndex];
      if (firstM !== undefined && lastM !== undefined) {
        turnBottom = firstRect.top + (lastM.end - firstM.start);
      }
    }
    const readingPoint = firstRect.top + requestedOffset;
    const targetY =
      turnBottom !== undefined && readingPoint >= turnBottom ? firstRect.top : readingPoint;
    const nextTop = clampReadOnlyScrollTop(list, list.scrollTop + (targetY - listTop));
    if (Math.abs(nextTop - list.scrollTop) > 0.5) {
      list.scrollTop = nextTop;
      return false;
    }
    return true;
  }
  if (resolvedTargetIndex !== firstIndex) {
    const targetEl = findMountedReadOnlyRowElement(
      column,
      virtualizer,
      virtualized,
      resolvedTargetIndex,
      rows[resolvedTargetIndex],
    );
    if (targetEl === null) {
      if (virtualized && virtualizer.scrollElement !== null) {
        virtualizer.scrollToIndex(resolvedTargetIndex, { align: "start", behavior: "auto" });
      }
      return false;
    }
    const targetRect = targetEl.getBoundingClientRect();
    if (targetRect.height <= 0) return false;
    const desiredTop = listTop + resolvedPadStart;
    const nextTop = clampReadOnlyScrollTop(list, list.scrollTop + (targetRect.top - desiredTop));
    if (Math.abs(nextTop - list.scrollTop) > 0.5) {
      list.scrollTop = nextTop;
      return false;
    }
    return true;
  }
  if (virtualized && virtualizer.scrollElement !== null) {
    virtualizer.scrollToIndex(firstIndex, { align: "start", behavior: "auto" });
  }
  return false;
}

function findRowIndexForDomNode(
  node: Node | null,
  column: HTMLElement,
  rowCount: number,
): number | null {
  if (node === null || !column.contains(node)) return null;
  let current: Element | null =
    node.nodeType === 1 /* Node.ELEMENT_NODE */ ? (node as Element) : node.parentElement;
  while (current !== null && current !== column) {
    const raw = current.getAttribute("data-index");
    if (raw !== null && current.parentElement === column) {
      const parsed = Number(raw);
      if (Number.isInteger(parsed) && parsed >= 0 && parsed < rowCount) {
        return parsed;
      }
      return null;
    }
    current = current.parentElement;
  }
  return null;
}

/**
 * Resolve the virtual row index span covered by a non-collapsed DOM `Selection`
 * intersecting `column`, or `null` when the selection is collapsed or outside `column`.
 */
export function resolveReadOnlySelectionRowRange(
  selection: Pick<
    Selection,
    "isCollapsed" | "rangeCount" | "anchorNode" | "focusNode" | "getRangeAt"
  > | null,
  column: HTMLElement | null,
  rowCount: number,
  previousAnchorIndex: number | null = null,
): ReadOnlySelectionRange | null {
  if (
    selection === null ||
    selection.isCollapsed ||
    selection.rangeCount === 0 ||
    column === null ||
    rowCount <= 0
  ) {
    return null;
  }

  const anchorRow = findRowIndexForDomNode(selection.anchorNode, column, rowCount);
  const focusRow = findRowIndexForDomNode(selection.focusNode, column, rowCount);
  if (anchorRow !== null && focusRow !== null) {
    return {
      start: Math.min(anchorRow, focusRow),
      end: Math.max(anchorRow, focusRow),
      anchorIndex: anchorRow,
    };
  }

  const range = selection.getRangeAt(0);
  let minIdx = Number.POSITIVE_INFINITY;
  let maxIdx = -1;
  for (const child of Array.from(column.children)) {
    const raw = child.getAttribute("data-index");
    if (raw === null) continue;
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed >= rowCount) continue;
    let intersects = false;
    try {
      intersects = range.intersectsNode(child);
    } catch {
      intersects = false;
    }
    if (intersects) {
      if (parsed < minIdx) minIdx = parsed;
      if (parsed > maxIdx) maxIdx = parsed;
    }
  }

  if (maxIdx < 0) return null;
  const fallbackAnchor =
    previousAnchorIndex !== null && previousAnchorIndex >= 0 && previousAnchorIndex < rowCount
      ? previousAnchorIndex
      : null;
  const anchorIndex = anchorRow ?? fallbackAnchor ?? focusRow ?? minIdx;
  return {
    start: Math.min(minIdx, anchorIndex),
    end: Math.max(maxIdx, anchorIndex),
    anchorIndex,
  };
}

/**
 * Merge active selection-pinned row indices into TanStack's `defaultRangeExtractor` output.
 * Always keeps the entire contiguous `[start, end]` span mounted while a non-collapsed drag
 * selection is active so native `Cmd/Ctrl+C` never silently drops unmounted middle rows;
 * all pinned rows unmount immediately as soon as the selection collapses or leaves the view.
 */
export function extractReadOnlyVirtualRange(
  baseIndexes: readonly number[],
  pinnedSelection: ReadOnlySelectionRange | null,
  count: number,
): number[] {
  if (pinnedSelection === null || count <= 0) {
    return [...baseIndexes];
  }

  const clampedStart = Math.max(0, Math.min(count - 1, pinnedSelection.start));
  const clampedEnd = Math.max(clampedStart, Math.min(count - 1, pinnedSelection.end));
  const clampedAnchor = Math.max(0, Math.min(count - 1, pinnedSelection.anchorIndex));

  const merged = new Set<number>(baseIndexes);
  merged.add(clampedAnchor);
  for (let i = clampedStart; i <= clampedEnd; i += 1) {
    merged.add(i);
  }
  return Array.from(merged).sort((a, b) => a - b);
}

export function sameReadOnlySelectionRange(
  left: ReadOnlySelectionRange | null,
  right: ReadOnlySelectionRange | null,
): boolean {
  if (left === right) return true;
  if (left === null || right === null) return false;
  return (
    left.start === right.start && left.end === right.end && left.anchorIndex === right.anchorIndex
  );
}

const MAX_EXTRACT_DEPTH = 5;
const MAX_EXTRACT_CHARS = 200_000;
const SKIPPED_EXTRACT_KEYS = new Set([
  "id",
  "key",
  "kind",
  "type",
  "status",
  "role",
  "seq",
  "anchorSeq",
  "time",
  "turn",
  "step",
  "callId",
  "parentCallId",
  "messageId",
  "sessionId",
  "threadId",
  "mimeType",
  "mediaType",
  "dataUrl",
  "base64",
  "bytes",
  "signature",
]);

function collectVisibleText(
  value: unknown,
  parts: string[],
  budget: { remaining: number },
  depth: number,
  seen: Set<object>,
): void {
  if (budget.remaining <= 0 || depth > MAX_EXTRACT_DEPTH || value === null || value === undefined) {
    return;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) return;
    if (trimmed.length > budget.remaining) {
      parts.push(trimmed.slice(0, budget.remaining));
      budget.remaining = 0;
    } else {
      parts.push(trimmed);
      budget.remaining -= trimmed.length;
    }
    return;
  }
  if (typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      collectVisibleText(item, parts, budget, depth + 1, seen);
      if (budget.remaining <= 0) return;
    }
    return;
  }
  const record = value as Record<string, unknown>;
  for (const [k, v] of Object.entries(record)) {
    if (SKIPPED_EXTRACT_KEYS.has(k)) continue;
    collectVisibleText(v, parts, budget, depth + 1, seen);
    if (budget.remaining <= 0) return;
  }
}

function extractContentBlockText(blocks: readonly unknown[], parts: string[]): void {
  for (const block of blocks) {
    if (block === null || typeof block !== "object") continue;
    const b = block as {
      readonly type?: unknown;
      readonly text?: unknown;
      readonly name?: unknown;
      readonly title?: unknown;
      readonly path?: unknown;
    };
    if (typeof b.text === "string" && b.text.length > 0) {
      parts.push(b.text);
    } else if (b.type === "file" || b.type === "image") {
      if (typeof b.name === "string" && b.name.length > 0) parts.push(b.name);
      if (typeof b.title === "string" && b.title.length > 0) parts.push(b.title);
      if (typeof b.path === "string" && b.path.length > 0) parts.push(b.path);
    }
  }
}

function extractReadOnlyNodeText(node: ChatNode | undefined, groupPart?: string): string {
  if (node === undefined) return "";
  const parts: string[] = [];

  if (
    node.kind === "user" ||
    node.kind === "steering" ||
    node.kind === "context" ||
    node.kind === "turn-trigger"
  ) {
    const data = node.data as { readonly content?: readonly unknown[]; readonly text?: unknown };
    if (Array.isArray(data.content)) {
      extractContentBlockText(data.content, parts);
    }
    if (typeof data.text === "string" && data.text.length > 0) {
      parts.push(data.text);
    }
    return parts.join(" ");
  }

  if (node.kind === "assistant-step") {
    for (const block of node.data.blocks) {
      if (groupPart === "reasoning") {
        if (block.kind === "reasoning" && block.text.length > 0) parts.push(block.text);
        continue;
      }
      if (groupPart === "response") {
        if (block.kind === "text" && block.text.length > 0) parts.push(block.text);
        continue;
      }
      if ((block.kind === "text" || block.kind === "reasoning") && block.text.length > 0) {
        parts.push(block.text);
      } else if (block.kind === "tool-call") {
        if (block.name.length > 0) parts.push(block.name);
        if (block.argsRaw.length > 0) parts.push(block.argsRaw);
      }
    }
    return parts.join(" ");
  }

  if (node.kind === "system-prompt") {
    const text = (node.data as { readonly text?: unknown }).text;
    return typeof text === "string" ? text : "";
  }

  if (node.kind === "turn-process" || node.kind === "turn-tail") {
    return "";
  }

  // Cover tool-call (name, args, output, error, diff, subcalls), command, compaction,
  // manual-compaction, turn-error, turn-max-tokens, model-retry, submitted-plan, question-reply, etc.
  const budget = { remaining: MAX_EXTRACT_CHARS };
  collectVisibleText(node.data, parts, budget, 0, new Set<object>());
  return parts.join(" ");
}

function countNonOverlappingMatches(foldedText: string, foldedQuery: string): number {
  if (foldedQuery.length === 0 || foldedText.length < foldedQuery.length) return 0;
  let count = 0;
  let pos = 0;
  while (pos <= foldedText.length - foldedQuery.length) {
    const idx = foldedText.indexOf(foldedQuery, pos);
    if (idx < 0) break;
    count += 1;
    pos = idx + foldedQuery.length;
  }
  return count;
}

/**
 * Search the complete read-only row model (including currently unmounted rows and
 * collapsed process groups) using folded literal substring matching.
 */
export function searchReadOnlyRows(input: {
  readonly rows: readonly ChatVirtualRow[];
  readonly groupedView: ConversationGroupedView<"chat"> | undefined;
  readonly nodeStore: ChatNodeStore;
  readonly query: string;
}): ReadOnlyFindResult {
  const foldedQuery = foldFindQuery(input.query);
  if (foldedQuery.length === 0) return { hits: [], totalMatches: 0 };

  const hits: ReadOnlyFindHitGroup[] = [];
  let totalMatches = 0;

  for (let rowIndex = 0; rowIndex < input.rows.length; rowIndex += 1) {
    const row = input.rows[rowIndex]!;
    if (row.kind === "node") {
      const node = input.nodeStore.get(row.nodeKey) as ChatNode | undefined;
      const foldedText = foldFindQuery(extractReadOnlyNodeText(node, row.groupPart));
      const matchCount = countNonOverlappingMatches(foldedText, foldedQuery);
      if (matchCount <= 0) continue;
      const messageId = messageIdOfNode(node);
      hits.push({
        rowIndex,
        rowKey: row.key,
        anchorKey: readOnlyRowAnchorKey(row),
        nodeKey: row.nodeKey,
        ...(row.groupPart !== undefined ? { groupPart: row.groupPart } : {}),
        ...(node !== undefined ? { seq: node.anchorSeq } : {}),
        ...(messageId !== undefined ? { messageId } : {}),
        matchCount,
      });
      totalMatches += matchCount;
      continue;
    }

    if (row.kind === "group") {
      const group = input.groupedView?.groupSource(row.groupKey)?.getSnapshot();
      if (group === undefined) continue;
      for (const member of group.members) {
        const node = input.nodeStore.get(member.key) as ChatNode | undefined;
        const foldedText = foldFindQuery(extractReadOnlyNodeText(node, member.groupPart));
        const matchCount = countNonOverlappingMatches(foldedText, foldedQuery);
        if (matchCount <= 0) continue;
        const messageId = messageIdOfNode(node);
        hits.push({
          rowIndex,
          rowKey: row.key,
          anchorKey: readOnlyRowAnchorKey(row),
          nodeKey: member.key,
          ...(member.groupPart !== undefined ? { groupPart: member.groupPart } : {}),
          groupKeyToExpand: row.groupKey,
          ...(node !== undefined ? { seq: node.anchorSeq } : {}),
          ...(messageId !== undefined ? { messageId } : {}),
          matchCount,
        });
        totalMatches += matchCount;
      }
    }
  }

  return { hits, totalMatches };
}

/** Resolve a 0-based flat match index into a specific virtual row and occurrence inside the node. */
export function resolveReadOnlyFindTarget(
  hits: readonly ReadOnlyFindHitGroup[],
  flatIndex: number,
): ReadOnlyFindMatchTarget | null {
  if (flatIndex < 0) return null;
  let remaining = flatIndex;
  for (const hit of hits) {
    if (hit.matchCount <= 0) continue;
    if (remaining < hit.matchCount) {
      return {
        rowIndex: hit.rowIndex,
        rowKey: hit.rowKey,
        anchorKey: hit.anchorKey,
        nodeKey: hit.nodeKey,
        ...(hit.groupPart !== undefined ? { groupPart: hit.groupPart } : {}),
        ...(hit.groupKeyToExpand !== undefined ? { groupKeyToExpand: hit.groupKeyToExpand } : {}),
        ...(hit.seq !== undefined ? { seq: hit.seq } : {}),
        ...(hit.messageId !== undefined ? { messageId: hit.messageId } : {}),
        occurrenceInMessage: remaining,
      };
    }
    remaining -= hit.matchCount;
  }
  return null;
}

/**
 * Check whether a rendered DOM node row matches a read-only find target's exact
 * `(nodeKey, groupPart)` identity so split reasoning/response rows never collide.
 */
export function matchesReadOnlyTargetElement(
  el: Pick<Element, "getAttribute">,
  target: Pick<ReadOnlyFindMatchTarget, "nodeKey" | "groupPart">,
): boolean {
  if (el.getAttribute("data-chat-node-key") !== target.nodeKey) return false;
  const domPart = el.getAttribute("data-chat-group-part") ?? undefined;
  return target.groupPart !== undefined ? domPart === target.groupPart : domPart === undefined;
}

/**
 * Pick the active DOM find match corresponding to `activeTarget`, respecting
 * `nodeKey + groupPart` and avoiding cross-part fallback when `groupPart` is set.
 */
export function selectReadOnlyActiveDomMatch<
  T extends {
    readonly messageEl: Pick<Element, "getAttribute">;
    readonly seq?: number | undefined;
    readonly messageId?: string | undefined;
    readonly occurrenceInMessage: number;
  },
>(matches: readonly T[], activeTarget: ReadOnlyFindMatchTarget): T | null {
  const byExactNode = matches.filter((m) =>
    matchesReadOnlyTargetElement(m.messageEl, activeTarget),
  );
  if (byExactNode.length > 0) {
    return byExactNode[activeTarget.occurrenceInMessage] ?? byExactNode[0] ?? null;
  }
  if (activeTarget.groupPart !== undefined) {
    return null;
  }
  return (
    matches.find(
      (m) =>
        ((activeTarget.messageId !== undefined && m.messageId === activeTarget.messageId) ||
          (activeTarget.seq !== undefined && m.seq === activeTarget.seq)) &&
        m.occurrenceInMessage === activeTarget.occurrenceInMessage,
    ) ??
    matches.find(
      (m) =>
        (activeTarget.messageId !== undefined && m.messageId === activeTarget.messageId) ||
        (activeTarget.seq !== undefined && m.seq === activeTarget.seq),
    ) ??
    null
  );
}

function isDomElement(value: unknown): value is Element {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { readonly nodeType?: unknown }).nodeType === 1
  );
}

/**
 * Decide whether a virtualized `ReadOnlyChatView` should intercept `Cmd/Ctrl+F` or `Escape`.
 * Strictly requires focus, selection, or recent pointer focus inside `frameEl` so the primary
 * `ChatView` find bar is never hijacked.
 */
export function shouldHandleReadOnlyFindKeyEvent(params: {
  readonly event: { readonly defaultPrevented?: boolean; readonly target?: EventTarget | null };
  readonly doc: Document;
  readonly frameEl: HTMLElement | null;
  readonly lastPointerInside: boolean;
  readonly selection?: Pick<Selection, "isCollapsed" | "anchorNode"> | null;
}): boolean {
  const { event, doc, frameEl, lastPointerInside, selection } = params;
  if (event.defaultPrevented === true || frameEl === null) return false;
  if (hasBlockingOverlayAboveConversation(doc)) return false;

  const targetEl = isDomElement(event.target) ? event.target : null;
  const activeEl = isDomElement(doc.activeElement) ? doc.activeElement : null;
  const isInOtherFindScope = (el: Element | null): boolean => {
    if (el === null || frameEl.contains(el)) return false;
    const scope = typeof el.closest === "function" ? el.closest("[data-chat-find-scope]") : null;
    return scope !== null && scope !== frameEl && !frameEl.contains(scope);
  };
  if (isInOtherFindScope(targetEl) || isInOtherFindScope(activeEl)) {
    return false;
  }

  if (
    (targetEl !== null && frameEl.contains(targetEl)) ||
    (activeEl !== null && frameEl.contains(activeEl))
  ) {
    return true;
  }

  const activeInOtherControl =
    activeEl !== null &&
    activeEl !== doc.body &&
    activeEl !== doc.documentElement &&
    !frameEl.contains(activeEl);
  if (activeInOtherControl) {
    return false;
  }

  if (
    selection != null &&
    !selection.isCollapsed &&
    selection.anchorNode !== null &&
    frameEl.contains(selection.anchorNode)
  ) {
    return true;
  }

  return lastPointerInside;
}
