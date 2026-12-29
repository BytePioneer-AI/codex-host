import {
  createShellResizeDeferrer,
  readResizeObserverBoxSize,
} from "@deepseek-ai/dsh-client-ui-primitives";

/**
 * A live anchor for rewrapping a mounted message. Only row keys and pixel offsets
 * are persisted between sessions. A Range must never outlive its scrollport.
 */
export interface ReadingAnchor {
  readonly row: HTMLElement;
  readonly rowTop: number;
  readonly glyph: Range | null;
  readonly glyphTop: number;
}

function firstVisibleGlyph(row: HTMLElement, top: number): Range | null {
  const doc = row.ownerDocument;
  const walker = doc.createTreeWalker(row, NodeFilter.SHOW_TEXT);
  const range = doc.createRange();
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const text = node as Text;
    if (!text.length || text.parentElement?.closest("[hidden], [aria-hidden=true], button")) {
      continue;
    }
    range.selectNodeContents(text);
    const bounds = range.getBoundingClientRect();
    if (bounds.height === 0 || bounds.bottom <= top + 1 || !text.data.trim()) continue;

    // A single Markdown paragraph can span many screens. Locate the first
    // visible line without measuring each character or changing the selection.
    let lo = 0;
    let hi = text.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      range.setStart(text, mid);
      range.setEnd(text, mid + 1);
      const rect = range.getBoundingClientRect();
      // A sliver of the preceding line can still intersect the viewport.
      if (rect.top + rect.height / 2 > top) hi = mid;
      else lo = mid + 1;
    }
    while (lo < text.length && /\s/u.test(text.data.charAt(lo))) lo++;
    if (lo === text.length) continue;
    range.setStart(text, lo);
    range.setEnd(text, lo + 1);
    const rect = range.getBoundingClientRect();
    if (rect.top + rect.height / 2 > top) return range;
  }
  return null;
}

export function captureReadingAnchor(row: HTMLElement, top: number): ReadingAnchor {
  const rowTop = row.getBoundingClientRect().top - top;
  const glyph = rowTop < -1 ? firstVisibleGlyph(row, top) : null;
  return { row, rowTop, glyph, glyphTop: glyph ? glyph.getBoundingClientRect().top - top : 0 };
}

export function readingAnchorDelta(anchor: ReadingAnchor, top: number): number | null {
  const { row, glyph } = anchor;
  if (!row.isConnected) return null;
  if (glyph && !glyph.collapsed && row.contains(glyph.startContainer)) {
    const rect = glyph.getBoundingClientRect();
    if (rect.height > 0) return rect.top - top - anchor.glyphTop;
  }
  // A streaming Markdown render can replace the text node.
  return row.getBoundingClientRect().top - top - anchor.rowTop;
}

/** Drop cached offscreen row sizes after a column width resize settles. */
export function pruneOffscreenVirtualSizes(
  virtualizer: {
    readonly itemSizeCache: Map<string | number | bigint, number>;
    readonly elementsCache: Map<string | number | bigint, Element>;
  } | null,
  deferredKeys: Set<string | number | bigint>,
): void {
  if (virtualizer === null) return;
  for (const key of virtualizer.itemSizeCache.keys()) {
    if (!virtualizer.elementsCache.has(key)) {
      virtualizer.itemSizeCache.delete(key);
      deferredKeys.delete(key);
    }
  }
}

/**
 * Extract viewport padding-box size (`clientWidth`/`clientHeight`, matching
 * `wideTables` CSS padding deduction) and column border-box width from a
 * ResizeObserver batch, falling back to direct DOM reads when absent.
 */
export function readViewportAndColumnResize(
  entries: readonly ResizeObserverEntry[] | undefined,
  viewportEl: HTMLElement,
  colTarget: HTMLElement,
): {
  readonly viewportHeight: number | null;
  readonly viewportWidth: number | null;
  readonly colWidth: number | null;
} {
  let viewportHeight: number | null = null;
  let viewportWidth: number | null = null;
  let colWidth: number | null = null;
  let sawViewport = entries === undefined;
  let sawCol = entries === undefined;

  if (entries !== undefined) {
    for (const entry of entries) {
      if (entry.target === viewportEl) {
        sawViewport = true;
      }
      if (entry.target === colTarget) {
        sawCol = true;
        const borderBox = readResizeObserverBoxSize(entry, "border-box");
        if (borderBox !== null) {
          colWidth = Math.round(borderBox.inlineSize);
        }
      }
    }
  }

  if (sawViewport) {
    viewportHeight = Math.round(viewportEl.clientHeight);
    viewportWidth = Math.round(viewportEl.clientWidth);
  }
  if (sawCol && colWidth === null) {
    colWidth = Math.round(colTarget.getBoundingClientRect().width);
  }

  return { viewportHeight, viewportWidth, colWidth };
}

/** Extract column border-box block height from a ResizeObserver batch without DOM reads. */
export function readColumnBlockHeight(
  entries: readonly ResizeObserverEntry[] | undefined,
  colTarget: HTMLElement,
): number | null {
  if (entries === undefined) return null;
  let colHeight: number | null = null;
  for (const entry of entries) {
    if (entry.target === colTarget) {
      const box = readResizeObserverBoxSize(entry, "border-box");
      if (box !== null) colHeight = Math.round(box.blockSize);
    }
  }
  return colHeight;
}

/**
 * Debounce width-resize settle work, deferring through an active shell divider
 * drag so offscreen cache pruning and `setSettledWidth` run once on release.
 */
export function createWidthResizeSettler(
  el: Element,
  delayMs: number,
  timerRef: { current: ReturnType<typeof setTimeout> | null },
  onSettle: (width: number) => void,
): {
  schedule(width: number): void;
  dispose(): void;
} {
  let pendingWidth: number | null = null;
  const flush = (): void => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const settled = pendingWidth;
    pendingWidth = null;
    if (settled !== null) onSettle(settled);
  };
  const deferrer = createShellResizeDeferrer(el, flush);
  return {
    schedule(width: number): void {
      pendingWidth = width;
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (deferrer.defer()) return;
      timerRef.current = setTimeout(flush, delayMs);
    },
    dispose(): void {
      deferrer.dispose();
      pendingWidth = null;
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    },
  };
}
