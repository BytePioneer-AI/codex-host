/**
 * Pure hit-testing geometry for dragging a sidebar session onto the main
 * conversation workspace: left region -> `split-left`, narrow center band ->
 * `center` (open in current pane), right region -> `split-right`.
 */
import { isPointInsideRect, type RectLike } from "./state.ts";

export const SESSION_DRAG_MIME = "application/x-codexhost-session-id";

export type SessionSplitDropZone = "split-left" | "center" | "split-right";

/** Left split hot-zone upper bound as a fraction of workspace width (38%). */
export const SPLIT_LEFT_ZONE_RATIO = 0.38;
/** Right split hot-zone lower bound as a fraction of workspace width (62%, leaving a 24% center band). */
export const SPLIT_RIGHT_ZONE_START_RATIO = 0.62;

/**
 * Compute which drop hot-zone (if any) a dragged sidebar session hits within
 * the main conversation workspace.
 */
export function resolveSessionSplitDropZone(params: {
  readonly clientX: number;
  readonly clientY: number;
  readonly containerRect: RectLike;
  readonly maxPanes: number;
}): SessionSplitDropZone | null {
  const { clientX, clientY, containerRect, maxPanes } = params;
  if (maxPanes < 2) return null;
  if (containerRect.width <= 0 || containerRect.height <= 0) return null;
  if (!isPointInsideRect(clientX, clientY, containerRect)) return null;

  const ratio = (clientX - containerRect.left) / containerRect.width;
  if (ratio < SPLIT_LEFT_ZONE_RATIO) return "split-left";
  if (ratio > SPLIT_RIGHT_ZONE_START_RATIO) return "split-right";
  return "center";
}
