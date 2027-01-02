import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { usePortalContainer } from "./PortalContainer.tsx";
import { focusWithoutRing } from "./focus.ts";
import {
  IconChevronLeftOutlineRegular,
  IconChevronRightOutlineRegular,
  IconCloseOutlineRegular,
  IconEditOutlineRegular,
} from "./icons/index.tsx";
import { ImageAnnotatorOverlay } from "./ImageAnnotatorOverlay.tsx";
import {
  DEFAULT_IMAGE_ANNOTATOR_LABELS,
  type ImageAnnotatorLabels,
  type ImageLightboxAnnotateProps,
} from "./image-annotator-core.ts";
import { computeWheelZoom, normalizeWheelDelta } from "./image-viewport-math.ts";
import {
  acquireControlledOriginalImage,
  createAbortError,
  isAbortError,
  isControlledSameOriginImageUrl,
  type ControlledOriginalImageLease,
} from "./image-downsample/index.ts";
import { useBackDismiss } from "./useModalLayer.ts";
import { useLightboxImage } from "./useLightboxImage.ts";
import { usePresenceExit } from "./usePresenceExit.ts";
import css from "./ImageLightbox.module.css";

const LIGHTBOX_EXIT_MS = 160;

/** Lightbox strings the owner resolves from its own locale namespace. */
export interface ImageLightboxLabels {
  /** Accessible name of the preview dialog. */
  dialog: string;
  /** Accessible label of the close control. */
  close: string;
  /** Optional localized strings for the inline image annotator toolbar. */
  annotator?: Partial<ImageAnnotatorLabels> | undefined;
}

/** Optional multi-image gallery navigation controls rendered inside the lightbox. */
export interface ImageLightboxNavigation {
  /** Stable identifier of the currently displayed item so async URL upgrades preserve annotator state. */
  itemKey?: string | undefined;
  /** Accessible label for the previous-image button. */
  previousLabel: string;
  /** Accessible label for the next-image button. */
  nextLabel: string;
  /** Optional index counter text (e.g. "1 / 3"). */
  counter?: string | undefined;
  onPrevious: () => void;
  onNext: () => void;
}

