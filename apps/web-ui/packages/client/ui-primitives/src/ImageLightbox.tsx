import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { usePortalContainer } from "./PortalContainer.tsx";
import { focusWithoutRing } from "./focus.ts";
import { IconCloseOutlineRegular } from "./icons/index.tsx";
import { ImageAnnotatorOverlay } from "./ImageAnnotatorOverlay.tsx";
import type { ImageAnnotatorLabels, ImageLightboxAnnotateProps } from "./image-annotator-core.ts";
import { useBackDismiss } from "./useModalLayer.ts";
import css from "./ImageLightbox.module.css";

/** Lightbox strings the owner resolves from its own locale namespace. */
export interface ImageLightboxLabels {
  /** Accessible name of the preview dialog. */
  dialog: string;
  /** Accessible label of the close control. */
  close: string;
  /** Optional localized strings for the inline image annotator toolbar. */
  annotator?: Partial<ImageAnnotatorLabels> | undefined;
}

const TABBABLE_SELECTOR =
  'button:not(:disabled):not([tabindex="-1"]), input:not(:disabled):not([tabindex="-1"]), textarea:not(:disabled):not([tabindex="-1"]), select:not(:disabled):not([tabindex="-1"]), a[href]:not([tabindex="-1"]), [tabindex="0"]';

/** Keep the content under the previous touch midpoint under the new one. */
function bindTouchZoom(view: HTMLElement, image: HTMLImageElement): () => void {
  let scale = 1;
  let x = 0;
  let y = 0;
  let previous: { x: number; y: number; distance: number } | undefined;

  const draw = (rect: DOMRect): void => {
    const limitX = Math.max(0, (image.offsetWidth * scale - rect.width) / 2);
    const limitY = Math.max(0, (image.offsetHeight * scale - rect.height) / 2);
    x = Math.max(-limitX, Math.min(limitX, x));
    y = Math.max(-limitY, Math.min(limitY, y));
    image.style.transform = scale === 1 ? "" : `translate(${x}px, ${y}px) scale(${scale})`;
    image.dispatchEvent(new Event("lightboxtransform"));
  };
  const move = (event: TouchEvent): void => {
    if (
      event.target instanceof Element &&
      event.target.closest("[data-image-annotator-ui], [data-image-annotator-canvas]") !== null
    ) {
      return;
    }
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
        ? Math.max(1, Math.min(4, (scale * point.distance) / from.distance))
        : scale;
    const ratio = next / scale;
    x = point.x + (x - from.x) * ratio;
    y = point.y + (y - from.y) * ratio;
    scale = next;
    draw(rect);
  };

  // Browser chrome can resize the viewport while the user is reading a zoomed image.
  const resize = new ResizeObserver(() => draw(view.getBoundingClientRect()));
  resize.observe(view);
  resize.observe(image);
  const events = ["touchstart", "touchmove", "touchend", "touchcancel"] as const;
  for (const type of events) view.addEventListener(type, move, { passive: false });
  return () => {
    resize.disconnect();
    for (const type of events) view.removeEventListener(type, move);
    image.style.removeProperty("transform");
    image.dispatchEvent(new Event("lightboxtransform"));
  };
}

/**
 * Document-level original-image preview opened by clicking a thumbnail.
 * Closes on Escape, backdrop press, or the close control, and restores focus
 * to the opener on unmount. Rendered through a body portal: an opener inside
 * a transformed or filtered ancestor would otherwise trap the fixed backdrop
 * in that ancestor's box instead of covering the viewport.
 *
 * @param props.src - the original image URL.
 * @param props.alt - the image's alt text.
 * @param props.labels - dialog and close-control strings.
 * @param props.onClose - dismiss callback owned by the opener.
 * @returns the modal preview dialog.
 */
export function ImageLightbox({
  src,
  alt,
  labels,
  onClose,
  annotate,
}: {
  src: string;
  alt: string;
  labels: ImageLightboxLabels;
  onClose: () => void;
  annotate?: ImageLightboxAnnotateProps | undefined;
}) {
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const viewRef = useRef<HTMLDivElement | null>(null);
  const imageRef = useRef<HTMLImageElement | null>(null);
  const restoreRef = useRef<HTMLElement | null>(null);
  const annotatable = annotate !== undefined;
  useBackDismiss(closeRef, true, onClose);

  useEffect(() => {
    // Keep the gesture state when a thumbnail is replaced by the original image.
    if (viewRef.current && imageRef.current)
      return bindTouchZoom(viewRef.current, imageRef.current);
  }, []);

  useEffect(() => {
    restoreRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (closeRef.current !== null) focusWithoutRing(closeRef.current);
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.key === "Escape") {
        event.stopPropagation();
        onClose();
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
        const active = document.activeElement;
        const first = items[0]!;
        const last = items[items.length - 1]!;
        if (!(active instanceof HTMLElement) || !root.contains(active)) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        } else if (event.shiftKey && active === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && active === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      if (restoreRef.current?.isConnected) {
        focusWithoutRing(restoreRef.current, { preventScroll: true });
      }
    };
  }, [onClose]);

  const portalContainer = usePortalContainer();
  return createPortal(
    <div
      ref={viewRef}
      className={clsx(css.backdrop, annotatable && css.backdropAnnotatable)}
      role="dialog"
      aria-modal="true"
      aria-label={labels.dialog}
      data-image-annotator-native={annotatable ? "" : undefined}
    >
      <div
        className={css.mask}
        aria-hidden="true"
        onMouseDown={() => {
          if (document.activeElement?.matches("[data-image-annotator-text-editor]")) {
            (document.activeElement as HTMLElement).blur();
            return;
          }
          onClose();
        }}
      />
      <img ref={imageRef} className={css.image} src={src} alt={alt} draggable={false} />
      {annotate !== undefined && (
        <ImageAnnotatorOverlay
          imageRef={imageRef}
          dialogRef={viewRef}
          src={src}
          fileName={annotate.fileName ?? alt}
          labels={labels.annotator}
          onInsert={annotate.onInsert}
          onReplace={annotate.onReplace}
          onClose={onClose}
        />
      )}
      <button
        ref={closeRef}
        type="button"
        className={css.close}
        aria-label={labels.close}
        onClick={onClose}
      >
        <IconCloseOutlineRegular size={16} />
      </button>
    </div>,
    portalContainer,
  );
}
