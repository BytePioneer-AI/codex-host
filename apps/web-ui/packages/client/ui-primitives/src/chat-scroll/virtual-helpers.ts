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
  indexFromElement(element: TElement): number;
}

/**
 * Measure a virtualized row without forcing synchronous DOM layout on ref mount.
 *
 * - ResizeObserver deliveries (`entry !== undefined`): use exact fractional
 *   `borderBoxSize[0].blockSize` and clear any deferred-estimate sentinel so
 *   TanStack Virtual still recognizes the first real measurement (`isFirstMeasure`).
 * - Sync ref-mount callbacks (`entry === undefined`): reuse cached measurements,
 *   or when `ResizeObserver` is available, defer to the upcoming batched
 *   `ResizeObserver` delivery by returning `estimateSize(index)` and tracking the
 *   key in `deferredKeys` instead of forcing `getBoundingClientRect()`.
 * - Environments without `ResizeObserver` (e.g. jsdom tests): fall back to
 *   `getBoundingClientRect().height` / `fallback`.
 */
export function measureVirtualRowHeight<TElement extends HTMLElement>(
  element: TElement,
  entry: ResizeObserverEntry | undefined,
  instance: VirtualRowMeasurerInstance<TElement>,
  deferredKeys: Set<string | number | bigint>,
  fallback: () => number,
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
