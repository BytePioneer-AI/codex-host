/** Shared motion physics and stage ownership coordination for phone left/right drawers. */

export type PhoneStageOwner = "left" | "right";

export const PHONE_DRAWER_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";
export const PHONE_DRAWER_BASE_DURATION_MS = 240;
export const PHONE_DRAWER_MIN_DURATION_MS = 120;
export const PHONE_DRAWER_MAX_DURATION_MS = 260;
export const PHONE_DRAWER_PARALLAX = 0.24;
export const PHONE_DRAWER_CLOSED_OPACITY = 0.25;
export const PHONE_STAGE_OPEN_SCALE = 0.955;

export interface PhoneStageCoordinator {
  readonly owner: () => PhoneStageOwner | null;
  readonly claim: (owner: PhoneStageOwner, onYield: () => void) => void;
  readonly release: (owner: PhoneStageOwner) => void;
}

export function createPhoneStageCoordinator(): PhoneStageCoordinator {
  let activeOwner: PhoneStageOwner | null = null;
  let yieldActive: (() => void) | null = null;
  return {
    owner: () => activeOwner,
    claim(owner, onYield) {
      if (activeOwner !== null && activeOwner !== owner) {
        const previousYield = yieldActive;
        activeOwner = owner;
        yieldActive = onYield;
        previousYield?.();
        return;
      }
      activeOwner = owner;
      yieldActive = onYield;
    },
    release(owner) {
      if (activeOwner !== owner) return;
      activeOwner = null;
      yieldActive = null;
    },
  };
}

export function computePhoneDrawerDuration(
  width: number,
  fromX: number,
  toX: number,
  vx: number,
): number {
  const dist = Math.abs(toX - fromX);
  if (width <= 0 || dist < 0.5) return 0;
  const ratio = Math.min(1, dist / width);
  const velocityBoost =
    Math.sign(toX - fromX) === Math.sign(vx) ? Math.min(1, Math.abs(vx) / 1400) : 0;
  const base = PHONE_DRAWER_BASE_DURATION_MS * (0.55 + 0.45 * Math.sqrt(ratio));
  const adjusted = base * (1 - 0.35 * velocityBoost);
  return Math.round(
    Math.max(PHONE_DRAWER_MIN_DURATION_MS, Math.min(PHONE_DRAWER_MAX_DURATION_MS, adjusted)),
  );
}
