import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { usePortalContainer } from "./PortalContainer.tsx";
import { focusWithoutRing } from "./focus.ts";
import {
  IconCheckOutlineRegular,
  IconChevronLeftOutlineRegular,
  IconChevronRightOutlineRegular,
  IconCloseOutlineRegular,
  IconCopyOutlineRegular,
  IconDownloadOutlineRegular,
  IconEditOutlineRegular,
} from "./icons/index.tsx";
import { StateDot } from "./StateDot.tsx";
import { ImageAnnotatorOverlay } from "./ImageAnnotatorOverlay.tsx";
import {
  DEFAULT_IMAGE_ANNOTATOR_LABELS,
  type ImageAnnotatorLabels,
  type ImageLightboxAnnotateProps,
} from "./image-annotator-core.ts";
import {
  LightboxActionCancelledError,
  LightboxImageActionError,
  allocateLightboxContextOwnerId,
  clearLightboxContextMenu,
  copyOriginalImageToClipboard,
  downloadOriginalImage,
  invalidateLightboxContextMenu,
  isCrossOriginHttpUrl,
  recordLightboxContextMenu,
  registerLightboxContextOwner,
  sameContextImageUrl,
} from "./lightbox-image-actions.ts";
import { computeWheelZoom, normalizeWheelDelta } from "./image-viewport-math.ts";
import { useBackDismiss } from "./useModalLayer.ts";
import { useLightboxImage } from "./useLightboxImage.ts";
import { usePresenceExit } from "./usePresenceExit.ts";
import css from "./ImageLightbox.module.css";
import actionsCss from "./ImageLightboxActions.module.css";

const LIGHTBOX_EXIT_MS = 160;
const COPIED_ICON_FLASH_MS = 1600;
const SUCCESS_TOAST_MS = 2200;
const ERROR_TOAST_MS = 4500;

function isActiveLightboxImageTarget(
  target: EventTarget | null,
  frame: HTMLDivElement | null,
): target is HTMLImageElement {
  return (
    target instanceof HTMLImageElement &&
    !target.hidden &&
    target.hasAttribute("data-lightbox-image") &&
    frame !== null &&
    frame.contains(target)
  );
}

function readLightboxImageContextSrc(img: HTMLImageElement): string {
  return img.currentSrc || img.src || img.getAttribute("src") || "";
}

function supportsImageClipboardWrite(): boolean {
  return (
    typeof navigator !== "undefined" &&
    typeof navigator.clipboard?.write === "function" &&
    typeof ClipboardItem === "function"
  );
}

function isOriginalElementDecoded(
  img: HTMLImageElement | null,
  hookReady: boolean,
): img is HTMLImageElement {
  return (
    img !== null &&
    !img.hidden &&
    img.isConnected &&
    img.complete &&
    (img.naturalWidth > 0 || hookReady)
  );
}

function hasOpenMoreToolsSheet(root: HTMLElement | null): boolean {
  return (
    root !== null &&
    (root.querySelector("[data-image-annotator-more]") !== null ||
      root.querySelector('[data-more-trigger][aria-expanded="true"]') !== null)
  );
}

const DEFAULT_LIGHTBOX_ACTION_LABELS = {
  download: "Download original",
  copy: "Copy image",
  preparingOriginal: "Preparing original image…",
  downloaded: "Original image saved",
  copied: "Image copied to clipboard",
  downloadFailed: "Failed to save original image",
  copyFailed: "Failed to copy image",
  copyUnsupported: "Image copy is not supported or permission was denied",
  corsError: "This cross-origin image cannot be downloaded or copied due to CORS",
  originalLoadFailed: "Failed to load original image; try again",
  retry: "Retry",
} as const;

