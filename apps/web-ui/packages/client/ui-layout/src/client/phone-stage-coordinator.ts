/** Shared stage geometry and ownership coordination for phone left/right drawers. */

export type PhoneStageOwner = "left" | "right";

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