function deepActiveElement(doc: Document): Element | null {
  let active: Element | null = doc.activeElement;
  while (active?.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  return active;
}

const TABBABLE_SELECTOR =
  'button:not(:disabled):not([tabindex="-1"]), input:not(:disabled):not([tabindex="-1"]), textarea:not(:disabled):not([tabindex="-1"]), select:not(:disabled):not([tabindex="-1"]), a[href]:not([tabindex="-1"]), [tabindex="0"]';

const LIGHTBOX_MIN_ZOOM = 1;
const LIGHTBOX_MAX_ZOOM = 8;
const LIGHTBOX_ZOOM_SNAP = 1.001;
const LIGHTBOX_DBLCLICK_ZOOM = 2;
const LIGHTBOX_DBLCLICK_EPS = 1.01;

/**
 * Bind touch pinch/pan, wheel/trackpad zoom, Shift+Wheel pan, zoomed mouse drag-pan,
 * and double-click zoom/reset onto a single shared (scale, x, y) transform state.
 */
function bindLightboxGestures(view: HTMLElement, image: HTMLElement): () => void {
  let scale = 1;
  let x = 0;
  let y = 0;
  let zoomed = false;
  let panning = false;
  let previous: { x: number; y: number; distance: number } | undefined;
  let drag:
    | {
        pointerId: number;
        startX: number;
        startY: number;
        originX: number;
        originY: number;
        limitX: number;
        limitY: number;
      }
    | undefined;

  const isAnnotatorTarget = (target: EventTarget | null): boolean =>
    target instanceof Element &&
    target.closest("[data-image-annotator-ui], [data-image-annotator-canvas]") !== null;

  const setZoomed = (next: boolean): void => {
    if (zoomed === next) return;
    zoomed = next;
    if (next) image.setAttribute("data-zoomed", "true");
    else image.removeAttribute("data-zoomed");
  };

  const setPanning = (next: boolean): void => {
    if (panning === next) return;
    panning = next;
    if (next) image.setAttribute("data-panning", "true");
    else image.removeAttribute("data-panning");
  };

  const computeLimits = (
    viewWidth: number,
    viewHeight: number,
    imgWidth: number,
    imgHeight: number,
    nextScale: number,
  ): { limitX: number; limitY: number } => ({
    limitX: Math.max(0, (imgWidth * nextScale - viewWidth) / 2),
    limitY: Math.max(0, (imgHeight * nextScale - viewHeight) / 2),
  });

  const applyTransform = (limitX: number, limitY: number): void => {
    if (scale <= LIGHTBOX_ZOOM_SNAP) {
      scale = 1;
      x = 0;
      y = 0;
      image.style.removeProperty("transform");
      setZoomed(false);
      setPanning(false);
    } else {
      x = Math.max(-limitX, Math.min(limitX, x));
      y = Math.max(-limitY, Math.min(limitY, y));
      image.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
      setZoomed(true);
    }
    image.dispatchEvent(new Event("lightboxtransform"));
  };

  const draw = (rect: DOMRect): void => {
    const { limitX, limitY } = computeLimits(
      rect.width,
      rect.height,
      image.offsetWidth,
      image.offsetHeight,
      scale,
    );
    applyTransform(limitX, limitY);
  };

  const getAnchor = (clientX: number, clientY: number): { x: number; y: number } => {
    const imgRect = image.getBoundingClientRect();
    const centerX = imgRect.left + imgRect.width / 2 - x;
    const centerY = imgRect.top + imgRect.height / 2 - y;
    return {
      x: clientX - centerX,
      y: clientY - centerY,
    };
  };

  const endDrag = (pointerId?: number): void => {
    if (drag === undefined) return;
    if (pointerId !== undefined && drag.pointerId !== pointerId) return;
    const activeId = drag.pointerId;
    drag = undefined;
    try {
      if (image.hasPointerCapture?.(activeId)) image.releasePointerCapture(activeId);
    } catch {
      // Capture may already have been released by the browser.
    }
    setPanning(false);
  };

  const move = (event: TouchEvent): void => {
    if (isAnnotatorTarget(event.target)) return;
    const [a, b] = event.touches;
    if (!a || event.touches.length > 2 || event.type === "touchcancel") {
      previous = undefined;
      return;
    }
    // Suppress the compatibility mouse press on the mask after a pinch.
    if (b && event.cancelable) event.preventDefault();
    const rect = view.getBoundingClientRect();
    const point = {
      x: (a.clientX + (b ?? a).clientX - rect.width) / 2 - rect.left,
      y: (a.clientY + (b ?? a).clientY - rect.height) / 2 - rect.top,
      distance: b ? Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY) : 0,
    };
    const from = previous;
    previous = point;
    // Rebase when fingers join or leave so the remaining finger can keep panning.
    if (!from || event.type !== "touchmove") return;
    const next =
      from.distance && point.distance
        ? Math.max(
            LIGHTBOX_MIN_ZOOM,
            Math.min(LIGHTBOX_MAX_ZOOM, (scale * point.distance) / from.distance),
          )
        : scale;
    const ratio = next / scale;
    x = point.x + (x - from.x) * ratio;
    y = point.y + (y - from.y) * ratio;
    scale = next;
    draw(rect);
  };

  const onWheel = (event: WheelEvent): void => {
    if (isAnnotatorTarget(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.target instanceof Element && event.target.closest("button") !== null) return;
    if (image.offsetWidth <= 0 || image.offsetHeight <= 0) return;
    const rect = view.getBoundingClientRect();
    if (event.shiftKey && !event.ctrlKey) {
      if (scale <= LIGHTBOX_ZOOM_SNAP) return;
      const dx = -normalizeWheelDelta(
        event.deltaX,
        event.deltaMode,
        rect.width || window.innerWidth,
      );
      const dy = -normalizeWheelDelta(
        event.deltaY,
        event.deltaMode,
        rect.height || window.innerHeight,
      );
      x += dx;
      y += dy;
      draw(rect);
      return;
    }
    const next = computeWheelZoom(
      scale,
      event.deltaY,
      event.deltaMode,
      Boolean(event.ctrlKey),
      LIGHTBOX_MIN_ZOOM,
      LIGHTBOX_MAX_ZOOM,
      rect.height || window.innerHeight,
    );
    if (next <= LIGHTBOX_ZOOM_SNAP) {
      scale = 1;
      x = 0;
      y = 0;
      draw(rect);
      return;
    }
    const anchor = getAnchor(event.clientX, event.clientY);
    const ratio = next / scale;
    x = anchor.x + (x - anchor.x) * ratio;
    y = anchor.y + (y - anchor.y) * ratio;
    scale = next;
    draw(rect);
  };

  const onPointerDown = (event: PointerEvent): void => {
    if (event.pointerType !== "mouse" || event.button !== 0 || scale <= LIGHTBOX_ZOOM_SNAP) return;
    event.preventDefault();
    event.stopPropagation();
    const rect = view.getBoundingClientRect();
    const { limitX, limitY } = computeLimits(
      rect.width,
      rect.height,
      image.offsetWidth,
      image.offsetHeight,
      scale,
    );
    drag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: x,
      originY: y,
      limitX,
      limitY,
    };
    try {
      image.setPointerCapture?.(event.pointerId);
    } catch {
      // Ignore synthetic events without an active pointer.
    }
    setPanning(true);
  };

  const onPointerMove = (event: PointerEvent): void => {
    if (drag === undefined || event.pointerId !== drag.pointerId) return;
    event.preventDefault();
    x = drag.originX + (event.clientX - drag.startX);
    y = drag.originY + (event.clientY - drag.startY);
    applyTransform(drag.limitX, drag.limitY);
  };

  const onPointerUp = (event: PointerEvent): void => {
    endDrag(event.pointerId);
  };

  const onWindowBlur = (): void => {
    endDrag();
  };

  const onDoubleClick = (event: MouseEvent): void => {
    if (event.button !== 0 || image.offsetWidth <= 0 || image.offsetHeight <= 0) return;
    event.preventDefault();
    event.stopPropagation();
    const rect = view.getBoundingClientRect();
    if (scale <= LIGHTBOX_DBLCLICK_EPS) {
      const next = LIGHTBOX_DBLCLICK_ZOOM;
      const anchor = getAnchor(event.clientX, event.clientY);
      const ratio = next / scale;
      x = anchor.x + (x - anchor.x) * ratio;
      y = anchor.y + (y - anchor.y) * ratio;
      scale = next;
    } else {
      scale = 1;
      x = 0;
      y = 0;
    }
    draw(rect);
  };

  // Browser chrome can resize the viewport while the user is reading a zoomed image.
  const resize =
    typeof ResizeObserver === "function"
      ? new ResizeObserver(() => draw(view.getBoundingClientRect()))
      : null;
  resize?.observe(view);
  resize?.observe(image);
  const events = ["touchstart", "touchmove", "touchend", "touchcancel"] as const;
  for (const type of events) view.addEventListener(type, move, { passive: false });
  view.addEventListener("wheel", onWheel, { passive: false });
  image.addEventListener("pointerdown", onPointerDown);
  image.addEventListener("dblclick", onDoubleClick);
  window.addEventListener("pointermove", onPointerMove);
  window.addEventListener("pointerup", onPointerUp);
  window.addEventListener("pointercancel", onPointerUp);
  window.addEventListener("blur", onWindowBlur);
  return () => {
    resize?.disconnect();
    endDrag();
    for (const type of events) view.removeEventListener(type, move);
    view.removeEventListener("wheel", onWheel);
    image.removeEventListener("pointerdown", onPointerDown);
    image.removeEventListener("dblclick", onDoubleClick);
    window.removeEventListener("pointermove", onPointerMove);
    window.removeEventListener("pointerup", onPointerUp);
    window.removeEventListener("pointercancel", onPointerUp);
    window.removeEventListener("blur", onWindowBlur);
    image.style.removeProperty("transform");
    setZoomed(false);
    setPanning(false);
    image.dispatchEvent(new Event("lightboxtransform"));
  };
}

