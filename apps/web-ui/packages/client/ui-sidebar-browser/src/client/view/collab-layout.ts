/** Pure layout, cursor placement, and dock visibility logic for collaborative browser overlays. */
import type {
  SidebarBrowserControlState,
  SidebarBrowserTargetRect,
} from "@codexhost/shared-contracts/sidebar-browser";

const SMART_DODGE_BOTTOM_THRESHOLD = 0.78;
const SMART_DODGE_WIDE_TARGET_THRESHOLD = 0.55;
const LARGE_TARGET_MIN_WIDTH = 44;
const LARGE_TARGET_MIN_HEIGHT = 24;
const QUADRANT_RIGHT_THRESHOLD = 68;
const QUADRANT_BOTTOM_THRESHOLD = 82;

export type HudDockPlacement = "bottom-center" | "bottom-left" | "bottom-right" | "top-right";

export type CursorPillPlacement = "br" | "bl" | "tr" | "left";

export interface CursorPosition {
  readonly xPct: number;
  readonly yPct: number;
  readonly placement: CursorPillPlacement;
  readonly label: string;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Choose HUD dock placement to stay clear of the active target without covering top page headers:
 * bottom targets trigger a horizontal sidestep (`bottom-left` / `bottom-right`), falling back to
 * a compact `top-right` pill only when a wide target spans across the bottom row (`widthRatio > 0.55`).
 */
export function resolveHudDockPlacement(
  control: SidebarBrowserControlState | undefined,
): HudDockPlacement {
  if (control?.mode !== "agent_driving" || control.targetRect === undefined) {
    return "bottom-center";
  }
  const { x, y, width, height, viewportWidth, viewportHeight } = control.targetRect;
  if (viewportWidth <= 0 || viewportHeight <= 0) return "bottom-center";
  const bottomRatio = (y + height) / viewportHeight;
  if (bottomRatio <= SMART_DODGE_BOTTOM_THRESHOLD) return "bottom-center";

  const centerX = (x + width / 2) / viewportWidth;
  const widthRatio = width / viewportWidth;
  if (widthRatio <= SMART_DODGE_WIDE_TARGET_THRESHOLD) {
    return centerX >= 0.5 ? "bottom-left" : "bottom-right";
  }
  return "top-right";
}

/**
 * Compute a text-avoiding anchor point and four-quadrant pill placement for the virtual cursor.
 * - Large targets (`>= 44x24`) anchor near `(72%, 74%)` so button labels remain unobstructed.
 * - Bottom-right targets (`xPct > 68 && yPct > 82`) shift the anchor to `(16%, 52%)` and swing
 *   the pill cleanly to the left outside the button so zero pixels cover its text.
 */
export function resolveVirtualCursorPosition(
  rect: SidebarBrowserTargetRect,
  label: string,
): CursorPosition {
  const vw = Math.max(1, rect.viewportWidth);
  const vh = Math.max(1, rect.viewportHeight);
  const isLarge = rect.width >= LARGE_TARGET_MIN_WIDTH && rect.height >= LARGE_TARGET_MIN_HEIGHT;

  const provisionalX = clamp(((rect.x + rect.width * (isLarge ? 0.72 : 0.5)) / vw) * 100, 1, 99);
  const provisionalY = clamp(((rect.y + rect.height * (isLarge ? 0.74 : 0.5)) / vh) * 100, 1, 99);

  const isRight = provisionalX > QUADRANT_RIGHT_THRESHOLD;
  const isBottom = provisionalY > QUADRANT_BOTTOM_THRESHOLD;

  if (isRight && isBottom) {
    const xPct = isLarge ? clamp(((rect.x + rect.width * 0.16) / vw) * 100, 1, 99) : provisionalX;
    const yPct = isLarge ? clamp(((rect.y + rect.height * 0.52) / vh) * 100, 1, 99) : provisionalY;
    return { xPct, yPct, placement: "left", label };
  }

  const placement: CursorPillPlacement = isRight ? "bl" : isBottom ? "tr" : "br";
  return { xPct: provisionalX, yPct: provisionalY, placement, label };
}

/**
 * Hide the composer dock whenever the right sidebar is expanded and already showing
 * the active collaborative browser tab, preventing duplicate takeover controls on screen.
 */
export function shouldHideControlDock(params: {
  readonly isSidebarExpanded: boolean;
  readonly activeTabId: string | undefined;
  readonly boundTabId: string | undefined;
}): boolean {
  return (
    params.isSidebarExpanded &&
    params.activeTabId !== undefined &&
    params.boundTabId !== undefined &&
    params.activeTabId === params.boundTabId
  );
}
