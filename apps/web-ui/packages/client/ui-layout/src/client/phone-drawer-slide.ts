/** Plays one drawer transition across every surface that moves with it. */
import { createPhoneDrawerSpring, type PhoneDrawerMotion } from "./phone-drawer-spring.ts";

const REDUCED_MOTION_FADE_MS = 140;
/** A throttled tab can withhold `finish`; the fallback waits this long past the expected end. */
const SETTLE_GRACE_MS = 90;
const SETTLE_EXTENSIONS = 4;

/** Keyframes of one surface; a function paints it for a drawer position along the spring. */
export interface PhoneDrawerSurface {
  readonly element: Element;
  readonly frame: (x: number) => Keyframe;
}

export interface PhoneDrawerFade {
  readonly element: Element;
  readonly keyframes: Keyframe[];
}

export interface PhoneDrawerSlide {
  readonly target: number;
  /** Position and velocity on screen right now. */
  readonly motion: () => PhoneDrawerMotion;
  readonly cancel: () => void;
}

export function canAnimatePhoneDrawer(...elements: readonly Element[]): boolean {
  return elements.every((element) => typeof element.animate === "function");
}

function play(
  tracks: readonly PhoneDrawerFade[],
  duration: number,
  onSettled: () => void,
): { readonly elapsed: () => number; readonly cancel: () => void } {
  const animations = tracks.map(({ element, keyframes }) => element.animate(keyframes, duration));
  const lead = animations[0];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const elapsed = () => Number(lead?.currentTime ?? 0);
  const cancel = () => {
    clearTimeout(timer);
    if (lead !== undefined) lead.onfinish = null;
    for (const animation of animations) animation.cancel();
  };
  const settle = () => {
    cancel();
    onSettled();
  };
  // A busy main thread can start the compositor late, so the fallback trusts the animation clock
  // before cutting a slide that is still on screen.
  let extensions = SETTLE_EXTENSIONS;
  const expire = () => {
    const remaining = duration - elapsed();
    if (remaining <= 0 || extensions === 0) return settle();
    extensions -= 1;
    timer = setTimeout(expire, remaining + SETTLE_GRACE_MS);
  };
  if (lead !== undefined) lead.onfinish = settle;
  timer = setTimeout(expire, duration + SETTLE_GRACE_MS);
  return { elapsed, cancel };
}

/** Spring from the current motion to `target`; the first surface keeps the clock. */
export function slidePhoneDrawer(
  from: PhoneDrawerMotion,
  target: number,
  surfaces: readonly PhoneDrawerSurface[],
  onSettled: () => void,
): PhoneDrawerSlide & { readonly positions: readonly number[]; readonly duration: number } {
  const { duration, positions, at } = createPhoneDrawerSpring(from, target);
  const { elapsed, cancel } = play(
    surfaces.map(({ element, frame }) => ({ element, keyframes: positions.map(frame) })),
    duration,
    onSettled,
  );
  return { target, positions, duration, motion: () => at(elapsed()), cancel };
}

/** Reduced motion: surfaces are already painted at `target` and only fade into place. */
export function fadePhoneDrawer(
  target: number,
  surfaces: readonly PhoneDrawerFade[],
  onSettled: () => void,
): PhoneDrawerSlide {
  const { cancel } = play(surfaces, REDUCED_MOTION_FADE_MS, onSettled);
  return { target, motion: () => ({ x: target, velocity: 0 }), cancel };
}
