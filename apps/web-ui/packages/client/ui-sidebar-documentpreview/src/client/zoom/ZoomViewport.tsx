/** Shared zoom viewport, gesture handling, anchoring, and fit-width measurement. */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefCallback,
} from "react";
import { ZoomControls, type ZoomControlsHandle } from "./ZoomControls.tsx";
import {
  FIT_WIDTH,
  MAX_FIXED_ZOOM,
  MIN_FIXED_ZOOM,
  type ZoomLabels,
  type ZoomPreference,
} from "./types.ts";
import css from "./ZoomViewport.module.css";

const PINCH_SETTLE_DELAY_MS = 120;
const CONTROLS_HIDE_DELAY_MS = 420;
const CONTROLS_REVEAL_HEIGHT_PX = 72;

interface PointerAnchor {
  readonly surface: HTMLElement;
  readonly x: number;
  readonly y: number;
  readonly clientX: number;
  readonly clientY: number;
}

function pointerAnchor(clientX: number, clientY: number): PointerAnchor | undefined {
  const lookup: unknown = Reflect.get(document, "elementFromPoint");
  if (typeof lookup !== "function") return undefined;
  const hit: unknown = Reflect.apply(lookup, document, [clientX, clientY]);
  const surface =
    hit instanceof Element ? hit.closest<HTMLElement>("[data-document-zoom-surface]") : null;
  if (surface === null) return undefined;
  const bounds = surface.getBoundingClientRect();
  return { surface, x: clientX - bounds.left, y: clientY - bounds.top, clientX, clientY };
}

/**
 * @returns an actual-size scale that only shrinks content wider than the viewport,
 * or 1 while the viewport has no width yet.
 */
export function fitWidthZoom(
  viewportWidth: number,
  intrinsicWidth: number | undefined,
  horizontalInset = 0,
): number {
  if (viewportWidth <= 0 || intrinsicWidth === undefined || intrinsicWidth <= 0) return 1;
  return Math.min(1, Math.max(1, viewportWidth - horizontalInset) / intrinsicWidth);
}

/** Shared viewport inputs for renderer-owned content and tab state. */
export interface ZoomViewportProps {
  readonly preference: ZoomPreference;
  readonly intrinsicWidth: number | undefined;
  readonly horizontalInset?: number;
  /** Keep two-finger zoom inside this document and leave one-finger panning native. */
  readonly touchZoom?: boolean;
  readonly labels: ZoomLabels;
  readonly signal: AbortSignal;
  readonly scrollportRef: RefCallback<HTMLElement>;
  readonly onPreference: (preference: ZoomPreference) => void;
  /** Resolved scale after a gesture settles or fit-width measurement changes. */
  readonly onRenderZoom?: (zoom: number) => void;
  readonly children: ReactNode;
}

/**
 * Keep zoom controls and trackpad gestures independent from document rendering.
 * @param props - renderer content, intrinsic width, tab preference, and localized labels.
 * @returns the owned scrollport and floating zoom controls.
 */
