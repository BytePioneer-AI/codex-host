/**
 * Shared virtualized-transcript DOM helpers: stable key-sequence retention,
 * iOS WebKit detection, editable target guards, and exact fractional CSS px
 * height reads for ResizeObserver-backed virtualizers.
 */
import { useRef } from "react";

export const OLDER_HISTORY_PREFETCH_PX = 600;
export const VIRTUAL_WINDOW_OVERSCAN = 6;

function isSameKeySequence(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * TanStack Virtual rebuilds all row geometry whenever `getItemKey` changes
 * identity. Retain the exact array reference when the ordered key sequence is unchanged.
 */
export function useRetainedKeySequence(itemKeys: readonly string[]): readonly string[] {
  const retainedRef = useRef<readonly string[]>(itemKeys);
  if (!isSameKeySequence(retainedRef.current, itemKeys)) {
    retainedRef.current = itemKeys;
  }
  return retainedRef.current;
}

export function isEditableScrollTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return (
    target.closest(
      'input, textarea, select, [contenteditable="true"], [contenteditable=""], [role="textbox"]',
    ) !== null
  );
}

export function isIOSWebKitBrowser(): boolean {
  if (typeof navigator === "undefined") return false;
  if (/iP(hone|od|ad)/u.test(navigator.userAgent)) return true;
  return navigator.platform === "MacIntel" && navigator.maxTouchPoints > 0;
}

/**
 * Read exact fractional CSS pixel block height from `ResizeObserverEntry.borderBoxSize`
 * or `getBoundingClientRect().height` to avoid subpixel rounding drift on high-DPI displays.
 */
export function measureExactBlockHeight(element: HTMLElement, entry?: ResizeObserverEntry): number {
  const box = entry?.borderBoxSize?.[0];
  if (box) {
    return box.blockSize;
  }
  return element.getBoundingClientRect().height;
}

/**
 * Read the box size from a `ResizeObserverEntry` without touching DOM layout
 * properties (`getBoundingClientRect`, `clientWidth`, or `clientHeight`).
 */
export function readResizeObserverBoxSize(
  entry: ResizeObserverEntry,
  box: "border-box" | "content-box" = "border-box",
): { readonly inlineSize: number; readonly blockSize: number } | null {
  const boxes = box === "content-box" ? entry.contentBoxSize : entry.borderBoxSize;
  const first = boxes?.[0];
  if (first !== undefined) {
    return { inlineSize: first.inlineSize, blockSize: first.blockSize };
  }
  if (box === "content-box" && entry.contentRect !== undefined) {
    return { inlineSize: entry.contentRect.width, blockSize: entry.contentRect.height };
  }
  return null;
}

export interface VirtualRowMeasurerInstance<TElement extends Element = HTMLElement> {
  readonly options: {
    readonly useCachedMeasurements?: boolean;
    readonly getItemKey: (index: number) => string | number | bigint;
    readonly estimateSize: (index: number) => number;
  };
  readonly itemSizeCache: Map<string | number | bigint, number>;
  readonly range?: { readonly startIndex: number; readonly endIndex: number } | null | undefined;
  indexFromElement(element: TElement): number;
}

export interface TopOverscanSyncVirtualizer<
  TElement extends Element = HTMLElement,
> extends VirtualRowMeasurerInstance<TElement> {
  isScrolling: boolean;
  readonly range: { readonly startIndex: number; readonly endIndex: number } | null;
  measureElement: (node: TElement | null) => void;
}

/**
 * Synchronously measure uncached rows mounted above the visible range
 * (`index < range.startIndex`) during active scrolling so normal-flow spacer
 * layouts apply scroll compensation before paint.
 */
export function measureRowWithTopOverscanSync<TElement extends HTMLElement>(
  node: TElement | null,
  instance: TopOverscanSyncVirtualizer<TElement>,
  baseMeasureElement: (node: TElement | null) => void,
  enabled: boolean,
  onSyncStart?: () => void,
  onSyncEnd?: () => void,
): void {
  if (
    !enabled ||
    node === null ||
    !node.isConnected ||
    !instance.isScrolling ||
    instance.range === null
  ) {
    baseMeasureElement(node);
    return;
  }
  const index = instance.indexFromElement(node);
  if (index < 0 || index >= instance.range.startIndex) {
    baseMeasureElement(node);
    return;
  }
  const key = instance.options.getItemKey(index);
  if (instance.itemSizeCache.has(key)) {
    baseMeasureElement(node);
    return;
  }
  onSyncStart?.();
  instance.isScrolling = false;
  try {
    baseMeasureElement(node);
  } finally {
    instance.isScrolling = true;
    onSyncEnd?.();
  }
}

