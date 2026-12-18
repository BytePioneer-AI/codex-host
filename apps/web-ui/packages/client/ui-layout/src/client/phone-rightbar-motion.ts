/** Phone-only right-panel tracking. The panel owner paints only its docked surface. */
import type { RightbarOwnerProps } from "./index.ts";
import { PHONE_BREAKPOINT } from "./columns.ts";
import { isPhoneSidebarGestureTarget } from "./phone-sidebar-swipe.ts";

export function bindPhoneRightbarMotion(
  frame: HTMLElement,
  surface: Parameters<RightbarOwnerProps["bindSwipeNavigation"]>[0],
): ReturnType<RightbarOwnerProps["bindSwipeNavigation"]> {
  const { element, paint, onExpandedChange } = surface;
  const document = frame.ownerDocument;
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  let expanded = surface.expanded;
  let width = element.offsetWidth;
  let frameWidth = frame.getBoundingClientRect().width;
  let x = expanded ? 0 : width;
  let target = x;
  let velocity = 0;
  let raf: number | null = null;
  let dragRaf: number | null = null;
  let animStart = 0;
  let animFrom = x;
  let animDuration = 220;
  let suppressClick = false;
  let gesture: {
    id: number;
    x: number;
    y: number;
    base: number;
    opening: boolean;
    interrupting: boolean;
    claimed: boolean;
    origin: Element;
    samples: { x: number; time: number }[];
  } | null = null;
  const render = () => paint(x, x < width - 0.5 || target === 0 || gesture?.claimed === true);
  const stop = () => {
    if (raf !== null) cancelAnimationFrame(raf);
    raf = null;
    if (dragRaf !== null) cancelAnimationFrame(dragRaf);
    dragRaf = null;
    animStart = 0;
  };
  const easeOutCubicQuint = (t: number): number => 1 - Math.pow(1 - t, 3.4);
  const tick = (time: number) => {
    raf = null;
    if (animStart === 0) animStart = time;
    const elapsed = Math.max(0, time - animStart);
    const progress = animDuration <= 0 ? 1 : Math.min(1, elapsed / animDuration);
    if (progress >= 1) {
      x = target;
      velocity = 0;
      animStart = 0;
    } else {
      x = Math.max(
        0,
        Math.min(width, animFrom + (target - animFrom) * easeOutCubicQuint(progress)),
      );
      raf = requestAnimationFrame(tick);
    }
    render();
  };
  const settle = () => {
    stop();
    target = expanded ? 0 : width;
    const dist = Math.abs(target - x);
    if (reduced.matches || dist < 0.5 || width <= 0) {
      x = target;
      velocity = 0;
    } else {
      animFrom = x;
      const ratio = Math.min(1, dist / width);
      const boost =
        Math.sign(target - x) === Math.sign(velocity) ? Math.min(1, Math.abs(velocity) / 1400) : 0;
      animDuration = Math.round(
        Math.max(115, Math.min(240, 220 * (0.55 + 0.45 * Math.sqrt(ratio)) * (1 - 0.35 * boost))),
      );
      velocity = 0;
      animStart = 0;
      raf = requestAnimationFrame(tick);
    }
    render();
  };
  const LAYER_SELECTOR = '[aria-modal="true"], [role="menu"], dialog[open]';
  const available = () =>
    frame.hasAttribute("data-phone") &&
    frameWidth < PHONE_BREAKPOINT &&
    frame.hasAttribute("data-sidebar-collapsed") &&
    element.isConnected &&
    element.closest("[hidden]") === null &&
    document.querySelector(LAYER_SELECTOR) === null &&
    document.getSelection()?.isCollapsed !== false;
  let layersDirty = false;
  const activeAvailable = () => {
    if (
      !frame.hasAttribute("data-phone") ||
      frameWidth >= PHONE_BREAKPOINT ||
      !frame.hasAttribute("data-sidebar-collapsed") ||
      !element.isConnected ||
      document.getSelection()?.isCollapsed === false
    )
      return false;
    if (!layersDirty) return true;
    layersDirty = false;
    return element.closest("[hidden]") === null && document.querySelector(LAYER_SELECTOR) === null;
  };
  // Observe modal/menu/dialog/hidden mutations only while a gesture is active so
  // streaming DOM updates and per-frame touchmove pay zero document-wide scan cost.
  const layers = new MutationObserver((records) => {
    if (gesture === null) return;
    for (const record of records) {
      if (record.type === "attributes") {
        layersDirty = true;
        break;
      }
      if (!element.isConnected || !frame.contains(gesture.origin)) {
        layersDirty = true;
        break;
      }
      for (const node of record.addedNodes) {
        if (
          node instanceof Element &&
          (node.matches(LAYER_SELECTOR) || node.querySelector(LAYER_SELECTOR) !== null)
        ) {
          layersDirty = true;
          break;
        }
      }
      if (layersDirty) break;
    }
    if (layersDirty && (!activeAvailable() || !frame.contains(gesture.origin))) cancel();
  });
  const endGesture = () => {
    gesture = null;
    layersDirty = false;
    layers.disconnect();
  };
  const cancel = () => {
    if (gesture === null) return;
    suppressClick ||= gesture.claimed;
    endGesture();
    velocity = 0;
    settle();
  };
  const start = (event: TouchEvent) => {
    if (event.touches.length !== 1) return cancel();
    suppressClick = false;
    if (gesture !== null) return;
    frameWidth = frame.getBoundingClientRect().width;
    if (!available()) return;
    const origin = event.target;
    if (!(origin instanceof Element)) return;
    const closing = element.contains(origin);
    const touch = event.touches[0]!;
    if (
      !isPhoneSidebarGestureTarget(
        frame,
        origin,
        closing,
        closing ? { x: touch.clientX, y: touch.clientY } : undefined,
      ) ||
      (!closing && (expanded || origin.closest('[role="button"], label'))) ||
      (closing && x >= width - 0.5)
    )
      return;
    stop();
    velocity = 0;
    layersDirty = false;
    gesture = {
      id: touch.identifier,
      x: touch.clientX,
      y: touch.clientY,
      base: x,
      opening: !closing,
      interrupting: closing && x > 0 && x < width,
      claimed: false,
      origin,
      samples: [{ x, time: event.timeStamp }],
    };
    layers.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["aria-modal", "role", "open", "hidden", "data-sidebar-collapsed"],
    });
  };
  const dragTo = (clientX: number, time: number, immediate = false) => {
    if (gesture === null) return;
    x = Math.max(0, Math.min(width, gesture.base + clientX - gesture.x));
    gesture.samples.push({ x, time });
    gesture.samples = gesture.samples.filter((sample) => time - sample.time <= 90);
    if (immediate || typeof requestAnimationFrame !== "function") {
      if (dragRaf !== null) {
        cancelAnimationFrame(dragRaf);
        dragRaf = null;
      }
      render();
    } else if (dragRaf === null) {
      dragRaf = requestAnimationFrame(() => {
        dragRaf = null;
        render();
      });
    }
  };
  const move = (event: TouchEvent) => {
    const active = gesture;
    if (active === null) return;
    const touch = event.touches[0];
    if (
      event.defaultPrevented ||
      event.touches.length !== 1 ||
      touch?.identifier !== active.id ||
      !activeAvailable() ||
      !frame.contains(active.origin)
    )
      return cancel();
    const dx = touch.clientX - active.x;
    const dy = Math.abs(touch.clientY - active.y);
    if (!active.claimed) {
      const forward = active.opening ? -dx : dx;
      if ((dy > 8 && dy >= Math.abs(dx) / 1.5) || (!active.interrupting && forward < -8))
        return cancel();
      if ((active.interrupting ? Math.abs(dx) : forward) < 8 || Math.abs(dx) < dy * 1.5) return;
      active.claimed = true;
    }
    if (!event.cancelable) return cancel();
    event.preventDefault();
    dragTo(touch.clientX, event.timeStamp);
  };
  const end = (event: TouchEvent) => {
    const active = gesture;
    if (active === null) return;
    const touch = [...event.changedTouches].find((touch) => touch.identifier === active.id);
    if (
      !active.claimed ||
      event.defaultPrevented ||
      event.touches.length !== 0 ||
      touch === undefined ||
      !activeAvailable() ||
      !frame.contains(active.origin)
    )
      return cancel();
    if (event.cancelable) event.preventDefault();
    dragTo(touch.clientX, event.timeStamp, true);
    const first = active.samples[0];
    velocity =
      first && event.timeStamp > first.time
        ? ((x - first.x) / (event.timeStamp - first.time)) * 1000
        : 0;
    const nextOpen = x + velocity * 0.15 < width * 0.5;
    endGesture();
    suppressClick = true;
    // Previews never write the business state; only a valid release asks its owner.
    if (expanded !== nextOpen) onExpandedChange(nextOpen);
    expanded = nextOpen;
    settle();
  };
  const click = (event: MouseEvent) => {
    if (event.detail !== 0 && (gesture?.claimed || suppressClick)) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  };
  const pointerStart = (event: PointerEvent) => {
    if (event.pointerType !== "touch" && gesture === null) suppressClick = false;
  };
  const preference = () => {
    if (gesture === null) settle();
  };
  const resize = new ResizeObserver(() => {
    const nextFrameWidth = frame.getBoundingClientRect().width;
    if (width === element.offsetWidth && frameWidth === nextFrameWidth) return;
    cancel();
    stop();
    frameWidth = nextFrameWidth;
    width = element.offsetWidth;
    x = expanded ? 0 : width;
    velocity = 0;
    target = x;
    render();
  });
  resize.observe(element);
  resize.observe(frame);
  render();
  document.addEventListener("touchstart", start, { passive: true, capture: true });
  document.addEventListener("pointerdown", pointerStart, true);
  frame.addEventListener("touchmove", move, { passive: false, capture: true });
  frame.addEventListener("touchend", end, { passive: false, capture: true });
  frame.addEventListener("touchcancel", cancel, true);
  frame.addEventListener("click", click, true);
  reduced.addEventListener("change", preference);
  return {
    setExpanded(nextOpen) {
      if (expanded === nextOpen) return render();
      expanded = nextOpen;
      if (gesture !== null) cancel();
      else settle();
    },
    dispose() {
      endGesture();
      stop();
      resize.disconnect();
      reduced.removeEventListener("change", preference);
      document.removeEventListener("touchstart", start, true);
      document.removeEventListener("pointerdown", pointerStart, true);
      frame.removeEventListener("touchmove", move, true);
      frame.removeEventListener("touchend", end, true);
      frame.removeEventListener("touchcancel", cancel, true);
      frame.removeEventListener("click", click, true);
      paint(null, false);
    },
  };
}
