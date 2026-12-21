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
