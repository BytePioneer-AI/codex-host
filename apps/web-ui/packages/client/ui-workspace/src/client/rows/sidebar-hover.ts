/** Pure hit-test helpers for recovering and holding sidebar row hover across gaps and scrolls. */

export interface HoverPoint {
  readonly x: number;
  readonly y: number;
}

export interface HoverGraceOptions {
  /** Maximum vertical distance between adjacent visible rows treated as a crossable gap. */
  readonly maxSectionGapPx?: number;
  /** Maximum horizontal allowance into the trailing scrollbar gutter right of the row. */
  readonly maxRightGutterPx?: number;
}

const DEFAULT_MAX_SECTION_GAP_PX = 24;
const DEFAULT_MAX_RIGHT_GUTTER_PX = 24;
export const SCROLLING_ATTR_IDLE_MS = 900;

/**
 * Sets `data-scrolling="true"` idempotently on a scroll container so repeated
 * scroll events do not re-invalidate descendant attribute selectors, and clears
 * the attribute after `idleMs` of scroll inactivity.
 */
export function markScrollContainerScrolling(
  node: HTMLElement,
  previousTimer: number | undefined,
  idleMs = SCROLLING_ATTR_IDLE_MS,
): number {
  if (node.dataset.scrolling !== "true") node.dataset.scrolling = "true";
  window.clearTimeout(previousTimer);
  return window.setTimeout(() => {
    if (node.dataset.scrolling !== undefined) delete node.dataset.scrolling;
  }, idleMs);
}

function isHoverableRowKey(key: string | undefined): boolean {
  return key !== undefined && key !== "empty" && !key.startsWith("empty:");
}

function hasVisibleRect(rect: DOMRect): boolean {
  return rect.width > 0 && rect.height > 0;
}

/**
 * Re-hit-tests the row currently resting under a stationary hover pointer after
 * a list mutation, scroll, or FLIP settle, ignoring empty placeholders, overlays
 * outside the list, and rows that are still animating.
 */
export function resolveHoveredRowAtPoint(
  list: HTMLElement | null,
  point: HoverPoint | null,
  movements: Pick<ReadonlySet<HTMLElement>, "has">,
): HTMLElement | null {
  if (list === null || point === null || typeof document.elementFromPoint !== "function") {
    return null;
  }
  const hit = document.elementFromPoint(point.x, point.y);
  if (hit === null || !list.contains(hit)) return null;
  const row = hit.closest<HTMLElement>("[data-row-key]");
  if (row === null || !list.contains(row)) return null;
  if (!isHoverableRowKey(row.dataset.rowKey)) return null;
  if (movements.has(row)) return null;
  return row;
}

/**
 * Returns true while the pointer is crossing a narrow inter-row or section gap
 * between two adjacent visible rows (such as the 12px pinned section gap), or
 * briefly grazing the trailing scrollbar gutter directly right of the hovered
 * row inside the tree container.
 *
 * Returns false in open whitespace above the first row, below the last row, or
 * outside the row's horizontal bounds so hover clears cleanly without lingering.
 */
export function isPointerInHoverGraceZone(
  list: HTMLElement | null,
  hoveredRow: HTMLElement | null,
  point: HoverPoint | null,
  options?: HoverGraceOptions,
): boolean {
  if (
    list === null ||
    hoveredRow === null ||
    point === null ||
    !hoveredRow.isConnected ||
    !list.contains(hoveredRow)
  ) {
    return false;
  }
  const rowRect = hoveredRow.getBoundingClientRect();
  const listRect = list.getBoundingClientRect();
  if (!hasVisibleRect(rowRect) || !hasVisibleRect(listRect)) return false;

  const maxSectionGapPx = options?.maxSectionGapPx ?? DEFAULT_MAX_SECTION_GAP_PX;
  const maxRightGutterPx = options?.maxRightGutterPx ?? DEFAULT_MAX_RIGHT_GUTTER_PX;
  const rightBound = Math.min(listRect.right, rowRect.right + maxRightGutterPx);
  if (point.x < rowRect.left || point.x > rightBound) return false;

  // Grazing the trailing scrollbar gutter (or an unkeyed sliver inside the row's vertical band).
  if (point.y >= rowRect.top && point.y <= rowRect.bottom) {
    return true;
  }

  const below = point.y > rowRect.bottom;
  if (below && point.y > rowRect.bottom + maxSectionGapPx) return false;
  if (!below && point.y < rowRect.top - maxSectionGapPx) return false;

  if (typeof list.querySelectorAll !== "function") return false;
  const rows = list.querySelectorAll<HTMLElement>("[data-row-key]");
  let hoveredIndex = -1;
  for (let index = 0; index < rows.length; index += 1) {
    if (rows[index] === hoveredRow) {
      hoveredIndex = index;
      break;
    }
  }
  if (hoveredIndex === -1) return false;

  const step = below ? 1 : -1;
  for (let index = hoveredIndex + step; index >= 0 && index < rows.length; index += step) {
    const neighbor = rows[index]!;
    if (!isHoverableRowKey(neighbor.dataset.rowKey)) continue;
    const neighborRect = neighbor.getBoundingClientRect();
    if (!hasVisibleRect(neighborRect)) continue;
    if (below) {
      return (
        neighborRect.top >= rowRect.bottom &&
        neighborRect.top - rowRect.bottom <= maxSectionGapPx &&
        point.y <= neighborRect.top
      );
    }
    return (
      rowRect.top >= neighborRect.bottom &&
      rowRect.top - neighborRect.bottom <= maxSectionGapPx &&
      point.y >= neighborRect.bottom
    );
  }
  return false;
}