export function ZoomViewport(props: ZoomViewportProps): ReactNode {
  const [viewportWidth, setViewportWidth] = useState(0);
  const [controlsVisible, setControlsVisible] = useState(false);
  const fitZoom = fitWidthZoom(viewportWidth, props.intrinsicWidth, props.horizontalInset);
  const minimumZoom = Math.min(MIN_FIXED_ZOOM, fitZoom);
  const zoom = props.preference.kind === "fit-width" ? fitZoom : props.preference.scale;
  const zoomRef = useRef(zoom);
  const modeRef = useRef(props.preference.kind);
  const frame = useRef<HTMLElement | null>(null);
  const scrollport = useRef<HTMLDivElement | null>(null);
  const controls = useRef<ZoomControlsHandle>(null);
  const pinchTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const touchZooming = useRef(false);
  const controlsHideTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pointerInRevealZone = useRef(false);
  const controlsActive = useRef(false);
  const clearControlsHide = useCallback((): void => {
    clearTimeout(controlsHideTimer.current);
    controlsHideTimer.current = undefined;
  }, []);
  const showControls = useCallback((): void => {
    clearControlsHide();
    setControlsVisible(true);
  }, [clearControlsHide]);
  const scheduleControlsHide = useCallback((): void => {
    clearControlsHide();
    if (pointerInRevealZone.current || controlsActive.current || pinchTimer.current !== undefined)
      return;
    controlsHideTimer.current = setTimeout(() => {
      controlsHideTimer.current = undefined;
      setControlsVisible(false);
    }, CONTROLS_HIDE_DELAY_MS);
  }, [clearControlsHide]);
  const handleControlsActive = useCallback(
    (active: boolean): void => {
      controlsActive.current = active;
      if (active) showControls();
      else scheduleControlsHide();
    },
    [scheduleControlsHide, showControls],
  );
  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLElement>): void => {
      const inRevealZone =
        event.pointerType === "mouse" &&
        event.clientY >=
          event.currentTarget.getBoundingClientRect().bottom - CONTROLS_REVEAL_HEIGHT_PX;
      pointerInRevealZone.current = inRevealZone;
      if (inRevealZone) showControls();
      else scheduleControlsHide();
    },
    [scheduleControlsHide, showControls],
  );
  const handlePointerLeave = useCallback((): void => {
    pointerInRevealZone.current = false;
    scheduleControlsHide();
  }, [scheduleControlsHide]);
  const attachFrame = useCallback((node: HTMLElement | null): void => {
    frame.current = node;
    node?.style.setProperty("--document-zoom", String(zoomRef.current));
  }, []);
  const attachScrollport = useCallback(
    (node: HTMLDivElement | null): void => {
      scrollport.current = node;
      props.scrollportRef(node);
    },
    [props.scrollportRef],
  );
  const showZoom = useCallback(
    (next: number, clientX?: number, clientY?: number, panX = 0, panY = 0): number => {
      const node = scrollport.current as HTMLDivElement;
      const previous = zoomRef.current;
      // A wide page can fit below the first preset. Never zoom in on a pinch inward.
      const fit = fitWidthZoom(node.clientWidth, props.intrinsicWidth, props.horizontalInset);
      next = Math.min(MAX_FIXED_ZOOM, Math.max(Math.min(MIN_FIXED_ZOOM, fit, previous), next));
      if (next === previous) {
        if (panX) node.scrollLeft += panX;
        if (panY) node.scrollTop += panY;
        return previous;
      }
      const bounds = node.getBoundingClientRect();
      const x = clientX === undefined ? node.clientWidth / 2 : clientX - bounds.left;
      const y = clientY === undefined ? node.clientHeight / 2 : clientY - bounds.top;
      const anchor = pointerAnchor(bounds.left + x, bounds.top + y);
      const previousScrollLeft = node.scrollLeft;
      const previousScrollTop = node.scrollTop;
      const ratio = next / previous;
      zoomRef.current = next;
      modeRef.current = "fixed";
      frame.current?.setAttribute("data-document-zoom-mode", "fixed");
      frame.current?.style.setProperty("--document-zoom", String(next));
      controls.current?.showZoom(next);
      // Combine zoom and pan before the browser clamps each axis at the scroll boundary.
      if (anchor === undefined) {
        node.scrollLeft = (previousScrollLeft + x) * ratio - x + panX;
        node.scrollTop = (previousScrollTop + y) * ratio - y + panY;
      } else {
        const nextBounds = anchor.surface.getBoundingClientRect();
        node.scrollLeft += nextBounds.left + anchor.x * ratio - anchor.clientX + panX;
        node.scrollTop += nextBounds.top + anchor.y * ratio - anchor.clientY + panY;
      }
      return next;
    },
    [props.intrinsicWidth, props.horizontalInset],
  );
  const setZoom = useCallback(
    (next: number): void => {
      clearTimeout(pinchTimer.current);
      pinchTimer.current = undefined;
      props.onPreference({ kind: "fixed", scale: showZoom(next) });
    },
    [props.onPreference, showZoom],
  );
  const fitWidth = useCallback((): void => {
    clearTimeout(pinchTimer.current);
    pinchTimer.current = undefined;
    const node = frame.current;
    zoomRef.current = fitZoom;
    modeRef.current = "fit-width";
    node?.setAttribute("data-document-zoom-mode", "fit-width");
    node?.style.setProperty("--document-zoom", String(fitZoom));
    controls.current?.showZoom(fitZoom);
    props.onPreference(FIT_WIDTH);
  }, [fitZoom, props.onPreference]);

  useLayoutEffect(() => {
    const node = scrollport.current as HTMLDivElement;
    const measure = (): void => {
      // Ignore 0-width measurements while hidden (e.g. ancestor display: none) so
      // fit-width zoom and PDF canvases do not thrash when switching Sessions.
      if (node.clientWidth > 0) setViewportWidth(node.clientWidth);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => {
      observer.disconnect();
    };
  }, []);
  useEffect(() => {
    // A scrollbar can change the measured width mid-gesture. Do not reapply
    // the previous fit-width preference until the gesture has settled.
    if (pinchTimer.current !== undefined || touchZooming.current) return;
    zoomRef.current = zoom;
    modeRef.current = props.preference.kind;
    frame.current?.setAttribute("data-document-zoom-mode", props.preference.kind);
    frame.current?.style.setProperty("--document-zoom", String(zoom));
    controls.current?.showZoom(zoom);
    props.onRenderZoom?.(zoom);
  }, [props.onRenderZoom, props.preference.kind, zoom]);
  useEffect(() => {
    const node = scrollport.current;
    if (!node || !props.touchZoom || props.signal.aborted) return;
    let pinch: { distance: number; initial: number; x: number; y: number } | undefined;
    const finish = (): void => {
      if (!pinch) return;
      const moved = touchZooming.current;
      touchZooming.current = false;
      pinch = undefined;
      if (moved && !props.signal.aborted) setZoom(zoomRef.current);
      scheduleControlsHide();
    };
    const handleTouch = (event: TouchEvent): void => {
      if (props.signal.aborted) return;
      const [a, b] = event.touches;
      if (
        event.touches.length !== 2 ||
        !a ||
        !b ||
        !(a.target instanceof Node && node.contains(a.target)) ||
        !(b.target instanceof Node && node.contains(b.target))
      ) {
        finish();
        return;
      }
      if (event.cancelable) event.preventDefault();
      const distance = Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY);
      if (distance === 0) return;
      const x = (a.clientX + b.clientX) / 2;
      const y = (a.clientY + b.clientY) / 2;
      if (!pinch) {
        pinch = { distance, initial: zoomRef.current, x, y };
        showControls();
        return;
      }
      showZoom(
        pinch.initial * (distance / pinch.distance),
        pinch.x,
        pinch.y,
        pinch.x - x,
        pinch.y - y,
      );
      pinch.x = x;
      pinch.y = y;
      if (zoomRef.current !== pinch.initial) touchZooming.current = true;
    };
    node.addEventListener("touchstart", handleTouch, { passive: false });
    node.addEventListener("touchmove", handleTouch, { passive: false });
    node.addEventListener("touchend", finish);
    node.addEventListener("touchcancel", finish);
    return () => {
      touchZooming.current = false;
      node.removeEventListener("touchstart", handleTouch);
      node.removeEventListener("touchmove", handleTouch);
      node.removeEventListener("touchend", finish);
      node.removeEventListener("touchcancel", finish);
    };
  }, [props.touchZoom, props.signal, setZoom, showZoom, showControls, scheduleControlsHide]);
  useEffect(() => {
    const node = scrollport.current as HTMLDivElement;
    const clearPendingPinch = (): void => {
      clearTimeout(pinchTimer.current);
      pinchTimer.current = undefined;
      clearControlsHide();
    };
    const wheel = (event: WheelEvent): void => {
      if (!event.ctrlKey || props.signal.aborted) return;
      event.preventDefault();
      showControls();
      const unit =
        event.deltaMode === WheelEvent.DOM_DELTA_LINE
          ? 16
          : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
            ? node.clientHeight
            : 1;
      const delta = Math.max(-40, Math.min(40, event.deltaY * unit));
      showZoom(zoomRef.current * Math.exp(-delta * 0.01), event.clientX, event.clientY);
      clearTimeout(pinchTimer.current);
      pinchTimer.current = setTimeout(() => {
        pinchTimer.current = undefined;
        props.onPreference({ kind: "fixed", scale: zoomRef.current });
        scheduleControlsHide();
      }, PINCH_SETTLE_DELAY_MS);
    };
    node.addEventListener("wheel", wheel, { passive: false });
    props.signal.addEventListener("abort", clearPendingPinch, { once: true });
    return () => {
      node.removeEventListener("wheel", wheel);
      props.signal.removeEventListener("abort", clearPendingPinch);
      clearPendingPinch();
    };
  }, [
    clearControlsHide,
    props.onPreference,
    props.signal,
    scheduleControlsHide,
    showControls,
    showZoom,
  ]);

  return (
    <section
      ref={attachFrame}
      className={css.frame}
      data-document-zoom-frame
      data-document-touch-zoom={props.touchZoom || undefined}
      data-document-zoom-mode={modeRef.current}
      style={
        {
          "--document-zoom": zoomRef.current,
          "--document-zoom-reveal-height": `${String(CONTROLS_REVEAL_HEIGHT_PX)}px`,
        } as CSSProperties
      }
      onPointerMove={handlePointerMove}
      onPointerLeave={handlePointerLeave}
    >
      <div ref={attachScrollport} className={css.scrollport} data-document-zoom-scrollport>
        {props.children}
      </div>
      <div className={css.revealZone} data-document-zoom-reveal-zone aria-hidden="true" />
      {props.intrinsicWidth !== undefined && (
        <ZoomControls
          ref={controls}
          zoom={zoomRef.current}
          minimumZoom={minimumZoom}
          fitWidth={modeRef.current === "fit-width"}
          labels={props.labels}
          visible={controlsVisible}
          onZoom={setZoom}
          onFitWidth={fitWidth}
          onActiveChange={handleControlsActive}
        />
      )}
    </section>
  );
}

/** Shared surface class for actual-size and fit-width layout. */
export const zoomSurfaceClass = css.surface as string;
