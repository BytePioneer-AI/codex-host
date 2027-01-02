/** Scroll-like deceleration per millisecond; 0.998 matches the native iOS scroll feel. */
const DECELERATION_RATE = 0.998;
const RUBBER_BAND_CONSTANT = 0.55;

/** Distance (px) a release at `velocity` (px/ms) keeps travelling before it settles. */
export function projectMomentum(velocity: number, decelerationRate = DECELERATION_RATE): number {
  return (velocity * decelerationRate) / (1 - decelerationRate);
}

/** Displayed offset for `overshoot` px past a boundary; resistance grows toward `dimension`. */
export function rubberBand(overshoot: number, dimension: number): number {
  if (overshoot === 0 || dimension <= 0) return 0;
  const distance = Math.abs(overshoot);
  const resisted =
    (distance * dimension * RUBBER_BAND_CONSTANT) / (dimension + RUBBER_BAND_CONSTANT * distance);
  return Math.sign(overshoot) * resisted;
}

/** Keep `value` inside `[min, max]`, resisting instead of stopping hard past either end. */
export function rubberBandClamp(
  value: number,
  min: number,
  max: number,
  dimension: number,
): number {
  if (value < min) return min + rubberBand(value - min, dimension);
  if (value > max) return max + rubberBand(value - max, dimension);
  return value;
}
