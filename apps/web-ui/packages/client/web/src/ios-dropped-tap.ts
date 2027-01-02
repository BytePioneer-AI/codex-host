/**
 * Restore taps that iOS WebKit drops while the page is still filling in.
 *
 * After a tap WebKit sends `mousemove`, `mousedown`, `click`. It stops early when
 * the page changed between the touch and those events:
 * - Clickable content became visible. The tap turns into a hover: a second
 *   `mousemove` and nothing after it, so the control stays highlighted.
 * - The control is no longer under the finger. No mouse event follows at all.
 *
 * Both happen right after connecting, when the session list mounts around a
 * sidebar row the reader is already tapping, or the restored session closes the
 * phone drawer in the middle of the tap.
 * @module @deepseek-ai/dsh-client-web/src/ios-dropped-tap
 */

const CONTROL_SELECTOR =
  'button, a[href], [role="button"], [role="treeitem"], [role="menuitem"], [role="option"], [role="tab"]';
const DRAWER_SELECTOR = "[data-phone-sidebar-content]";
const MOVE_TOLERANCE_PX = 10;
/** A touch this soon after a scroll only stops the list; WebKit sends no click for it. */
const SCROLL_STOP_MS = 200;
/** Mouse events normally arrive within 250ms of `touchend`. */
const MISSING_CLICK_MS = 400;

interface Tap {
  readonly control: HTMLElement;
  readonly x: number;
  readonly y: number;
  released: boolean;
  hovers: number;
}

/**
 * Detect WebKit on iPhone, iPad and desktop-mode iPad.
 * @returns true when the page runs on iOS or iPadOS.
 */
function isAppleTouchDevice(): boolean {
  return (
    /iPhone|iPad|iPod/u.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
  );
}

/** Whether a drawer control stopped being under the finger, by layout or by the drawer closing. */
function lostUnderFinger({ control, x, y }: Tap): boolean {
  if (control.closest(DRAWER_SELECTOR) === null) return false;
  if (control.closest("[inert]") !== null) return true;
  const rect = control.getBoundingClientRect();
  return x < rect.left || x > rect.right || y < rect.top || y > rect.bottom;
}

/** Restore dropped taps on phone drawer controls for the lifetime of the page. */
export function restoreIosDroppedTaps(): void {
  if (typeof document === "undefined" || !isAppleTouchDevice()) return;
  let tap: Tap | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastScroll = { target: null as EventTarget | null, at: -Infinity };
  const options = { capture: true, passive: true };

  const forget = (): void => {
    clearTimeout(timer);
    tap = null;
  };
  const click = ({ control, x, y }: Tap): void => {
    forget();
    if (!control.isConnected || control.matches(':disabled, [aria-disabled="true"]')) return;
    control.dispatchEvent(
      new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        composed: true,
        // Rows read `detail` to tell a pointer click from a keyboard one.
        detail: 1,
        clientX: x,
        clientY: y,
        view: window,
      }),
    );
  };

  document.addEventListener(
    "touchstart",
    (event) => {
      forget();
      const touch = event.touches.length === 1 ? event.touches[0] : undefined;
      const control =
        event.target instanceof Element
          ? event.target.closest<HTMLElement>(CONTROL_SELECTOR)
          : null;
      if (touch === undefined || control?.closest(DRAWER_SELECTOR) == null) return;
      const stopsScroll =
        performance.now() - lastScroll.at < SCROLL_STOP_MS &&
        lastScroll.target instanceof Node &&
        lastScroll.target.contains(control);
      if (stopsScroll) return;
      tap = { control, x: touch.clientX, y: touch.clientY, released: false, hovers: 0 };
    },
    options,
  );
  document.addEventListener(
    "touchmove",
    (event) => {
      const touch = event.touches[0];
      if (tap === null || touch === undefined) return;
      if (Math.hypot(touch.clientX - tap.x, touch.clientY - tap.y) > MOVE_TOLERANCE_PX) forget();
    },
    options,
  );
  document.addEventListener(
    "scroll",
    (event) => {
      lastScroll = { target: event.target, at: performance.now() };
      if (tap !== null && event.target instanceof Node && event.target.contains(tap.control))
        forget();
    },
    options,
  );
  // Bubble phase: a handler that consumed the touch has prevented its default by now.
  document.addEventListener(
    "touchend",
    (event) => {
      if (tap === null) return;
      if (event.defaultPrevented) return forget();
      const ended = tap;
      ended.released = true;
      timer = setTimeout(() => {
        if (ended.hovers === 0 && lostUnderFinger(ended)) click(ended);
        else forget();
      }, MISSING_CLICK_MS);
    },
    { passive: true },
  );
  document.addEventListener(
    "mousemove",
    () => {
      if (tap?.released !== true) return;
      tap.hovers += 1;
      if (tap.hovers === 2) click(tap);
    },
    options,
  );
  for (const type of ["touchcancel", "contextmenu", "mousedown", "click"])
    document.addEventListener(type, forget, options);
}
