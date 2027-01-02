import { useRef, useState } from "react";
import type { KeyboardEventHandler, ReactNode } from "react";
import { createPortal } from "react-dom";
import { usePortalContainer } from "./PortalContainer.tsx";
import clsx from "clsx";
import { IconCloseOutlineRegular } from "./icons/index.tsx";
import { useModalLayer } from "./useModalLayer.ts";
import { usePresenceExit } from "./usePresenceExit.ts";
import { PhoneSidebarView, usePhoneSidebar } from "./PhoneSidebarView.tsx";
import css from "./Modal.module.css";

const MODAL_EXIT_MS = 140;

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
}

type ModalProps = ModalBaseProps &
  ({ headless: true; closeLabel?: never } | { headless?: false; closeLabel: string });

/**
 * Render a centered, body-portaled modal over a blurred page mask.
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
}: ModalProps) {
  const sidebar = usePhoneSidebar();
  const portalContainer = usePortalContainer();
  const phoneOrigin = useRef(false);
  const wasOpen = useRef(false);
  if (open && !wasOpen.current)
    phoneOrigin.current = phoneSidebar && (sidebar?.open === true || phoneSidebarOrigin);
  wasOpen.current = open;
  const internal = phoneOrigin.current && sidebar !== null;
  const openRef = useRef(open);
  openRef.current = open;
  // Mount PhoneSidebarView only while open or exiting so closed modals carry zero hook/effect overhead.
  const [phoneViewMounted, setPhoneViewMounted] = useState(false);
  if (internal && open && !phoneViewMounted) setPhoneViewMounted(true);
  if (!internal && phoneViewMounted) setPhoneViewMounted(false);
  const dialog = useRef<HTMLDivElement>(null);
  const desktopOpen = open && !internal;
  const { mounted, leaving } = usePresenceExit(desktopOpen, MODAL_EXIT_MS);
  // Release Escape, focus return, and modal-layer lock immediately when `open` flips false.
  useModalLayer(dialog, desktopOpen, onClose);

  if (internal) {
    if (!open && !phoneViewMounted) return null;
    return (
      <PhoneSidebarView
        open={open}
        title={title}
        onBack={onClose}
        onExitComplete={() => {
          if (!openRef.current) setPhoneViewMounted(false);
        }}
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
      className={css.root}
      data-leaving={leaving ? "true" : undefined}
      inert={leaving || undefined}
      role="presentation"
      onKeyDownCapture={leaving ? undefined : onKeyDownCapture}
    >
      <div
        className={css.mask}
        style={backdropBlur ? undefined : { backdropFilter: "none" }}
        aria-hidden="true"
        onClick={leaving ? undefined : onClose}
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
        {headless ? (
          children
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
