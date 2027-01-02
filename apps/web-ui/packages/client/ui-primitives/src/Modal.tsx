import { useEffect, useRef, useState } from "react";
import type { KeyboardEventHandler, ReactNode } from "react";
import { createPortal } from "react-dom";
import { usePortalContainer } from "./PortalContainer.tsx";
import clsx from "clsx";
import { IconCloseOutlineRegular } from "./icons/index.tsx";
import { SHEET_EXIT_MS, SHEET_REDUCED_FADE_MS } from "./sheet-gesture.ts";
import { useModalLayer } from "./useModalLayer.ts";
import { usePresenceExit } from "./usePresenceExit.ts";
import { useSheetMotion } from "./useSheetMotion.ts";
import { PhoneSidebarView, usePhoneSidebar } from "./PhoneSidebarView.tsx";
import css from "./Modal.module.css";

const MODAL_EXIT_MS = 140;
const MOBILE_SHEET_MEDIA_QUERY = "(max-width: 640px)";

function readMobileSheetMatch(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia(MOBILE_SHEET_MEDIA_QUERY).matches;
}

function useIsMobileSheet(enabled: boolean): boolean {
  const [matches, setMatches] = useState(() => (enabled ? readMobileSheetMatch() : false));

  useEffect(() => {
    if (!enabled || typeof window === "undefined" || typeof window.matchMedia !== "function") {
      setMatches(false);
      return;
    }
    const mql = window.matchMedia(MOBILE_SHEET_MEDIA_QUERY);
    const sync = (): void => setMatches(mql.matches);
    sync();
    mql.addEventListener("change", sync);
    return () => mql.removeEventListener("change", sync);
  }, [enabled]);

  return enabled && matches;
}

interface ModalBaseProps {
  /** Sidebar-owned flow: replace the current phone drawer view; desktop stays modal. */
  phoneSidebar?: boolean;
  /** Keep a sidebar flow's later error phase in its drawer even after dismissal. */
  phoneSidebarOrigin?: boolean;
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  children?: ReactNode;
  footer?: ReactNode;
  className?: string;
  contentClassName?: string;
  shortcutModal?: string;
  onKeyDownCapture?: KeyboardEventHandler<HTMLDivElement>;
  backdropBlur?: boolean;
  /**
   * Whether mask tap and mobile pull-down gesture may dismiss this modal (default `true`).
   * When `false`, pulling down on mobile applies rubber-band damping and snaps back.
   * Mask clicks follow `maskDismissible` when that prop is set.
   */
  dismissible?: boolean;
  /**
   * Whether a mask click dismisses. Defaults to `dismissible`, so existing callers
   * keep one switch for both the mask and pull-down. Set this when a mask click
   * should still close while pull-down stays on `dismissible`.
   */
  maskDismissible?: boolean;
  /**
   * Enable mobile bottom-sheet slide/drag choreography on `<= 640px` viewports (default `true`).
   * Set `false` for full-viewport overlays (such as pan/zoom viewers) that do not present as a card.
   */
  mobileSheet?: boolean;
}

export type ModalProps = ModalBaseProps &
  ({ headless: true; closeLabel?: never } | { headless?: false; closeLabel: string });

/**
 * Render a centered, body-portaled modal over a page mask on desktop, and a
 * draggable bottom card sheet on narrow mobile viewports (`<= 640px`).
 * @param props.open - whether the dialog is showing.
 * @param props.onClose - application close command, Escape, or mask click; while a menu is open inside the
 * dialog, Escape belongs to that menu first.
 * @param props.title - dialog heading (aria-label in every mode).
 * @param props.closeLabel - localized accessible close-button label.
 * @param props.description - optional supporting sentence under the title.
 * @param props.children - dialog body; mark its initial-focus control with
 * data-modal-autofocus instead of React autoFocus to preserve return focus.
 * @param props.footer - action row (Cancel / Create).
 * @param props.contentClassName - optional class for a scrollable content region.
 * @param props.backdropBlur - disable when the caller already blurs the page; defaults to true.
 * @param props.shortcutModal - command scope allowed by shortcut owners; unnamed
 * dialogs block application commands unless their owner allows the "other" scope.
 * @param props.headless - render children directly in the card (no default
 * header/close/body chrome); mask, card, Escape, and aria-label remain.
 * @param props.onKeyDownCapture - handle a nested dialog's keys before the document Escape listeners.
 * @param props.dismissible - allow mask click and mobile pull-down dismissal (defaults to true).
 * Mask clicks use `maskDismissible` when that is set; pull-down always uses this flag.
 * @param props.maskDismissible - mask-click dismissal. Defaults to `dismissible`.
 * @param props.mobileSheet - enable mobile sheet slide/drag on `<= 640px` (defaults to true).
 * @returns null when closed; otherwise the overlay tree.
 */
