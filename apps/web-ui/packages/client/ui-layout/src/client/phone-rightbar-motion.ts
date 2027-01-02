/** Phone-only right-panel iOS Navigation Push motion. The panel owner paints only its docked surface. */
import type { RightbarOwnerProps } from "./index.ts";
import { SIDEBAR_AUTO_COLLAPSE } from "./columns.ts";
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
import { isPhoneSidebarGestureTarget } from "./phone-sidebar-swipe.ts";
import { PHONE_DRAWER_PARALLAX, type PhoneStageCoordinator } from "./phone-stage-coordinator.ts";

const EDGE_SWIPE_ZONE_PX = 28;
const EDGE_DRAG_THRESHOLD_PX = 5;
const MID_DRAG_THRESHOLD_PX = 8;
const EDGE_SLOPE_RATIO = 0.85;
const MID_SLOPE_RATIO = 1.15;

export function bindPhoneRightbarMotion(
  frame: HTMLElement,
  surface: Parameters<RightbarOwnerProps["bindSwipeNavigation"]>[0],
  stage: HTMLElement | null = null,
  backdrop: HTMLElement | null = null,
  coordinator?: PhoneStageCoordinator,
): ReturnType<RightbarOwnerProps["bindSwipeNavigation"]> {
  const { element, paint, onExpandedChange } = surface;
  const document = frame.ownerDocument;
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  let expanded = surface.expanded;
  let width = element.offsetWidth;
  let frameRect = frame.getBoundingClientRect();
  let frameWidth = frameRect.width;
  let x = expanded ? 0 : width;
  let target = x;
  let dragRaf: number | null = null;
  let slide: PhoneDrawerSlide | null = null;
  let suppressClick = false;
  let touchSequenceActive = false;
  let gesture: {
    id: number;
    source: "touch" | "pointer";
    x: number;
    y: number;
    base: number;
    opening: boolean;
    fromEdge: boolean;
    interrupting: boolean;
    claimed: boolean;
    origin: Element;
    samples: { x: number; time: number }[];
  } | null = null;
  const activeTouchPointers = new Set<number>();
  let capturedPointerId: number | null = null;
  let moveListening = false;
  let touchMoveLocked = false;
  let touchEndListening = false;
  let lastStageActive: boolean | null = null;
  let lastStageTransform: string | null = null;
  let lastMaskVisible: boolean | null = null;
  let lastMaskPointerEvents: string | null = null;
  let lastMaskOpacity = "";

  const ownsStage = (): boolean =>
    stage !== null && stage.getAttribute("data-phone-stage-active") === "right";
  const otherOwnsStage = (): boolean =>
    (stage !== null && stage.getAttribute("data-phone-stage-active") === "left") ||
    (coordinator !== undefined && coordinator.owner() === "left");

  const progressFor = (pos: number, openFallback = expanded): number =>
    width > 0 ? Math.max(0, Math.min(1, 1 - pos / width)) : openFallback ? 1 : 0;

  const stageOffsetFor = (p: number): number =>
    Math.round(-p * width * PHONE_DRAWER_PARALLAX * 100) / 100;
  const stageTransformFor = (p: number): string => `translate3d(${stageOffsetFor(p)}px, 0, 0)`;
  const stageFrameFor = (pos: number): PhoneStageFrame => ({
    x: stageOffsetFor(progressFor(pos)),
    scale: 1,
    coveredFrom: Math.max(0, Math.round(pos * 100) / 100),
  });

  const rightbarTransformFor = (pos: number): string =>
    `translate3d(${Math.round(pos * 100) / 100}px, 0, 0)`;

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

  let endGestureRef: () => void = () => {};
  const yieldStage = () => {
    endGestureRef();
    stopMotion();
    const wasExpanded = expanded;
    expanded = false;
    x = width;
    target = width;
    paint(x, false);
    lastStageActive = null;
    lastStageTransform = null;
    lastMaskVisible = null;
    lastMaskPointerEvents = null;
    lastMaskOpacity = "";
    if (wasExpanded) onExpandedChange(false);
  };

  const applyVisuals = (animatingClosing = false) => {
    const visible =
      animatingClosing ||
      (width > 0 ? x < width - 0.5 || target === 0 : expanded) ||
      gesture?.claimed === true;
    const p = progressFor(x, visible);
    paint(x, visible);
    if (visible) {
      coordinator?.claim("right", yieldStage);
      if (stage !== null) {
        if (lastStageActive !== true || stage.getAttribute("data-phone-stage-active") !== "right") {
          lastStageActive = true;
          stage.setAttribute("data-phone-stage-active", "right");
        }
        const nextStageTransform = stageTransformFor(p);
        if (lastStageTransform !== nextStageTransform) {
          lastStageTransform = nextStageTransform;
          stage.style.transform = nextStageTransform;
        }
        publishPhoneStageMotion({ frames: [stageFrameFor(x)], duration: 0 });
      }
      if (backdrop !== null) {
        if (lastMaskVisible !== true) {
          lastMaskVisible = true;
          backdrop.style.visibility = "visible";
        }
        const nextMaskPe = animatingClosing && !expanded ? "none" : "";
        if (lastMaskPointerEvents !== nextMaskPe) {
          lastMaskPointerEvents = nextMaskPe;
          backdrop.style.pointerEvents = nextMaskPe;
        }
        const opacity = String(Math.round(p * 1000) / 1000);
        if (lastMaskOpacity !== opacity) {
          lastMaskOpacity = opacity;
          backdrop.style.opacity = opacity;
        }
      }
    } else if (!otherOwnsStage()) {
      if (stage !== null) {
        if (
          lastStageActive !== false ||
          stage.getAttribute("data-phone-stage-active") === "right"
        ) {
          lastStageActive = false;
          if (stage.getAttribute("data-phone-stage-active") === "right") {
            stage.removeAttribute("data-phone-stage-active");
          }
        }
        if (lastStageTransform !== "") {
          lastStageTransform = "";
          stage.style.transform = "";
          publishPhoneStageMotion({
            frames: [{ x: 0, scale: 1, coveredFrom: null }],
            duration: 0,
          });
        }
      }
      if (backdrop !== null) {
        if (lastMaskVisible !== false) {
          lastMaskVisible = false;
          backdrop.style.visibility = "hidden";
        }
        if (lastMaskPointerEvents !== "none") {
          lastMaskPointerEvents = "none";
          backdrop.style.pointerEvents = "none";
        }
        if (lastMaskOpacity !== "0") {
          lastMaskOpacity = "0";
          backdrop.style.opacity = "0";
        }
      }
      coordinator?.release("right");
    }
  };

  const animate = (nextOpen: boolean, releaseVelocity = 0) => {
    if (width === 0) width = element.offsetWidth;
    if (!nextOpen && otherOwnsStage()) {
      yieldStage();
      return;
    }
    const nextTarget = nextOpen ? 0 : width;
    if (slide?.target === nextTarget) return;
    const from = slide?.motion() ?? { x, velocity: releaseVelocity };
    stopMotion();
    target = nextTarget;
    // Inline styles hold the resting state from the start, so the animation needs no fill and
    // finishes without a flash.
    x = target;
    if (
      Math.abs(target - from.x) < 0.5 ||
      stage === null ||
      !canAnimatePhoneDrawer(stage, ...(backdrop === null ? [] : [backdrop]))
    ) {
      applyVisuals(false);
      return;
    }
    applyVisuals(!nextOpen);
    const panels = [
      ...element.querySelectorAll<HTMLElement>("[data-sidebar-right-motion-target]"),
    ].filter((node) => canAnimatePhoneDrawer(node));
    const settled = () => {
      slide = null;
      applyVisuals(false);
    };
    if (reduced.matches) {
      const shown = { transform: rightbarTransformFor(0) };
      const keyframes = [
        { ...shown, opacity: nextOpen ? 0 : 1 },
        { ...shown, opacity: nextOpen ? 1 : 0 },
      ];
      slide = fadePhoneDrawer(
        target,
        panels.map((node) => ({ element: node, keyframes })),
        settled,
      );
      return;
    }
    const started = slidePhoneDrawer(
      from,
      target,
      [
        {
          element: stage,
          frame: (pos) => ({ transform: stageTransformFor(progressFor(pos, expanded)) }),
        },
        ...(backdrop === null
          ? []
          : [
              {
                element: backdrop,
                frame: (pos: number) => ({ opacity: progressFor(pos, expanded) }),
              },
            ]),
        ...panels.map((node) => ({
          element: node,
          frame: (pos: number) => ({ transform: rightbarTransformFor(pos) }),
        })),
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
  const available = () =>
    frame.hasAttribute("data-phone") &&
    frameWidth < SIDEBAR_AUTO_COLLAPSE &&
    frame.hasAttribute("data-sidebar-collapsed") &&
    element.isConnected &&
    element.closest("[hidden]") === null &&
    document.querySelector(LAYER_SELECTOR) === null &&
    document.getSelection()?.isCollapsed !== false;
  let layersDirty = false;
  const activeAvailable = () => {
    if (
      !frame.hasAttribute("data-phone") ||
      frameWidth >= SIDEBAR_AUTO_COLLAPSE ||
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
  const capturePointer = (id: number) => {
    if (typeof frame.setPointerCapture !== "function") return;
    try {
      frame.setPointerCapture(id);
      capturedPointerId = id;
    } catch {
      // Ignore synthetic or already-canceled pointers.
    }
  };

  const releasePointer = () => {
    const id = capturedPointerId;
    capturedPointerId = null;
    if (id === null) return;
    try {
      if (
        typeof frame.hasPointerCapture === "function" &&
        typeof frame.releasePointerCapture === "function" &&
        frame.hasPointerCapture(id)
      ) {
        frame.releasePointerCapture(id);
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
    if (gesture?.claimed && event.cancelable) {
      event.preventDefault();
    }
  };

  const lockTouchMove = () => {
    if (touchMoveLocked) return;
    touchMoveLocked = true;
    frame.addEventListener("touchmove", preventClaimedTouchMove, {
      passive: false,
      capture: true,
    });
  };

  const unlockTouchMove = () => {
    if (!touchMoveLocked) return;
    touchMoveLocked = false;
    frame.removeEventListener("touchmove", preventClaimedTouchMove, true);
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

  let attachMove = () => {};
  let detachMove = () => {};

  const endGesture = () => {
    gesture = null;
    layersDirty = false;
    layers.disconnect();
    detachMove();
    unlockTouchMove();
    detachTouchEnd();
    releasePointer();
  };
  endGestureRef = endGesture;
  const cancel = () => {
    if (gesture === null) return;
    const wasClaimed = gesture.claimed;
    suppressClick ||= wasClaimed;
    endGesture();
    const settledX = expanded ? 0 : width;
    // If a touch yielded without claiming a drag (vertical scroll or opposite-side swipe),
    // leave any running slide undisturbed and avoid unnecessary resting repaints.
    if (!wasClaimed) {
      if (slide !== null ? slide.target === settledX : Math.abs(x - settledX) < 0.5) return;
    }
    animate(expanded);
  };

  const observeBlockingLayers = () => {
    // Observe top-level body portals, frame state attributes, and overlay container
    // instead of the full document subtree so chat streaming never fires here.
    layers.observe(document.body, { childList: true });
    layers.observe(frame, {
      attributes: true,
      attributeFilter: ["data-phone", "data-sidebar-collapsed"],
    });
    const overlayLayer = frame.querySelector("[data-shell-overlay]");
    if (overlayLayer !== null) {
      layers.observe(overlayLayer, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ["aria-modal", "role", "open", "hidden"],
      });
    }
  };

  /** Unresisted finger position for what is on screen, so a grab past an end stays put. */
  const travelAt = (pos: number): number => {
    const end = Math.max(0, Math.min(width, pos));
    return end + rubberBandTravel(pos - end, width);
  };
  const startGesture = (
    id: number,
    clientX: number,
    clientY: number,
    timeStamp: number,
    origin: Element,
    source: "touch" | "pointer",
  ) => {
    if (frameWidth <= 0) {
      frameRect = frame.getBoundingClientRect();
      frameWidth = frameRect.width;
    }
    if (!available()) return;
    if (width === 0) width = element.offsetWidth;
    const onMask = backdrop !== null && (origin === backdrop || backdrop.contains(origin));
    const onRightbar = element.contains(origin);
    const onPushedStage = stage !== null && ownsStage() && expanded && stage.contains(origin);
    const closing = (onMask && ownsStage()) || onRightbar || onPushedStage;
    const hasOpenExtent = width > 0 ? x < width - 0.5 || slide !== null : expanded;
    let fromEdge = false;
    if (closing) {
      if (!hasOpenExtent) return;
      fromEdge =
        frameWidth > EDGE_SWIPE_ZONE_PX * 2 && clientX <= frameRect.left + EDGE_SWIPE_ZONE_PX;
      if (
        onRightbar &&
        !isPhoneSidebarGestureTarget(
          frame,
          origin,
          true,
          { x: clientX, y: clientY },
          fromEdge ? "left" : false,
        )
      )
        return;
    } else {
      if (onMask || otherOwnsStage() || expanded) return;
      // Leave the left screen edge exclusively to the left drawer swipe gesture.
      if (frameWidth > EDGE_SWIPE_ZONE_PX * 2 && clientX <= frameRect.left + EDGE_SWIPE_ZONE_PX) {
        return;
      }
      fromEdge =
        frameWidth > EDGE_SWIPE_ZONE_PX * 2 && clientX >= frameRect.right - EDGE_SWIPE_ZONE_PX;
      if (!isPhoneSidebarGestureTarget(frame, origin, false, undefined, fromEdge ? "right" : false))
        return;
      if (!fromEdge && origin.closest('[role="button"], label')) return;
    }
    // Pause an in-flight slide immediately when grabbing the rightbar or exposed peek directly;
    // touches on the chat while closing stay unblocked for vertical scroll until claimed.
    if (closing) {
      const moving = slide !== null;
      stopMotion(true);
      if (moving) applyVisuals(false);
    }
    layersDirty = false;
    gesture = {
      id,
      source,
      x: clientX,
      y: clientY,
      base: travelAt(x),
      opening: !closing,
      fromEdge,
      interrupting: closing && x !== 0 && x < width,
      claimed: false,
      origin,
      samples: [{ x, time: timeStamp }],
    };
    if (source === "touch") {
      lockTouchMove();
      attachTouchEnd();
    } else {
      attachMove();
    }
    observeBlockingLayers();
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
    const touch = event.touches.item(0);
    if (touch === null) return;
    const origin = event.target;
    if (!(origin instanceof Element)) return;
    startGesture(touch.identifier, touch.clientX, touch.clientY, event.timeStamp, origin, "touch");
  };

  // Pointer Events handle pointer-only touch runtimes without registering a
  // permanent non-passive touchmove listener on conversation ancestors.
  const pointerStart = (event: PointerEvent) => {
    if (event.pointerType !== "touch") {
      touchSequenceActive = false;
      if (gesture === null) suppressClick = false;
      return;
    }
    if (touchSequenceActive) return;
    if (gesture === null && event.isPrimary) activeTouchPointers.clear();
    activeTouchPointers.add(event.pointerId);
    if (activeTouchPointers.size !== 1 || !event.isPrimary) {
      cancel();
      return;
    }
    suppressClick = false;
    if (gesture !== null) return;
    const origin = event.target;
    if (!(origin instanceof Element)) return;
    startGesture(event.pointerId, event.clientX, event.clientY, event.timeStamp, origin, "pointer");
  };

  const dragTo = (clientX: number, time: number, immediate = false) => {
    if (gesture === null) return;
    x = rubberBandClamp(gesture.base + clientX - gesture.x, 0, width, width);
    gesture.samples.push({ x, time });
    gesture.samples = gesture.samples.filter((sample) => time - sample.time <= 90);
    if (immediate || typeof requestAnimationFrame !== "function") {
      if (dragRaf !== null) {
        cancelAnimationFrame(dragRaf);
        dragRaf = null;
      }
      applyVisuals(false);
    } else if (dragRaf === null) {
      dragRaf = requestAnimationFrame(() => {
        dragRaf = null;
        applyVisuals(false);
      });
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
    const slopeRatio = active.fromEdge ? EDGE_SLOPE_RATIO : MID_SLOPE_RATIO;
    if (!active.claimed) {
      const forward = active.opening ? -dx : dx;
      if (
        (dy > threshold && dy >= Math.abs(dx) / slopeRatio) ||
        (!active.interrupting && forward < -threshold)
      ) {
        cancel();
        return;
      }
      const directional = active.interrupting ? Math.abs(dx) : forward;
      if (directional < threshold || Math.abs(dx) < dy * slopeRatio) {
        if (
          active.source === "touch" &&
          directional > 2 &&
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
        // without an abrupt 8px jump while fast flicks preserve their travel.
        active.x += Math.sign(dx) * threshold;
        active.samples = [{ x, time: timeStamp }];
      }
      active.claimed = true;
      if (active.source === "touch") {
        if (event.cancelable) event.preventDefault();
      } else {
        capturePointer(active.id);
        lockTouchMove();
      }
    } else if (active.source === "touch" && event.cancelable) {
      event.preventDefault();
    }
    dragTo(clientX, timeStamp, active.source === "touch");
  };

  const move = (event: PointerEvent) => {
    const active = gesture;
    if (
      active === null ||
      active.source !== "pointer" ||
      event.pointerType !== "touch" ||
      event.pointerId !== active.id
    )
      return;
    if (
      event.defaultPrevented ||
      activeTouchPointers.size !== 1 ||
      !activeAvailable() ||
      !frame.contains(active.origin)
    )
      return cancel();
    classifyAndMove(event.clientX, event.clientY, event.timeStamp, event);
  };

  onTouchMove = (event: TouchEvent) => {
    const active = gesture;
    if (active === null || active.source !== "touch") return;
    if (event.touches.length !== 1 || !activeAvailable() || !frame.contains(active.origin)) {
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

  attachMove = () => {
    if (moveListening) return;
    moveListening = true;
    document.addEventListener("pointermove", move, true);
  };

  detachMove = () => {
    if (!moveListening) return;
    moveListening = false;
    document.removeEventListener("pointermove", move, true);
  };

  const completeGesture = (
    clientX: number,
    timeStamp: number,
    defaultPrevented: boolean,
    noRemainingTouches: boolean,
  ) => {
    const active = gesture;
    if (active === null) return;
    if (
      !active.claimed ||
      defaultPrevented ||
      !noRemainingTouches ||
      !activeAvailable() ||
      !frame.contains(active.origin)
    )
      return cancel();
    dragTo(clientX, timeStamp, true);
    const first = active.samples[0];
    const velocity =
      first && timeStamp > first.time ? ((x - first.x) / (timeStamp - first.time)) * 1000 : 0;
    const nextOpen = x + velocity * 0.15 < width * 0.5;
    const prevExpanded = expanded;
    endGesture();
    suppressClick = true;
    expanded = nextOpen;
    if (prevExpanded !== nextOpen) {
      triggerMobileHapticImpact("light");
    }
    animate(nextOpen, velocity);
    // Previews never write the business state; only a valid release asks its owner.
    if (prevExpanded !== nextOpen) onExpandedChange(nextOpen);
  };

  const end = (event: PointerEvent) => {
    if (event.pointerType === "touch") activeTouchPointers.delete(event.pointerId);
    const active = gesture;
    if (
      active === null ||
      active.source !== "pointer" ||
      event.pointerType !== "touch" ||
      event.pointerId !== active.id
    )
      return;
    completeGesture(
      event.clientX,
      event.timeStamp,
      event.defaultPrevented,
      activeTouchPointers.size === 0,
    );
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
    );
  };

  onTouchCancel = (event: TouchEvent) => {
    if (event.touches.length === 0) {
      touchSequenceActive = false;
    }
    if (gesture !== null && gesture.source === "touch") cancel();
  };

  const pointerCancel = (event: PointerEvent) => {
    if (event.pointerType === "touch") activeTouchPointers.delete(event.pointerId);
    if (gesture !== null && gesture.source === "pointer" && event.pointerType === "touch") cancel();
  };

  const lostCapture = (event: PointerEvent) => {
    if (event.target !== event.currentTarget) return;
    if (gesture !== null && gesture.source === "pointer" && event.pointerId === gesture.id)
      cancel();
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
    if (event.detail !== 0 && (gesture?.claimed || suppressClick)) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  };

  const onBackdropClick = (event: MouseEvent) => {
    if (event.defaultPrevented || suppressClick) return;
    if (!expanded || !ownsStage()) return;
    expanded = false;
    animate(false);
    onExpandedChange(false);
  };

  const preference = () => {
    if (gesture === null) animate(expanded);
  };

  const resize = new ResizeObserver(() => {
    const nextFrameRect = frame.getBoundingClientRect();
    const nextFrameWidth = nextFrameRect.width;
    frameRect = nextFrameRect;
    if (width === element.offsetWidth && frameWidth === nextFrameWidth) return;
    endGesture();
    stopMotion();
    frameWidth = nextFrameWidth;
    width = element.offsetWidth;
    x = expanded ? 0 : width;
    target = x;
    applyVisuals(false);
  });

  resize.observe(element);
  resize.observe(frame);
  applyVisuals(false);
  const win = document.defaultView;
  document.addEventListener("touchstart", onTouchStart, { passive: true, capture: true });
  document.addEventListener("pointerdown", pointerStart, true);
  document.addEventListener("pointerup", end, true);
  document.addEventListener("pointercancel", pointerCancel, true);
  document.addEventListener("visibilitychange", onVisibilityChange);
  win?.addEventListener("blur", resetPointers);
  frame.addEventListener("lostpointercapture", lostCapture);
  frame.addEventListener("click", click, true);
  backdrop?.addEventListener("click", onBackdropClick);
  reduced.addEventListener("change", preference);

  return {
    setExpanded(nextOpen) {
      if (expanded === nextOpen) {
        if (slide === null && gesture === null) applyVisuals(false);
        return;
      }
      expanded = nextOpen;
      if (gesture !== null) cancel();
      else animate(nextOpen);
    },
    dispose() {
      touchSequenceActive = false;
      activeTouchPointers.clear();
      endGesture();
      stopMotion();
      resize.disconnect();
      reduced.removeEventListener("change", preference);
      document.removeEventListener("touchstart", onTouchStart, true);
      document.removeEventListener("pointerdown", pointerStart, true);
      document.removeEventListener("pointerup", end, true);
      document.removeEventListener("pointercancel", pointerCancel, true);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      win?.removeEventListener("blur", resetPointers);
      frame.removeEventListener("lostpointercapture", lostCapture);
      frame.removeEventListener("click", click, true);
      backdrop?.removeEventListener("click", onBackdropClick);
      paint(null, false);
      if (ownsStage() || coordinator?.owner() === "right") {
        if (stage !== null && stage.getAttribute("data-phone-stage-active") === "right") {
          stage.style.transform = "";
          stage.removeAttribute("data-phone-stage-active");
        }
        if (backdrop !== null) {
          backdrop.style.opacity = "";
          backdrop.style.visibility = "";
          backdrop.style.pointerEvents = "";
        }
        coordinator?.release("right");
      }
    },
  };
}
