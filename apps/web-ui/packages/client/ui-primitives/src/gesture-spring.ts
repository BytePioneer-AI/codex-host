/**
 * Shared WAAPI `linear(...)` damped-spring curve generator for gesture-driven primitives.
 * Matches iOS velocity handoff and critically/under-damped spring feel without external deps.
 */

export const GESTURE_FALLBACK_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";

export interface SpringCurveOptions {
  /** Angular frequency (rad/s). Higher = snappier. Default 19 (~0.33s response). */
  readonly omegaN?: number | undefined;
  /** Damping ratio. 1.0 = critically damped (no overshoot); ~0.85 = subtle flick bounce. */
  readonly zeta?: number | undefined;
  /** Minimum settle duration in seconds. Default 0.2. */
  readonly minSec?: number | undefined;
  /** Maximum settle duration in seconds. Default 0.42. */
  readonly maxSec?: number | undefined;
  /** Number of `linear()` sample segments. Default 24. */
  readonly samples?: number | undefined;
}

let cachedLinearSupport: boolean | null = null;

export function supportsLinearEasing(): boolean {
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

export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Evaluate a normalized 1D damped spring starting at progress 0 with normalized initial
 * velocity `v0` (1/s along travel axis) settling toward progress 1.
 */
export function evaluateSpringProgress(
  t: number,
  v0: number,
  omegaN: number,
  zeta: number,
): number {
  if (t <= 0) return 0;
  if (zeta >= 0.999) {
    const decay = Math.exp(-omegaN * t);
    const offset = decay * (-1 + (v0 - omegaN) * t);
    return 1 + offset;
  }
  const omegaD = omegaN * Math.sqrt(1 - zeta * zeta);
  const decay = Math.exp(-zeta * omegaN * t);
  const coeffB = (v0 - zeta * omegaN) / omegaD;
  const offset = decay * (-Math.cos(omegaD * t) + coeffB * Math.sin(omegaD * t));
  return 1 + offset;
}

/**
 * Compute a WAAPI `{ duration, easing }` spring curve that hands off `velocityPxPerSec`
 * seamlessly across `deltaPx`. Falls back to `GESTURE_FALLBACK_EASING` when `linear()`
 * is unavailable.
 */
export function computeSpringCurve(
  deltaPx: number,
  velocityPxPerSec: number,
  options?: SpringCurveOptions,
): { readonly duration: number; readonly easing: string } {
  const dist = Math.abs(deltaPx);
  if (dist < 0.5) return { duration: 0, easing: GESTURE_FALLBACK_EASING };

  const omegaN = options?.omegaN ?? 19;
  const zeta = options?.zeta ?? 0.96;
  const minSec = options?.minSec ?? 0.2;
  const maxSec = options?.maxSec ?? 0.42;
  const samples = options?.samples ?? 24;

  if (!supportsLinearEasing()) {
    const speedFactor =
      Math.sign(deltaPx) === Math.sign(velocityPxPerSec)
        ? Math.min(1, Math.abs(velocityPxPerSec) / 1400)
        : 0;
    const ms = Math.round((minSec + (maxSec - minSec) * 0.45 * (1 - 0.35 * speedFactor)) * 1000);
    return { duration: Math.max(120, ms), easing: GESTURE_FALLBACK_EASING };
  }

  const v0 = Math.max(-10, Math.min(16, velocityPxPerSec / deltaPx));
  let settleSec = maxSec;
  for (let t = minSec; t <= maxSec; t += 0.01) {
    const e0 = Math.abs(evaluateSpringProgress(t, v0, omegaN, zeta) - 1);
    const e1 = Math.abs(evaluateSpringProgress(t + 0.02, v0, omegaN, zeta) - 1);
    const e2 = Math.abs(evaluateSpringProgress(t + 0.04, v0, omegaN, zeta) - 1);
    if (e0 < 0.003 && e1 < 0.002 && e2 < 0.0015) {
      settleSec = t;
      break;
    }
  }

  const points: string[] = ["0"];
  for (let i = 1; i < samples; i += 1) {
    const t = (settleSec * i) / samples;
    const progress = Math.max(-0.08, Math.min(1.08, evaluateSpringProgress(t, v0, omegaN, zeta)));
    points.push(String(Math.round(progress * 10000) / 10000));
  }
  points.push("1");

  return {
    duration: Math.round(settleSec * 1000),
    easing: `linear(${points.join(", ")})`,
  };
}