/**
 * Install a stable-identity `measureElement` wrapper once on a virtualizer instance
 * so newly mounted top-overscan rows measure synchronously before paint while
 * preserving the caller's `syncActiveRef` flag for gesture-hold checks.
 */
export function installTopOverscanMeasureSync<TElement extends HTMLElement>(
  instance: TopOverscanSyncVirtualizer<TElement>,
  installedBaseRef: { current: ((node: TElement | null) => void) | null },
  syncActiveRef: { current: boolean },
  isEnabled: () => boolean,
): void {
  if (installedBaseRef.current !== null) return;
  const base = instance.measureElement;
  installedBaseRef.current = base;
  instance.measureElement = (node: TElement | null) => {
    measureRowWithTopOverscanSync(
      node,
      instance,
      base,
      isEnabled(),
      () => {
        syncActiveRef.current = true;
      },
      () => {
        syncActiveRef.current = false;
      },
    );
  };
}

/**
 * Measure a virtualized row without forcing synchronous DOM layout on ref mount,
 * except for uncached top-overscan rows when `syncTopOverscan` is enabled.
 *
 * - ResizeObserver deliveries (`entry !== undefined`): use exact fractional
 *   `borderBoxSize[0].blockSize` and clear any deferred-estimate sentinel so
 *   TanStack Virtual still recognizes the first real measurement (`isFirstMeasure`).
 * - Sync ref-mount callbacks (`entry === undefined`): reuse cached measurements;
 *   when `syncTopOverscan` is true and `index < range.startIndex`, measure the
 *   connected element synchronously so spacer height and scroll compensation land
 *   in the same paint; otherwise defer to `ResizeObserver` via `estimateSize`.
 * - Environments without `ResizeObserver` (e.g. jsdom tests): fall back to
 *   `getBoundingClientRect().height` / `fallback`.
 */
export function measureVirtualRowHeight<TElement extends HTMLElement>(
  element: TElement,
  entry: ResizeObserverEntry | undefined,
  instance: VirtualRowMeasurerInstance<TElement>,
  deferredKeys: Set<string | number | bigint>,
  fallback: () => number,
  options?: { readonly syncTopOverscan?: boolean },
): number {
  if (instance.options.useCachedMeasurements) {
    return fallback();
  }
  const index = instance.indexFromElement(element);
  const key = instance.options.getItemKey(index);
  if (entry !== undefined) {
    if (deferredKeys.delete(key)) {
      // Remove the estimate recorded by TanStack during the deferred ref-mount so
      // `resizeItem` and `shouldAdjustScrollPositionOnItemSizeChange` observe
      // `!instance.itemSizeCache.has(key)` on the first real ResizeObserver delivery.
      instance.itemSizeCache.delete(key);
    }
    const box = entry.borderBoxSize?.[0];
    if (box) {
      return box.blockSize;
    }
    const rectHeight = element.getBoundingClientRect().height;
    return rectHeight > 0 ? rectHeight : fallback();
  }
  const cachedSize = instance.itemSizeCache.get(key);
  if (cachedSize !== undefined) {
    return cachedSize;
  }
  const isTopOverscan =
    options?.syncTopOverscan === true &&
    instance.range != null &&
    index >= 0 &&
    index < instance.range.startIndex;
  if (isTopOverscan && element.isConnected) {
    const rectHeight = element.getBoundingClientRect().height;
    if (rectHeight > 0) {
      return rectHeight;
    }
  }
  if (typeof ResizeObserver !== "undefined") {
    deferredKeys.add(key);
    return instance.options.estimateSize(index);
  }
  const rectHeight = element.getBoundingClientRect().height;
  if (rectHeight > 0) {
    return rectHeight;
  }
  return fallback();
}

/**
 * O(1)-per-char visual line count estimate for markdown text (code fences, tables,
 * headings, and line wraps) used to seed virtualizer estimates before DOM mount.
 */
export function estimateMarkdownVisualLines(text: string, charsPerLine = 68): number {
  if (!text) return 1;
  let lines = 1;
  let col = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 10) {
      lines += 1;
      col = 0;
    } else {
      // CJK / full-width characters occupy roughly 2 Latin columns.
      col += code > 0x2e80 ? 2 : 1;
      if (col >= charsPerLine) {
        lines += 1;
        col = 0;
      }
    }
  }
  return lines;
}
