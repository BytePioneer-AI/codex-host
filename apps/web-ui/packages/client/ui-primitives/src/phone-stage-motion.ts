/** Motion of the phone chat card, for chrome a shell draws above the page and has to move along. */

export interface PhoneStageFrame {
  /** Card offset and scale; the card scales around the middle of its left edge. */
  readonly x: number;
  readonly scale: number;
  /** Viewport x from which the right panel covers the card, or null when nothing does. */
  readonly coveredFrom: number | null;
}

/** Frames evenly spaced over `duration` ms; a single frame is where the card is now. */
export interface PhoneStageMotion {
  readonly frames: readonly PhoneStageFrame[];
  readonly duration: number;
}

const listeners = new Set<(motion: PhoneStageMotion) => void>();
let latest: PhoneStageMotion | null = null;

export function publishPhoneStageMotion(motion: PhoneStageMotion): void {
  latest = motion;
  for (const listener of listeners) listener(motion);
}

/** Calls `listener` with the current motion, if any, and with every later one. */
export function observePhoneStageMotion(listener: (motion: PhoneStageMotion) => void): () => void {
  listeners.add(listener);
  if (latest !== null) listener(latest);
  return () => {
    listeners.delete(listener);
  };
}
