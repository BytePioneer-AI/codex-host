/** Pure hit-test helper for recovering sidebar row hover under a stationary pointer. */

export interface HoverPoint {
  readonly x: number;
  readonly y: number;
}

/**
 * Re-hit-tests the row currently resting under a stationary hover pointer after
 * a list mutation or FLIP settle, ignoring empty placeholders, overlays outside
 * the list, and rows that are still animating.
 */
export function resolveHoveredRowAtPoint(
  list: HTMLElement | null,
  point: HoverPoint | null,
  movements: ReadonlyMap<HTMLElement, Animation>,
): HTMLElement | null {
  if (list === null || point === null || typeof document.elementFromPoint !== "function") {
    return null;
  }
  const hit = document.elementFromPoint(point.x, point.y);
  if (hit === null || !list.contains(hit)) return null;
  const row = hit.closest<HTMLElement>("[data-row-key]");
  if (row === null || !list.contains(row)) return null;
  const key = row.dataset.rowKey;
  if (key === undefined || key === "empty" || key.startsWith("empty:")) return null;
  if (movements.has(row)) return null;
  return row;
}

/**
 * Returns true while the pointer is crossing the narrow inter-row gap bordering
 * the currently hovered row, so 1px spacing does not tear down and re-trigger
 * the glide highlight capsule.
 */
export function isPointerInRowGap(
  hoveredRow: HTMLElement | null,
  point: HoverPoint | null,
  tolerancePx = 4,
): boolean {
  if (hoveredRow === null || point === null || !hoveredRow.isConnected) return false;
  const rect = hoveredRow.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  return (
    point.x >= rect.left &&
    point.x <= rect.right &&
    point.y >= rect.top - tolerancePx &&
    point.y <= rect.bottom + tolerancePx
  );
}
