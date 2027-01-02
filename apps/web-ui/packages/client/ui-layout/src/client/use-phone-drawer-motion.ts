/** Local phone drawer spring and direct manipulation. No Thread state. */
import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
import {
  publishPhoneStageMotion,
  rubberBandClamp,
  triggerMobileHapticImpact,
  type PhoneStageFrame,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  canAnimatePhoneDrawer,
  fadePhoneDrawer,
  slidePhoneDrawer,
  type PhoneDrawerSlide,
} from "./phone-drawer-slide.ts";
import { rubberBandTravel } from "./phone-drawer-spring.ts";
import { isPhoneDrawerCloseTarget, isPhoneSidebarGestureTarget } from "./phone-sidebar-swipe.ts";
import {
  PHONE_DRAWER_CLOSED_OPACITY,
  PHONE_DRAWER_PARALLAX,
  PHONE_STAGE_OPEN_SCALE,
  type PhoneStageCoordinator,
} from "./phone-stage-coordinator.ts";

const EDGE_SWIPE_ZONE_PX = 28;
const EDGE_DRAG_THRESHOLD_PX = 5;
const MID_DRAG_THRESHOLD_PX = 8;
const EDGE_SLOPE_RATIO = 0.85;
const MID_SLOPE_RATIO = 1.15;
/** Rows scroll vertically and take taps, so a closing swipe over them has to be flatter. */
const LIST_SLOPE_RATIO = 1.5;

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
  const controls = useRef<{ target: (open: boolean) => void; moving: () => boolean } | null>(null);
  const waiting = useRef<(() => void)[]>([]);
  /**
   * Runs once the drawer is at rest. Checked after the current commit, because an effect cleanup
   * asks before the same commit has started the slide.
   */
  const whenSettled = useCallback((run: () => void) => {
    queueMicrotask(() => {
      if (controls.current?.moving() === true) waiting.current.push(run);
      else run();
    });
  }, []);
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
      // A close can queue focus return, then phone layout turns off before `rest`.
      for (const run of waiting.current.splice(0)) run();
      return;
    }
    const edge = element.querySelector<HTMLElement>("[data-phone-drawer-edge]");
    if (edge === null) return;
    const document = root.ownerDocument;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)");
    let width = element.offsetWidth;
    let x = requested.current ? 0 : -width;
    let target = x;
    let dragRaf: number | null = null;
    let slide: PhoneDrawerSlide | null = null;
    let suppressClick = false;
    let touchSequenceActive = false;
    let gesture: {
      id: number;
      source: "touch" | "pointer";
      pointerType: string;
      x: number;
      y: number;
      base: number;
      open: boolean;
      opening: boolean;
      fromEdge: boolean;
      fromList: boolean;
      claimed: boolean;
      samples: { x: number; time: number }[];
    } | null = null;
    const activeTouchPointers = new Set<number>();
    let capturedElement: HTMLElement | null = null;
    let moveListening = false;
    let touchMoveLocked = false;
    let touchEndListening = false;
    let lastDrawerTransform = "";
    let lastDrawerOpacity = "";
    let lastStageTransform: string | null = null;
    let lastStageActive: boolean | null = null;
    let lastDrawerVisible: boolean | null = null;
    let lastMaskVisible: boolean | null = null;
    let lastInert = !requested.current;
    element.inert = lastInert;
    let lastShield = false;
    let lastMaskPointerEvents: string | null = null;
    let lastOpacity = "";
    const otherOwnsStage = (): boolean =>
      stageEl.getAttribute("data-phone-stage-active") === "right" ||
      (coordinator !== undefined && coordinator.owner() === "right");
    const progressFor = (pos: number): number =>
      width > 0 ? Math.max(0, Math.min(1, 1 + pos / width)) : 0;
    const round = (value: number, steps: number): number => Math.round(value * steps) / steps;
    const drawerTransformFor = (p: number): string =>
      `translate3d(${round((p - 1) * width * PHONE_DRAWER_PARALLAX, 100)}px, 0, 0)`;
    const drawerOpacityFor = (p: number): number =>
      round(PHONE_DRAWER_CLOSED_OPACITY + (1 - PHONE_DRAWER_CLOSED_OPACITY) * p, 1000);
    // Past either end only the card gives way; the drawer underneath has nowhere further to go.
    const stageFrameFor = (pos: number): PhoneStageFrame => ({
      x: round(pos + width, 100),
      scale: round(1 - (1 - PHONE_STAGE_OPEN_SCALE) * progressFor(pos), 10000),
      coveredFrom: null,
    });
    const stageTransformFor = (pos: number): string => {
      const { x: offset, scale } = stageFrameFor(pos);
      return `translate3d(${offset}px, 0, 0) scale(${scale})`;
    };
    const stopMotion = (captureVisual = false) => {
      if (slide !== null) {
        if (captureVisual) x = slide.motion().x;
        slide.cancel();
        slide = null;
      }
      if (dragRaf !== null) {
        cancelAnimationFrame(dragRaf);
        dragRaf = null;
      }
    };
    const rest = (nextOpen: boolean) => {
      setPresent(nextOpen);
      for (const run of waiting.current.splice(0)) run();
    };
    let releaseGesture: () => void = () => {};
    const setShield = (next: boolean) => {
      if (lastShield === next) return;
      lastShield = next;
      edge.toggleAttribute("data-phone-drawer-shield", next);
    };
    const yieldStage = () => {
      releaseGesture();
      stopMotion();
      x = -width;
      target = -width;
      setShield(false);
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
      rest(false);
    };
    const paint = (closing = false) => {
      const p = progressFor(x);
      const visible = closing || x > -width + 0.5 || target === 0 || gesture?.claimed === true;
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
      // `inert` restyles every row, which would hold back the first frame of a close. The shield
      // takes the taps until the drawer is off screen, and lets a finger catch it on the way.
      if (lastInert === visible) {
        lastInert = !visible;
        element.inert = !visible;
      }
      setShield(closing);
      if (visible) {
        coordinator?.claim("left", yieldStage);
        if (
          lastStageActive !== true ||
          stageEl.getAttribute("data-phone-stage-active") !== "left"
        ) {
          lastStageActive = true;
          stageEl.setAttribute("data-phone-stage-active", "left");
        }
        const nextStageTransform = stageTransformFor(x);
        if (lastStageTransform !== nextStageTransform) {
          lastStageTransform = nextStageTransform;
          stageEl.style.transform = nextStageTransform;
          publishPhoneStageMotion({ frames: [stageFrameFor(x)], duration: 0 });
        }
        if (lastMaskVisible !== true) {
          lastMaskVisible = true;
          mask.style.visibility = "visible";
        }
        const nextMaskPe = closing ? "none" : "";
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
          publishPhoneStageMotion({ frames: [stageFrameFor(-width)], duration: 0 });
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
    const animate = (nextOpen: boolean, releaseVelocity = 0) => {
      if (gesture !== null) return;
      if (width === 0) width = element.offsetWidth;
      if (!nextOpen && otherOwnsStage()) {
        yieldStage();
        return;
      }
      const nextTarget = nextOpen ? 0 : -width;
      // The owner echoes every release back as state; restarting would drop the finger's speed.
      if (slide?.target === nextTarget) return;
      const from = slide?.motion() ?? { x, velocity: releaseVelocity };
      stopMotion();
      target = nextTarget;
      // A closed-state preview stays inert and outside the modal/focus lifetime.
      if (nextOpen) setPresent(true);
      // Inline styles hold the resting state from the start, so the animation needs no fill and
      // finishes without a flash.
      x = target;
      if (Math.abs(target - from.x) < 0.5 || !canAnimatePhoneDrawer(stageEl, element, mask)) {
        paint();
        rest(nextOpen);
        return;
      }
      paint(!nextOpen);
      const settled = () => {
        slide = null;
        paint();
        rest(nextOpen);
      };
      if (reduced.matches) {
        const appear = [{ opacity: 0 }, { opacity: 1 }];
        const shown = { transform: drawerTransformFor(1), opacity: 1 };
        slide = fadePhoneDrawer(
          target,
          [
            { element: stageEl, keyframes: appear },
            { element, keyframes: nextOpen ? appear : [shown, shown] },
          ],
          settled,
        );
        return;
      }
      const started = slidePhoneDrawer(
        from,
        target,
        [
          { element: stageEl, frame: (pos) => ({ transform: stageTransformFor(pos) }) },
          {
            element,
            frame: (pos) => {
              const p = progressFor(pos);
              return { transform: drawerTransformFor(p), opacity: drawerOpacityFor(p) };
            },
          },
          { element: mask, frame: (pos) => ({ opacity: progressFor(pos) }) },
        ],
        settled,
      );
      slide = started;
      publishPhoneStageMotion({
        frames: started.positions.map(stageFrameFor),
        duration: started.duration,
      });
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
    const findTouchById = (touches: TouchList, id: number): Touch | null => {
      for (let i = 0; i < touches.length; i += 1) {
        const item = touches.item(i);
        if (item !== null && item.identifier === id) return item;
      }
      return null;
    };
    let onTouchMove: (event: TouchEvent) => void = () => {};
    let onTouchEnd: (event: TouchEvent) => void = () => {};
    let onTouchCancel: (event: TouchEvent) => void = () => {};
    const preventClaimedTouchMove = (event: TouchEvent) => {
      if (gesture?.source === "touch") {
        onTouchMove(event);
        return;
      }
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
    const attachTouchEnd = () => {
      if (touchEndListening) return;
      touchEndListening = true;
      document.addEventListener("touchend", onTouchEnd, true);
      document.addEventListener("touchcancel", onTouchCancel, true);
    };
    const detachTouchEnd = () => {
      if (!touchEndListening) return;
      touchEndListening = false;
      document.removeEventListener("touchend", onTouchEnd, true);
      document.removeEventListener("touchcancel", onTouchCancel, true);
    };
    let detachMove = () => {};
    const release = () => {
      const active = gesture;
      gesture = null;
      layersDirty = false;
      layersObserver.disconnect();
      detachMove();
      unlockTouchMove();
      detachTouchEnd();
      if (active?.claimed) suppressClick = true;
      if (active !== null) releasePointer(active.id);
    };
    releaseGesture = release;
    const cancel = () => {
      if (gesture === null) return;
      const wasClaimed = gesture.claimed;
      release();
      const settledX = requested.current ? 0 : -width;
      // If a touch yielded without claiming a drag (vertical scroll or opposite-edge swipe),
      // avoid disturbing an already-running slide or forcing an unnecessary resting repaint.
      if (!wasClaimed) {
        if (slide !== null ? slide.target === settledX : Math.abs(x - settledX) < 0.5) return;
      }
      animate(requested.current);
    };
    let attachMove = () => {};
    const observeBlockingLayers = () => {
      // Observe top-level body portals and overlay/drawer containers instead of
      // the full document subtree so streaming chat DOM churn never fires here.
      layersObserver.observe(document.body, { childList: true });
      const overlayLayer = root.querySelector("[data-shell-overlay]");
      if (overlayLayer !== null) {
        layersObserver.observe(overlayLayer, {
          subtree: true,
          childList: true,
          attributes: true,
          attributeFilter: ["aria-modal", "role", "open"],
        });
      }
    };
    /** Unresisted finger position for what is on screen, so a grab past an end stays put. */
    const travelAt = (pos: number): number => {
      const end = Math.max(-width, Math.min(0, pos));
      return end + rubberBandTravel(pos - end, width);
    };
    const begin = (
      id: number,
      pointerType: string,
      clientX: number,
      clientY: number,
      time: number,
      start: { opening: boolean; fromEdge: boolean; fromList: boolean },
      source: "touch" | "pointer" = "pointer",
    ) => {
      // Only pause an in-flight slide immediately when grabbing its edge or backdrop directly.
      // Touches on the chat or the rows keep scrolling and tapping while it finishes, and
      // capture mid-flight motion once a horizontal drag is actually claimed.
      if (!start.opening && !start.fromList) {
        const moving = slide !== null;
        stopMotion(true);
        if (moving) paint();
      }
      if (width === 0) width = element.offsetWidth;
      layersDirty = false;
      gesture = {
        id,
        source,
        pointerType,
        x: clientX,
        y: clientY,
        base: travelAt(x),
        open: requested.current,
        ...start,
        claimed: false,
        samples: [{ x, time }],
      };
      if (source === "touch") {
        lockTouchMove();
        attachTouchEnd();
      } else {
        attachMove();
      }
      observeBlockingLayers();
    };
    const dragTo = (clientX: number, time: number, immediate = false) => {
      const active = gesture;
      if (active === null) return;
      x = rubberBandClamp(active.base + clientX - active.x, -width, 0, width);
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
    const classifyAndMove = (
      clientX: number,
      clientY: number,
      timeStamp: number,
      event: TouchEvent | PointerEvent,
    ) => {
      const active = gesture;
      if (active === null) return;
      const dx = clientX - active.x;
      const dy = Math.abs(clientY - active.y);
      const threshold = active.fromEdge ? EDGE_DRAG_THRESHOLD_PX : MID_DRAG_THRESHOLD_PX;
      const slopeRatio = active.fromEdge
        ? EDGE_SLOPE_RATIO
        : active.fromList
          ? LIST_SLOPE_RATIO
          : MID_SLOPE_RATIO;
      if (!active.claimed) {
        const directionalDx = active.opening ? dx : active.fromList ? -dx : Math.abs(dx);
        if (
          // A row being dragged to a new place already consumes its moves.
          (active.fromList && event.defaultPrevented) ||
          (dy > threshold && dy >= Math.abs(dx) / slopeRatio) ||
          directionalDx < -threshold
        ) {
          cancel();
          return;
        }
        if (directionalDx < threshold || Math.abs(dx) < dy * slopeRatio) {
          // On iOS WKWebView, preempt UIScrollView vertical scrolling once early
          // horizontal intent is clear before the full claim threshold is reached.
          if (
            active.source === "touch" &&
            directionalDx > 2 &&
            Math.abs(dx) >= dy * slopeRatio &&
            event.cancelable
          ) {
            event.preventDefault();
          }
          return;
        }
        if (slide !== null) {
          stopMotion(true);
          active.base = travelAt(x);
          active.x = clientX;
          active.samples = [{ x, time: timeStamp }];
        } else {
          // Re-anchor past the activation deadzone so slow drags emerge smoothly from 0px
          // without an abrupt 8px jump while fast flicks preserve their initial travel.
          active.x += Math.sign(dx) * threshold;
          active.samples = [{ x, time: timeStamp }];
        }
        active.claimed = true;
        if (active.source === "touch") {
          if (event.cancelable) event.preventDefault();
        } else if (active.pointerType === "touch") {
          capturePointer(root, active.id);
          lockTouchMove();
        } else {
          capturePointer(edge, active.id);
        }
      } else if (
        (active.source === "touch" || active.pointerType !== "touch") &&
        event.cancelable
      ) {
        event.preventDefault();
      }
      // Touch events on iOS/mobile already coalesce to the display VSync cadence;
      // painting synchronously removes a full frame of rAF latency and 120Hz judder.
      dragTo(clientX, timeStamp, active.source === "touch");
    };
    const move = (event: PointerEvent) => {
      const active = gesture;
      if (active === null || active.source !== "pointer") return;
      if (
        event.defaultPrevented ||
        (active.pointerType === "touch" && activeTouchPointers.size !== 1) ||
        !activeAvailable()
      )
        return cancel();
      classifyAndMove(event.clientX, event.clientY, event.timeStamp, event);
    };
    const completeGesture = (
      clientX: number,
      timeStamp: number,
      defaultPrevented: boolean,
      noRemainingTouches: boolean,
      event: TouchEvent | PointerEvent,
    ) => {
      const active = gesture;
      if (active === null) return;
      if (
        !active.claimed ||
        defaultPrevented ||
        (active.pointerType === "touch" && !noRemainingTouches) ||
        !activeAvailable()
      )
        return cancel();
      if (active.pointerType !== "touch" && event.cancelable) event.preventDefault();
      dragTo(clientX, timeStamp, true);
      const first = active.samples[0];
      const velocity =
        first && timeStamp > first.time ? ((x - first.x) / (timeStamp - first.time)) * 1000 : 0;
      const nextOpen = x + velocity * 0.15 > -width * 0.5;
      const stateChanged = nextOpen !== active.open;
      release();
      if (stateChanged) {
        triggerMobileHapticImpact("light");
      }
      animate(nextOpen, velocity);
      change.current(nextOpen);
    };
    const finish = (event: PointerEvent) => {
      if (gesture === null || gesture.source !== "pointer") return;
      completeGesture(
        event.clientX,
        event.timeStamp,
        event.defaultPrevented,
        activeTouchPointers.size === 0,
        event,
      );
    };
    /** Which drag a touch at `origin` may become, or null when it belongs to the content. */
    const resolveStart = (
      origin: Element,
      clientX: number,
    ): { opening: boolean; fromEdge: boolean; fromList: boolean } | null => {
      const maskOwnedByLeft =
        (origin === mask || mask.contains(origin)) &&
        stageEl.getAttribute("data-phone-stage-active") === "left";
      if (edge.contains(origin) || maskOwnedByLeft) {
        return { opening: false, fromEdge: false, fromList: false };
      }
      if (element.contains(origin)) {
        return requested.current && isPhoneDrawerCloseTarget(element, origin)
          ? { opening: false, fromEdge: false, fromList: true }
          : null;
      }
      if (
        origin === mask ||
        mask.contains(origin) ||
        otherOwnsStage() ||
        !root.hasAttribute("data-sidebar-collapsed")
      ) {
        return null;
      }
      const rootRect = root.getBoundingClientRect();
      // Leave the right screen edge exclusively to the rightbar swipe gesture.
      if (
        rootRect.width > EDGE_SWIPE_ZONE_PX * 2 &&
        clientX >= rootRect.right - EDGE_SWIPE_ZONE_PX
      ) {
        return null;
      }
      const fromEdge = clientX <= rootRect.left + EDGE_SWIPE_ZONE_PX;
      if (!isPhoneSidebarGestureTarget(root, origin, false, undefined, fromEdge ? "left" : false)) {
        return null;
      }
      if (!fromEdge && origin.closest('[role="button"], label, [data-sidebar-right-panel]')) {
        return null;
      }
      if (fromEdge && origin.closest("[data-sidebar-right-panel]")) return null;
      return { opening: true, fromEdge, fromList: false };
    };
    onTouchMove = (event: TouchEvent) => {
      const active = gesture;
      if (active === null || active.source !== "touch") return;
      if (event.touches.length !== 1 || !activeAvailable()) {
        cancel();
        return;
      }
      const touch = findTouchById(event.touches, active.id);
      if (touch === null) {
        cancel();
        return;
      }
      classifyAndMove(touch.clientX, touch.clientY, event.timeStamp, event);
    };
    onTouchEnd = (event: TouchEvent) => {
      if (event.touches.length === 0) {
        touchSequenceActive = false;
      }
      const active = gesture;
      if (active === null || active.source !== "touch") return;
      const touch = findTouchById(event.changedTouches, active.id);
      if (touch === null) return;
      completeGesture(
        touch.clientX,
        event.timeStamp,
        event.defaultPrevented,
        event.touches.length === 0,
        event,
      );
    };
    onTouchCancel = (event: TouchEvent) => {
      if (event.touches.length === 0) {
        touchSequenceActive = false;
      }
      if (gesture !== null && gesture.source === "touch") {
        cancel();
      }
    };
    // Resting passive touchstart intercepts touch swipes on iOS WKWebView before
    // UIScrollView claims the gesture, attaching a non-passive touchmove listener
    // only for the active touch and removing it immediately when scrolling vertically.
    const onTouchStart = (event: TouchEvent) => {
      touchSequenceActive = true;
      if (event.touches.length !== 1) {
        cancel();
        return;
      }
      suppressClick = false;
      if (gesture !== null) {
        if (gesture.source !== "touch") cancel();
        else return;
      }
      if (!available()) return;
      const touch = event.touches.item(0);
      if (touch === null) return;
      const origin = event.target;
      if (!(origin instanceof Element) || !root.contains(origin)) return;
      const start = resolveStart(origin, touch.clientX);
      if (start === null) return;
      begin(
        touch.identifier,
        "touch",
        touch.clientX,
        touch.clientY,
        event.timeStamp,
        start,
        "touch",
      );
    };

    // Pointer Events handle mouse/pen edge dragging and pointer-only touch runtimes
    // without registering a permanent non-passive touchmove listener on conversation ancestors.
    const pointerDown = (event: PointerEvent) => {
      if (event.pointerType === "touch") {
        if (touchSequenceActive) return;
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
        const start = resolveStart(origin, event.clientX);
        if (start === null) return;
        begin(event.pointerId, "touch", event.clientX, event.clientY, event.timeStamp, start);
        return;
      }
      touchSequenceActive = false;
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
      begin(event.pointerId, event.pointerType, event.clientX, event.clientY, event.timeStamp, {
        opening: false,
        fromEdge: false,
        fromList: false,
      });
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
      touchSequenceActive = false;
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
      if (gesture !== null) {
        cancel();
        return;
      }
      stopMotion();
      target = requested.current ? 0 : -width;
      x = target;
      paint();
      rest(requested.current);
    });
    resize.observe(element);
    controls.current = {
      target: (nextOpen) => {
        if (gesture !== null && gesture.open !== nextOpen) cancel();
        animate(nextOpen);
      },
      moving: () => slide !== null || gesture?.claimed === true,
    };
    paint();
    setPresent(requested.current);
    const win = document.defaultView;
    // Document pointer listeners also detect a second contact outside the frame without
    // blocking compositor vertical scroll on the conversation.
    document.addEventListener("touchstart", onTouchStart, { passive: true, capture: true });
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
      touchSequenceActive = false;
      activeTouchPointers.clear();
      release();
      stopMotion();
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
      setShield(false);
      resize.disconnect();
      reduced.removeEventListener("change", preference);
      document.removeEventListener("touchstart", onTouchStart, true);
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
  return { present: enabled && present, whenSettled };
}
