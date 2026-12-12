import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { usePortalContainer } from "./PortalContainer.tsx";
import { focusWithoutRing } from "./focus.ts";
import { IconCloseOutlineRegular } from "./icons/index.tsx";
import { useBackDismiss } from "./useModalLayer.ts";
import css from "./ImageLightbox.module.css";

/** Lightbox strings the owner resolves from its own locale namespace. */
export interface ImageLightboxLabels {
  /** Accessible name of the preview dialog. */
  dialog: string;
  /** Accessible label of the close control. */
  close: string;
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
}: {
  src: string;
  alt: string;
  labels: ImageLightboxLabels;
  onClose: () => void;
}) {
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const restoreRef = useRef<HTMLElement | null>(null);
  useBackDismiss(closeRef, true, onClose);

  useEffect(() => {
    restoreRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (closeRef.current !== null) focusWithoutRing(closeRef.current);
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onClose();
      }
      if (event.key === "Tab") {
        event.preventDefault();
        closeRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      if (restoreRef.current?.isConnected) {
        focusWithoutRing(restoreRef.current, { preventScroll: true });
      }
    };
  }, [onClose]);

  const portalContainer = usePortalContainer();
  return createPortal(
    <div className={css.backdrop} role="dialog" aria-modal="true" aria-label={labels.dialog}>
      <div className={css.mask} aria-hidden="true" onMouseDown={onClose} />
      <img className={css.image} src={src} alt={alt} />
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
