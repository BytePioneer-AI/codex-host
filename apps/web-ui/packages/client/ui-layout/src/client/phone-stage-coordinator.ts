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

const SPRING_OMEGA_N = 19;
const SPRING_ZETA = 0.96;
const SPRING_OMEGA_D = SPRING_OMEGA_N * Math.sqrt(1 - SPRING_ZETA * SPRING_ZETA);
const SPRING_SAMPLES = 24;
const SPRING_MIN_SEC = 0.2;
const SPRING_MAX_SEC = 0.38;

let cachedLinearSupport: boolean | null = null;

function supportsLinearEasing(): boolean {
  if (cachedLinearSupport !== null) return cachedLinearSupport;
  try {
    cachedLinearSupport =
      typeof CSS !== "undefined" &&
      typeof CSS.supports === "function" &&
      CSS.supports("animation-timing-function", "linear(0, 1)");
  } catch {
    cachedLinearSupport = false;
  }
  return cachedLinearSupport;
}

/**
 * Compute a velocity-preserving damped spring timing curve (`linear(...)`) for WAAPI
 * drawer/stage transitions, matching iOS spring continuity while falling back cleanly
 * to `PHONE_DRAWER_EASING` when `linear()` is unsupported.
 */
export function computePhoneDrawerSpring(
  width: number,
  fromX: number,
  toX: number,
  vx: number,
): { readonly duration: number; readonly easing: string } {
  const delta = toX - fromX;
  const dist = Math.abs(delta);
  if (width <= 0 || dist < 0.5) {
    return { duration: 0, easing: PHONE_DRAWER_EASING };
  }
  if (!supportsLinearEasing()) {
    return {
      duration: computePhoneDrawerDuration(width, fromX, toX, vx),
      easing: PHONE_DRAWER_EASING,
    };
  }
  // Normalized initial velocity along the travel axis (1/s), clamped to keep settle bounded.
  const v0 = Math.max(-10, Math.min(16, vx / delta));
  const coeffA = -1;
  const coeffB = (v0 - SPRING_ZETA * SPRING_OMEGA_N) / SPRING_OMEGA_D;
  const evalOffset = (t: number): number => {
    const decay = Math.exp(-SPRING_ZETA * SPRING_OMEGA_N * t);
    return decay * (coeffA * Math.cos(SPRING_OMEGA_D * t) + coeffB * Math.sin(SPRING_OMEGA_D * t));
  };
  let settleSec = SPRING_MAX_SEC;
  const stepSec = 0.01;
  for (let t = SPRING_MIN_SEC; t <= SPRING_MAX_SEC; t += stepSec) {
    if (
      Math.abs(evalOffset(t)) < 0.003 &&
      Math.abs(evalOffset(t + 0.02)) < 0.002 &&
      Math.abs(evalOffset(t + 0.04)) < 0.0015
    ) {
      settleSec = t;
      break;
    }
  }
  const points: string[] = ["0"];
  for (let i = 1; i < SPRING_SAMPLES; i += 1) {
    const t = (settleSec * i) / SPRING_SAMPLES;
    const progress = Math.max(-0.02, Math.min(1.02, 1 + evalOffset(t)));
    points.push(String(Math.round(progress * 10000) / 10000));
  }
  points.push("1");
  return {
    duration: Math.round(settleSec * 1000),
    easing: `linear(${points.join(", ")})`,
  };
}

/** Fire a subtle native impact haptic on drawer state snap when running inside the mobile shell. */
export function triggerPhoneDrawerHaptic(
  win: Window | null | undefined = typeof window === "undefined" ? undefined : window,
): void {
  try {
    const haptics = (
      win as
        | (Window & {
            __codexhostMobileHaptics?: { impact?: (style: "light" | "medium" | "heavy") => void };
          })
        | null
        | undefined
    )?.__codexhostMobileHaptics;
    haptics?.impact?.("light");
  } catch {
    // Ignore bridge unavailability or restricted runtimes.
  }
}