/**
 * Document-level original-image preview opened by clicking a thumbnail.
 * Closes on Escape, backdrop press, or the close control, and restores focus
 * to the opener when closed. Rendered through a body portal: an opener inside
 * a transformed or filtered ancestor would otherwise trap the fixed backdrop
 * in that ancestor's box instead of covering the viewport.
 *
 * Pass controlled `open` to retain the last displayed frame during the 160ms
 * zoom/fade-out exit animation; omitting `open` defaults to `true` for
 * conditional-mount callers.
 *
 * @param props.open - whether the lightbox is open (defaults to `true`).
 * @param props.src - the original image URL.
 * @param props.thumbnailSrc - an optional list preview to retain until the original decodes.
 * @param props.alt - the image's alt text.
 * @param props.labels - dialog and close-control strings.
 * @param props.onClose - dismiss callback owned by the opener.
 * @param props.annotate - optional inline image annotator configuration.
 * @param props.navigation - optional previous/next gallery controls and keyboard shortcuts.
 * @param props.returnFocusTarget - optional explicit element to receive focus on close.
 * @param props.onImageError - optional error handler on the rendered `<img>`.
 * @returns the modal preview dialog, or null when closed and exit has finished.
 */
export function ImageLightbox({
  open = true,
  src,
  thumbnailSrc,
  alt,
  labels,
  onClose,
  annotate,
  navigation,
  fallback,
  returnFocusTarget,
  onImageError,
}: {
  open?: boolean | undefined;
  src: string;
  thumbnailSrc?: string | undefined;
  alt: string;
  labels: ImageLightboxLabels;
  onClose: () => void;
  annotate?: ImageLightboxAnnotateProps | undefined;
  navigation?: ImageLightboxNavigation | undefined;
  fallback?: ReactNode | undefined;
  returnFocusTarget?: HTMLElement | null | undefined;
  onImageError?: (() => void) | undefined;
}) {
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const viewRef = useRef<HTMLDivElement | null>(null);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const restoreRef = useRef<HTMLElement | null>(null);
  const returnFocusTargetRef = useRef<HTMLElement | null>(returnFocusTarget ?? null);
  const navigationRef = useRef(navigation);
  const onCloseRef = useRef(onClose);

  const activeOpen = open && (src !== "" || !!thumbnailSrc || fallback !== undefined);
  const [prevActiveOpen, setPrevActiveOpen] = useState(activeOpen);
  const [sessionId, setSessionId] = useState(activeOpen ? 1 : 0);
  const [annotatorActive, setAnnotatorActive] = useState(false);
  if (activeOpen !== prevActiveOpen) {
    setPrevActiveOpen(activeOpen);
    if (activeOpen) {
      setSessionId((current) => current + 1);
      setAnnotatorActive(false);
    }
  }
  const activeOpenRef = useRef(activeOpen);
  const sessionIdRef = useRef(sessionId);
  const [annotatorCommitting, setAnnotatorCommitting] = useState(false);
  const annotatorCommittingRef = useRef(false);
  const overlayKeyRef = useRef<string | number | null>(null);
  const handleAnnotatorCommittingChange = (ownerKey: string | number, next: boolean): void => {
    if (!activeOpenRef.current || overlayKeyRef.current !== ownerKey) return;
    annotatorCommittingRef.current = next;
    setAnnotatorCommitting(next);
  };
  const { mounted, leaving } = usePresenceExit(activeOpen, LIGHTBOX_EXIT_MS);

  interface LightboxSnapshot {
    readonly src: string;
    readonly thumbnailSrc: string | undefined;
    readonly alt: string;
    readonly labels: ImageLightboxLabels;
    readonly annotate: ImageLightboxAnnotateProps | undefined;
    readonly navigation: ImageLightboxNavigation | undefined;
    readonly fallback: ReactNode | undefined;
  }

  const lastSnapshotRef = useRef<LightboxSnapshot | null>(null);
  const snapshot = activeOpen
    ? { src, thumbnailSrc, alt, labels, annotate, navigation, fallback }
    : lastSnapshotRef.current;
  const rawOriginalSrc = mounted ? (snapshot?.src ?? "") : "";
  const controlledOriginalEligible =
    rawOriginalSrc !== "" &&
    typeof fetch === "function" &&
    typeof URL.createObjectURL === "function" &&
    isControlledSameOriginImageUrl(rawOriginalSrc);
  const [controlledOriginalState, setControlledOriginalState] = useState<{
    readonly forSrc: string;
    readonly url: string;
  } | null>(null);
  const controlledOriginalLeaseRef = useRef<{
    readonly forSrc: string;
    readonly lease: ControlledOriginalImageLease;
  } | null>(null);
  const controlledOriginalInFlightRef = useRef<AbortController | null>(null);
  const onImageErrorRef = useRef(onImageError);
  onImageErrorRef.current = onImageError;

  // Abort pending full-resolution original fetches when backgrounded without auto-re-fetching on foreground return.
  useEffect(() => {
    if (typeof document === "undefined" || typeof document.addEventListener !== "function") return;
    const onVisibilityChange = (): void => {
      if (document.hidden && controlledOriginalInFlightRef.current !== null) {
        controlledOriginalInFlightRef.current.abort(createAbortError());
        controlledOriginalInFlightRef.current = null;
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);

  // Release any previous controlled original lease when switching slides or finishing exit.
  useEffect(() => {
    const held = controlledOriginalLeaseRef.current;
    if (
      held !== null &&
      (!mounted || !controlledOriginalEligible || held.forSrc !== rawOriginalSrc)
    ) {
      held.lease.release();
      controlledOriginalLeaseRef.current = null;
      setControlledOriginalState(null);
    }
  }, [mounted, controlledOriginalEligible, rawOriginalSrc]);

  useEffect(() => {
    return () => {
      controlledOriginalInFlightRef.current?.abort(createAbortError());
      controlledOriginalInFlightRef.current = null;
      if (controlledOriginalLeaseRef.current !== null) {
        controlledOriginalLeaseRef.current.lease.release();
        controlledOriginalLeaseRef.current = null;
      }
    };
  }, []);

  // Fetch controlled same-origin originals via AbortSignal so closing, switching slides,
  // leaving the session/room, or backgrounding cancels in-flight full-resolution reads immediately.
  useEffect(() => {
    if (!activeOpen || !controlledOriginalEligible) {
      controlledOriginalInFlightRef.current?.abort(createAbortError());
      controlledOriginalInFlightRef.current = null;
      return;
    }
    if (controlledOriginalLeaseRef.current?.forSrc === rawOriginalSrc) {
      return;
    }
    if (typeof document !== "undefined" && document.hidden === true) {
      return;
    }
    let alive = true;
    const controller = new AbortController();
    controlledOriginalInFlightRef.current = controller;
    void acquireControlledOriginalImage(rawOriginalSrc, { signal: controller.signal }).then(
      (lease) => {
        if (controlledOriginalInFlightRef.current === controller) {
          controlledOriginalInFlightRef.current = null;
        }
        if (!alive || controller.signal.aborted) {
          lease.release();
          return;
        }
        if (controlledOriginalLeaseRef.current !== null) {
          controlledOriginalLeaseRef.current.lease.release();
        }
        controlledOriginalLeaseRef.current = { forSrc: rawOriginalSrc, lease };
        setControlledOriginalState({ forSrc: rawOriginalSrc, url: lease.url });
      },
      (error: unknown) => {
        if (controlledOriginalInFlightRef.current === controller) {
          controlledOriginalInFlightRef.current = null;
        }
        if (!alive || controller.signal.aborted || isAbortError(error)) {
          return;
        }
        onImageErrorRef.current?.();
      },
    );
    return () => {
      alive = false;
      if (controlledOriginalInFlightRef.current === controller) {
        controlledOriginalInFlightRef.current = null;
      }
      controller.abort(createAbortError());
    };
  }, [activeOpen, controlledOriginalEligible, rawOriginalSrc]);

  const effectiveOriginalSrc = controlledOriginalEligible
    ? controlledOriginalState?.forSrc === rawOriginalSrc
      ? controlledOriginalState.url
      : ""
    : rawOriginalSrc;
  const original = useLightboxImage(
    effectiveOriginalSrc,
    false,
    leaving ? undefined : onImageError,
  );
  const progressive =
    snapshot?.fallback !== undefined || !!snapshot?.thumbnailSrc || controlledOriginalEligible;
  const showOriginal = !!effectiveOriginalSrc && (!progressive || original.ready);
  const preview = useLightboxImage(mounted ? (snapshot?.thumbnailSrc ?? "") : "", true);
  const hasImage = showOriginal || (!!preview.props.src && preview.ready);
  const annotatable = snapshot?.annotate !== undefined && showOriginal;
  const annotatorMounted = annotatable && annotatorActive;
  const nav = snapshot?.navigation;
  const overlayKey =
    snapshot === null
      ? null
      : nav !== undefined
        ? `${sessionId}:${nav.itemKey ?? snapshot.src}`
        : sessionId;
  useLayoutEffect(() => {
    returnFocusTargetRef.current = returnFocusTarget ?? null;
    navigationRef.current = navigation;
    onCloseRef.current = onClose;
    activeOpenRef.current = activeOpen;
    sessionIdRef.current = sessionId;
    if (overlayKeyRef.current !== overlayKey || !activeOpen) {
      annotatorCommittingRef.current = false;
    }
    overlayKeyRef.current = overlayKey;
    if (activeOpen) {
      lastSnapshotRef.current = { src, thumbnailSrc, alt, labels, annotate, navigation, fallback };
    }
  });
  useEffect(() => {
    annotatorCommittingRef.current = false;
    setAnnotatorCommitting(false);
  }, [activeOpen, overlayKey]);
  useEffect(() => {
    if (!mounted) {
      lastSnapshotRef.current = null;
      setAnnotatorActive(false);
    }
  }, [mounted]);

  useBackDismiss(closeRef, activeOpen, onClose);

  useEffect(() => {
    if (!mounted || !hasImage || annotatorMounted) return;
    // Bind to the slide, not either resolution of the image.
    if (viewRef.current && frameRef.current)
      return bindLightboxGestures(viewRef.current, frameRef.current);
  }, [annotatorMounted, mounted, hasImage, overlayKey]);

  useEffect(() => {
    if (!activeOpen) return;
    const dialogElement = viewRef.current;
    const active = deepActiveElement(document);
    restoreRef.current = active instanceof HTMLElement ? active : null;
    if (closeRef.current !== null) focusWithoutRing(closeRef.current);
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (
        (event.key === "ArrowLeft" || event.key === "ArrowRight") &&
        navigationRef.current !== undefined &&
        !annotatorCommittingRef.current &&
        !deepActiveElement(document)?.matches("[data-image-annotator-text-editor]")
      ) {
        event.preventDefault();
        event.stopPropagation();
        if (event.key === "ArrowLeft") navigationRef.current.onPrevious();
        else navigationRef.current.onNext();
        return;
      }
      if (event.key === "Tab") {
        const root = viewRef.current;
        if (root === null) {
          event.preventDefault();
          closeRef.current?.focus();
          return;
        }
        const items = Array.from(root.querySelectorAll<HTMLElement>(TABBABLE_SELECTOR)).filter(
          (item) => !item.closest("[inert], [hidden]"),
        );
        if (items.length <= 1) {
          event.preventDefault();
          (items[0] ?? closeRef.current)?.focus();
          return;
        }
        const focused = deepActiveElement(document);
        const first = items[0]!;
        const last = items[items.length - 1]!;
        if (!(focused instanceof HTMLElement) || !root.contains(focused)) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        } else if (event.shiftKey && focused === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && focused === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    // Run on document capture (after window-capture annotator shortcuts, before Modal's
    // document-bubble Escape handler) plus window bubble for synthetic window-targeted events.
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keydown", onKeyDown);
      const currentActive = deepActiveElement(document);
      const focusOwnedOrLost =
        currentActive === null ||
        currentActive === document.body ||
        currentActive === document.documentElement ||
        (dialogElement !== null && dialogElement.contains(currentActive));
      if (!focusOwnedOrLost) return;
      const explicitTarget = returnFocusTargetRef.current;
      const target =
        explicitTarget !== null &&
        explicitTarget.isConnected &&
        !explicitTarget.matches(":disabled")
          ? explicitTarget
          : restoreRef.current?.isConnected
            ? restoreRef.current
            : null;
      if (target !== null) {
        focusWithoutRing(target, { preventScroll: true });
      }
    };
  }, [activeOpen]);

  const portalContainer = usePortalContainer();
  if (!mounted || snapshot === null) return null;

  const activeOverlayKey = overlayKey ?? sessionId;
  const annotateLabel =
    snapshot.labels.annotator?.annotate ?? DEFAULT_IMAGE_ANNOTATOR_LABELS.annotate!;

  return createPortal(
    <div
      ref={viewRef}
      className={clsx(css.backdrop, annotatorMounted && css.backdropAnnotatable)}
      role="dialog"
      aria-modal="true"
      aria-label={snapshot.labels.dialog}
      data-leaving={leaving ? "true" : undefined}
      inert={leaving || undefined}
      data-image-annotator-native={annotatorMounted ? "" : undefined}
    >
      <div
        className={css.mask}
        aria-hidden="true"
        onMouseDown={() => {
          if (leaving) return;
          const active = deepActiveElement(document);
          if (active?.matches("[data-image-annotator-text-editor]")) {
            (active as HTMLElement).blur();
            return;
          }
          onClose();
        }}
      />
      <div className={css.frame} ref={frameRef} hidden={!hasImage}>
        {effectiveOriginalSrc !== "" && (
          <img
            key={effectiveOriginalSrc}
            {...original.props}
            style={preview.fitStyle}
            className={css.image}
            hidden={!showOriginal}
            alt={snapshot.alt}
            draggable={false}
          />
        )}
        {!showOriginal && preview.props.src !== "" && (
          <img
            key={`preview:${preview.props.src}`}
            {...preview.props}
            style={preview.fitStyle}
            className={css.image}
            hidden={!preview.ready}
            alt={snapshot.alt}
            draggable={false}
          />
        )}
      </div>
      {annotatorMounted && snapshot.annotate !== undefined && (
        <ImageAnnotatorOverlay
          key={activeOverlayKey}
          imageRef={original.props.ref}
          dialogRef={viewRef}
          src={effectiveOriginalSrc}
          fileName={snapshot.annotate.fileName ?? snapshot.alt}
          labels={snapshot.labels.annotator}
          hasNavigation={nav !== undefined}
          onInsert={snapshot.annotate.onInsert}
          onReplace={snapshot.annotate.onReplace}
          ensureOriginalReady={snapshot.annotate.ensureOriginalReady}
          onCommittingChange={(next) => handleAnnotatorCommittingChange(activeOverlayKey, next)}
          onLoadError={() => {
            if (activeOpenRef.current && sessionIdRef.current === sessionId) {
              setAnnotatorActive(false);
            }
          }}
          onClose={() => {
            if (activeOpenRef.current && sessionIdRef.current === sessionId) {
              onCloseRef.current();
            }
          }}
        />
      )}
      {!hasImage && snapshot.fallback !== undefined && (
        <div className={css.fallback}>{snapshot.fallback}</div>
      )}
      {annotatable && !annotatorActive && (
        <button
          type="button"
          className={css.annotateButton}
          data-image-annotator-trigger=""
          aria-label={annotateLabel}
          title={annotateLabel}
          onClick={leaving ? undefined : () => setAnnotatorActive(true)}
        >
          <IconEditOutlineRegular size={15} aria-hidden="true" />
          <span>{annotateLabel}</span>
        </button>
      )}
      <button
        ref={closeRef}
        type="button"
        className={css.close}
        aria-label={snapshot.labels.close}
        title={snapshot.labels.close}
        onClick={leaving ? undefined : onClose}
      >
        <IconCloseOutlineRegular size={16} />
      </button>
      {nav !== undefined && (
        <>
          <button
            type="button"
            className={clsx(css.navButton, css.navPrev)}
            aria-label={nav.previousLabel}
            title={nav.previousLabel}
            disabled={annotatorCommitting}
            onClick={leaving || annotatorCommitting ? undefined : nav.onPrevious}
          >
            <IconChevronLeftOutlineRegular size={18} />
          </button>
          <button
            type="button"
            className={clsx(css.navButton, css.navNext)}
            aria-label={nav.nextLabel}
            title={nav.nextLabel}
            disabled={annotatorCommitting}
            onClick={leaving || annotatorCommitting ? undefined : nav.onNext}
          >
            <IconChevronRightOutlineRegular size={18} />
          </button>
          {nav.counter !== undefined && <span className={css.counter}>{nav.counter}</span>}
        </>
      )}
    </div>,
    portalContainer,
  );
}