/** Lightbox strings the owner resolves from its own locale namespace. */
export interface ImageLightboxLabels {
  /** Accessible name of the preview dialog. */
  dialog: string;
  /** Accessible label of the close control. */
  close: string;
  /** Accessible label and tooltip of the direct download button. */
  download?: string | undefined;
  /** Accessible label and tooltip of the direct copy button. */
  copy?: string | undefined;
  /** Status message shown while waiting for the full-resolution original before download or copy. */
  preparingOriginal?: string | undefined;
  /** Feedback shown after saving the original image. */
  downloaded?: string | undefined;
  /** Feedback shown after copying the image to the clipboard. */
  copied?: string | undefined;
  /** Feedback shown when downloading the original image fails. */
  downloadFailed?: string | undefined;
  /** Feedback shown when copying the image fails. */
  copyFailed?: string | undefined;
  /** Feedback shown when image clipboard copy is unsupported or denied by the browser/OS. */
  copyUnsupported?: string | undefined;
  /** Feedback shown when CORS prevents reading a cross-origin image. */
  corsError?: string | undefined;
  /** Feedback shown when loading the full-resolution original fails. */
  originalLoadFailed?: string | undefined;
  /** Label for the retry action shown on recoverable download/copy failures. */
  retry?: string | undefined;
  /** Optional localized strings for the inline image annotator toolbar. */
  annotator?: Partial<ImageAnnotatorLabels> | undefined;
}