export function Modal({
  open,
  onClose,
  title,
  closeLabel,
  description,
  children,
  footer,
  className,
  contentClassName,
  onKeyDownCapture,
  headless = false,
  backdropBlur = true,
  shortcutModal,
  phoneSidebar = false,
  phoneSidebarOrigin = false,
  dismissible = true,
  maskDismissible,
  mobileSheet = true,
}: ModalProps) {
  const sidebar = usePhoneSidebar();
  const portalContainer = usePortalContainer();
  const phoneOrigin = useRef(false);
  const wasOpen = useRef(false);
  if (open && !wasOpen.current)
    phoneOrigin.current = phoneSidebar && (sidebar?.open === true || phoneSidebarOrigin);
  wasOpen.current = open;
  const internal = phoneOrigin.current && sidebar !== null;

  const rootRef = useRef<HTMLDivElement>(null);
  const maskRef = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const dragDismissedRef = useRef(false);

  const desktopOpen = open && !internal;
  const isSheet = useIsMobileSheet(mobileSheet && !internal);
  const maskCanDismiss = maskDismissible ?? dismissible;

  if (desktopOpen && dragDismissedRef.current) {
    dragDismissedRef.current = false;
  }

  const exitMs = isSheet ? (dragDismissedRef.current ? 0 : SHEET_EXIT_MS) : MODAL_EXIT_MS;
  const presenceOptions = isSheet
    ? { reducedMotionExitMs: dragDismissedRef.current ? 0 : SHEET_REDUCED_FADE_MS }
    : undefined;

  const { mounted, leaving } = usePresenceExit(desktopOpen, exitMs, presenceOptions);
  // Release Escape, focus return, and modal-layer lock immediately when `open` flips false.
  useModalLayer(dialog, desktopOpen, onClose);
  useSheetMotion({
    enabled: isSheet,
    mounted,
    open: desktopOpen,
    leaving,
    dismissible,
    rootRef,
    sheetRef: dialog,
    scrimRef: maskRef,
    dragDismissedRef,
    onDismiss: onClose,
  });

  if (internal) {
    if (!open) return null;
    return (
      <PhoneSidebarView
        title={title}
        onBack={onClose}
        className={className}
        onKeyDownCapture={onKeyDownCapture}
      >
        {headless ? (
          children
        ) : (
          <div className={clsx(css.content, contentClassName)}>
            {description && <p className={css.description}>{description}</p>}
            {children !== undefined && <div className={css.body}>{children}</div>}
          </div>
        )}
        {footer !== undefined && <div className={css.footer}>{footer}</div>}
      </PhoneSidebarView>
    );
  }

  if (!mounted) return null;

  return createPortal(
    <div
      ref={rootRef}
      className={css.root}
      data-sheet-motion={isSheet ? "true" : undefined}
      data-leaving={leaving ? "true" : undefined}
      inert={leaving || undefined}
      role="presentation"
      onKeyDownCapture={leaving ? undefined : onKeyDownCapture}
    >
      <div
        ref={maskRef}
        className={css.mask}
        style={backdropBlur ? undefined : { backdropFilter: "none" }}
        aria-hidden="true"
        onClick={leaving || !maskCanDismiss ? undefined : onClose}
      />
      <div
        ref={dialog}
        tabIndex={-1}
        data-shortcut-modal={shortcutModal}
        className={clsx(css.dialog, className)}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        {isSheet && (
          <div
            className={css.handleZone}
            data-sheet-drag-handle=""
            data-dismissible={dismissible ? undefined : "false"}
            aria-hidden="true"
          >
            <div className={css.handleBar} />
          </div>
        )}
        {headless ? (
          <div className={css.headlessBody} data-sheet={isSheet ? "true" : undefined}>
            {children}
          </div>
        ) : (
          <>
            <div className={css.header}>
              <h2 className={css.title}>{title}</h2>
              <button
                type="button"
                className={css.close}
                aria-label={closeLabel}
                onClick={leaving ? undefined : onClose}
              >
                <IconCloseOutlineRegular size={14} />
              </button>
            </div>
            <div className={clsx(css.content, contentClassName)}>
              {description !== undefined && description !== "" && (
                <p className={css.description}>{description}</p>
              )}
              {children !== undefined && <div className={css.body}>{children}</div>}
            </div>
            {footer !== undefined && <div className={css.footer}>{footer}</div>}
          </>
        )}
      </div>
    </div>,
    portalContainer,
  );
}
