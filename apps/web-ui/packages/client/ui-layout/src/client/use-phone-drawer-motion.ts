/** Local phone drawer spring and direct manipulation. No Thread state. */
import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { isPhoneSidebarGestureTarget } from "./phone-sidebar-swipe.ts";
import {
  computePhoneDrawerDuration,
  PHONE_DRAWER_CLOSED_OPACITY,
  PHONE_DRAWER_EASING,
  PHONE_DRAWER_PARALLAX,
  PHONE_STAGE_OPEN_SCALE,
  type PhoneStageCoordinator,
} from "./phone-stage-coordinator.ts";

export function usePhoneDrawerMotion(
  frame: RefObject<HTMLDivElement | null>,
  drawer: RefObject<HTMLDivElement | null>,
  stage: RefObject<HTMLDivElement | null>,
  backdrop: RefObject<HTMLButtonElement | null>,
  enabled: boolean,
  open: boolean,
  onOpenChange: (open: boolean) => void,
  coordinator?: PhoneStageCoordinator,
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
    const stageEl = stage.current;
    const mask = backdrop.current;
    if (!enabled || root === null || element === null || stageEl === null || mask === null) {
      if (stageEl !== null && stageEl.getAttribute("data-phone-stage-active") === "left") {
        stageEl.style.transform = "";
        stageEl.removeAttribute("data-phone-stage-active");
        if (mask !== null) {
          mask.style.opacity = "";
          mask.style.visibility = "";
          mask.style.pointerEvents = "";
        }
        coordinator?.release("left");
      }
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
    let stageAnim: Animation | null = null;
    let maskAnim: Animation | null = null;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    let animGen = 0;
    let suppressClick = false;
    const DRAWER_CLOSED_SCALE = 0.965;
    let gesture: {
      id: number;
      pointerType: string;
      x: number;
      y: number;
      base: number;
      open: boolean;
      opening: boolean;
      claimed: boolean;
      samples: { x: number; time: number }[];
    } | null = null;
    const activeTouchPointers = new Set<number>();
    let capturedElement: HTMLElement | null = null;
    let moveListening = false;
    let touchMoveLocked = false;
    let lastDrawerTransform = "";
    let lastDrawerOpacity = "";
    let lastStageTransform: string | null = null;
    let lastStageActive: boolean | null = null;
    let lastDrawerVisible: boolean | null = null;
    let lastMaskVisible: boolean | null = null;
    let lastInert: boolean | null = null;
    let lastMaskPointerEvents: string | null = null;
    let lastOpacity = "";
    const otherOwnsStage = (): boolean =>
      stageEl.getAttribute("data-phone-stage-active") === "right" ||
      (coordinator !== undefined && coordinator.owner() === "right");
    const progressFor = (pos: number): number =>
      width > 0 ? Math.max(0, Math.min(1, 1 + pos / width)) : 0;
    const drawerTransformFor = (p: number): string => {
      const dx = Math.round((p - 1) * width * PHONE_DRAWER_PARALLAX * 100) / 100;
      const scale =
        Math.round((DRAWER_CLOSED_SCALE + (1 - DRAWER_CLOSED_SCALE) * p) * 10000) / 10000;
      return `translate3d(${dx}px, 0, 0) scale(${scale})`;
    };
    const drawerOpacityFor = (p: number): number =>
      Math.round((PHONE_DRAWER_CLOSED_OPACITY + (1 - PHONE_DRAWER_CLOSED_OPACITY) * p) * 1000) /
      1000;
    const stageTransformFor = (p: number): string => {
      const sx = Math.round(p * width * 100) / 100;
      const scale = Math.round((1 - (1 - PHONE_STAGE_OPEN_SCALE) * p) * 10000) / 10000;
      return `translate3d(${sx}px, 0, 0) scale(${scale})`;
    };
    const readVisualX = (): number => {
      if (stageAnim === null || width <= 0 || typeof getComputedStyle !== "function") return x;
      try {
        const transform = getComputedStyle(stageEl).transform;
        if (transform && transform !== "none" && typeof DOMMatrixReadOnly !== "undefined") {
          const m = new DOMMatrixReadOnly(transform);
          if (Number.isFinite(m.m41)) {
            const p = Math.max(0, Math.min(1, m.m41 / width));
            return (p - 1) * width;
          }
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
      if (captureVisual && (stageAnim !== null || drawerAnim !== null)) {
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
      if (stageAnim !== null) {
        stageAnim.onfinish = null;
        stageAnim.oncancel = null;
        stageAnim.cancel();
        stageAnim = null;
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
    let releaseGesture: () => void = () => {};
    const yieldStage = () => {
      releaseGesture();
      stopMotion(false);
      x = -width;
      target = -width;
      velocity = 0;
      const closedTransform = "translate3d(-110%, 0, 0)";
      const closedOpacity = "0";
      lastDrawerTransform = closedTransform;
      element.style.transform = closedTransform;
      lastDrawerOpacity = closedOpacity;
      element.style.opacity = closedOpacity;
      lastDrawerVisible = false;
      element.style.visibility = "hidden";
      lastInert = true;
      element.inert = true;
      lastStageActive = null;
      lastStageTransform = null;
      lastMaskVisible = null;
      lastMaskPointerEvents = null;
      lastOpacity = "";
      setPresent(false);
    };
    const paint = (animatingClosing = false) => {
      const p = progressFor(x);
      const visible =
        animatingClosing || x > -width + 0.5 || target === 0 || gesture?.claimed === true;
      const nextDrawerTransform = visible ? drawerTransformFor(p) : "translate3d(-110%, 0, 0)";
      if (lastDrawerTransform !== nextDrawerTransform) {
        lastDrawerTransform = nextDrawerTransform;
        element.style.transform = nextDrawerTransform;
      }
      const nextDrawerOpacity = visible ? String(drawerOpacityFor(p)) : "0";
      if (lastDrawerOpacity !== nextDrawerOpacity) {
        lastDrawerOpacity = nextDrawerOpacity;
        element.style.opacity = nextDrawerOpacity;
      }
      if (lastDrawerVisible !== visible) {
        lastDrawerVisible = visible;
        element.style.visibility = visible ? "visible" : "hidden";
      }
      // Make a closing drawer immediately non-interactive so touches pass straight to the chat.
      const nextInert = !visible || (animatingClosing && target < 0);
      if (lastInert !== nextInert) {
        lastInert = nextInert;
        element.inert = nextInert;
      }
      if (visible) {
        coordinator?.claim("left", yieldStage);
        if (
          lastStageActive !== true ||
          stageEl.getAttribute("data-phone-stage-active") !== "left"
        ) {
          lastStageActive = true;
          stageEl.setAttribute("data-phone-stage-active", "left");
        }
        const nextStageTransform = stageTransformFor(p);
        if (lastStageTransform !== nextStageTransform) {
          lastStageTransform = nextStageTransform;
          stageEl.style.transform = nextStageTransform;
        }
        if (lastMaskVisible !== true) {
          lastMaskVisible = true;
          mask.style.visibility = "visible";
        }
        const nextMaskPe = nextInert ? "none" : "";
        if (lastMaskPointerEvents !== nextMaskPe) {
          lastMaskPointerEvents = nextMaskPe;
          mask.style.pointerEvents = nextMaskPe;
        }
        const opacity = String(Math.round(p * 1000) / 1000);
        if (lastOpacity !== opacity) {
          lastOpacity = opacity;
          mask.style.opacity = opacity;
        }
      } else if (!otherOwnsStage()) {
        // Clear transform and card chrome once settled closed so position: fixed
        // descendants inside the conversation are never trapped in a transformed block.
        if (
          lastStageActive !== false ||
          stageEl.getAttribute("data-phone-stage-active") === "left"
        ) {
          lastStageActive = false;
          if (stageEl.getAttribute("data-phone-stage-active") === "left") {
            stageEl.removeAttribute("data-phone-stage-active");
          }
        }
        if (lastStageTransform !== "") {
          lastStageTransform = "";
          stageEl.style.transform = "";
        }
        if (lastMaskVisible !== false) {
          lastMaskVisible = false;
          mask.style.visibility = "hidden";
        }
        if (lastMaskPointerEvents !== "none") {
          lastMaskPointerEvents = "none";
          mask.style.pointerEvents = "none";
        }
        if (lastOpacity !== "0") {
          lastOpacity = "0";
          mask.style.opacity = "0";
        }
        coordinator?.release("left");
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
    const animate = (nextOpen: boolean) => {
      if (gesture !== null) return;
      if (width === 0) width = element.offsetWidth;
      if (!nextOpen && otherOwnsStage()) {
        yieldStage();
        return;
      }
      const startX = stageAnim !== null || drawerAnim !== null ? readVisualX() : x;
      const startP = progressFor(startX);
      stopMotion(false);
      target = nextOpen ? 0 : -width;
      const endP = nextOpen ? 1 : 0;
      // A closed-state preview stays inert and outside the modal/focus lifetime.
      if (nextOpen) setPresent(true);
      const distance = Math.abs(target - startX);
      const canWaapi =
        !reduced.matches &&
        distance >= 0.5 &&
        typeof element.animate === "function" &&
        typeof stageEl.animate === "function" &&
        typeof mask.animate === "function";
      if (!canWaapi) {
        x = target;
        velocity = 0;
        setPresent(nextOpen);
        paint();
        return;
      }
      const duration = computePhoneDrawerDuration(width, startX, target, velocity);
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
        stageAnim = null;
        maskAnim = null;
        x = target;
        paint(false);
        setPresent(nextOpen);
      };
      try {
        drawerAnim = element.animate(
          [
            { transform: drawerTransformFor(startP), opacity: drawerOpacityFor(startP) },
            { transform: drawerTransformFor(endP), opacity: drawerOpacityFor(endP) },
          ],
          { duration, easing: PHONE_DRAWER_EASING },
        );
        stageAnim = stageEl.animate(
          [{ transform: stageTransformFor(startP) }, { transform: stageTransformFor(endP) }],
          { duration, easing: PHONE_DRAWER_EASING },
        );
        maskAnim = mask.animate([{ opacity: startP }, { opacity: endP }], {
          duration,
          easing: PHONE_DRAWER_EASING,
        });
        stageAnim.onfinish = finish;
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
    const capturePointer = (target: HTMLElement, id: number) => {
      if (typeof target.setPointerCapture !== "function") return;
      try {
        target.setPointerCapture(id);
        capturedElement = target;
      } catch {
        // Ignore synthetic or already-canceled pointers.
      }
    };
    const releasePointer = (id: number) => {
      const target = capturedElement;
      capturedElement = null;
      if (target === null) return;
      try {
        if (
          typeof target.hasPointerCapture === "function" &&
          typeof target.releasePointerCapture === "function" &&
          target.hasPointerCapture(id)
        ) {
          target.releasePointerCapture(id);
        }
      } catch {
        // Ignore if capture was already released by the UA.
      }
    };
    const preventClaimedTouchMove = (event: TouchEvent) => {
      if (gesture?.claimed && gesture.pointerType === "touch" && event.cancelable) {
        event.preventDefault();
      }
    };
    const lockTouchMove = () => {
      if (touchMoveLocked) return;
      touchMoveLocked = true;
      root.addEventListener("touchmove", preventClaimedTouchMove, {
        passive: false,
        capture: true,
      });
    };
    const unlockTouchMove = () => {
      if (!touchMoveLocked) return;
      touchMoveLocked = false;
      root.removeEventListener("touchmove", preventClaimedTouchMove, true);
    };
    let detachMove = () => {};
    const release = () => {
      const active = gesture;
      gesture = null;
      layersDirty = false;
      layersObserver.disconnect();
      detachMove();
      unlockTouchMove();
      if (active?.claimed) suppressClick = true;
      if (active !== null) releasePointer(active.id);
    };
    releaseGesture = release;
    const cancel = () => {
      if (gesture === null) return;
      const wasClaimed = gesture.claimed;
      release();
      // If a touch on the chat yielded to vertical scroll without claiming a drag,
      // let an already-running slide toward the requested state finish undisturbed.
      if (
        !wasClaimed &&
        (stageAnim !== null || drawerAnim !== null) &&
        target === (requested.current ? 0 : -width)
      ) {
        return;
      }
      velocity = 0;
      animate(requested.current);
    };
    let attachMove = () => {};
    const begin = (
      id: number,
      pointerType: string,
      clientX: number,
      clientY: number,
      time: number,
      opening: boolean,
    ) => {
      // Only pause an in-flight slide immediately when grabbing the drawer/backdrop directly.
      // Touches on the chat while a close slide is finishing stay unblocked for vertical scroll
      // and only capture mid-flight motion once an opening horizontal drag is actually claimed.
      if (!opening || (stageAnim === null && drawerAnim === null)) {
        const hadAnim = stageAnim !== null || drawerAnim !== null;
        stopMotion(true);
        if (hadAnim) paint();
      }
      if (width === 0) width = element.offsetWidth;
      velocity = 0;
      layersDirty = false;
      gesture = {
        id,
        pointerType,
        x: clientX,
        y: clientY,
        base: x,
        open: requested.current,
        opening,
        claimed: false,
        samples: [{ x, time }],
      };
      attachMove();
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
    const move = (event: PointerEvent) => {
      const active = gesture;
      if (active === null) return;
      if (
        event.defaultPrevented ||
        (active.pointerType === "touch" && activeTouchPointers.size !== 1) ||
        !activeAvailable()
      )
        return cancel();
      const dx = event.clientX - active.x;
      const dy = Math.abs(event.clientY - active.y);
      if (!active.claimed) {
        if ((dy > 8 && dy >= Math.abs(dx) / 1.5) || (active.opening && dx < -8)) return cancel();
        if ((active.opening ? dx : Math.abs(dx)) < 8 || Math.abs(dx) < dy * 1.5) return;
        if (stageAnim !== null || drawerAnim !== null) {
          stopMotion(true);
          active.base = x;
          active.x = event.clientX;
          active.samples = [{ x, time: event.timeStamp }];
        }
        active.claimed = true;
        if (active.pointerType === "touch") {
          capturePointer(root, active.id);
          lockTouchMove();
        } else {
          capturePointer(edge, active.id);
        }
      }
      if (active.pointerType !== "touch" && event.cancelable) event.preventDefault();
      dragTo(event.clientX, event.timeStamp);
    };
    const finish = (event: PointerEvent) => {
      const active = gesture;
      if (active === null) return;
      if (
        !active.claimed ||
        event.defaultPrevented ||
        (active.pointerType === "touch" && activeTouchPointers.size !== 0) ||
        !activeAvailable()
      )
        return cancel();
      if (active.pointerType !== "touch" && event.cancelable) event.preventDefault();
      dragTo(event.clientX, event.timeStamp, true);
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

    // Pointer Events keep resting vertical scroll on the browser compositor without
    // registering a permanent non-passive touchmove listener on conversation ancestors.
    const pointerDown = (event: PointerEvent) => {
      if (event.pointerType === "touch") {
        if (gesture !== null && gesture.pointerType !== "touch") cancel();
        if (gesture === null && event.isPrimary) activeTouchPointers.clear();
        activeTouchPointers.add(event.pointerId);
        if (activeTouchPointers.size !== 1 || !event.isPrimary) {
          cancel();
          return;
        }
        suppressClick = false;
        if (gesture !== null || !available()) return;
        const origin = event.target;
        if (!(origin instanceof Element) || !root.contains(origin)) return;
        const maskOwnedByLeft =
          (origin === mask || mask.contains(origin)) &&
          stageEl.getAttribute("data-phone-stage-active") === "left";
        const closing = edge.contains(origin) || maskOwnedByLeft;
        if (!closing) {
          if (
            origin === mask ||
            mask.contains(origin) ||
            otherOwnsStage() ||
            !root.hasAttribute("data-sidebar-collapsed") ||
            !isPhoneSidebarGestureTarget(root, origin) ||
            origin.closest('[role="button"], label, [data-sidebar-right-panel]')
          )
            return;
        }
        begin(event.pointerId, "touch", event.clientX, event.clientY, event.timeStamp, !closing);
        return;
      }
      if (gesture !== null && (gesture.pointerType === "touch" || gesture.id !== event.pointerId))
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
      begin(
        event.pointerId,
        event.pointerType,
        event.clientX,
        event.clientY,
        event.timeStamp,
        false,
      );
      capturePointer(edge, event.pointerId);
    };
    const pointerMove = (event: PointerEvent) => {
      if (gesture !== null && gesture.id === event.pointerId) move(event);
    };
    attachMove = () => {
      if (moveListening) return;
      moveListening = true;
      document.addEventListener("pointermove", pointerMove, true);
    };
    detachMove = () => {
      if (!moveListening) return;
      moveListening = false;
      document.removeEventListener("pointermove", pointerMove, true);
    };
    const pointerUp = (event: PointerEvent) => {
      if (event.pointerType === "touch") activeTouchPointers.delete(event.pointerId);
      if (gesture !== null && gesture.id === event.pointerId) finish(event);
    };
    const pointerCancel = (event: PointerEvent) => {
      if (event.pointerType === "touch") activeTouchPointers.delete(event.pointerId);
      if (
        gesture !== null &&
        (gesture.id === event.pointerId ||
          (gesture.pointerType === "touch" && event.pointerType === "touch"))
      )
        cancel();
    };
    const lostCapture = (event: PointerEvent) => {
      if (event.target !== event.currentTarget) return;
      if (gesture !== null && gesture.id === event.pointerId) cancel();
    };
    const resetPointers = () => {
      activeTouchPointers.clear();
      cancel();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") resetPointers();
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
    const win = document.defaultView;
    // Document pointer listeners also detect a second contact outside the frame without
    // blocking compositor vertical scroll on the conversation.
    document.addEventListener("pointerdown", pointerDown, true);
    document.addEventListener("pointerup", pointerUp, true);
    document.addEventListener("pointercancel", pointerCancel, true);
    document.addEventListener("visibilitychange", onVisibilityChange);
    win?.addEventListener("blur", resetPointers);
    root.addEventListener("click", click, true);
    root.addEventListener("lostpointercapture", lostCapture);
    edge.addEventListener("lostpointercapture", lostCapture);
    reduced.addEventListener("change", preference);
    return () => {
      controls.current = null;
      activeTouchPointers.clear();
      release();
      stopMotion(false);
      if (stageEl.getAttribute("data-phone-stage-active") === "left") {
        stageEl.style.transform = "";
        stageEl.removeAttribute("data-phone-stage-active");
        mask.style.opacity = "";
        mask.style.visibility = "";
        mask.style.pointerEvents = "";
        coordinator?.release("left");
      }
      element.style.transform = "";
      element.style.opacity = "";
      element.style.visibility = "";
      element.inert = false;
      resize.disconnect();
      reduced.removeEventListener("change", preference);
      document.removeEventListener("pointerdown", pointerDown, true);
      document.removeEventListener("pointerup", pointerUp, true);
      document.removeEventListener("pointercancel", pointerCancel, true);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      win?.removeEventListener("blur", resetPointers);
      root.removeEventListener("click", click, true);
      root.removeEventListener("lostpointercapture", lostCapture);
      edge.removeEventListener("lostpointercapture", lostCapture);
    };
  }, [enabled, frame, drawer, stage, backdrop, coordinator]);

  useLayoutEffect(() => {
    controls.current?.target(open);
  }, [open, enabled]);
  return enabled && present;
}
