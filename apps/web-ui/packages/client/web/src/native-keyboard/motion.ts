/**
 * Keyboard motion math: replaying the system's motion as page offsets.
 * @module @deepseek-ai/dsh-client-web/src/native-keyboard/motion
 */

/** Where the keyboard goes, as sampled by the iOS shell. Insets are px from the full-height bottom. */
export interface KeyboardPath {
  /** Epoch ms of the first sample. */
  readonly startedAt: number;
  readonly duration: number;
  /** Evenly spaced over `duration`; the last one is where the keyboard rests. */
  readonly insets: readonly number[];
}

/**
 * How an element travels with the keyboard. It sits where the page lays it out while the keyboard
 * is at `layout`, and moves up by `ratio` px for every px the keyboard covers beyond that.
 */
export interface KeyboardTravel {
  readonly layout: number;
  readonly ratio: number;
}

/** Ease out the bridge's initial offset over roughly two 60 Hz frames. */
const CATCH_UP_MS = 34;

/** The element's vertical offset with the keyboard at `inset`. */
export function offsetAt(travel: KeyboardTravel, inset: number): number {
  return -travel.ratio * (inset - travel.layout);
}

/** Keyboard inset `elapsed` ms into the path. */
export function insetAt(path: KeyboardPath, elapsed: number): number {
  const { duration, insets } = path;
  const last = insets.length - 1;
  if (last < 1 || duration <= 0 || elapsed >= duration) return insets[last] ?? 0;
  if (elapsed <= 0) return insets[0]!;
  const position = (elapsed / duration) * last;
  const index = Math.floor(position);
  const start = insets[index]!;
  return start + (insets[index + 1]! - start) * (position - index);
}

/**
 * Evenly spaced offsets for the rest of a path that is already `elapsed` ms old. The page hears of
 * it a few frames late; `shown` is where the element still is, and the distance to where it should
 * be closes over {@link CATCH_UP_MS} instead of in one jump.
 */
export function remainingOffsets(
  path: KeyboardPath,
  travel: KeyboardTravel,
  shown: number,
  elapsed: number,
): { readonly duration: number; readonly offsets: readonly number[] } {
  const start = Math.max(0, elapsed);
  const duration = Math.max(0, path.duration - start);
  const at = (time: number): number => offsetAt(travel, insetAt(path, time));
  const end = at(path.duration);
  if (duration === 0) return { duration, offsets: [end] };
  const lag = shown - at(start);
  const steps = Math.max(1, path.insets.length - 1);
  const offsets: number[] = [];
  for (let index = 0; index < steps; index += 1) {
    const time = (duration * index) / steps;
    const late = Math.max(0, 1 - time / CATCH_UP_MS);
    offsets.push(at(start + time) + lag * late * late);
  }
  offsets.push(end);
  return { duration, offsets };
}
