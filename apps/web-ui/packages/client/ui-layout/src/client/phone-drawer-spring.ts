/** Spring and edge-resistance math for phone drawer motion; positions in px, velocities in px/s. */
import { rubberBand } from "@deepseek-ai/dsh-client-ui-primitives";

const NATURAL_FREQUENCY = 19;
const DAMPING_RATIO = 0.96;
const DECAY = NATURAL_FREQUENCY * DAMPING_RATIO;
const DAMPED_FREQUENCY = NATURAL_FREQUENCY * Math.sqrt(1 - DAMPING_RATIO * DAMPING_RATIO);
const MIN_DURATION_MS = 200;
const MAX_DURATION_MS = 600;
const SETTLED_PX = 0.75;
const SAMPLE_INTERVAL_MS = 16;
/** Launch speed toward the target per px left to travel; anything faster would shoot past it. */
const MAX_APPROACH_RATE = 16;

export interface PhoneDrawerMotion {
  readonly x: number;
  readonly velocity: number;
}

export interface PhoneDrawerSpring {
  readonly duration: number;
  /** Evenly spaced positions from launch to rest. */
  readonly positions: readonly number[];
  readonly at: (elapsedMs: number) => PhoneDrawerMotion;
}

/**
 * Near-critically damped spring that leaves `from` at its current velocity, including when that
 * velocity still points away from `to`. Play `positions` as keyframes rather than through a
 * `linear()` easing: WebKit runs `linear()` animations on the main thread, where a session switch
 * freezes them.
 */
export function createPhoneDrawerSpring(from: PhoneDrawerMotion, to: number): PhoneDrawerSpring {
  const offset = from.x - to;
  const approaching = offset * from.velocity < 0;
  const velocity = approaching
    ? Math.sign(from.velocity) *
      Math.min(Math.abs(from.velocity), Math.abs(offset) * MAX_APPROACH_RATE)
    : from.velocity;
  const sine = (velocity + DECAY * offset) / DAMPED_FREQUENCY;
  const settledMs = (Math.log(Math.hypot(offset, sine) / SETTLED_PX) / DECAY) * 1000;
  const duration = Math.round(
    Math.min(
      MAX_DURATION_MS,
      Math.max(MIN_DURATION_MS, Number.isFinite(settledMs) ? settledMs : 0),
    ),
  );
  const at = (elapsedMs: number): PhoneDrawerMotion => {
    if (elapsedMs >= duration) return { x: to, velocity: 0 };
    const t = Math.max(0, elapsedMs) / 1000;
    const decay = Math.exp(-DECAY * t);
    const cos = Math.cos(DAMPED_FREQUENCY * t);
    const sin = Math.sin(DAMPED_FREQUENCY * t);
    return {
      x: to + decay * (offset * cos + sine * sin),
      velocity:
        decay *
        ((DAMPED_FREQUENCY * sine - DECAY * offset) * cos -
          (DAMPED_FREQUENCY * offset + DECAY * sine) * sin),
    };
  };
  const steps = Math.ceil(duration / SAMPLE_INTERVAL_MS);
  const positions = Array.from({ length: steps + 1 }, (_, i) => at((duration * i) / steps).x);
  return { duration, positions, at };
}

/** Finger travel past an edge that `rubberBand` shows as `offset`, so a grab mid-settle stays put. */
export function rubberBandTravel(offset: number, dimension: number): number {
  const limit = rubberBand(dimension, dimension);
  const stretch = Math.abs(offset);
  if (stretch === 0 || stretch >= dimension) return offset;
  const gain = limit / (dimension - limit);
  return (Math.sign(offset) * stretch * dimension) / (gain * (dimension - stretch));
}