/** Original-image readiness contract for first-layer download and copy actions. */
export interface ImageLightboxOriginalProps {
  /** Suggested filename (with extension when known) for downloading the original image. */
  readonly fileName?: string | undefined;
  /** True while an asynchronous full-resolution original load is still in flight. */
  readonly pending?: boolean | undefined;
  /** True when the last attempt to load the full-resolution original failed. */
  readonly failed?: boolean | undefined;
  /** Wait for (or retry after failure) the full-resolution original image URL. */
  readonly ensureOriginalReady?: (() => Promise<string | null>) | undefined;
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
  original: originalConfig,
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
  original?: ImageLightboxOriginalProps | undefined;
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
  const [pendingActions, setPendingActions] = useState<{
    readonly download: boolean;
    readonly copy: boolean;
  }>({ download: false, copy: false });
  const [copiedFlash, setCopiedFlash] = useState(false);
  const [actionStatus, setActionStatus] = useState<{
    readonly text: string;
    readonly retryAction?: "download" | "copy" | undefined;
  } | null>(null);
  const inFlightActionsRef = useRef<{
    download: AbortController | null;
    copy: AbortController | null;
  }>({ download: null, copy: null });
  const actionGenRef = useRef(0);
  const statusTimerRef = useRef<number | null>(null);
  const copiedTimerRef = useRef<number | null>(null);
  const [contextOwnerId] = useState(allocateLightboxContextOwnerId);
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
    readonly original: ImageLightboxOriginalProps | undefined;
    readonly navigation: ImageLightboxNavigation | undefined;
    readonly fallback: ReactNode | undefined;
  }

  const lastSnapshotRef = useRef<LightboxSnapshot | null>(null);
  const snapshot = activeOpen
    ? {
        src,
        thumbnailSrc,
        alt,
        labels,
        annotate,
        original: originalConfig,
        navigation,
        fallback,
      }
    : lastSnapshotRef.current;
  const original = useLightboxImage(
    mounted ? (snapshot?.src ?? "") : "",
    false,
    leaving ? undefined : onImageError,
  );
  const progressive = snapshot?.fallback !== undefined || !!snapshot?.thumbnailSrc;
  const showOriginal = !!snapshot?.src && (!progressive || original.ready);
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
  const leavingRef = useRef(leaving);
  const showOriginalRef = useRef(showOriginal);
  const originalReadyRef = useRef(original.ready);
  const hasImageRef = useRef(hasImage);
  const annotatorMountedRef = useRef(annotatorMounted);
  const snapshotRef = useRef<LightboxSnapshot | null>(snapshot);
  const contextMenuTargetRef = useRef<{
    readonly img: HTMLImageElement;
    readonly overlayKey: string | number | null;
    readonly srcUrl: string;
    readonly originalReadyAtMenuOpen: boolean;
  } | null>(null);

  const cancelAllPreviewActions = useCallback(() => {
    actionGenRef.current += 1;
    inFlightActionsRef.current.download?.abort();
    inFlightActionsRef.current.download = null;
    inFlightActionsRef.current.copy?.abort();
    inFlightActionsRef.current.copy = null;
    if (statusTimerRef.current !== null) {
      window.clearTimeout(statusTimerRef.current);
      statusTimerRef.current = null;
    }
    if (copiedTimerRef.current !== null) {
      window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = null;
    }
    contextMenuTargetRef.current = null;
    invalidateLightboxContextMenu(contextOwnerId);
    setPendingActions((prev) =>
      prev.download || prev.copy ? { download: false, copy: false } : prev,
    );
    setCopiedFlash(false);
    setActionStatus(null);
  }, [contextOwnerId]);

  const showActionToast = useCallback(
    (
      text: string,
      options?: {
        readonly holdMs?: number | undefined;
        readonly retryAction?: "download" | "copy" | undefined;
        readonly persist?: boolean | undefined;
      },
    ) => {
      if (statusTimerRef.current !== null) {
        window.clearTimeout(statusTimerRef.current);
        statusTimerRef.current = null;
      }
      setActionStatus({ text, retryAction: options?.retryAction });
      if (options?.persist !== true) {
        statusTimerRef.current = window.setTimeout(() => {
          statusTimerRef.current = null;
          setActionStatus(null);
        }, options?.holdMs ?? SUCCESS_TOAST_MS);
      }
    },
    [],
  );

  const runPreviewAction = useCallback(
    async (kind: "download" | "copy") => {
      if (!activeOpenRef.current || leavingRef.current) return;
      if (inFlightActionsRef.current[kind] !== null) return;
      const snap = snapshotRef.current;
      if (snap === null) return;

      const controller = new AbortController();
      inFlightActionsRef.current[kind] = controller;
      const gen = actionGenRef.current;
      setPendingActions((prev) => ({ ...prev, [kind]: true }));

      const ensureOriginalReady =
        snap.original?.ensureOriginalReady ?? snap.annotate?.ensureOriginalReady;
      const originalPending = snap.original?.pending === true;
      const originalFailed = snap.original?.failed === true;
      const originalReady = showOriginalRef.current && !originalPending && !originalFailed;
      const needsOriginalWait = !originalReady || snap.src === "";
      const fileName = snap.original?.fileName ?? snap.annotate?.fileName;
      const actionLabels = snap.labels;

      if (needsOriginalWait) {
        showActionToast(
          actionLabels.preparingOriginal ?? DEFAULT_LIGHTBOX_ACTION_LABELS.preparingOriginal,
          { persist: true },
        );
      }

      try {
        if (kind === "download") {
          const result = await downloadOriginalImage({
            currentSrc: snap.src,
            originalReady,
            originalPending,
            originalFailed,
            originalImg: original.props.ref.current,
            ensureOriginalReady,
            fileName,
            alt: snap.alt,
            signal: controller.signal,
            doc: viewRef.current?.ownerDocument ?? document,
          });
          if (controller.signal.aborted || gen !== actionGenRef.current) return;
          if (result.outcome === "saved") {
            showActionToast(actionLabels.downloaded ?? DEFAULT_LIGHTBOX_ACTION_LABELS.downloaded, {
              holdMs: SUCCESS_TOAST_MS,
            });
          } else {
            if (statusTimerRef.current !== null) {
              window.clearTimeout(statusTimerRef.current);
              statusTimerRef.current = null;
            }
            setActionStatus(null);
          }
        } else {
          await copyOriginalImageToClipboard({
            currentSrc: snap.src,
            originalReady,
            originalPending,
            originalFailed,
            originalImg: original.props.ref.current,
            ensureOriginalReady,
            signal: controller.signal,
          });
          if (controller.signal.aborted || gen !== actionGenRef.current) return;
          setCopiedFlash(true);
          if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
          copiedTimerRef.current = window.setTimeout(() => {
            copiedTimerRef.current = null;
            setCopiedFlash(false);
          }, COPIED_ICON_FLASH_MS);
          showActionToast(actionLabels.copied ?? DEFAULT_LIGHTBOX_ACTION_LABELS.copied, {
            holdMs: SUCCESS_TOAST_MS,
          });
        }
      } catch (error) {
        if (
          controller.signal.aborted ||
          gen !== actionGenRef.current ||
          error instanceof LightboxActionCancelledError
        ) {
          return;
        }
        if (error instanceof LightboxImageActionError) {
          if (error.kind === "cors") {
            showActionToast(
              actionLabels.corsError ??
                actionLabels.annotator?.toastCorsError ??
                DEFAULT_LIGHTBOX_ACTION_LABELS.corsError,
              { holdMs: ERROR_TOAST_MS },
            );
          } else if (error.kind === "original-load-failed") {
            showActionToast(
              actionLabels.originalLoadFailed ?? DEFAULT_LIGHTBOX_ACTION_LABELS.originalLoadFailed,
              { holdMs: ERROR_TOAST_MS, retryAction: kind },
            );
          } else if (error.kind === "clipboard-unsupported" || error.kind === "clipboard-denied") {
            showActionToast(
              actionLabels.copyUnsupported ?? DEFAULT_LIGHTBOX_ACTION_LABELS.copyUnsupported,
              { holdMs: ERROR_TOAST_MS },
            );
          } else {
            showActionToast(
              kind === "download"
                ? (actionLabels.downloadFailed ?? DEFAULT_LIGHTBOX_ACTION_LABELS.downloadFailed)
                : (actionLabels.copyFailed ?? DEFAULT_LIGHTBOX_ACTION_LABELS.copyFailed),
              { holdMs: ERROR_TOAST_MS, retryAction: kind },
            );
          }
        } else {
          showActionToast(
            kind === "download"
              ? (actionLabels.downloadFailed ?? DEFAULT_LIGHTBOX_ACTION_LABELS.downloadFailed)
              : (actionLabels.copyFailed ?? DEFAULT_LIGHTBOX_ACTION_LABELS.copyFailed),
            { holdMs: ERROR_TOAST_MS, retryAction: kind },
          );
        }
      } finally {
        if (inFlightActionsRef.current[kind] === controller) {
          inFlightActionsRef.current[kind] = null;
        }
        if (gen === actionGenRef.current) {
          setPendingActions((prev) => (prev[kind] ? { ...prev, [kind]: false } : prev));
        }
      }
    },
    [original.props.ref, showActionToast],
  );

  const runPreviewActionRef = useRef(runPreviewAction);

  useLayoutEffect(() => {
    returnFocusTargetRef.current = returnFocusTarget ?? null;
    navigationRef.current = navigation;
    onCloseRef.current = onClose;
    activeOpenRef.current = activeOpen;
    sessionIdRef.current = sessionId;
    leavingRef.current = leaving;
    showOriginalRef.current = showOriginal;
    originalReadyRef.current = original.ready;
    hasImageRef.current = hasImage;
    annotatorMountedRef.current = annotatorMounted;
    snapshotRef.current = snapshot;
    runPreviewActionRef.current = runPreviewAction;
    if (overlayKeyRef.current !== overlayKey || !activeOpen) {
      annotatorCommittingRef.current = false;
    }
    overlayKeyRef.current = overlayKey;
    if (activeOpen) {
      lastSnapshotRef.current = {
        src,
        thumbnailSrc,
        alt,
        labels,
        annotate,
        original: originalConfig,
        navigation,
        fallback,
      };
    }
  });
  useEffect(() => {
    annotatorCommittingRef.current = false;
    setAnnotatorCommitting(false);
    cancelAllPreviewActions();
    return () => {
      cancelAllPreviewActions();
    };
  }, [activeOpen, overlayKey, cancelAllPreviewActions]);
  useEffect(() => {
    if (!mounted) {
      lastSnapshotRef.current = null;
      setAnnotatorActive(false);
    }
  }, [mounted]);

  useEffect(() => {
    contextMenuTargetRef.current = null;
    invalidateLightboxContextMenu(contextOwnerId);
  }, [annotatorMounted, contextOwnerId]);

  useEffect(() => {
    if (!activeOpen) return;
    return registerLightboxContextOwner(contextOwnerId, (detail, recorded) => {
      const menuTarget = contextMenuTargetRef.current;
      contextMenuTargetRef.current = null;
      if (leavingRef.current || !hasImageRef.current) return "cancel";
      if (recorded.overlayKey !== overlayKeyRef.current) return "cancel";
      const snap = snapshotRef.current;
      if (snap === null) return "cancel";
      if (detail.action === "copy") {
        const originalImg = original.props.ref.current;
        const originalReadyNow =
          showOriginalRef.current &&
          snap.src !== "" &&
          snap.original?.pending !== true &&
          snap.original?.failed !== true &&
          isOriginalElementDecoded(originalImg, originalReadyRef.current);
        const currentOriginalSrc =
          originalImg !== null ? readLightboxImageContextSrc(originalImg) : "";
        const nativeTargetMatchesCurrentOriginal =
          originalReadyNow &&
          menuTarget !== null &&
          menuTarget.originalReadyAtMenuOpen &&
          menuTarget.img === originalImg &&
          menuTarget.overlayKey === overlayKeyRef.current &&
          sameContextImageUrl(menuTarget.srcUrl, snap.src) &&
          sameContextImageUrl(recorded.srcUrl, snap.src) &&
          sameContextImageUrl(currentOriginalSrc, snap.src) &&
          (detail.srcUrl === undefined || sameContextImageUrl(detail.srcUrl, snap.src));
        const canWriteClipboard = supportsImageClipboardWrite();
        if (
          nativeTargetMatchesCurrentOriginal &&
          (isCrossOriginHttpUrl(snap.src) || !canWriteClipboard)
        ) {
          // Let the desktop shell fall back to native copyImageAt when the right-click target is
          // the current ready original and browser clipboard copy cannot run (CORS or HTTP LAN).
          return "fallback";
        }
        if (!canWriteClipboard) {
          // Without Clipboard API, cancel instead of copying a thumbnail or triggering a doomed
          // browser copy that would leave an error toast behind.
          return "cancel";
        }
        void runPreviewActionRef.current("copy");
        return "handled";
      }
      void runPreviewActionRef.current("download");
      return "handled";
    });
  }, [activeOpen, contextOwnerId, original.props.ref]);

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
    let yieldedMoreEscEvent: globalThis.KeyboardEvent | null = null;
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.key === "Escape") {
        contextMenuTargetRef.current = null;
        invalidateLightboxContextMenu(contextOwnerId);
        if (event === yieldedMoreEscEvent) return;
        if (hasOpenMoreToolsSheet(viewRef.current)) {
          yieldedMoreEscEvent = event;
          return;
        }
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
      if (
        !annotatorMountedRef.current &&
        hasImageRef.current &&
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        event.key.toLowerCase() === "c" &&
        !window.getSelection()?.toString()
      ) {
        const focused = deepActiveElement(document);
        const isEditable =
          focused instanceof HTMLInputElement ||
          focused instanceof HTMLTextAreaElement ||
          (focused instanceof HTMLElement && focused.isContentEditable);
        if (!isEditable) {
          event.preventDefault();
          event.stopPropagation();
          void runPreviewActionRef.current("copy");
          return;
        }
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
  }, [activeOpen, contextOwnerId]);

  const portalContainer = usePortalContainer();
  if (!mounted || snapshot === null) return null;

  const activeOverlayKey = overlayKey ?? sessionId;
  const annotateLabel =
    snapshot.labels.annotator?.annotate ?? DEFAULT_IMAGE_ANNOTATOR_LABELS.annotate!;
  const downloadLabel = snapshot.labels.download ?? DEFAULT_LIGHTBOX_ACTION_LABELS.download;
  const copyLabel = snapshot.labels.copy ?? DEFAULT_LIGHTBOX_ACTION_LABELS.copy;
  const retryLabel = snapshot.labels.retry ?? DEFAULT_LIGHTBOX_ACTION_LABELS.retry;
  const canShowPreviewActions = hasImage && !annotatorMounted;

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
      onContextMenuCapture={(event) => {
        if (!isActiveLightboxImageTarget(event.target, frameRef.current)) {
          contextMenuTargetRef.current = null;
          clearLightboxContextMenu();
        }
      }}
    >
      <div
        className={css.mask}
        aria-hidden="true"
        onMouseDown={(event) => {
          if (leaving || annotatorMounted || event.button !== 0) return;
          const active = deepActiveElement(document);
          if (active?.matches("[data-image-annotator-text-editor]")) {
            (active as HTMLElement).blur();
            return;
          }
          onClose();
        }}
      />
      <div className={css.frame} ref={frameRef} hidden={!hasImage}>
        {snapshot.src !== "" && (
          <img
            key={snapshot.src}
            {...original.props}
            style={preview.fitStyle}
            className={css.image}
            hidden={!showOriginal}
            alt={snapshot.alt}
            draggable={false}
            data-lightbox-image=""
            onContextMenu={(event) => {
              const targetSrc = readLightboxImageContextSrc(event.currentTarget);
              contextMenuTargetRef.current = {
                img: event.currentTarget,
                overlayKey: activeOverlayKey,
                srcUrl: targetSrc,
                originalReadyAtMenuOpen:
                  showOriginal &&
                  snapshot.src !== "" &&
                  snapshot.original?.pending !== true &&
                  snapshot.original?.failed !== true &&
                  isOriginalElementDecoded(event.currentTarget, original.ready),
              };
              recordLightboxContextMenu(contextOwnerId, activeOverlayKey, targetSrc);
            }}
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
            data-lightbox-image=""
            onContextMenu={(event) => {
              contextMenuTargetRef.current = null;
              recordLightboxContextMenu(
                contextOwnerId,
                activeOverlayKey,
                readLightboxImageContextSrc(event.currentTarget),
              );
            }}
          />
        )}
      </div>
      {annotatorMounted && snapshot.annotate !== undefined && (
        <ImageAnnotatorOverlay
          key={activeOverlayKey}
          imageRef={original.props.ref}
          dialogRef={viewRef}
          src={snapshot.src}
          fileName={snapshot.annotate.fileName ?? snapshot.alt}
          labels={snapshot.labels.annotator}
          hasNavigation={nav !== undefined}
          onInsert={snapshot.annotate.onInsert}
          onReplace={snapshot.annotate.onReplace}
          ensureOriginalReady={
            snapshot.annotate.ensureOriginalReady ?? snapshot.original?.ensureOriginalReady
          }
          onActiveToolChange={(nextTool) => {
            if (nextTool !== "view") {
              contextMenuTargetRef.current = null;
              invalidateLightboxContextMenu(contextOwnerId);
            }
          }}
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
      {canShowPreviewActions && (
        <div
          className={actionsCss.actionsBar}
          data-lightbox-actions=""
          data-leaving={leaving ? "true" : undefined}
        >
          <button
            type="button"
            className={actionsCss.actionButton}
            data-lightbox-action="download"
            aria-label={downloadLabel}
            title={downloadLabel}
            aria-busy={pendingActions.download || undefined}
            data-busy={pendingActions.download ? "true" : undefined}
            onClick={leaving ? undefined : () => void runPreviewAction("download")}
          >
            {pendingActions.download ? (
              <StateDot state="ongoing" size={14} inheritColor />
            ) : (
              <IconDownloadOutlineRegular size={16} aria-hidden="true" />
            )}
          </button>
          <button
            type="button"
            className={actionsCss.actionButton}
            data-lightbox-action="copy"
            aria-label={copyLabel}
            title={copyLabel}
            aria-busy={pendingActions.copy || undefined}
            data-busy={pendingActions.copy ? "true" : undefined}
            onClick={leaving ? undefined : () => void runPreviewAction("copy")}
          >
            {pendingActions.copy ? (
              <StateDot state="ongoing" size={14} inheritColor />
            ) : copiedFlash ? (
              <IconCheckOutlineRegular size={16} aria-hidden="true" />
            ) : (
              <IconCopyOutlineRegular size={16} aria-hidden="true" />
            )}
          </button>
          {annotatable && !annotatorActive && (
            <button
              type="button"
              className={clsx(css.annotateButton, actionsCss.annotateInline)}
              data-image-annotator-trigger=""
              aria-label={annotateLabel}
              title={annotateLabel}
              onClick={leaving ? undefined : () => setAnnotatorActive(true)}
            >
              <IconEditOutlineRegular size={15} aria-hidden="true" />
              <span>{annotateLabel}</span>
            </button>
          )}
        </div>
      )}
      <div
        className={actionsCss.statusRegion}
        aria-live="polite"
        aria-atomic="true"
        data-leaving={leaving ? "true" : undefined}
      >
        {actionStatus !== null && (
          <div className={actionsCss.statusToast} role="status" data-lightbox-status="">
            <span>{actionStatus.text}</span>
            {actionStatus.retryAction !== undefined && (
              <button
                type="button"
                className={actionsCss.statusRetryBtn}
                data-lightbox-status-retry=""
                onMouseDown={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation();
                  const retryKind = actionStatus.retryAction;
                  if (retryKind !== undefined) void runPreviewAction(retryKind);
                }}
              >
                {retryLabel}
              </button>
            )}
          </div>
        )}
      </div>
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
