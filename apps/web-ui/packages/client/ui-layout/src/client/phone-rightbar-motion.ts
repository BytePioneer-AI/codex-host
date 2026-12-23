/** Phone-only right-panel iOS Navigation Push motion. The panel owner paints only its docked surface. */
import type { RightbarOwnerProps } from "./index.ts";
import { PHONE_BREAKPOINT } from "./columns.ts";
import { isPhoneSidebarGestureTarget } from "./phone-sidebar-swipe.ts";
import {
  computePhoneDrawerDuration,
  PHONE_DRAWER_EASING,
  PHONE_DRAWER_PARALLAX,
  type PhoneStageCoordinator,
} from "./phone-stage-coordinator.ts";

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
  let frameWidth = frame.getBoundingClientRect().width;
  let x = expanded ? 0 : width;
  let target = x;
  let velocity = 0;
  let dragRaf: number | null = null;
  let stageAnim: Animation | null = null;
  let maskAnim: Animation | null = null;
  let targetAnims: Animation[] = [];
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  let animGen = 0;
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
  const activeTouchPointers = new Set<number>();
  let capturedPointerId: number | null = null;
  let moveListening = false;
  let touchMoveLocked = false;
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

  const stageTransformFor = (p: number): string => {
    const sx = Math.round(-p * width * PHONE_DRAWER_PARALLAX * 100) / 100;
    return `translate3d(${sx}px, 0, 0)`;
  };

  const rightbarTransformFor = (p: number): string => {
    const dx = Math.round((1 - p) * width * 100) / 100;
    return `translate3d(${dx}px, 0, 0)`;
  };

  const readVisualX = (): number => {
    if (width <= 0 || typeof getComputedStyle !== "function") return x;
    try {
      if (targetAnims.length > 0 && typeof DOMMatrixReadOnly !== "undefined") {
        const targetNode = element.querySelector<HTMLElement>("[data-sidebar-right-motion-target]");
        const targetTransform = targetNode ? getComputedStyle(targetNode).transform : "";
        if (targetTransform && targetTransform !== "none") {
          const m = new DOMMatrixReadOnly(targetTransform);
          if (Number.isFinite(m.m41)) {
            return Math.max(0, Math.min(width, m.m41));
          }
        }
      }
      if (stage !== null && stageAnim !== null && typeof DOMMatrixReadOnly !== "undefined") {
        const transform = getComputedStyle(stage).transform;
        if (transform && transform !== "none") {
          const m = new DOMMatrixReadOnly(transform);
          if (Number.isFinite(m.m41)) {
            const p = Math.max(0, Math.min(1, -m.m41 / (width * PHONE_DRAWER_PARALLAX)));
            return (1 - p) * width;
          }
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
    if (captureVisual && (stageAnim !== null || targetAnims.length > 0)) {
      x = readVisualX();
    }
    animGen += 1;
    clearSettleTimer();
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
    if (targetAnims.length > 0) {
      for (const anim of targetAnims) {
        anim.onfinish = null;
        anim.oncancel = null;
        anim.cancel();
      }
      targetAnims = [];
    }
    if (dragRaf !== null) {
      cancelAnimationFrame(dragRaf);
      dragRaf = null;
    }
  };

  let endGestureRef: () => void = () => {};
  const yieldStage = () => {
    endGestureRef();
    stopMotion(false);
    const wasExpanded = expanded;
    expanded = false;
    x = width;
    target = width;
    velocity = 0;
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

  const animate = (nextOpen: boolean) => {
    if (width === 0) width = element.offsetWidth;
    if (!nextOpen && otherOwnsStage()) {
      yieldStage();
      return;
    }
    const startX = stageAnim !== null || targetAnims.length > 0 ? readVisualX() : x;
    const startP = progressFor(startX, expanded);
    stopMotion(false);
    target = nextOpen ? 0 : width;
    const endP = nextOpen ? 1 : 0;
    const distance = Math.abs(target - startX);
    const canWaapi =
      !reduced.matches &&
      distance >= 0.5 &&
      stage !== null &&
      typeof stage.animate === "function" &&
      (backdrop === null || typeof backdrop.animate === "function");
    if (!canWaapi) {
      x = target;
      velocity = 0;
      applyVisuals(false);
      return;
    }
    const duration = computePhoneDrawerDuration(width, startX, target, velocity);
    velocity = 0;
    const gen = ++animGen;
    // Write final resting inline styles immediately so finishing WAAPI (fill: "none")
    // hands off cleanly with zero memory retention or layout flash.
    x = target;
    applyVisuals(!nextOpen);
    const finish = () => {
      if (gen !== animGen) return;
      clearSettleTimer();
      stageAnim = null;
      maskAnim = null;
      targetAnims = [];
      x = target;
      applyVisuals(false);
    };
    try {
      stageAnim = stage.animate(
        [{ transform: stageTransformFor(startP) }, { transform: stageTransformFor(endP) }],
        { duration, easing: PHONE_DRAWER_EASING },
      );
      if (backdrop !== null) {
        maskAnim = backdrop.animate([{ opacity: startP }, { opacity: endP }], {
          duration,
          easing: PHONE_DRAWER_EASING,
        });
      }
      const motionTargets = element.querySelectorAll<HTMLElement>(
        "[data-sidebar-right-motion-target]",
      );
      for (const node of motionTargets) {
        if (typeof node.animate !== "function") continue;
        targetAnims.push(
          node.animate(
            [
              { transform: rightbarTransformFor(startP) },
              { transform: rightbarTransformFor(endP) },
            ],
            { duration, easing: PHONE_DRAWER_EASING },
          ),
        );
      }
      stageAnim.onfinish = finish;
      settleTimer = setTimeout(finish, duration + 90);
    } catch {
      finish();
    }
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

  const preventClaimedTouchMove = (event: TouchEvent) => {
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

  let attachMove = () => {};
  let detachMove = () => {};

  const endGesture = () => {
    gesture = null;
    layersDirty = false;
    layers.disconnect();
    detachMove();
    unlockTouchMove();
    releasePointer();
  };
  endGestureRef = endGesture;
  const cancel = () => {
    if (gesture === null) return;
    const wasClaimed = gesture.claimed;
    suppressClick ||= wasClaimed;
    endGesture();
    // If a touch on the chat yielded to vertical scroll without claiming a drag,
    // let an already-running slide toward the requested state finish undisturbed.
    if (!wasClaimed && stageAnim !== null && target === (expanded ? 0 : width)) {
      return;
    }
    velocity = 0;
    animate(expanded);
  };

  // Pointer Events keep resting vertical scroll on the browser compositor without
  // registering a permanent non-passive touchmove listener on conversation ancestors.
  const pointerStart = (event: PointerEvent) => {
    if (event.pointerType !== "touch") {
      if (gesture === null) suppressClick = false;
      return;
    }
    if (gesture === null && event.isPrimary) activeTouchPointers.clear();
    activeTouchPointers.add(event.pointerId);
    if (activeTouchPointers.size !== 1 || !event.isPrimary) {
      cancel();
      return;
    }
    suppressClick = false;
    if (gesture !== null) return;
    frameWidth = frame.getBoundingClientRect().width;
    if (!available()) return;
    const origin = event.target;
    if (!(origin instanceof Element)) return;
    if (width === 0) width = element.offsetWidth;
    const onMask = backdrop !== null && (origin === backdrop || backdrop.contains(origin));
    const onRightbar = element.contains(origin);
    const onPushedStage = stage !== null && ownsStage() && expanded && stage.contains(origin);
    const closing = (onMask && ownsStage()) || onRightbar || onPushedStage;
    const hasOpenExtent = width > 0 ? x < width - 0.5 || stageAnim !== null : expanded;
    if (closing) {
      if (!hasOpenExtent) return;
      if (
        onRightbar &&
        !isPhoneSidebarGestureTarget(frame, origin, true, { x: event.clientX, y: event.clientY })
      )
        return;
    } else {
      if (
        onMask ||
        otherOwnsStage() ||
        expanded ||
        !isPhoneSidebarGestureTarget(frame, origin, false) ||
        origin.closest('[role="button"], label')
      )
        return;
    }
    // Pause an in-flight slide immediately when grabbing the rightbar or exposed peek directly;
    // touches on the chat while closing stay unblocked for vertical scroll until claimed.
    if (closing || stageAnim === null) {
      const hadAnim = stageAnim !== null || targetAnims.length > 0;
      stopMotion(true);
      if (hadAnim) applyVisuals(false);
    }
    velocity = 0;
    layersDirty = false;
    gesture = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      base: x,
      opening: !closing,
      interrupting: closing && x > 0 && x < width,
      claimed: false,
      origin,
      samples: [{ x, time: event.timeStamp }],
    };
    attachMove();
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
      applyVisuals(false);
    } else if (dragRaf === null) {
      dragRaf = requestAnimationFrame(() => {
        dragRaf = null;
        applyVisuals(false);
      });
    }
  };

  const move = (event: PointerEvent) => {
    const active = gesture;
    if (active === null || event.pointerType !== "touch" || event.pointerId !== active.id) return;
    if (
      event.defaultPrevented ||
      activeTouchPointers.size !== 1 ||
      !activeAvailable() ||
      !frame.contains(active.origin)
    )
      return cancel();
    const dx = event.clientX - active.x;
    const dy = Math.abs(event.clientY - active.y);
    if (!active.claimed) {
      const forward = active.opening ? -dx : dx;
      if ((dy > 8 && dy >= Math.abs(dx) / 1.5) || (!active.interrupting && forward < -8))
        return cancel();
      if ((active.interrupting ? Math.abs(dx) : forward) < 8 || Math.abs(dx) < dy * 1.5) return;
      if (stageAnim !== null || targetAnims.length > 0) {
        stopMotion(true);
        active.base = x;
        active.x = event.clientX;
        active.samples = [{ x, time: event.timeStamp }];
      }
      active.claimed = true;
      capturePointer(active.id);
      lockTouchMove();
    }
    dragTo(event.clientX, event.timeStamp);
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

  const end = (event: PointerEvent) => {
    if (event.pointerType === "touch") activeTouchPointers.delete(event.pointerId);
    const active = gesture;
    if (active === null || event.pointerType !== "touch" || event.pointerId !== active.id) return;
    if (
      !active.claimed ||
      event.defaultPrevented ||
      activeTouchPointers.size !== 0 ||
      !activeAvailable() ||
      !frame.contains(active.origin)
    )
      return cancel();
    dragTo(event.clientX, event.timeStamp, true);
    const first = active.samples[0];
    velocity =
      first && event.timeStamp > first.time
        ? ((x - first.x) / (event.timeStamp - first.time)) * 1000
        : 0;
    const nextOpen = x + velocity * 0.15 < width * 0.5;
    const prevExpanded = expanded;
    endGesture();
    suppressClick = true;
    expanded = nextOpen;
    animate(nextOpen);
    // Previews never write the business state; only a valid release asks its owner.
    if (prevExpanded !== nextOpen) onExpandedChange(nextOpen);
  };

  const pointerCancel = (event: PointerEvent) => {
    if (event.pointerType === "touch") activeTouchPointers.delete(event.pointerId);
    if (gesture !== null && event.pointerType === "touch") cancel();
  };

  const lostCapture = (event: PointerEvent) => {
    if (event.target !== event.currentTarget) return;
    if (gesture !== null && event.pointerId === gesture.id) cancel();
  };

  const resetPointers = () => {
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
    const nextFrameWidth = frame.getBoundingClientRect().width;
    if (width === element.offsetWidth && frameWidth === nextFrameWidth) return;
    endGesture();
    stopMotion(false);
    frameWidth = nextFrameWidth;
    width = element.offsetWidth;
    x = expanded ? 0 : width;
    velocity = 0;
    target = x;
    applyVisuals(false);
  });

  resize.observe(element);
  resize.observe(frame);
  applyVisuals(false);
  const win = document.defaultView;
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
        if (stageAnim === null && gesture === null) applyVisuals(false);
        return;
      }
      expanded = nextOpen;
      if (gesture !== null) cancel();
      else animate(nextOpen);
    },
    dispose() {
      activeTouchPointers.clear();
      endGesture();
      stopMotion(false);
      resize.disconnect();
      reduced.removeEventListener("change", preference);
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
