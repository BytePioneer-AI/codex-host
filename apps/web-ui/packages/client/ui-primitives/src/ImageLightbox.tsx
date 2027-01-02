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
import { bindLightboxGestures } from "./image-lightbox-gestures.ts";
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
  /** Whether navigating to the previous item is available (defaults to true). */
  canPrevious?: boolean | undefined;
  /** Whether navigating to the next item is available (defaults to true). */
  canNext?: boolean | undefined;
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
  const maskRef = useRef<HTMLDivElement | null>(null);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const restoreRef = useRef<HTMLElement | null>(null);
  const returnFocusTargetRef = useRef<HTMLElement | null>(returnFocusTarget ?? null);
  const navigationRef = useRef(navigation);
  const onCloseRef = useRef(onClose);
  const suppressMaskMouseUntilRef = useRef(0);
  const pendingSwipeEnterDirRef = useRef<-1 | 0 | 1>(0);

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
      pendingSwipeEnterDirRef.current = 0;
      setAnnotatorActive(false);
    }
  }, [mounted]);

  useBackDismiss(closeRef, activeOpen, onClose);

  const canNavigatePrevious =
    nav !== undefined && nav.canPrevious !== false && !annotatorCommitting;
  const canNavigateNext = nav !== undefined && nav.canNext !== false && !annotatorCommitting;
  useEffect(() => {
    if (!mounted || !hasImage || annotatorMounted) return;
    // Bind to the slide, not either resolution of the image.
    if (viewRef.current && frameRef.current) {
      const enterDirection = pendingSwipeEnterDirRef.current;
      pendingSwipeEnterDirRef.current = 0;
      return bindLightboxGestures({
        view: viewRef.current,
        frame: frameRef.current,
        mask: maskRef.current,
        canNavigatePrevious,
        canNavigateNext,
        enterDirection,
        onNavigate: (direction) => {
          pendingSwipeEnterDirRef.current = direction;
          if (direction > 0) navigationRef.current?.onNext();
          else navigationRef.current?.onPrevious();
        },
        onSwipeDismiss: () => {
          onCloseRef.current();
        },
        onSuppressMaskMouse: (untilMs) => {
          suppressMaskMouseUntilRef.current = untilMs;
        },
      });
    }
  }, [annotatorMounted, mounted, hasImage, canNavigatePrevious, canNavigateNext, overlayKey]);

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
        const currentNav = navigationRef.current;
        if (event.key === "ArrowLeft" && currentNav.canPrevious === false) return;
        if (event.key === "ArrowRight" && currentNav.canNext === false) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.key === "ArrowLeft") currentNav.onPrevious();
        else currentNav.onNext();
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
        ref={maskRef}
        className={css.mask}
        aria-hidden="true"
        onMouseDown={() => {
          if (leaving || performance.now() < suppressMaskMouseUntilRef.current) return;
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
          src={snapshot.src}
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
            disabled={annotatorCommitting || nav.canPrevious === false}
            onClick={
              leaving || annotatorCommitting || nav.canPrevious === false
                ? undefined
                : nav.onPrevious
            }
          >
            <IconChevronLeftOutlineRegular size={18} />
          </button>
          <button
            type="button"
            className={clsx(css.navButton, css.navNext)}
            aria-label={nav.nextLabel}
            title={nav.nextLabel}
            disabled={annotatorCommitting || nav.canNext === false}
            onClick={
              leaving || annotatorCommitting || nav.canNext === false ? undefined : nav.onNext
            }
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
