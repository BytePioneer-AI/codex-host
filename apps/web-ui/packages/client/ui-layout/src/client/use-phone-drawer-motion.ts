/** Local phone drawer spring and direct manipulation. No Thread state. */
import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { isPhoneSidebarGestureTarget } from "./phone-sidebar-swipe.ts";

export function usePhoneDrawerMotion(
  frame: RefObject<HTMLDivElement | null>,
  drawer: RefObject<HTMLDivElement | null>,
  backdrop: RefObject<HTMLButtonElement | null>,
  enabled: boolean,
  open: boolean,
  onOpenChange: (open: boolean) => void,
) {
  const [present, setPresent] = useState(open && enabled);
  const controls = useRef<{ target: (open: boolean) => void } | null>(null);
  const change = useRef(onOpenChange);
  change.current = onOpenChange;
  const requested = useRef(open);
  requested.current = open;

  useLayoutEffect(() => {
    const root = frame.current;
    const element = drawer.current;
    const mask = backdrop.current;
    if (!enabled || root === null || element === null || mask === null) {
      setPresent(false);
      return;
    }
    const edge = element.querySelector<HTMLElement>("[data-phone-drawer-edge]");
    if (edge === null) return;
    const document = root.ownerDocument;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)");
    let width = element.offsetWidth;
    let x = requested.current ? 0 : -width;
    let velocity = 0;
    let target = x;
    let dragRaf: number | null = null;
    let drawerAnim: Animation | null = null;
    let maskAnim: Animation | null = null;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    let animGen = 0;
    let suppressClick = false;
    const DRAWER_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";
    const DRAWER_BASE_DURATION_MS = 220;
    const DRAWER_MIN_DURATION_MS = 115;
    const DRAWER_MAX_DURATION_MS = 240;
    let gesture: {
      id: number;
      kind: "touch" | "pointer";
      x: number;
      y: number;
      base: number;
      open: boolean;
      opening: boolean;
      claimed: boolean;
      samples: { x: number; time: number }[];
    } | null = null;
    let lastX = Number.NaN;
    let lastVisible: boolean | null = null;
    let lastInert: boolean | null = null;
    let lastMaskPointerEvents: string | null = null;
    let lastOpacity = "";
    const opacityFor = (pos: number): number =>
      width > 0 ? Math.max(0, Math.min(1, 1 + pos / width)) : 0;
    const readVisualX = (): number => {
      if (drawerAnim === null || typeof getComputedStyle !== "function") return x;
      try {
        const transform = getComputedStyle(element).transform;
        if (transform && transform !== "none" && typeof DOMMatrixReadOnly !== "undefined") {
          const m = new DOMMatrixReadOnly(transform);
          if (Number.isFinite(m.m41)) return Math.max(-width, Math.min(0, m.m41));
        }
      } catch {
        // Fallback to tracked x when computed transform is unavailable.
      }
      return x;
    };
    const clearSettleTimer = () => {
      if (settleTimer !== null) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }
    };
    const stopMotion = (captureVisual = false) => {
      if (captureVisual && drawerAnim !== null) {
        x = readVisualX();
      }
      animGen += 1;
      clearSettleTimer();
      if (drawerAnim !== null) {
        drawerAnim.onfinish = null;
        drawerAnim.oncancel = null;
        drawerAnim.cancel();
        drawerAnim = null;
      }
      if (maskAnim !== null) {
        maskAnim.onfinish = null;
        maskAnim.oncancel = null;
        maskAnim.cancel();
        maskAnim = null;
      }
      if (dragRaf !== null) {
        cancelAnimationFrame(dragRaf);
        dragRaf = null;
      }
    };
    const paint = (animatingClosing = false) => {
      if (lastX !== x) {
        lastX = x;
        element.style.transform = `translate3d(${x}px, 0, 0)`;
      }
      const visible =
        animatingClosing || x > -width + 0.5 || target === 0 || gesture?.claimed === true;
      if (lastVisible !== visible) {
        lastVisible = visible;
        element.style.visibility = visible ? "visible" : "hidden";
        mask.style.visibility = visible ? "visible" : "hidden";
      }
      // Make a closing drawer immediately non-interactive so touches pass straight to the chat.
      const nextInert = !visible || (animatingClosing && target < 0);
      if (lastInert !== nextInert) {
        lastInert = nextInert;
        element.inert = nextInert;
      }
      const nextMaskPe = nextInert ? "none" : "";
      if (lastMaskPointerEvents !== nextMaskPe) {
        lastMaskPointerEvents = nextMaskPe;
        mask.style.pointerEvents = nextMaskPe;
      }
      const rawOpacity = opacityFor(x);
      const opacity = String(Math.round(rawOpacity * 1000) / 1000);
      if (lastOpacity !== opacity) {
        lastOpacity = opacity;
        mask.style.opacity = opacity;
      }
    };
    const scheduleDragPaint = () => {
      if (dragRaf !== null) return;
      if (typeof requestAnimationFrame !== "function") {
        paint();
        return;
      }
      dragRaf = requestAnimationFrame(() => {
        dragRaf = null;
        paint();
      });
    };
    const computeDuration = (fromX: number, toX: number, vx: number): number => {
      const dist = Math.abs(toX - fromX);
      if (width <= 0 || dist < 0.5) return 0;
      const ratio = Math.min(1, dist / width);
      const velocityBoost =
        Math.sign(toX - fromX) === Math.sign(vx) ? Math.min(1, Math.abs(vx) / 1400) : 0;
      const base = DRAWER_BASE_DURATION_MS * (0.55 + 0.45 * Math.sqrt(ratio));
      const adjusted = base * (1 - 0.35 * velocityBoost);
      return Math.round(
        Math.max(DRAWER_MIN_DURATION_MS, Math.min(DRAWER_MAX_DURATION_MS, adjusted)),
      );
    };
    const animate = (nextOpen: boolean) => {
      if (gesture !== null) return;
      if (width === 0) width = element.offsetWidth;
      const startX = drawerAnim !== null ? readVisualX() : x;
      const startOpacity = opacityFor(startX);
      stopMotion(false);
      target = nextOpen ? 0 : -width;
      const endOpacity = nextOpen ? 1 : 0;
      // A closed-state preview stays inert and outside the modal/focus lifetime.
      if (nextOpen) setPresent(true);
      const distance = Math.abs(target - startX);
      const canWaapi =
        !reduced.matches &&
        distance >= 0.5 &&
        typeof element.animate === "function" &&
        typeof mask.animate === "function";
      if (!canWaapi) {
        x = target;
        velocity = 0;
        setPresent(nextOpen);
        paint();
        return;
      }
      const duration = computeDuration(startX, target, velocity);
      velocity = 0;
      const gen = ++animGen;
      // Write final resting inline styles immediately so finishing WAAPI (fill: "none")
      // hands off cleanly with zero memory retention or layout flash.
      x = target;
      paint(!nextOpen);
      const finish = () => {
        if (gen !== animGen) return;
        clearSettleTimer();
        drawerAnim = null;
        maskAnim = null;
        x = target;
        paint(false);
        setPresent(nextOpen);
      };
      try {
        drawerAnim = element.animate(
          [
            { transform: `translate3d(${startX}px, 0, 0)` },
            { transform: `translate3d(${target}px, 0, 0)` },
          ],
          { duration, easing: DRAWER_EASING },
        );
        maskAnim = mask.animate([{ opacity: startOpacity }, { opacity: endOpacity }], {
          duration,
          easing: DRAWER_EASING,
        });
        drawerAnim.onfinish = finish;
        // Safety fallback in case a backgrounded or throttled tab defers onfinish.
        settleTimer = setTimeout(finish, duration + 90);
      } catch {
        finish();
      }
    };
    const LAYER_SELECTOR = '[aria-modal="true"], [role="menu"], dialog[open]';
    const hasBlockingLayer = () =>
      ![...document.querySelectorAll(LAYER_SELECTOR)].every(
        (layer) =>
          layer === element ||
          (element.contains(layer) &&
            (layer.hasAttribute("data-phone-sidebar-view") ||
              (layer.getAttribute("role") === "menu" &&
                layer.closest("[data-phone-sidebar-view]") !== null))),
      );
    const available = () => document.getSelection()?.isCollapsed !== false && !hasBlockingLayer();
    // Observe modal/menu/dialog changes only while a gesture is active so
    // per-frame touchmove stays O(1) without scanning the document tree.
    let layersDirty = false;
    const layersObserver = new MutationObserver((records) => {
      if (gesture === null) return;
      for (const record of records) {
        if (record.type === "attributes") {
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
    });
    const activeAvailable = () => {
      if (document.getSelection()?.isCollapsed === false) return false;
      if (!layersDirty) return true;
      layersDirty = false;
      return !hasBlockingLayer();
    };
    const release = () => {
      const active = gesture;
      gesture = null;
      layersDirty = false;
      layersObserver.disconnect();
      if (active?.claimed) suppressClick = true;
      if (active?.kind === "pointer" && edge.hasPointerCapture(active.id))
        edge.releasePointerCapture(active.id);
    };
    const cancel = () => {
      if (gesture === null) return;
      const wasClaimed = gesture.claimed;
      release();
      // If a touch on the chat yielded to vertical scroll without claiming a drag,
      // let an already-running slide toward the requested state finish undisturbed.
      if (!wasClaimed && drawerAnim !== null && target === (requested.current ? 0 : -width)) {
        return;
      }
      velocity = 0;
      animate(requested.current);
    };
    const begin = (
      id: number,
      kind: "touch" | "pointer",
      clientX: number,
      clientY: number,
      time: number,
      opening: boolean,
    ) => {
      // Only pause an in-flight slide immediately when grabbing the drawer/backdrop directly.
      // Touches on the chat while a close slide is finishing stay unblocked for vertical scroll
      // and only capture mid-flight motion once an opening horizontal drag is actually claimed.
      if (!opening || drawerAnim === null) {
        const hadAnim = drawerAnim !== null;
        stopMotion(true);
        if (hadAnim) paint();
      }
      if (width === 0) width = element.offsetWidth;
      velocity = 0;
      layersDirty = false;
      gesture = {
        id,
        kind,
        x: clientX,
        y: clientY,
        base: x,
        open: requested.current,
        opening,
        claimed: false,
        samples: [{ x, time }],
      };
      layersObserver.observe(document.body, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ["aria-modal", "role", "open"],
      });
    };
    const dragTo = (clientX: number, time: number, immediate = false) => {
      const active = gesture;
      if (active === null) return;
      x = Math.max(-width, Math.min(0, active.base + clientX - active.x));
      active.samples.push({ x, time });
      active.samples = active.samples.filter((sample) => time - sample.time <= 90);
      if (immediate) {
        if (dragRaf !== null) {
          cancelAnimationFrame(dragRaf);
          dragRaf = null;
        }
        paint();
      } else {
        scheduleDragPaint();
      }
    };
    const move = (clientX: number, clientY: number, event: TouchEvent | PointerEvent) => {
      const active = gesture;
      if (active === null) return;
      if (!activeAvailable()) return cancel();
      const dx = clientX - active.x;
      const dy = Math.abs(clientY - active.y);
      if (!active.claimed) {
        if ((dy > 8 && dy >= Math.abs(dx) / 1.5) || (active.opening && dx < -8)) return cancel();
        if ((active.opening ? dx : Math.abs(dx)) < 8 || Math.abs(dx) < dy * 1.5) return;
        if (!event.cancelable) return cancel();
        if (drawerAnim !== null) {
          stopMotion(true);
          active.base = x;
          active.x = clientX;
          active.samples = [{ x, time: event.timeStamp }];
        }
        active.claimed = true;
        if (active.kind === "pointer") edge.setPointerCapture(active.id);
      }
      if (!event.cancelable) return cancel();
      event.preventDefault();
      dragTo(clientX, event.timeStamp);
    };
    const finish = (clientX: number, event: TouchEvent | PointerEvent) => {
      const active = gesture;
      if (active === null) return;
      if (!active.claimed || !activeAvailable()) return cancel();
      if (event.cancelable) event.preventDefault();
      dragTo(clientX, event.timeStamp, true);
      const first = active.samples[0];
      velocity =
        first && event.timeStamp > first.time
          ? ((x - first.x) / (event.timeStamp - first.time)) * 1000
          : 0;
      const nextOpen = x + velocity * 0.15 > -width * 0.5;
      release();
      change.current(nextOpen);
      animate(nextOpen);
    };

    // Touch Events let opening gestures yield to native scrolling without
    // changing touch-action on the conversation or covering it with a hit layer.
    const touchStart = (event: TouchEvent) => {
      if (event.touches.length !== 1) return cancel();
      suppressClick = false;
      if (gesture !== null || !available()) return;
      const origin = event.target;
      if (!(origin instanceof Element) || !root.contains(origin)) return;
      const touch = event.touches[0]!;
      const closing = edge.contains(origin) || origin === mask;
      if (!closing) {
        if (
          !root.hasAttribute("data-sidebar-collapsed") ||
          !isPhoneSidebarGestureTarget(root, origin) ||
          origin.closest('[role="button"], label, [data-sidebar-right-panel]')
        )
          return;
      }
      begin(touch.identifier, "touch", touch.clientX, touch.clientY, event.timeStamp, !closing);
    };
    const touchMove = (event: TouchEvent) => {
      if (gesture?.kind !== "touch") return;
      const touch = event.touches[0];
      if (event.touches.length !== 1 || touch?.identifier !== gesture.id) return cancel();
      move(touch.clientX, touch.clientY, event);
    };
    const touchEnd = (event: TouchEvent) => {
      if (gesture?.kind !== "touch") return;
      const touch = [...event.changedTouches].find((touch) => touch.identifier === gesture?.id);
      if (event.touches.length !== 0 || touch === undefined) return cancel();
      finish(touch.clientX, event);
    };
    const pointerDown = (event: PointerEvent) => {
      if (event.pointerType === "touch") {
        if (gesture?.kind === "pointer") cancel();
        return;
      }
      if (gesture !== null && (gesture.kind !== "pointer" || gesture.id !== event.pointerId))
        cancel();
      suppressClick = false;
      if (
        !event.isPrimary ||
        event.button !== 0 ||
        gesture !== null ||
        !(event.target instanceof Node) ||
        !edge.contains(event.target) ||
        !available()
      )
        return;
      begin(event.pointerId, "pointer", event.clientX, event.clientY, event.timeStamp, false);
      edge.setPointerCapture(event.pointerId);
    };
    const pointerMove = (event: PointerEvent) => {
      if (gesture?.kind === "pointer" && gesture.id === event.pointerId)
        move(event.clientX, event.clientY, event);
    };
    const pointerUp = (event: PointerEvent) => {
      if (gesture?.kind === "pointer" && gesture.id === event.pointerId)
        finish(event.clientX, event);
    };
    const pointerCancel = (event: PointerEvent) => {
      if (
        (gesture?.kind === "pointer" && gesture.id === event.pointerId) ||
        (gesture?.kind === "touch" && event.pointerType === "touch")
      )
        cancel();
    };
    const lostCapture = (event: PointerEvent) => {
      if (gesture?.kind === "pointer" && gesture.id === event.pointerId) cancel();
    };
    const click = (event: MouseEvent) => {
      if (gesture?.claimed || (suppressClick && event.detail !== 0)) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };
    const preference = () => animate(requested.current);
    const resize = new ResizeObserver(() => {
      const nextWidth = element.offsetWidth;
      if (nextWidth === width) return;
      width = nextWidth;
      cancel();
      animate(requested.current);
    });
    resize.observe(element);
    controls.current = {
      target: (nextOpen) => {
        if (gesture !== null && gesture.open !== nextOpen) cancel();
        animate(nextOpen);
      },
    };
    paint();
    setPresent(requested.current);
    // Document starts also detect a second contact outside the frame; no default is blocked.
    document.addEventListener("touchstart", touchStart, { passive: true, capture: true });
    document.addEventListener("pointerdown", pointerDown, true);
    root.addEventListener("touchmove", touchMove, { passive: false, capture: true });
    root.addEventListener("touchend", touchEnd, { passive: false, capture: true });
    root.addEventListener("touchcancel", cancel, true);
    root.addEventListener("click", click, true);
    edge.addEventListener("pointermove", pointerMove);
    edge.addEventListener("pointerup", pointerUp);
    root.addEventListener("pointercancel", pointerCancel, true);
    edge.addEventListener("lostpointercapture", lostCapture);
    reduced.addEventListener("change", preference);
    return () => {
      controls.current = null;
      release();
      stopMotion(false);
      resize.disconnect();
      reduced.removeEventListener("change", preference);
      document.removeEventListener("touchstart", touchStart, true);
      document.removeEventListener("pointerdown", pointerDown, true);
      root.removeEventListener("touchmove", touchMove, true);
      root.removeEventListener("touchend", touchEnd, true);
      root.removeEventListener("touchcancel", cancel, true);
      root.removeEventListener("click", click, true);
      edge.removeEventListener("pointermove", pointerMove);
      edge.removeEventListener("pointerup", pointerUp);
      root.removeEventListener("pointercancel", pointerCancel, true);
      edge.removeEventListener("lostpointercapture", lostCapture);
    };
  }, [enabled, frame, drawer, backdrop]);

  useLayoutEffect(() => {
    controls.current?.target(open);
  }, [open, enabled]);
  return enabled && present;
}
