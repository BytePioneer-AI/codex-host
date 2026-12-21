/**
 * Shared viewport IntersectionObserver that marks offscreen or collapsed
 * animated elements with `data-dsh-offscreen="true"` so infinite CSS
 * animations (spinners, breathing activity badges, shimmer placeholders)
 * stop burning compositor frames when scrolled out of view or hidden inside
 * collapsed sections.
 */

/** Attribute written on observed elements while outside the viewport. */
export const OFFSCREEN_ANIMATION_ATTRIBUTE = "data-dsh-offscreen";

/** Root `<html>` attribute set by the in-app Reduce Motion setting. */
export const REDUCED_MOTION_ATTRIBUTE = "data-ds-reduced-motion";

type VisibilityCallback = (visible: boolean) => void;

interface SharedObserverState {
  observer: IntersectionObserver;
  callbacks: WeakMap<Element, VisibilityCallback>;
}

const observersByWindow = new WeakMap<Window, SharedObserverState>();

function getSharedObserver(element: Element): SharedObserverState | null {
  const win = element.ownerDocument?.defaultView;
  if (win == null || typeof win.IntersectionObserver !== "function") return null;
  let state = observersByWindow.get(win);
  if (state !== undefined) return state;

  const callbacks = new WeakMap<Element, VisibilityCallback>();
  const observer = new win.IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const target = entry.target;
        const visible = entry.isIntersecting;
        if (visible) {
          target.removeAttribute(OFFSCREEN_ANIMATION_ATTRIBUTE);
        } else {
          target.setAttribute(OFFSCREEN_ANIMATION_ATTRIBUTE, "true");
        }
        callbacks.get(target)?.(visible);
      }
    },
    { root: null, threshold: 0 },
  );
  state = { observer, callbacks };
  observersByWindow.set(win, state);
  return state;
}

/**
 * React ref callback (or imperative helper) that pauses infinite CSS
 * animations whenever the element is scrolled out of the viewport or hidden
 * inside a collapsed container.
 * @param element - mounted animated element, or null on unmount.
 * @param onVisibilityChange - optional hook fired when intersection toggles.
 * @returns cleanup disposer invoked automatically by React 19 ref cleanup.
 */
export function observeOffscreenAnimation(
  element: Element | null,
  onVisibilityChange?: VisibilityCallback,
): (() => void) | void {
  if (element === null) return;
  const shared = getSharedObserver(element);
  if (shared === null) return;
  if (onVisibilityChange !== undefined) {
    shared.callbacks.set(element, onVisibilityChange);
  }
  shared.observer.observe(element);
  return () => {
    shared.observer.unobserve(element);
    shared.callbacks.delete(element);
    element.removeAttribute(OFFSCREEN_ANIMATION_ATTRIBUTE);
  };
}

/**
 * True when either the in-app Reduce Motion setting or the OS
 * `prefers-reduced-motion: reduce` media query is active.
 */
export function isReducedMotionActive(): boolean {
  if (typeof document !== "undefined") {
    if (document.documentElement?.hasAttribute(REDUCED_MOTION_ATTRIBUTE)) return true;
  }
  if (typeof window !== "undefined") {
    const mq = (window as { matchMedia?: Window["matchMedia"] }).matchMedia;
    if (mq?.("(prefers-reduced-motion: reduce)").matches === true) return true;
  }
  return false;
}
