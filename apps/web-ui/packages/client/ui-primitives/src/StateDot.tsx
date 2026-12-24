import clsx from "clsx";
import css from "./StateDot.module.css";
import { IconCheckOutlineRegular } from "./icons/index.tsx";
import { observeOffscreenAnimation } from "./offscreen-animation.ts";

/**
 * State semantic: green done / amber user-attention / tertiary-grey loading /
 * red error / neutral-grey idle for a tracked subject with nothing in progress.
 */
export type StateDotState = "done" | "warning" | "ongoing" | "error" | "idle";

/**
 * Pin the loader's CSS animations to document time zero. A CSS animation starts
 * when its element is inserted and restarts when the element is moved or shown
 * again, so loaders started at different moments rotate out of phase; one shared
 * start time keeps every visible loader in step. Mount pins the first start; the
 * element's own `animationstart` listener pins each restart.
 * @param element - the mounted loader, or null on unmount.
 */
function syncSpinner(element: SVGSVGElement | null): (() => void) | void {
  if (element === null) return;
  let frameId: number | null = null;
  const onAnimationStart = (): void => {
    pinSpinner(element);
  };
  element.addEventListener("animationstart", onAnimationStart);
  const stopOffscreen = observeOffscreenAnimation(element, (visible) => {
    if (visible && element.isConnected) pinSpinner(element);
  });
  // Defer initial getAnimations() to the next animation frame so mounting a spinner
  // never forces synchronous style recalc + layout mid-React-commit.
  if (typeof requestAnimationFrame === "function") {
    frameId = requestAnimationFrame(() => {
      frameId = null;
      if (element.isConnected) pinSpinner(element);
    });
  } else {
    pinSpinner(element);
  }
  return () => {
    stopOffscreen?.();
    if (frameId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(frameId);
    }
    element.removeEventListener("animationstart", onAnimationStart);
  };
}

/**
 * Set the SVG's spin animation to start at document time zero.
 * @param element - the mounted loader.
 */
function pinSpinner(element: SVGSVGElement): void {
  // jsdom (the unit lane) implements no Web Animations despite lib.dom's
  // non-optional typing; the optional call leaves that lane unsynced.
  const spinner = element as { getAnimations?: SVGSVGElement["getAnimations"] };
  try {
    for (const animation of spinner.getAnimations?.({ subtree: true }) ?? [])
      animation.startTime = 0;
  } catch {
    // Ignore Web Animations timeline errors so a suspended view never aborts commit.
  }
}

/**
 * Render a state dot.
 * @param props.state - which of `done`, `warning`, `ongoing`, `error`, or `idle` to show.
 * @param props.size - outer diameter in px; defaults to 14 for ongoing and 10 for solid states.
 * @param props.className - extra class for layout placement.
 * @param props.appearance - compact dot by default; step uses a filled check or hollow pending circle.
 * @param props.inheritColor - when true on `ongoing`, inherit color from the enclosing control instead of forcing tertiary grey.
 * @returns the dot element (aria-hidden; pair with text for accessibility).
 */
export function StateDot({
  state,
  size,
  className,
  appearance = "dot",
  inheritColor = false,
}: {
  state: StateDotState;
  size?: number | undefined;
  className?: string | undefined;
  appearance?: "dot" | "step";
  inheritColor?: boolean | undefined;
}) {
  const edge = size ?? (state === "ongoing" ? 14 : 10);
  if (state === "ongoing") {
    return (
      <svg
        ref={syncSpinner}
        className={clsx(css.spinner, className)}
        data-state="ongoing"
        data-inherit-color={inheritColor || undefined}
        width={edge}
        height={edge}
        viewBox="0 0 24 24"
        aria-hidden="true"
      >
        <circle className={css.spinnerTrack} cx="12" cy="12" r="9.5" />
        <circle className={css.spinnerArc} cx="12" cy="12" r="9.5" />
      </svg>
    );
  }
  return (
    <span
      className={clsx(appearance === "step" ? css.step : css.dot, className)}
      data-state={state}
      style={{ width: edge, height: edge }}
      aria-hidden="true"
    >
      {appearance === "step" && state === "done" && <IconCheckOutlineRegular size={edge - 2} />}
    </span>
  );
}
